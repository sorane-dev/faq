import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { officialLinks, type Contact, type ContactChannel } from "./contacts.ts";
import { govbotSource, type Entry, type Snapshot } from "./model.ts";
import {
  buildRelatedIndex,
  relatedAliases,
  relatedGeneralQuestionWords,
  relatedStopWords,
} from "./static/related-search.mjs";
import { normalize, normalizeAliases, qaSearchAliases } from "./static/search.mjs";

export const GOVBOT_PACK_ID = "govbot-ja";
export const GOVBOT_PACK_TITLE = "くらしの行政FAQ（総務省 Govbot）";
export const GOVBOT_PACK_DESCRIPTION =
  "総務省 Govbot の公開FAQ全分野と相談窓口を端末内検索・ローカルRAG向けに整形したパックです。";

const answerLinkPattern = /<([^<>]+?),\s*(https?:\/\/[^<>\s]+)>/gi;
const controlCharPattern = /[\x00-\x1f\x7f]/;

export interface PackLink {
  label: string;
  url: string;
}

export type PackContactChannel = ContactChannel;

export interface PackContact {
  channels: PackContactChannel[];
  phone?: string;
  hours?: string;
  address?: string;
  email?: string;
  fax?: string;
}

export interface PackRecord {
  id: string;
  kind: "faq" | "contact";
  topic: string;
  question: string;
  answer: string;
  pageUrl: string;
  links?: PackLink[];
  agency?: string;
  agencyUrl?: string;
  answerStatus?: "official-referral";
  answerReferralUrl?: string;
  relatedContactId?: string;
  overrides?: string;
  overrideMode?: "replace" | "supplement";
  detail?: string;
  keywords?: string;
  verifiedAt?: string;
  effectiveFrom?: string;
  expiresAt?: string;
  contact?: PackContact;
}

export interface PackMunicipality {
  lgCode: string;
  name: string;
  prefecture: string;
  postalPrefixes?: string[];
  portalUrl?: string;
}

export interface PackIndex {
  schemaVersion: 1;
  packId: string;
  algorithm: "bm25f-ja-v1";
  docCount: number;
  normalization: {
    form: "NFKC";
    lowercase: true;
    foldKatakanaToHiragana: true;
  };
  aliases: Record<string, string>;
  stopWords: string[];
  generalQuestionWords: string[];
  postings: Record<string, number[]>;
}

export interface PackFileRef {
  path: string;
  bytes: number;
  sha256: string;
}

export interface PackSource {
  id: string;
  title: string;
  publisher: string;
  role: "distribution" | "original";
  url: string;
  licenseUrl: string;
  workbookUrl?: string;
  workbookDate?: string;
  workbookSha256?: string;
}

export interface PackCounts {
  total: number;
  faq: number;
  contact: number;
  topics: number;
}

export interface PackManifest {
  schemaVersion: 1;
  packId: string;
  kind?: "base" | "overlay";
  extends?: string;
  municipality?: PackMunicipality;
  title: string;
  lang: string;
  version: string;
  generatedAt: string;
  checkedAt: string;
  source: PackSource;
  counts: PackCounts;
  files: {
    records: PackFileRef;
    index: PackFileRef;
  };
}

export interface PackRegistryEntry {
  packId: string;
  kind?: "base" | "overlay";
  extends?: string;
  municipality?: PackMunicipality;
  title: string;
  description: string;
  lang: string;
  version: string;
  manifestPath: string;
  checkedAt: string;
  counts: PackCounts;
  totalBytes: number;
}

export interface PackRegistry {
  schemaVersion: 1;
  generatedAt: string;
  packs: PackRegistryEntry[];
}

export interface BuiltPack {
  packId: string;
  title: string;
  description: string;
  manifest: PackManifest;
  recordsFile: { name: string; content: string; bytes: number; sha256: string };
  indexFile: { name: string; content: string; bytes: number; sha256: string };
}

export interface WrittenPacks {
  registryPath: string;
  immutablePaths: string[];
}

export interface GovbotPackOptions {
  baseUrl: string;
  checkedAt: string;
  snapshot: Snapshot;
  govbotFaqs: Entry[];
  contacts: Contact[];
  relatedContactIds: Readonly<Record<string, string>>;
  govbotAgency: (entry: Entry) => { agency: string; agencyUrl: string } | undefined;
  entryUrl: (entry: Entry) => string;
  contactUrl: (id: string) => string;
}

