import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBenchmarkAI } from "../benchmark-ai.mjs";
import { parseSemanticCliArgs, resolveAssetPath, resolveVectorsPath } from "../semantic-cli.mjs";
import { matchesKind, prepareIndex, searchWithRelated } from "../static/search.mjs";
import { createWorker } from "../worker.mjs";
import { contactThresholds, exactContacts, needsLocalOffice, rankContacts, selectContact } from "./rank.mjs";

const {
  positional,
  profile,
  region,
  vectorsPath,
  tune,
  minCosine,
  minMargin,
} = parseSemanticCliArgs(process.argv.slice(2));
const [assetDir, reportFile, split = "holdout"] = positional;
assert.ok(assetDir && reportFile && ["dev", "holdout"].includes(split),
  "Usage: node contact-routing/benchmark.mjs <asset-dir> <report.json> [dev|holdout] [--profile <name>] [--dimensions <n>]");
const cache = join(assetDir, "ai-cache");
const files = JSON.parse(await readFile(join(assetDir, "offline.json"), "utf8"));
const resolvedVectorsPath = resolveVectorsPath(assetDir, files, profile, vectorsPath);
const [indexBytes, relatedBytes, vectorBytes] = await Promise.all([
  readFile(resolveAssetPath(assetDir, files.index)),
  readFile(resolveAssetPath(assetDir, files.related)),
  readFile(resolvedVectorsPath),
]);
const records = prepareIndex(JSON.parse(indexBytes));
const contacts = records.filter((record) => matchesKind(record, "contact"));
const vectors = new Float32Array(Uint8Array.from(vectorBytes).buffer);
assert.equal(vectors.length, records.length * profile.dimensions);
const related = JSON.parse(relatedBytes);
const caseText = await readFile(new URL("./cases.jsonl", import.meta.url), "utf8");
const cases = caseText.trim().split("\n").map((line) => JSON.parse(line));
assert.equal(new Set(cases.map(({ query }) => query)).size, cases.length, "Each query must be unique");
const contactKeys = new Set(contacts.flatMap(({ id, url }) => [id, url]));
for (const { query, expected } of cases) {
  assert.ok(query.length <= 120 && query.trim() && Array.isArray(expected));
  for (const key of expected) assert.ok(contactKeys.has(key), `Unknown contact in case ${query}: ${key}`);
}

const { ai, usage, waitForCalls } = await createBenchmarkAI(cache, { profile, region });

const localAssets = new Map([
  ["/offline.json", JSON.stringify(files)], [files.index, indexBytes],
  [files.related, relatedBytes], [files.vectors, vectorBytes],
]);
const env = {
  ASSETS: { async fetch(url) { return new Response(localAssets.get(url.pathname), { status: localAssets.has(url.pathname) ? 200 : 404 }); } },
  AI: ai,
};
const activeContactThresholds = {
  minCosine: minCosine ?? contactThresholds.minCosine,
  minMargin: minMargin ?? contactThresholds.minMargin,
};
const worker = createWorker({
  semantic: profile,
  logger: () => {},
  selectContactResult: (ranked) => selectContact(ranked, activeContactThresholds),
});
const idsByUrl = new Map(contacts.map(({ id, url }) => [url, id]));
const identifier = ({ id, url, kind }) => kind === "directory" ? url : id ?? idsByUrl.get(url);

const sweepRecords = [];

async function evaluate({ query, ...fixture }) {
  const lexical = await searchWithRelated(records, query, "contact", () => related);
  const request = (params) => worker.fetch(new Request("https://faq.sorane.dev/api/search", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, ...params }),
  }), env);
  const [currentResponse, routeResponse] = await Promise.all([
    request({ kind: "contact" }), request({ mode: "contact-routing" }),
  ]);
  assert.equal(currentResponse.status, 200);
  assert.equal(routeResponse.status, 200);
  const { results, retrieval } = await currentResponse.json();
  const { results: candidates, routing } = await routeResponse.json();
  assert.ok(["matched", "no-match"].includes(routing), "Contact routing was unavailable");
  const queryVector = await ai.embedQuery(query);
  const ranked = rankContacts(contacts, queryVector, vectors, profile.dimensions);
  const exact = exactContacts(contacts, query);
  sweepRecords.push({
    expected: fixture.expected,
    direct: exact.length || needsLocalOffice(query) || !contacts.length ? exact : null,
    ranked,
  });
  return {
    query, ...fixture, retrieval: retrieval ?? "lexical",
    keyword: lexical.slice(0, 5).map(identifier),
    current: results.slice(0, 5).map(identifier),
    exact: exact.map(identifier),
    prototype: candidates.map(identifier),
    vector: ranked.slice(0, 5).map(({ record }) => identifier(record)),
    scores: ranked.slice(0, 5).map(({ score }) => score),
  };
}

