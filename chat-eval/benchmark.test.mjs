import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeChatRetrieval } from "../static/chat-retrieval.mjs";
import { needsLocalOffice } from "../contact-routing/rank.mjs";
import {
  buildClarificationOptions,
  detectSensitiveInput,
  evaluateRecordFreshness,
  isNonJapaneseQuery,
} from "../static/local-ai.mjs";
import { buildRelatedIndex } from "../static/related-search.mjs";
import { normalize, prepareFaqs, prepareIndex } from "../static/search.mjs";
import {
  compareSummaries,
  computeChatSuiteMetrics,
  computeContactMetrics,
  computeFaqMetrics,
  formatMarkdownReport,
  percentile,
} from "./metrics.mjs";

test("percentile computes p50, p95, and handles empty input", () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 50);
  assert.equal(percentile([50, 10, 30, 40, 20], 50), 30);
});

test("computeFaqMetrics, computeContactMetrics, compareSummaries, and formatMarkdownReport compute expected metrics and deltas", () => {
  const faq = computeFaqMetrics([
    { category: "answer", expected: ["a-1"], results: ["a-1", "a-2"], strictPool: ["a-1"], latencyMs: 10 },
    { category: "answer", expected: ["b-1"], results: ["x-1", "b-1", "x-2"], strictPool: [], latencyMs: 30 },
    { category: "answer", expected: ["c-1"], results: [], strictPool: [], latencyMs: 50 },
    { category: "outside", expected: [], results: ["x-1"], latencyMs: 20 },
    { category: "outside", expected: [], results: [], latencyMs: 15 },
    { category: "unanswerable", expected: [], results: [], latencyMs: 5 },
  ]);
  assert.equal(faq.answer.total, 3);
  assert.equal(faq.answer.hitAt1, 1);
  assert.equal(faq.answer.hitAt3, 2);
  assert.equal(faq.answer.hitAt5, 2);
  assert.equal(faq.answer.strictPoolHit, 1);
  assert.equal(faq.answer.zeroResults, 1);
  assert.equal(faq.answer.mrrAt5, 0.5);
  assert.equal(faq.outside.falsePositives, 1);
  assert.equal(faq.outside.falsePositiveRate, 0.5);
  assert.equal(faq.unanswerable.withCandidates, 0);

  const contact = computeContactMetrics([
    { expectedContacts: ["U-15"], surfacedContacts: ["U-15", "P-20"], contactRoutingTriggered: false, latencyMs: 12 },
    { expectedContacts: ["P-20"], surfacedContacts: ["U-15", "P-20"], contactRoutingTriggered: true, latencyMs: 40 },
    { expectedContacts: [], surfacedContacts: ["P-20"], latencyMs: 8 },
    { expectedContacts: [], surfacedContacts: [], latencyMs: 6 },
  ]);
  assert.equal(contact.withExpected.hitAt1, 1);
  assert.equal(contact.withExpected.recallAt3, 2);
  assert.equal(contact.withExpected.precisionAt1, 0.5);
  assert.equal(contact.withExpected.precisionAt3, 0.5);
  assert.equal(contact.withExpected.contactRoutingTriggered, 1);
  assert.equal(contact.missing.falsePositives, 1);
  assert.equal(contact.missing.falsePositiveRate, 0.5);

  const chat = computeChatSuiteMetrics([
    { expectedFaqs: ["a-b-26"], expectedContacts: [], results: ["a-b-26"], surfacedContacts: [], latencyMs: 10 },
    { expectedFaqs: ["d-e-03"], expectedContacts: ["U-15"], results: ["d-e-03"], surfacedContacts: ["U-15"], latencyMs: 12 },
    { expectedFaqs: [], expectedContacts: [], results: [], surfacedContacts: [], latencyMs: 5 },
  ]);
  assert.equal(chat.faq.hitAt3Rate, 1);
  assert.equal(chat.contact.hitAt3Rate, 1);
  assert.equal(chat.negative.falsePositiveRate, 0);

  const baseline = {
    faq: { answer: { hitAt1Rate: 0.2, hitAt3Rate: 0.5, hitAt5Rate: 0.5, mrrAt5: 0.3, strictPoolHitRate: 0.2, zeroResultRate: 0.5 }, outside: { falsePositiveRate: 0.5 } },
    contact: { withExpected: { hitAt1Rate: 0.5, recallAt3Rate: 0.5, precisionAt3: 0.5 }, missing: { falsePositiveRate: 0.5 } },
  };
  const current = { faq, contact, chat };
  const diff = compareSummaries(current, baseline);
  assert.ok(diff["faq.answer.mrrAt5"].delta > 0);
  assert.equal(diff["contact.withExpected.recallAt3Rate"].delta, 0.5);

  const md = formatMarkdownReport({
    meta: { mode: "hybrid-lexical", split: "holdout", corpus: { checkedAt: "2026-12-18", version: "abc" }, profile: { id: "hybrid-lexical" } },
    summary: current,
    failures: { faqMisses: [{ id: "answer-1", expected: ["c-1"], results: [] }], contactMisses: [], guardFalsePositives: [] },
  }, diff);
  assert.match(md, /# Chat Pipeline Evaluation \(hybrid-lexical, split=holdout\)/);
  assert.match(md, /\+50\.0pt/);
  assert.match(md, /\[FAQ miss\] answer-1/);
});

test("executeChatRetrieval preserves fast online path, resolves relatedContactId, triggers contact-routing, and handles aliases offline", async () => {
  const faq = {
    id: "A-b-26",
    kind: "faq",
    url: "/a-b-26.html",
    question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。",
    answer: "転入先の市区町村で申請手続を行ってください。",
  };
  const linkedFaq = {
    id: "D-e-03",
    kind: "faq",
    url: "/d-e-03.html",
    question: "年金の相談先はどこですか。",
    answer: "ねんきんダイヤルにお問い合わせください。",
    relatedContactId: "U-15",
  };
  const nenkinDial = {
    id: "U-15",
    kind: "contact",
    url: "/contacts/u-15.html",
    question: "ねんきんダイヤル",
    answer: "年金に関するご相談",
  };
  const records = [faq, linkedFaq, nenkinDial];
  const all = prepareIndex(records);
  const faqs = prepareFaqs(records);
  const byId = new Map(all.map((r) => [r.id.toLowerCase(), r]));
  const related = buildRelatedIndex(records, normalize);

  let loadCalls = 0;
  const loadRecords = async () => {
    loadCalls += 1;
    return { all, faqs, byId, loadRelated: async () => related, savedAt: "2026-12-18T00:00:00Z" };
  };

  // Fast online path skips local index when no relatedContactId and AI unavailable
  const fast = await executeChatRetrieval({
    queryText: "手続きの概要",
    onlineEnabled: true,
    aiState: "unavailable",
    hasSavedOffline: false,
    searchOnline: async () => ({ retrieval: "semantic", results: [faq] }),
    loadRecords,
  });
  assert.equal(loadCalls, 0);
  assert.equal(fast.usedLocalIndex, false);
  assert.equal(fast.contactRoutingTriggered, false);
  assert.equal(fast.results[0].url, faq.url);

  // relatedContactId triggers local load to attach U-15
  const linked = await executeChatRetrieval({
    queryText: "D-e-03",
    onlineEnabled: true,
    aiState: "unavailable",
    hasSavedOffline: false,
    searchOnline: async () => ({ retrieval: "online", results: [linkedFaq] }),
    loadRecords,
  });
  assert.equal(loadCalls, 1);
  assert.equal(linked.contacts[0].url, nenkinDial.url);

  // Contact-intent query triggers contact-routing when no contact in initial search
  const modes = [];
  const routed = await executeChatRetrieval({
    queryText: "年金の電話番号を教えて",
    onlineEnabled: true,
    aiState: "unavailable",
    hasSavedOffline: false,
    searchOnline: async (_q, { mode } = {}) => {
      modes.push(mode ?? "search");
      if (mode === "contact-routing") return { routing: "matched", results: [nenkinDial] };
      return { retrieval: "online", results: [faq] };
    },
    loadRecords,
  });
  assert.deepEqual(modes, ["search", "contact-routing"]);
  assert.equal(routed.contactRoutingTriggered, true);
  assert.equal(routed.contacts[0].url, nenkinDial.url);

  // Offline mode resolves spoken alias and returns savedAt
  const offline = await executeChatRetrieval({
    queryText: "引っ越すけど子ども手当はどうなる？",
    onlineEnabled: false,
    aiState: "unavailable",
    hasSavedOffline: true,
    searchOnline: async () => { throw new Error("must not call online"); },
    loadRecords,
  });
  assert.equal(offline.savedAt, "2026-12-18T00:00:00Z");
  assert.equal(offline.results[0].url, faq.url);
});

test("chat-eval/benchmark.mjs runs end-to-end in hybrid-lexical mode with markdown and baseline diff", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "faq-chat-eval-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const assetDir = path.join(tmp, "assets");
  fs.mkdirSync(assetDir, { recursive: true });

  const records = [
    { id: "A-b-26", kind: "faq", url: "/a-b-26.html", question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。", answer: "転入先の市区町村で申請手続を行ってください。" },
    { id: "D-e-03", kind: "faq", url: "/d-e-03.html", question: "年金の相談先はどこですか。", answer: "ねんきんダイヤルにお問い合わせください。", relatedContactId: "U-15" },
    {
      id: "U-15",
      kind: "contact",
      url: "/contacts/u-15.html",
      question: "ねんきんダイヤル",
      answer: "年金に関する一般的なご相談",
      contact: { channels: [{ kind: "phone", number: "0570051165", label: "0570-05-1165" }] },
    },
    {
      id: "P-20",
      kind: "contact",
      url: "/contacts/p-20.html",
      question: "法務省代表電話番号",
      answer: "法務省の所管業務全般に関するお問い合わせ",
      contact: { channels: [{ kind: "phone", number: "0335804111", label: "03-3580-4111" }] },
    },
  ];
  const related = buildRelatedIndex(records, normalize);
  fs.writeFileSync(path.join(assetDir, "index.json"), JSON.stringify(records));
  fs.writeFileSync(path.join(assetDir, "related.json"), JSON.stringify(related));
  fs.writeFileSync(path.join(assetDir, "offline.json"), JSON.stringify({
    checkedAt: "2026-12-18T00:00:00.000Z",
    version: "0123456789abcdef",
    index: "/index.json",
    related: "/related.json",
    vectors: "/missing.f32",
  }));

  const baselinePath = path.join(tmp, "baseline.json");
  const reportPath = path.join(tmp, "report.json");
  const mdPath = path.join(tmp, "summary.md");

  execFileSync(process.execPath, [
    "chat-eval/benchmark.mjs", assetDir, baselinePath,
    "--mode", "hybrid-lexical", "--split", "holdout", "--allow-partial",
  ]);
  const stdout = execFileSync(process.execPath, [
    "chat-eval/benchmark.mjs", assetDir, reportPath,
    "--mode", "hybrid-lexical", "--split", "holdout", "--allow-partial",
    "--baseline", baselinePath, "--markdown", mdPath,
  ], { encoding: "utf8" });

  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.equal(report.meta.mode, "hybrid-lexical");
  assert.ok(report.diff);
  assert.equal(report.summary.chat.contact.hitAt3Rate, 1);
  assert.equal(report.summary.chat.negative.falsePositiveRate, 0);
  assert.match(stdout, /# Chat Pipeline Evaluation/);
  assert.match(fs.readFileSync(mdPath, "utf8"), /## Chat-Specific Cases/);
});

test("chat-eval/cases.jsonl maintains valid schema, unique IDs, and full category coverage", () => {
  const validGroups = new Set([
    "alias",
    "linked-contact",
    "direct-contact",
    "local-guard",
    "cross-lingual",
    "negative",
  ]);
  const rawLines = fs.readFileSync(new URL("./cases.jsonl", import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim());
  assert.ok(rawLines.length >= 20, `Expected at least 20 chat-eval cases, got ${rawLines.length}`);

  const ids = new Set();
  const groups = new Set();
  for (const line of rawLines) {
    const entry = JSON.parse(line);
    assert.equal(typeof entry.id, "string");
    assert.ok(entry.id.trim().length > 0);
    assert.equal(ids.has(entry.id), false, `Duplicate chat-eval case id: ${entry.id}`);
    ids.add(entry.id);
    assert.ok(validGroups.has(entry.group), `Unexpected group "${entry.group}" for ${entry.id}`);
    groups.add(entry.group);
    assert.equal(typeof entry.query, "string");
    assert.ok(entry.query.trim().length > 0);
    assert.ok(Array.isArray(entry.expectedFaqs));
    assert.ok(Array.isArray(entry.expectedContacts));
    if (entry.group !== "local-guard" && entry.group !== "negative") {
      assert.ok(
        entry.expectedFaqs.length > 0 || entry.expectedContacts.length > 0,
        `Non-negative case ${entry.id} must declare expectedFaqs or expectedContacts`,
      );
    }
  }
  for (const group of validGroups) {
    assert.ok(groups.has(group), `Missing chat-eval group: ${group}`);
  }
});

test("deterministic quality regression gates pass for guards, freshness, clarification, and cross-lingual routing", () => {
  assert.equal(needsLocalOffice("区役所の住民票担当の電話番号を教えて"), true);
  assert.equal(needsLocalOffice("市役所の粗大ごみ予約の電話番号"), true);
  assert.equal(needsLocalOffice("ねんきんダイヤル"), false);

  assert.equal(detectSensitiveInput("マイナンバー 1234-5678-9012").detected, true);
  assert.equal(detectSensitiveInput("児童手当は年間120000円ですか").detected, false);
  assert.equal(detectSensitiveInput("teamnite@nite.go.jp").detected, false);

  assert.equal(evaluateRecordFreshness({ verifiedAt: "2026-12-01" }, { now: new Date("2026-12-19T00:00:00Z") }).status, "current");
  assert.equal(evaluateRecordFreshness({ verifiedAt: "2026-01-01", expiresAt: "2026-06-30" }, { now: new Date("2026-12-19T00:00:00Z") }).status, "expired");
  assert.equal(evaluateRecordFreshness({ snapshotAt: "2026-11-15" }, { now: new Date("2026-12-19T00:00:00Z") }).status, "snapshot");

  const clarify = buildClarificationOptions("申請", [
    { kind: "faq", topic: "子育て", question: "児童手当の申請" },
    { kind: "faq", topic: "医療保険", question: "高額療養費の申請" },
  ]);
  assert.equal(clarify.needed, true);
  assert.equal(clarify.topics.length, 2);

  assert.equal(isNonJapaneseQuery("child allowance after moving"), true);
  assert.equal(isNonJapaneseQuery("怎么办理居住证"), true);
  assert.equal(isNonJapaneseQuery("児童手当の手続き"), false);
  assert.equal(isNonJapaneseQuery("A-b-26"), false);
});

