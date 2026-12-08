import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { storeSnapshot } from "./database.ts";
import { invoiceGuideNumbers, invoiceQuestion, readHtml, type FaqRecord, type PdfRecord } from "./extract.ts";
import { parsePage, type Collection, type Target } from "./sources.ts";

function target(collection: Collection, id = "001"): Target {
  const url = `https://www.nta.go.jp/${collection}/${id}`;
  return { collection, id, url, indexUrl: `https://www.nta.go.jp/${collection}/`, title: "見出し",
    format: collection === "invoice-faq" ? "pdf" : "html" };
}

test("case extraction keeps the facts, legal references and caveats", () => {
  const source = target("tax-case");
  const page = parsePage({ url: source.url, contentType: "text/html; charset=UTF-8", bytes: Buffer.from(`
    <div id="contents"><div id="bodyArea"><div class="page-header"><h1>事例の見出し</h1></div>
      <h2>【照会要旨】</h2><p>照会に必要な事実関係。</p>
      <h2>【回答要旨】</h2><p>回答本文。</p>
      <h2>【関係法令通達】</h2><p><a href="/law/reference.htm">根拠条文</a></p>
      <p>令和８年４月１日現在の法令等。前提が異なる場合があります。</p>
      <div class="contents-feedback">アンケート</div>
    </div></div>`) });
  const row = readHtml(page, source);
  assert.equal(row.question, "照会に必要な事実関係。");
  assert.equal(row.sourceAsOf, "令和8年4月1日現在");
  assert.match(row.answer, /根拠条文 <https:\/\/www\.nta\.go\.jp\/law\/reference\.htm>/);
  assert.match(row.answer, /前提が異なる場合/);
  assert.doesNotMatch(row.answer, /アンケート/);
});

test("invoice extraction matches numbered PDF questions and preserves the answer layout", () => {
  const source = { ...target("invoice-faq", "17-2"), title: "事例の見出し" };
  const pdf = "（事例の見出し）\n\n 問 １７－２ 申請は必要ですか。 【令和７年４月追加】\n【答】\n本文。\n 表 1\n 表 2";
  const row = invoiceQuestion(pdf, source);
  assert.equal(row.title, "事例の見出し");
  assert.equal(row.question, "申請は必要ですか。");
  assert.equal(row.answer, "本文。\n 表 1\n 表 2");
  assert.deepEqual(invoiceGuideNumbers(pdf + "\n 問１ 3万円の例\n 問17-2 同じ例"), new Set(["17-2", "1"]));
  assert.throws(() => invoiceQuestion(pdf, target("invoice-faq", "17-3")), /question number/);
});

test("an incomplete, older or failed replacement leaves the published rows and other tables intact", () => {
  const temporary = mkdtempSync(join(tmpdir(), "sorane-nta-db-"));
  const path = join(temporary, "test.sqlite3");
  try {
    const targets: Target[] = [target("tax-answer"), target("filing-faq"), target("tax-case"), target("invoice-faq")];
    const records: FaqRecord[] = targets.map((source) => ({
      target: source, title: "見出し", question: "質問", answer: "回答", sha256: "test",
    }));
    const pdf: PdfRecord = { target: targets[3], sha256: "test", text: "PDF原文", bytes: Buffer.from("%PDF-synthetic") };
    const prior = new DatabaseSync(path);
    prior.exec("CREATE TABLE other (value TEXT); INSERT INTO other VALUES ('keep')");
    prior.close();

    const started = "2026-12-08T00:00:00.000Z";
    const next = "2026-12-08T00:01:00.000Z";
    storeSnapshot(path, started, targets, records, [pdf]);
    assert.throws(() => storeSnapshot(path, next, targets, records.slice(0, -1), [pdf]), /Incomplete snapshot/);
    assert.throws(() => storeSnapshot(path, started, targets, records, [pdf]), /newer collection/);
    const duplicate: PdfRecord = { ...pdf, target: { ...pdf.target, id: "other", document: true } };
    assert.throws(() => storeSnapshot(path, next, [...targets, duplicate.target], records, [pdf, duplicate]), /UNIQUE constraint/);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM nta_faq").get()?.n, 4);
      assert.equal(db.prepare("SELECT started_at FROM nta_faq_snapshot").get()?.started_at, started);
      assert.equal(db.prepare("SELECT value FROM other").get()?.value, "keep");
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    } finally {
      db.close();
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