const selected = cases.filter((fixture) => fixture.split === split);
const results = [];
for (let offset = 0; offset < selected.length; offset += 4) {
  results.push(...await Promise.all(selected.slice(offset, offset + 4).map(evaluate)));
}
// The current Worker falls back on inference errors. Fail the benchmark if a real AI request failed.
await waitForCalls();
const summarize = (rows, field) => {
  const positives = rows.filter(({ expected }) => expected.length);
  const negatives = rows.filter(({ expected }) => !expected.length);
  const ranks = positives.map((row) => row[field].findIndex((id) => row.expected.includes(id)) + 1);
  return {
    positives: positives.length, negatives: negatives.length,
    top1: ranks.filter((rank) => rank === 1).length,
    top3: ranks.filter((rank) => rank > 0 && rank <= 3).length,
    top5: ranks.filter(Boolean).length,
    wrongFirstOnPositive: positives.filter((row) => row[field].length && !row.expected.includes(row[field][0])).length,
    noResultOnPositive: positives.filter((row) => !row[field].length).length,
    resultOnNegative: negatives.filter((row) => row[field].length).length,
  };
};

function sweepThresholds() {
  const candidates = [];
  for (let c = 20; c <= 80; c += 2) {
    const candidateMinCosine = Number((c / 100).toFixed(2));
    for (const candidateMinMargin of [0.005, 0.01, 0.015, 0.018, 0.02, 0.025, 0.03, 0.04, 0.05]) {
      const candidateThresholds = { minCosine: candidateMinCosine, minMargin: candidateMinMargin };
      const simulated = sweepRecords.map((item) => {
        const picked = item.direct ?? selectContact(item.ranked, candidateThresholds);
        return {
          expected: item.expected,
          picked: picked.map(identifier),
        };
      });
      candidates.push({
        thresholds: candidateThresholds,
        metrics: summarize(simulated, "picked"),
      });
    }
  }
  const sortCandidates = (list) => list.sort((a, b) =>
    b.metrics.top1 - a.metrics.top1 ||
    (a.metrics.wrongFirstOnPositive + a.metrics.resultOnNegative) -
      (b.metrics.wrongFirstOnPositive + b.metrics.resultOnNegative) ||
    a.metrics.wrongFirstOnPositive - b.metrics.wrongFirstOnPositive ||
    a.metrics.resultOnNegative - b.metrics.resultOnNegative ||
    a.metrics.noResultOnPositive - b.metrics.noResultOnPositive ||
    b.thresholds.minCosine - a.thresholds.minCosine ||
    b.thresholds.minMargin - a.thresholds.minMargin);

  const strict = candidates.filter(({ metrics }) =>
    metrics.resultOnNegative <= 3 && metrics.wrongFirstOnPositive <= 1);
  if (strict.length) {
    sortCandidates(strict);
    return { ...strict[0], metStrictCap: true };
  }
  candidates.sort((a, b) =>
    (a.metrics.wrongFirstOnPositive + a.metrics.resultOnNegative) -
      (b.metrics.wrongFirstOnPositive + b.metrics.resultOnNegative) ||
    b.metrics.top1 - a.metrics.top1 ||
    a.metrics.wrongFirstOnPositive - b.metrics.wrongFirstOnPositive ||
    a.metrics.resultOnNegative - b.metrics.resultOnNegative);
  return { ...candidates[0], metStrictCap: false };
}

const methods = ["keyword", "current", "vector", "prototype"];
const summary = Object.fromEntries(methods.map((name) => [name, summarize(results, name)]));
const byType = Object.fromEntries([...new Set(results.map(({ type }) => type))].map((type) => {
  const rows = results.filter((row) => row.type === type);
  return [type, Object.fromEntries(methods.map((name) => [name, summarize(rows, name)]))];
}));
const recommendedThresholds = split === "dev" || tune ? sweepThresholds() : undefined;
const profileSummary = {
  id: profile.id,
  provider: profile.provider,
  embeddingModel: profile.embeddingModel,
  rerankerModel: profile.rerankerModel,
  dimensions: profile.dimensions,
};
const corpus = {
  checkedAt: files.checkedAt, assetVersion: files.version, vectors: resolvedVectorsPath,
  vectorSha256: createHash("sha256").update(vectorBytes).digest("hex"),
  offices: contacts.filter(({ kind }) => kind === "contact").length,
  directories: contacts.filter(({ kind }) => kind === "directory").length,
};
const casesSha256 = createHash("sha256").update(caseText).digest("hex");
await writeFile(reportFile, JSON.stringify({
  corpus, profile: profileSummary, thresholds: activeContactThresholds, recommendedThresholds,
  casesSha256, usage, split, summary, byType, results,
}, null, 2) + "\n");
console.log(JSON.stringify({
  corpus, profile: profileSummary, thresholds: activeContactThresholds, recommendedThresholds, usage, split,
}, null, 2));
console.table(summary);
