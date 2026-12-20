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
import { contactBrowse, renderContacts } from "./contact-pages.ts";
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
const contacts = govbotEntries.flatMap((entry) => {
  const contact = extractContact(entry);
  return contact ? [contact] : [];
});
const contactIds = new Set(contacts.map(({ id }) => id));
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

const sampleQuestionIds = ["C-e-2", "D-d-01", "MJ-G-i-5"];
const sampleQuestionAlternatives: Readonly<Record<string, string>> = { "MJ-G-i-5": "MJ-G-f-1" };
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
    .replace("</footer>", `<nav class="footer-nav" aria-label="方針・公開情報">
  <a href="/accessibility.html">アクセシビリティ方針</a>
  <a href="/privacy.html">プライバシー・AI利用方針</a>
  <a href="/data.html">FAQデータと出典</a>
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
    headerSearchHtml: `<nav class="site-nav" aria-label="サイト"><a href="/#topics">分野から探す</a>${contacts.length ? '<a href="/#contacts">窓口一覧</a>' : ""}<a href="/data.html">FAQデータ</a>${
      collection ? '<a href="/data.html#sources">FAQの出典</a>' : ""
    }</nav>`,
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
    ...(contacts.length ? [contact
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
}, `${sourceSummary}
各データの利用条件は、出典に記載しています。掲載内容は閲覧用に整形しています。

- [FAQを探す](/)
- [データカタログ（DCAT）](/catalog-dcat.jsonld)
- [${generatorLinkLabel}](${generatorRepository})`));

if (contacts.length) {
  write(join(content, "contact-data.md"), doc({
    type: "dataset", title: "窓口データ", identifier: "sorane-government-contacts",
    description: `総務省 Govbot ${dateLabel}版から整形した${countFormat.format(contacts.length)}件の窓口データです。`,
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
  url: contactUrl(contact.id),
  question: contact.name,
  answer: answerText(contact.service),
  keywords: answerText([
    contact.originalLabel, contact.operator, contact.phone, contact.hours, contact.address, contact.email, contact.fax,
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
  sourceUrl: snapshot.source,
  sourcePublisher: govbotSource.publisher,
  sourceRole: "distribution",
}));
const employmentBenefitsUrl = "https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/0000139508.html";
const questionKey = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();
const employmentBenefitQuestions = new Set(faqIndex
  .filter(({ sourceUrl }) => sourceUrl.split("#", 1)[0] === employmentBenefitsUrl)
  .map(({ question }) => questionKey(question)));
const referenceIndex = references.flatMap((source) => {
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
});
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
  contacts,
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
  ...contactIndex.map((contact) => ({
    url: contact.url.replace(/^\//, ""), title: contact.question, doc_type: "reference", lang: "ja",
    tags: [], body: contact.answer, body_format: "text", sections: [],
    sources: [{ title: contact.sourcePublisher, resource: contact.sourceUrl }], verified: [],
    passages: [{ id: contact.id, heading_id: null, heading: [contact.question], text: contact.answer,
      sources: [{ title: contact.sourcePublisher, resource: contact.sourceUrl }] }],
  })),
  ...(contacts.length ? [{
    url: "contact-data.html", title: "窓口データ", doc_type: "dataset", lang: "ja", tags: [],
    body: `総務省 Govbot ${dateLabel}版から整形した${countFormat.format(contacts.length)}件の窓口データです。`,
    body_format: "text", sections: [],
    sources: [{ title: sourceLabel, resource: snapshot.source, license: sourceTerms }], verified: [],
    passages: [],
    dataset: {
      description: `総務省 Govbot ${dateLabel}版から整形した${countFormat.format(contacts.length)}件の窓口データです。`,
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
if (contacts.length) generatedReadingPages.push("/contact-data.html");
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
  totalContacts: contacts.length,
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
const chatRetrievalScriptUrl = hashedModule("chat-retrieval", readFileSync(join(cwd, "static", "chat-retrieval.mjs"), "utf8")
  .replace('"./search.mjs"', JSON.stringify(searchScriptUrl))
  .replace('"./local-ai.mjs"', JSON.stringify(localAiScriptUrl)));
const chatScriptUrl = hashedModule("chat", readFileSync(join(cwd, "static", "chat.mjs"), "utf8")
  .replace(JSON.stringify(webmcpSpecifier), JSON.stringify(webmcpScriptUrl))
  .replace('"./chat-retrieval.mjs"', JSON.stringify(chatRetrievalScriptUrl))
  .replace('"./search.mjs"', JSON.stringify(searchScriptUrl))
  .replace('"./local-ai.mjs"', JSON.stringify(localAiScriptUrl))
  .replace('"./pack-overlay.mjs"', JSON.stringify(packOverlayScriptUrl))
  .replace('"./related-search.mjs"', JSON.stringify(relatedScriptUrl))
  .replace('"./offline-data.mjs"', JSON.stringify(offlineDataUrl)));

const topicsByCount = [...orderedTopics].sort((a, b) => b.entries.length - a.entries.length);
const leadingTopics = topicsByCount.slice(0, 5);
const largestTopic = topicsByCount[0]!.entries.length;
const share = (count: number) => shareFormat.format(count / entries.length);
// A logarithmic scale keeps small categories readable when the dataset is uneven.
const cloudLinks = orderedTopics.map((topic) => {
  const size = Math.round(8 * Math.log(topic.entries.length) / Math.max(1, Math.log(largestTopic)));
  return `<li><a class="topic-card topic-size-${size}" href="${topicUrl(topic)}">
    <span class="topic-name">${escapeHtml(topic.label)}</span><span class="topic-count">${countFormat.format(topic.entries.length)}件</span>
  </a></li>`;
}).join("\n");
const barRows = leadingTopics.map((topic) => `<li class="coverage-row">
  <div class="coverage-label"><a href="${topicUrl(topic)}">${escapeHtml(topic.label)}</a>
    <span>${countFormat.format(topic.entries.length)}件 <small>${share(topic.entries.length)}</small></span></div>
  <meter min="0" max="${largestTopic}" value="${topic.entries.length}" aria-hidden="true"></meter>
</li>`).join("\n");
const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
const sampleCards = sampleQuestionIds
  .flatMap((id) => {
    const fallback = sampleQuestionAlternatives[id];
    const entry = entriesById.get(id) ?? (fallback ? entriesById.get(fallback) : undefined);
    return entry ? [entry] : [];
  })
  .map((entry) => `<li><a class="question-card" href="${entryUrl(entry)}">
    <span class="question-category">${escapeHtml(entry.topic)}</span>
    <span class="question-label">${escapeHtml(entry.question.replace(/\s+/g, " "))}</span>
  </a></li>`).join("\n");
html("index.html", site.title, `
<section class="chat-app" aria-labelledby="chat-heading">
  <header class="chat-bar">
    <div class="chat-bar-title">
      <h1 id="chat-heading">暮らしの手続きを、チャットで探す。</h1>
      <p class="summary-count"${collection ? ` data-checked-at="${escapeHtml(collection.checkedAt)}"` : ""}>${entryCount}件のFAQ${contacts.length ? ` <span>／</span> ${countFormat.format(contacts.length)}件の窓口` : ""}</p>
    </div>
    <div class="chat-bar-actions">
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
    <label for="chat-input" class="sr-only">FAQ・窓口を質問</label>
    <div class="chat-input-box">
      <input id="chat-input" type="search" enterkeyhint="send" maxlength="160" autocomplete="off" placeholder="例：引っ越すと児童手当はどうなりますか？">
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
    <p id="chat-note" class="chat-note">マイナンバー・氏名・住所などの個人情報は入力しないでください。回答は公開FAQに基づく案内であり、最新・個別の判断は公式ページや窓口でご確認ください。</p>
  </form>
  <noscript><p class="chat-noscript">チャット画面を使うにはJavaScriptを有効にしてください。<a href="#topics">分野別のFAQ</a>${contacts.length ? 'や<a href="#contacts">窓口一覧</a>' : ""}も閲覧できます。</p></noscript>
</section>
<section id="topics" aria-labelledby="topics-heading" class="topics">
  <div class="explore-heading">
    <h2 id="topics-heading">分野から探す</h2>
    <p>文字が大きいほど、収録しているFAQが多い分野です。</p>
  </div>
  <div class="topic-explorer">
    <ul class="topic-cloud" aria-label="全${topics.size}分野">${cloudLinks}</ul>
    <section class="coverage" aria-labelledby="coverage-heading">
      <h3 id="coverage-heading">収録件数の多い分野</h3>
      <p>上位${leadingTopics.length}分野で全体の<strong>${share(leadingTopics.reduce((sum, topic) => sum + topic.entries.length, 0))}</strong></p>
      <ol class="coverage-bars">${barRows}</ol>
      <a class="coverage-link" href="/data.html#breakdown">全分野の内訳を見る</a>
    </section>
  </div>
</section>
${sampleCards ? `<section class="sample-questions" aria-labelledby="sample-heading">
  <h2 id="sample-heading">収録されている質問の例</h2>
  <ul class="sample-grid">${sampleCards}</ul>
</section>` : ""}
<aside class="data-callout" aria-labelledby="data-heading">
  <div><h2 id="data-heading">FAQデータを使う</h2><p>${escapeHtml(sourceSummary)}</p></div>
  <a class="secondary" href="/data.html">配布データと出典</a>
</aside>
<section id="offline-settings" class="offline-settings" aria-labelledby="offline-heading" hidden>
  <h2 id="offline-heading">オフラインで使う</h2>
  <p role="status"></p>
  <button id="save-offline" class="secondary" type="button">オフライン用データを保存</button>
  <button id="install-app" class="secondary" type="button" hidden>アプリをインストール</button>
</section>
${contacts.length ? contactBrowse(contacts, officialDirectories) : ""}`, [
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
<section class="chat-app chat-app--embed" aria-labelledby="chat-heading">
  <header class="chat-bar">
    <div class="chat-bar-title">
      <h1 id="chat-heading">暮らしの手続きを、チャットで探す。</h1>
      <p class="summary-count"${collection ? ` data-checked-at="${escapeHtml(collection.checkedAt)}"` : ""}>${entryCount}件のFAQ${contacts.length ? ` <span>／</span> ${countFormat.format(contacts.length)}件の窓口` : ""}</p>
    </div>
    <div class="chat-bar-actions">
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
    <label for="chat-input" class="sr-only">FAQ・窓口を質問</label>
    <div class="chat-input-box">
      <input id="chat-input" type="search" enterkeyhint="send" maxlength="160" autocomplete="off" placeholder="例：引っ越すと児童手当はどうなりますか？">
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
    <p id="chat-note" class="chat-note">マイナンバー・氏名・住所などの個人情報は入力しないでください。回答は公開FAQに基づく案内であり、最新・個別の判断は公式ページや窓口でご確認ください。</p>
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
<p class="breadcrumb"><a href="/">FAQ・窓口を質問</a></p>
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
<p class="breadcrumb"><a href="/#topics">分野一覧</a> / ${escapeHtml(topic.label)}</p>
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
  <h2>ダウンロード</h2>
  <ul class="items">${distributions.map((dist) => `<li><a href="${safeHrefAttr(dist.accessURL)}">${escapeHtml(dist.title)}</a></li>`).join("")}</ul>
  <p>CSV・JSONには分野、問い、回答、回答ページURLと原典のURLを収録しています。OKFC（SQLite）は分野別です。</p>
  ${contacts.length ? '<p>窓口の名称、連絡手段、受付時間などは<a href="/contact-data.html">窓口データ</a>で配布しています。</p>' : ""}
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
  <p><a href="/catalog-dcat.jsonld">データカタログ（DCAT）</a></p>
  ${candidateCatalogue}
  <p><a href="${generatorRepository}">${generatorLinkLabel}</a></p>
</article>`);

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
    <li>音声入力は端末内音声認識に対応したブラウザーでのみ利用できます。キーボード入力・選択肢ボタンから同等の操作が可能です。</li>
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
    <li><a href="/data.html#sources">FAQ本文の出典と利用条件</a></li>
    <li><a href="/accessibility.html">アクセシビリティ方針・試験結果</a></li>
    <li><a href="${generatorRepository}">${generatorLinkLabel}</a></li>
  </ul>
</article>`);

if (contacts.length) {
  renderContacts({
    contacts,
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
    chatMenuUrl, localAiScriptUrl, packOverlayScriptUrl, chatRetrievalScriptUrl, chatScriptUrl, voiceScriptUrl, readingScriptUrl,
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
  ...(contacts.length ? [
    `/contacts ${contactsHome} 301`,
    `/contacts/ ${contactsHome} 301`,
    `/contacts/index.html ${contactsHome} 301`,
    `/topics/${topicKey(contactTopic)}.html ${contactsHome} 301`,
    ...contacts.map(({ id }) => `/${id.toLowerCase()}.html ${contactUrl(id)} 301`),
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
