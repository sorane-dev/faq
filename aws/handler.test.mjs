import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createDevServer, nodeRequestToApiGatewayEvent } from "./dev-server.mjs";
import { createLambdaHandler, createStreamingHandler, eventToRequest } from "./handler.mjs";
import { packageAwsLambda } from "./package.mjs";
import { contentTypeForPath, isBinaryContentType } from "./static-assets.mjs";
import { buildRelatedIndex } from "../static/related-search.mjs";
import { normalize, prepareIndex } from "../static/search.mjs";

const REPO_TEMPLATE_PATH = path.resolve(path.dirname(new URL(import.meta.url).pathname), "template.yaml");

function makeNormalizedVector(weights) {
  const vec = new Float32Array(256);
  let normSq = 0;
  for (const [idx, value] of Object.entries(weights)) {
    const i = Number(idx);
    vec[i] = value;
    normSq += value * value;
  }
  const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
  for (const idx of Object.keys(weights)) {
    vec[Number(idx)] *= invNorm;
  }
  return vec;
}

function createFixtureDist({ includeVectors = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "faq-aws-fixture-"));
  const distDir = path.join(root, "dist");
  fs.mkdirSync(path.join(distDir, "static"), { recursive: true });
  fs.mkdirSync(path.join(distDir, "labs"), { recursive: true });
  fs.mkdirSync(path.join(distDir, "contacts"), { recursive: true });

  fs.writeFileSync(
    path.join(distDir, "_headers"),
    [
      "/*",
      "  Permissions-Policy: camera=(), microphone=()",
      "  X-Content-Type-Options: nosniff",
      "  Referrer-Policy: strict-origin-when-cross-origin",
      "",
      "/",
      "  ! Permissions-Policy",
      "  Cache-Control: public, max-age=300",
      "",
      "/index.html",
      "  ! Permissions-Policy",
      "  Cache-Control: public, max-age=300",
      "",
      "/labs/qa.html",
      "  ! Permissions-Policy",
      "  X-Robots-Tag: noindex, nofollow",
      "",
      "/static/*",
      "  Cache-Control: public, max-age=31536000, immutable",
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(distDir, "_redirects"),
    [
      "/ /index.html 200",
      "/alias-home /index.html 200",
      "/old-faq /a-b-26.html 301",
      "/contact /contacts/p-20.html#form 301",
      "/legacy/* /contacts/:splat 302",
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>FAQ Home</title>", "utf8");
  fs.writeFileSync(path.join(distDir, "404.html"), "<!doctype html><title>Not Found</title>", "utf8");
  fs.writeFileSync(path.join(distDir, "a-b-26.html"), "<!doctype html><title>FAQ Item</title>", "utf8");
  fs.writeFileSync(path.join(distDir, "labs/qa.html"), "<!doctype html><title>QA Lab</title>", "utf8");
  fs.writeFileSync(path.join(distDir, "contacts/p-20.html"), "<!doctype html><title>Contact</title>", "utf8");

  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe, 0x80,
  ]);
  fs.writeFileSync(path.join(distDir, "static/icon.png"), pngBytes);

  const records = [
    {
      id: "faq-1",
      kind: "faq",
      sourceRole: "original",
      question: "住民票の写しをコンビニで取得する方法",
      answer: "マイナンバーカードを利用してマルチコピー機から取得できます。",
      keywords: "住民票 コンビニ",
      href: "/a-b-26.html",
    },
    {
      id: "faq-2",
      kind: "faq",
      sourceRole: "original",
      question: "市外へ転出するときの手続き",
      answer: "引っ越しの14日前から市民課で手続きできます。",
      keywords: "転出 市民課",
      href: "/a-b-26.html",
    },
    {
      id: "contact-1",
      kind: "contact",
      question: "市民課 住民票・転出窓口",
      answer: "住民票の写し・転入転出届・印鑑登録",
      keywords: "住民票 窓口 市民課",
      href: "/contacts/p-20.html",
    },
  ];

  fs.writeFileSync(path.join(distDir, "static/offline-index.json"), JSON.stringify(records), "utf8");
  const related = buildRelatedIndex(prepareIndex(records), normalize);
  fs.writeFileSync(path.join(distDir, "static/offline-related.json"), JSON.stringify(related), "utf8");

  const vectorPath = "/static/offline-vectors-bedrock-amazon-256.f32";
  if (includeVectors) {
    const vectors = new Float32Array(records.length * 256);
    vectors.set(makeNormalizedVector({ 0: 1 }), 0);
    vectors.set(makeNormalizedVector({ 1: 1 }), 256);
    vectors.set(makeNormalizedVector({ 2: 1 }), 512);
    fs.writeFileSync(path.join(distDir, vectorPath.slice(1)), Buffer.from(vectors.buffer));
  }

  fs.writeFileSync(
    path.join(distDir, "offline.json"),
    JSON.stringify({
      index: "/static/offline-index.json",
      related: "/static/offline-related.json",
      vectors: vectorPath,
      semantic: {
        profile: "bedrock-amazon",
        embeddingModel: "amazon.titan-embed-text-v2:0",
        dimensions: 256,
      },
    }),
    "utf8",
  );

  return { root, distDir, pngBytes };
}

