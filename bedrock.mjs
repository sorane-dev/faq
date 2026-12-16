import { normalizeVector } from "./semantic.mjs";

export const DEFAULT_BEDROCK_REGION = "ap-northeast-1";

const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const encoder = new TextEncoder();

export function validateAwsRegion(region, allowedRegions) {
  if (typeof region !== "string" || !AWS_REGION_PATTERN.test(region)) {
    throw new Error(`Invalid AWS region: ${region}`);
  }
  if (allowedRegions) {
    const allowed = allowedRegions instanceof Set ? allowedRegions : new Set(allowedRegions);
    if (allowed.size > 0 && !allowed.has(region)) {
      throw new Error(`AWS region ${region} is not allowed (allowed: ${[...allowed].join(", ")})`);
    }
  }
  return region;
}

export function awsUriEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function toHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function sha256Hex(bytes) {
  return toHex(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

async function hmacSha256(keyBytes, message) {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const data = typeof message === "string" ? encoder.encode(message) : message;
  return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", cryptoKey, data));
}

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function canonicalizeHeaders(headers) {
  const keys = Object.keys(headers).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = keys.map((key) => `${key}:${headers[key]}\n`).join("");
  const signedHeaders = keys.join(";");
  return { canonicalHeaders, signedHeaders };
}

export async function signAwsV4({
  method = "POST",
  url,
  region,
  service = "bedrock",
  headers = {},
  body = "",
  credentials,
  now = new Date(),
}) {
  validateAwsRegion(region);
  if (!credentials?.accessKeyId || !credentials?.secretAccessKey) {
    throw new Error("AWS credentials with accessKeyId and secretAccessKey are required for SigV4");
  }
  const target = url instanceof URL ? url : new URL(url);
  const httpMethod = method.toUpperCase();
  const amzDate = formatAmzDate(now instanceof Date ? now : new Date(now));
  const dateStamp = amzDate.slice(0, 8);
  const bodyBytes = body instanceof Uint8Array
    ? body
    : encoder.encode(typeof body === "string" ? body : JSON.stringify(body));
  const payloadHash = await sha256Hex(bodyBytes);

  const normalizedHeaders = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined || rawValue === null) continue;
    const key = rawKey.toLowerCase();
    if (key === "authorization") continue;
    normalizedHeaders[key] = String(rawValue).trim().replace(/\s+/g, " ");
  }
  normalizedHeaders.host = target.host;
  normalizedHeaders["x-amz-date"] = amzDate;
  normalizedHeaders["x-amz-content-sha256"] = payloadHash;
  if (credentials.sessionToken) {
    normalizedHeaders["x-amz-security-token"] = String(credentials.sessionToken).trim();
  }

  const rawPath = target.pathname || "/";
  const canonicalUri = rawPath.split("/").map(awsUriEncode).join("/") || "/";
  const queryPairs = [...target.searchParams.entries()]
    .map(([key, value]) => [awsUriEncode(key), awsUriEncode(value)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQueryString = queryPairs.map(([key, value]) => `${key}=${value}`).join("&");

  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(normalizedHeaders);
  const canonicalRequest = [
    httpMethod,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const canonicalRequestHash = await sha256Hex(encoder.encode(canonicalRequest));
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    canonicalRequestHash,
  ].join("\n");

  const kDate = await hmacSha256(encoder.encode("AWS4" + credentials.secretAccessKey), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));
  const authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    headers: { ...normalizedHeaders, authorization },
    canonicalRequest,
    stringToSign,
    authorization,
  };
}

const MAX_RETRY_DELAY_MS = 10_000;
const MAX_RERANK_PAGES = 20;

