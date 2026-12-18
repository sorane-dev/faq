import { exactContacts, needsLocalOffice, rankContacts, selectContact } from "./contact-routing/rank.mjs";
import { acceptsQuestionScore } from "./question-relevance/policy.mjs";
import { decodeEmbedding, passage, resolveSemanticProfile } from "./semantic.mjs";
import { distinctRecords, matchesKind, normalize, prepareIndex, prioritizeOtherKind, searchEntries, searchWithRelated } from "./static/search.mjs";
import { questionEvidence, rankRelated, relatedTerms } from "./static/related-search.mjs";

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
        (input.kind !== undefined && !kinds.has(input.kind)) ||
        (input.mode !== undefined && (input.mode !== "contact-routing" || input.kind !== undefined))) return null;
    return { query: input.query.trim(), kind: input.kind, mode: input.mode };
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

function semanticOrder(query, vectors, records, kind, dims) {
  const scored = [];
  const similarities = new Float32Array(records.length);
  for (const [order, record] of records.entries()) {
    if (!matchesKind(record, kind)) continue;
    let similarity = 0;
    const offset = order * dims;
    for (let d = 0; d < dims; d++) similarity += query[d] * vectors[offset + d];
    similarities[order] = similarity;
    scored.push([similarity, order]);
  }
  const orders = scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, 50).map((item) => item[1]);
  return { orders, similarities };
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

async function embedQuery(ai, query, semantic, signal) {
  if (typeof ai.embedQuery === "function") return ai.embedQuery(query, signal);
  const embedding = await ai.run(semantic.embeddingModel, {
    input: [semantic.formatQuery(query)], dimensions: semantic.dimensions, encoding_format: "base64",
  });
  return decodeEmbedding(embedding.data[0].embedding, semantic.dimensions);
}

async function rerankPool(ai, query, pool, semantic, signal) {
  const passages = pool.map((record) => passage(record, 240, "\n"));
  if (typeof ai.rerank === "function") return ai.rerank(query, passages, signal);
  const { response } = await ai.run(semantic.rerankerModel, {
    query, contexts: passages.map((text) => ({ text })), top_k: pool.length,
  });
  return response;
}

function routingResponse(candidates, related = false) {
  return json({
    routing: candidates.length ? "matched" : "no-match",
    results: candidates.map((record) => publicRecord({ ...record, related })),
  });
}

function publicRecord({ kind, question, answer, detail, url, contact, sourceUrl, related, sourceRole, sourcePublisher, agency, agencyUrl,
  answerStatus, answerReferralUrl, relatedContactId }) {
  return { kind, question, answer: answer.slice(0, 1800), detail, url, contact, sourceUrl, related, sourceRole, sourcePublisher, agency, agencyUrl,
    answerStatus, answerReferralUrl, ...(relatedContactId ? { relatedContactId } : {}) };
}