function makeMockBedrockFetch(queryVecFn) {
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: init.body ? String(init.body) : "" });
    if (String(url).includes("/logging/modelinvocations")) {
      return Response.json({ loggingConfig: { textDataDeliveryEnabled: false } });
    }
    const parsed = init.body ? JSON.parse(String(init.body)) : {};

    if (String(url).includes("/invoke")) {
      const vec = queryVecFn(parsed.inputText ?? "");
      return new Response(
        JSON.stringify({
          embedding: Array.from(vec),
          inputTextTokenCount: 6,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (String(url).includes("/rerank")) {
      const sources = parsed.sources ?? [];
      const results = sources.map((source, index) => {
        const text = source?.inlineDocumentSource?.textDocument?.text ?? "";
        const score = text.includes("コンビニ") ? 0.92 : 0.14;
        return { index, relevanceScore: score };
      });
      return new Response(
        JSON.stringify({ results }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response("Not Found", { status: 404 });
  };
  return { calls, mockFetch };
}

function getHeader(result, name) {
  const lower = name.toLowerCase();
  if (result.headers) {
    for (const [key, value] of Object.entries(result.headers)) {
      if (key.toLowerCase() === lower) return value;
    }
  }
  const multi = result.multiValueHeaders;
  if (multi) {
    for (const [key, values] of Object.entries(multi)) {
      if (key.toLowerCase() === lower) return Array.isArray(values) ? values[0] : values;
    }
  }
  return undefined;
}

function v1Event({
  method = "GET",
  path: reqPath = "/",
  headers = {},
  sourceIp = "203.0.113.10",
  body = null,
  isBase64Encoded = false,
} = {}) {
  const serialized = body === null ? null : typeof body === "string" ? body : JSON.stringify(body);
  return {
    httpMethod: method,
    path: reqPath,
    headers: { host: "faq.sorane.dev", "x-forwarded-proto": "https", ...headers },
    requestContext: {
      domainName: "faq.sorane.dev",
      identity: { sourceIp },
    },
    body: serialized === null ? null : isBase64Encoded ? Buffer.from(serialized, "utf8").toString("base64") : serialized,
    isBase64Encoded: Boolean(serialized !== null && isBase64Encoded),
  };
}

function v2Event({ method = "GET", rawPath = "/", headers = {}, sourceIp = "203.0.113.10", body = null } = {}) {
  return {
    version: "2.0",
    rawPath,
    rawQueryString: "",
    headers: { host: "faq.sorane.dev", "x-forwarded-proto": "https", ...headers },
    requestContext: {
      domainName: "faq.sorane.dev",
      http: {
        method,
        path: rawPath,
        sourceIp,
      },
    },
    body: body === null ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    isBase64Encoded: false,
  };
}

test("static asset delivery enforces _headers overrides, _redirects, security checks, ETag/304, HEAD, and binary encoding", async (t) => {
  const { root, distDir, pngBytes } = createFixtureDist();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const lambda = createLambdaHandler({
    assetsDir: distDir,
    env: { FAQ_DISABLE_AI: "true" },
  });

  const home = await lambda(v1Event({ path: "/" }));
  assert.equal(home.statusCode, 200);
  assert.equal(home.isBase64Encoded, false);
  assert.match(home.body, /FAQ Home/);
  assert.equal(getHeader(home, "permissions-policy"), undefined);
  assert.equal(getHeader(home, "cache-control"), "public, max-age=300");
  assert.equal(getHeader(home, "x-content-type-options"), "nosniff");

  const indexExplicit = await lambda(v1Event({ path: "/index.html" }));
  assert.equal(indexExplicit.statusCode, 200);
  assert.equal(getHeader(indexExplicit, "permissions-policy"), undefined);

  const lab = await lambda(v1Event({ path: "/labs/qa.html" }));
  assert.equal(lab.statusCode, 200);
  assert.equal(getHeader(lab, "permissions-policy"), undefined);
  assert.equal(getHeader(lab, "x-robots-tag"), "noindex, nofollow");

  const item = await lambda(v1Event({ path: "/a-b-26.html" }));
  assert.equal(item.statusCode, 200);
  assert.equal(getHeader(item, "permissions-policy"), "camera=(), microphone=()");
  const etag = getHeader(item, "etag");
  assert.ok(etag);

  const notModified = await lambda(v1Event({ path: "/a-b-26.html", headers: { "if-none-match": etag } }));
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body, "");

  const head = await lambda(v1Event({ method: "HEAD", path: "/a-b-26.html" }));
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, "");
  assert.equal(getHeader(head, "etag"), etag);

  const methodNotAllowed = await lambda(v1Event({ method: "POST", path: "/a-b-26.html" }));
  assert.equal(methodNotAllowed.statusCode, 405);
  assert.equal(getHeader(methodNotAllowed, "allow"), "GET, HEAD");
  assert.equal(methodNotAllowed.isBase64Encoded, false);
  assert.equal(methodNotAllowed.body, "");

  const rewrite = await lambda(v1Event({ path: "/alias-home" }));
  assert.equal(rewrite.statusCode, 200);
  assert.match(rewrite.body, /FAQ Home/);

  const redirFaq = await lambda(v1Event({ path: "/old-faq" }));
  assert.equal(redirFaq.statusCode, 301);
  assert.equal(redirFaq.isBase64Encoded, false);
  assert.equal(redirFaq.body, "");
  assert.ok(String(getHeader(redirFaq, "location")).endsWith("/a-b-26.html"));

  const redirContact = await lambda(v1Event({ path: "/contact" }));
  assert.equal(redirContact.statusCode, 301);
  assert.equal(redirContact.isBase64Encoded, false);
  assert.equal(redirContact.body, "");
  assert.ok(String(getHeader(redirContact, "location")).endsWith("/contacts/p-20.html#form"));

  const redirSplat = await lambda(v1Event({ path: "/legacy/p-20.html" }));
  assert.equal(redirSplat.statusCode, 302);
  assert.equal(redirSplat.isBase64Encoded, false);
  assert.equal(redirSplat.body, "");
  assert.ok(String(getHeader(redirSplat, "location")).endsWith("/contacts/p-20.html"));

  for (const blockedPath of ["/_headers", "/_redirects", "/../handler.mjs", "/static/%2e%2e/%2e%2e/worker.mjs"]) {
    const blocked = await lambda(v1Event({ path: blockedPath }));
    assert.equal(blocked.statusCode, 404, `Expected 404 for ${blockedPath}`);
    assert.match(blocked.body, /Not Found/);
  }

  const png = await lambda(v1Event({ path: "/static/icon.png" }));
  assert.equal(png.statusCode, 200);
  assert.equal(png.isBase64Encoded, true);
  assert.equal(getHeader(png, "cache-control"), "public, max-age=31536000, immutable");
  assert.deepEqual(Buffer.from(png.body, "base64"), pngBytes);

  const safeReq = eventToRequest({
    httpMethod: "GET",
    path: "/a-b-26.html",
    headers: { host: "bad host/path" },
    requestContext: { domainName: "faq.sorane.dev" },
  });
  assert.equal(safeReq.request.url, "https://faq.sorane.dev/a-b-26.html");

  for (const [ext, expectedMime, expectedBinary] of [
    ["/hero.webp", "image/webp", true],
    ["/report.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", true],
    ["/sqlite.wasm", "application/wasm", true],
    ["/app.js.map", "application/json; charset=utf-8", false],
  ]) {
    const mime = contentTypeForPath(ext);
    assert.equal(mime, expectedMime);
    assert.equal(isBinaryContentType(mime), expectedBinary);
  }
});

test("/api/search works across API Gateway REST v1 and HTTP v2 with Bedrock SigV4, origin checks, threshold overrides, and IPv6 /64 rate limiting", async (t) => {
  const { root, distDir } = createFixtureDist();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { calls, mockFetch } = makeMockBedrockFetch((text) => {
    if (text.includes("窓口")) {
      return makeNormalizedVector({ 2: 0.85, 0: 0.52 });
    }
    return makeNormalizedVector({ 0: 1 });
  });

  const baseEnv = {
    AWS_REGION: "ap-northeast-1",
    AWS_ACCESS_KEY_ID: "AKIATESTKEY",
    AWS_SECRET_ACCESS_KEY: "testsecretkey",
    FAQ_AI_PROFILE: "bedrock-amazon",
    FAQ_EMBEDDING_MODEL: "amazon.titan-embed-text-v2:0",
    FAQ_RERANKER_MODEL: "amazon.rerank-v1:0",
    FAQ_EMBEDDING_DIMENSIONS: "256",
    FAQ_LAMBDA_RATE_LIMIT: "2",
    FAQ_LAMBDA_RATE_WINDOW_SEC: "60",
  };

  const lambda = createLambdaHandler({
    assetsDir: distDir,
    env: baseEnv,
    fetch: mockFetch,
  });

  const semanticQuery = "住民票を夜間に受け取りたいのですが、どうすればよいですか？";

  const searchV1 = await lambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "2001:db8:1234:5678::1",
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
        "sec-fetch-site": "same-origin",
      },
      body: { query: semanticQuery },
      isBase64Encoded: true,
    }),
  );
  assert.equal(searchV1.statusCode, 200);
  const bodyV1 = JSON.parse(searchV1.body);
  assert.equal(bodyV1.retrieval, "semantic");
  assert.equal(bodyV1.results[0].question, "住民票の写しをコンビニで取得する方法");
  assert.ok(
    calls.some(
      (call) =>
        call.url.includes("/invoke") && call.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "),
    ),
  );
  assert.ok(
    calls.some(
      (call) =>
        call.url.includes("/rerank") && call.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "),
    ),
  );

  const searchV2 = await lambda(
    v2Event({
      method: "POST",
      rawPath: "/api/search",
      sourceIp: "2001:db8:1234:5678::2",
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
        "sec-fetch-site": "same-origin",
      },
      body: { query: semanticQuery },
    }),
  );
  assert.equal(searchV2.statusCode, 200);
  const bodyV2 = JSON.parse(searchV2.body);
  assert.equal(bodyV2.retrieval, "semantic");
  assert.equal(bodyV2.results[0].question, "住民票の写しをコンビニで取得する方法");

  const rateLimitedSamePrefix = await lambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "2001:db8:1234:5678::beef",
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
        "sec-fetch-site": "same-origin",
      },
      body: { query: "コンビニで住民票" },
    }),
  );
  assert.equal(rateLimitedSamePrefix.statusCode, 429);

  const differentPrefix = await lambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "2001:db8:1234:9999::1",
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
        "sec-fetch-site": "same-origin",
      },
      body: { query: "コンビニで住民票" },
    }),
  );
  assert.equal(differentPrefix.statusCode, 200);

  const crossOrigin = await lambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "198.51.100.5",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      body: { query: "住民票" },
    }),
  );
  assert.equal(crossOrigin.statusCode, 403);

  const strictQuestionLambda = createLambdaHandler({
    assetsDir: distDir,
    env: {
      ...baseEnv,
      FAQ_QUESTION_MIN_COSINE: "1.1",
      FAQ_QUESTION_MIN_RERANKER: "0.95",
      FAQ_QUESTION_STRONG_COSINE: "1.1",
    },
    fetch: mockFetch,
  });
  const strictQuestion = await strictQuestionLambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "198.51.100.19",
      headers: { "content-type": "application/json", origin: "https://faq.sorane.dev" },
      body: { query: semanticQuery },
    }),
  );
  assert.equal(strictQuestion.statusCode, 200);
  assert.deepEqual(JSON.parse(strictQuestion.body).results, []);

  const strictContactLambda = createLambdaHandler({
    assetsDir: distDir,
    env: {
      ...baseEnv,
      FAQ_CONTACT_MIN_COSINE: "0.95",
      FAQ_CONTACT_MIN_MARGIN: "0.50",
    },
    fetch: mockFetch,
  });
  const strictContact = await strictContactLambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "198.51.100.20",
      headers: { "content-type": "application/json", origin: "https://faq.sorane.dev" },
      body: { query: "窓口案内", mode: "contact-routing" },
    }),
  );
  assert.equal(strictContact.statusCode, 200);
  assert.equal(JSON.parse(strictContact.body).routing, "no-match");
  assert.deepEqual(JSON.parse(strictContact.body).results, []);

  const relaxedContactLambda = createLambdaHandler({
    assetsDir: distDir,
    env: {
      ...baseEnv,
      FAQ_CONTACT_MIN_COSINE: "0.50",
      FAQ_CONTACT_MIN_MARGIN: "0.05",
    },
    fetch: mockFetch,
  });
  const relaxedContact = await relaxedContactLambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      sourceIp: "198.51.100.21",
      headers: { "content-type": "application/json", origin: "https://faq.sorane.dev" },
      body: { query: "窓口案内", mode: "contact-routing" },
    }),
  );
  assert.equal(relaxedContact.statusCode, 200);
  assert.equal(JSON.parse(relaxedContact.body).routing, "matched");
  assert.equal(JSON.parse(relaxedContact.body).results[0].question, "市民課 住民票・転出窓口");
});

