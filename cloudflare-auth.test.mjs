import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  diagnoseCloudflareAuth,
  formatCloudflareEmbeddingError,
  readCloudflareErrorCodes,
  readWorkerName,
  remediationForFinding,
} from "./cloudflare-auth.mjs";

const accountId = "4b749427a0c80c547e726a42aff4b6fc";
const token = "private-test-credential-must-not-appear";

const jsonResponse = (status, payload) => new Response(JSON.stringify(payload), {
  status,
  headers: { "Content-Type": "application/json" },
});
const activeToken = (extra = {}) => jsonResponse(200, {
  success: true,
  result: { status: "active", id: token, ...extra },
});
const denied = (status = 403, code = 10000) => jsonResponse(status, {
  success: false,
  errors: [{ code, message: `${token} ${accountId}` }],
});
const modelsOk = () => jsonResponse(200, {
  success: true,
  result: [{ id: "@cf/google/embeddinggemma-2", secretHint: token }],
});
const scriptOk = () => jsonResponse(200, {
  success: true,
  result: { logpush: false, secretHint: token },
});

function assertRedacted(report, extraSecrets = []) {
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(token), "report must not include token");
  assert.ok(!serialized.includes(accountId), "report must not include accountId");
  for (const secret of extraSecrets) {
    assert.ok(!serialized.includes(secret), "report must not include extra secret");
  }
}

test("active user token with Workers AI and Worker script access confirms auth", async () => {
  const calls = [];
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.redirect, "error");
      if (url.endsWith("/user/tokens/verify")) return activeToken();
      if (url.endsWith(`/accounts/${accountId}/ai/models/search?per_page=1`)) return modelsOk();
      if (url.endsWith(`/accounts/${accountId}/workers/scripts/sorane-faq/settings`)) return scriptOk();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.finding, "workers_ai_and_script_read_access_confirmed");
  assert.equal(report.verification.user.state, "active");
  assert.equal(report.verification.account, undefined);
  assert.equal(report.workersAi.success, true);
  assert.equal(report.workerScript.success, true);
  assert.equal(calls.length, 3);
  assertRedacted(report);
});

test("active user token missing Workers AI permission reports 401 and error codes", async () => {
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => {
      if (url.endsWith("/user/tokens/verify")) return activeToken();
      if (url.endsWith("/ai/models/search?per_page=1")) return denied(401, 10000);
      if (url.endsWith("/workers/scripts/sorane-faq/settings")) return scriptOk();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(report.ok, false);
  assert.equal(report.finding, "active_token_workers_ai_access_denied");
  assert.equal(report.workersAi.httpStatus, 401);
  assert.equal(report.workersAi.success, false);
  assert.deepEqual(report.workersAi.errorCodes, [10000]);
  assert.equal(report.workerScript.success, true);
  assert.match(remediationForFinding(report.finding), /Workers AI: Read/);
  assertRedacted(report);
});

test("active user token missing Worker script access reports script denial", async () => {
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => {
      if (url.endsWith("/user/tokens/verify")) return activeToken();
      if (url.endsWith("/ai/models/search?per_page=1")) return modelsOk();
      if (url.endsWith("/workers/scripts/sorane-faq/settings")) return denied(403, 10000);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(report.ok, false);
  assert.equal(report.finding, "active_token_worker_script_access_denied");
  assert.equal(report.workerScript.httpStatus, 403);
  assert.deepEqual(report.workerScript.errorCodes, [10000]);
  assertRedacted(report);
});

test("active user token denied on both Workers AI and Worker script identifies combined denial", async () => {
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => (
      url.endsWith("/user/tokens/verify") ? activeToken() : denied(403, 10000)
    ),
  });

  assert.equal(report.ok, false);
  assert.equal(report.finding, "active_token_workers_ai_and_script_access_denied");
  assert.equal(report.verification.user.state, "active");
  assertRedacted(report);
});

test("account-owned API token falls back to account verify endpoint", async () => {
  const calls = [];
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith("/user/tokens/verify")) return denied(401, 1000);
      if (url.endsWith(`/accounts/${accountId}/tokens/verify`)) return activeToken();
      if (url.endsWith("/ai/models/search?per_page=1")) return modelsOk();
      if (url.endsWith("/workers/scripts/sorane-faq/settings")) return scriptOk();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.finding, "workers_ai_and_script_read_access_confirmed");
  assert.equal(report.verification.user.state, "unverified");
  assert.equal(report.verification.account.state, "active");
  assert.equal(calls.length, 4);
  assertRedacted(report);
});

test("invalid or revoked token fails verification and resource checks", async () => {
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async () => denied(401, 10000),
  });

  assert.equal(report.ok, false);
  assert.equal(report.finding, "token_verification_and_access_failed");
  assert.equal(report.verification.user.state, "unverified");
  assert.equal(report.verification.account.state, "unverified");
  assertRedacted(report);
});

