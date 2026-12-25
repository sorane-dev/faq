import { extractContact } from "./contacts.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import rehypeParse from "rehype-parse";
import { unified } from "unified";
import { definitionQuestions, headingQuestions, tableQuestions, unnumberedHeadingQuestions } from "./crawl.ts";
import { governmentUrl } from "./model.ts";

const html = unified().use(rehypeParse);
const base = "https://www.digital.go.jp/policies/faq";
test("heading pairs require a matching answer identifier and keep links to original guidance", () => {
  const page = html.parse(`<main>
    <h2 id="registration">Q1-2 どこで登録しますか。</h2><h3>A1-2</h3>
    <p>詳細は<a href="/service/register">登録方法</a>をご覧ください。</p>
    <p>個別に確認してください。<script>omit()</script></p>
    <h4>必要書類</h4><ul><li>本人確認書類</li></ul>
    <h2>Q1-3 申請できますか。</h2><h3>A2</h3><p>この回答は別の項目です。</p>
    <h2>対象外</h2><p>ページの補足です。</p>
  </main>`);
  const [entry, ...rest] = headingQuestions(page, base);
  assert.equal(rest.length, 0);
  assert.equal(entry.id, "1-2");
  assert.equal(entry.anchor, "registration");
  assert.equal(entry.question, "どこで登録しますか。");
  assert.match(entry.answer, /<登録方法, https:\/\/www\.digital\.go\.jp\/service\/register>/);
  assert.match(entry.answer, /必要書類\s+本人確認書類/);
  assert.doesNotMatch(entry.answer, /omit|補足|別の項目/);
});

test("unnumbered question headings inherit section anchors and preserve short answers and links", () => {
  const page = html.parse(`<main>
    <h2 id="001">1. 経緯</h2>
    <h3>Q：なぜ発生したのですか？</h3>
    <p>A： 原因は現在調査中です。</p>
    <h2 id="002">2. 利用状況</h2>
    <h3 id="custom-q">Q：停止中のサービスは？</h3>
    <p>A: 詳細は<a href="/press/20261225_01">発表ページ</a>や<a href="https://myna.go.jp/html/info/index.html"><svg><title>外部リンク</title></svg>障害情報</a>を確認してください。</p>
    <h4>補足</h4>
    <p>引き続き確認できます。</p>
  </main>`);
  assert.deepEqual(unnumberedHeadingQuestions(page, base), [
    {
      id: "1",
      question: "なぜ発生したのですか？",
      anchor: "001",
      answer: "原因は現在調査中です。",
    },
    {
      id: "2",
      question: "停止中のサービスは？",
      anchor: "custom-q",
      answer: "詳細は<発表ページ, https://www.digital.go.jp/press/20261225_01>や<障害情報, https://myna.go.jp/html/info/index.html>を確認してください。\n\n補足\n\n引き続き確認できます。",
    },
  ]);
});

test("e-Gov snapshot fallback matches manifest seeds and restores entries when robots.txt is forbidden", async () => {
  const { readFile } = await import("node:fs/promises");
  const { mergeCandidateFaq, parseCandidateManifest, useSavedCandidatePages } = await import("./candidates.ts");
  const seeds = parseCandidateManifest(await readFile(join(import.meta.dirname, "candidate-sources.jsonl"), "utf8"));
  const saved = JSON.parse(await readFile(join(import.meta.dirname, "source-snapshots", "shinsei-egov.json"), "utf8"));
  assert.equal(saved.publisher, "e-Gov電子申請・納付");
  assert.equal(saved.license, "https://www.e-gov.go.jp/terms/");
  assert.ok(Array.isArray(saved.pages) && saved.pages.length >= 20);
  assert.ok(saved.pages.every((page: { url: string; questions: { question: string; answer: string }[] }) =>
    seeds.some((seed) => seed.kind === "faq" && seed.url === page.url && seed.publisher === saved.publisher) &&
    page.questions.length > 0 &&
    page.questions.every((q) => q.question.trim() && q.answer.trim())));
  const fallback = new Map();
  const blocked = new Set<string>(saved.pages.map((page: { url: string }) => page.url));
  useSavedCandidatePages(seeds, fallback, blocked, saved);
  assert.equal(fallback.size, saved.pages.length);
  const merged = mergeCandidateFaq(seeds, [], [], fallback, blocked, "2026-12-25T06:00:00.000Z");
  assert.ok(merged.sources.length >= 20);
  assert.ok(merged.entries.length >= 200);
  assert.ok(merged.sources.every((source) => source.snapshotAt === saved.snapshotAt));
});

