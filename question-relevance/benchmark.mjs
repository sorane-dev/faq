import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBenchmarkAI } from "../benchmark-ai.mjs";
import { isDefaultCloudflareProfile } from "../semantic.mjs";
import { parseSemanticCliArgs, resolveAssetPath, resolveVectorsPath } from "../semantic-cli.mjs";
import { createWorker } from "../worker.mjs";
import { acceptsQuestionScore, questionThresholds } from "./policy.mjs";

const {
  positional,
  profile,
  region,
  vectorsPath,
  maxOutside,
  maxUnanswerable,
} = parseSemanticCliArgs(process.argv.slice(2));
const [command, assetDir, policyPath, reportPath] = positional;
assert.ok(["tune", "verify"].includes(command) && assetDir && policyPath && reportPath,
  "Usage: node question-relevance/benchmark.mjs <tune|verify> <asset-dir> <policy.json> <report.json> [--profile <name>] [--dimensions <n>]");

const defaultCloudflare = isDefaultCloudflareProfile(profile);
const previous = defaultCloudflare ? { minCosine: 0.72, minReranker: 0.10, strongCosine: 0.79 } : questionThresholds;
const casesFile = command === "tune" ? "calibration.jsonl" : "holdout.jsonl";
const caseText = await readFile(new URL(casesFile, import.meta.url), "utf8");
const cases = caseText.trim().split("\n").map(JSON.parse);
const unique = (xs) => new Set(xs).size === xs.length;
assert.ok(unique(cases.map(({ id }) => id)) && unique(cases.map(({ query }) => query)), "Duplicate benchmark question");

