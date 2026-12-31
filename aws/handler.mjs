import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBedrockAI, createBedrockClient, DEFAULT_BEDROCK_REGION, validateAwsRegion } from "../bedrock.mjs";
import { contactThresholds, selectContact } from "../contact-routing/rank.mjs";
import { acceptsQuestionScore, questionThresholds } from "../question-relevance/policy.mjs";
import { resolveSemanticProfile } from "../semantic.mjs";
import { createWorker } from "../worker.mjs";
import { createStaticAssets, isBinaryContentType } from "./static-assets.mjs";

const faqRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseOptionalNumber(raw, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid numeric setting ${name}: ${raw}`);
  }
  return value;
}

export function createMemoryRateLimiter({ limit, windowSeconds = 60, maxKeys = 10_000 } = {}) {
  if (!limit || limit <= 0) return undefined;
  const windowMs = (windowSeconds > 0 ? windowSeconds : 60) * 1000;
  const buckets = new Map();

  return {
    async limit({ key }) {
      const now = Date.now();
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.windowStart >= windowMs) {
        if (buckets.size >= maxKeys) {
          for (const [entryKey, entry] of buckets) {
            if (now - entry.windowStart >= windowMs) buckets.delete(entryKey);
          }
          if (buckets.size >= maxKeys) buckets.clear();
        }
        buckets.set(key, { windowStart: now, count: 1 });
        return { success: true };
      }
      if (bucket.count >= limit) {
        return { success: false };
      }
      bucket.count++;
      return { success: true };
    },
  };
}

function resolveSafeOrigin(proto, candidateHost, fallbackHost) {
  for (const rawHost of [candidateHost, fallbackHost, "faq.sorane.dev"]) {
    const trimmed = typeof rawHost === "string" ? rawHost.trim() : "";
    if (!trimmed || /[/?#@\\\s]/.test(trimmed)) continue;
    try {
      const parsed = new URL(`${proto}://${trimmed}`);
      if (parsed.hostname && !parsed.username && !parsed.password && parsed.pathname === "/") {
        return parsed.origin;
      }
    } catch {
      // Fall back to next host candidate.
    }
  }
  return `${proto}://faq.sorane.dev`;
}

export function eventToRequest(event) {
  const isV2 = event?.version === "2.0" || Boolean(event?.requestContext?.http);
  const method = ((isV2 ? event.requestContext?.http?.method : event.httpMethod) ?? "GET").toUpperCase();
  const rawPath = (isV2 ? event.rawPath : event.path) || "/";

  const headers = new Headers();
  if (!isV2 && event?.multiValueHeaders) {
    for (const [name, values] of Object.entries(event.multiValueHeaders)) {
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (value !== undefined && value !== null) headers.append(name, String(value));
      }
    }
  }
  if (event?.headers) {
    for (const [name, value] of Object.entries(event.headers)) {
      if (value !== undefined && value !== null && !headers.has(name)) {
        headers.set(name, String(value));
      }
    }
  }
  if (isV2 && Array.isArray(event?.cookies) && event.cookies.length && !headers.has("cookie")) {
    headers.set("cookie", event.cookies.join("; "));
  }

  let queryString = "";
  if (isV2 && typeof event?.rawQueryString === "string" && event.rawQueryString) {
    queryString = event.rawQueryString;
  } else if (!isV2 && event?.multiValueQueryStringParameters) {
    const params = new URLSearchParams();
    for (const [name, values] of Object.entries(event.multiValueQueryStringParameters)) {
      if (!Array.isArray(values)) continue;
      for (const value of values) params.append(name, value ?? "");
    }
    queryString = params.toString();
  } else if (event?.queryStringParameters) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(event.queryStringParameters)) {
      if (value !== undefined && value !== null) params.append(name, String(value));
    }
    queryString = params.toString();
  }

  const forwardedProto = headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const proto = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : "https";
  const origin = resolveSafeOrigin(proto, headers.get("host"), event?.requestContext?.domainName);
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const url = `${origin}${normalizedPath}${queryString ? `?${queryString}` : ""}`;

  let body;
  if (method !== "GET" && method !== "HEAD" && event?.body !== undefined && event?.body !== null) {
    body = event.isBase64Encoded
      ? Buffer.from(event.body, "base64")
      : Buffer.from(String(event.body), "utf8");
  }

  const sourceIp = (isV2 ? event?.requestContext?.http?.sourceIp : event?.requestContext?.identity?.sourceIp) ?? "";
  return {
    request: new Request(url, { method, headers, body }),
    sourceIp: String(sourceIp),
    isV2,
  };
}