test("table pairs retain the original anchor and pair only the matching Q and A", () => {
  const page = html.parse(`<table id="Q1"><tr><th>Ｑ１</th><td>登録するには？</td></tr>
    <tr><th>Ａ１</th><td>窓口で申し込めます。<br>担当者にお尋ねください。</td></tr></table>
    <table id="Q2"><tr><th>Q2</th><td>持参するものは？</td></tr>
    <tr><th>A9</th><td>別の回答です。</td></tr></table>`);
  assert.deepEqual(tableQuestions(page, base), [{
    id: "1", question: "登録するには？", anchor: "Q1", answer: "窓口で申し込めます。\n担当者にお尋ねください。",
  }]);
});

test("source links must point to government domains", () => {
  assert.equal(governmentUrl("/files/qa.pdf", base), "https://www.digital.go.jp/files/qa.pdf");
  for (const url of ["https://go.jp.example.com", "https://user@www.digital.go.jp", "javascript:alert(1)", "https://www.digital.go.jp:8000/"]) {
    assert.equal(governmentUrl(url), undefined);
  }
});


test("official FAQ definition lists select the matching answer body", () => {
  const page = html.parse(`<dl class="faq-list">
    <dd id="q1-1"><span class="faq-head">Ｑ１－１</span><div class="q-body">何を提出しますか。</div></dd>
    <dd><span class="faq-head">Ａ１－１</span><div class="a-body">書類を提出します。</div></dd>
    <dd><span class="faq-head">Ａ１－２</span><div class="a-body">別の回答です。</div></dd>
  </dl>`);
  assert.deepEqual(definitionQuestions(page, base), [{
    id: "1-1", question: "何を提出しますか。", answer: "書類を提出します。", anchor: "q1-1",
  }]);
});

test("Govbot contacts separate phone, fax, Web guidance and the original data fields", () => {
  const answer = [
    "対象業務等：相談の受付",
    "電話番号：03-1234-5678（代表）",
    "FAX：03-1234-5679",
    "受付時間：平日9時から17時",
    "担当：案内係",
    "公式情報：<担当窓口一覧,https://www.digital.go.jp/contact>",
  ].join("\n");
  const contact = extractContact({ id: "C-1", topic: "国等の相談窓口はこちら", question: "相談ダイヤル", answer });
  assert.ok(contact);
  assert.equal(contact.hours, "平日9時から17時");
  assert.equal(contact.originalText, answer);
  assert.equal(contact.fax, "03-1234-5679");
  assert.deepEqual(contact.channels, [
    { kind: "phone", number: "0312345678", label: "03-1234-5678（代表）" },
    { kind: "web", url: "https://www.digital.go.jp/contact", label: "担当窓口一覧" },
  ]);
});

test("a referral in the phone field stays a Web channel and general FAQ stays a question", () => {
  const index = extractContact({
    id: "C-2", topic: "個人情報流出", question: "相談したい方",
    answer: "相談窓口\n対象業務等：案内\n電話番号：最寄りの<公式一覧,https://www.digital.go.jp/area/0570-08-4914>を参照",
  });
  assert.equal(index?.name, "相談窓口");
  assert.deepEqual(index?.channels, [{ kind: "web", url: "https://www.digital.go.jp/area/0570-08-4914", label: "公式一覧" }]);
  assert.equal(extractContact({
    id: "C-3", topic: "年金", question: "窓口はどこですか", answer: "市役所に相談してください。\n電話番号：03-1234-5678",
  }), undefined);
});

