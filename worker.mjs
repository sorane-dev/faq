import { exactContacts, needsLocalOffice, rankContacts, selectContact } from "./contact-routing/rank.mjs";
import { acceptsQuestionScore } from "./question-relevance/policy.mjs";
import { decodeEmbedding, passage, resolveSemanticProfile } from "./semantic.mjs";
import { distinctRecords, matchesKind, normalize, prepareIndex, prioritizeOtherKind, searchEntries, searchWithRelated } from "./static/search.mjs";
import { questionEvidence, rankRelated, relatedTerms } from "./static/related-search.mjs";

const path = "/api/search";
const feedbackPath = "/api/feedback";
const kinds = new Set(["faq", "contact", "source"]);
const requestBytes = 2048;
const feedbackBytes = 512;
const feedbackOutcomes = new Set(["helpful", "not_helpful", "outdated"]);
const feedbackModes = new Set(["strict", "summary", "contact"]);
const feedbackRetrievals = new Set([
  "exact",
  "short-keyword",
  "semantic",
  "semantic-cross-lingual",
  "lexical",
  "online",
  "local",
  "offline",
  "overlay",
  "contact-exact",
  "contact-semantic",
  "none",
]);
const feedbackAllowedKeys = new Set(["outcome", "faqId", "mode", "retrieval", "locale", "packId"]);
const faqIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const localePattern = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const packIdPattern = /^[a-z0-9][a-z0-9-]{1,47}$/;
const responseHeaders = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "accelerometer=(), camera=(), geolocation=(), microphone=()",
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

async function readJsonBody(request, maxBytes) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json" || !request.body) return null;
  const reader = request.body.getReader();
  const data = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > maxBytes) {
        await reader.cancel();
        return null;
      }
      data.set(value, length);
      length += value.length;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length)));
  } catch {
    return null;
  }
}

async function readQuery(request) {
  const input = await readJsonBody(request, requestBytes);
  if (!input || typeof input.query !== "string" || input.query.length > 120 || !input.query.trim() ||
      (input.kind !== undefined && !kinds.has(input.kind)) ||
      (input.mode !== undefined && (input.mode !== "contact-routing" || input.kind !== undefined))) return null;
  return { query: input.query.trim(), kind: input.kind, mode: input.mode };
}

