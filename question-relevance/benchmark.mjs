import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createBenchmarkAI } from "../benchmark-ai.mjs";
import { dimensions } from "../semantic.mjs";
import { createWorker } from "../worker.mjs";
import { acceptsQuestionScore, questionThresholds } from "./policy.mjs";

const [command, assetDir, policyPath, reportPath] = process.argv.slice(2);
assert.ok(["tune", "verify"].includes(command) && assetDir && policyPath && reportPath,
  "Usage: node faq/question-relevance/benchmark.mjs <tune|verify> <asset-dir> <policy.json> <report.json>");
const previous = { minCosine: 0.72, minReranker: 0.10, strongCosine: 0.79 };
const casesFile = command === "tune" ? "calibration.jsonl" : "holdout.jsonl";
const caseText = await readFile(new URL(casesFile, import.meta.url), "utf8");
const cases = caseText.trim().split("\n").map(JSON.parse);
const unique = (xs) => new Set(xs).size === xs.length;
assert.ok(unique(cases.map(({ id }) => id)) && unique(cases.map(({ query }) => query)), "Duplicate benchmark question");

const asset = (path) => readFile(join(assetDir, basename(path)));
const files = JSON.parse(await asset("offline.json"));
const [index, related, vectors] = await Promise.all([files.index, files.related, files.vectors].map(asset));
const records = JSON.parse(index);
assert.equal(vectors.length, records.length * dimensions * Float32Array.BYTES_PER_ELEMENT);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const corpus = { checkedAt: files.checkedAt, version: files.version, index: sha256(index), related: sha256(related), vectors: sha256(vectors) };
const casesSha256 = sha256(caseText);
const locked = command === "verify" ? JSON.parse(await readFile(policyPath, "utf8")) : null;
if (locked) assert.deepEqual(corpus, locked.corpus, "Use the same corpus for calibration and verification");
const ids = new Set(records.map(({ id }) => id.toLowerCase()));
const idsByUrl = new Map(records.map(({ id, url }) => [url, id.toLowerCase()]));
for (const { id, category, query, expected } of cases) {
  assert.ok(typeof query === "string" && query.trim() && query.length <= 120, `Invalid query: ${id}`);
  assert.ok(["answer", "outside", "unanswerable"].includes(category), `Invalid category: ${id}`);
  assert.ok(Array.isArray(expected) && (expected.length > 0) === (category === "answer"), `Invalid evidence: ${id}`);
  for (const record of expected) assert.ok(ids.has(record), `Missing published record ${record} for ${id}`);
}

const localAssets = new Map([
  ["/offline.json", JSON.stringify(files)], [files.index, index], [files.related, related], [files.vectors, vectors],
]);
const { runAI, usage, waitForCalls } = await createBenchmarkAI(join(assetDir, "ai-cache"));
const scope = new AsyncLocalStorage();
const scoredWorker = createWorker({
  acceptQuestionResult(record, cosine, reranker) {
    assert.ok(Number.isFinite(cosine) && Number.isFinite(reranker), "Unscored reranker result");
    scope.getStore().push({ id: record.id.toLowerCase(), url: record.url, cosine, reranker });
    return true;
  },
});
const runtimeWorker = createWorker();
const bindings = {
  ASSETS: { async fetch(url) { return new Response(localAssets.get(url.pathname), { status: localAssets.has(url.pathname) ? 200 : 404 }); } },
  AI: { run: runAI },
};
const request = async (worker, query, kind) => {
  const response = await worker.fetch(new Request("https://faq.sorane.dev/api/search", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, kind }),
  }), bindings);
  assert.equal(response.status, 200);
  return response.json();
};

