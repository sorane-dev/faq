import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPage, escapeHtml, isSafeUrl, mergeConfig, runBuild, type MergeConfigInput } from "@sorane/core";
import { parseYaml } from "@sorane/okf";

import { govbotSource, type Collection, type Entry, type Snapshot } from "./model.ts";
import { correctGovbotTopic, govbotAdditionalGuides, govbotAgency } from "./govbot.ts";
import { reviewAnswer } from "./reviewed-answers.ts";
import { contactsData, contactsHome, contactTopic, contactUrl, extractContact } from "./contacts.ts";
import { renderContacts } from "./contact-pages.ts";
import {
  loadMunicipalChatbotsSnapshot,
  municipalChatbotDirectoryEntry,
  municipalChatbotsToContacts,
  MUNICIPAL_CHATBOTS_PAGE_URL,
} from "./municipal-chatbots.ts";
import { renderSourceList } from "./source-list.ts";
import { normalize } from "./static/search.mjs";
import { buildRelatedIndex } from "./static/related-search.mjs";
import { buildGovbotPack, buildOverlayPack, writeKnowledgePacks, type OverlayPackInput } from "./packs.ts";
import { isDefaultCloudflareProfile, resolveSemanticProfile } from "./semantic.mjs";

const semanticProfile = resolveSemanticProfile({
  profile: process.env.FAQ_AI_PROFILE,
  embeddingModel: process.env.FAQ_EMBEDDING_MODEL,
  dimensions: process.env.FAQ_EMBEDDING_DIMENSIONS,
});

interface Topic {
  key: string;
  label: string;
  entries: Entry[];
}

const cwd = import.meta.dirname;
const config = parseYaml(readFileSync(join(cwd, "sorane.yaml"), "utf8")) as MergeConfigInput;
const resolved = mergeConfig(config);
const site = resolved.site;
const rawArgs = process.argv.slice(2);
const args: string[] = [];
let overlayDir = process.env.FAQ_OVERLAY_DIR?.trim() || undefined;
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === "--overlay-dir" && i + 1 < rawArgs.length) {
    overlayDir = rawArgs[++i];
  } else if (arg.startsWith("--overlay-dir=")) {
    overlayDir = arg.slice("--overlay-dir=".length);
  } else {
    args.push(arg);
  }
}
const collection = args[0] === "--collection"
  ? JSON.parse(readFileSync(args[1] ?? join(cwd, ".sorane", "collection.json"), "utf8")) as Collection
  : undefined;
const snapshot: Snapshot = collection?.govbot ?? JSON.parse(execFileSync(
  "python3",
  [join(cwd, "import-govbot.py"), ...args],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
));
const govbotEntries = snapshot.entries.map(correctGovbotTopic);
const govbotContacts = govbotEntries.flatMap((entry) => {
  const contact = extractContact(entry);
  return contact ? [contact] : [];
});
const contactIds = new Set(govbotContacts.map(({ id }) => id));
const municipalChatbots = collection?.municipalChatbots ?? loadMunicipalChatbotsSnapshot();
const municipalContacts = municipalChatbotsToContacts(municipalChatbots);
const contacts = [...govbotContacts, ...municipalContacts];
const entries = [...govbotEntries.filter(({ id }) => !contactIds.has(id)), ...collection?.entries ?? []].map(reviewAnswer);
const sourcesById = new Map([govbotSource, ...collection?.sources ?? []].map((source) => [source.id, source]));
const countsBySource = new Map<string, number>();
const ids = new Set<string>();
for (const entry of [...snapshot.entries, ...collection?.entries ?? []]) {
  const id = entry.id.toLowerCase();
  const sourceId = entry.sourceId ?? govbotSource.id;
  if (!/^[a-z][a-z0-9-]*$/.test(id) || ids.has(id) || !sourcesById.has(sourceId)) {
    throw new Error(`Invalid, duplicate or unattributed FAQ: ${entry.id}`);
  }
  ids.add(id);
  if (!contactIds.has(entry.id)) {
    countsBySource.set(sourceId, (countsBySource.get(sourceId) ?? 0) + 1);
  }
}
const sources = [...sourcesById.values()].filter(({ id }) => countsBySource.has(id));

function provenance(entry: Entry) {
  const sourceId = entry.sourceId ?? govbotSource.id;
  const isGovbot = sourceId === govbotSource.id;
  return {
    sourceId,
    originalId: entry.originalId ?? entry.id,
    sourceUrl: entry.sourceUrl ?? snapshot.source,
    sourcePublisher: sourcesById.get(sourceId)!.publisher,
    sourceRole: isGovbot ? "distribution" : "original",
    ...(isGovbot ? govbotAgency(entry) : undefined),
  };
}
const content = join(cwd, ".sorane", "content");
const dist = join(cwd, "dist");
const dadsTokensCss = readFileSync(
  fileURLToPath(import.meta.resolve("@digital-go-jp/design-tokens/dist/tokens.css")),
  "utf8",
);
const mainCss = readFileSync(join(cwd, "templates", "default", "assets", "main.css"), "utf8");
const themeVersion = createHash("sha256").update(dadsTokensCss).update(mainCss).digest("hex").slice(0, 12);
const pageSize = 40;
const topicOrder = ["子育て", "マイナンバー", "医療保険", "税", "年金", "戸籍", "防災・災害対応"];
const majorTopicSlugs: Record<string, string> = {
  子育て: "childcare",
  マイナンバー: "mynumber",
  医療保険: "health-insurance",
  税: "tax",
  年金: "pension",
  戸籍: "family-register",
  "防災・災害対応": "disaster",
};
const nextActions: Record<string, [string, string]> = {
  子育て: ["子育ての制度・支援を確認する", "https://www.cfa.go.jp/policies/kokoseido/"],
  マイナンバー: ["マイナンバー制度の案内を確認する", "https://www.digital.go.jp/policies/mynumber"],
};

const relatedContactIds: Record<string, string> = { "D-e-03": "U-15", "D-e-06": "U-16" };
const contactsById = new Map(contacts.map((contact) => [contact.id, contact]));
const countFormat = new Intl.NumberFormat("ja-JP");
const shareFormat = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
}

function markdownText(text: string): string {
  return text.replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "\\$&");
}

const answerLink = /<([^<>]+?),\s*(https?:\/\/[^<>\s]+)>/gi;

function answerMarkdown(answer: string): string {
  let text = "";
  let offset = 0;
  for (const match of answer.matchAll(answerLink)) {
    const url = URL.parse(match[2]);
    text += markdownText(answer.slice(offset, match.index));
    if (!url || url.username || url.password) {
      text += markdownText(match[1]);
    } else {
      text += `[${markdownText(match[1].replace(/\s+/g, " ").trim())}](<${url.href}>)`;
    }
    offset = match.index + match[0].length;
  }
  return (text + markdownText(answer.slice(offset)))
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/([^\n])\n(?=[^\n])/g, "$1  \n");
}

function answerText(answer: string): string {
  return answer.replace(answerLink, "$1").replace(/\s+/g, " ").trim();
}

