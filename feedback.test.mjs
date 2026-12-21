import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createWorker } from "./worker.mjs";
import { createLambdaHandler } from "./aws/handler.mjs";
import {
  aggregateKpiLogs,
  assertZeroPiiLogEntry,
  formatKpiMarkdown,
  parseNdjsonLines,
} from "./chat-eval/kpi.mjs";

function feedbackRequest(body, {
  method = "POST",
  origin = "https://faq.sorane.dev",
  contentType = "application/json",
  secFetchSite,
} = {}) {
  const headers = new Headers();
  if (origin) headers.set("Origin", origin);
  if (contentType) headers.set("Content-Type", contentType);
  if (secFetchSite) headers.set("Sec-Fetch-Site", secFetchSite);
  return new Request("https://faq.sorane.dev/api/feedback", {
    method,
    headers,
    ...(method === "POST" && body !== undefined
      ? { body: typeof body === "string" ? body : JSON.stringify(body) }
      : {}),
  });
}

test("/api/feedback accepts valid zero-PII payloads and emits clean structured logs", async () => {
  const logs = [];
  const worker = createWorker({
    getClientIp: () => "203.0.113.42",
    logger: (entry) => logs.push(entry),
  });

  const env = { ASSETS: { fetch: async () => new Response("not found", { status: 404 }) } };
  const res1 = await worker.fetch(feedbackRequest({
    outcome: "helpful",
    faqId: "A-b-26",
    mode: "strict",
    retrieval: "online",
    locale: "ja",
    packId: "lg-999997",
  }), env);
  assert.equal(res1.status, 202);
  assert.deepEqual(await res1.json(), { ok: true });

  const res2 = await worker.fetch(feedbackRequest({
    outcome: "not_helpful",
    mode: "contact",
    retrieval: "contact-semantic",
  }), env);
  assert.equal(res2.status, 202);

  assert.equal(logs.length, 2);
  assert.equal(logs[0].event, "api.feedback");
  assert.equal(logs[0].status, 202);
  assert.equal(logs[0].outcome, "helpful");
  assert.equal(logs[0].faqId, "A-b-26");
  assert.equal(logs[0].packId, "lg-999997");
  assert.equal(logs[1].locale, "ja");

  for (const entry of logs) {
    assert.equal(assertZeroPiiLogEntry(entry).clean, true);
    assert.doesNotMatch(JSON.stringify(entry), /203\.0\.113\.42/);
  }
});

