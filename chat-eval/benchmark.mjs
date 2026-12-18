import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createBenchmarkAI } from "../benchmark-ai.mjs";
import { resolveAssetPath, resolveVectorsPath } from "../semantic-cli.mjs";
import { isDefaultCloudflareProfile, resolveSemanticProfile } from "../semantic.mjs";
import { executeChatRetrieval } from "../static/chat-retrieval.mjs";
import { prepareFaqs, prepareIndex } from "../static/search.mjs";
import { createWorker } from "../worker.mjs";
import {
  compareSummaries,
  computeChatSuiteMetrics,
  computeContactMetrics,
  computeFaqMetrics,
  formatMarkdownReport,
} from "./metrics.mjs";

const USAGE = [
  "Usage: node chat-eval/benchmark.mjs <asset-dir> <report.json>",
  "  [--mode local|hybrid-lexical|hybrid-semantic]",
  "  [--split holdout|dev|all]",
  "  [--baseline <baseline.json>]",
  "  [--markdown <summary.md>]",
  "  [--ai-available]",
  "  [--allow-partial]",
  "  [--profile <name>] [--dimensions <n>] [--region <aws-region>] [--vectors <path>]",
].join("\n");

function parseArgs(argv) {
  const positional = [];
  const opts = {
    mode: "hybrid-lexical",
    split: "holdout",
    baseline: undefined,
    markdown: undefined,
    aiAvailable: false,
    allowPartial: false,
    profileName: undefined,
    dimensions: undefined,
    region: undefined,
    vectorsPath: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--ai-available") opts.aiAvailable = true;
    else if (arg === "--allow-partial") opts.allowPartial = true;
    else if (arg === "--mode" && i + 1 < argv.length) opts.mode = argv[++i];
    else if (arg.startsWith("--mode=")) opts.mode = arg.slice("--mode=".length);
    else if (arg === "--split" && i + 1 < argv.length) opts.split = argv[++i];
    else if (arg.startsWith("--split=")) opts.split = arg.slice("--split=".length);
    else if (arg === "--baseline" && i + 1 < argv.length) opts.baseline = argv[++i];
    else if (arg.startsWith("--baseline=")) opts.baseline = arg.slice("--baseline=".length);
    else if (arg === "--markdown" && i + 1 < argv.length) opts.markdown = argv[++i];
    else if (arg.startsWith("--markdown=")) opts.markdown = arg.slice("--markdown=".length);
    else if (arg === "--profile" && i + 1 < argv.length) opts.profileName = argv[++i];
    else if (arg.startsWith("--profile=")) opts.profileName = arg.slice("--profile=".length);
    else if (arg === "--dimensions" && i + 1 < argv.length) opts.dimensions = Number(argv[++i]);
    else if (arg.startsWith("--dimensions=")) opts.dimensions = Number(arg.slice("--dimensions=".length));
    else if (arg === "--region" && i + 1 < argv.length) opts.region = argv[++i];
    else if (arg.startsWith("--region=")) opts.region = arg.slice("--region=".length);
    else if (arg === "--vectors" && i + 1 < argv.length) opts.vectorsPath = argv[++i];
    else if (arg.startsWith("--vectors=")) opts.vectorsPath = arg.slice("--vectors=".length);
    else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}\n${USAGE}`);
    else positional.push(arg);
  }

  assert.ok(["local", "hybrid-lexical", "hybrid-semantic"].includes(opts.mode), `Invalid --mode: ${opts.mode}\n${USAGE}`);
  assert.ok(["holdout", "dev", "all"].includes(opts.split), `Invalid --split: ${opts.split}\n${USAGE}`);
  const [assetDir, reportPath] = positional;
  assert.ok(assetDir && reportPath, USAGE);
  return { assetDir, reportPath, ...opts };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJsonl(url) {
  return readFile(url, "utf8").then((text) =>
    text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  );
}

function recordIdentifier(record, idsByUrl) {
  if (!record) return "";
  if (record.kind === "directory") return record.url;
  return record.id ?? idsByUrl.get(record.url) ?? record.url;
}

const opts = parseArgs(process.argv.slice(2));
const profile = resolveSemanticProfile({
  profile: opts.profileName,
  dimensions: opts.dimensions,
});

const files = JSON.parse(await readFile(join(opts.assetDir, "offline.json"), "utf8"));
const [indexBytes, relatedBytes] = await Promise.all([
  readFile(resolveAssetPath(opts.assetDir, files.index)),
  readFile(resolveAssetPath(opts.assetDir, files.related)),
]);
const rawRecords = JSON.parse(indexBytes);
const related = JSON.parse(relatedBytes);
const allIndex = prepareIndex(rawRecords);
const faqIndex = prepareFaqs(rawRecords);
const byId = new Map(allIndex.map((record) => [String(record.id).toLowerCase(), record]));
const idsByUrl = new Map(rawRecords.map((record) => [record.url, record.id]));
const knownFaqIds = new Set(rawRecords.filter((r) => r.kind === "faq").map((r) => String(r.id).toLowerCase()));
const knownContactKeys = new Set(
  rawRecords
    .filter((r) => r.kind === "contact" || r.kind === "directory")
    .flatMap((r) => [String(r.id).toLowerCase(), String(r.url).toLowerCase()]),
);

let vectorBytes = null;
let benchmarkAi = null;
if (opts.mode === "hybrid-semantic") {
  const resolvedVectorsPath = resolveVectorsPath(opts.assetDir, files, profile, opts.vectorsPath);
  vectorBytes = await readFile(resolvedVectorsPath);
  assert.equal(vectorBytes.length, rawRecords.length * profile.dimensions * Float32Array.BYTES_PER_ELEMENT, "Vectors dimension mismatch");
  benchmarkAi = await createBenchmarkAI(join(opts.assetDir, "ai-cache"), { profile, region: opts.region });
}

const localAssets = new Map([
  ["/offline.json", JSON.stringify(files)],
  [files.index, indexBytes],
  [files.related, relatedBytes],
  ...(vectorBytes ? [[files.vectors, vectorBytes]] : []),
]);

const worker = opts.mode === "local"
  ? null
  : createWorker({
    semantic: profile,
    logger: () => {},
  });

const env = {
  ASSETS: {
    async fetch(url) {
      return new Response(localAssets.get(url.pathname), { status: localAssets.has(url.pathname) ? 200 : 404 });
    },
  },
  ...(opts.mode === "hybrid-semantic" ? { AI: benchmarkAi.ai } : {}),
};

async function searchOnline(query, { kind, mode, signal } = {}) {
  if (!worker) return null;
  const response = await worker.fetch(new Request("https://faq.sorane.dev/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, ...(kind ? { kind } : {}), ...(mode ? { mode } : {}) }),
    signal,
  }), env);
  if (!response.ok) return null;
  const payload = await response.json();
  if (!Array.isArray(payload?.results)) return null;
  return {
    results: payload.results,
    retrieval: payload.retrieval === "semantic" ? "semantic" : "online",
    routing: payload.routing,
  };
}

const loadRecords = async () => ({
  all: allIndex,
  faqs: faqIndex,
  byId,
  loadRelated: async () => related,
  savedAt: files.checkedAt ?? null,
});

async function runCase(query) {
  const started = performance.now();
  const result = await executeChatRetrieval({
    queryText: query,
    onlineEnabled: opts.mode !== "local",
    aiState: opts.aiAvailable ? "available" : "unavailable",
    hasSavedOffline: opts.mode === "local",
    searchOnline,
    loadRecords,
  });
  const latencyMs = Math.round((performance.now() - started) * 10) / 10;
  return {
    source: result.source,
    usedLocalIndex: result.usedLocalIndex,
    contactRoutingTriggered: result.contactRoutingTriggered,
    results: result.results.map((r) => recordIdentifier(r, idsByUrl)),
    strictPool: (result.strictPool ?? []).map((r) => recordIdentifier(r, idsByUrl)),
    surfacedContacts: (result.contacts ?? []).map((r) => recordIdentifier(r, idsByUrl)),
    latencyMs,
  };
}

function loadFaqCases() {
  const filesToLoad = opts.split === "dev"
    ? ["../question-relevance/calibration.jsonl"]
    : opts.split === "all"
      ? ["../question-relevance/calibration.jsonl", "../question-relevance/holdout.jsonl"]
      : ["../question-relevance/holdout.jsonl"];
  return Promise.all(filesToLoad.map((rel) => readJsonl(new URL(rel, import.meta.url)))).then((lists) => lists.flat());
}

const [rawFaqCases, rawContactCases, rawChatCases] = await Promise.all([
  loadFaqCases(),
  readJsonl(new URL("../contact-routing/cases.jsonl", import.meta.url)),
  readJsonl(new URL("./cases.jsonl", import.meta.url)),
]);

const faqCases = rawFaqCases.filter((item) => {
  if (item.category !== "answer") return true;
  const ok = item.expected.every((id) => knownFaqIds.has(String(id).toLowerCase()));
  if (!ok && !opts.allowPartial) throw new Error(`Missing FAQ ID(s) in corpus for ${item.id}: ${item.expected.join(",")}`);
  return ok;
});

const contactCases = rawContactCases
  .filter((item) => opts.split === "all" || item.split === opts.split)
  .filter((item) => {
    const ok = item.expected.every((id) => knownContactKeys.has(String(id).toLowerCase()));
    if (!ok && !opts.allowPartial) throw new Error(`Missing contact ID(s) in corpus for "${item.query}": ${item.expected.join(",")}`);
    return ok;
  });

const chatCases = rawChatCases.filter((item) => {
  const faqsOk = item.expectedFaqs.every((id) => knownFaqIds.has(String(id).toLowerCase()));
  const contactsOk = item.expectedContacts.every((id) => knownContactKeys.has(String(id).toLowerCase()));
  if ((!faqsOk || !contactsOk) && !opts.allowPartial) {
    throw new Error(`Missing expected ID(s) in corpus for ${item.id}`);
  }
  return faqsOk && contactsOk;
});

const faqRows = [];
for (const fixture of faqCases) {
  const outcome = await runCase(fixture.query);
  faqRows.push({
    id: fixture.id,
    category: fixture.category,
    query: fixture.query,
    expected: fixture.expected,
    ...outcome,
  });
}

const contactRows = [];
for (const fixture of contactCases) {
  const outcome = await runCase(fixture.query);
  contactRows.push({
    type: fixture.type,
    split: fixture.split,
    query: fixture.query,
    expectedContacts: fixture.expected,
    ...outcome,
  });
}

const chatRows = [];
for (const fixture of chatCases) {
  const outcome = await runCase(fixture.query);
  chatRows.push({
    id: fixture.id,
    group: fixture.group,
    query: fixture.query,
    expectedFaqs: fixture.expectedFaqs,
    expectedContacts: fixture.expectedContacts,
    ...outcome,
  });
}

if (benchmarkAi) await benchmarkAi.waitForCalls();

const summary = {
  faq: computeFaqMetrics(faqRows),
  contact: computeContactMetrics(contactRows),
  chat: computeChatSuiteMetrics(chatRows),
};

const failures = {
  faqMisses: faqRows
    .filter((row) => row.category === "answer" && !row.results.slice(0, 5).some((id) =>
      row.expected.map((e) => e.toLowerCase()).includes(String(id).toLowerCase())))
    .map(({ id, query, expected, results }) => ({ id, query, expected, results })),
  contactMisses: contactRows
    .filter((row) => row.expectedContacts.length > 0 && !row.surfacedContacts.slice(0, 3).some((id) =>
      row.expectedContacts.map((e) => e.toLowerCase()).includes(String(id).toLowerCase())))
    .map(({ query, expectedContacts, surfacedContacts }) => ({ query, expectedContacts, surfacedContacts })),
  guardFalsePositives: contactRows
    .filter((row) => row.expectedContacts.length === 0 && row.surfacedContacts.length > 0)
    .map(({ query, surfacedContacts }) => ({ query, surfacedContacts })),
};

const report = {
  meta: {
    mode: opts.mode,
    split: opts.split,
    aiAvailable: opts.aiAvailable,
    corpus: {
      checkedAt: files.checkedAt ?? null,
      version: files.version ?? null,
      index: sha256(indexBytes),
      related: sha256(relatedBytes),
      ...(vectorBytes ? { vectors: sha256(vectorBytes) } : {}),
    },
    profile: opts.mode === "hybrid-semantic"
      ? {
        id: profile.id,
        provider: profile.provider,
        embeddingModel: profile.embeddingModel,
        rerankerModel: profile.rerankerModel,
        dimensions: profile.dimensions,
        defaultCloudflare: isDefaultCloudflareProfile(profile),
      }
      : { id: opts.mode, provider: "none" },
    ...(benchmarkAi ? { usage: benchmarkAi.usage } : {}),
  },
  summary,
  failures,
  rows: { faq: faqRows, contact: contactRows, chat: chatRows },
};

const baseline = opts.baseline ? JSON.parse(await readFile(opts.baseline, "utf8")) : null;
const diff = baseline ? compareSummaries(summary, baseline.summary ?? baseline) : null;
if (diff) report.diff = diff;

await mkdir(dirname(opts.reportPath), { recursive: true });
await writeFile(opts.reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

const markdown = formatMarkdownReport(report, diff);
if (opts.markdown) {
  await mkdir(dirname(opts.markdown), { recursive: true });
  await writeFile(opts.markdown, markdown, "utf8");
}
process.stdout.write(markdown);
