import { decodeEmbedding, dimensions, embeddingModel, passage, rerankerModel } from "./semantic.mjs";
import { distinctRecords, matchesKind, normalize, prepareIndex, searchEntries, searchWithRelated } from "./static/search.mjs";
import { rankRelated, relatedTerms } from "./static/related-search.mjs";

const path = "/api/search";
const kinds = new Set(["faq", "contact", "source"]);
const requestBytes = 2048;
const responseHeaders = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};
const MAX_RESULTS = 50;

function normalizeRateLimitKey(rawIp) {
  const ip = (rawIp ?? "").trim().split("%")[0] ?? "";
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const sides = ip.toLowerCase().split("::");
  if (sides.length > 2) return ip;
  const parse = (s) => (s ? s.split(":").map((p) => Number.parseInt(p, 16)) : []);
  const left = parse(sides[0]);
  const right = sides.length === 2 ? parse(sides[1]) : [];
  if (left.some((n) => !Number.isFinite(n)) || right.some((n) => !Number.isFinite(n))) return ip;
  const missing = sides.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (sides.length === 1 && left.length !== 8)) return ip;
  const groups = [...left, ...Array(missing).fill(0), ...right];
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: responseHeaders });
}

async function readQuery(request) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json" || !request.body) return null;
  const reader = request.body.getReader();
  const data = new Uint8Array(requestBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > requestBytes) {
        await reader.cancel();
        return null;
      }
      data.set(value, length);
      length += value.length;
    }
    const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length)));
    if (!input || typeof input.query !== "string" || input.query.length > 120 || !input.query.trim() ||
        (input.kind !== undefined && !kinds.has(input.kind))) return null;
    return { query: input.query.trim(), kind: input.kind };
  } catch {
    return null;
  }
}

function asset(binding, file) {
  return binding.fetch(new URL(file, "https://faq.sorane.dev"));
}

async function readAsset(binding, file) {
  const response = await asset(binding, file);
  if (!response.ok) throw new Error("Search asset unavailable");
  return response.json();
}

function semanticOrder(query, vectors, records, kind) {
  const scored = [];
  for (const [order, record] of records.entries()) {
    if (!matchesKind(record, kind)) continue;
    let similarity = 0;
    const offset = order * dimensions;
    for (let d = 0; d < dimensions; d++) similarity += query[d] * vectors[offset + d];
    scored.push([similarity, order]);
  }
  return scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, 50).map((item) => item[1]);
}

function fuse(...rankings) {
  const scores = new Map();
  for (const ranking of rankings) {
    for (const [position, order] of ranking.entries()) {
      scores.set(order, (scores.get(order) ?? 0) + 1 / (31 + position));
    }
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([order]) => order);
}

function publicRecord({ kind, question, answer, detail, url, contact, sourceUrl, related, sourceRole, sourcePublisher, agency, agencyUrl,
  answerStatus, answerReferralUrl }) {
  return { kind, question, answer: answer.slice(0, 1800), detail, url, contact, sourceUrl, related, sourceRole, sourcePublisher, agency, agencyUrl,
    answerStatus, answerReferralUrl };
}

export function createWorker() {
  // These are immutable public assets for this deployed Worker version.
  let corpus;
  let vectors;

  async function loadCorpus(binding) {
    if (corpus) return corpus;
    const files = await readAsset(binding, "/offline.json");
    const [records, related] = await Promise.all([
      readAsset(binding, files.index),
      readAsset(binding, files.related),
    ]);
    corpus = { files, index: prepareIndex(records), related };
    return corpus;
  }

  async function loadVectors(binding, files, count) {
    if (vectors) return vectors;
    const response = await asset(binding, files.vectors);
    if (!response.ok || response.headers.get("Content-Type")?.includes("text/html")) return null;
    const data = await response.arrayBuffer();
    if (data.byteLength !== count * dimensions * Float32Array.BYTES_PER_ELEMENT) return null;
    vectors = new Float32Array(data);
    return vectors;
  }

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname !== path) return env.ASSETS.fetch(request);
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST", ...responseHeaders } });
      const origin = request.headers.get("Origin");
      if ((origin && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") {
        return json({ error: "Forbidden" }, 403);
      }
      const input = await readQuery(request);
      if (!input) return json({ error: "Invalid search" }, 400);
      const { query, kind } = input;
      const limitKey = normalizeRateLimitKey(request.headers.get("CF-Connecting-IP"));
      if (env.SEARCH_LIMIT && !(await env.SEARCH_LIMIT.limit({ key: limitKey })).success) {
        return json({ error: "Search temporarily limited" }, 429);
      }
      try {
        const { files, index, related } = await loadCorpus(env.ASSETS);
        const strict = searchEntries(index, query).filter((record) => matchesKind(record, kind));
        const key = normalize(query);
        // Preserve strong short keyword searches and direct access by FAQ ID or exact title.
        if (strict.some(({ normalizedId, questionKey }) => normalizedId === key || questionKey === key) ||
            (strict.length && key.length <= 24 && !/[。?？、]|です|ます/.test(query))) {
          return json({ results: strict.slice(0, MAX_RESULTS).map(publicRecord) });
        }
        const { terms, expansion } = relatedTerms(query, normalize);
        if (![...terms, ...expansion].some((word) => Object.hasOwn(related, word))) {
          return json({ results: strict.slice(0, MAX_RESULTS).map(publicRecord) });
        }
        const local = () => searchWithRelated(index, query, kind, () => related);
        const embeddingIndex = env.AI && await loadVectors(env.ASSETS, files, index.length);
        if (!embeddingIndex) return json({ results: (await local()).slice(0, MAX_RESULTS).map(publicRecord) });

        try {
          const embedding = await env.AI.run(embeddingModel, {
            input: ["task: search result | query: " + query],
            dimensions, encoding_format: "base64",
          });
          const semantic = semanticOrder(decodeEmbedding(embedding.data[0].embedding), embeddingIndex, index, kind);
          const rank = (terms) => rankRelated(related, index.length, { terms, expansion: new Set() })
            .filter((order) => matchesKind(index[order], kind)).slice(0, MAX_RESULTS);
          const fused = distinctRecords(fuse(rank(terms), semantic, rank(expansion)).map((order) => index[order]));
          const pool = fused.slice(0, 20);
          if (!pool.length) return json({ results: (await local()).slice(0, MAX_RESULTS).map(publicRecord) });
          const { response } = await env.AI.run(rerankerModel, {
            query, contexts: pool.map((record) => ({ text: passage(record, 240, "\n") })), top_k: pool.length,
          });
          const reordered = response
            .map(({ id }) => (Number.isInteger(id) && id >= 0 && id < pool.length ? pool[id] : undefined))
            .filter(Boolean);
          if (new Set(reordered).size !== pool.length) throw new Error("Incomplete reranking response");
          return json({
            retrieval: "semantic",
            results: [...reordered, ...fused.slice(20, MAX_RESULTS)].map((record) => publicRecord({ ...record, related: true })),
          });
        } catch {
          return json({ results: (await local()).slice(0, MAX_RESULTS).map(publicRecord) });
        }
      } catch {
        return json({ error: "Search temporarily unavailable" }, 503);
      }
    },
  };
}

export default createWorker();