export function parseRetryAfterMs(headerValue, maxDelayMs = MAX_RETRY_DELAY_MS) {
  if (headerValue === undefined || headerValue === null) return 0;
  const raw = String(headerValue).trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return 0;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.ceil(seconds * 1000), maxDelayMs);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function createBedrockClient({
  region = DEFAULT_BEDROCK_REGION,
  allowedRegions,
  getCredentials,
  bearerToken,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 45_000,
  maxRetries = 3,
  baseDelayMs = 1000,
  now = () => new Date(),
} = {}) {
  validateAwsRegion(region, allowedRegions);
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch implementation is required");
  }

  async function resolveCredentials() {
    if (!getCredentials) return null;
    return typeof getCredentials === "function" ? getCredentials() : getCredentials;
  }

  async function request({ hostPrefix, path, method = "POST", body, timeoutMs: requestTimeoutMs = timeoutMs, signal }) {
    const url = new URL(`https://${hostPrefix}.${region}.amazonaws.com${path}`);
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const baseHeaders = {
      "content-type": "application/json",
      accept: "application/json",
    };

    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let headers;
      if (bearerToken) {
        headers = { ...baseHeaders, authorization: `Bearer ${bearerToken}` };
      } else {
        const credentials = await resolveCredentials();
        const timestamp = typeof now === "function" ? now() : now;
        const signed = await signAwsV4({
          method,
          url,
          region,
          service: "bedrock",
          headers: baseHeaders,
          body: payload,
          credentials,
          now: timestamp,
        });
        headers = signed.headers;
      }

      const attemptTimeout = AbortSignal.timeout(requestTimeoutMs);
      const response = await fetchImpl(url.toString(), {
        method,
        redirect: "error",
        headers,
        body: payload,
        signal: signal ? AbortSignal.any([signal, attemptTimeout]) : attemptTimeout,
      }).catch(() => null);

      signal?.throwIfAborted();
      if (response?.ok) {
        try {
          return await response.json();
        } catch (error) {
          throw new Error(`Bedrock ${hostPrefix} returned invalid JSON: ${error.message}`);
        }
      }

      const retryable = !response || response.status === 408 || response.status === 429 || response.status >= 500;
      if (attempt < maxRetries && retryable) {
        const retryAfterMs = response?.headers ? parseRetryAfterMs(response.headers.get("Retry-After")) : 0;
        await response?.body?.cancel().catch(() => {});
        const baseBackoff = baseDelayMs > 0 ? Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS) : 0;
        const jitterMs = baseBackoff > 0 ? Math.floor(Math.random() * baseBackoff * 0.25) : 0;
        const delayMs = Math.max(Math.min(baseBackoff + jitterMs, MAX_RETRY_DELAY_MS), retryAfterMs);
        await sleep(delayMs, signal);
        continue;
      }

      const detail = response ? (await response.text().catch(() => "")).slice(0, 300).trim() : "timeout or network error";
      const status = response ? `HTTP ${response.status}` : "network error";
      throw new Error(`Bedrock ${hostPrefix} request failed (${status})${detail ? `: ${detail}` : ""}`);
    }
  }

  async function invokeModel(modelId, payload, options = {}) {
    if (!modelId) throw new Error("Bedrock modelId is required");
    return request({
      hostPrefix: "bedrock-runtime",
      path: `/model/${awsUriEncode(modelId)}/invoke`,
      body: payload,
      timeoutMs: options.timeoutMs, signal: options.signal,
    });
  }

  async function rerank({ modelId, query, documents, numberOfResults, timeoutMs: reqTimeoutMs, signal }) {
    if (!modelId) throw new Error("Bedrock reranker modelId is required");
    const modelArn = `arn:aws:bedrock:${region}::foundation-model/${modelId}`;
    const targetCount = numberOfResults ?? documents.length;
    const allResults = [];
    let nextToken;
    let pageCount = 0;

    do {
      if (pageCount >= MAX_RERANK_PAGES) {
        throw new Error(`Bedrock rerank exceeded pagination limit (${MAX_RERANK_PAGES} pages)`);
      }
      pageCount++;
      const response = await request({
        hostPrefix: "bedrock-agent-runtime",
        path: "/rerank",
        body: {
          queries: [{ type: "TEXT", textQuery: { text: query } }],
          rerankingConfiguration: {
            type: "BEDROCK_RERANKING_MODEL",
            bedrockRerankingConfiguration: {
              modelConfiguration: { modelArn },
              numberOfResults: targetCount,
            },
          },
          sources: documents.map((text) => ({
            type: "INLINE",
            inlineDocumentSource: { type: "TEXT", textDocument: { text } },
          })),
          ...(nextToken ? { nextToken } : {}),
        },
        timeoutMs: reqTimeoutMs, signal,
      });
      if (!Array.isArray(response?.results)) {
        throw new Error("Bedrock rerank response missing results array");
      }
      allResults.push(...response.results);
      nextToken = response.nextToken;
    } while (nextToken);

    return { results: allResults };
  }

  return {
    region,
    invokeModel,
    rerank,
    async assertNoInvocationLogging(signal) {
      const result = await request({ hostPrefix: "bedrock", path: "/logging/modelinvocations", method: "GET", signal });
      const config = result?.loggingConfig;
      if (!result || typeof result !== "object" || Array.isArray(result) ||
          (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config) ||
            Object.entries(config).some(([name, enabled]) => name.endsWith("DataDeliveryEnabled") && enabled !== false)))) {
        throw new Error("Bedrock invocation logging is enabled or its state is unknown");
      }
    },
  };
}

