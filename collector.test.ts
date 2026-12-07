import assert from "node:assert/strict";
import test from "node:test";
import rehypeParse from "rehype-parse";
import { unified } from "unified";
import { definitionQuestions, headingQuestions, tableQuestions } from "./crawl.ts";
import { faqLabel, governmentUrl } from "./model.ts";

const html = unified().use(rehypeParse);
const base = "https://www.digital.go.jp/policies/faq";
test("heading pairs require a matching answer identifier and keep links to original guidance", () => {
  const page = html.parse(`<main>
    <h2 id="registration">Q1-2 どこで登録しますか。</h2><h3>A1-2</h3>
    <p>詳細は<a href="/service/register">登録方法</a>をご覧ください。</p>
    <p>個別に確認してください。<script>omit()</script></p>
    <h2>Q1-3 申請できますか。</h2><h3>A2</h3><p>この回答は別の項目です。</p>
    <h2>対象外</h2><p>ページの補足です。</p>
  </main>`);
  const [entry, ...rest] = headingQuestions(page, base);
  assert.equal(rest.length, 0);
  assert.equal(entry.id, "1-2");
  assert.equal(entry.anchor, "registration");
  assert.equal(entry.question, "どこで登録しますか。");
  assert.match(entry.answer, /<登録方法, https:\/\/www\.digital\.go\.jp\/service\/register>/);
  assert.doesNotMatch(entry.answer, /omit|補足|別の項目/);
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

test("catalog links are public government URLs and FAQ labels include Japanese punctuation", () => {
  assert.equal(governmentUrl("/files/qa.pdf", base), "https://www.digital.go.jp/files/qa.pdf");
  for (const url of ["https://go.jp.example.com", "https://user@www.digital.go.jp", "javascript:alert(1)", "https://www.digital.go.jp:8000/"]) {
    assert.equal(governmentUrl(url), undefined);
  }
  for (const title of ["よくあるお問い合わせ（ＦＡＱ）", "教科書Ｑ＆Ａ", "質疑応答集"]) assert.ok(faqLabel(title));
  assert.ok(!faqLabel("予算報告書"));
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
