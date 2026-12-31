import assert from "node:assert/strict";
import { test } from "node:test";
import { embeddingModel, rerankerModel, dimensions } from "./semantic.mjs";
import { buildRelatedIndex } from "./static/related-search.mjs";
import { normalize, prepareIndex, searchWithRelated } from "./static/search.mjs";
import { createWorker } from "./worker.mjs";

const query = "子どもの手当の申請について教えてください。";
const faq = {
  id: "a-b-26", url: "/a-b-26.html", kind: "faq",
  question: "転居したときの児童手当", answer: "児童手当は転居先に申請します。",
  sourceUrl: "https://www.soumu.go.jp/", sourceRole: "distribution", sourcePublisher: "総務省",
  agency: "こども家庭庁", agencyUrl: "https://www.cfa.go.jp/",
};
const directory = {
  id: "directory-1", url: "https://example.go.jp/contact", kind: "directory",
  question: "児童手当の窓口一覧", answer: "申請の連絡先を掲載しています。",
};
const office = {
  id: "contact-1", url: "/contacts/contact-1.html", kind: "contact",
  question: "児童手当の相談窓口", answer: "申請についてのお問い合わせ。",
  contact: { hours: "平日9:00～17:00", channels: [{ kind: "phone", number: "0312345678", label: "03-1234-5678" }] },
};
const noise = {
  id: "unrelated", url: "/unrelated.html", kind: "faq",
  question: "このサービスは誰でも利用できますか。どこで申し込めますか。",
  answer: "所管の機関は窓口でご案内します。",
};
const records = [faq, directory, office, noise];
const axis = Float32Array.from({ length: dimensions }, (_, i) => Number(i === 0));
const vectors = new Float32Array(records.length * dimensions);
for (const [order] of records.entries()) vectors.set(axis, order * dimensions);
const assets = {
  "/offline.json": { index: "/index.json", related: "/related.json", vectors: "/index.f32" },
  "/index.json": records,
  "/related.json": buildRelatedIndex(records, normalize),
};
function fixture({ flags = {}, limited = false, modelFailure = false, vectorsAvailable = true, vectorData = vectors, ai, semanticBudgetMs, logger } = {}) {
  const calls = [];
  const logs = [];
  const env = {
    ...flags,
    ASSETS: {
      async fetch(url) {
        if (url.pathname === "/index.f32" && vectorsAvailable) return new Response(vectorData.buffer);
        if (Object.hasOwn(assets, url.pathname)) return Response.json(assets[url.pathname]);
        return new Response(null, { status: 404 });
      },
    },
    AI: {
      async run(model, input) {
        calls.push(model);
        if (modelFailure) throw new Error("AI out of service");
        if (model === embeddingModel) return { data: [{ embedding: Buffer.from(axis.buffer).toString("base64") }] };
        assert.equal(model, rerankerModel);
        assert.equal(input.query, query);
        return { response: input.contexts.map(({ text }, id) => ({ id, score: text.startsWith(faq.question) ? 0.6 : 0.20 })).reverse() };
      },
    },
    SEARCH_LIMIT: { async limit() { return { success: !limited }; } },
  };
  if (ai) env.AI = ai;
  const worker = createWorker({
    semanticBudgetMs,
    logger: logger ?? ((entry) => logs.push(entry)),
  });
  return {
    calls,
    logs,
    request(body, init = {}) {
      return worker.fetch(new Request("https://faq.sorane.dev/api/search", {
        method: "POST", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.5" },
        ...init,
      }), env);
    },
  };
}

test("exact IDs retain record provenance and avoid inference", async () => {
  const { request, calls } = fixture();
  const result = await (await request({ query: "A-b-26" })).json();
  assert.equal(result.results[0].url, faq.url);
  assert.equal(result.results[0].sourceRole, faq.sourceRole);
  assert.equal(result.results[0].agencyUrl, faq.agencyUrl);
  assert.deepEqual(calls, []);
});

test("a fictional term is not replaced by generic query words in online or saved-data search", async () => {
  const { request, calls } = fixture();
  for (const query of ["どこでもドア", "どこでもドアの所管はどこですか？", "どこでもドアの所管を教えてください。"]) {
    assert.deepEqual((await (await request({ query })).json()).results, []);
    const local = await searchWithRelated(prepareIndex(records), query, undefined, () => assets["/related.json"]);
    assert.deepEqual(local, []);
  }
  assert.deepEqual(calls, []);
});