export function createBedrockAI({ client, profile, onUsage, requireNoInvocationLogging = false } = {}) {
  if (!client || typeof client.invokeModel !== "function" || typeof client.rerank !== "function") {
    throw new Error("A Bedrock client from createBedrockClient() is required");
  }
  if (!profile || profile.provider !== "bedrock") {
    throw new Error("A Bedrock semantic profile is required");
  }

  async function embedBatch(texts, inputType, signal) {
    if (!Array.isArray(texts) || !texts.length) return [];
    const modelId = profile.embeddingModel;
    let vectors;
    let requests = 0;
    let inputTokens = 0;

    if (modelId.startsWith("amazon.titan-embed-text-v2")) {
      vectors = [];
      for (const text of texts) {
        const res = await client.invokeModel(modelId, {
          inputText: text,
          dimensions: profile.dimensions,
          normalize: true,
        }, { signal });
        requests++;
        inputTokens += Number(res?.inputTextTokenCount ?? 0);
        if (!Array.isArray(res?.embedding)) {
          throw new Error(`Unexpected Titan embedding response from ${modelId}`);
        }
        vectors.push(normalizeVector(res.embedding, profile.dimensions));
      }
    } else if (modelId.startsWith("cohere.embed-v4")) {
      const res = await client.invokeModel(modelId, {
        texts,
        input_type: inputType,
        embedding_types: ["float"],
        output_dimension: profile.dimensions,
        truncate: "RIGHT",
      }, { signal });
      requests++;
      inputTokens += Number(res?.meta?.billed_units?.input_tokens ?? 0);
      const raw = res?.embeddings?.float;
      if (!Array.isArray(raw) || raw.length !== texts.length) {
        throw new Error(`Unexpected Cohere Embed v4 response from ${modelId}`);
      }
      vectors = raw.map((vec) => normalizeVector(vec, profile.dimensions));
    } else if (modelId.startsWith("cohere.embed-")) {
      const res = await client.invokeModel(modelId, {
        texts,
        input_type: inputType,
        truncate: "END",
      }, { signal });
      requests++;
      inputTokens += Number(res?.meta?.billed_units?.input_tokens ?? 0);
      const raw = Array.isArray(res?.embeddings) ? res.embeddings : res?.embeddings?.float;
      if (!Array.isArray(raw) || raw.length !== texts.length) {
        throw new Error(`Unexpected Cohere embedding response from ${modelId}`);
      }
      vectors = raw.map((vec) => normalizeVector(vec, profile.dimensions));
    } else {
      throw new Error(`Unsupported Bedrock embedding model: ${modelId}`);
    }

    onUsage?.({ type: "embed", requests, inputTokens });
    return vectors;
  }

  return {
    provider: "bedrock",
    region: client.region,
    profile,
    embedDocuments(texts) {
      return embedBatch(texts, "search_document");
    },
    async embedQuery(query, signal) {
      if (requireNoInvocationLogging) await client.assertNoInvocationLogging(signal);
      const formatted = profile.formatQuery ? profile.formatQuery(query) : query;
      const [vector] = await embedBatch([formatted], "search_query", signal);
      return vector;
    },
    async rerank(query, documents, signal) {
      if (!documents.length) return [];
      const res = await client.rerank({
        modelId: profile.rerankerModel,
        query,
        documents,
        numberOfResults: documents.length, signal,
      });
      onUsage?.({ type: "rerank", requests: 1, rerankQueries: 1 });
      return res.results.map(({ index, relevanceScore }) => {
        if (!Number.isInteger(index) || !Number.isFinite(relevanceScore)) {
          throw new Error("Bedrock rerank returned an invalid result entry");
        }
        return { id: index, score: relevanceScore };
      });
    },
  };
}