export function safeHttpUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || controlCharPattern.test(trimmed)) return undefined;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.username || parsed.password) return undefined;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  return parsed.href;
}

export function validateLgCode(code: string | undefined): boolean {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return false;
  const digits = [...code].map((ch) => ch.charCodeAt(0) - 48);
  const sum = digits[0] * 6 + digits[1] * 5 + digits[2] * 4 + digits[3] * 3 + digits[4] * 2;
  const rem = sum % 11;
  const expected = rem === 0 ? 1 : rem === 1 ? 0 : 11 - rem;
  return digits[5] === expected;
}

function answerText(answer: string): string {
  return answer.replace(answerLinkPattern, "$1").replace(/\s+/g, " ").trim();
}

function collapseText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function sanitizeLinks(rawAnswer: string): PackLink[] {
  const links: PackLink[] = [];
  for (const link of officialLinks(rawAnswer)) {
    const safeUrl = safeHttpUrl(link.url);
    if (!safeUrl) continue;
    links.push({ label: collapseText(link.label) || "公式の案内", url: safeUrl });
  }
  return links;
}

function sanitizeContactChannels(channels: ContactChannel[]): PackContactChannel[] {
  const safeChannels: PackContactChannel[] = [];
  for (const channel of channels) {
    if (channel.kind === "phone") {
      if (channel.number && !controlCharPattern.test(channel.number)) {
        safeChannels.push({ kind: "phone", number: channel.number, label: channel.label });
      }
      continue;
    }
    const safeUrl = safeHttpUrl(channel.url);
    if (safeUrl) {
      safeChannels.push({ kind: channel.kind, url: safeUrl, label: channel.label });
    }
  }
  return safeChannels;
}

function buildCompactContact(contact: Contact, channels: PackContactChannel[]): PackContact | undefined {
  const out: PackContact = { channels };
  const phone = !channels.some((c) => c.kind === "phone") && contact.phone ? answerText(contact.phone) : undefined;
  const hours = contact.hours ? answerText(contact.hours) : undefined;
  const address = contact.address ? answerText(contact.address) : undefined;
  const email = contact.email ? answerText(contact.email) : undefined;
  const fax = contact.fax ? answerText(contact.fax) : undefined;
  if (phone) out.phone = phone;
  if (hours) out.hours = hours;
  if (address) out.address = address;
  if (email) out.email = email;
  if (fax) out.fax = fax;
  if (channels.length === 0 && !phone && !hours && !address && !email && !fax) {
    return undefined;
  }
  return out;
}

