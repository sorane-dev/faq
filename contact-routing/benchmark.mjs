import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { decodeEmbedding, dimensions, embeddingModel } from "../semantic.mjs";
import { matchesKind, prepareIndex, searchWithRelated } from "../static/search.mjs";
import { createWorker } from "../worker.mjs";
import { exactContacts, rankContacts } from "./rank.mjs";

const [assetDir, reportFile, split = "holdout"] = process.argv.slice(2);
assert.ok(assetDir && reportFile && ["dev", "holdout"].includes(split),
  "Usage: node faq/contact-routing/benchmark.mjs <asset-dir> <report.json> [dev|holdout]");
const cache = join(assetDir, "ai-cache");
await mkdir(cache, { recursive: true });
const asset = (path) => readFile(join(assetDir, basename(path)));
const files = JSON.parse(await asset("offline.json"));
const indexBytes = await asset(files.index);
const relatedBytes = await asset(files.related);
const vectorBytes = await asset(files.vectors);
const records = prepareIndex(JSON.parse(indexBytes));
const contacts = records.filter((record) => matchesKind(record, "contact"));
const vectors = new Float32Array(Uint8Array.from(vectorBytes).buffer);
assert.equal(vectors.length, records.length * dimensions);
const related = JSON.parse(relatedBytes);
const caseText = await readFile(new URL("./cases.jsonl", import.meta.url), "utf8");
const cases = caseText.trim().split("\n").map((line) => JSON.parse(line));
assert.equal(new Set(cases.map(({ query }) => query)).size, cases.length, "Each query must be unique");
const contactKeys = new Set(contacts.flatMap(({ id, url }) => [id, url]));
for (const { query, expected } of cases) {
  assert.ok(query.length <= 120 && query.trim() && Array.isArray(expected));
  for (const key of expected) assert.ok(contactKeys.has(key), `Unknown contact in case ${query}: ${key}`);
}

const calls = new Map();
const usage = { requests: 0, neurons: 0 };
function runAI(model, input) {
  const key = createHash("sha256").update(JSON.stringify([model, input])).digest("hex");
  if (!calls.has(key)) calls.set(key, infer());
  return calls.get(key);

  async function infer() {
    const path = join(cache, key + ".json");
    const cached = await readFile(path, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (cached) return JSON.parse(cached);
    const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
    assert.ok(account && /^[0-9a-f]{32}$/.test(account) && token, "Set Workers AI account and token");
    const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`;
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(45_000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (response.ok) {
        const { success, result } = await response.json();
        assert.ok(success && result, `No inference result for ${model}`);
        usage.requests++;
        usage.neurons += result.usage?.neurons ?? 0;
        await writeFile(path, JSON.stringify(result));
        return result;
      }
      await response.body?.cancel();
      if (attempt === 3 || (response.status !== 429 && response.status < 500)) {
        throw new Error(`Inference failed for ${model}: HTTP ${response.status}`);
      }
      await pause(1000 * 2 ** attempt);
    }
  }
}

const localAssets = new Map([
  ["/offline.json", JSON.stringify(files)], [files.index, indexBytes],
  [files.related, relatedBytes], [files.vectors, vectorBytes],
]);
const env = {
  ASSETS: { async fetch(url) { return new Response(localAssets.get(url.pathname), { status: localAssets.has(url.pathname) ? 200 : 404 }); } },
  AI: { run: runAI },
};
const worker = createWorker();
const idsByUrl = new Map(contacts.map(({ id, url }) => [url, id]));
const identifier = ({ id, url, kind }) => kind === "directory" ? url : id ?? idsByUrl.get(url);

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
  const result = await runAI(embeddingModel, {
    input: ["task: search result | query: " + query], dimensions, encoding_format: "base64",
  });
  const ranked = rankContacts(contacts, decodeEmbedding(result.data[0].embedding), vectors);
  return {
    query, ...fixture, retrieval: retrieval ?? "lexical",
    keyword: lexical.slice(0, 5).map(identifier),
    current: results.slice(0, 5).map(identifier),
    exact: exactContacts(contacts, query).map(identifier),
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
await Promise.all(calls.values());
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
const methods = ["keyword", "current", "vector", "prototype"];
const summary = Object.fromEntries(methods.map((name) => [name, summarize(results, name)]));
const byType = Object.fromEntries([...new Set(results.map(({ type }) => type))].map((type) => {
  const rows = results.filter((row) => row.type === type);
  return [type, Object.fromEntries(methods.map((name) => [name, summarize(rows, name)]))];
}));
const corpus = {
  checkedAt: files.checkedAt, assetVersion: files.version, vectors: files.vectors,
  vectorSha256: createHash("sha256").update(vectorBytes).digest("hex"),
  offices: contacts.filter(({ kind }) => kind === "contact").length,
  directories: contacts.filter(({ kind }) => kind === "directory").length,
};
const casesSha256 = createHash("sha256").update(caseText).digest("hex");
await writeFile(reportFile, JSON.stringify({ corpus, casesSha256, usage, split, summary, byType, results }, null, 2) + "\n");
console.log(JSON.stringify({ corpus, usage, split }, null, 2));
console.table(summary);