test("FAQ question search drops weak reranked candidates", async () => {
  const vectorData = new Float32Array(vectors.length);
  for (const { order } of prepareIndex(records)) {
    vectorData[order * dimensions] = 0.76;
    vectorData[order * dimensions + 1] = Math.sqrt(1 - 0.76 ** 2);
  }
  const { request, calls } = fixture({ vectorData });
  const result = await (await request({ query })).json();
  assert.equal(result.retrieval, "semantic");
  assert.deepEqual(result.results.map(({ url }) => url), [faq.url]);
  assert.deepEqual(calls, [embeddingModel, rerankerModel]);
});

test("semantic search includes contact details and official directories in the contact filter", async () => {
  const { request, calls } = fixture();
  const response = await request({ query, kind: "contact" });
  const result = await response.json();
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(result.retrieval, "semantic");
  assert.deepEqual(new Set(result.results.map(({ url }) => url)), new Set([office.url, directory.url]));
  assert.ok(result.results.every(({ related }) => related));
  assert.deepEqual(result.results.find(({ url }) => url === office.url).contact, office.contact);
  assert.deepEqual(calls, [embeddingModel, rerankerModel]);
});

test("contact routing looks up exact phone numbers with published details", async () => {
  const { request, calls } = fixture({ vectorsAvailable: false });
  const response = await request({ query: "０３-１２３４-５６７８", mode: "contact-routing" });
  const { routing, results } = await response.json();
  assert.equal(routing, "matched");
  assert.deepEqual(results.map(({ url }) => url), [office.url]);
  assert.deepEqual(results[0].contact, office.contact);
  assert.deepEqual(calls, []);
});

test("contact routing can use vectors when no query term appears in the corpus", async () => {
  const vectorData = new Float32Array(vectors.length);
  vectorData.set(axis, 0); // The FAQ is an equally close neighbour and outside the routing candidate pool.
  vectorData.set(axis, 2 * dimensions);
  vectorData[dimensions + 1] = 1;
  const { request, calls } = fixture({ vectorData });
  const { routing, results } = await (await request({ query: "手紙をなくしてしまいました", mode: "contact-routing" })).json();
  assert.equal(routing, "matched");
  assert.deepEqual(results.map(({ url, related }) => [url, related]), [[office.url, true]]);
  assert.deepEqual(calls, [embeddingModel]);
});

test("contact routing declines uncertain matches and reports unavailable inference separately", async () => {
  const vectorData = new Float32Array(vectors.length);
  for (const order of [1, 2]) vectorData[order * dimensions + 1] = 1;
  for (const options of [{}, { vectorData }, { modelFailure: true }, { vectorsAvailable: false }]) {
    const { request } = fixture(options);
    const response = await request({ query: "何をすればよいですか", mode: "contact-routing" });
    const routing = options.modelFailure || options.vectorsAvailable === false ? "unavailable" : "no-match";
    assert.deepEqual(await response.json(), { routing, results: [] });
  }
  const { request, calls } = fixture();
  const local = await request({ query: "区役所の住民票担当の電話番号を教えて", mode: "contact-routing" });
  assert.deepEqual(await local.json(), { routing: "no-match", results: [] });
  assert.deepEqual(calls, []);
});

test("the same endpoint returns keyword candidates when vectors or inference are unavailable", async () => {
  for (const options of [{ vectorsAvailable: false }, { modelFailure: true }]) {
    const { request } = fixture(options);
    const response = await request({ query });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.retrieval, undefined);
    assert.ok(result.results.some(({ url }) => url === faq.url));
  }
});