export function buildGovbotPack(options: GovbotPackOptions): BuiltPack {
  const {
    baseUrl,
    checkedAt,
    snapshot,
    govbotFaqs,
    contacts,
    relatedContactIds,
    govbotAgency,
    entryUrl,
    contactUrl,
  } = options;

  const origin = safeHttpUrl(baseUrl)?.replace(/\/+$/, "");
  if (!origin) {
    throw new Error(`Invalid pack baseUrl: ${baseUrl}`);
  }
  const sourceUrl = safeHttpUrl(snapshot.source);
  const licenseUrl = safeHttpUrl(govbotSource.license);
  const workbookUrl = safeHttpUrl(snapshot.workbook);
  if (!sourceUrl || !licenseUrl || !workbookUrl) {
    throw new Error("Invalid Govbot source metadata URLs");
  }

  const contactIdSet = new Set(contacts.map((c) => c.id));
  const seenIds = new Set<string>();
  const recordId = (id: string) => {
    if (!id || seenIds.has(id)) {
      throw new Error(`Duplicate or empty record id in knowledge pack: ${id}`);
    }
    seenIds.add(id);
    return id;
  };

  const faqRecords: PackRecord[] = govbotFaqs.map((entry) => {
    const pageUrl = safeHttpUrl(origin + entryUrl(entry));
    if (!pageUrl) throw new Error(`Invalid FAQ pageUrl for ${entry.id}`);
    const record: PackRecord = {
      id: recordId(entry.id),
      kind: "faq",
      topic: entry.topic,
      question: collapseText(entry.question),
      answer: answerText(entry.answer),
      pageUrl,
    };

    const links = sanitizeLinks(entry.answer);
    if (links.length > 0) record.links = links;

    const agencyInfo = govbotAgency(entry);
    if (agencyInfo) {
      const safeAgencyUrl = safeHttpUrl(agencyInfo.agencyUrl);
      if (agencyInfo.agency) record.agency = agencyInfo.agency;
      if (safeAgencyUrl) record.agencyUrl = safeAgencyUrl;
    }

    if (entry.answerStatus === "official-referral") {
      record.answerStatus = "official-referral";
      const safeReferralUrl = safeHttpUrl(entry.answerReferralUrl);
      if (safeReferralUrl) record.answerReferralUrl = safeReferralUrl;
    }

    const relatedId = relatedContactIds[entry.id];
    if (relatedId && contactIdSet.has(relatedId)) {
      record.relatedContactId = relatedId;
    }
    const verifiedAt = entry.verifiedAt?.trim() || snapshot.date;
    if (verifiedAt) record.verifiedAt = verifiedAt;
    if (entry.effectiveFrom?.trim()) record.effectiveFrom = entry.effectiveFrom.trim();
    if (entry.expiresAt?.trim()) record.expiresAt = entry.expiresAt.trim();
    return record;
  });

  const contactRecords: PackRecord[] = contacts.map((contact) => {
    const pageUrl = safeHttpUrl(origin + contactUrl(contact.id));
    if (!pageUrl) throw new Error(`Invalid contact pageUrl for ${contact.id}`);
    const channels = sanitizeContactChannels(contact.channels);
    const record: PackRecord = {
      id: recordId(contact.id),
      kind: "contact",
      topic: contact.context,
      question: collapseText(contact.name),
      answer: answerText(contact.service),
      pageUrl,
    };

    const detail = contact.operator?.split("\n")[0]?.trim();
    if (detail) record.detail = detail;

    const keywords = answerText(
      [
        contact.originalLabel,
        contact.operator,
        contact.phone,
        contact.hours,
        contact.address,
        contact.email,
        contact.fax,
        ...channels.flatMap((channel) => (channel.kind === "phone" ? [channel.number] : [channel.label, channel.url])),
      ]
        .filter(Boolean)
        .join(" "),
    );
    if (keywords) record.keywords = keywords;

    const compactContact = buildCompactContact(contact, channels);
    if (compactContact) record.contact = compactContact;

    return record;
  });

  const records = [...faqRecords, ...contactRecords];
  const indexInput = records.map((record) => ({
    question: record.question,
    answer: record.answer,
    detail: [record.topic, record.agency, record.detail].filter(Boolean).join(" "),
    keywords: record.keywords,
  }));
  const postings = buildRelatedIndex(indexInput, normalize) as Record<string, number[]>;

  const indexPayload: PackIndex = {
    schemaVersion: 1,
    packId: GOVBOT_PACK_ID,
    algorithm: "bm25f-ja-v1",
    docCount: records.length,
    normalization: {
      form: "NFKC",
      lowercase: true,
      foldKatakanaToHiragana: true,
    },
    aliases: {
      ...normalizeAliases,
      ...qaSearchAliases,
      ...relatedAliases,
    },
    stopWords: [...relatedStopWords],
    generalQuestionWords: [...relatedGeneralQuestionWords],
    postings,
  };

  const recordsContent = JSON.stringify({
    schemaVersion: 1,
    packId: GOVBOT_PACK_ID,
    records,
  });
  const indexContent = JSON.stringify(indexPayload);

  const recordsSha256 = sha256Hex(recordsContent);
  const indexSha256 = sha256Hex(indexContent);
  const recordsBytes = Buffer.byteLength(recordsContent, "utf8");
  const indexBytes = Buffer.byteLength(indexContent, "utf8");

  const recordsFileName = `records-${recordsSha256.slice(0, 16)}.json`;
  const indexFileName = `index-${indexSha256.slice(0, 16)}.json`;
  const filesHash16 = sha256Hex(`${recordsSha256}\0${indexSha256}`).slice(0, 16);

  const counts: PackCounts = {
    total: records.length,
    faq: faqRecords.length,
    contact: contactRecords.length,
    topics: new Set(faqRecords.map((r) => r.topic)).size,
  };

  const manifest: PackManifest = {
    schemaVersion: 1,
    packId: GOVBOT_PACK_ID,
    title: GOVBOT_PACK_TITLE,
    lang: "ja",
    version: `${snapshot.date}-${filesHash16}`,
    generatedAt: checkedAt,
    checkedAt,
    source: {
      id: govbotSource.id,
      title: govbotSource.title,
      publisher: govbotSource.publisher,
      role: "distribution",
      url: sourceUrl,
      licenseUrl,
      workbookUrl,
      workbookDate: snapshot.date,
      workbookSha256: snapshot.sha256,
    },
    counts,
    files: {
      records: {
        path: recordsFileName,
        bytes: recordsBytes,
        sha256: recordsSha256,
      },
      index: {
        path: indexFileName,
        bytes: indexBytes,
        sha256: indexSha256,
      },
    },
  };

  return {
    packId: GOVBOT_PACK_ID,
    title: GOVBOT_PACK_TITLE,
    description: GOVBOT_PACK_DESCRIPTION,
    manifest,
    recordsFile: { name: recordsFileName, content: recordsContent, bytes: recordsBytes, sha256: recordsSha256 },
    indexFile: { name: indexFileName, content: indexContent, bytes: indexBytes, sha256: indexSha256 },
  };
}