test("packageAwsLambda stages a standalone ESM bundle whose dynamic import serves / and /api/search", async (t) => {
  const { root, distDir } = createFixtureDist({ includeVectors: true });
  const buildDir = path.join(root, "build");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const summary = packageAwsLambda({ distDir, outDir: buildDir });
  assert.equal(summary.missingVectors, false);
  assert.equal(summary.overZipLimit, false);
  assert.deepEqual(summary.semantic, {
    profile: "bedrock-amazon",
    embeddingModel: "amazon.titan-embed-text-v2:0",
    dimensions: 256,
  });
  assert.ok(summary.fileCount > 10);
  assert.ok(summary.totalBytes > 0);

  const pkg = JSON.parse(fs.readFileSync(path.join(buildDir, "package.json"), "utf8"));
  assert.equal(pkg.type, "module");
  assert.equal(fs.existsSync(path.join(buildDir, "static/search.mjs")), true);
  assert.equal(fs.existsSync(path.join(buildDir, "static/webmcp.mjs")), false);
  assert.equal(fs.existsSync(path.join(buildDir, "static/ai-answer.mjs")), false);
  assert.equal(fs.existsSync(path.join(buildDir, "static/offline-data.mjs")), true);

  const stagedSearch = fs.readFileSync(path.join(buildDir, "static/search.mjs"), "utf8");
  assert.equal(stagedSearch.includes("@sorane/"), false);
  assert.equal(stagedSearch.includes("node:"), false);
  assert.equal(stagedSearch.includes("../../packages/"), false);
  assert.equal(stagedSearch.includes("./webmcp.mjs"), false);
  assert.equal(stagedSearch.includes("./ai-answer.mjs"), false);

  const stagedMod = await import(`${pathToFileURL(path.join(buildDir, "aws/handler.mjs")).href}?v=${Date.now()}`);
  const { mockFetch } = makeMockBedrockFetch(() => makeNormalizedVector({ 0: 1 }));
  const stagedLambda = stagedMod.createLambdaHandler({
    env: {
      AWS_REGION: "ap-northeast-1",
      AWS_ACCESS_KEY_ID: "AKIATESTKEY",
      AWS_SECRET_ACCESS_KEY: "testsecretkey",
      FAQ_AI_PROFILE: "bedrock-amazon",
      FAQ_EMBEDDING_MODEL: "amazon.titan-embed-text-v2:0",
      FAQ_RERANKER_MODEL: "amazon.rerank-v1:0",
      FAQ_EMBEDDING_DIMENSIONS: "256",
    },
    fetch: mockFetch,
  });

  const home = await stagedLambda(v1Event({ path: "/" }));
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /FAQ Home/);

  const search = await stagedLambda(
    v1Event({
      method: "POST",
      path: "/api/search",
      headers: { "content-type": "application/json", origin: "https://faq.sorane.dev" },
      body: { query: "コンビニで住民票" },
    }),
  );
  assert.equal(search.statusCode, 200);
  assert.equal(JSON.parse(search.body).results[0].question, "住民票の写しをコンビニで取得する方法");

  const { root: noVecRoot, distDir: noVecDist } = createFixtureDist({ includeVectors: false });
  const noVecBuild = path.join(noVecRoot, "build");
  t.after(() => fs.rmSync(noVecRoot, { recursive: true, force: true }));
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const missingSummary = packageAwsLambda({ distDir: noVecDist, outDir: noVecBuild });
    assert.equal(missingSummary.missingVectors, true);
    assert.ok(warnings.some((line) => line.includes("vectors")));
  } finally {
    console.warn = origWarn;
  }

  fs.rmSync(path.join(noVecDist, "static/offline-index.json"));
  assert.throws(
    () => packageAwsLambda({ distDir: noVecDist, outDir: path.join(noVecRoot, "build-missing-idx") }),
    /missing offline\.json index asset/,
  );
});

