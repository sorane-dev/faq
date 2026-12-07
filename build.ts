import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildPage, escapeHtml, mergeConfig, runBuild } from "@sorane/core";
import { parseYaml } from "@sorane/okf";
import type { MergeConfigInput } from "../packages/core/src/config.ts";

interface Entry {
  id: string;
  topic: string;
  question: string;
  answer: string;
}

interface Snapshot {
  source: string;
  workbook: string;
  date: string;
  sha256: string;
  entries: Entry[];
}

interface Topic {
  key: string;
  label: string;
  entries: Entry[];
}

const cwd = import.meta.dirname;
const config = parseYaml(readFileSync(join(cwd, "sorane.yaml"), "utf8")) as MergeConfigInput;
const resolved = mergeConfig(config);
const site = resolved.site;
const snapshot: Snapshot = JSON.parse(execFileSync(
  "python3",
  [join(cwd, "import-govbot.py"), ...process.argv.slice(2)],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
));
const content = join(cwd, ".sorane", "content");
const dist = join(cwd, "dist");
const themeVersion = createHash("sha256").update(readFileSync(
  join(cwd, "templates", "default", "assets", "main.css"),
)).digest("hex").slice(0, 12);
const pageSize = 40;

const exampleQueries = [
  ["児童手当・引っ越し", "児童手当 引っ越し"],
  ["マイナンバーカード・暗証番号", "マイナンバーカード 暗証番号"],
  ["パスポートの更新", "パスポート 更新"],
];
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

const sampleQuestionIds = ["C-e-2", "D-d-01", "MJ-G-i-5"];
const countFormat = new Intl.NumberFormat("ja-JP");
const shareFormat = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
}

function markdownText(text: string): string {
  return text.replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "\\$&");
}