test("invalid, overlong, cross-origin, and rate-limited requests stay outside inference", async () => {
  const { request, calls } = fixture({ limited: true });
  assert.equal((await request({ query: "あ".repeat(1000) })).status, 400);
  assert.equal((await request({ query: "" })).status, 400);
  assert.equal((await request({ query, kind: "wrong" })).status, 400);
  assert.equal((await request({ query, mode: "wrong" })).status, 400);
  assert.equal((await request({ query, mode: "contact-routing", kind: "faq" })).status, 400);
  const badOrigin = await request({ query }, {
    headers: { Origin: "https://other.example", "Content-Type": "application/json" },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get("Strict-Transport-Security"), "max-age=63072000; includeSubDomains; preload");
  assert.equal(badOrigin.headers.get("X-Frame-Options"), "DENY");
  assert.equal(badOrigin.headers.get("Permissions-Policy"), "accelerometer=(), camera=(), geolocation=(), microphone=()");
  assert.equal(badOrigin.headers.get("Content-Security-Policy"), "default-src 'none'; frame-ancestors 'none'");
  assert.equal(badOrigin.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal((await request({ query }, {
    headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
  })).status, 403);
  assert.equal((await request({ query })).status, 429);
  assert.deepEqual(calls, []);
});

test("rate limiter normalizes IPv6 /64 before parsing body and search results cap at 50", async () => {
  const keys = [];
  const manyRecords = Array.from({ length: 75 }, (_, i) => ({
    id: `faq-${i}`,
    url: `/faq-${i}.html`,
    kind: "faq",
    question: `児童手当の手続き ${i}`,
    answer: "申請の手順を案内します。",
  }));
  manyRecords.push({ ...office, question: "担当窓口", answer: "児童手当の申請についての相談。" });
  const manyAssets = {
    "/offline.json": { index: "/index.json", related: "/related.json" },
    "/index.json": manyRecords,
    "/related.json": buildRelatedIndex(manyRecords, normalize),
  };
  const worker = createWorker();
  const env = {
    ASSETS: {
      async fetch(url) {
        if (Object.hasOwn(manyAssets, url.pathname)) return Response.json(manyAssets[url.pathname]);
        return new Response(null, { status: 404 });
      },
    },
    SEARCH_LIMIT: {
      async limit({ key }) {
        keys.push(key);
        return { success: true };
      },
    },
  };
  const send = (ip, body = JSON.stringify({ query: "児童手当" })) =>
    worker.fetch(new Request("https://faq.sorane.dev/api/search", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    }), env);

  const r1 = await send("2001:db8:1:2::1");
  assert.equal(r1.status, 200);
  const data = await r1.json();
  assert.equal(data.results.length, 50);
  assert.equal(data.results.at(-1).url, office.url);

  const r2 = await send("2001:0db8:0001:0002:ffff::9999");
  assert.equal(r2.status, 200);
  assert.deepEqual(keys, ["2001:db8:1:2::/64", "2001:db8:1:2::/64"]);
});

test("a deadline aborts inference and returns keyword results", async () => {
  let receivedSignal;
  const { request } = fixture({
    semanticBudgetMs: 100,
    ai: {
      async embedQuery(_query, signal) {
        receivedSignal = signal;
        return new Promise(() => {});
      },
      async rerank() { assert.fail("deadline should prevent reranking"); },
    },
  });
  const response = await request({ query });
  assert.equal(response.status, 200);
  assert.equal(receivedSignal?.aborted, true);
  const result = await response.json();
  assert.equal(result.retrieval, undefined);
  assert.ok(result.results.some(entry => entry.url === faq.url));
});

test("structured logs record retrieval paths, fallback reasons, counts, and latency breakdowns", async () => {
  const sem = fixture();
  const semRes = await sem.request({ query });
  assert.equal(semRes.status, 200);
  assert.equal(sem.logs.length, 1);
  assert.equal(sem.logs[0].embeddingAttempts, 1);
  assert.equal(sem.logs[0].rerankAttempts, 1);
  assert.equal(sem.logs[0].event, "api.search");
  assert.equal(sem.logs[0].level, "info");
  assert.equal(sem.logs[0].retrieval, "semantic");
  assert.equal(sem.logs[0].mode, "search");
  assert.equal(sem.logs[0].kind, "all");
  assert.equal(sem.logs[0].zeroResults, false);
  assert.equal(sem.logs[0].queryLength, query.length);
  assert.equal(typeof sem.logs[0].latencyMs, "number");
  assert.equal(typeof sem.logs[0].embedMs, "number");
  assert.equal(typeof sem.logs[0].rerankMs, "number");

  const noVec = fixture({ vectorsAvailable: false });
  await noVec.request({ query });
  assert.equal(noVec.logs[0].retrieval, "semantic-fallback");
  assert.equal(noVec.logs[0].fallbackReason, "no-vectors");
  assert.equal(noVec.logs[0].level, "warn");

  const aiErr = fixture({ modelFailure: true });
  await aiErr.request({ query });
  assert.equal(aiErr.logs[0].retrieval, "semantic-fallback");
  assert.equal(aiErr.logs[0].fallbackReason, "ai-error");

  const incomplete = fixture({
    ai: {
      async embedQuery() { return axis; },
      async rerank() { return [{ id: 0, score: 0.9 }]; },
    },
  });
  await incomplete.request({ query });
  assert.equal(incomplete.logs[0].retrieval, "semantic-fallback");
  assert.equal(incomplete.logs[0].fallbackReason, "incomplete-rerank");

  const timeout = fixture({
    semanticBudgetMs: 60,
    ai: {
      async embedQuery() { return new Promise(() => {}); },
      async rerank() { return []; },
    },
  });
  await timeout.request({ query });
  assert.equal(timeout.logs[0].retrieval, "semantic-fallback");
  assert.equal(timeout.logs[0].fallbackReason, "timeout");

  const exactContact = fixture();
  await exactContact.request({ query: "03-1234-5678", mode: "contact-routing" });
  assert.equal(exactContact.logs[0].retrieval, "contact-exact");
  assert.equal(exactContact.logs[0].routing, "matched");
  assert.equal(exactContact.logs[0].contactCount, 1);

  const localGuard = fixture();
  await localGuard.request({ query: "区役所の住民票担当の電話番号を教えて", mode: "contact-routing" });
  assert.equal(localGuard.logs[0].retrieval, "contact-local-guard");
  assert.equal(localGuard.logs[0].routing, "no-match");
  assert.equal(localGuard.logs[0].zeroResults, true);

  const rejected = fixture();
  assert.equal((await rejected.request({ query: "" })).status, 400);
  assert.equal(rejected.logs[0].status, 400);
  assert.equal(rejected.logs[0].retrieval, "rejected");

  const forbidden = fixture();
  assert.equal((await forbidden.request({ query }, { headers: { "Content-Type": "application/json", Origin: "https://evil.example" } })).status, 403);
  assert.equal(forbidden.logs[0].status, 403);

  const limited = fixture({ limited: true });
  assert.equal((await limited.request({ query })).status, 429);
  assert.equal(limited.logs[0].status, 429);
  assert.equal(limited.logs[0].rateLimited, true);
});

test("structured logs never contain query text or client IP addresses", async () => {
  const sentinel = "極秘個人情報_PII_SENTINEL_98765";
  const clientIp = "203.0.113.77";
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": clientIp };

  const ok = fixture();
  await ok.request({ query: sentinel }, { headers });
  await ok.request({ query: sentinel, mode: "contact-routing" }, { headers });

  const fail = fixture({ modelFailure: true });
  await fail.request({ query: sentinel }, { headers });

  const limited = fixture({ limited: true });
  await limited.request({ query: sentinel }, { headers });

  const serialized = JSON.stringify([...ok.logs, ...fail.logs, ...limited.logs]);
  assert.equal(serialized.includes(sentinel), false);
  assert.equal(serialized.includes("極秘"), false);
  assert.equal(serialized.includes("PII_SENTINEL"), false);
  assert.equal(serialized.includes(clientIp), false);
});

test("throwing logger does not break /api/search responses", async () => {
  const { request } = fixture({
    logger() {
      throw new Error("logger exploded");
    },
  });
  const response = await request({ query });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data.results.some((entry) => entry.url === faq.url));
});