export function createWorker({
  semantic = resolveSemanticProfile(),
  acceptQuestionResult = (_, cosine, score) => acceptsQuestionScore(cosine, score),
  selectContactResult = (ranked) => selectContact(ranked),
  semanticBudgetMs = 2800,
  getClientIp = (request) => request.headers.get("CF-Connecting-IP"),
} = {}) {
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
    const index = prepareIndex(records);
    corpus = { files, index, related, contacts: index.filter((record) => matchesKind(record, "contact")) };
    return corpus;
  }

  async function loadVectors(binding, files, count) {
    if (vectors) return vectors;
    const response = await asset(binding, files.vectors);
    if (!response.ok || response.headers.get("Content-Type")?.includes("text/html")) return null;
    const data = await response.arrayBuffer();
    if (data.byteLength !== count * semantic.dimensions * Float32Array.BYTES_PER_ELEMENT) return null;
    vectors = new Float32Array(data);
    return vectors;
  }

  return {
    async fetch(request, env) {
      const started = performance.now();
      const url = new URL(request.url);
      if (url.pathname !== path) return env.ASSETS.fetch(request);
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST", ...responseHeaders } });
      const origin = request.headers.get("Origin");
      if ((origin && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") {
        return json({ error: "Forbidden" }, 403);
      }
      const input = await readQuery(request);
      if (!input) return json({ error: "Invalid search" }, 400);
      const { query, kind, mode } = input;
      const limitKey = normalizeRateLimitKey(getClientIp(request, env));
      if (env.SEARCH_LIMIT && !(await env.SEARCH_LIMIT.limit({ key: limitKey })).success) {
        return json({ error: "Search temporarily limited" }, 429);
      }
      async function withinBudget(work) {
        const remaining = Math.floor(semanticBudgetMs - (performance.now() - started));
        if (remaining <= 0) throw new Error("Search inference deadline reached");
        const deadline = new AbortController();
        const signal = AbortSignal.any([request.signal, deadline.signal]);
        signal.throwIfAborted();
        const timer = setTimeout(() => deadline.abort(), remaining);
        let abort;
        try {
          return await Promise.race([
            new Promise((_, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener("abort", abort, { once: true });
            }),
            work(signal),
          ]);
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        }
      }
      try {
        const { files, index, related, contacts } = await loadCorpus(env.ASSETS);
        if (mode === "contact-routing") {
          const exact = exactContacts(contacts, query);
          if (exact.length || needsLocalOffice(query) || !contacts.length) return routingResponse(exact);
          try {
            if (env.AI) {
              return await withinBudget(async (signal) => {
                const embeddingIndex = await loadVectors(env.ASSETS, files, index.length);
                if (!embeddingIndex) return json({ routing: "unavailable", results: [] });
                signal.throwIfAborted();
                const vector = await embedQuery(env.AI, query, semantic, signal);
                return routingResponse(selectContactResult(rankContacts(contacts, vector, embeddingIndex, semantic.dimensions)), true);
              });
            }
          } catch {
            // The contact directory remains available through the regular search.
          }
          return json({ routing: "unavailable", results: [] });
        }
        const strict = searchEntries(index, query).filter((record) => matchesKind(record, kind));
        const results = (records) => (kind ? records : prioritizeOtherKind(records, MAX_RESULTS))
          .slice(0, MAX_RESULTS).map(publicRecord);
        const key = normalize(query);
        // Preserve strong short keyword searches and direct access by FAQ ID or exact title.
        if (strict.some(({ normalizedId, questionKey }) => normalizedId === key || questionKey === key) ||
            (strict.length && key.length <= 24 && !/[。?？、]|です|ます/.test(query))) {
          return json({ results: results(strict) });
        }
        const { terms, expansion } = relatedTerms(query, normalize);
        if (![...terms, ...expansion].some((word) => Object.hasOwn(related, word))) {
          return json({ results: results(strict) });
        }
        const evidence = !kind || kind === "faq" ? questionEvidence(related, index.length, query, normalize) : null;
        if (evidence && !evidence.size) {
          return json({ results: results(strict.filter(({ questionKey, answerKey }) =>
            questionKey.includes(key) || answerKey.includes(key))) });
        }
        const local = () => searchWithRelated(index, query, kind, () => related);
        if (!env.AI) return json({ results: results(await local()) });

        try {
          return await withinBudget(async (signal) => {
            const embeddingIndex = await loadVectors(env.ASSETS, files, index.length);
            if (!embeddingIndex) return json({ results: results(await local()) });
            signal.throwIfAborted();
            const vector = await embedQuery(env.AI, query, semantic, signal);
            signal.throwIfAborted();
            const { orders, similarities } = semanticOrder(vector, embeddingIndex, index, kind, semantic.dimensions);
            const rank = (terms) => rankRelated(related, index.length, { terms, expansion: new Set() })
              .filter((order) => matchesKind(index[order], kind)).slice(0, MAX_RESULTS);
            const fused = distinctRecords(fuse(rank(terms), orders, rank(expansion)).map((order) => index[order]));
            const pool = fused.slice(0, 20);
            if (!pool.length) return json({ results: results(await local()) });
            const response = await rerankPool(env.AI, query, pool, semantic, signal);
            const ranked = response.filter(({ id }) => Number.isInteger(id) && id >= 0 && id < pool.length);
            if (new Set(ranked.map(({ id }) => id)).size !== pool.length) throw new Error("Incomplete reranking response");
            const selected = evidence ? ranked.filter(({ id, score }) => {
              const { order } = pool[id];
              const cosine = similarities[order];
              return evidence.has(order) && acceptQuestionResult(pool[id], cosine, score);
            }).map(({ id }) => pool[id]) : [...ranked.map(({ id }) => pool[id]), ...fused.slice(20)];
            return json({
              retrieval: "semantic",
              results: results(selected.map((record) => ({ ...record, related: true }))),
            });
          });
        } catch {
          return json({ results: results(await local()) });
        }
      } catch {
        return json({ error: "Search temporarily unavailable" }, 503);
      }
    },
  };
}

export default createWorker();