test("dev-server converts HTTP requests into API Gateway v1 events with repeated headers and serves responses", async (t) => {
  const { root, distDir } = createFixtureDist();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const event = nodeRequestToApiGatewayEvent({
    method: "GET",
    url: "/?q=abc&q=def",
    rawHeaders: ["Host", "127.0.0.1:4187", "X-Custom", "one", "x-custom", "two"],
    socket: { remoteAddress: "::ffff:127.0.0.1" },
  });
  assert.deepEqual(event.multiValueHeaders["x-custom"], ["one", "two"]);
  assert.deepEqual(event.multiValueHeaders["x-forwarded-proto"], ["http"]);
  assert.deepEqual(event.multiValueQueryStringParameters, { q: ["abc", "def"] });
  assert.equal(event.requestContext.identity.sourceIp, "127.0.0.1");

  const server = createDevServer({ distDir, host: "127.0.0.1", port: 0, noAi: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const homeRes = await fetch(`${baseUrl}/`);
  assert.equal(homeRes.status, 200);
  assert.match(await homeRes.text(), /FAQ Home/);

  const searchKeywordFallback = await fetch(`${baseUrl}/api/search`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ query: "住民票" }),
  });
  assert.equal(searchKeywordFallback.status, 200);
  const keywordJson = await searchKeywordFallback.json();
  assert.equal(keywordJson.results[0].question, "住民票の写しをコンビニで取得する方法");

  const searchContactUnavailable = await fetch(`${baseUrl}/api/search`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ query: "夜の窓口案内", mode: "contact-routing" }),
  });
  assert.equal(searchContactUnavailable.status, 200);
  assert.deepEqual(await searchContactUnavailable.json(), { routing: "unavailable", results: [] });

  const oversizedRes = await fetch(`${baseUrl}/api/search`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ query: "x".repeat(1024 * 1024 + 64) }),
  });
  assert.equal(oversizedRes.status, 413);

  const { calls: cliCalls, mockFetch: cliBedrockFetch } = makeMockBedrockFetch(() => makeNormalizedVector({ 0: 1 }));
  let exportedCount = 0;
  const ssoServer = createDevServer({
    distDir,
    host: "127.0.0.1",
    port: 0,
    noAi: false,
    env: {
      AWS_REGION: "ap-northeast-1",
      FAQ_AI_PROFILE: "bedrock-amazon",
      FAQ_EMBEDDING_DIMENSIONS: "256",
    },
    fetch: cliBedrockFetch,
    async execFile(cmd, args) {
      exportedCount++;
      assert.equal(cmd, "aws");
      assert.deepEqual(args, ["configure", "export-credentials", "--format", "process"]);
      return {
        stdout: JSON.stringify({
          AccessKeyId: "AKIASSONODE",
          SecretAccessKey: "ssosecret",
          SessionToken: "ssotoken",
        }),
      };
    },
  });
  assert.match(ssoServer.aiStatus, /^bedrock ap-northeast-1 /);
  await new Promise((resolve) => ssoServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => ssoServer.close(resolve)));

  const ssoPort = ssoServer.address().port;
  const ssoOrigin = `http://127.0.0.1:${ssoPort}`;
  const ssoRes = await fetch(`${ssoOrigin}/api/search`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ssoOrigin },
    body: JSON.stringify({ query: "住民票を夜間に受け取りたいのですが、どうすればよいですか？" }),
  });
  assert.equal(ssoRes.status, 200);
  const ssoJson = await ssoRes.json();
  assert.equal(ssoJson.retrieval, "semantic");
  assert.equal(exportedCount, 1);
  assert.ok(cliCalls.some((call) => call.headers.get("x-amz-security-token") === "ssotoken"));
});

