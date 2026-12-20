import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Contact, ContactChannel } from "./contacts.ts";
import { getGovernment } from "./fetch-government.ts";
import type { MunicipalChatbotLink, MunicipalChatbotRecord, MunicipalChatbotSnapshot } from "./model.ts";

export const MUNICIPAL_CHATBOTS_SOURCE_URL = "https://www.govbot.go.jp/scenarios/ja/other_chatbot_ja.json";
export const MUNICIPAL_CHATBOTS_PAGE_URL = "https://www.govbot.go.jp/#/";
export const MUNICIPAL_CHATBOTS_LICENSE = "https://www.soumu.go.jp/menu_kyotsuu/policy/tyosaku.html";
export const MUNICIPAL_CHATBOTS_SURVEY_URL = "https://www.soumu.go.jp/menu_news/s-news/01ryutsu06_02000479.html";
export const MUNICIPAL_CHATBOTS_SOURCE_LABEL = "デジタル庁・総務省 Govbot（自治体のチャットボットを探す）";
export const MUNICIPAL_CHATBOTS_SNAPSHOT_PATH = join(import.meta.dirname, "source-snapshots", "municipal-chatbots.json");

const BOILERPLATE_HEADER = "お調べの自治体のチャットボットは次のとおりです。なお、これから先は、外部のサイトに移動します。";
const LINK_PATTERN = /<([^<>,\n]+),([^>\n]+)>/g;

interface GovbotScenarioNode {
  id?: unknown;
  content?: unknown;
  answerMessage?: unknown;
  nextInquiryList?: unknown;
}

function asNodes(value: unknown): GovbotScenarioNode[] {
  return Array.isArray(value) ? value.filter((item): item is GovbotScenarioNode => Boolean(item && typeof item === "object")) : [];
}

function validHttpUrl(raw: string): string | undefined {
  const parsed = URL.parse(raw.trim());
  if (!parsed || parsed.username || parsed.password) return undefined;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  return parsed.href;
}

function cleanLine(value: string): string {
  return value.replace(/^[\s\u3000]*[▸▶•・]+[\s\u3000]*/u, "").trim();
}

function inferToolTitle(lines: string[]): string | undefined {
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === BOILERPLATE_HEADER || trimmed.startsWith("※") || trimmed.includes("<")) continue;
    if (/^[▸▶]/u.test(trimmed)) {
      const candidate = cleanLine(trimmed);
      if (candidate && candidate.length <= 40 && !/[。！？]/.test(candidate)) return candidate;
    }
  }
  return undefined;
}

function inferLinkLabel(rawLabel: string, line: string, toolTitle: string | undefined, municipality: string): string {
  const trimmed = rawLabel.trim();
  if (trimmed && trimmed !== "こちら" && trimmed.length >= 3) return trimmed;
  const context = cleanLine(line.replace(LINK_PATTERN, ""))
    .replace(/から$/u, "")
    .replace(/^[（(]|[)）]$/g, "")
    .replace(/にて操作する方は?$/u, "向け")
    .replace(/で操作する方は?$/u, "向け")
    .trim();
  if (context && context.length >= 2) {
    return toolTitle ? `${toolTitle}（${context}）` : `${municipality} ${context}`;
  }
  return toolTitle ?? `${municipality}チャットボット`;
}

export function parseGovbotMunicipalChatbots(raw: unknown, fetchedAt = new Date().toISOString()): MunicipalChatbotSnapshot {
  const rootList = asNodes((raw as GovbotScenarioNode | null)?.nextInquiryList);
  const root = rootList[0];
  if (!root) throw new Error("Invalid Govbot municipal chatbot scenario: missing root node");

  const entries: MunicipalChatbotRecord[] = [];
  const seenIds = new Set<string>();

  for (const regionNode of asNodes(root.nextInquiryList)) {
    const region = typeof regionNode.content === "string" ? regionNode.content.trim() : "";
    if (!region) continue;

    for (const prefNode of asNodes(regionNode.nextInquiryList)) {
      const prefecture = typeof prefNode.content === "string" ? prefNode.content.trim() : "";
      if (!prefecture) continue;

      for (const muniNode of asNodes(prefNode.nextInquiryList)) {
        const municipality = typeof muniNode.content === "string" ? muniNode.content.trim() : "";
        const answerMessage = typeof muniNode.answerMessage === "string" ? muniNode.answerMessage : "";
        if (!municipality || !answerMessage) continue;

        const lines = answerMessage.split(/\r?\n/);
        const toolTitle = inferToolTitle(lines);
        const links: MunicipalChatbotLink[] = [];
        const notes: string[] = [];
        const descriptionLines: string[] = [];
        const seenUrls = new Set<string>();

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line === BOILERPLATE_HEADER) continue;

          if (/^※/.test(line)) {
            const note = line.replace(/^※[\s\u3000]*/u, "").trim();
            if (note) notes.push(note);
            continue;
          }

          const matches = [...line.matchAll(LINK_PATTERN)];
          if (matches.length) {
            for (const match of matches) {
              const url = validHttpUrl(match[2] ?? "");
              if (!url || seenUrls.has(url)) continue;
              seenUrls.add(url);
              const label = inferLinkLabel(match[1] ?? "", line, toolTitle, municipality);
              links.push({ label, url });
            }
            continue;
          }

          const cleaned = cleanLine(line);
          if (cleaned) descriptionLines.push(cleaned);
        }

        if (!links.length) continue;

        const id = "muni-cb-" + createHash("sha256").update(`${prefecture}\0${municipality}`).digest("hex").slice(0, 10);
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        entries.push({
          id,
          region,
          prefecture,
          municipality,
          links,
          ...(notes.length ? { notes } : {}),
          ...(descriptionLines.length ? { description: descriptionLines.join("\n") } : {}),
          originalText: answerMessage.trim(),
        });
      }
    }
  }

  return {
    sourceUrl: MUNICIPAL_CHATBOTS_SOURCE_URL,
    pageUrl: MUNICIPAL_CHATBOTS_PAGE_URL,
    fetchedAt,
    entries,
  };
}

