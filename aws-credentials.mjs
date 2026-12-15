import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_BEDROCK_REGION, validateAwsRegion } from "./bedrock.mjs";

const execFileAsync = promisify(execFileCallback);

export function resolveAwsAuth({
  env = process.env,
  execFile = execFileAsync,
  region: regionOverride,
} = {}) {
  const region = regionOverride?.trim() ||
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    DEFAULT_BEDROCK_REGION;
  const allowedRegions = env.FAQ_AWS_ALLOWED_REGIONS
    ? env.FAQ_AWS_ALLOWED_REGIONS.split(",").map((entry) => entry.trim()).filter(Boolean)
    : undefined;
  validateAwsRegion(region, allowedRegions);

  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  const sessionToken = env.AWS_SESSION_TOKEN?.trim();
  const bearerToken = env.AWS_BEARER_TOKEN_BEDROCK?.trim();

  if (bearerToken && !accessKeyId) {
    return { region, bearerToken };
  }

  if (accessKeyId && secretAccessKey) {
    return {
      region,
      getCredentials: () => ({
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
      }),
    };
  }

  let cached = null;
  let expiresAt = 0;
  let pending = null;

  async function refreshCredentials() {
    let stdout;
    try {
      const result = await execFile("aws", ["configure", "export-credentials", "--format", "process"], {
        env: { ...env },
        timeout: 15_000,
      });
      stdout = result.stdout;
    } catch (error) {
      throw new Error(
        `AWS credentials not configured for Bedrock in ${region}. ` +
          `Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (with optional AWS_SESSION_TOKEN), ` +
          `set AWS_BEARER_TOKEN_BEDROCK, or authenticate AWS CLI (e.g. "aws sso login") ` +
          `so "aws configure export-credentials --format process" succeeds. (${error.message})`,
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch (error) {
      throw new Error(`Invalid JSON from "aws configure export-credentials": ${error.message}`);
    }

    const exportedAccessKey = parsed?.AccessKeyId ?? parsed?.accessKeyId;
    const exportedSecretKey = parsed?.SecretAccessKey ?? parsed?.secretAccessKey;
    const exportedSessionToken = parsed?.SessionToken ?? parsed?.sessionToken;
    const expiration = parsed?.Expiration ?? parsed?.expiration;

    if (!exportedAccessKey || !exportedSecretKey) {
      throw new Error("AWS CLI export-credentials output missing AccessKeyId or SecretAccessKey");
    }

    cached = {
      accessKeyId: exportedAccessKey,
      secretAccessKey: exportedSecretKey,
      ...(exportedSessionToken ? { sessionToken: exportedSessionToken } : {}),
    };
    expiresAt = expiration ? Date.parse(expiration) : Number.POSITIVE_INFINITY;
    return cached;
  }

  return {
    region,
    async getCredentials() {
      if (cached && Date.now() < expiresAt - 60_000) {
        return cached;
      }
      if (!pending) {
        pending = refreshCredentials().finally(() => {
          pending = null;
        });
      }
      return pending;
    },
  };
}