export async function responseToResult(response, { isV2 = false, method = "GET" } = {}) {
  const headers = {};
  const multiValueHeaders = {};

  for (const [name, value] of response.headers.entries()) {
    headers[name] = value;
    multiValueHeaders[name] = [value];
  }
  const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  if (cookies.length) {
    multiValueHeaders["set-cookie"] = cookies;
    headers["set-cookie"] = cookies[0];
  }

  if (method === "HEAD" || response.status === 204 || response.status === 304) {
    return {
      statusCode: response.status,
      headers,
      ...(isV2 ? {} : { multiValueHeaders }),
      body: "",
      isBase64Encoded: false,
    };
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0) {
    return {
      statusCode: response.status,
      headers,
      ...(isV2 ? {} : { multiValueHeaders }),
      body: "",
      isBase64Encoded: false,
    };
  }

  const binary = isBinaryContentType(response.headers.get("content-type"));
  return {
    statusCode: response.status,
    headers,
    ...(isV2 ? {} : { multiValueHeaders }),
    body: binary ? bytes.toString("base64") : bytes.toString("utf8"),
    isBase64Encoded: binary,
  };
}

function createLambdaResponseHandler({
  assetsDir,
  env = process.env,
  bedrockClient,
  fetch: fetchImpl,
  logger,
} = {}) {
  const configuredAssets = assetsDir ?? env.FAQ_ASSETS_DIR?.trim();
  const resolvedAssetsDir = configuredAssets
    ? (isAbsolute(configuredAssets) ? configuredAssets : resolve(faqRoot, configuredAssets))
    : join(faqRoot, "dist");

  const semantic = resolveSemanticProfile({
    profile: env.FAQ_AI_PROFILE?.trim() || "bedrock-amazon",
    embeddingModel: env.FAQ_EMBEDDING_MODEL,
    rerankerModel: env.FAQ_RERANKER_MODEL,
    dimensions: env.FAQ_EMBEDDING_DIMENSIONS,
  });

  const qThresholds = Object.freeze({
    minCosine: parseOptionalNumber(env.FAQ_QUESTION_MIN_COSINE, "FAQ_QUESTION_MIN_COSINE") ?? questionThresholds.minCosine,
    minReranker: parseOptionalNumber(env.FAQ_QUESTION_MIN_RERANKER, "FAQ_QUESTION_MIN_RERANKER") ?? questionThresholds.minReranker,
    strongCosine: parseOptionalNumber(env.FAQ_QUESTION_STRONG_COSINE, "FAQ_QUESTION_STRONG_COSINE") ?? questionThresholds.strongCosine,
  });

  const cThresholds = Object.freeze({
    minCosine: parseOptionalNumber(env.FAQ_CONTACT_MIN_COSINE, "FAQ_CONTACT_MIN_COSINE") ?? contactThresholds.minCosine,
    minMargin: parseOptionalNumber(env.FAQ_CONTACT_MIN_MARGIN, "FAQ_CONTACT_MIN_MARGIN") ?? contactThresholds.minMargin,
  });

  const requireNoInvocationLogging = env.FAQ_REQUIRE_NO_BEDROCK_LOGGING !== "false";
  let AI;
  if (env.FAQ_DISABLE_AI !== "true" && semantic.provider === "bedrock") {
    if (bedrockClient) {
      AI = createBedrockAI({ client: bedrockClient, profile: semantic, requireNoInvocationLogging });
    } else {
      const hasKeys = Boolean(env.AWS_ACCESS_KEY_ID?.trim() && env.AWS_SECRET_ACCESS_KEY?.trim());
      const bearerToken = env.AWS_BEARER_TOKEN_BEDROCK?.trim();
      if (hasKeys || bearerToken) {
        const region = env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || DEFAULT_BEDROCK_REGION;
        const allowedRegions = env.FAQ_AWS_ALLOWED_REGIONS
          ? env.FAQ_AWS_ALLOWED_REGIONS.split(",").map((entry) => entry.trim()).filter(Boolean)
          : undefined;
        validateAwsRegion(region, allowedRegions);
        const timeoutMs = parseOptionalNumber(env.FAQ_BEDROCK_TIMEOUT_MS, "FAQ_BEDROCK_TIMEOUT_MS") ?? 2500;
        const client = createBedrockClient({
          region,
          allowedRegions,
          bearerToken: !hasKeys ? bearerToken : undefined,
          getCredentials: hasKeys
            ? () => ({
              accessKeyId: env.AWS_ACCESS_KEY_ID.trim(),
              secretAccessKey: env.AWS_SECRET_ACCESS_KEY.trim(),
              ...(env.AWS_SESSION_TOKEN?.trim() ? { sessionToken: env.AWS_SESSION_TOKEN.trim() } : {}),
            })
            : undefined,
          ...(fetchImpl ? { fetch: fetchImpl } : {}),
          timeoutMs,
          maxRetries: 1,
          baseDelayMs: 100,
        });
        AI = createBedrockAI({ client, profile: semantic, requireNoInvocationLogging });
      }
    }
  }

  const ASSETS = createStaticAssets(resolvedAssetsDir);
  const rateLimit = parseOptionalNumber(env.FAQ_LAMBDA_RATE_LIMIT, "FAQ_LAMBDA_RATE_LIMIT") ?? 30;
  const rateWindow = parseOptionalNumber(env.FAQ_LAMBDA_RATE_WINDOW_SEC, "FAQ_LAMBDA_RATE_WINDOW_SEC") ?? 60;
  const SEARCH_LIMIT = createMemoryRateLimiter({ limit: rateLimit, windowSeconds: rateWindow });
  const feedbackRateLimit = parseOptionalNumber(env.FAQ_LAMBDA_FEEDBACK_RATE_LIMIT, "FAQ_LAMBDA_FEEDBACK_RATE_LIMIT") ?? 20;
  const feedbackRateWindow = parseOptionalNumber(env.FAQ_LAMBDA_FEEDBACK_RATE_WINDOW_SEC, "FAQ_LAMBDA_FEEDBACK_RATE_WINDOW_SEC") ?? 60;
  const FEEDBACK_LIMIT = createMemoryRateLimiter({ limit: feedbackRateLimit, windowSeconds: feedbackRateWindow });
  const workerLogger = logger ?? (env.FAQ_LOG_LEVEL?.trim().toLowerCase() === "silent" ? () => {} : undefined);

  const worker = createWorker({
    semantic,
    acceptQuestionResult: (_, cosine, score, options) => acceptsQuestionScore(cosine, score, qThresholds, options),
    selectContactResult: (ranked) => selectContact(ranked, cThresholds),
    getClientIp: (_request, workerEnv) => workerEnv.__clientIp ?? "",
    ...(workerLogger ? { logger: workerLogger } : {}),
  });

  return async function lambdaHandler(event) {
    const { request, sourceIp, isV2 } = eventToRequest(event);
    const response = await worker.fetch(request, {
      ASSETS,
      AI,
      SEARCH_LIMIT,
      FEEDBACK_LIMIT,
      __clientIp: sourceIp,
    });
    return { response, isV2, method: request.method };
  };
}

export function createLambdaHandler(options) {
  const serve = createLambdaResponseHandler(options);
  return async (event) => {
    const { response, isV2, method } = await serve(event);
    return responseToResult(response, { isV2, method });
  };
}

export function createStreamingHandler(runtime, options) {
  let serve;
  return runtime.streamifyResponse(async (event, output) => {
    serve ??= createLambdaResponseHandler(options);
    const { response, method } = await serve(event);
    const headers = Object.fromEntries(response.headers);
    const cookies = response.headers.getSetCookie();
    delete headers["set-cookie"];
    const stream = runtime.HttpResponseStream.from(output, { statusCode: response.status, headers, cookies });
    const body = method !== "HEAD" && response.body ? Readable.fromWeb(response.body) : Readable.from([]);
    await pipeline(body, stream);
  });
}

export const streamingHandler = globalThis.awslambda && createStreamingHandler(globalThis.awslambda);

// Retain the buffered adapter for existing callers and local API Gateway fixtures.
let bufferedHandler;
export function handler(event) {
  bufferedHandler ??= createLambdaHandler();
  return bufferedHandler(event);
}