function doc(metadata: Record<string, unknown>, body: string): string {
  const frontmatter = Object.entries(metadata)
    .map(([name, value]) => `${name}: ${JSON.stringify(value)}`).join("\n");
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

function entryUrl(entry: Entry): string {
  return `/${entry.id.toLowerCase()}.html`;
}

function topicKey(label: string): string {
  return majorTopicSlugs[label] ?? `group-${createHash("sha256").update(label).digest("hex").slice(0, 12)}`;
}

function topicUrl(topic: Topic, page = 1): string {
  return `/topics/${topic.key}${page > 1 ? `-page-${page}` : ""}.html`;
}

function withReadingControls(page: string): string {
  return page
    .replace(/href="(?:\.\/|\/)assets\/main\.css"/, `href="/assets/main.css?v=${themeVersion}"`)
    .replace("</head>", `<script type="module" src="${readingScriptUrl}"></script>\n</head>`)
    .replace("</header>", `<label class="text-size" hidden>文字サイズ
  <select>
    <option value="normal">標準</option>
    <option value="large">大</option>
    <option value="extra-large">特大</option>
  </select>
</label>
</header>`)
    .replace("</footer>", `<nav class="footer-nav" aria-label="サイト情報">
  <a href="/data.html">FAQデータ</a>
  ${govbotContacts.length ? '<a href="/contact-data.html#contacts">窓口一覧</a>' : ""}
  <a href="/terms.html">利用規約</a>
  <a href="/accessibility.html">アクセシビリティ方針</a>
  <a href="/privacy.html">プライバシー・AI利用方針</a>
</nav>
</footer>`);
}

function html(path: string, title: string, bodyHtml: string, extraHead: string[] = []): void {
  const page = buildPage({
    title: path === "index.html" ? site.title : `${title} | ${site.title}`,
    siteTitle: site.title,
    description: site.description,
    canonicalUrl: `${site.base_url}${path === "index.html" ? "/" : `/${path}`}`,
    bodyHtml,
    rootPrefix: "/",
    lang: "ja",
    pageKind: "website",
    faviconUrl: site.favicon,
    headerSearchHtml: "",
    extraHead,
  });
  write(join(dist, path), withReadingControls(page));
}

function safeHrefAttr(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return "#";
  return escapeHtml(trimmed);
}

const collectedReferences = collection?.references ?? [];
const referenceUrls = new Set(collectedReferences.map(({ url }) => url));
const references = [...collectedReferences, ...govbotAdditionalGuides.filter(({ url }) => !referenceUrls.has(url))];
const referenceLabels = {
  faq: "FAQの原典", article: "解説", contact: "窓口一覧", index: "公式の案内",
  pdf: "PDF", review: "確認中", unavailable: "取得できなかった出典",
};
const officialDirectories = references.filter(({ kind, status }) => kind === "contact" && status !== "unavailable");
const linkedSources = Map.groupBy(references, ({ publisher }) => publisher);
const candidateCatalogue = references.length ? `
<section id="source-candidates">
  <h2>収集対象の公式サイト</h2>
  <p>${countFormat.format(references.length)}件の原典URLを掲載しています。本文の収録状況を出典ごとに確認できます。</p>
  <p><a href="/data/faq-sources-current.json">収集対象一覧（JSON）</a></p>
  ${[...linkedSources].sort(([a], [b]) => a.localeCompare(b, "ja")).map(([publisher, list]) => `<details>
    <summary>${escapeHtml(publisher)}（${countFormat.format(list.length)}件）</summary>
    <ul class="items">${list.map((source) => `<li><a href="${safeHrefAttr(source.url)}">${escapeHtml(source.title)}</a>
      <small>${referenceLabels[source.kind]} · ${source.snapshotAt ? "前回取得時の回答を収録" : source.status === "collected" ? "回答本文を収録"
        : source.status === "unavailable" ? "取得を確認できず" : "公式サイトへ案内"}</small></li>`).join("")}</ul>
  </details>`).join("")}
</section>` : "";

const topics = new Map<string, Topic>();
for (const entry of entries) {
  const label = entry.topic;
  if (!topics.has(label)) {
    const key = topicKey(label);
    topics.set(label, { key, label, entries: [] });
  }
  topics.get(label)!.entries.push(entry);
}
const orderedTopics = [
  ...topicOrder.map((label) => topics.get(label)).filter((topic): topic is Topic => topic !== undefined),
  ...[...topics.values()].filter(({ label }) => !topicOrder.includes(label)).sort((a, b) => a.label.localeCompare(b.label, "ja")),
];

rmSync(content, { force: true, recursive: true });
const govbotRoot = `/data/faq-${snapshot.date}`;
const dataRoot = "/data/faq-current";
const dateLabel = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "UTC" }).format(new Date(snapshot.date));
const entryCount = countFormat.format(entries.length);
const checkedDate = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "long", timeZone: "Asia/Tokyo",
});
const checkedLabel = collection && checkedDate.format(new Date(collection.checkedAt));
const sourceLabel = `総務省 Govbot FAQ（${dateLabel}時点）`;
const sourceTerms = govbotSource.license;
const sourceSummary = collection
  ? `${sources.length}件の公式出典からFAQを収録しています。`
  : `総務省 Govbot の${dateLabel}版を収録しています。`;