export interface OverlayPackFaqInput {
  id: string;
  topic: string;
  question: string;
  answer: string;
  pageUrl: string;
  overrides?: string;
  overrideMode?: "replace" | "supplement";
  links?: PackLink[];
  agency?: string;
  agencyUrl?: string;
  answerStatus?: "official-referral";
  answerReferralUrl?: string;
  relatedContactId?: string;
  verifiedAt?: string;
  effectiveFrom?: string;
  expiresAt?: string;
}

export interface OverlayPackContactInput {
  id: string;
  topic: string;
  name: string;
  service: string;
  pageUrl: string;
  operator?: string;
  phone?: string;
  hours?: string;
  address?: string;
  email?: string;
  fax?: string;
  channels?: PackContactChannel[];
}

export interface OverlayPackInput {
  packId?: string;
  title?: string;
  description?: string;
  lang?: string;
  checkedAt?: string;
  extends?: string;
  municipality: PackMunicipality;
  source: {
    id: string;
    title: string;
    publisher: string;
    url: string;
    licenseUrl: string;
  };
  faqs: OverlayPackFaqInput[];
  contacts?: OverlayPackContactInput[];
}

const packIdPattern = /^[a-z0-9][a-z0-9-]{1,47}$/;
const postalPrefixPattern = /^\d{3,7}$/;