test("candidate answers require a matching reuse policy and retain unique official source URLs", async () => {
  const { mergeCandidateFaq, parseCandidateManifest } = await import("./candidates.ts");
  const official = { url: "https://shinsei.e-gov.go.jp/contents/help/faq/one.html", publisher: "e-Gov", title: "電子申請", kind: "faq" } as const;
  const court = { url: "https://www.courts.go.jp/saiban/qa/", publisher: "裁判所", title: "裁判手続", kind: "faq" } as const;
  const seeds = parseCandidateManifest([official, court].map((seed) => JSON.stringify(seed)).join("\n"));
  const q = { question: "電子で申請するにはどうしますか。", answer: "電子申請ページから対象の手続きを選びます。", anchor: "申請" };
  const results = new Map([
    [official.url, { url: official.url, questions: [q, q] }],
    [court.url, { url: court.url, questions: [{ ...q, answer: "This body is not published", anchor: null }] }],
  ]);
  const merged = mergeCandidateFaq(seeds, [], [], results, new Set(), "2026-12-08");
  assert.equal(merged.entries.length, 1);
  assert.equal(merged.sources[0].license, "https://www.e-gov.go.jp/terms/");
  assert.equal(decodeURIComponent(new URL(merged.entries[0].sourceUrl!).hash), "#申請");
  assert.equal(merged.references[0].status, "collected");
  assert.deepEqual(merged.references[1].questions, [{ title: q.question, url: court.url }]);
  assert.doesNotMatch(JSON.stringify(merged), /This body is not published/);
  assert.throws(() => parseCandidateManifest(JSON.stringify({ ...official, url: "https://example.org/" })));
});

test("MHLW benefit pages keep mixed-text answers, guidance links, and real question anchors", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "sorane-mhlw-test-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "benefits.html");
  await writeFile(file, `<main>
    <div class="m-hdgLv4"><h4><a name="Q1"></a>Ｑ１ 申請には何が必要ですか。</h4></div>申請書を用意してください。<br>
    書式は<a href="/files/form.pdf">申請書の様式</a>を参照してください。
    <p><a href="#質問一覧">質問一覧に戻る&nbsp;</a></p>
    <div class="m-hdgLv3"><h3>次の手続き</h3></div>ここは別の説明です。
    <section><div class="heading-lv3"><div class="inner">
      <div class="m-hdgLv5"><h5>Q2 どこに提出しますか。</h5></div>
    </div></div><div class="clearfix"><p>管轄の窓口に提出してください。</p></div></section>
  </main>`);
  const url = "https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/0000139508.html";
  const { questions } = JSON.parse(execFileSync("python3", [join(import.meta.dirname, "extract-candidates.py")], {
    input: JSON.stringify({ url, file, title: "給付Q&A", kind: "faq", layout: "mhlw-benefits" }),
    encoding: "utf8",
  }));
  assert.deepEqual(questions.map(({ question, answer, anchor }: { question: string; answer: string; anchor: string | null }) =>
    ({ question, answer, anchor })), [
    {
      question: "申請には何が必要ですか。",
      answer: "申請書を用意してください。\n書式は<申請書の様式, https://www.mhlw.go.jp/files/form.pdf>を参照してください。",
      anchor: "Q1",
    },
    { question: "どこに提出しますか。", answer: "管轄の窓口に提出してください。", anchor: null },
  ]);
  const { reusablePolicy } = await import("./candidates.ts");
  assert.equal(reusablePolicy(url)?.terms, "https://www.mhlw.go.jp/chosakuken/index.html");
  assert.equal(reusablePolicy("https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/0000072466.html"), undefined);
});

test("weekly discovery only takes in-scope questions and keeps the canonical Myna URL", async () => {
  const { discoverCandidatePages } = await import("./candidates.ts");
  const seed = { url: "https://faq.myna.go.jp/category/show/4?site_domain=default", publisher: "マイナポータル", title: "カテゴリ", kind: "index" } as const;
  const results = new Map([[seed.url, { url: seed.url, questions: [], links: [
    { href: "/faq/show/321?page=2&category_id=3#anchor", title: "利用者登録の質問" },
    { href: "/faq/show/321?site_domain=default", title: "同じ質問" },
    { href: "https://www.moj.go.jp/faq/show/322", title: "別の機関" },
    { href: "/account/login", title: "ログイン" },
  ] }]]);
  assert.deepEqual(discoverCandidatePages([seed], results), [{
    url: "https://faq.myna.go.jp/faq/show/321?site_domain=default",
    title: "利用者登録の質問", publisher: seed.publisher, kind: "review",
  }]);
});