test("cross-lingual queries bypass no-related-terms into multilingual semantic search with strict reranker gating", async () => {
  for (const foreignQuery of [
    "child allowance after moving",
    "아동수당 이사 절차",
    "儿童津贴 搬家 申请",
  ]) {
    const aiCalls = [];
    const { request, logs } = fixture({
      ai: {
        async embedQuery(q) {
          aiCalls.push(["embed", q]);
          return axis;
        },
        async rerank(q, passages) {
          aiCalls.push(["rerank", q]);
          return passages.map((text, id) => ({ id, score: text.startsWith(faq.question) ? 0.65 : 0.15 }));
        },
      },
    });
    const response = await request({ query: foreignQuery });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.retrieval, "semantic", `expected semantic for ${foreignQuery}`);
    assert.deepEqual(data.results.map(({ url }) => url), [faq.url]);
    assert.deepEqual(aiCalls, [["embed", foreignQuery], ["rerank", foreignQuery]]);
    assert.equal(logs[0].retrieval, "semantic-cross-lingual");
    assert.equal(JSON.stringify(logs).includes(foreignQuery), false, "logs must never contain query text");
  }

  // Cross-lingual queries must not bypass weak reranker scores even with strong cosine (>= 0.78)
  const weakRerank = fixture({
    ai: {
      async embedQuery() {
        return axis;
      },
      async rerank(_q, passages) {
        return passages.map((_text, id) => ({ id, score: 0.25 }));
      },
    },
  });
  const weakRes = await weakRerank.request({ query: "child allowance after moving" });
  assert.equal(weakRes.status, 200);
  const weakData = await weakRes.json();
  assert.equal(weakData.retrieval, "semantic");
  assert.deepEqual(weakData.results, []);
  assert.equal(weakRerank.logs[0].retrieval, "semantic-cross-lingual");
  assert.equal(weakRerank.logs[0].zeroResults, true);

  // Without env.AI, cross-lingual query with no lexical matches logs cross-lingual-fallback
  const workerNoAi = createWorker({ logger: (entry) => noAiLogs.push(entry) });
  const noAiLogs = [];
  const noAiRes = await workerNoAi.fetch(new Request("https://faq.sorane.dev/api/search", {
    method: "POST",
    body: JSON.stringify({ query: "child allowance after moving" }),
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.5" },
  }), {
    ASSETS: {
      async fetch(url) {
        if (Object.hasOwn(assets, url.pathname)) return Response.json(assets[url.pathname]);
        return new Response(null, { status: 404 });
      },
    },
  });
  assert.equal(noAiRes.status, 200);
  assert.deepEqual(await noAiRes.json(), { results: [] });
  assert.equal(noAiLogs[0].retrieval, "cross-lingual-fallback");
  assert.equal(noAiLogs[0].fallbackReason, "no-ai");
});