function answerMarkdown(answer: string): string {
  const links = /<([^<>\n]+),\s*(https?:\/\/[^<>\s]+)>/gi;
  let text = "";
  let offset = 0;
  for (const match of answer.matchAll(links)) {
    const url = new URL(match[2]);
    text += markdownText(answer.slice(offset, match.index));
    if (url.username || url.password) {
      text += markdownText(match[1]);
    } else {
      text += `[${markdownText(match[1].trim())}](<${url.href}>)`;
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
  return answer.replace(/<([^<>\n]+),\s*https?:\/\/[^<>\s]+>/gi, "$1").replace(/\s+/g, " ").trim();
}

function doc(metadata: Record<string, unknown>, body: string): string {
  const frontmatter = Object.entries(metadata)
    .map(([name, value]) => `${name}: ${JSON.stringify(value)}`).join("\n");
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

function entryUrl(entry: Entry): string {
  return `/${entry.id.toLowerCase()}.html`;
}

function topicUrl(topic: Topic, page = 1): string {
  return `/topics/${topic.key}${page > 1 ? `-page-${page}` : ""}.html`;
}

function html(path: string, title: string, bodyHtml: string, scripts: string[] = []): void {
  const page = buildPage({
    title: path === "index.html" ? site.title : `${title} | ${site.title}`,
    siteTitle: site.title,
    description: site.description,
    canonicalUrl: `${site.base_url}${path === "index.html" ? "/" : `/${path}`}`,
    bodyHtml,
    rootPrefix: "/",
    lang: "ja",
    pageKind: "website",
    headerSearchHtml: '<nav class="site-nav" aria-label="サイト"><a href="/#topics">分野から探す</a><a href="/data.html">FAQデータ</a></nav>',
    extraHead: scripts.map((url) => `<script type="module" src="${escapeHtml(url)}"></script>`),
  });
  write(join(dist, path), page.replace('href="/assets/main.css"', `href="/assets/main.css?v=${themeVersion}"`));
}

const topics = new Map<string, Topic>();
for (const entry of snapshot.entries) {
  const label = entry.topic;
  if (!topics.has(label)) {
    const key = majorTopicSlugs[label] ?? `group-${createHash("sha256").update(label).digest("hex").slice(0, 12)}`;
    topics.set(label, { key, label, entries: [] });
  }
  topics.get(label)!.entries.push(entry);
}
const orderedTopics = [
  ...topicOrder.map((label) => topics.get(label)).filter((topic): topic is Topic => topic !== undefined),
  ...[...topics.values()].filter(({ label }) => !topicOrder.includes(label)).sort((a, b) => a.label.localeCompare(b.label, "ja")),
];

rmSync(content, { force: true, recursive: true });
const dataRoot = `/data/faq-${snapshot.date}`;
const dateLabel = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "UTC" }).format(new Date(snapshot.date));
const entryCount = countFormat.format(snapshot.entries.length);
const sourceLabel = `総務省 Govbot FAQ（${dateLabel}時点）`;
const sourceTerms = "https://www.soumu.go.jp/menu_kyotsuu/policy/tyosaku.html";
const generatorRepository = "https://github.com/sorane-dev/sites";
const generatorLinkLabel = "サイト生成ツールのソースコード（GitHub）";
const distributions = [
  { title: "整形済み CSV", format: "CSV", accessURL: `${dataRoot}.csv` },
  { title: "整形済み JSON", format: "JSON", accessURL: `${dataRoot}.json` },
  { title: "分野別 OKFC の一覧", format: "JSON", accessURL: "/okf/registry.json" },
  { title: "総務省の原本（Excel）", format: "XLSX", accessURL: snapshot.workbook },
];
for (const entry of snapshot.entries) {
  const topic = topics.get(entry.topic)!;
  const question = entry.question.replace(/\s+/g, " ");
  const next = nextActions[entry.topic] ?? ["総務省の案内を確認する", snapshot.source];
  const body = [
    `## ${markdownText(question)} {#answer}`,
    answerMarkdown(entry.answer),
    "### 次の案内",
    `- [${next[0]}](${next[1]})`,
    `- [${markdownText(entry.topic)}の質問一覧](${topicUrl(topic)})`,
    "- [すべてのFAQを探す](/)",
    `**出典** [${sourceLabel}](${snapshot.source}) · ID ${entry.id}

掲載内容は閲覧用に整形しています。対象や手続きが地域で異なる場合は、担当窓口の案内をご確認ください。`,
  ].join("\n\n").replace(/\n\n- \[/g, "\n- [");
  write(join(content, topic.key, `${entry.id.toLowerCase()}.md`), doc({
    type: "faq", title: question, tags: [entry.topic], profile: "sorane-okf/0.3",
    sources: [{ title: sourceLabel, resource: snapshot.source, id: entry.id }],
  }, body));
}

write(join(content, "index.md"), doc({ type: "index", title: site.title }, site.description));
write(join(content, "data.md"), doc({
  type: "dataset", title: "FAQデータ", identifier: `govbot-faq-${snapshot.date}`,
  description: `${entryCount}件・${topics.size}分野のFAQを公開用に整形したデータです。`,
  resource: snapshot.workbook,
  license: sourceTerms,
  publisher: { name: "空音", url: "https://sorane.dev" },
  profile: "sorane-okf/0.3",
  distributions,
}, `総務省の [Govbot FAQデータ](${snapshot.source}) の${dateLabel}版を収録しています。

CSV・JSON には原典の ID、分野、問い、回答と、この試作での回答ページ URL を収録しています。回答欄のリンクや改行は原本の表記を保持しています。CSV は UTF-8 です。OKFC（SQLite）は分野別に配布しています。各分野の一覧からも取得できます。

原本の利用条件は[総務省ホームページの利用規約](${sourceTerms})、最新の配布版は[総務省の配布ページ](${snapshot.source})でご確認ください。このサイトは公開データ活用の試作です。

- [FAQを探す](/)
- [データカタログ（DCAT）](/catalog-dcat.jsonld)
- [${generatorLinkLabel}](${generatorRepository})`));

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
for (const topic of orderedTopics) {
  if (!existsSync(join(dist, "okf", "units", `${topic.key}.okfc`))) {
    throw new Error(`The OKFC pack for ${topic.label} was not generated`);
  }
}
const publicEntries = snapshot.entries.map((entry) => ({ ...entry, url: site.base_url + entryUrl(entry) }));
write(join(dist, `${dataRoot}.json`), JSON.stringify({
  source: snapshot.source, workbook: snapshot.workbook, date: snapshot.date, sha256: snapshot.sha256, entries: publicEntries,
}, null, 2) + "\n");
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
write(join(dist, `${dataRoot}.csv`), [
  "ID,第一階層,問い,回答,回答ページ",
  ...publicEntries.map(({ id, topic, question, answer, url }) => [id, topic, question, answer, url].map(csvCell).join(",")),
].join("\r\n") + "\r\n");

const index = snapshot.entries.map((entry) => ({
  id: entry.id,
  topic: topics.get(entry.topic)!.key,
  question: entry.question.replace(/\s+/g, " "),
  answer: answerText(entry.answer),
}));
const indexJson = JSON.stringify(index);
const indexUrl = `/data/search-${createHash("sha256").update(indexJson).digest("hex").slice(0, 16)}.json`;
write(join(dist, indexUrl), indexJson);

const searchExamples = exampleQueries.map(([label, query]) =>
  `<a href="/#q=${encodeURIComponent(query)}">${escapeHtml(label)}</a>`).join("\n");
const topicsByCount = [...orderedTopics].sort((a, b) => b.entries.length - a.entries.length);
const leadingTopics = topicsByCount.slice(0, 5);
const largestTopic = topicsByCount[0]!.entries.length;
const share = (count: number) => shareFormat.format(count / snapshot.entries.length);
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
const entriesById = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
const sampleCards = sampleQuestionIds.map((id) => entriesById.get(id)).filter((entry): entry is Entry => !!entry)
  .map((entry) => `<li><a class="question-card" href="${entryUrl(entry)}">
    <span class="question-category">${escapeHtml(entry.topic)}</span>
    <span class="question-label">${escapeHtml(entry.question.replace(/\s+/g, " "))}</span>
  </a></li>`).join("\n");
html("index.html", site.title, `
<section class="hero" aria-labelledby="hero-heading">
  <p class="summary-count">${topics.size}分野 <span>／</span> ${entryCount}件の公開FAQ</p>
  <h1 id="hero-heading">暮らしの手続きを、<br>用件から探す。</h1>
  <p class="summary">子育て、マイナンバー、年金など、国の制度や相談窓口を調べられます。</p>
  <form id="faq-search" data-index="${indexUrl}" hidden>
    <label for="query">公開FAQを検索</label>
    <div class="search-row">
      <input type="search" id="query" name="query" placeholder="例：児童手当 引っ越し" maxlength="120" autocomplete="off" required>
      <button type="submit">検索</button>
    </div>
    <label class="topic-select" for="search-topic">分野で絞り込む
      <select id="search-topic"><option value="">すべての分野</option>${orderedTopics.map((topic) =>
        `<option value="${topic.key}">${escapeHtml(topic.label)}</option>`).join("")}</select>
    </label>
  </form>
  <noscript><p>分野別の一覧から、すべてのFAQを閲覧できます。</p></noscript>
  <nav class="search-examples" aria-label="検索例" hidden><span>検索例</span>${searchExamples}</nav>
</section>
<section id="search-results" aria-labelledby="results-heading" hidden>
  <h2 id="results-heading">検索結果</h2>
  <p id="search-status" role="status"></p>
  <ol id="hits" class="items"></ol>
  <button id="more-results" class="secondary" type="button" hidden>次の結果を表示</button>
  <div id="search-help" hidden><a href="#topics">分野から探す</a> · <a href="${snapshot.source}">総務省の案内を確認する</a></div>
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
  <div><h2 id="data-heading">FAQデータを使う</h2><p>総務省 Govbot の${dateLabel}版を収録した試作サイトです。</p></div>
  <a class="secondary" href="/data.html">配布データと出典</a>
</aside>`, ["/static/search.mjs"]);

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
  <p class="summary-count">${dateLabel}版 <span>／</span> ${topics.size}分野・${entryCount}件</p>
  <p>総務省 Govbot の公開FAQを、検索・再利用しやすい形式に整形しました。</p>
  <h2>ダウンロード</h2>
  <ul class="items">${distributions.map((dist) => `<li><a href="${escapeHtml(dist.accessURL)}">${escapeHtml(dist.title)}</a></li>`).join("")}</ul>
  <p>CSV・JSONには原典のID、分野、問い、回答、この試作での回答ページURLを収録しています。OKFC（SQLite）は分野別です。</p>
  <h2 id="breakdown">分野別の内訳</h2>
  <table class="breakdown-table">
    <caption>分野ごとの収録件数と、全FAQに占める割合</caption>
    <thead><tr><th scope="col">分野</th><th scope="col">件数</th><th scope="col">割合</th></tr></thead>
    <tbody>${topicsByCount.map((topic) => `<tr><th scope="row"><a href="${topicUrl(topic)}">${escapeHtml(topic.label)}</a></th><td>${countFormat.format(topic.entries.length)}件</td><td>${share(topic.entries.length)}</td></tr>`).join("\n")}</tbody>
    <tfoot><tr><th scope="row">合計</th><td>${entryCount}件</td><td>${share(snapshot.entries.length)}</td></tr></tfoot>
  </table>
  <h2>出典と利用条件</h2>
  <ul class="items">
    <li><a href="${snapshot.source}">総務省のFAQ配布ページ</a></li>
    <li><a href="${sourceTerms}">総務省ホームページの利用規約</a></li>
    <li><a href="/catalog-dcat.jsonld">データカタログ（DCAT）</a></li>
  </ul>
  <p><a href="${generatorRepository}">${generatorLinkLabel}</a></p>
</article>`);

html("404.html", "ページが見つかりません", '<h1>ページが見つかりません</h1><p><a href="/">公開FAQを探す</a></p>');
write(join(dist, "_redirects"), "/ /index.html 200\n");
const headers = join(dist, "_headers");
write(headers, readFileSync(headers, "utf8").replace(
  "Cache-Control: public, max-age=31536000, immutable",
  "Cache-Control: public, max-age=300",
));
console.log(`FAQ prototype: ${entryCount} entries, ${topics.size} topics in ${dist}`);