test("SAM template defines ISMAP/ap-northeast-1 constraints, WAF rate limiting, and valid Lambda env vars", () => {
  const yaml = fs.readFileSync(REPO_TEMPLATE_PATH, "utf8");
  assert.match(yaml, /Transform:\s*AWS::Serverless-2016-10-31/);
  assert.match(yaml, /Architectures:\s*\n\s*-\s*arm64/);
  assert.match(yaml, /EndpointConfiguration:\s*\n\s*Type:\s*REGIONAL/);
  assert.equal((yaml.match(/ResponseTransferMode: RESPONSE_STREAM/g) ?? []).length, 2);
  assert.match(yaml, /Handler: aws\/handler\.streamingHandler/);
  assert.equal(yaml.includes("*/*"), false);
  assert.match(yaml, /DataTraceEnabled:\s*false/);
  assert.match(yaml, /bedrock:InvokeModel[\s\S]*aws:RequestedRegion:\s*ap-northeast-1/);
  assert.match(yaml, /bedrock:Rerank[\s\S]*aws:RequestedRegion:\s*ap-northeast-1/);
  assert.match(yaml, /EvaluationWindowSec:\s*60/);
  assert.match(yaml, /SearchString:\s*\/api\/search/);
  assert.match(yaml, /FaqWebAclAssociation:[\s\S]*Stage:\s*!Ref FaqApi\.Stage/);
  assert.match(yaml, /BedrockTimeoutMs:[\s\S]*Default:\s*2500/);
  assert.match(yaml, /FAQ_BEDROCK_TIMEOUT_MS:\s*!Ref BedrockTimeoutMs/);
  assert.doesNotMatch(yaml, /^\s{8,}AWS_REGION:/m);
});

