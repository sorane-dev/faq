import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const WORKER_NAME = /^[a-z0-9-]+$/;
const DEFAULT_WORKER_NAME = "sorane-faq";

// Only fixed labels, booleans, HTTP statuses and safe-integer error codes are returned.
// Credentials, token IDs, hashes, API payloads and exception messages stay private.
export function validateCloudflareConfig({ token, accountId } = {}) {
  const configuration = {
    tokenPresent: typeof token === "string" && token.length > 0,
    tokenHasWhitespace: typeof token === "string" && /\s/.test(token),
    tokenHasBearerPrefix: typeof token === "string" && /^Bearer\s/i.test(token),
    accountIdPresent: typeof accountId === "string" && accountId.length > 0,
    accountIdFormatValid: typeof accountId === "string" && ACCOUNT_ID.test(accountId),
  };

  let issue = null;
  if (!configuration.tokenPresent || !configuration.accountIdPresent) {
    issue = "configuration_missing";
  } else if (configuration.tokenHasWhitespace || configuration.tokenHasBearerPrefix) {
    issue = "invalid_token_format";
  } else if (!configuration.accountIdFormatValid) {
    issue = "invalid_account_id_format";
  }

  return { configuration, issue };
}

export async function readCloudflareErrorCodes(response) {
  let payload;
  try {
    payload = await response?.json();
  } catch {
    payload = null;
  }
  return Array.isArray(payload?.errors)
    ? payload.errors.map((error) => error?.code).filter(Number.isSafeInteger).slice(0, 5)
    : [];
}

export function formatCloudflareEmbeddingError(status, errorCodes = []) {
  if (!status) {
    return "Embedding API request failed (timeout)";
  }
  const detail = errorCodes.length ? `${status}, codes: ${errorCodes.join(", ")}` : String(status);
  if (status === 401 || status === 403) {
    return `Embedding API request failed (${detail}). Verify CLOUDFLARE_ACCOUNT_ID and ensure CLOUDFLARE_API_TOKEN is active with Account > Workers AI: Read permission.`;
  }
  return `Embedding API request failed (${detail})`;
}

export function readWorkerName(wranglerPath = new URL("./wrangler.jsonc", import.meta.url)) {
  try {
    const raw = readFileSync(wranglerPath, "utf8");
    const withoutComments = raw.replace(
      /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
      (match) => (match.startsWith('"') ? match : ""),
    );
    const cleaned = withoutComments.replace(
      /"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g,
      (match) => (match.startsWith('"') ? match : ""),
    );
    const parsed = JSON.parse(cleaned);
    if (typeof parsed?.name === "string" && WORKER_NAME.test(parsed.name)) {
      return parsed.name;
    }
  } catch {
    // Fall back to the default Worker script name without leaking path or parse details.
  }
  return DEFAULT_WORKER_NAME;
}

export function remediationForFinding(finding) {
  switch (finding) {
    case "configuration_missing":
      return "Set both CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in repository Actions secrets.";
    case "invalid_token_format":
      return "Set CLOUDFLARE_API_TOKEN to a raw Cloudflare API token without whitespace or a Bearer prefix.";
    case "invalid_account_id_format":
      return "Set CLOUDFLARE_ACCOUNT_ID to the 32-character lowercase hexadecimal Cloudflare Account ID.";
    case "invalid_worker_name":
      return "Ensure wrangler.jsonc specifies a valid lowercase alphanumeric Worker name.";
    case "token_outside_validity_window":
      return "Renew or replace CLOUDFLARE_API_TOKEN; its validity window is expired or not yet active.";
    case "cloudflare_api_transport_error":
      return "Could not reach the Cloudflare API to verify credentials; retry the workflow.";
    case "token_verification_and_access_failed":
      return "CLOUDFLARE_API_TOKEN failed verification and resource checks. Ensure the token is active, matches CLOUDFLARE_ACCOUNT_ID, and has Account > Workers AI: Read (or Edit) and Account > Workers Scripts: Edit permissions.";
    case "active_token_workers_ai_and_script_access_denied":
      return "CLOUDFLARE_API_TOKEN is active, but Workers AI and Worker script checks failed. Confirm CLOUDFLARE_ACCOUNT_ID matches the token's account and grant Account > Workers AI: Read (or Edit) and Account > Workers Scripts: Edit.";
    case "active_token_workers_ai_access_denied":
    case "workers_ai_access_denied":
      return "Grant Account > Workers AI: Read (or Edit) scoped to CLOUDFLARE_ACCOUNT_ID on CLOUDFLARE_API_TOKEN.";
    case "active_token_worker_script_access_denied":
    case "worker_script_access_denied":
      return "Grant Account > Workers Scripts: Edit (and Zone > Workers Routes: Edit for custom domains) scoped to CLOUDFLARE_ACCOUNT_ID on CLOUDFLARE_API_TOKEN.";
    default:
      return "Verify CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN permissions in Cloudflare.";
  }
}