const scopes = command === "tune" ? [undefined] : [undefined, "faq"];
const rows = [];
for (const kind of scopes) {
  for (let offset = 0; offset < cases.length; offset += 5) {
    const batch = await Promise.all(cases.slice(offset, offset + 5).map(async (fixture) => {
      const scores = [];
      const result = await scope.run(scores, () => request(scoredWorker, fixture.query, kind));
      if (result.retrieval === "semantic") {
        assert.deepEqual(result.results.map(({ url }) => url), scores.map(({ url }) => url), fixture.id);
      } else assert.equal(scores.length, 0, fixture.id);
      const row = {
        ...fixture, kind: kind ?? "all", scores,
        lexical: result.retrieval === "semantic" ? [] : result.results.map(({ url }) => ({ id: idsByUrl.get(url), url })),
      };
      const actual = await request(runtimeWorker, fixture.query, kind);
      assert.deepEqual(predict(row, questionThresholds).map(({ url }) => url),
        actual.results.map(({ url }) => url), `Replay differs from the Worker for ${fixture.id}`);
      return row;
    }));
    rows.push(...batch);
  }
}
await waitForCalls();

function predict(row, thresholds) {
  return row.lexical.length ? row.lexical : row.scores.filter(({ cosine, reranker }) =>
    acceptsQuestionScore(cosine, reranker, thresholds));
}

function measure(group, thresholds) {
  const totals = { answer: 0, at1: 0, at5: 0, answerWithNoResults: 0, outside: 0, outsideShown: 0,
    unanswerable: 0, unanswerableShown: 0, shown: 0 };
  for (const row of group) {
    const hits = predict(row, thresholds);
    totals.shown += hits.length;
    totals[row.category]++;
    if (row.category === "answer") {
      if (row.expected.includes(hits[0]?.id)) totals.at1++;
      if (hits.slice(0, 5).some(({ id }) => row.expected.includes(id))) totals.at5++;
      if (!hits.length) totals.answerWithNoResults++;
    } else if (hits.length) totals[`${row.category}Shown`]++;
  }
  return totals;
}

function calibrate() {
  const baseline = measure(rows, previous);
  const grid = [];
  for (const minCosine of [0.68, 0.70, 0.72, 0.74, 0.76, 0.78]) {
    for (const minReranker of [0.005, 0.01, 0.02, 0.035, 0.05, 0.075, 0.10, 0.15, 0.25, 0.40, 0.55, 0.70, 0.85, 0.95]) {
      for (const strongCosine of [0.76, 0.77, 0.78, 0.79, 0.80, 0.81, 0.82, 0.84, 0.86]) {
        if (strongCosine < minCosine) continue;
        const thresholds = { minCosine, minReranker, strongCosine };
        grid.push({ thresholds, metrics: measure(rows, thresholds) });
      }
    }
  }
  const eligible = grid.filter(({ metrics }) => metrics.outsideShown <= baseline.outsideShown &&
    metrics.unanswerableShown <= baseline.unanswerableShown && metrics.at1 >= baseline.at1);
  eligible.sort((a, b) => b.metrics.at5 - a.metrics.at5 || b.metrics.at1 - a.metrics.at1 ||
    a.metrics.unanswerableShown - b.metrics.unanswerableShown || a.metrics.shown - b.metrics.shown);
  assert.ok(eligible.length);
  const selected = eligible[0];
  return { baseline, selected, grid, eligible: eligible.length };
}

const calibration = command === "tune" ? calibrate() : null;
const thresholds = calibration?.selected.thresholds ?? locked.thresholds;
if (calibration) await writeFile(policyPath, JSON.stringify({ thresholds, corpus, casesSha256 }, null, 2) + "\n");
const summary = Object.fromEntries([...Map.groupBy(rows, ({ kind }) => kind)].map(([kind, group]) => [kind, {
  previous: measure(group, previous), tuned: measure(group, thresholds),
}]));
const results = rows.map((row) => ({ ...row, previous: predict(row, previous), tuned: predict(row, thresholds) }));
await writeFile(reportPath, JSON.stringify({ corpus, casesSha256, thresholds, summary, calibration, usage, results }, null, 2) + "\n");
console.log(JSON.stringify({ corpus: corpus.version, thresholds, summary, gridSize: calibration?.grid.length, eligible: calibration?.eligible, usage }, null, 2));
