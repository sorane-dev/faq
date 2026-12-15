import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveAwsAuth } from "./aws-credentials.mjs";
import {
  awsUriEncode,
  createBedrockAI,
  createBedrockClient,
  parseRetryAfterMs,
  signAwsV4,
  validateAwsRegion,
} from "./bedrock.mjs";
import { createBenchmarkAI } from "./benchmark-ai.mjs";
import { acceptsQuestionScore } from "./question-relevance/policy.mjs";
import { rankContacts, selectContact } from "./contact-routing/rank.mjs";
import { isDefaultCloudflareProfile, normalizeVector, resolveSemanticProfile } from "./semantic.mjs";
import { parseSemanticCliArgs, resolveVectorsPath } from "./semantic-cli.mjs";
import { buildRelatedIndex } from "./static/related-search.mjs";
import { normalize } from "./static/search.mjs";
import { createWorker } from "./worker.mjs";

function referenceSigV4({ method, url, region, service, headers, body, credentials, now }) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const headerMap = {
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
    host: target.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {}),
  };
  const sortedKeys = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalUri = target.pathname.split("/").map(awsUriEncode).join("/");
  const canonicalRequest = [method.toUpperCase(), canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
  const kSigning = hmac(hmac(hmac(hmac("AWS4" + credentials.secretAccessKey, dateStamp), region), service), "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  return `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

test("signAwsV4 double-encodes Bedrock model colons in canonical URI and matches reference HMAC", async () => {
  const modelId = "amazon.titan-embed-text-v2:0";
  const path = `/model/${awsUriEncode(modelId)}/invoke`;
  assert.equal(path, "/model/amazon.titan-embed-text-v2%3A0/invoke");
  const url = `https://bedrock-runtime.ap-northeast-1.amazonaws.com${path}`;
  const body = JSON.stringify({ inputText: "児童手当の申請方法", dimensions: 256, normalize: true });
  const now = new Date("2026-12-14T12:34:56.000Z");

  for (const sessionToken of [undefined, "AQoEXAMPLEH4aoAH0gNCAPyJxz4BlCFFxWNE1OPTgk5TthT"]) {
    const credentials = {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      ...(sessionToken ? { sessionToken } : {}),
    };
    const signed = await signAwsV4({
      method: "POST",
      url,
      region: "ap-northeast-1",
      service: "bedrock",
      headers: { "content-type": "application/json", accept: "application/json" },
      body,
      credentials,
      now,
    });
    assert.ok(signed.canonicalRequest.includes("\n/model/amazon.titan-embed-text-v2%253A0/invoke\n"));
    const expectedAuth = referenceSigV4({
      method: "POST",
      url,
      region: "ap-northeast-1",
      service: "bedrock",
      headers: { "content-type": "application/json", accept: "application/json" },
      body,
      credentials,
      now,
    });
    assert.equal(signed.authorization, expectedAuth);
    assert.equal(signed.headers.authorization, expectedAuth);
    if (sessionToken) {
      assert.equal(signed.headers["x-amz-security-token"], sessionToken);
    } else {
      assert.equal(signed.headers["x-amz-security-token"], undefined);
    }
  }
});

test("validateAwsRegion and resolveAwsAuth enforce domestic regions and credential sources", async () => {
  assert.equal(validateAwsRegion("ap-northeast-1"), "ap-northeast-1");
  assert.throws(() => validateAwsRegion("invalid region!"), /Invalid AWS region/);
  assert.throws(() => validateAwsRegion("us-east-1", ["ap-northeast-1", "ap-northeast-3"]), /not allowed/);

  const bearer = resolveAwsAuth({
    env: { AWS_REGION: "ap-northeast-1", AWS_BEARER_TOKEN_BEDROCK: "tok-123" },
  });
  assert.equal(bearer.bearerToken, "tok-123");

  assert.throws(() => resolveAwsAuth({
    env: { AWS_REGION: "us-west-2", FAQ_AWS_ALLOWED_REGIONS: "ap-northeast-1,ap-northeast-3" },
  }), /not allowed/);

  let exportCalls = 0;
  let expiresAt = new Date(Date.now() + 120_000).toISOString();
  const cliAuth = resolveAwsAuth({
    env: { AWS_PROFILE: "gov-prod" },
    async execFile(cmd, args) {
      exportCalls++;
      assert.equal(cmd, "aws");
      assert.deepEqual(args, ["configure", "export-credentials", "--format", "process"]);
      return {
        stdout: JSON.stringify({
          Version: 1,
          AccessKeyId: `AKIA${exportCalls}`,
          SecretAccessKey: "secret",
          SessionToken: "token",
          Expiration: expiresAt,
        }),
      };
    },
  });
  assert.equal(cliAuth.region, "ap-northeast-1");
  const c1 = await cliAuth.getCredentials();
  const c2 = await cliAuth.getCredentials();
  assert.equal(c1.accessKeyId, "AKIA1");
  assert.equal(c2.accessKeyId, "AKIA1");
  assert.equal(exportCalls, 1);

  const client = createBedrockClient({
    region: "ap-northeast-1",
    bearerToken: "bedrock-bearer",
    async fetch(url, init) {
      assert.equal(url, "https://bedrock-runtime.ap-northeast-1.amazonaws.com/model/amazon.titan-embed-text-v2%3A0/invoke");
      assert.equal(init.headers.authorization, "Bearer bedrock-bearer");
      return Response.json({ embedding: [1, 0, 0, 0], inputTextTokenCount: 5 });
    },
  });
  const res = await client.invokeModel("amazon.titan-embed-text-v2:0", { inputText: "hello", dimensions: 4, normalize: true });
  assert.equal(res.inputTextTokenCount, 5);
});

test("createBedrockAI supports Titan V2 (256d/512d) + Amazon Rerank 1.0 and Cohere Embed v4 + Rerank 3.5", async () => {
  for (const dims of [256, 512]) {
    const requests = [];
    const titanProfile = resolveSemanticProfile({ profile: "bedrock-amazon", dimensions: dims });
    const client = createBedrockClient({
      region: "ap-northeast-1",
      getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
      async fetch(url, init) {
        const body = JSON.parse(init.body);
        requests.push({ url, body });
        if (url.endsWith("/rerank")) {
          assert.equal(
            url,
            "https://bedrock-agent-runtime.ap-northeast-1.amazonaws.com/rerank",
          );
          assert.equal(
            body.rerankingConfiguration.bedrockRerankingConfiguration.modelConfiguration.modelArn,
            "arn:aws:bedrock:ap-northeast-1::foundation-model/amazon.rerank-v1:0",
          );
          assert.deepEqual(body.queries, [{ type: "TEXT", textQuery: { text: "転居後の児童手当" } }]);
          assert.equal(body.sources.length, 2);
          return Response.json({
            results: [
              { index: 1, relevanceScore: 0.91 },
              { index: 0, relevanceScore: 0.24 },
            ],
          });
        }
        assert.equal(body.dimensions, dims);
        assert.equal(body.normalize, true);
        const vec = Array.from({ length: dims }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
        return Response.json({ embedding: vec, inputTextTokenCount: 11 });
      },
    });
    const events = [];
    const ai = createBedrockAI({ client, profile: titanProfile, onUsage: (e) => events.push(e) });
    const docs = await ai.embedDocuments(["文書1", "文書2"]);
    assert.equal(docs.length, 2);
    assert.equal(docs[0].length, dims);
    assert.ok(Math.abs(docs[0][0] - 0.6) < 1e-6);
    assert.ok(Math.abs(docs[0][1] - 0.8) < 1e-6);
    const qVec = await ai.embedQuery("転居後の児童手当");
    assert.equal(qVec.length, dims);
    const reranked = await ai.rerank("転居後の児童手当", ["候補A", "候補B"]);
    assert.deepEqual(reranked, [{ id: 1, score: 0.91 }, { id: 0, score: 0.24 }]);
    assert.equal(events.length, 3);
    assert.equal(events[0].inputTokens, 22);
    assert.equal(events[2].rerankQueries, 1);
    assert.equal(requests.length, 4);
  }

  const cohereCalls = [];
  const cohereProfile = resolveSemanticProfile({ profile: "bedrock-cohere", dimensions: 512 });
  const cohereClient = createBedrockClient({
    region: "ap-northeast-1",
    getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      cohereCalls.push({ url, body });
      if (url.endsWith("/rerank")) {
        assert.equal(
          body.rerankingConfiguration.bedrockRerankingConfiguration.modelConfiguration.modelArn,
          "arn:aws:bedrock:ap-northeast-1::foundation-model/cohere.rerank-v3-5:0",
        );
        return Response.json({ results: [{ index: 0, relevanceScore: 0.88 }] });
      }
      assert.equal(
        url,
        "https://bedrock-runtime.ap-northeast-1.amazonaws.com/model/cohere.embed-v4%3A0/invoke",
      );
      return Response.json({
        embeddings: {
          float: body.texts.map(() => Array.from({ length: 512 }, (_, i) => Number(i === 0))),
        },
        meta: { billed_units: { input_tokens: 15 } },
      });
    },
  });
  const cohereAI = createBedrockAI({ client: cohereClient, profile: cohereProfile });
  const docVecs = await cohereAI.embedDocuments(["A", "B"]);
  assert.equal(docVecs.length, 2);
  assert.equal(cohereCalls[0].body.input_type, "search_document");
  assert.equal(cohereCalls[0].body.output_dimension, 512);
  await cohereAI.embedQuery("質問");
  assert.equal(cohereCalls[1].body.input_type, "search_query");
  assert.deepEqual(await cohereAI.rerank("質問", ["A"]), [{ id: 0, score: 0.88 }]);
});

test("createBedrockClient retries transient 429/503 responses and fails fast on 400/403", async () => {
  let attempts = 0;
  const retryClient = createBedrockClient({
    region: "ap-northeast-1",
    maxRetries: 2,
    baseDelayMs: 1,
    getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
    async fetch() {
      attempts++;
      if (attempts === 1) return new Response("throttled", { status: 429 });
      if (attempts === 2) return new Response("unavailable", { status: 503 });
      return Response.json({ embedding: [1, 0], inputTextTokenCount: 2 });
    },
  });
  const ok = await retryClient.invokeModel("amazon.titan-embed-text-v2:0", { inputText: "test" });
  assert.equal(attempts, 3);
  assert.equal(ok.inputTextTokenCount, 2);

  for (const status of [400, 403]) {
    let failAttempts = 0;
    const failClient = createBedrockClient({
      region: "ap-northeast-1",
      maxRetries: 2,
      baseDelayMs: 1,
      getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
      async fetch() {
        failAttempts++;
        return new Response(`error-${status}`, { status });
      },
    });
    await assert.rejects(
      () => failClient.invokeModel("amazon.titan-embed-text-v2:0", { inputText: "test" }),
      new RegExp(`\\(HTTP ${status}\\): error-${status}`),
    );
    assert.equal(failAttempts, 1);
  }

  let pageCalls = 0;
  const pagedClient = createBedrockClient({
    region: "ap-northeast-1",
    getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
    async fetch(url, init) {
      pageCalls++;
      const body = JSON.parse(init.body);
      if (pageCalls === 1) {
        assert.equal(body.nextToken, undefined);
        return Response.json({ results: [{ index: 0, relevanceScore: 0.9 }], nextToken: "p2" });
      }
      assert.equal(body.nextToken, "p2");
      return Response.json({ results: [{ index: 1, relevanceScore: 0.4 }] });
    },
  });
  const paged = await pagedClient.rerank({ modelId: "amazon.rerank-v1:0", query: "q", documents: ["a", "b"] });
  assert.equal(pageCalls, 2);
  assert.deepEqual(paged.results, [{ index: 0, relevanceScore: 0.9 }, { index: 1, relevanceScore: 0.4 }]);

  assert.equal(parseRetryAfterMs("0.02"), 20);
  assert.equal(parseRetryAfterMs("30"), 10_000);
  assert.equal(parseRetryAfterMs("invalid"), 0);

  let retryAfterCalls = 0;
  const startedAt = Date.now();
  const retryAfterClient = createBedrockClient({
    region: "ap-northeast-1",
    maxRetries: 1,
    baseDelayMs: 0,
    getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
    async fetch() {
      retryAfterCalls++;
      if (retryAfterCalls === 1) {
        return new Response("throttled", { status: 429, headers: { "Retry-After": "0.02" } });
      }
      return Response.json({ ok: true });
    },
  });
  const retryAfterOk = await retryAfterClient.invokeModel("amazon.titan-embed-text-v2:0", { inputText: "hi" });
  assert.equal(retryAfterCalls, 2);
  assert.equal(retryAfterOk.ok, true);
  assert.ok(Date.now() - startedAt >= 15);

  const badJsonClient = createBedrockClient({
    region: "ap-northeast-1",
    getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
    async fetch() {
      return new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await assert.rejects(
    () => badJsonClient.invokeModel("amazon.titan-embed-text-v2:0", { inputText: "bad" }),
    /returned invalid JSON/,
  );

  const endlessRerankClient = createBedrockClient({
    region: "ap-northeast-1",
    getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
    async fetch() {
      return Response.json({ results: [{ index: 0, relevanceScore: 0.5 }], nextToken: "forever" });
    },
  });
  await assert.rejects(
    () => endlessRerankClient.rerank({ modelId: "amazon.rerank-v1:0", query: "q", documents: ["a"] }),
    /exceeded pagination limit \(20 pages\)/,
  );
});

test("createWorker + createBedrockAI + createBenchmarkAI run end-to-end with 512d vectors and disk caching", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "sorane-bedrock-test-"));
  try {
    const profile = resolveSemanticProfile({ profile: "bedrock-amazon", dimensions: 512 });
    const faq = {
      id: "a-b-26",
      url: "/a-b-26.html",
      kind: "faq",
      question: "転居したときの児童手当",
      answer: "児童手当は転居先に申請します。",
    };
    const office = {
      id: "contact-1",
      url: "/contacts/contact-1.html",
      kind: "contact",
      question: "児童手当の相談窓口",
      answer: "申請についてのお問い合わせ。",
      contact: { hours: "平日9:00～17:00", channels: [{ kind: "phone", number: "0312345678", label: "03-1234-5678" }] },
    };
    const office2 = {
      id: "contact-2",
      url: "/contacts/contact-2.html",
      kind: "contact",
      question: "年金窓口",
      answer: "年金の問い合わせ。",
      contact: { hours: "平日", channels: [] },
    };
    const records = [faq, office, office2];
    const vectors = new Float32Array(records.length * 512);
    // FAQ vector: cos(theta)=0.70 with query axis [1, 0, ...]
    vectors[0] = 0.7;
    vectors[1] = Math.sqrt(1 - 0.7 ** 2);
    // Office 1 vector: cos(theta)=0.60 with query axis
    vectors[512] = 0.6;
    vectors[513] = Math.sqrt(1 - 0.6 ** 2);
    // Office 2 vector: orthogonal
    vectors[1024 + 2] = 1;

    const assets = {
      "/offline.json": { index: "/index.json", related: "/related.json", vectors: "/index-512.f32" },
      "/index.json": records,
      "/related.json": buildRelatedIndex(records, normalize),
    };

    let liveFetches = 0;
    const bedrockClient = createBedrockClient({
      region: "ap-northeast-1",
      getCredentials: () => ({ accessKeyId: "AKIA1", secretAccessKey: "secret1" }),
      async fetch(url, init) {
        liveFetches++;
        const body = JSON.parse(init.body);
        if (url.endsWith("/rerank")) {
          return Response.json({
            results: body.sources.map((src, index) => ({
              index,
              relevanceScore: src.inlineDocumentSource.textDocument.text.startsWith(faq.question) ? 0.85 : 0.1,
            })),
          });
        }
        return Response.json({
          embedding: Array.from({ length: 512 }, (_, i) => Number(i === 0)),
          inputTextTokenCount: 7,
        });
      },
    });

    const bench1 = await createBenchmarkAI(tempDir, { profile, bedrockClient });
    const limitKeys = [];
    const worker = createWorker({
      semantic: profile,
      acceptQuestionResult: (_, cosine, score) => acceptsQuestionScore(cosine, score, {
        minCosine: 0.45,
        minReranker: 0.40,
        strongCosine: 0.65,
      }),
      selectContactResult: (ranked) => selectContact(ranked, { minCosine: 0.50, minMargin: 0.05 }),
      getClientIp: (request) => request.headers.get("X-Forwarded-For"),
    });
    const env = {
      ASSETS: {
        async fetch(url) {
          if (url.pathname === "/index-512.f32") return new Response(vectors.buffer);
          if (Object.hasOwn(assets, url.pathname)) return Response.json(assets[url.pathname]);
          return new Response(null, { status: 404 });
        },
      },
      AI: bench1.ai,
      SEARCH_LIMIT: {
        async limit({ key }) {
          limitKeys.push(key);
          return { success: true };
        },
      },
    };

    const searchRes = await worker.fetch(new Request("https://faq.sorane.dev/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
      body: JSON.stringify({ query: "子どもの手当の申請について教えてください。" }),
    }), env);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.retrieval, "semantic");
    assert.deepEqual(searchJson.results.map(({ url }) => url), [faq.url]);
    assert.deepEqual(limitKeys, ["198.51.100.10"]);
    assert.equal(liveFetches, 2);

    const routeRes = await worker.fetch(new Request("https://faq.sorane.dev/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "2001:db8:10:20::1" },
      body: JSON.stringify({ query: "手紙の相談先を教えて", mode: "contact-routing" }),
    }), env);
    assert.equal(routeRes.status, 200);
    const routeJson = await routeRes.json();
    assert.equal(routeJson.routing, "matched");
    assert.deepEqual(routeJson.results.map(({ url }) => url), [office.url]);
    assert.deepEqual(limitKeys, ["198.51.100.10", "2001:db8:10:20::/64"]);
    assert.equal(liveFetches, 3);
    assert.equal(bench1.usage.requests, 3);
    assert.equal(bench1.usage.inputTokens, 14);
    assert.equal(bench1.usage.rerankQueries, 1);

    // Direct rankContacts check with 512d vectors
    const rankedContacts = rankContacts([office, office2].map((r, i) => ({ ...r, order: i + 1 })), normalizeVector(
      Array.from({ length: 512 }, (_, i) => Number(i === 0)),
      512,
    ), vectors, 512);
    assert.equal(rankedContacts[0].record.id, "contact-1");

    // Second createBenchmarkAI run with same cache must issue 0 live Bedrock fetches
    const bench2 = await createBenchmarkAI(tempDir, { profile, bedrockClient });
    const worker2 = createWorker({
      semantic: profile,
      acceptQuestionResult: (_, cosine, score) => acceptsQuestionScore(cosine, score, {
        minCosine: 0.45,
        minReranker: 0.40,
        strongCosine: 0.65,
      }),
    });
    const env2 = { ...env, AI: bench2.ai };
    const cachedRes = await worker2.fetch(new Request("https://faq.sorane.dev/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "子どもの手当の申請について教えてください。" }),
    }), env2);
    assert.equal(cachedRes.status, 200);
    assert.deepEqual((await cachedRes.json()).results.map(({ url }) => url), [faq.url]);
    assert.equal(liveFetches, 3);
    assert.equal(bench2.usage.requests, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("parseSemanticCliArgs and resolveVectorsPath isolate Bedrock vector paths cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sorane-paths-"));
  try {
    const cf = parseSemanticCliArgs(["tune", dir, "policy.json", "report.json"], {});
    assert.equal(isDefaultCloudflareProfile(cf.profile), true);
    assert.deepEqual(cf.positional, ["tune", dir, "policy.json", "report.json"]);

    const aws = parseSemanticCliArgs([
      "tune", dir, "policy.json", "report.json",
      "--profile", "bedrock-amazon", "--dimensions=512", "--region", "ap-northeast-1", "--tune",
    ], {});
    assert.equal(isDefaultCloudflareProfile(aws.profile), false);
    assert.equal(aws.profile.embeddingModel, "amazon.titan-embed-text-v2:0");
    assert.equal(aws.profile.dimensions, 512);
    assert.equal(aws.region, "ap-northeast-1");
    assert.equal(aws.tune, true);

    const files = {
      index: "/data/search-abc123.json",
      vectors: "/data/vectors-abc123-def456.f32",
    };
    const cfVec = resolveVectorsPath(dir, files, cf.profile, undefined, { forWrite: true });
    assert.equal(cfVec, join(dir, "vectors-abc123-def456.f32"));

    const awsVec = resolveVectorsPath(dir, files, aws.profile, undefined, { forWrite: true });
    assert.notEqual(awsVec, cfVec);
    assert.match(awsVec, /vectors-abc123-bedrock-amazon-[0-9a-f]{8}-512\.f32$/);

    const customVec = resolveVectorsPath(dir, files, aws.profile, "/tmp/custom.f32");
    assert.equal(customVec, "/tmp/custom.f32");

    assert.throws(() => parseSemanticCliArgs(["--profile", "bedrock-amazon", "--dimensions", "384"], {}), /Unsupported dimensions/);
    assert.throws(() => parseSemanticCliArgs(["--min-cosine", "abc"], {}), /Invalid numeric value/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