async function readFeedback(request) {
  const input = await readJsonBody(request, feedbackBytes);
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  for (const key of Object.keys(input)) {
    if (!feedbackAllowedKeys.has(key)) return null;
  }
  if (!feedbackOutcomes.has(input.outcome)) return null;
  if (input.faqId !== undefined && (typeof input.faqId !== "string" || !faqIdPattern.test(input.faqId))) return null;
  if (input.outcome === "outdated" && !input.faqId) return null;
  if (!feedbackModes.has(input.mode)) return null;
  if (!feedbackRetrievals.has(input.retrieval)) return null;
  const locale = input.locale === undefined ? "ja" : input.locale;
  if (typeof locale !== "string" || !localePattern.test(locale)) return null;
  if (input.packId !== undefined && (typeof input.packId !== "string" || !packIdPattern.test(input.packId))) return null;
  return {
    outcome: input.outcome,
    ...(input.faqId ? { faqId: input.faqId } : {}),
    mode: input.mode,
    retrieval: input.retrieval,
    locale,
    ...(input.packId ? { packId: input.packId } : {}),
  };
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

function publicRecord({ id, kind, question, answer, detail, url, contact, sourceUrl, related, sourceRole, sourcePublisher, agency, agencyUrl,
  answerStatus, answerReferralUrl, relatedContactId, topic, verifiedAt, snapshotAt, effectiveFrom, expiresAt }) {
  return {
    ...(id ? { id } : {}),
    kind, question, answer: answer.slice(0, 1800), detail, url, contact, sourceUrl, related, sourceRole, sourcePublisher, agency, agencyUrl,
    answerStatus, answerReferralUrl,
    ...(relatedContactId ? { relatedContactId } : {}),
    ...(topic ? { topic } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(snapshotAt ? { snapshotAt } : {}),
    ...(effectiveFrom ? { effectiveFrom } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function defaultLogger(entry) {
  try {
    console.log(JSON.stringify(entry));
  } catch {
    // Logging must never fail search requests.
  }
}

function summarizeResultCounts(records) {
  let faqCount = 0;
  let contactCount = 0;
  let sourceCount = 0;
  for (const record of records) {
    if (record?.kind === "faq") faqCount += 1;
    else if (record?.kind === "contact" || record?.kind === "directory") contactCount += 1;
    else if (record?.kind === "source") sourceCount += 1;
  }
  return { resultCount: records.length, faqCount, contactCount, sourceCount };
}

function classifyFallbackError(error, deadlineAborted, requestAborted) {
  if (deadlineAborted) return "timeout";
  if (requestAborted || error?.name === "AbortError") return "abort";
  if (error?.message === "Incomplete reranking response") return "incomplete-rerank";
  return "ai-error";
}

const CROSS_LINGUAL_SCRIPT_RE = /[\p{Script=Latin}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Bengali}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Lao}]/gu;
const JAPANESE_KANA_RE = /[ぁ-ゖァ-ヶー]/;
const CHINESE_NON_JA_RE = /[么吗这们个为对办证护签补贴缴户儿迁钱费疗险领转报怎请兒國簽證辦麼這們對嗎繳醫轉學]/u;
const HAN_RE = /\p{Script=Han}/u;
const FAQ_ID_RE = /^[a-z]{1,4}(?:-[a-z0-9]+)+$/i;
const PHONE_RE = /^(?:#\d{4}|18[89]|0\d{1,4}[\s\-‐−–―ー]?\d{1,4}[\s\-‐−–―ー]?\d{3,4})$/;
const ASCII_FAQ_TERM_RE = /^(?:e-?tax|fax|faq|pdf|csv|json|okfc|govbot)$/i;

function isCrossLingualQuery(rawQuery) {
  const text = String(rawQuery ?? "").trim();
  if (!text) return false;
  if (FAQ_ID_RE.test(text) || PHONE_RE.test(text) || ASCII_FAQ_TERM_RE.test(text)) return false;
  if (text.includes("@") || /^https?:\/\//i.test(text)) return false;
  if (JAPANESE_KANA_RE.test(text)) return false;
  if (CHINESE_NON_JA_RE.test(text)) return true;
  if (HAN_RE.test(text)) return false;
  const matches = text.match(CROSS_LINGUAL_SCRIPT_RE);
  return Boolean(matches && matches.length >= 2);
}

export function createWorker({
  semantic = resolveSemanticProfile(),
  acceptQuestionResult = (_, cosine, score, options) => acceptsQuestionScore(cosine, score, undefined, options),
  selectContactResult = (ranked) => selectContact(ranked),
  semanticBudgetMs = 2800,
  getClientIp = (request) => request.headers.get("CF-Connecting-IP"),
  logger = defaultLogger,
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
      const silent = env.FAQ_LOG_LEVEL?.trim().toLowerCase() === "silent";
      const started = performance.now();
      const url = new URL(request.url);
      if (url.pathname === feedbackPath) {
        function emitFeedbackLog(payload) {
          if (silent || typeof logger !== "function") return;
          const level = payload.status >= 500 ? "error" : payload.status >= 400 ? "warn" : "info";
          try {
            logger({
              event: "api.feedback",
              level,
              ...payload,
              latencyMs: Math.round(performance.now() - started),
            });
          } catch {
            // Logging must never fail feedback requests.
          }
        }
        if (request.method !== "POST") {
          emitFeedbackLog({ status: 405 });
          return new Response(null, { status: 405, headers: { Allow: "POST", ...responseHeaders } });
        }
        const origin = request.headers.get("Origin");
        if ((origin && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") {
          emitFeedbackLog({ status: 403 });
          return json({ error: "Forbidden" }, 403);
        }
        const feedback = await readFeedback(request);
        if (!feedback) {
          emitFeedbackLog({ status: 400 });
          return json({ error: "Invalid feedback" }, 400);
        }
        const limitKey = normalizeRateLimitKey(getClientIp(request, env));
        const limiter = env.FEEDBACK_LIMIT ?? env.SEARCH_LIMIT;
        if (limiter && !(await limiter.limit({ key: limitKey })).success) {
          emitFeedbackLog({ status: 429, rateLimited: true });
          return json({ error: "Feedback temporarily limited" }, 429);
        }
        emitFeedbackLog({ status: 202, ...feedback });
        return json({ ok: true }, 202);
      }
      if (url.pathname !== path) return env.ASSETS.fetch(request);

      const ai = env.FAQ_DISABLE_AI === "true" ? undefined : env.AI;
      let embeddingAttempts = 0;
      let rerankAttempts = 0;
      const timings = {};
      function emitLog({
        status,
        mode,
        kind,
        retrieval,
        routing,
        records,
        queryLength,
        fallbackReason,
        rateLimited,
      }) {
        if (silent || typeof logger !== "function") return;
        const level = status >= 500 ? "error" : (status >= 400 || fallbackReason) ? "warn" : "info";
        const entry = {
          event: "api.search",
          embeddingAttempts,
          rerankAttempts,
          level,
          status,
          provider: semantic.provider,
          profile: semantic.id,
          mode: mode ?? null,
          kind: kind ?? null,
          retrieval,
          ...(routing ? { routing } : {}),
          ...(records ? (() => {
            const counts = summarizeResultCounts(records);
            return { ...counts, zeroResults: counts.resultCount === 0 };
          })() : {}),
          ...(queryLength !== undefined ? { queryLength } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(rateLimited ? { rateLimited: true } : {}),
          latencyMs: Math.round(performance.now() - started),
          ...(timings.corpusMs !== undefined ? { corpusMs: timings.corpusMs } : {}),
          ...(timings.vectorsMs !== undefined ? { vectorsMs: timings.vectorsMs } : {}),
          ...(timings.embedMs !== undefined ? { embedMs: timings.embedMs } : {}),
          ...(timings.rerankMs !== undefined ? { rerankMs: timings.rerankMs } : {}),
        };
        try {
          logger(entry);
        } catch {
          // Logging must never fail search requests.
        }
      }

      if (request.method !== "POST") {
        emitLog({ status: 405, retrieval: "rejected" });
        return new Response(null, { status: 405, headers: { Allow: "POST", ...responseHeaders } });
      }
      const origin = request.headers.get("Origin");
      if ((origin && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") {
        emitLog({ status: 403, retrieval: "rejected" });
        return json({ error: "Forbidden" }, 403);
      }
      const input = await readQuery(request);
      if (!input) {
        emitLog({ status: 400, retrieval: "rejected" });
        return json({ error: "Invalid search" }, 400);
      }
      const { query, kind, mode } = input;
      const logMode = mode === "contact-routing" ? "contact-routing" : "search";
      const logKind = kind ?? "all";
      const queryLength = query.length;
      const limitKey = normalizeRateLimitKey(getClientIp(request, env));
      if (env.SEARCH_LIMIT && !(await env.SEARCH_LIMIT.limit({ key: limitKey })).success) {
        emitLog({ status: 429, mode: logMode, kind: logKind, retrieval: "rejected", rateLimited: true, queryLength });
        return json({ error: "Search temporarily limited" }, 429);
      }
      let lastDeadlineAborted = false;
      async function withinBudget(work) {
        const remaining = Math.floor(semanticBudgetMs - (performance.now() - started));
        if (remaining <= 0) {
          lastDeadlineAborted = true;
          throw new Error("Search inference deadline reached");
        }
        const deadline = new AbortController();
        lastDeadlineAborted = false;
        const signal = AbortSignal.any([request.signal, deadline.signal]);
        signal.throwIfAborted();
        const timer = setTimeout(() => {
          lastDeadlineAborted = true;
          deadline.abort();
        }, remaining);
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
        const corpusStart = performance.now();
        const { files, index, related, contacts } = await loadCorpus(env.ASSETS);
        timings.corpusMs = Math.round(performance.now() - corpusStart);
        if (mode === "contact-routing") {
          const exact = exactContacts(contacts, query);
          if (exact.length || needsLocalOffice(query) || !contacts.length) {
            const retrieval = exact.length
              ? "contact-exact"
              : needsLocalOffice(query)
                ? "contact-local-guard"
                : "contact-exact";
            const routing = exact.length ? "matched" : "no-match";
            emitLog({ status: 200, mode: logMode, kind: logKind, retrieval, routing, records: exact, queryLength });
            return routingResponse(exact);
          }
          if (!ai) {
            emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "contact-unavailable", routing: "unavailable", records: [], queryLength, fallbackReason: "no-ai" });
            return json({ routing: "unavailable", results: [] });
          }
          try {
            return await withinBudget(async (signal) => {
              const vectorsStart = performance.now();
              const embeddingIndex = await loadVectors(env.ASSETS, files, index.length);
              timings.vectorsMs = Math.round(performance.now() - vectorsStart);
              if (!embeddingIndex) {
                emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "contact-unavailable", routing: "unavailable", records: [], queryLength, fallbackReason: "no-vectors" });
                return json({ routing: "unavailable", results: [] });
              }
              signal.throwIfAborted();
              const embedStart = performance.now();
              embeddingAttempts++;
              const vector = await embedQuery(ai, query, semantic, signal);
              timings.embedMs = Math.round(performance.now() - embedStart);
              const selected = selectContactResult(rankContacts(contacts, vector, embeddingIndex, semantic.dimensions));
              emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "contact-semantic", routing: selected.length ? "matched" : "no-match", records: selected, queryLength });
              return routingResponse(selected, true);
            });
          } catch (error) {
            // The contact directory remains available through the regular search.
            const fallbackReason = classifyFallbackError(error, lastDeadlineAborted, request.signal.aborted);
            emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "contact-unavailable", routing: "unavailable", records: [], queryLength, fallbackReason });
            return json({ routing: "unavailable", results: [] });
          }
        }
        const strict = searchEntries(index, query).filter((record) => matchesKind(record, kind));
        const results = (records) => (kind ? records : prioritizeOtherKind(records, MAX_RESULTS))
          .slice(0, MAX_RESULTS).map(publicRecord);
        const key = normalize(query);
        // Preserve strong short keyword searches and direct access by FAQ ID or exact title.
        const isExact = strict.some(({ normalizedId, questionKey }) => normalizedId === key || questionKey === key);
        if (isExact || (strict.length && key.length <= 24 && !/[。?？、]|です|ます/.test(query))) {
          const out = results(strict);
          emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: isExact ? "exact" : "short-keyword", records: out, queryLength });
          return json({ results: out });
        }
        const crossLingual = isCrossLingualQuery(query);
        const { terms, expansion } = relatedTerms(query, normalize);
        const hasRelatedTerms = [...terms, ...expansion].some((word) => Object.hasOwn(related, word));
        if (!hasRelatedTerms && !crossLingual) {
          const out = results(strict);
          emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "no-related-terms", records: out, queryLength });
          return json({ results: out });
        }
        const evidence = (!kind || kind === "faq") && !crossLingual ? questionEvidence(related, index.length, query, normalize) : null;
        if (evidence && !evidence.size) {
          const out = results(strict.filter(({ questionKey, answerKey }) =>
            questionKey.includes(key) || answerKey.includes(key)));
          emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "no-evidence", records: out, queryLength });
          return json({ results: out });
        }
        const local = () => searchWithRelated(index, query, kind, () => related);
        if (!ai) {
          if (crossLingual && !hasRelatedTerms) {
            const out = results(strict);
            emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "cross-lingual-fallback", records: out, queryLength, fallbackReason: "no-ai" });
            return json({ results: out });
          }
          const out = results(await local());
          emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "lexical", records: out, queryLength, fallbackReason: "no-ai" });
          return json({ results: out });
        }

        try {
          return await withinBudget(async (signal) => {
            const vectorsStart = performance.now();
            const embeddingIndex = await loadVectors(env.ASSETS, files, index.length);
            timings.vectorsMs = Math.round(performance.now() - vectorsStart);
            if (!embeddingIndex) {
              const out = results(await local());
              emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "semantic-fallback", records: out, queryLength, fallbackReason: "no-vectors" });
              return json({ results: out });
            }
            signal.throwIfAborted();
            const embedStart = performance.now();
            embeddingAttempts++;
            const vector = await embedQuery(ai, query, semantic, signal);
            timings.embedMs = Math.round(performance.now() - embedStart);
            signal.throwIfAborted();
            const { orders, similarities } = semanticOrder(vector, embeddingIndex, index, kind, semantic.dimensions);
            const rank = (terms) => rankRelated(related, index.length, { terms, expansion: new Set() })
              .filter((order) => matchesKind(index[order], kind)).slice(0, MAX_RESULTS);
            const fused = distinctRecords(fuse(rank(terms), orders, rank(expansion)).map((order) => index[order]));
            const pool = fused.slice(0, 20);
            if (!pool.length) {
              const out = results(await local());
              emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "semantic-fallback", records: out, queryLength, fallbackReason: "empty-pool" });
              return json({ results: out });
            }
            const rerankStart = performance.now();
            rerankAttempts++;
            const response = await rerankPool(ai, query, pool, semantic, signal);
            timings.rerankMs = Math.round(performance.now() - rerankStart);
            const ranked = response.filter(({ id }) => Number.isInteger(id) && id >= 0 && id < pool.length);
            if (new Set(ranked.map(({ id }) => id)).size !== pool.length) throw new Error("Incomplete reranking response");
            const selected = crossLingual
              ? ranked.filter(({ id, score }) => {
                  const { order } = pool[id];
                  const cosine = similarities[order];
                  return acceptQuestionResult(pool[id], cosine, score, { crossLingual: true });
                }).map(({ id }) => pool[id])
              : evidence
                ? ranked.filter(({ id, score }) => {
                    const { order } = pool[id];
                    const cosine = similarities[order];
                    return evidence.has(order) && acceptQuestionResult(pool[id], cosine, score);
                  }).map(({ id }) => pool[id])
                : [...ranked.map(({ id }) => pool[id]), ...fused.slice(20)];
            const out = results(selected.map((record) => ({ ...record, related: true })));
            emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: crossLingual ? "semantic-cross-lingual" : "semantic", records: out, queryLength });
            return json({
              retrieval: "semantic",
              results: out,
            });
          });
        } catch (error) {
          const fallbackReason = classifyFallbackError(error, lastDeadlineAborted, request.signal.aborted);
          const out = results(await local());
          emitLog({ status: 200, mode: logMode, kind: logKind, retrieval: "semantic-fallback", records: out, queryLength, fallbackReason });
          return json({ results: out });
        }
      } catch {
        emitLog({ status: 503, mode: logMode, kind: logKind, retrieval: "error", queryLength, fallbackReason: "corpus-error" });
        return json({ error: "Search temporarily unavailable" }, 503);
      }
    },
  };
}

export default createWorker();
