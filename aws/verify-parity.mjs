#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDevServer } from "./dev-server.mjs";
import { packageAwsLambda } from "./package.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAQ_DIR = path.resolve(HERE, "..");

function createSyntheticCollection() {
  return {
    checkedAt: "2026-12-15T00:00:00.000Z",
    govbot: {
      source: "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq",
      workbook: "https://www.soumu.go.jp/main_content/001102261.xlsx",
      date: "2026-12-02",
      sha256: "0".repeat(64),
      entries: [
        {
          id: "A-b-26",
          topic: "子育て",
          question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。",
          answer: "転入先の市区町村で申請手続を行ってください。転出予定日の翌日から15日以内に手続きが必要です。",
        },
        {
          id: "C-e-2",
          topic: "医療保険",
          question: "高額療養費制度とは何ですか。",
          answer: "同一月に医療機関等で支払った医療費の自己負担額が上限額を超えた場合に、超えた分が払い戻される制度です。",
        },
        {
          id: "D-d-01",
          topic: "年金",
          question: "国民年金の保険料を納めるのが難しいときはどうすればよいですか。",
          answer: "所得が少ない場合などは、保険料の免除や納付猶予を申請できます。",
        },
        {
          id: "MJ-G-i-5",
          topic: "戸籍",
          question: "本籍地がわからない場合、戸籍の写しを取るにはどう確認すればよいですか？",
          answer: "本籍地が記載された住民票の写しを取得することで本籍を確認できます。",
        },
        {
          id: "P-20",
          topic: "国等の相談窓口はこちら",
          question: "法務省代表電話番号",
          answer: [
            "法務省代表電話番号",
            "対象業務等：法務省の所管業務全般に関するお問い合わせ",
            "電話番号：03-3580-4111",
            "受付時間：平日9:30～18:15",
          ].join("\n"),
        },
        {
          id: "P-21",
          topic: "国等の相談窓口はこちら",
          question: "国税庁電話相談センター",
          answer: [
            "国税庁電話相談センター",
            "対象業務等：国税に関する一般的なご相談",
            "電話番号：0570-00-5901",
            "受付時間：平日8:30～17:00",
          ].join("\n"),
        },
      ],
    },
    sources: [],
    entries: [],
    references: [],
  };
}

function runCommandAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command ${command} ${args.join(" ")} failed with ${signal ?? `exit code ${code}`}`));
      }
    });
  });
}

function verifyPackagedBundleStandalone(bundleDir) {
  const script = `
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const bundleDir = process.env.AWS_BUNDLE_DIR;
    const { handler } = await import(pathToFileURL(path.join(bundleDir, "aws/handler.mjs")).href);

    function v1Event(httpMethod, reqPath, { body, headers = {} } = {}) {
      return {
        httpMethod,
        path: reqPath,
        headers: { host: "faq.sorane.dev", "x-forwarded-proto": "https", ...headers },
        requestContext: { domainName: "faq.sorane.dev", identity: { sourceIp: "203.0.113.10" } },
        ...(body !== undefined ? { body } : {}),
      };
    }

    const home = await handler(v1Event("GET", "/"));
    assert.equal(home.statusCode, 200);
    assert.equal(home.isBase64Encoded, false);
    assert.match(home.body, /行政相談チャット/);
    assert.match(home.headers["permissions-policy"], /microphone=\\(self\\)/);
    assert.match(home.headers["permissions-policy"], /on-device-speech-recognition=\\(self\\)/);
    assert.doesNotMatch(home.headers["permissions-policy"], /microphone=\\(\\)/);

    const termsPage = await handler(v1Event("GET", "/terms.html"));
    assert.equal(termsPage.statusCode, 200);
    assert.match(termsPage.body, /利用規約/);

    const faqPage = await handler(v1Event("GET", "/a-b-26.html"));
    assert.equal(faqPage.statusCode, 200);
    assert.match(faqPage.headers["permissions-policy"], /microphone=\\(\\)/);

    const qaPage = await handler(v1Event("GET", "/labs/qa.html"));
    assert.equal(qaPage.statusCode, 404);

    const chatPage = await handler(v1Event("GET", "/chat.html"));
    assert.equal(chatPage.statusCode, 301);
    assert.equal(chatPage.headers.location, "/");

    const favicon = await handler(v1Event("GET", "/favicon.ico"));
    assert.equal(favicon.statusCode, 200);
    assert.equal(favicon.isBase64Encoded, true);
    assert.ok(Buffer.from(favicon.body, "base64").byteLength > 0);

    for (const noCachePath of ["/sw.js", "/offline.json"]) {
      const res = await handler(v1Event("GET", noCachePath));
      assert.equal(res.statusCode, 200);
      assert.match(res.headers["cache-control"], /no-cache/);
    }

    const redirect = await handler(v1Event("GET", "/contacts"));
    assert.equal(redirect.statusCode, 301);
    assert.equal(redirect.isBase64Encoded, false);
    assert.equal(redirect.body, "");
    assert.equal(redirect.headers.location, "/contact-data.html#contacts");

    const muniRedirect = await handler(v1Event("GET", "/municipal-chatbots"));
    assert.equal(muniRedirect.statusCode, 404);

    const methodNotAllowed = await handler(v1Event("DELETE", "/"));
    assert.equal(methodNotAllowed.statusCode, 405);
    assert.equal(methodNotAllowed.isBase64Encoded, false);
    assert.equal(methodNotAllowed.body, "");
    assert.equal(methodNotAllowed.headers.allow, "GET, HEAD");

    const sameOriginSearch = await handler(v1Event("POST", "/api/search", {
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
      },
      body: JSON.stringify({ query: "A-b-26" }),
    }));
    assert.equal(sameOriginSearch.statusCode, 200);
    const searchJson = JSON.parse(sameOriginSearch.body);
    assert.equal(searchJson.results[0].url, "/a-b-26.html");

    const crossOriginSearch = await handler(v1Event("POST", "/api/search", {
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ query: "A-b-26" }),
    }));
    assert.equal(crossOriginSearch.statusCode, 403);

    const validFeedback = await handler(v1Event("POST", "/api/feedback", {
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
      },
      body: JSON.stringify({
        outcome: "helpful",
        faqId: "A-b-26",
        mode: "strict",
        retrieval: "online",
        locale: "ja",
      }),
    }));
    assert.equal(validFeedback.statusCode, 202);
    assert.deepEqual(JSON.parse(validFeedback.body), { ok: true });

    const piiFeedback = await handler(v1Event("POST", "/api/feedback", {
      headers: {
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
      },
      body: JSON.stringify({
        outcome: "not_helpful",
        mode: "strict",
        retrieval: "online",
        query: "should be rejected",
      }),
    }));
    assert.equal(piiFeedback.statusCode, 400);

    const crossOriginFeedback = await handler(v1Event("POST", "/api/feedback", {
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({
        outcome: "helpful",
        mode: "strict",
        retrieval: "online",
      }),
    }));
    assert.equal(crossOriginFeedback.statusCode, 403);
  `;

  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: os.tmpdir(),
    env: {
      ...process.env,
      FAQ_DISABLE_AI: "true",
      AWS_BUNDLE_DIR: bundleDir,
    },
    stdio: "inherit",
  });
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sorane-faq-aws-parity-"));
  let server;

  try {
    const collectionPath = path.join(tempRoot, "collection.json");
    const bundleDir = path.join(tempRoot, "bundle");
    fs.writeFileSync(collectionPath, JSON.stringify(createSyntheticCollection(), null, 2), "utf8");

    execFileSync(process.execPath, [path.join(FAQ_DIR, "build.ts"), "--collection", collectionPath], {
      cwd: FAQ_DIR,
      env: {
        ...process.env,
        FAQ_AI_PROFILE: "bedrock-amazon",
        FAQ_EMBEDDING_MODEL: "amazon.titan-embed-text-v2:0",
        FAQ_EMBEDDING_DIMENSIONS: "256",
      },
      stdio: "inherit",
    });

    const distDir = path.join(FAQ_DIR, "dist");
    const offline = JSON.parse(fs.readFileSync(path.join(distDir, "offline.json"), "utf8"));
    assert.deepEqual(offline.semantic, {
      id: "bedrock-amazon",
      embeddingModel: "amazon.titan-embed-text-v2:0",
      dimensions: 256,
    });

    const indexPath = path.join(distDir, offline.index.replace(/^\/+/, ""));
    const records = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const mjIndex = records.findIndex((record) => record.id === "MJ-G-i-5");
    const abIndex = records.findIndex((record) => record.id === "A-b-26");
    const p20Index = records.findIndex((record) => record.id === "P-20");
    assert.ok(mjIndex >= 0, "Expected MJ-G-i-5 in search index");
    assert.ok(abIndex >= 0, "Expected A-b-26 in search index");
    assert.ok(p20Index >= 0, "Expected P-20 in search index");

    const dimensions = 256;
    const vectors = new Float32Array(records.length * dimensions);
    for (let i = 0; i < records.length; i += 1) {
      vectors[i * dimensions + (i % dimensions)] = 1;
    }
    const vectorsPath = path.join(distDir, offline.vectors.replace(/^\/+/, ""));
    fs.mkdirSync(path.dirname(vectorsPath), { recursive: true });
    fs.writeFileSync(vectorsPath, Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength));

    const summary = packageAwsLambda({ distDir, outDir: bundleDir });
    assert.equal(summary.missingVectors, false);
    assert.equal(summary.overZipLimit, false);
    assert.deepEqual(summary.semantic, {
      id: "bedrock-amazon",
      embeddingModel: "amazon.titan-embed-text-v2:0",
      dimensions: 256,
    });

    verifyPackagedBundleStandalone(bundleDir);

    let embedCalls = 0;
    let rerankCalls = 0;
    const mockBedrockFetch = async (url, options = {}) => {
      const parsed = new URL(url);
      const headers = new Headers(options.headers);
      assert.ok(
        parsed.host === "bedrock.ap-northeast-1.amazonaws.com"
          || parsed.host === "bedrock-runtime.ap-northeast-1.amazonaws.com"
          || parsed.host === "bedrock-agent-runtime.ap-northeast-1.amazonaws.com",
        `Unexpected Bedrock endpoint host: ${parsed.host}`,
      );
      const auth = headers.get("authorization") ?? "";
      assert.ok(auth.startsWith("AWS4-HMAC-SHA256 "), "Expected AWS SigV4 Authorization header");
      assert.ok(headers.get("x-amz-date"), "Expected x-amz-date header");
      assert.ok(headers.get("x-amz-content-sha256"), "Expected x-amz-content-sha256 header");

      if (parsed.host.startsWith("bedrock.") && parsed.pathname === "/logging/modelinvocations") {
        return Response.json({ loggingConfig: { textDataDeliveryEnabled: false } });
      }

      const payload = JSON.parse(String(options.body ?? "{}"));
      if (parsed.host.startsWith("bedrock-runtime.") && parsed.pathname.endsWith("/invoke")) {
        embedCalls += 1;
        const inputText = String(payload.inputText ?? "");
        const slot = /本籍|戸籍/.test(inputText)
          ? (mjIndex % dimensions)
          : /法務|登記|人権/.test(inputText)
            ? (p20Index % dimensions)
            : (abIndex % dimensions);
        const embedding = new Array(dimensions).fill(0);
        embedding[slot] = 1;
        return Response.json({ embedding });
      }

      if (parsed.host.startsWith("bedrock-agent-runtime.") && parsed.pathname === "/rerank") {
        rerankCalls += 1;
        const sources = Array.isArray(payload.sources) ? payload.sources : [];
        return Response.json({
          results: sources.map((src, index) => ({
            index,
            relevanceScore: /本籍|戸籍/.test(src?.inlineDocumentSource?.textDocument?.text ?? "") ? 0.95 : 0.2,
          })),
        });
      }

      throw new Error(`Unexpected mock Bedrock request: ${url}`);
    };

    server = createDevServer({
      distDir: path.join(bundleDir, "dist"),
      host: "127.0.0.1",
      port: 0,
      noAi: false,
      env: {
        AWS_REGION: "ap-northeast-1",
        FAQ_AWS_ALLOWED_REGIONS: "ap-northeast-1",
        AWS_ACCESS_KEY_ID: "AKIAPARITYTEST",
        AWS_SECRET_ACCESS_KEY: "parity-secret-key",
        FAQ_AI_PROFILE: "bedrock-amazon",
        FAQ_EMBEDDING_DIMENSIONS: "256",
      },
      fetch: mockBedrockFetch,
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(typeof address === "object" && address?.port, "Expected dev-server listening port");
    const origin = `http://127.0.0.1:${address.port}`;

    await runCommandAsync(process.execPath, [path.join(FAQ_DIR, "check-pwa.mjs"), origin, "--semantic"], {
      cwd: FAQ_DIR,
      stdio: "inherit",
    });

    await runCommandAsync(process.execPath, [path.join(FAQ_DIR, "check-a11y.mjs"), origin], {
      cwd: FAQ_DIR,
      stdio: "inherit",
    });

    await runCommandAsync(process.execPath, [path.join(FAQ_DIR, "check-public-smoke.mjs"), origin], {
      cwd: FAQ_DIR,
      stdio: "inherit",
    });

    assert.ok(embedCalls >= 1, `Expected at least 1 Bedrock embed call, got ${embedCalls}`);
    assert.ok(rerankCalls >= 1, `Expected at least 1 Bedrock rerank call, got ${rerankCalls}`);

    const contactRes = await fetch(`${origin}/api/search`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
      },
      body: JSON.stringify({
        query: "登記や人権など国の法務手続きについて相談したい",
        mode: "contact-routing",
      }),
    });
    assert.equal(contactRes.status, 200);
    const contactJson = await contactRes.json();
    assert.equal(contactJson.routing, "matched");
    assert.equal(contactJson.results[0].url, "/contacts/p-20.html");

    const oversizedRes = await fetch(`${origin}/api/search`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
      },
      body: JSON.stringify({ query: "x".repeat(1024 * 1024 + 64) }),
    });
    assert.equal(oversizedRes.status, 413);

    for (const checkPath of ["/", "/index.html", "/a-b-26.html"]) {
      const res = await fetch(`${origin}${checkPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${checkPath}`);
      const policy = res.headers.get("permissions-policy") ?? "";
      const isSpeechPage = checkPath !== "/a-b-26.html";
      assert.match(policy, isSpeechPage ? /microphone=\(self\)/ : /microphone=\(\)/);
      if (isSpeechPage) {
        assert.match(policy, /on-device-speech-recognition=\(self\)/);
        assert.doesNotMatch(policy, /microphone=\(\)/);
      }
      assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }

    const packRegistryRes = await fetch(`${origin}/packs/registry.json`);
    assert.equal(packRegistryRes.status, 200);
    assert.equal(packRegistryRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(packRegistryRes.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.match(packRegistryRes.headers.get("cache-control") ?? "", /no-cache/);
    const packRegistry = await packRegistryRes.json();
    assert.equal(packRegistry.schemaVersion, 1);
    const govbotEntry = packRegistry.packs.find((entry) => entry.packId === "govbot-ja");
    assert.ok(govbotEntry, "Expected govbot-ja in /packs/registry.json");

    const manifestUrl = new URL(govbotEntry.manifestPath, origin);
    const manifestRes = await fetch(manifestUrl);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(manifestRes.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.match(manifestRes.headers.get("cache-control") ?? "", /no-cache/);
    const manifest = await manifestRes.json();
    assert.equal(manifest.counts.faq, 4);
    assert.equal(manifest.counts.contact, 2);
    assert.equal(manifest.counts.total, 6);

    for (const ref of [manifest.files.records, manifest.files.index]) {
      const fileRes = await fetch(new URL(ref.path, manifestUrl));
      assert.equal(fileRes.status, 200, `Expected 200 for ${ref.path}`);
      assert.equal(fileRes.headers.get("access-control-allow-origin"), "*");
      assert.equal(fileRes.headers.get("cross-origin-resource-policy"), "cross-origin");
      assert.match(fileRes.headers.get("cache-control") ?? "", /immutable/);
      const buf = Buffer.from(await fileRes.arrayBuffer());
      assert.equal(buf.byteLength, ref.bytes);
      assert.equal(createHash("sha256").update(buf).digest("hex"), ref.sha256);
    }

    console.log(`AWS parity verification passed (embedCalls=${embedCalls}, rerankCalls=${rerankCalls})`);
  } finally {
    if (server?.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

await main();