export function loadMunicipalChatbotsSnapshot(filePath = MUNICIPAL_CHATBOTS_SNAPSHOT_PATH): MunicipalChatbotSnapshot {
  return JSON.parse(readFileSync(filePath, "utf8")) as MunicipalChatbotSnapshot;
}

export async function collectMunicipalChatbots(): Promise<MunicipalChatbotSnapshot> {
  try {
    const response = await getGovernment(MUNICIPAL_CHATBOTS_SOURCE_URL, 2 * 1024 * 1024);
    const raw = JSON.parse(response.bytes.toString("utf8")) as unknown;
    const snapshot = parseGovbotMunicipalChatbots(raw, new Date().toISOString());
    if (snapshot.entries.length < 100) {
      throw new Error(`Unexpectedly small municipal chatbot directory: ${snapshot.entries.length}`);
    }
    console.log(`Govbot municipal chatbots: ${snapshot.entries.length} local governments`);
    return snapshot;
  } catch (error) {
    console.warn(
      `Warning: failed to fetch ${MUNICIPAL_CHATBOTS_SOURCE_URL}, falling back to snapshot: ${error instanceof Error ? error.message : String(error)}`,
    );
    return loadMunicipalChatbotsSnapshot();
  }
}

export function municipalChatbotsToContacts(snapshot: MunicipalChatbotSnapshot): Contact[] {
  return snapshot.entries.map((record) => {
    const displayName = record.prefecture === record.municipality
      ? record.prefecture
      : `${record.prefecture} ${record.municipality}`;
    const operator = record.prefecture === record.municipality
      ? record.prefecture
      : `${record.prefecture}${record.municipality}`;
    const labels = record.links.map(({ label }) => label);
    const notesText = record.notes?.length ? record.notes.join(" ") : "";
    const serviceParts = [
      `${displayName}が提供する公式チャットボット・相談案内です（${labels.join("／")}）。`,
      `地域：${record.region}。`,
      notesText,
    ].filter(Boolean);
    const channels: ContactChannel[] = record.links.map(({ label, url }) => ({
      kind: /LINE/i.test(label) ? "web" : "chat",
      label,
      url,
    }));
    const chat = record.links.map(({ label, url }) => `<${label}, ${url}>`).join("\n");

    return {
      id: record.id,
      name: `${displayName}のチャットボット`,
      service: serviceParts.join(""),
      operator,
      chat,
      channels,
      context: "自治体のチャットボット",
      originalLabel: `${record.prefecture} / ${record.municipality}（自治体のチャットボット）`,
      originalText: record.originalText,
      sourceKind: "municipal-chatbot",
      region: record.region,
      prefecture: record.prefecture,
      municipality: record.municipality,
      sourceUrl: snapshot.pageUrl,
      sourceLabel: MUNICIPAL_CHATBOTS_SOURCE_LABEL,
      sourceLicense: MUNICIPAL_CHATBOTS_LICENSE,
    };
  });
}

export function municipalChatbotDirectoryEntry(snapshot: MunicipalChatbotSnapshot) {
  const prefCount = new Set(snapshot.entries.map(({ prefecture }) => prefecture)).size;
  const muniCount = snapshot.entries.length;
  return {
    id: "source-municipal-chatbots-directory",
    kind: "directory" as const,
    question: "自治体のチャットボット（都道府県・市区町村）",
    url: snapshot.pageUrl,
    sourceUrl: snapshot.pageUrl,
    answer: `デジタル庁・総務省 Govbot「自治体のチャットボットを探す」に掲載された${prefCount}都道府県・${muniCount}自治体の公式チャットボット・LINE案内を収録しています。このチャットで都道府県名や市区町村名（例：「横浜市のチャットボット」）を入力すると公式案内をお答えします。未掲載の自治体は各自治体の公式ホームページをご確認ください。`,
    detail: MUNICIPAL_CHATBOTS_SOURCE_LABEL,
    keywords: "自治体 チャットボット 市区町村 都道府県 地方公共団体 一覧 AIチャットボット 公式LINE 探す 相談窓口",
    sourcePublisher: "デジタル庁・総務省 Govbot",
    sourceRole: "distribution" as const,
  };
}