export function buildOverlayPack(input: OverlayPackInput): BuiltPack {
  const { municipality, source } = input;
  if (!municipality || !validateLgCode(municipality.lgCode)) {
    throw new Error(`Invalid JIS X 0402 municipality lgCode: ${municipality?.lgCode ?? "(missing)"}`);
  }
  const name = collapseText(municipality.name ?? "");
  const prefecture = collapseText(municipality.prefecture ?? "");
  if (!name || !prefecture) {
    throw new Error("Municipality name and prefecture are required");
  }
  const packId = (input.packId?.trim() || `lg-${municipality.lgCode}`).toLowerCase();
  if (!packIdPattern.test(packId)) {
    throw new Error(`Invalid overlay packId: ${packId}`);
  }
  const sourceUrl = safeHttpUrl(source?.url);
  const licenseUrl = safeHttpUrl(source?.licenseUrl);
  if (!sourceUrl || !licenseUrl) {
    throw new Error("Invalid overlay source URL or licenseUrl");
  }
  const portalUrl = municipality.portalUrl ? safeHttpUrl(municipality.portalUrl) : undefined;
  if (municipality.portalUrl && !portalUrl) {
    throw new Error(`Invalid municipality portalUrl: ${municipality.portalUrl}`);
  }
  const postalPrefixes = (municipality.postalPrefixes ?? []).map((p) => {
    const clean = String(p).replace(/\D/g, "");
    if (!postalPrefixPattern.test(clean)) {
      throw new Error(`Invalid postalPrefix: ${p}`);
    }
    return clean;
  });

  const cleanMunicipality: PackMunicipality = {
    lgCode: municipality.lgCode,
    name,
    prefecture,
    ...(postalPrefixes.length ? { postalPrefixes } : {}),
    ...(portalUrl ? { portalUrl } : {}),
  };

  const checkedAt = input.checkedAt?.trim() || new Date().toISOString();
  const baseExtends = input.extends?.trim() || GOVBOT_PACK_ID;
  const lang = input.lang?.trim() || "ja";
  const title = input.title?.trim() || `${name} くらしのFAQオーバーレイ`;
  const description = input.description?.trim()
    || `${name}（${prefecture}）の独自FAQ・窓口情報を ${baseExtends} に重ねるオーバーレイパックです。`;

  const seenIds = new Set<string>();
  const recordId = (id: string) => {
    const clean = id.trim();
    if (!clean || seenIds.has(clean)) {
      throw new Error(`Duplicate or empty record id in overlay pack: ${id}`);
    }
    seenIds.add(clean);
    return clean;
  };

  const contactList = input.contacts ?? [];
  const contactIdSet = new Set(contactList.map((c) => c.id.trim()));

  const faqRecords: PackRecord[] = (input.faqs ?? []).map((entry) => {
    const pageUrl = safeHttpUrl(entry.pageUrl);
    if (!pageUrl) throw new Error(`Invalid overlay FAQ pageUrl for ${entry.id}`);
    const record: PackRecord = {
      id: recordId(entry.id),
      kind: "faq",
      topic: collapseText(entry.topic),
      question: collapseText(entry.question),
      answer: collapseText(entry.answer),
      pageUrl,
    };

    if (entry.overrides?.trim()) {
      record.overrides = entry.overrides.trim();
      record.overrideMode = entry.overrideMode === "replace" ? "replace" : "supplement";
    }
    const safeLinks = (entry.links ?? []).flatMap((link) => {
      const url = safeHttpUrl(link.url);
      return url ? [{ label: collapseText(link.label) || "公式の案内", url }] : [];
    });
    if (safeLinks.length) record.links = safeLinks;
    if (entry.agency?.trim()) record.agency = collapseText(entry.agency);
    const safeAgencyUrl = safeHttpUrl(entry.agencyUrl);
    if (safeAgencyUrl) record.agencyUrl = safeAgencyUrl;
    if (entry.answerStatus === "official-referral") {
      record.answerStatus = "official-referral";
      const safeRef = safeHttpUrl(entry.answerReferralUrl);
      if (safeRef) record.answerReferralUrl = safeRef;
    }
    if (entry.relatedContactId?.trim() && contactIdSet.has(entry.relatedContactId.trim())) {
      record.relatedContactId = entry.relatedContactId.trim();
    }
    if (entry.verifiedAt?.trim()) record.verifiedAt = entry.verifiedAt.trim();
    if (entry.effectiveFrom?.trim()) record.effectiveFrom = entry.effectiveFrom.trim();
    if (entry.expiresAt?.trim()) record.expiresAt = entry.expiresAt.trim();
    return record;
  });

  const contactRecords: PackRecord[] = contactList.map((contact) => {
    const pageUrl = safeHttpUrl(contact.pageUrl);
    if (!pageUrl) throw new Error(`Invalid overlay contact pageUrl for ${contact.id}`);
    const channels = sanitizeContactChannels(contact.channels ?? []);
    const record: PackRecord = {
      id: recordId(contact.id),
      kind: "contact",
      topic: collapseText(contact.topic),
      question: collapseText(contact.name),
      answer: collapseText(contact.service),
      pageUrl,
    };
    const detail = contact.operator?.split("\n")[0]?.trim();
    if (detail) record.detail = detail;
    const keywords = collapseText(
      [
        name,
        contact.operator,
        contact.phone,
        contact.hours,
        contact.address,
        contact.email,
        contact.fax,
        ...channels.flatMap((c) => (c.kind === "phone" ? [c.number] : [c.label, c.url])),
      ]
        .filter(Boolean)
        .join(" "),
    );
    if (keywords) record.keywords = keywords;

    const compact: PackContact = { channels };
    const hasPhoneChannel = channels.some((c) => c.kind === "phone");
    if (!hasPhoneChannel && contact.phone?.trim()) compact.phone = collapseText(contact.phone);
    if (contact.hours?.trim()) compact.hours = collapseText(contact.hours);
    if (contact.address?.trim()) compact.address = collapseText(contact.address);
    if (contact.email?.trim()) compact.email = collapseText(contact.email);
    if (contact.fax?.trim()) compact.fax = collapseText(contact.fax);
    if (channels.length > 0 || compact.phone || compact.hours || compact.address || compact.email || compact.fax) {
      record.contact = compact;
    }
    return record;
  });

  const records = [...faqRecords, ...contactRecords];
  const indexInput = records.map((record) => ({
    question: record.question,
    answer: record.answer,
    detail: [record.topic, name, record.agency, record.detail].filter(Boolean).join(" "),
    keywords: record.keywords,
  }));
  const postings = buildRelatedIndex(indexInput, normalize) as Record<string, number[]>;

  const indexPayload: PackIndex = {
    schemaVersion: 1,
    packId,
    algorithm: "bm25f-ja-v1",
    docCount: records.length,
    normalization: {
      form: "NFKC",
      lowercase: true,
      foldKatakanaToHiragana: true,
    },
    aliases: {
      ...normalizeAliases,
      ...qaSearchAliases,
      ...relatedAliases,
    },
    stopWords: [...relatedStopWords],
    generalQuestionWords: [...relatedGeneralQuestionWords],
    postings,
  };

  const recordsContent = JSON.stringify({
    schemaVersion: 1,
    packId,
    kind: "overlay",
    extends: baseExtends,
    municipality: cleanMunicipality,
    records,
  });
  const indexContent = JSON.stringify(indexPayload);

  const recordsSha256 = sha256Hex(recordsContent);
  const indexSha256 = sha256Hex(indexContent);
  const recordsBytes = Buffer.byteLength(recordsContent, "utf8");
  const indexBytes = Buffer.byteLength(indexContent, "utf8");

  const recordsFileName = `records-${recordsSha256.slice(0, 16)}.json`;
  const indexFileName = `index-${indexSha256.slice(0, 16)}.json`;
  const filesHash16 = sha256Hex(`${recordsSha256}\0${indexSha256}`).slice(0, 16);
  const datePrefix = /^\d{4}-\d{2}-\d{2}/.test(checkedAt) ? checkedAt.slice(0, 10) : "overlay";

  const manifest: PackManifest = {
    schemaVersion: 1,
    packId,
    kind: "overlay",
    extends: baseExtends,
    municipality: cleanMunicipality,
    title,
    lang,
    version: `${datePrefix}-${filesHash16}`,
    generatedAt: checkedAt,
    checkedAt,
    source: {
      id: source.id.trim(),
      title: collapseText(source.title),
      publisher: collapseText(source.publisher),
      role: "original",
      url: sourceUrl,
      licenseUrl,
    },
    counts: {
      total: records.length,
      faq: faqRecords.length,
      contact: contactRecords.length,
      topics: new Set(faqRecords.map((r) => r.topic)).size,
    },
    files: {
      records: {
        path: recordsFileName,
        bytes: recordsBytes,
        sha256: recordsSha256,
      },
      index: {
        path: indexFileName,
        bytes: indexBytes,
        sha256: indexSha256,
      },
    },
  };

  return {
    packId,
    title,
    description,
    manifest,
    recordsFile: { name: recordsFileName, content: recordsContent, bytes: recordsBytes, sha256: recordsSha256 },
    indexFile: { name: indexFileName, content: indexContent, bytes: indexBytes, sha256: indexSha256 },
  };
}