const originalLinks = renderSourceList(sources, countsBySource);
const generatorRepository = "https://github.com/sorane-dev/sites";
const generatorLinkLabel = "サイト生成ツールのソースコード（GitHub）";
const distributions = [
  { title: "整形済み CSV", format: "CSV", accessURL: `${dataRoot}.csv` },
  { title: "整形済み JSON", format: "JSON", accessURL: `${dataRoot}.json` },
  { title: "分野別 OKFC の一覧", format: "JSON", accessURL: "/okf/registry.json" },
  { title: "ローカルRAG向けパック一覧（Govbot）", format: "JSON", accessURL: "/packs/registry.json" },
  { title: "総務省の原本（Excel）", format: "XLSX", accessURL: snapshot.workbook },
];
function isoDateOnly(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString().slice(0, 10);
}
for (const entry of entries) {
  const topic = topics.get(entry.topic)!;
  const question = entry.question.replace(/\s+/g, " ");
  const { sourceId, sourceRole, sourceUrl: originUrl, originalId, agency, agencyUrl } = provenance(entry);
  const source = sourcesById.get(sourceId)!;
  const sourceDate = source.snapshotAt ? ` · ${checkedDate.format(new Date(source.snapshotAt))}取得の保存版` :
    entry.sourceId && checkedLabel ? ` · ${checkedLabel}確認` : "";
  const expiresIso = isoDateOnly(entry.expiresAt);
  const expiryNote = expiresIso ? ` · 掲載期限目安: ${checkedDate.format(new Date(expiresIso))}` : "";
  const originLabel = sourceRole === "distribution" ? sourceLabel : `${source.publisher}「${source.title}」`;
  const next = agency && agencyUrl ? [`${agency}の公式案内を確認する`, agencyUrl]
    : sourceRole === "original" ? ["公式の回答を確認する", originUrl]
      : nextActions[entry.topic] ?? ["Govbotの配布ページを確認する", snapshot.source];
  const contact = contactsById.get(relatedContactIds[entry.id]);
  const body = [
    `## ${markdownText(question)} {#answer}`,
    answerMarkdown(entry.answer),
    "### 次の案内",
    `- [${next[0]}](<${next[1]}>)`,
    ...(govbotContacts.length ? [contact
      ? `- [窓口情報を見る — ${markdownText(contact.name)}](${contactUrl(contact.id)})`
      : `- [窓口一覧](${contactsHome})`] : []),
    `- [${markdownText(entry.topic)}の質問一覧](${topicUrl(topic)})`,
    "- [すべてのFAQを探す](/)",
    ...(agency ? [`**制度の案内機関** ${agency}`] : []),
    `**${sourceRole === "distribution" ? "回答データの配布元" : "出典"}** [${markdownText(originLabel)}](<${originUrl}>) · ID ${markdownText(originalId)} · [利用条件](<${source.license}>)${sourceDate}${expiryNote}

掲載内容は閲覧用に整形しています。図表や最新の情報は公式ページをご確認ください。`,
  ].join("\n\n").replace(/\n\n- \[/g, "\n- [");
  write(join(content, topic.key, `${entry.id.toLowerCase()}.md`), doc({
    type: "faq", title: question, tags: [entry.topic], profile: "sorane-okf/0.3",
    sources: [{ title: originLabel, resource: originUrl, id: originalId, license: source.license }],
  }, body));
}

write(join(content, "index.md"), doc({ type: "index", title: site.title }, site.description));
write(join(content, "data.md"), doc({
  type: "dataset", title: "FAQデータ", identifier: collection ? "sorane-government-faq" : `govbot-faq-${snapshot.date}`,
  description: `${entryCount}件・${topics.size}分野のFAQを公開用に整形したデータです。`,
  resource: site.base_url + dataRoot + ".json",
  license: collection ? site.base_url + "/data.html#sources" : sourceTerms,
  sources: sources.map(({ title, url, license }) => ({ title, resource: url, license })),
  publisher: { name: "空音", url: "https://sorane.dev" },
  profile: "sorane-okf/0.3",
  distributions,
  schema: [
    { name: "ID", type: "string", required: true, description: "FAQの識別子" },
    { name: "第一階層", type: "string", required: true, description: "分野（カテゴリ）" },
    { name: "問い", type: "string", required: true, description: "質問文" },
    { name: "回答", type: "string", required: true, description: "回答本文" },
    { name: "回答ページ", type: "string", required: true, description: "公開回答ページのURL" },
    { name: "原典ID", type: "string", required: true, description: "原典での質問ID" },
    { name: "出典URL", type: "string", required: true, description: "出典の公式URL" },
    { name: "出典機関", type: "string", required: true, description: "出典機関名" },
    { name: "出典の役割", type: "string", required: true, description: "原典または配布元の区分" },
    { name: "制度の案内機関", type: "string", required: false, description: "制度の所管・案内機関名" },
    { name: "公式案内URL", type: "string", required: false, description: "制度の公式案内ページURL" },
  ],
}, `${sourceSummary}
各データの利用条件は、出典に記載しています。掲載内容は閲覧用に整形しています。

- [FAQを探す](/)
- [データカタログ（DCAT）](/catalog-dcat.jsonld)
- [${generatorLinkLabel}](${generatorRepository})`));

if (govbotContacts.length) {
  write(join(content, "contact-data.md"), doc({
    type: "dataset", title: "窓口データ", identifier: "sorane-government-contacts",
    description: `総務省 Govbot ${dateLabel}版から整形した${countFormat.format(govbotContacts.length)}件の窓口データです。`,
    resource: site.base_url + contactsData,
    license: sourceTerms,
    publisher: { name: "空音", url: "https://sorane.dev" },
    sources: [{ title: sourceLabel, resource: snapshot.source, license: sourceTerms }],
    profile: "sorane-okf/0.3",
    distributions: [{ title: "窓口データ", format: "JSON", accessURL: contactsData }],
  }, `[${govbotSource.title}](${snapshot.source})の窓口案内を閲覧用に整形しています。

- [窓口一覧](${contactsHome})
- [窓口データ（JSON）](${contactsData})`));
}

await runBuild({
  cwd,
  config: {
    ...resolved,
    build: {
      ...resolved.build,
      okfc: {
        site: false, auto_directories: false,
        units: orderedTopics.map((topic) => ({
          id: topic.key, title: topic.label, match: { dirs: [topic.key] },
        })),
      },
    },
  },
  clean: true,
});
write(join(dist, "assets", "main.css"), `${dadsTokensCss}\n${mainCss}`);
for (const topic of orderedTopics) {
  if (!existsSync(join(dist, "okf", "units", `${topic.key}.okfc`))) {
    throw new Error(`The OKFC pack for ${topic.label} was not generated`);
  }
}
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
function publishRows(path: string, records: Entry[], combined: boolean) {
  const publicEntries = records.map((entry) => ({
    ...entry,
    url: site.base_url + entryUrl(entry),
    ...(combined ? provenance(entry) : {}),
  }));
  const metadata = combined
    ? { checkedAt: collection?.checkedAt, sources, govbot: { workbook: snapshot.workbook, date: snapshot.date, sha256: snapshot.sha256 } }
    : { source: snapshot.source, workbook: snapshot.workbook, date: snapshot.date, sha256: snapshot.sha256 };
  write(join(dist, `${path}.json`), JSON.stringify({ ...metadata, entries: publicEntries }, null, 2) + "\n");
  write(join(dist, `${path}.csv`), [
    "ID,第一階層,問い,回答,回答ページ" + (combined ? ",原典ID,出典URL,出典機関,出典の役割,制度の案内機関,公式案内URL" : ""),
    ...publicEntries.map(({ id, topic, question, answer, url, originalId, sourceUrl, sourcePublisher, sourceRole, agency, agencyUrl }) =>
      [id, topic, question, answer, url, ...(combined
        ? [originalId!, sourceUrl!, sourcePublisher!, sourceRole === "distribution" ? "配布元" : "原典", agency ?? "", agencyUrl ?? ""]
        : [])].map(csvCell).join(",")),
  ].join("\r\n") + "\r\n");
}
publishRows(govbotRoot, govbotEntries, false);
publishRows(dataRoot, entries, true);

const faqIndex = entries.map((entry) => {
  const { sourceId, sourceUrl, sourcePublisher, sourceRole, agency, agencyUrl } = provenance(entry);
  const attribution = sourceRole === "distribution" ? `${sourcePublisher} Govbot（配布元）` : sourcePublisher;
  const rawSnapshotAt = sourcesById.get(sourceId)?.snapshotAt;
  const snapshotAt = isoDateOnly(rawSnapshotAt);
  const verifiedAt = isoDateOnly(entry.verifiedAt)
    ?? snapshotAt
    ?? (sourceId === govbotSource.id ? isoDateOnly(snapshot.date) : isoDateOnly(collection?.checkedAt) ?? isoDateOnly(snapshot.date));
  const effectiveFrom = isoDateOnly(entry.effectiveFrom);
  const expiresAt = isoDateOnly(entry.expiresAt);
  return {
    id: entry.id,
    kind: "faq",
    topic: entry.topic,
    url: entryUrl(entry),
    question: entry.question.replace(/\s+/g, " "),
    answer: answerText(entry.answer),
    detail: [entry.topic, agency, attribution, rawSnapshotAt && `${checkedDate.format(new Date(rawSnapshotAt))}取得の保存版`].filter(Boolean).join(" · "),
    sourceUrl, sourcePublisher, sourceRole, agency, agencyUrl,
    answerStatus: entry.answerStatus, answerReferralUrl: entry.answerReferralUrl,
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(snapshotAt ? { snapshotAt } : {}),
    ...(effectiveFrom ? { effectiveFrom } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(relatedContactIds[entry.id] ? { relatedContactId: relatedContactIds[entry.id] } : {}),
  };
});
const contactIndex = contacts.map((contact) => ({
  id: contact.id,
  kind: "contact",
  url: contact.sourceKind === "municipal-chatbot"
    ? (contact.channels[0]?.url ?? contact.sourceUrl ?? snapshot.source)
    : contactUrl(contact.id),
  question: contact.name,
  answer: answerText(contact.service),
  keywords: answerText([
    contact.originalLabel, contact.operator, contact.phone, contact.hours, contact.address, contact.email, contact.fax,
    contact.region, contact.prefecture, contact.municipality,
    contact.sourceKind === "municipal-chatbot" ? "自治体 チャットボット 市区町村 AIチャットボット 地方公共団体" : undefined,
    ...contact.channels.flatMap((channel) => channel.kind === "phone" ? [channel.number] : [channel.label, channel.url]),
  ].filter(Boolean).join(" ")),
  contact: {
    channels: contact.channels,
    phone: contact.phone && !contact.channels.some(({ kind }) => kind === "phone") ? answerText(contact.phone) : undefined,
    hours: contact.hours && answerText(contact.hours),
    address: contact.address && answerText(contact.address),
    email: contact.email && answerText(contact.email),
    fax: contact.fax && answerText(contact.fax),
  },
  detail: contact.operator?.split("\n")[0],
  sourceUrl: contact.sourceUrl ?? snapshot.source,
  sourcePublisher: contact.sourceLabel ?? govbotSource.publisher,
  sourceRole: "distribution",
}));
const employmentBenefitsUrl = "https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/0000139508.html";
const questionKey = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();
const employmentBenefitQuestions = new Set(faqIndex
  .filter(({ sourceUrl }) => sourceUrl.split("#", 1)[0] === employmentBenefitsUrl)
  .map(({ question }) => questionKey(question)));
const referenceIndex = [
  ...references.flatMap((source) => {
    if (source.status === "collected" || source.status === "unavailable" ||
        source.kind === "index" || source.kind === "review") return [];
    const questions = source.questions?.length ? source.questions : [{ title: source.title, url: source.url }];
    // Both agencies list some of the same employment benefit questions.
    const uniqueQuestions = source.url === "https://www.hellowork.mhlw.go.jp/help/question05.html"
      ? questions.filter(({ title }) => !employmentBenefitQuestions.has(questionKey(title)))
      : questions;
    return uniqueQuestions.map(({ title, url }) => ({
      id: "source-" + createHash("sha256").update(url + "\0" + title).digest("hex").slice(0, 20),
      kind: source.kind === "contact" ? "directory" : "source",
      question: title, url, sourceUrl: url,
      answer: source.kind === "contact" ? "相談先と連絡方法は公式の窓口一覧でご確認ください。" : "詳しくは公式ページをご確認ください。",
      detail: source.publisher, keywords: source.title, sourcePublisher: source.publisher, sourceRole: "original",
    }));
  }),
  ...(municipalChatbots.entries.length ? [municipalChatbotDirectoryEntry(municipalChatbots)] : []),
];
if (references.length) write(join(dist, "data/faq-sources-current.json"),
  JSON.stringify({ checkedAt: collection?.checkedAt, sources: references }, null, 2) + "\n");
const searchRecords = [...faqIndex, ...contactIndex, ...referenceIndex];
const indexJson = JSON.stringify(searchRecords);
const indexHash = createHash("sha256").update(indexJson).digest("hex").slice(0, 16);
const indexUrl = `/data/search-${indexHash}.json`;
write(join(dist, indexUrl), indexJson);
const relatedJson = JSON.stringify(buildRelatedIndex(searchRecords, normalize));
const relatedHash = createHash("sha256").update(indexHash).update(relatedJson).digest("hex").slice(0, 16);
const relatedUrl = `/data/related-${relatedHash}.json`;
write(join(dist, relatedUrl), relatedJson);
const govbotFaqs = entries.filter((entry) => (entry.sourceId ?? govbotSource.id) === govbotSource.id);
const govbotPack = buildGovbotPack({
  baseUrl: site.base_url,
  checkedAt: collection?.checkedAt ?? snapshot.date,
  snapshot,
  govbotFaqs,
  contacts: govbotContacts,
  relatedContactIds,
  govbotAgency,
  entryUrl,
  contactUrl,
});
const overlayPacks = overlayDir
  ? readdirSync(resolve(overlayDir))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => {
        const input = JSON.parse(readFileSync(join(resolve(overlayDir), name), "utf8")) as OverlayPackInput;
        return buildOverlayPack(input);
      })
  : [];
const writtenPacks = writeKnowledgePacks(dist, [govbotPack, ...overlayPacks], collection?.checkedAt ?? snapshot.date);

const webmcpPages = [
  ...faqIndex.map((entry) => ({
    url: entry.url.replace(/^\//, ""), title: entry.question, doc_type: "faq", lang: "ja",
    tags: [], body: entry.answer, body_format: "text", sections: [],
    sources: entry.sourceUrl ? [{ title: entry.sourcePublisher ?? entry.sourceUrl, resource: entry.sourceUrl }] : [],
    verified: [],
    passages: [{ id: entry.id, heading_id: null, heading: [entry.question], text: entry.answer,
      sources: entry.sourceUrl ? [{ title: entry.sourcePublisher ?? entry.sourceUrl, resource: entry.sourceUrl }] : [] }],
  })),
  ...contactIndex.filter((contact) => contact.url.startsWith("/")).map((contact) => ({
    url: contact.url.replace(/^\//, ""), title: contact.question, doc_type: "reference", lang: "ja",
    tags: [], body: contact.answer, body_format: "text", sections: [],
    sources: [{ title: contact.sourcePublisher, resource: contact.sourceUrl }], verified: [],
    passages: [{ id: contact.id, heading_id: null, heading: [contact.question], text: contact.answer,
      sources: [{ title: contact.sourcePublisher, resource: contact.sourceUrl }] }],
  })),
  ...(govbotContacts.length ? [{
    url: "contact-data.html", title: "窓口データ", doc_type: "dataset", lang: "ja", tags: [],
    body: `総務省 Govbot ${dateLabel}版から整形した${countFormat.format(govbotContacts.length)}件の窓口データです。`,
    body_format: "text", sections: [],
    sources: [{ title: sourceLabel, resource: snapshot.source, license: sourceTerms }], verified: [],
    passages: [],
    dataset: {
      description: `総務省 Govbot ${dateLabel}版から整形した${countFormat.format(govbotContacts.length)}件の窓口データです。`,
      license: { id: sourceTerms },
      publisher: { name: "空音", url: "https://sorane.dev" },
      distributions: [{ title: "窓口データ", format: "JSON", accessURL: contactsData, media_type: "application/json" }],
    },
  }] : []),
];
write(join(dist, "assets/webmcp-content.json"), JSON.stringify({
  schema_version: 1,
  features: { find_passages: true, read_page: true, datasets: true, knowledge_packs: true },
  pages: webmcpPages,
  packs: orderedTopics.map((topic) => ({
    id: topic.key, path: `okf/units/${topic.key}.okfc`, title: topic.label,
    concept_count: topic.entries.length,
    pages: topic.entries.map((entry) => entryUrl(entry).replace(/^\//, "")),
  })),
}));

function hashedModule(name: string, source: string): string {
  const url = `/static/${name}-${createHash("sha256").update(source).digest("hex").slice(0, 16)}.mjs`;
  write(join(dist, url), source);
  return url;
}

const readingScriptUrl = hashedModule("reading", readFileSync(join(cwd, "static", "reading.mjs"), "utf8"));
const voiceScriptUrl = hashedModule("voice", readFileSync(join(cwd, "static", "voice.mjs"), "utf8"));
const voiceScript = `<script type="module" src="${voiceScriptUrl}"></script>`;

const generatedReadingPages = entries.map((entry) => entryUrl(entry));
if (govbotContacts.length) generatedReadingPages.push("/contact-data.html");
for (const url of generatedReadingPages) {
  const path = join(dist, url);
  write(path, withReadingControls(readFileSync(path, "utf8")));
}

const webmcpSpecifier = "@sorane/search/assets/webmcp.mjs";
const webmcpScriptUrl = hashedModule("webmcp", readFileSync(fileURLToPath(import.meta.resolve(webmcpSpecifier)), "utf8"));
const relatedScriptUrl = hashedModule("related-search", readFileSync(join(cwd, "static", "related-search.mjs"), "utf8"));
const offlineDataUrl = hashedModule("offline-data", readFileSync(join(cwd, "static", "offline-data.mjs"), "utf8"));
const offlineModule = (name: string) => readFileSync(join(cwd, "static", `${name}.mjs`), "utf8")
  .replace('"./offline-data.mjs"', JSON.stringify(offlineDataUrl));
const pwaScriptUrl = hashedModule("pwa", offlineModule("pwa"));
const offlineDetailUrl = hashedModule("offline-detail", offlineModule("offline-detail"));
write(join(dist, "sw.js"), offlineModule("offline-sw"));
const searchScriptUrl = hashedModule("search", readFileSync(join(cwd, "static", "search.mjs"), "utf8")
  .replace('"./related-search.mjs"', JSON.stringify(relatedScriptUrl)));
const chatMenuPayload = {
  checkedAt: collection?.checkedAt ?? snapshot.date,
  totalFaqs: entries.length,
  totalContacts: govbotContacts.length,
  majorTopics: orderedTopics.slice(0, 8).map((topic) => ({
    key: topic.key,
    label: topic.label,
    count: topic.entries.length,
    url: topicUrl(topic),
    samples: topic.entries.slice(0, 6).map((entry) => ({
      id: entry.id,
      question: entry.question.replace(/\s+/g, " "),
      url: entryUrl(entry),
    })),
  })),
  otherTopics: orderedTopics.slice(8).map((topic) => ({
    key: topic.key,
    label: topic.label,
    count: topic.entries.length,
    url: topicUrl(topic),
    samples: topic.entries.slice(0, 6).map((entry) => ({
      id: entry.id,
      question: entry.question.replace(/\s+/g, " "),
      url: entryUrl(entry),
    })),
  })),
};
const chatMenuJson = JSON.stringify(chatMenuPayload);
const chatMenuHash = createHash("sha256").update(chatMenuJson).digest("hex").slice(0, 16);
const chatMenuUrl = `/data/chat-menu-${chatMenuHash}.json`;
write(join(dist, chatMenuUrl), chatMenuJson);
const localAiScriptUrl = hashedModule("local-ai", readFileSync(join(cwd, "static", "local-ai.mjs"), "utf8"));
const packOverlayScriptUrl = hashedModule("pack-overlay", readFileSync(join(cwd, "static", "pack-overlay.mjs"), "utf8"));
const speechScriptUrl = hashedModule("speech", readFileSync(join(cwd, "static", "speech.mjs"), "utf8"));
const chatRetrievalScriptUrl = hashedModule("chat-retrieval", readFileSync(join(cwd, "static", "chat-retrieval.mjs"), "utf8")
  .replace('"./search.mjs"', JSON.stringify(searchScriptUrl))
  .replace('"./local-ai.mjs"', JSON.stringify(localAiScriptUrl)));
const chatScriptUrl = hashedModule("chat", readFileSync(join(cwd, "static", "chat.mjs"), "utf8")
  .replace(JSON.stringify(webmcpSpecifier), JSON.stringify(webmcpScriptUrl))
  .replace('"./chat-retrieval.mjs"', JSON.stringify(chatRetrievalScriptUrl))
  .replace('"./search.mjs"', JSON.stringify(searchScriptUrl))
  .replace('"./local-ai.mjs"', JSON.stringify(localAiScriptUrl))
  .replace('"./pack-overlay.mjs"', JSON.stringify(packOverlayScriptUrl))
  .replace('"./speech.mjs"', JSON.stringify(speechScriptUrl))
  .replace('"./related-search.mjs"', JSON.stringify(relatedScriptUrl))
  .replace('"./offline-data.mjs"', JSON.stringify(offlineDataUrl)));

const topicsByCount = [...orderedTopics].sort((a, b) => b.entries.length - a.entries.length);
const share = (count: number) => shareFormat.format(count / entries.length);
html("index.html", site.title, `
<section class="chat-app" aria-labelledby="chat-heading"${collection ? ` data-checked-at="${escapeHtml(collection.checkedAt)}"` : ""}>
  <header class="chat-bar">
    <div class="chat-bar-title">
      <h1 id="chat-heading">行政相談チャット</h1>
    </div>
    <div class="chat-bar-actions">
      <button type="button" id="chat-tts-toggle" class="chat-bar-btn chat-tts-toggle" aria-pressed="false" hidden>自動読み上げ</button>
      <button type="button" id="chat-reset" class="chat-bar-btn">はじめから</button>
    </div>
  </header>
  <div id="chat-overlay-picker" class="chat-overlay-picker" hidden></div>
  <div id="chat-ai-banner" class="chat-ai-banner" hidden>
    <p id="chat-ai-banner-text" role="status">端末内AIを準備すると、要約や該当FAQの選定を行えます。</p>
    <button type="button" id="chat-ai-setup" class="secondary">端末内AIを準備する</button>
  </div>
  <div id="chat-overlay-banner" class="chat-overlay-banner" role="status" hidden></div>
  <div id="chat-log" class="chat-log" role="log" aria-live="polite" aria-relevant="additions text"></div>
  <form id="chat-form" class="chat-composer" data-index="${indexUrl}" data-related="${relatedUrl}" data-menu="${chatMenuUrl}" data-lang="ja" data-webmcp-content="/assets/webmcp-content.json" data-webmcp-tools="read_page find_passages list_pages get_dataset get_knowledge_pack" hidden>
    <label for="chat-input" class="sr-only">ご質問を入力してください</label>
    <div class="chat-input-box">
      <input id="chat-input" type="search" enterkeyhint="send" maxlength="160" autocomplete="off" placeholder="ご質問を入力してください。">
      <div class="chat-input-actions">
        <button type="button" class="chat-icon-btn chat-voice-btn" data-voice-state="idle" aria-label="音声で入力" aria-pressed="false" aria-describedby="voice-status" title="音声で入力" hidden>
          <svg class="icon-mic" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="9" y="2" width="6" height="11" rx="3"></rect>
            <path d="M5 10v2a7 7 0 0 0 14 0v-2"></path>
            <line x1="12" y1="19" x2="12" y2="22"></line>
          </svg>
          <svg class="icon-stop" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor">
            <rect x="6" y="6" width="12" height="12" rx="2"></rect>
          </svg>
        </button>
        <button type="submit" class="chat-icon-btn chat-submit-btn" aria-label="送信" title="送信" hidden disabled>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 19V5"></path>
            <path d="M6 11l6-6 6 6"></path>
          </svg>
        </button>
      </div>
    </div>
    <div id="chat-pii-warning" class="chat-pii-warning" role="alert" hidden></div>
    <p id="voice-status" class="voice-status" role="status"></p>
    <p id="chat-note" class="chat-note">名前、住所、収入、マイナンバーなどの個人情報は入力しないでください。回答は一般的な事項の案内であり、最新・個別の内容は公式ページや窓口でご確認ください。ご利用前に<a href="/terms.html">利用規約</a>をご確認ください。</p>
  </form>
  <noscript><p class="chat-noscript">チャット画面を使うにはJavaScriptを有効にしてください。<a href="/data.html#breakdown">分野別のFAQ</a>${govbotContacts.length ? 'や<a href="/contact-data.html#contacts">窓口一覧</a>' : ""}も閲覧できます。</p></noscript>
</section>`, [
  '<link rel="manifest" href="/manifest.webmanifest">',
  '<link rel="apple-touch-icon" href="/static/faq-icon-192.png">',
  '<meta name="theme-color" content="#0017c1">',
  `<link rel="modulepreload" href="${localAiScriptUrl}">`,
  `<script type="module" src="${chatScriptUrl}"></script>`,
  voiceScript,
  `<script type="module" src="${pwaScriptUrl}"></script>`,
]);

const embedCoreSource = readFileSync(join(cwd, "static", "embed-core.mjs"), "utf8")
  .replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b)/gm, "");
const embedLoaderSource = readFileSync(join(cwd, "static", "embed-loader.js"), "utf8");
write(join(dist, "embed.js"), `(() => {\n"use strict";\n${embedCoreSource}\n${embedLoaderSource}\n})();\n`);

write(join(dist, "embed.html"), `<!DOCTYPE html>
<html lang="ja" class="embed-page">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(site.title)}</title>
<link rel="stylesheet" href="/assets/main.css?v=${themeVersion}">
<link rel="modulepreload" href="${localAiScriptUrl}">
<script type="module" src="${chatScriptUrl}"></script>
</head>
<body class="embed-body">
<main class="embed-main">
<section class="chat-app chat-app--embed" aria-labelledby="chat-heading"${collection ? ` data-checked-at="${escapeHtml(collection.checkedAt)}"` : ""}>
  <header class="chat-bar">
    <div class="chat-bar-title">
      <h1 id="chat-heading">くらしの行政FAQ</h1>
    </div>
    <div class="chat-bar-actions">
      <button type="button" id="chat-tts-toggle" class="chat-bar-btn chat-tts-toggle" aria-pressed="false" hidden>自動読み上げ</button>
      <button type="button" id="chat-reset" class="chat-bar-btn">はじめから</button>
    </div>
  </header>
  <div id="chat-overlay-picker" class="chat-overlay-picker" hidden></div>
  <div id="chat-ai-banner" class="chat-ai-banner" hidden>
    <p id="chat-ai-banner-text" role="status">端末内AIを準備すると、要約や該当FAQの選定を行えます。</p>
    <button type="button" id="chat-ai-setup" class="secondary">端末内AIを準備する</button>
  </div>
  <div id="chat-overlay-banner" class="chat-overlay-banner" role="status" hidden></div>
  <div id="chat-log" class="chat-log" role="log" aria-live="polite" aria-relevant="additions text"></div>
  <form id="chat-form" class="chat-composer" data-embed="true" data-index="${indexUrl}" data-related="${relatedUrl}" data-menu="${chatMenuUrl}" data-lang="ja" hidden>
    <label for="chat-input" class="sr-only">ご質問を入力してください</label>
    <div class="chat-input-box">
      <input id="chat-input" type="search" enterkeyhint="send" maxlength="160" autocomplete="off" placeholder="ご質問を入力してください。">
      <div class="chat-input-actions">
        <button type="submit" class="chat-icon-btn chat-submit-btn" aria-label="送信" title="送信" hidden disabled>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 19V5"></path>
            <path d="M6 11l6-6 6 6"></path>
          </svg>
        </button>
      </div>
    </div>
    <div id="chat-pii-warning" class="chat-pii-warning" role="alert" hidden></div>
    <p id="voice-status" class="voice-status" role="status"></p>
    <p id="chat-note" class="chat-note">名前、住所、収入、マイナンバーなどの個人情報は入力しないでください。回答は一般的な事項の案内であり、最新・個別の内容は公式ページや窓口でご確認ください。ご利用前に<a href="/terms.html" target="_blank" rel="noopener noreferrer">利用規約</a>をご確認ください。</p>
  </form>
  <noscript><p class="chat-noscript">チャット画面を使うにはJavaScriptを有効にしてください。</p></noscript>
</section>
</main>
</body>
</html>
`);

const icons = [192, 512].map((size) => {
  const src = `/static/faq-icon-${size}.png`;
  copyFileSync(join(cwd, src), join(dist, src));
  return { src, sizes: `${size}x${size}`, type: "image/png" };
});
copyFileSync(join(cwd, "static", "favicon.ico"), join(dist, "favicon.ico"));
write(join(dist, "manifest.webmanifest"), JSON.stringify({
  id: "/", start_url: "/", scope: "/", display: "standalone", lang: "ja",
  name: site.title, short_name: "行政FAQ", background_color: "#ffffff", theme_color: "#0017c1", icons,
}));

const offlineDetail = "offline-detail.html";
html(offlineDetail, "保存済みFAQ・窓口", `
<p class="breadcrumb"><a href="/">チャットに戻る</a></p>
<article class="question-page">
  <p id="offline-date">オフライン</p>
  <h1 id="offline-title">保存済みのページがありません</h1>
  <div id="offline-content"><p>トップページから保存済みのFAQや窓口を探せます。</p></div>
</article>`, ['<meta name="robots" content="noindex">', `<script type="module" src="${offlineDetailUrl}"></script>`]);

for (const topic of orderedTopics) {
  const pages = Math.ceil(topic.entries.length / pageSize);
  for (let page = 1; page <= pages; page++) {
    const links = topic.entries.slice((page - 1) * pageSize, page * pageSize).map((entry) =>
      `<li><a href="${entryUrl(entry)}">${escapeHtml(entry.question.replace(/\s+/g, " "))}</a></li>`).join("\n");
    const pager = pages > 1 ? `<nav class="pager" aria-label="一覧のページ">
      ${page > 1 ? `<a class="secondary" href="${topicUrl(topic, page - 1)}">前のページ</a>` : ""}
      <span>${page} / ${pages}</span>
      ${page < pages ? `<a class="secondary" href="${topicUrl(topic, page + 1)}">次のページ</a>` : ""}
    </nav>` : "";
    const title = page === 1 ? topic.label : `${topic.label}（${page}ページ）`;
    html(topicUrl(topic, page).slice(1), title, `
<p class="breadcrumb"><a href="/data.html#breakdown">分野一覧</a> / ${escapeHtml(topic.label)}</p>
<section class="topic-page"><h1>${escapeHtml(topic.label)}</h1><p>${topic.entries.length.toLocaleString("ja-JP")}件の公開FAQ · <a href="/okf/units/${topic.key}.okfc">分野データ（OKFC）</a></p>
<ol class="items topic-items" start="${(page - 1) * pageSize + 1}">${links}</ol>${pager}</section>`);
  }
}

html("data.html", "FAQデータ", `
<p class="breadcrumb"><a href="/">FAQを探す</a> / FAQデータ</p>
<article class="dataset-page">
  <h1>FAQデータ</h1>
  <p class="summary-count">${topics.size}分野・${entryCount}件${checkedLabel ? ` <span>／</span> ${checkedLabel}確認` : ""}</p>
  <p>${escapeHtml(sourceSummary)}</p>
  <section id="offline-settings" class="offline-settings" aria-labelledby="offline-heading" hidden>
    <h2 id="offline-heading">オフラインで使う</h2>
    <p role="status"></p>
    <button id="save-offline" class="secondary" type="button">オフライン用データを保存</button>
    <button id="install-app" class="secondary" type="button" hidden>アプリをインストール</button>
  </section>
  <h2>ダウンロード</h2>
  <ul class="items">${distributions.map((dist) => `<li><a href="${safeHrefAttr(dist.accessURL)}">${escapeHtml(dist.title)}</a></li>`).join("")}</ul>
  <p>CSV・JSONには分野、問い、回答、回答ページURLと原典のURLを収録しています。OKFC（SQLite）は分野別です。</p>
  ${govbotContacts.length ? '<p>窓口の名称、連絡手段、受付時間などは<a href="/contact-data.html">窓口一覧・データ</a>で閲覧・配布しています。</p>' : ""}
  <h2 id="breakdown">分野別の内訳</h2>
  <table class="breakdown-table">
    <caption>分野ごとの収録件数と、全FAQに占める割合</caption>
    <thead><tr><th scope="col">分野</th><th scope="col">件数</th><th scope="col">割合</th></tr></thead>
    <tbody>${topicsByCount.map((topic) => `<tr><th scope="row"><a href="${topicUrl(topic)}">${escapeHtml(topic.label)}</a></th><td>${countFormat.format(topic.entries.length)}件</td><td>${share(topic.entries.length)}</td></tr>`).join("\n")}</tbody>
    <tfoot><tr><th scope="row">合計</th><td>${entryCount}件</td><td>${share(entries.length)}</td></tr></tfoot>
  </table>
  <h2 id="sources">FAQ本文の出典と利用条件</h2>
  <p>出典の内容を閲覧用に整形しました。総務省 Govbot は${dateLabel}版を収録しています。</p>
  <p>Govbotの配布元は総務省です。制度の案内機関を確認できたFAQには、公式案内へのリンクも掲載しています。原本の分野に誤りを確認した場合は、公式案内と照合して分類を補正しています。</p>
  <ul class="items" id="faq-sources">${originalLinks}</ul>
  <p><a href="/catalog-dcat.jsonld">データカタログ（DCAT JSON-LD）</a> · <a href="/catalog-dcat.ttl">DCAT（Turtle）</a> · <a href="/datapackage.json">Frictionless Data Package</a> · <a href="/csvw/data-metadata.json">CSVW メタデータ</a> · <a href="/policy.odrl.jsonld">利用ポリシー（ODRL 2.2）</a> · <a href="/.well-known/tdmrep.json">TDMRep</a></p>
  ${candidateCatalogue}
  <p><a href="${generatorRepository}">${generatorLinkLabel}</a></p>
</article>`, [`<script type="module" src="${pwaScriptUrl}"></script>`]);

html("accessibility.html", "アクセシビリティ方針・試験結果", `
<p class="breadcrumb"><a href="/">FAQを探す</a> / アクセシビリティ方針・試験結果</p>
<article class="policy-page">
  <h1>アクセシビリティ方針・試験結果</h1>
  <p>「くらしの行政FAQ」は、JIS X 8341-3:2016「高齢者・障害者等配慮設計指針－情報通信における機器，ソフトウェア及びサービス－第3部：ウェブコンテンツ」の<strong>適合レベル AA（WCAG 2.1 AA 相当）</strong>を目標に設計・運用しています。</p>
  <h2>主な対応内容</h2>
  <ul>
    <li>デジタル庁デザインシステム（<code>@digital-go-jp/design-tokens</code>）のカラートークン・余白・文字サイズ方針を適用しています。</li>
    <li>すべての主要操作要素は 44×44px 以上のタップ領域を確保し、390px 幅のスマートフォン画面で横スクロールが発生しない構成としています。</li>
    <li>キーボード操作時の視認性を確保するため、黒と黄の二層フォーカスリングおよび <code>forced-colors</code>（ハイコントラストモード）向け境界線を実装しています。</li>
    <li>ヘッダーから文字サイズ（標準／大／特大）を切り替えられ、設定はブラウザーに保存されます。</li>
    <li>埋め込み用ウィジェット（<code>/embed.html</code>）でも、<code>Escape</code> キーによるダイアログ終了とフォーカス復帰に対応しています。</li>
  </ul>
  <h2>自動試験の範囲と実施タイミング</h2>
  <p>ビルドおよび pull request・定期更新のたびに、Playwright と <code>@axe-core/playwright</code>（<code>check-a11y.mjs</code>、タグ: <code>wcag2a</code> / <code>wcag2aa</code> / <code>wcag21a</code> / <code>wcag21aa</code>）で以下を自動検証しています。</p>
  <table>
    <thead><tr><th scope="col">対象</th><th scope="col">確認する状態・幅</th></tr></thead>
    <tbody>
      <tr><td>トップページ（<code>/</code>）</td><td>初期画面、FAQ引用カード、フィードバック送信後、複数分野の絞り込み表示、個人情報警告表示、390px モバイル、英語ロケール（<code>en-US</code>）</td></tr>
      <tr><td>埋め込みページ（<code>/embed.html</code>）</td><td>420px 幅および 390px 幅の初期画面・横スクロールなし</td></tr>
      <tr><td>主要静的ページ</td><td>個別FAQページ、分野別一覧、窓口詳細、FAQデータ、アクセシビリティ方針、プライバシー・AI利用方針</td></tr>
    </tbody>
  </table>
  <p>最新確認日時・試験の仕組みは <a href="${generatorRepository}">${generatorLinkLabel}</a> で公開しています。</p>
  <h2>現時点の対象外・制約</h2>
  <ul>
    <li>各府省庁・自治体などの外部リンク先ページおよび PDF 原典資料は本方針の自動試験対象外です。</li>
    <li>音声入力は端末内音声認識に対応したブラウザーでのみ利用でき、発話の終了後に自動で送信されます（個人情報ガードが有効です）。回答の読み上げはブラウザーの音声合成（<code>speechSynthesis</code>）に対応した環境で利用でき、各回答の「読み上げ／停止」ボタンおよび「自動読み上げ」切替から制御できます。キーボード入力・画面表示から同等の操作が可能です。</li>
  </ul>
</article>`);

html("privacy.html", "プライバシー・AI利用方針", `
<p class="breadcrumb"><a href="/">FAQを探す</a> / プライバシー・AI利用方針</p>
<article class="policy-page">
  <h1>プライバシー・AI利用方針</h1>
  <p>「くらしの行政FAQ」は、質問本文や個人識別子をサーバーに保存・記録しない<strong>ゼロPII（個人情報を収集しない）設計</strong>を前提に運用しています。</p>
  <h2>サーバー側での情報取り扱い</h2>
  <ul>
    <li><strong>検索 API（<code>/api/search</code>）</strong>：質問文、リクエスト本文、クライアント IP アドレス、Cookie、ユーザー ID はログに記録しません。記録するのは検索経路（完全一致／セマンティック等）、件数、0件フラグ、レイテンシ内訳、文字数（<code>queryLength</code>）のみです。</li>
    <li><strong>フィードバック API（<code>/api/feedback</code>）</strong>：自由記述欄を設けず、ホワイトリストで許可した6項目（<code>outcome</code> / <code>faqId</code> / <code>mode</code> / <code>retrieval</code> / <code>locale</code> / <code>packId</code>）のみ受け付けます。<code>query</code>・<code>comment</code>・<code>email</code>・<code>userId</code>・<code>ip</code> などの余分なキーは <code>400</code> で拒否します。</li>
    <li><strong>ログ・計測設定</strong>：Cloudflare Workers では <code>redact_query_string: true</code> および <code>invocation_logs: false</code> を有効にしています。AWS Lambda（東京・大阪リージョン）構成でも同一のログ方針とレート制限を適用します。</li>
  </ul>
  <h2>送信前の個人情報ガード</h2>
  <p>入力欄の送信前に、マイナンバー（12桁）・基礎年金番号・クレジットカード番号・携帯電話番号・個人メールアドレス（<code>.go.jp</code> / <code>.lg.jp</code> 以外）を端末内で検出し、サーバー送信と画面履歴への表示をブロックします。</p>
  <h2>AI の利用方針</h2>
  <ul>
    <li><strong>サーバー側で自由回答を生成しません</strong>：サーバー側の推論は既存FAQ・窓口の検索と再ランキング（Embeddings / Rerank）のみに使用します。</li>
    <li><strong>要約モード（端末内 AI）</strong>：Chrome Web Prompt API（<code>LanguageModel</code>）が利用可能な環境でのみ、端末内で要点をまとめます。要約内の数値・期限・連絡先等は公式FAQ原文と決定的に照合し、照合できない場合は自動的に公式FAQ原文の引用表示へ戻ります。</li>
    <li><strong>厳格モード</strong>：端末内 AI が利用できない環境では、公式FAQ原文の引用カードと出典リンク・関連窓口のみを表示します。</li>
  </ul>
  <h2>オフラインデータ（PWA）</h2>
  <p>「オフライン用データを保存」またはアプリインストールを選ぶと、公開FAQ本文・窓口データ・検索索引をお使いのブラウザー内に保存します。入力した質問履歴や個人情報は保存しません。</p>
  <h2>関連資料</h2>
  <ul>
    <li><a href="/terms.html">利用規約</a></li>
    <li><a href="/data.html#sources">FAQ本文の出典と利用条件</a></li>
    <li><a href="/accessibility.html">アクセシビリティ方針・試験結果</a></li>
    <li><a href="${generatorRepository}">${generatorLinkLabel}</a></li>
  </ul>
</article>`);

html("terms.html", "利用規約", `
<p class="breadcrumb"><a href="/">チャットに戻る</a> / 利用規約</p>
<article class="policy-page">
  <h1>利用規約</h1>
  <p>本利用規約は、空音（<code>sorane.dev</code>）が公開オープンデータを用いて運用する「くらしの行政FAQ」（以下「本サービス」といいます。）の利用条件を定めるものです。構成および条文は、デジタル庁が提供する「国・地方共通相談チャットボット（Govbot）」利用規約（<a href="${MUNICIPAL_CHATBOTS_PAGE_URL}">https://www.govbot.go.jp/</a>、令和7年3月24日改定）に準拠し、本サービスの運用実態（ゼロPII・オープンソース・各出典ライセンス尊重）に合わせて整理しています。</p>

  <h2>第１条　目的</h2>
  <p>本利用規約は、本サービスを利用する場合に適用されるものです。利用者は、本サービスの利用時に、本利用規約が適用されることを確認のうえ、利用してください。</p>

  <h2>第２条　サービスの内容</h2>
  <ol>
    <li>本サービスは、国の行政機関、地方公共団体等に共通して寄せられる国の様々な制度、給付金等に関する質問および相談窓口・自治体のチャットボット案内について、公開FAQデータをもとにチャット（対話）形式で検索・回答を行うサービスです。</li>
    <li>運営者は、本サービスの検索・回答精度の向上、機能・サービスの改善等を実施しますが、回答の最新性、正確性、完全性及び有用性を保証するものではありません。</li>
    <li>本サービスは、全ての質問に回答できる機能を有するものではありません。また、本サービスは、利用者の質問の入力又は選択を基に一般的な事項について説明するサービスであり、質問の表現等によって、利用者の求める事項への回答が的確に表示されない場合もあります。</li>
    <li>本サービスは、URLを通知する等外部のサイトを案内することがあります。その場合、利用者は、自己の責任で遷移先を利用してください。運営者は、遷移先で提供される情報について保証するものではありません。</li>
  </ol>

  <h2>第３条　本サービスの内容の変更・追加・終了</h2>
  <ol>
    <li>運営者は、都合により、本サービスの内容を変更又は追加できるものとします。ただし、本利用規約の変更を要する場合、第11条に従い本利用規約の変更をするものとします。</li>
    <li>運営者は、利用者に事前に通知することにより、本サービスの提供を終了できるものとします。ただし、緊急の場合その他事前の通知が困難な場合には、事後に通知するものとします。</li>
  </ol>

  <h2>第４条　自己責任の原則及び推奨環境</h2>
  <ol>
    <li>利用者は、本サービスを利用するにあたり必要な機器等（スマートフォン、パソコン、ソフトウェア及びその他インターネット接続に必要な機器）を自らの負担で用意し、また、機器の準備に必要な手続きも自らの責任で行うものとします。</li>
    <li>本サービスを利用するにあたり必要な費用（インターネットの通信費等）は、利用者が負担するものとします。</li>
    <li>推奨環境は次のとおりです。PC（Windows）は Microsoft Edge、Mozilla Firefox、Google Chrome。PC（MacOS）は Microsoft Edge、Mozilla Firefox、Google Chrome、Safari。Android は Google Chrome。iOS は Safari。</li>
  </ol>

  <h2>第５条　知的財産権及び出典の利用条件</h2>
  <ol>
    <li>本サービスに収録する各FAQ本文・窓口データ等の著作権その他の権利は、総務省・デジタル庁をはじめとする各原典機関又は当該機関に利用許諾をした第三者に帰属します。各データの二次利用は、<a href="/data.html#sources">FAQ本文の出典と利用条件</a>に記載された出典元の利用条件に従ってください。</li>
    <li>本サービスのソフトウェアおよびサイト生成ツールのソースコードは、各リポジトリに明記されたオープンソースライセンス（MIT License 等）の下で公開しています。</li>
    <li>利用者は、本サービスの利用に際し、表示された出典表示・著作権表示又は商標表示を不当に削除し、又は誤認を生じさせる形で変更しないでください。</li>
  </ol>

  <h2>第６条　禁止行為</h2>
  <p>利用者は、本サービスの利用に当たり、次の各号のいずれかに該当する行為又は該当すると運営者が判断する行為を行ってはなりません。</p>
  <ol>
    <li>本サービスのネットワーク又はシステム等に対し、不正にアクセスする行為</li>
    <li>本サービスの管理又は運営を妨害する行為</li>
    <li>本サービスのネットワーク又はシステム等に対し、ウィルスに感染したファイルを送信する行為</li>
    <li>本サービスのネットワーク又はシステム等に過度な負荷をかける行為</li>
    <li>法令若しくは公序良俗に違反する行為又はそのおそれのある行為</li>
    <li>犯罪行為に関連する行為又はそのおそれのある行為</li>
    <li>運営者、国・地方公共団体その他の第三者に対する詐欺又は脅迫する行為</li>
    <li>虚偽情報、わいせつな表現を入力する行為</li>
    <li>本サービスの本来の目的以外の目的で利用する行為</li>
    <li>その他、本サービスの管理若しくは運営に支障を及ぼす行為又はそのおそれのある行為</li>
  </ol>

  <h2>第７条　個人情報等</h2>
  <ol>
    <li>本サービスは、特定の個人情報を考慮した回答をしません。</li>
    <li>利用者は、本サービスに対し、自己又は第三者の個人情報（名前、住所、収入、マイナンバー、基礎年金番号、クレジットカード番号等）を入力しないでください。</li>
  </ol>

  <h2>第８条　データの利用</h2>
  <p>運営者は、本サービスの回答精度の向上、対象分野の見直し及び機能・サービスの改善を目的として、個人を特定しない統計情報（検索経路、件数、0件フラグ、レイテンシ、文字数、選択式フィードバック等）のみを記録・利用します。質問本文、クライアントIPアドレス、Cookie、ユーザーIDは記録しません。詳細は<a href="/privacy.html">プライバシー・AI利用方針</a>をご確認ください。</p>

  <h2>第９条　利用可能時間及び利用の停止等</h2>
  <ol>
    <li>本サービスの利用可能時間は、原則として24時間365日とします。ただし、運営者は、利用可能時間における利用について努力義務を負うのみであり、利用できることを保証するものではありません。</li>
    <li>運営者は、次の各号のいずれかに該当すると認められる場合は、事前の周知なく又は事後に周知する方法により本サービスの利用の停止（一時停止を含みます。）をすることができるものとします。
      <ol>
        <li>ハードウェア、ソフトウェア、通信機器その他関連するシステムの点検又は保守作業を定期的又は緊急的に行う場合</li>
        <li>セキュリティ上の問題が生じた場合</li>
        <li>コンピュータ又は通信回線等の障害、誤操作、過度なアクセスの集中、不正アクセス、ハッキング、その他予期せぬ要因により提供が困難となった場合</li>
        <li>天災地変、戦争、封鎖、通商停止、疫病の流行、火災、台風、地震、洪水、その他運営者の支配を超える事由が発生した場合</li>
        <li>法令等又はこれらに基づく措置により運営が困難となった場合</li>
        <li>その他前各号に準じる事由により運営者が必要と判断した場合</li>
      </ol>
    </li>
  </ol>

  <h2>第１０条　免責事項</h2>
  <ol>
    <li>本サービスの提供に関連して利用者に発生した損害について、運営者の故意又は重過失によるものである場合を除き、運営者は責任を負わないものとします。</li>
    <li>前項の定めにかかわらず、消費者契約法その他の強行法規が適用される場合は、運営者の過失（重過失を除く。）に起因して生じた損害について、現実に生じた通常かつ直接の範囲内の損害に限り、法令の定める範囲で責任を負うものとします。</li>
  </ol>

  <h2>第１１条　利用規約の変更</h2>
  <p>運営者は、必要と認めた場合は、本利用規約を変更することができるものとします。変更する場合は、変更する旨、変更後の内容及び効力発生時期を本ページ等で周知します。法令上、利用者の同意が必要となる変更の場合は、所定の方法で同意を得るものとします。</p>

  <h2>第１２条　言語対応等</h2>
  <ol>
    <li>本サービスは、ブラウザー設定言語に応じて日本語以外の言語でも案内・端末内翻訳を行う場合があります。ただし、以下の事項を了承のうえ利用してください。
      <ol>
        <li>自動翻訳（機械翻訳）又は端末内AIによるため、正確な翻訳ではない場合があること。</li>
        <li>一部、翻訳されないページや原文（日本語）のみの記載があること。</li>
        <li>一部の利用環境においては、翻訳・要約機能が利用できないこと。</li>
        <li>遷移先の外部サイトが、翻訳機能に対応していない場合があること。</li>
      </ol>
    </li>
    <li>本利用規約を含む本サービスの正文の言語は、日本語とします。それ以外の言語は参考文とします。</li>
  </ol>

  <h2>第１３条　分離可能性</h2>
  <p>本利用規約のいずれかの条項又はその一部が、消費者契約法その他の法令等により無効又は執行不能と判断された場合であっても、残りの規定は継続して完全に効力を有するものとします。</p>

  <h2>第１４条　準拠法</h2>
  <p>本利用規約には、日本法が適用されるものとします。</p>

  <h2>附則</h2>
  <ul>
    <li>参考元：デジタル庁「国・地方共通相談チャットボット（Govbot）」利用規約（令和6年3月26日制定・令和7年3月24日改定）</li>
    <li>本サービス利用規約制定日：2026年12月20日</li>
  </ul>
</article>`);

if (govbotContacts.length) {
  renderContacts({
    contacts: govbotContacts,
    source: { url: snapshot.source, workbook: snapshot.workbook, license: sourceTerms, date: snapshot.date },
    checkedAt: collection?.checkedAt,
    officialDirectories,
    baseUrl: site.base_url,
    html,
    write: (path, body) => write(join(dist, path), body),
  });
}

function snapshotAsset(path: string, name: string, extension: string, fallback = ""): string {
  const contents = existsSync(join(dist, path)) ? readFileSync(join(dist, path), "utf8") : fallback;
  const hash = createHash("sha256").update(contents).digest("hex").slice(0, 16);
  const url = `/${name}-${hash}.${extension}`;
  write(join(dist, url), contents);
  return url;
}
const modelKey = createHash("sha256").update(semanticProfile.embeddingModel).update(String(semanticProfile.dimensions))
  .update(readFileSync(join(cwd, "semantic.mjs"))).digest("hex").slice(0, 12);
const pack = {
  checkedAt: collection?.checkedAt ?? snapshot.date,
  home: snapshotAsset("index.html", "static/offline-home", "html"),
  detail: snapshotAsset(offlineDetail, "static/offline-detail", "html"),
  index: indexUrl,
  related: relatedUrl,
  contacts: snapshotAsset(contactsData, "data/offline-contacts", "json", '{"entries":[]}'),
  vectors: `/data/vectors-${indexHash}-${modelKey}.f32`,
  ...(isDefaultCloudflareProfile(semanticProfile) ? {} : {
    semantic: {
      id: semanticProfile.id,
      embeddingModel: semanticProfile.embeddingModel,
      dimensions: semanticProfile.dimensions,
    },
  }),
  assets: [
    searchScriptUrl, webmcpScriptUrl, relatedScriptUrl, offlineDataUrl, pwaScriptUrl, offlineDetailUrl,
    chatMenuUrl, localAiScriptUrl, packOverlayScriptUrl, speechScriptUrl, chatRetrievalScriptUrl, chatScriptUrl, voiceScriptUrl, readingScriptUrl,
    `/assets/main.css?v=${themeVersion}`, "/manifest.webmanifest", "/favicon.ico", ...icons.map(({ src }) => src),
  ],
};
write(join(dist, "offline.json"), JSON.stringify({
  ...pack, version: createHash("sha256").update(JSON.stringify(pack)).digest("hex").slice(0, 16),
}));

html("404.html", "ページが見つかりません", '<h1>ページが見つかりません</h1><p><a href="/">公開FAQを探す</a></p>');
// The immigration FAQ adds a Word file label to the same question on some source snapshots.
const sswPledgeIds = [
  "jp-60b693984049f27dadaa-da97ee90f89c1a583895",
  "jp-60b693984049f27dadaa-238ff6ed829832434085",
];
const sswPledgeTarget = sswPledgeIds.find((id) => ids.has(id));
const sswPledgeAlias = sswPledgeIds.find((id) => !ids.has(id));
write(join(dist, "_redirects"), [
  "/ /index.html 200",
  "/chat.html / 301",
  "/chat / 301",
  "/sources/index.html /data.html#sources 301",
  "/sources/faq.html /data.html#sources 301",
  ...(sswPledgeTarget && sswPledgeAlias ? [`/${sswPledgeAlias}.html /${sswPledgeTarget}.html 301`] : []),
  ...(govbotContacts.length ? [
    `/contacts ${contactsHome} 301`,
    `/contacts/ ${contactsHome} 301`,
    `/contacts/index.html ${contactsHome} 301`,
    `/topics/${topicKey(contactTopic)}.html ${contactsHome} 301`,
    ...govbotContacts.map(({ id }) => `/${id.toLowerCase()}.html ${contactUrl(id)} 301`),
    `/topics/${topicKey(contactTopic)}-page-* ${contactsHome} 301`,
    `/contacts/page-*.html ${contactsHome} 301`,
  ] : []),
  "",
].join("\n"));
const headers = join(dist, "_headers");
const baseHeaders = readFileSync(headers, "utf8").replace(
  "Cache-Control: public, max-age=31536000, immutable",
  "Cache-Control: public, max-age=300",
) + "\n/sw.js\n  Cache-Control: no-cache\n/offline.json\n  Cache-Control: no-cache\n/static/offline-home-*\n  X-Robots-Tag: noindex\n";
const policy = baseHeaders.match(/^  Permissions-Policy: (.+)$/m)?.[1];
if (!policy?.includes("microphone=()")) throw new Error("Missing default microphone policy");
const speechPolicy = policy.replace("microphone=()", "microphone=(self)") + ", on-device-speech-recognition=(self)";
const packHeaders = [
  "",
  "/packs/*",
  "  ! Cross-Origin-Resource-Policy",
  "  Cross-Origin-Resource-Policy: cross-origin",
  "  Access-Control-Allow-Origin: *",
  "",
  writtenPacks.registryPath,
  "  Cache-Control: no-cache",
  "",
  "/packs/:pack/manifest.json",
  "  Cache-Control: no-cache",
  ...writtenPacks.immutablePaths.flatMap((path) => [
    "",
    path,
    "  Cache-Control: public, max-age=31536000, immutable",
  ]),
  "",
].join("\n");
const embedHeaders = [
  "",
  "/embed.html",
  "  ! X-Frame-Options",
  "  ! Content-Security-Policy",
  "  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; font-src 'self'; connect-src 'self' https:; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors https: http://localhost:* http://127.0.0.1:*",
  "  X-Robots-Tag: noindex",
  "  ! Permissions-Policy",
  `  Permissions-Policy: ${policy}`,
  "",
  "/embed.js",
  "  ! Cross-Origin-Resource-Policy",
  "  Cross-Origin-Resource-Policy: cross-origin",
  "  Access-Control-Allow-Origin: *",
  "  Cache-Control: public, max-age=300",
  "",
].join("\n");
// Match non-root paths separately so the home page never gets two microphone policies.
write(headers, baseHeaders.replace(`  Permissions-Policy: ${policy}\n`, "") +
  ["/:page", "/:directory/*"].map((path) =>
    `\n${path}\n  Permissions-Policy: ${policy}\n`).join("") +
  ["/", "/index.html"].map((path) =>
    `\n${path}\n  ! Permissions-Policy\n  Permissions-Policy: ${speechPolicy}\n`).join("") +
  packHeaders +
  embedHeaders);
console.log(`FAQ: ${entryCount} entries, ${topics.size} topics, ${contacts.length} directory records in ${dist}`);
