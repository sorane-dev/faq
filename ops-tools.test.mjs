import { deployVersion } from "./scripts/deploy-version.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { diffCollections, formatDiffMarkdown } from "./diff-collection.mjs";
import { checkUrlHealth, extractOfficialUrls, formatLinkReportMarkdown } from "./check-links.mjs";

test("diffCollections compares entries[] and records[] and formats markdown summary", () => {
  const prev = {
    entries: [
      { id: "A-b-26", topic: "子育て", question: "児童手当の転居手続き", answer: "旧回答", verifiedAt: "2026-01-01" },
      { id: "C-e-2", topic: "医療保険", question: "高額療養費とは", answer: "同じ回答", url: "/c-e-2.html" },
      { id: "OLD-1", topic: "税", question: "廃止された制度", answer: "終了" },
    ],
  };
  const curr = {
    records: [
      { id: "a-b-26", topic: "子育て", question: "児童手当の転居手続き", answer: "新回答", verifiedAt: "2026-12-01" },
      { id: "C-e-2", topic: "医療保険", question: "高額療養費とは", answer: "同じ回答", url: "/c-e-2.html" },
      { id: "NEW-1", topic: "年金", question: "新しい年金制度", answer: "新設" },
    ],
  };

  const diff = diffCollections(prev, curr);
  assert.equal(diff.addedCount, 1);
  assert.equal(diff.removedCount, 1);
  assert.equal(diff.modifiedCount, 1);
  assert.equal(diff.unchangedCount, 1);
  assert.deepEqual(diff.modified[0].changedFields, ["answer", "verifiedAt"]);
  assert.deepEqual(diff.byTopic["子育て"], { added: 0, removed: 0, modified: 1 });
  assert.deepEqual(diff.byTopic["年金"], { added: 1, removed: 0, modified: 0 });
  assert.deepEqual(diff.byTopic["税"], { added: 0, removed: 1, modified: 0 });

  const md = formatDiffMarkdown(diff);
  assert.match(md, /追加: \*\*1\*\* 件/);
  assert.match(md, /更新: \*\*1\*\* 件/);
  assert.match(md, /削除: \*\*1\*\* 件/);
  assert.match(md, /answer, verifiedAt/);
});

test("extractOfficialUrls deduplicates HTTPS official links and excludes unsafe/non-HTTPS URLs", () => {
  const urls = extractOfficialUrls({
    entries: [
      {
        agencyUrl: "https://www.cfa.go.jp/policies/#section",
        sourceUrl: "https://www.cfa.go.jp/policies/",
        answerReferralUrl: "http://insecure.example/",
        localUrl: "https://example.lg.jp/childcare/",
      },
      {
        agencyUrl: "https://user:pass@secret.example/",
        sourceUrl: "javascript:alert(1)",
      },
    ],
  });
  assert.deepEqual(urls, [
    "https://example.lg.jp/childcare/",
    "https://www.cfa.go.jp/policies/",
  ]);
});

test("checkUrlHealth classifies ok, 405->GET fallback, blocked (403/429), broken (404), and timeout", async () => {
  const methods = [];
  const mockFetch = async (url, init) => {
    methods.push([url, init.method]);
    if (url.endsWith("/ok")) return new Response(null, { status: 200 });
    if (url.endsWith("/redirect")) return new Response(null, { status: 301 });
    if (url.endsWith("/no-head")) {
      return init.method === "HEAD"
        ? new Response(null, { status: 405 })
        : new Response("ok", { status: 200 });
    }
    if (url.endsWith("/waf")) return new Response(null, { status: 403 });
    if (url.endsWith("/missing")) return new Response(null, { status: 404 });
    if (url.endsWith("/slow")) {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }
    return new Response(null, { status: 500 });
  };

  const report = await checkUrlHealth([
    "https://example.go.jp/ok",
    "https://example.go.jp/redirect",
    "https://example.go.jp/no-head",
    "https://example.go.jp/waf",
    "https://example.go.jp/missing",
    "https://example.go.jp/slow",
  ], { fetchImpl: mockFetch, concurrency: 2, timeoutMs: 500 });

  assert.equal(report.total, 6);
  assert.equal(report.okCount, 3);
  assert.equal(report.blockedCount, 1);
  assert.equal(report.brokenCount, 2);
  assert.ok(methods.some(([u, m]) => u.endsWith("/no-head") && m === "HEAD"));
  assert.ok(methods.some(([u, m]) => u.endsWith("/no-head") && m === "GET"));

  const md = formatLinkReportMarkdown(report);
  assert.match(md, /正常 \(2xx\/3xx\): \*\*3\*\* 件/);
  assert.match(md, /missing \(HTTP 404\)/);
  assert.match(md, /slow \(timeout\)/);
  assert.match(md, /waf \(HTTP 403\)/);
});

test("deployment evidence requires exactly one version for the intended worker", () => {
  const worker = "sorane-faq";
  const version = "00000000-0000-0000-0000-000000000001";
  const row = JSON.stringify({ type: "deploy", worker_name: worker, version_id: version });
  assert.equal(deployVersion("{}\n" + row + "\n", worker), version);
  assert.throws(() => deployVersion(row, "other"));
  assert.throws(() => deployVersion(row + "\n" + row, worker));
  assert.throws(() => deployVersion(row.replace(version, "unknown"), worker));
});