function writeFile(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
}

export function writeKnowledgePacks(distDir: string, packs: BuiltPack[], generatedAt: string): WrittenPacks {
  const immutablePaths: string[] = [];
  const registryEntries: PackRegistryEntry[] = [];

  for (const pack of packs) {
    const packDir = join(distDir, "packs", pack.packId);
    writeFile(join(packDir, pack.recordsFile.name), pack.recordsFile.content);
    writeFile(join(packDir, pack.indexFile.name), pack.indexFile.content);
    writeFile(join(packDir, "manifest.json"), JSON.stringify(pack.manifest, null, 2) + "\n");

    immutablePaths.push(
      `/packs/${pack.packId}/${pack.recordsFile.name}`,
      `/packs/${pack.packId}/${pack.indexFile.name}`,
    );
    registryEntries.push({
      packId: pack.packId,
      ...(pack.manifest.kind ? { kind: pack.manifest.kind } : {}),
      ...(pack.manifest.extends ? { extends: pack.manifest.extends } : {}),
      ...(pack.manifest.municipality ? { municipality: pack.manifest.municipality } : {}),
      title: pack.title,
      description: pack.description,
      lang: pack.manifest.lang,
      version: pack.manifest.version,
      manifestPath: `/packs/${pack.packId}/manifest.json`,
      checkedAt: pack.manifest.checkedAt,
      counts: pack.manifest.counts,
      totalBytes: pack.manifest.files.records.bytes + pack.manifest.files.index.bytes,
    });
  }

  const registry: PackRegistry = {
    schemaVersion: 1,
    generatedAt,
    packs: registryEntries,
  };
  const registryPath = "/packs/registry.json";
  writeFile(join(distDir, registryPath), JSON.stringify(registry, null, 2) + "\n");

  return { registryPath, immutablePaths };
}