test("collection detects large losses in active published sources", async () => {
  const { lostSourceCoverage } = await import("./verify-source-coverage.mjs");
  const source = { id: "one", url: "https://www.jftc.go.jp/fllaw_limited/fllaw_qa.html" };
  const publication = (n: number) => ({
    sources: [source],
    entries: Array.from({ length: n }, () => ({ sourceId: source.id })),
  });
  assert.deepEqual(lostSourceCoverage(publication(117), publication(0), [source]), [
    { url: source.url, before: 117, after: 0 },
  ]);
  assert.deepEqual(lostSourceCoverage(publication(117), publication(97), [source]), []);
  assert.deepEqual(lostSourceCoverage(publication(117), publication(0), []), []);
  const pension = Array.from({ length: 25 }, (_, i) => ({
    id: `pension-${i}`, publisher: "日本年金機構", url: `https://www.nenkin.go.jp/section/faq/${i}.html`,
  }));
  const pensions = (n: number) => ({ sources: pension.slice(0, n), entries: pension.slice(0, n).map(({ id }) => ({ sourceId: id })) });
  assert.deepEqual(lostSourceCoverage(pensions(25), pensions(5), pension), [
    { publisher: "日本年金機構", before: 25, after: 5 },
  ]);
});

test("archived official answers retain their IDs and dates when robots.txt cannot be fetched", async () => {
  const { mergeCandidateFaq, useSavedCandidatePages } = await import("./candidates.ts");
  const url = "https://www.jftc.go.jp/dk/dk_qa.html";
  const publisher = "公正取引委員会";
  const title = "独占禁止法FAQ";
  const seeds = [{ url, title, publisher, kind: "faq" as const }];
  const page = { url, title, questions: [{ question: "制度の目的は。", answer: "競争を促進します。", anchor: "q1" }] };
  const snapshotAt = "2026-12-08T23:22:23.734Z";
  const saved = { publisher, license: "https://www.jftc.go.jp/kiyaku/index.html", snapshotAt, pages: [page] };
  const checkedAt = "2026-12-09T23:00:00.000Z";
  const blocked = new Set([url]);
  const live = new Map([[url, page]]);
  useSavedCandidatePages(seeds, live, blocked, saved);
  const fresh = mergeCandidateFaq(seeds, [], [], live, new Set(), checkedAt);
  assert.equal(fresh.sources[0].snapshotAt, undefined);
  const fallback = new Map<string, typeof page>();
  useSavedCandidatePages(seeds, fallback, new Set(), saved);
  assert.equal(fallback.size, 0);
  useSavedCandidatePages(seeds, fallback, blocked, saved);
  const retained = mergeCandidateFaq(seeds, [], [], fallback, blocked, checkedAt);
  assert.deepEqual(retained.entries, fresh.entries);
  assert.equal(retained.sources[0].snapshotAt, snapshotAt);
  assert.equal(retained.references[0].checkedAt, snapshotAt);
});

test("search prefers an identical agency answer and keeps exact distribution ID lookup", async () => {
  const { prepareIndex, searchEntries } = await import("./static/search.mjs");
  const shared = { kind: "faq", question: "届出が必要ですか。", answer: "手続き窓口に届け出てください。" };
  const index = prepareIndex([
    { ...shared, id: "d-1", sourceRole: "distribution" },
    { ...shared, id: "agency-1", sourceRole: "original" },
    { ...shared, id: "d-2", answer: "手続き窓口に届け出る必要はありません。", sourceRole: "distribution" },
  ]);
  assert.deepEqual(searchEntries(index, shared.question).map(({ id }) => id), ["agency-1", "d-2"]);
  assert.equal(searchEntries(index, "D-1")[0].id, "d-1");
});

test("contacts with no published channel cite the verified agency guidance", () => {
  const original = "対象業務等：評価制度構築支援\n受付時間：24時間受付\n（メール）teamnite@nite.go.jp";
  const contact = extractContact({ id: "W-82", question: "チームNITE相談窓口", topic: "国等の相談窓口はこちら", answer: original });
  assert.equal(contact?.hours, "24時間受付");
  assert.equal(contact?.email, "teamnite@nite.go.jp");
  assert.equal(contact?.originalText, original);
  assert.equal(contact?.channels[0].kind, "web");
  assert.equal(contact?.channels[0].kind === "web" && contact.channels[0].url, "https://www.nite.go.jp/nite/innovation/index.html");
});