const files = JSON.parse(await readFile(join(assetDir, "offline.json"), "utf8"));
const resolvedVectorsPath = resolveVectorsPath(assetDir, files, profile, vectorsPath);
const [index, related, vectors] = await Promise.all([
  readFile(resolveAssetPath(assetDir, files.index)),
  readFile(resolveAssetPath(assetDir, files.related)),
  readFile(resolvedVectorsPath),
]);
const records = JSON.parse(index);
assert.equal(vectors.length, records.length * profile.dimensions * Float32Array.BYTES_PER_ELEMENT);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const profileSummary = {
  id: profile.id,
  provider: profile.provider,
  embeddingModel: profile.embeddingModel,
  rerankerModel: profile.rerankerModel,
  dimensions: profile.dimensions,
};
const corpus = {
  checkedAt: files.checkedAt,
  version: files.version,
  index: sha256(index),
  related: sha256(related),
  vectors: sha256(vectors),
  ...(defaultCloudflare ? {} : { profile: profileSummary }),
};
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
const { ai, usage, waitForCalls } = await createBenchmarkAI(join(assetDir, "ai-cache"), { profile, region });
const scope = new AsyncLocalStorage();
const scoredWorker = createWorker({
  semantic: profile,
  logger: () => {},
  acceptQuestionResult(record, cosine, reranker) {
    assert.ok(Number.isFinite(cosine) && Number.isFinite(reranker), "Unscored reranker result");
    scope.getStore().push({ id: record.id.toLowerCase(), url: record.url, cosine, reranker });
    return true;
  },
});
const replayThresholds = defaultCloudflare ? questionThresholds : (locked?.thresholds ?? questionThresholds);
const runtimeWorker = createWorker({
  semantic: profile,
  logger: () => {},
  acceptQuestionResult: (_, cosine, score) => acceptsQuestionScore(cosine, score, replayThresholds),
});
const bindings = {
  ASSETS: { async fetch(url) { return new Response(localAssets.get(url.pathname), { status: localAssets.has(url.pathname) ? 200 : 404 }); } },
  AI: ai,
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
      assert.deepEqual(predict(row, replayThresholds).map(({ url }) => url),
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

function summarizeDistribution(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    count: sorted.length,
    min: sorted[0],
    median: pick(0.5),
    p90: pick(0.9),
    max: sorted[sorted.length - 1],
  };
}

function computeScoreStats(group) {
  const stats = {};
  for (const category of ["answer", "outside", "unanswerable"]) {
    const subset = group.filter((row) => row.category === category);
    const cosines = subset.flatMap((row) => row.scores.map(({ cosine }) => cosine));
    const rerankers = subset.flatMap((row) => row.scores.map(({ reranker }) => reranker));
    const entry = {
      cosine: summarizeDistribution(cosines),
      reranker: summarizeDistribution(rerankers),
    };
    if (category === "answer") {
      const expectedScores = subset.flatMap((row) =>
        row.scores.filter(({ id }) => row.expected.includes(id)));
      entry.expectedCosine = summarizeDistribution(expectedScores.map(({ cosine }) => cosine));
      entry.expectedReranker = summarizeDistribution(expectedScores.map(({ reranker }) => reranker));
    }
    stats[category] = entry;
  }
  return stats;
}

function calibrate() {
  const baseline = measure(rows, previous);
  const grid = [];

  if (defaultCloudflare) {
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

  for (const minCosine of [0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75]) {
    for (const minReranker of [0.005, 0.01, 0.02, 0.035, 0.05, 0.075, 0.10, 0.15, 0.25, 0.40, 0.55, 0.70, 0.85, 0.95]) {
      for (const strongCosine of [0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85]) {
        if (strongCosine < minCosine) continue;
        const thresholds = { minCosine, minReranker, strongCosine };
        grid.push({ thresholds, metrics: measure(rows, thresholds) });
      }
    }
  }
  const outsideTotal = rows.filter(({ category }) => category === "outside").length;
  const unanswerableTotal = rows.filter(({ category }) => category === "unanswerable").length;
  const outsideLimit = maxOutside ?? Math.max(3, Math.round(outsideTotal * 0.15));
  const unanswerableLimit = maxUnanswerable ?? Math.round(unanswerableTotal * 0.55);
  const eligible = grid.filter(({ metrics }) =>
    metrics.outsideShown <= outsideLimit && metrics.unanswerableShown <= unanswerableLimit);
  if (eligible.length) {
    eligible.sort((a, b) => b.metrics.at5 - a.metrics.at5 || b.metrics.at1 - a.metrics.at1 ||
      a.metrics.outsideShown - b.metrics.outsideShown ||
      a.metrics.unanswerableShown - b.metrics.unanswerableShown ||
      a.metrics.shown - b.metrics.shown);
    return { baseline, limits: { outsideLimit, unanswerableLimit }, selected: eligible[0], grid, eligible: eligible.length };
  }
  const fallback = grid.filter(({ metrics }) => metrics.at5 > 0);
  fallback.sort((a, b) => a.metrics.outsideShown - b.metrics.outsideShown ||
    b.metrics.at5 - a.metrics.at5 || b.metrics.at1 - a.metrics.at1 ||
    a.metrics.unanswerableShown - b.metrics.unanswerableShown || a.metrics.shown - b.metrics.shown);
  assert.ok(fallback.length);
  return { baseline, limits: { outsideLimit, unanswerableLimit }, selected: fallback[0], grid, eligible: 0 };
}

const scoreStats = computeScoreStats(rows.filter(({ kind }) => kind === "all"));
const calibration = command === "tune" ? calibrate() : null;
const thresholds = calibration?.selected.thresholds ?? locked.thresholds;
if (calibration) await writeFile(policyPath, JSON.stringify({ thresholds, corpus, casesSha256 }, null, 2) + "\n");
const summary = Object.fromEntries([...Map.groupBy(rows, ({ kind }) => kind)].map(([kind, group]) => [kind, {
  previous: measure(group, previous), tuned: measure(group, thresholds),
}]));
const results = rows.map((row) => ({ ...row, previous: predict(row, previous), tuned: predict(row, thresholds) }));
await writeFile(reportPath, JSON.stringify({
  corpus, casesSha256, profile: profileSummary, scoreStats, thresholds, summary, calibration, usage, results,
}, null, 2) + "\n");
console.log(JSON.stringify({
  corpus: corpus.version,
  profile: profileSummary,
  thresholds,
  summary,
  scoreStats,
  gridSize: calibration?.grid.length,
  eligible: calibration?.eligible,
  usage,
}, null, 2));