test("production streaming path returns the full oversized asset with response headers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "faq-large-stream-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.alloc(11 * 1024 * 1024, 0x61);
  fs.writeFileSync(path.join(dir, "data.f32"), payload);
  const streamed = createStreamingHandler({
    streamifyResponse: (callback) => callback,
    HttpResponseStream: { from: (output, metadata) => Object.assign(output, { metadata }) },
  }, { assetsDir: dir, env: { FAQ_DISABLE_AI: "true" } });
  const chunks = [];
  const output = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  await streamed(v1Event({ path: "/data.f32" }), output);
  assert.deepEqual(Buffer.concat(chunks), payload);
  assert.equal(output.metadata.statusCode, 200);
  assert.equal(output.metadata.headers["content-length"], String(payload.length));
});

test("logging guard fails closed by default before sending search text to Bedrock", async (t) => {
  const { root, distDir } = createFixtureDist();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseEnv = {
    AWS_REGION: "ap-northeast-1", AWS_ACCESS_KEY_ID: "AKIATESTKEY", AWS_SECRET_ACCESS_KEY: "testsecretkey",
    FAQ_AWS_ALLOWED_REGIONS: "ap-northeast-1",
  };
  const { calls, mockFetch } = makeMockBedrockFetch(() => makeNormalizedVector({ 0: 1 }));
  const query = "住民票を夜間に受け取りたいのですが、どうすればよいですか？";

  for (const scenario of [
    { name: "default env with logging enabled", env: baseEnv, response: () => Response.json({ loggingConfig: { textDataDeliveryEnabled: true } }), expectChecked: true, expectCalls: 0, expectSemantic: false },
    { name: "default env with logging check error", env: baseEnv, response: () => new Response("denied", { status: 403 }), expectChecked: true, expectCalls: 0, expectSemantic: false },
    { name: "default env with logging check 500", env: baseEnv, response: () => new Response("error", { status: 500 }), expectChecked: true, expectCalls: 0, expectSemantic: false },
    { name: "default env with logging disabled", env: baseEnv, response: () => Response.json({ loggingConfig: { textDataDeliveryEnabled: false } }), expectChecked: true, expectCalls: 2, expectSemantic: true },
    { name: "explicit false opt-out", env: { ...baseEnv, FAQ_REQUIRE_NO_BEDROCK_LOGGING: "false" }, response: () => { throw new Error("should skip logging check"); }, expectChecked: false, expectCalls: 2, expectSemantic: true },
  ]) {
    calls.length = 0;
    let checked = false;
    const lambda = createLambdaHandler({
      assetsDir: distDir, env: scenario.env,
      async fetch(url, init) {
        if (new URL(url).pathname !== "/logging/modelinvocations") {
          assert.equal(checked, scenario.expectChecked, scenario.name);
          return mockFetch(url, init);
        }
        assert.equal(init.method, "GET", scenario.name);
        assert.equal(init.body, undefined, scenario.name);
        assert.match(new Headers(init.headers).get("authorization"), /^AWS4-HMAC-SHA256 /, scenario.name);
        checked = true;
        return scenario.response();
      },
    });
    const result = await lambda(v1Event({
      method: "POST", path: "/api/search", headers: { "content-type": "application/json" }, body: { query },
    }));
    assert.equal(checked, scenario.expectChecked, scenario.name);
    assert.equal(result.statusCode, 200, scenario.name);
    assert.equal(calls.length, scenario.expectCalls, scenario.name);
    assert.equal(JSON.parse(result.body).retrieval, scenario.expectSemantic ? "semantic" : undefined, scenario.name);
  }
});