test("publicRecord propagates optional topic, verifiedAt, snapshotAt, effectiveFrom, and expiresAt metadata", async () => {
  const datedFaq = {
    id: "dated-1",
    url: "/dated-1.html",
    kind: "faq",
    topic: "子育て",
    question: "期限付きFAQテスト",
    answer: "テスト回答です。",
    verifiedAt: "2026-12-01",
    expiresAt: "2027-03-31",
    effectiveFrom: "2026-04-01",
    snapshotAt: "2026-11-15",
  };
  const datedAssets = {
    "/offline.json": { index: "/index.json", related: "/related.json" },
    "/index.json": [datedFaq],
    "/related.json": buildRelatedIndex([datedFaq], normalize),
  };
  const worker = createWorker({ logger: () => {} });
  const response = await worker.fetch(new Request("https://faq.sorane.dev/api/search", {
    method: "POST",
    body: JSON.stringify({ query: "dated-1" }),
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.5" },
  }), {
    ASSETS: {
      async fetch(url) {
        if (Object.hasOwn(datedAssets, url.pathname)) return Response.json(datedAssets[url.pathname]);
        return new Response(null, { status: 404 });
      },
    },
  });
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].topic, "子育て");
  assert.equal(results[0].verifiedAt, "2026-12-01");
  assert.equal(results[0].expiresAt, "2027-03-31");
  assert.equal(results[0].effectiveFrom, "2026-04-01");
  assert.equal(results[0].snapshotAt, "2026-11-15");
});



test("operator controls preserve local search and stop inference and request logs", async () => {
  const { request, calls, logs } = fixture({ flags: { FAQ_DISABLE_AI: "true", FAQ_LOG_LEVEL: "silent" } });
  const fallback = await (await request({ query })).json();
  assert.ok(fallback.results.some(result => result.url === faq.url));
  const route = await (await request({ query: "手紙をなくしてしまいました", mode: "contact-routing" })).json();
  assert.equal(route.routing, "unavailable");
  assert.equal((await request({ query: "" })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(logs, []);
});