export async function diagnoseCloudflareAuth({
  token,
  accountId,
  workerName = DEFAULT_WORKER_NAME,
  fetchImpl = fetch,
} = {}) {
  const { configuration, issue } = validateCloudflareConfig({ token, accountId });
  const report = {
    configuration,
    verification: {},
    workersAi: {},
    workerScript: {},
    finding: issue ?? "token_verification_and_access_failed",
    ok: false,
  };

  if (issue) {
    return report;
  }

  if (typeof workerName !== "string" || !WORKER_NAME.test(workerName)) {
    report.finding = "invalid_worker_name";
    return report;
  }

  async function probe(path, kind) {
    try {
      const response = await fetchImpl(API + path, {
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      let payload;
      try {
        payload = await response.json();
      } catch {
        // Ignore non-JSON bodies so raw response data is never surfaced.
      }
      const result = {
        httpStatus: response.status,
        success: response.ok && payload?.success === true,
        errorCodes: Array.isArray(payload?.errors)
          ? payload.errors.map((error) => error?.code).filter(Number.isSafeInteger).slice(0, 5)
          : [],
      };
      if (kind === "token") {
        result.state = result.success && ["active", "disabled", "expired"].includes(payload?.result?.status)
          ? payload.result.status
          : "unverified";
        const dateFlag = (value, compare) => (
          typeof value === "string" && Number.isFinite(Date.parse(value))
            ? compare(Date.parse(value), Date.now())
            : null
        );
        result.expired = dateFlag(payload?.result?.expires_on, (date, now) => date <= now);
        result.notYetValid = dateFlag(payload?.result?.not_before, (date, now) => date > now);
      } else if (kind === "workersAi") {
        result.success = result.success && Array.isArray(payload?.result);
      }
      return result;
    } catch {
      return { transportError: true, success: false };
    }
  }

  report.verification.user = await probe("/user/tokens/verify", "token");
  if (report.verification.user.state !== "active") {
    report.verification.account = await probe(`/accounts/${accountId}/tokens/verify`, "token");
  }
  report.workersAi = await probe(`/accounts/${accountId}/ai/models/search?per_page=1`, "workersAi");
  report.workerScript = await probe(
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/settings`,
    "workerScript",
  );

  const verifications = Object.values(report.verification);
  const tokenActive = verifications.some((value) => value.state === "active");
  const outsideWindow = verifications.some((value) => value.expired === true || value.notYetValid === true);
  const transportError = Boolean(report.workersAi.transportError || report.workerScript.transportError);

  if (outsideWindow) {
    report.finding = "token_outside_validity_window";
  } else if (report.workersAi.success && report.workerScript.success) {
    report.finding = "workers_ai_and_script_read_access_confirmed";
    report.ok = true;
  } else if (transportError) {
    report.finding = "cloudflare_api_transport_error";
  } else if (!tokenActive && !report.workersAi.success && !report.workerScript.success) {
    report.finding = "token_verification_and_access_failed";
  } else if (!report.workersAi.success && !report.workerScript.success) {
    report.finding = "active_token_workers_ai_and_script_access_denied";
  } else if (!report.workersAi.success) {
    report.finding = tokenActive ? "active_token_workers_ai_access_denied" : "workers_ai_access_denied";
  } else if (report.workerScript.httpStatus === 404) {
    report.finding = "workers_ai_confirmed_worker_script_not_found";
    report.ok = true;
  } else {
    report.finding = tokenActive ? "active_token_worker_script_access_denied" : "worker_script_access_denied";
  }

  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = await diagnoseCloudflareAuth({
      token: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      workerName: readWorkerName(),
    });
    const output = JSON.stringify(report, null, 2);
    console.log(output);
    const remediation = report.ok ? null : remediationForFinding(report.finding);
    if (remediation) {
      console.error(remediation);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = [
        "### Cloudflare publish authentication",
        "",
        "Read-only checks (0 Neurons); no deployments or credential changes.",
        "",
        "```json",
        output,
        "```",
      ];
      if (remediation) {
        lines.push("", `> ${remediation}`);
      }
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    console.error("Cloudflare authentication diagnostic could not complete. No credentials were logged.");
    process.exitCode = 1;
  }
}