test("aws Dockerfile and dockerignore enforce multi-stage digest-pinned non-root packaging", () => {
  const faqRoot = path.resolve(path.dirname(REPO_TEMPLATE_PATH), "..");
  const dockerfile = fs.readFileSync(path.join(faqRoot, "aws", "Dockerfile"), "utf8");
  assert.match(dockerfile, /^FROM public\.ecr\.aws\/lambda\/nodejs:24-arm64@sha256:[a-f0-9]{64} AS stage$/m);
  assert.match(dockerfile, /^FROM public\.ecr\.aws\/lambda\/nodejs:24-arm64@sha256:[a-f0-9]{64}$/m);
  assert.match(dockerfile, /^USER 10001:10001$/m);
  assert.equal(/^COPY \. /m.test(dockerfile), false);
  for (const runtimeFile of [
    "package.json",
    "aws/handler.mjs",
    "aws/static-assets.mjs",
    "worker.mjs",
    "semantic.mjs",
    "bedrock.mjs",
    "question-relevance/policy.mjs",
    "contact-routing/rank.mjs",
    "static/search.mjs",
    "static/related-search.mjs",
    "static/offline-data.mjs",
    "static/local-ai.mjs",
    "dist",
  ]) {
    assert.equal(dockerfile.includes(runtimeFile), true, `Expected Dockerfile to copy ${runtimeFile}`);
  }
  for (const ignorePath of [
    path.join(faqRoot, ".dockerignore"),
    path.join(faqRoot, "aws", "Dockerfile.dockerignore"),
  ]) {
    const content = fs.readFileSync(ignorePath, "utf8");
    assert.match(content, /^\.git$/m);
    assert.match(content, /^\.env$/m);
    assert.match(content, /^\.env\.\*$/m);
    assert.match(content, /^node_modules$/m);
    assert.match(content, /^\*\*\/\*\.test\.mjs$/m);
  }
});