test("/api/feedback rejects unknown/PII keys, invalid enums, missing outdated faqId, oversized bodies, 403, 405, and 429", async () => {
  const logs = [];
  const worker = createWorker({
    getClientIp: () => "198.51.100.7",
    logger: (entry) => logs.push(entry),
  });
  const env = { ASSETS: { fetch: async () => new Response("not found", { status: 404 }) } };

  for (const forbidden of [
    { outcome: "helpful", mode: "strict", retrieval: "online", query: "児童手当" },
    { outcome: "helpful", mode: "strict", retrieval: "online", comment: "free text" },
    { outcome: "helpful", mode: "strict", retrieval: "online", text: "secret" },
    { outcome: "helpful", mode: "strict", retrieval: "online", email: "a@example.com" },
    { outcome: "helpful", mode: "strict", retrieval: "online", userId: "u-1" },
    { outcome: "helpful", mode: "strict", retrieval: "online", ip: "198.51.100.7" },
    { outcome: "outdated", mode: "strict", retrieval: "online" },
    { outcome: "unknown", mode: "strict", retrieval: "online" },
    { outcome: "helpful", mode: "llm", retrieval: "online" },
    { outcome: "helpful", mode: "strict", retrieval: "magic" },
    { outcome: "helpful", faqId: "../etc/passwd", mode: "strict", retrieval: "online" },
    { outcome: "helpful", mode: "strict", retrieval: "online", locale: "invalid_locale" },
    { outcome: "helpful", mode: "strict", retrieval: "online", packId: "BAD PACK" },
  ]) {
    const res = await worker.fetch(feedbackRequest(forbidden), env);
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(forbidden)}`);
  }

  const oversized = await worker.fetch(feedbackRequest({
    outcome: "helpful",
    mode: "strict",
    retrieval: "online",
    faqId: "a".repeat(600),
  }), env);
  assert.equal(oversized.status, 400);

  const getRes = await worker.fetch(feedbackRequest(undefined, { method: "GET" }), env);
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get("Allow"), "POST");

  const crossOrigin = await worker.fetch(feedbackRequest({
    outcome: "helpful",
    mode: "strict",
    retrieval: "online",
  }, { origin: "https://evil.example" }), env);
  assert.equal(crossOrigin.status, 403);

  const crossSite = await worker.fetch(feedbackRequest({
    outcome: "helpful",
    mode: "strict",
    retrieval: "online",
  }, { secFetchSite: "cross-site" }), env);
  assert.equal(crossSite.status, 403);

  const limited = await worker.fetch(feedbackRequest({
    outcome: "helpful",
    mode: "strict",
    retrieval: "online",
  }), {
    ...env,
    FEEDBACK_LIMIT: { limit: async () => ({ success: false }) },
  });
  assert.equal(limited.status, 429);

  for (const entry of logs) {
    assert.equal(assertZeroPiiLogEntry(entry).clean, true);
    assert.doesNotMatch(JSON.stringify(entry), /198\.51\.100\.7|児童手当|free text|a@example\.com/);
  }
});

test("AWS Lambda handler has parity for /api/feedback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "faq-fb-aws-"));
  try {
    const logs = [];
    const handler = createLambdaHandler({
      assetsDir: tmpDir,
      env: { FAQ_DISABLE_AI: "true" },
      logger: (entry) => logs.push(entry),
    });
    const okRes = await handler({
      httpMethod: "POST",
      path: "/api/feedback",
      headers: {
        host: "faq.sorane.dev",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
      },
      requestContext: { domainName: "faq.sorane.dev", identity: { sourceIp: "203.0.113.99" } },
      body: JSON.stringify({
        outcome: "outdated",
        faqId: "C-e-2",
        mode: "strict",
        retrieval: "online",
        locale: "ja",
      }),
    });
    assert.equal(okRes.statusCode, 202);
    assert.deepEqual(JSON.parse(okRes.body), { ok: true });
    assert.equal(logs[0].event, "api.feedback");
    assert.equal(logs[0].outcome, "outdated");
    assert.equal(logs[0].faqId, "C-e-2");
    assert.doesNotMatch(JSON.stringify(logs), /203\.0\.113\.99/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("chat-eval/kpi.mjs aggregates search/feedback KPIs, attention queue, and flags PII keys", () => {
  const ndjson = [
    "server starting...",
    JSON.stringify({ event: "api.search", status: 200, mode: "search", retrieval: "exact", zeroResults: false, latencyMs: 10 }),
    JSON.stringify({ event: "api.search", status: 200, mode: "search", retrieval: "semantic", zeroResults: false, embeddingAttempts: 1, rerankAttempts: 1, latencyMs: 40 }),
    JSON.stringify({ event: "api.search", status: 200, mode: "search", retrieval: "no-related-terms", zeroResults: true, latencyMs: 20, fallbackReason: "no-ai" }),
    JSON.stringify({ event: "api.search", status: 403, mode: null, retrieval: "rejected", latencyMs: 1 }),
    JSON.stringify({ event: "api.feedback", status: 202, outcome: "helpful", faqId: "A-b-26", mode: "strict", retrieval: "online", packId: "lg-999997" }),
    JSON.stringify({ event: "api.feedback", status: 202, outcome: "helpful", faqId: "A-b-26", mode: "summary", retrieval: "semantic" }),
    JSON.stringify({ event: "api.feedback", status: 202, outcome: "not_helpful", faqId: "C-e-2", mode: "strict", retrieval: "online" }),
    JSON.stringify({ event: "api.feedback", status: 202, outcome: "outdated", faqId: "C-e-2", mode: "strict", retrieval: "online" }),
    JSON.stringify({ event: "api.feedback", status: 202, outcome: "outdated", faqId: "D-d-01", mode: "strict", retrieval: "local" }),
  ].join("\n");

  const summary = aggregateKpiLogs(parseNdjsonLines(ndjson));
  assert.equal(summary.search.total, 4);
  assert.deepEqual(summary.search.inference, { measuredRequests: 1, embeddingAttempts: 1, rerankAttempts: 1 });
  assert.equal(summary.search.okCount, 3);
  assert.equal(summary.search.zeroResultsCount, 1);
  assert.equal(summary.search.fallbackCount, 1);
  assert.equal(summary.search.latencyMs.p50, 10);
  assert.equal(summary.search.latencyMs.p95, 40);

  assert.equal(summary.feedback.total, 5);
  assert.equal(summary.feedback.helpful, 2);
  assert.equal(summary.feedback.notHelpful, 1);
  assert.equal(summary.feedback.outdated, 2);
  assert.equal(summary.feedback.resolutionRate, 0.6667);
  assert.equal(summary.feedback.byPackId["lg-999997"], 1);
  assert.equal(summary.feedback.attentionQueue[0].faqId, "C-e-2");
  assert.equal(summary.feedback.attentionQueue[0].total, 2);
  assert.equal(summary.piiAudit.clean, true);

  const md = formatKpiMarkdown(summary);
  assert.match(md, /自己解決率/);
  assert.match(md, /C-e-2/);

  const dirty = aggregateKpiLogs([{ event: "api.feedback", status: 202, outcome: "helpful", query: "leak" }]);
  assert.equal(dirty.piiAudit.clean, false);
  assert.equal(dirty.piiAudit.violations[0].field, "query");
});

test("AWS Lambda enforces independent FEEDBACK_LIMIT quota without blocking /api/search", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "faq-fb-limit-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "offline.json"), JSON.stringify({ index: "/idx.json", related: "/rel.json" }));
    fs.writeFileSync(path.join(tmpDir, "idx.json"), JSON.stringify([
      { id: "A-b-26", kind: "faq", topic: "子育て", question: "児童手当", answer: "申請手続き", url: "/a-b-26.html" },
    ]));
    fs.writeFileSync(path.join(tmpDir, "rel.json"), JSON.stringify({}));
    const handler = createLambdaHandler({
      assetsDir: tmpDir,
      env: {
        FAQ_DISABLE_AI: "true",
        FAQ_LAMBDA_RATE_LIMIT: "10",
        FAQ_LAMBDA_FEEDBACK_RATE_LIMIT: "1",
      },
      logger: () => {},
    });
    const baseEvent = (reqPath, body) => ({
      httpMethod: "POST",
      path: reqPath,
      headers: {
        host: "faq.sorane.dev",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        origin: "https://faq.sorane.dev",
      },
      requestContext: { domainName: "faq.sorane.dev", identity: { sourceIp: "203.0.113.50" } },
      body: JSON.stringify(body),
    });

    const fb1 = await handler(baseEvent("/api/feedback", { outcome: "helpful", mode: "strict", retrieval: "online" }));
    assert.equal(fb1.statusCode, 202);
    const fb2 = await handler(baseEvent("/api/feedback", { outcome: "helpful", mode: "strict", retrieval: "online" }));
    assert.equal(fb2.statusCode, 429);

    const search = await handler(baseEvent("/api/search", { query: "A-b-26" }));
    assert.equal(search.statusCode, 200);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseNdjsonLines supports Cloudflare wrangler tail JSON and AWS CloudWatch filter-log-events formats", () => {
  const wranglerTail = [
    JSON.stringify({
      logs: [
        { message: [JSON.stringify({ event: "api.search", status: 200, retrieval: "exact", zeroResults: false, latencyMs: 12 })] },
        { message: [JSON.stringify({ event: "api.feedback", status: 202, outcome: "helpful", faqId: "A-b-26", mode: "strict", retrieval: "online" })] },
      ],
    }),
  ].join("\n");
  const fromTail = aggregateKpiLogs(parseNdjsonLines(wranglerTail));
  assert.equal(fromTail.search.total, 1);
  assert.equal(fromTail.feedback.helpful, 1);

  const cloudWatchDoc = JSON.stringify({
    events: [
      { message: JSON.stringify({ event: "api.search", status: 200, retrieval: "semantic", zeroResults: true, latencyMs: 35 }) },
      { message: JSON.stringify({ event: "api.feedback", status: 202, outcome: "outdated", faqId: "C-e-2", mode: "strict", retrieval: "online" }) },
    ],
  });
  const fromCw = aggregateKpiLogs(parseNdjsonLines(cloudWatchDoc));
  assert.equal(fromCw.search.zeroResultsCount, 1);
  assert.equal(fromCw.feedback.outdated, 1);
  assert.equal(fromCw.feedback.attentionQueue[0].faqId, "C-e-2");
});


test("silent level suppresses accepted and rejected feedback logs", async () => {
  const logs = [];
  const worker = createWorker({ logger: entry => logs.push(entry) });
  const env = { FAQ_LOG_LEVEL: "silent" };
  assert.ok((await worker.fetch(feedbackRequest({ outcome: "helpful", mode: "strict", retrieval: "online" }), env)).ok);
  assert.equal((await worker.fetch(feedbackRequest({ outcome: "invalid" }), env)).status, 400);
  assert.deepEqual(logs, []);
});