test("expired or not-yet-valid token is reported as outside validity window", async () => {
  const expiredReport = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => (
      url.endsWith("/user/tokens/verify")
        ? activeToken({ expires_on: "2000-01-01T00:00:00Z" })
        : denied(401, 10000)
    ),
  });
  assert.equal(expiredReport.ok, false);
  assert.equal(expiredReport.finding, "token_outside_validity_window");
  assert.equal(expiredReport.verification.user.expired, true);
  assertRedacted(expiredReport);

  const notYetValidReport = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => (
      url.endsWith("/user/tokens/verify")
        ? activeToken({ not_before: "2099-01-01T00:00:00Z" })
        : denied(401, 10000)
    ),
  });
  assert.equal(notYetValidReport.ok, false);
  assert.equal(notYetValidReport.finding, "token_outside_validity_window");
  assert.equal(notYetValidReport.verification.user.notYetValid, true);
  assertRedacted(notYetValidReport);
});

test("confirmed Workers AI with 404 Worker script passes for first deploy", async () => {
  const report = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => {
      if (url.endsWith("/user/tokens/verify")) return activeToken();
      if (url.endsWith("/ai/models/search?per_page=1")) return modelsOk();
      if (url.endsWith("/workers/scripts/sorane-faq/settings")) return denied(404, 10007);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.finding, "workers_ai_confirmed_worker_script_not_found");
  assert.equal(report.workerScript.httpStatus, 404);
  assertRedacted(report);
});

test("configuration and formatting errors make zero network requests", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    throw new Error(token);
  };

  for (const badToken of [`Bearer ${token}`, `${token}\n`, ` ${token}`]) {
    const report = await diagnoseCloudflareAuth({ token: badToken, accountId, fetchImpl });
    assert.equal(report.ok, false);
    assert.equal(report.finding, "invalid_token_format");
    assertRedacted(report, [badToken]);
  }

  for (const missing of [{ accountId }, { token }, {}]) {
    const report = await diagnoseCloudflareAuth({ ...missing, fetchImpl });
    assert.equal(report.ok, false);
    assert.equal(report.finding, "configuration_missing");
    assertRedacted(report);
  }

  const badAccount = "../other-account";
  const badAccountReport = await diagnoseCloudflareAuth({ token, accountId: badAccount, fetchImpl });
  assert.equal(badAccountReport.ok, false);
  assert.equal(badAccountReport.finding, "invalid_account_id_format");
  assertRedacted(badAccountReport, [badAccount]);

  assert.equal(calls, 0);
});

test("transport failures and non-JSON bodies never leak secrets", async () => {
  const transportReport = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async (url) => {
      if (url.endsWith("/user/tokens/verify")) return activeToken();
      throw new Error(`socket hang up for ${token} ${accountId}`);
    },
  });
  assert.equal(transportReport.ok, false);
  assert.equal(transportReport.finding, "cloudflare_api_transport_error");
  assert.equal(transportReport.workersAi.transportError, true);
  assertRedacted(transportReport);

  const htmlReport = await diagnoseCloudflareAuth({
    token,
    accountId,
    fetchImpl: async () => new Response(`<html>${token} ${accountId}</html>`, { status: 403 }),
  });
  assert.equal(htmlReport.ok, false);
  assert.equal(htmlReport.finding, "token_verification_and_access_failed");
  assert.equal(htmlReport.workersAi.httpStatus, 403);
  assertRedacted(htmlReport);
});

test("readWorkerName reads wrangler.jsonc and handles JSONC comments", () => {
  assert.equal(readWorkerName(), "sorane-faq");

  const dir = mkdtempSync(join(tmpdir(), "faq-wrangler-"));
  try {
    const jsoncFile = join(dir, "wrangler.jsonc");
    writeFileSync(
      jsoncFile,
      `{\n  // line comment with "quoted" text\n  /* block comment */\n  "name": "custom-worker",\n  "note": "https://example.com//keep-slashes",\n}\n`,
      "utf8",
    );
    assert.equal(readWorkerName(jsoncFile), "custom-worker");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatCloudflareEmbeddingError and readCloudflareErrorCodes redact non-integer payloads", async () => {
  const badResponse = jsonResponse(401, {
    success: false,
    errors: [
      { code: 10000, message: token },
      { code: "not-an-int", message: accountId },
      { code: 1.5 },
      { code: 9999 },
    ],
  });
  const codes = await readCloudflareErrorCodes(badResponse);
  assert.deepEqual(codes, [10000, 9999]);

  const msg401 = formatCloudflareEmbeddingError(401, [10000]);
  assert.match(msg401, /401, codes: 10000/);
  assert.match(msg401, /Account > Workers AI: Read/);

  const msg403 = formatCloudflareEmbeddingError(403, []);
  assert.match(msg403, /\(403\)/);
  assert.match(msg403, /CLOUDFLARE_API_TOKEN/);

  assert.equal(formatCloudflareEmbeddingError(500, [5000]), "Embedding API request failed (500, codes: 5000)");
  assert.equal(formatCloudflareEmbeddingError(undefined, []), "Embedding API request failed (timeout)");
  assert.deepEqual(await readCloudflareErrorCodes(null), []);
});