test("createLambdaHandler emits privacy-safe structured logs and honors FAQ_LOG_LEVEL=silent", async (t) => {
  const { root, distDir } = createFixtureDist({ includeVectors: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = [];
  const piiQuery = "極秘個人情報_BEDROCK_SENTINEL_12345";
  const clientIp = "198.51.100.42";
  const { mockFetch } = makeMockBedrockFetch(() => makeNormalizedVector({ 0: 1 }));
  const lambda = createLambdaHandler({
    assetsDir: distDir,
    env: {
      AWS_REGION: "ap-northeast-1",
      AWS_ACCESS_KEY_ID: "AKIATESTKEY",
      AWS_SECRET_ACCESS_KEY: "testsecretkey",
      FAQ_AI_PROFILE: "bedrock-amazon",
      FAQ_EMBEDDING_DIMENSIONS: "256",
    },
    fetch: mockFetch,
    logger: (entry) => logs.push(entry),
  });
  const res = await lambda(v1Event({
    method: "POST",
    path: "/api/search",
    headers: { "content-type": "application/json" },
    body: { query: piiQuery },
    sourceIp: clientIp,
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, "api.search");
  assert.equal(logs[0].provider, "bedrock");
  assert.equal(logs[0].profile, "bedrock-amazon");
  assert.equal(logs[0].queryLength, piiQuery.length);
  assert.equal(typeof logs[0].latencyMs, "number");
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes(piiQuery), false);
  assert.equal(serialized.includes("BEDROCK_SENTINEL"), false);
  assert.equal(serialized.includes(clientIp), false);

  const silentLogs = [];
  const origLog = console.log;
  console.log = (...args) => silentLogs.push(args.join(" "));
  try {
    const silentLambda = createLambdaHandler({
      assetsDir: distDir,
      env: { FAQ_DISABLE_AI: "true", FAQ_LOG_LEVEL: "silent" },
    });
    const silentRes = await silentLambda(v1Event({
      method: "POST",
      path: "/api/search",
      headers: { "content-type": "application/json" },
      body: { query: "住民票" },
    }));
    assert.equal(silentRes.statusCode, 200);
    assert.equal(silentLogs.length, 0);
  } finally {
    console.log = origLog;
  }
});
