import assert from "node:assert/strict";
import { test } from "node:test";
import { embeddingModel, rerankerModel, dimensions } from "./semantic.mjs";
import { buildRelatedIndex } from "./static/related-search.mjs";
import { normalize } from "./static/search.mjs";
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
const records = [faq, directory, office];
const axis = Float32Array.from({ length: dimensions }, (_, i) => Number(i === 0));
const vectors = new Float32Array(records.length * dimensions);
for (const [order] of records.entries()) vectors.set(axis, order * dimensions);
const assets = {
  "/offline.json": { index: "/index.json", related: "/related.json", vectors: "/index.f32" },
  "/index.json": records,
  "/related.json": buildRelatedIndex(records, normalize),
};
function fixture({ limited = false, modelFailure = false, vectorsAvailable = true } = {}) {
  const calls = [];
  const env = {
    ASSETS: {
      async fetch(url) {
        if (url.pathname === "/index.f32" && vectorsAvailable) return new Response(vectors.buffer);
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
        return { response: input.contexts.map((_, id) => ({ id })).reverse() };
      },
    },
    SEARCH_LIMIT: { async limit() { return { success: !limited }; } },
  };
  const worker = createWorker();
  return {
    calls,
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
  const badOrigin = await request({ query }, {
    headers: { Origin: "https://other.example", "Content-Type": "application/json" },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get("Strict-Transport-Security"), "max-age=63072000; includeSubDomains");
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

  const r2 = await send("2001:0db8:0001:0002:ffff::9999");
  assert.equal(r2.status, 200);
  assert.deepEqual(keys, ["2001:db8:1:2::/64", "2001:db8:1:2::/64"]);
});
