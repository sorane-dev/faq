export const embeddingModel = "@cf/google/embeddinggemma-2";
export const rerankerModel = "@cf/baai/bge-reranker-base";
export const dimensions = 256;

const modelAllowedDimensions = new Map([
  ["amazon.titan-embed-text-v2:0", new Set([256, 512, 1024])],
  ["cohere.embed-v4:0", new Set([256, 512, 1024, 1536])],
]);

function contactHours(record) {
  return record.contact?.hours ? "受付時間 " + Array.from(record.contact.hours).slice(0, 100).join("") : "";
}

export function passage(record, length, separator = " ") {
  const fields = [record.question, record.detail || "", Array.from(record.answer).slice(0, length).join("")];
  const hours = contactHours(record);
  if (hours) fields.push(hours);
  return fields.join(separator);
}

export function documentInput(record) {
  return "title: " + record.question + " | text: " +
    [record.detail, Array.from(record.answer).slice(0, 180).join(""), contactHours(record)].filter(Boolean).join(" ");
}

export function normalizeVector(values, expectedDimensions = dimensions) {
  if (!values || values.length !== expectedDimensions) {
    throw new Error("Unexpected embedding dimensions");
  }
  let sum = 0;
  for (let i = 0; i < expectedDimensions; i++) {
    const value = values[i];
    if (!Number.isFinite(value)) throw new Error("Invalid embedding");
    sum += value * value;
  }
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm <= 0) throw new Error("Invalid embedding");
  const normalized = new Float32Array(expectedDimensions);
  for (let i = 0; i < expectedDimensions; i++) {
    normalized[i] = values[i] / norm;
  }
  return normalized;
}

export function decodeEmbedding(base64, expectedDimensions = dimensions) {
  const bytes = typeof Uint8Array.fromBase64 === "function"
    ? Uint8Array.fromBase64(base64)
    : Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  if (bytes.byteLength !== expectedDimensions * Float32Array.BYTES_PER_ELEMENT) {
    throw new Error("Unexpected embedding dimensions");
  }
  const vector = new Float32Array(bytes.buffer, bytes.byteOffset, expectedDimensions);
  return normalizeVector(vector, expectedDimensions);
}

export const semanticProfiles = Object.freeze({
  cloudflare: Object.freeze({
    id: "cloudflare",
    provider: "cloudflare",
    embeddingModel,
    rerankerModel,
    dimensions,
    batchSize: 64,
    concurrency: 4,
    formatDocument: documentInput,
    formatQuery: (query) => "task: search result | query: " + query,
  }),
  "bedrock-amazon": Object.freeze({
    id: "bedrock-amazon",
    provider: "bedrock",
    embeddingModel: "amazon.titan-embed-text-v2:0",
    rerankerModel: "amazon.rerank-v1:0",
    dimensions: 256,
    batchSize: 1,
    concurrency: 16,
    formatDocument: (record) => passage(record, 180, "\n"),
    formatQuery: (query) => query,
  }),
  "bedrock-cohere": Object.freeze({
    id: "bedrock-cohere",
    provider: "bedrock",
    embeddingModel: "cohere.embed-v4:0",
    rerankerModel: "cohere.rerank-v3-5:0",
    dimensions: 256,
    batchSize: 64,
    concurrency: 4,
    formatDocument: (record) => passage(record, 180, "\n"),
    formatQuery: (query) => query,
  }),
});

const profileAliases = Object.freeze({
  bedrock: "bedrock-amazon",
  aws: "bedrock-amazon",
});

export function resolveSemanticProfile(options = {}) {
  const requested = options.profile?.trim() || "cloudflare";
  const key = profileAliases[requested] ?? requested;
  const base = Object.hasOwn(semanticProfiles, key) ? semanticProfiles[key] : undefined;
  if (!base) {
    throw new Error(`Unknown semantic profile: ${requested}`);
  }

  const resolvedEmbeddingModel = options.embeddingModel?.trim() || base.embeddingModel;
  const resolvedRerankerModel = options.rerankerModel?.trim() || base.rerankerModel;
  const resolvedDimensions = options.dimensions !== undefined && options.dimensions !== ""
    ? Number(options.dimensions)
    : base.dimensions;

  if (!Number.isInteger(resolvedDimensions) || resolvedDimensions <= 0) {
    throw new Error(`Invalid embedding dimensions: ${options.dimensions}`);
  }
  const allowed = modelAllowedDimensions.get(resolvedEmbeddingModel);
  if (allowed && !allowed.has(resolvedDimensions)) {
    throw new Error(
      `Unsupported dimensions ${resolvedDimensions} for ${resolvedEmbeddingModel} (allowed: ${[...allowed].join(", ")})`,
    );
  }

  let inferredBatchSize = base.batchSize;
  let inferredConcurrency = base.concurrency;
  if (options.embeddingModel?.trim()) {
    if (resolvedEmbeddingModel.startsWith("amazon.titan-embed-text-v2")) {
      inferredBatchSize = 1;
      inferredConcurrency = 16;
    } else if (resolvedEmbeddingModel.startsWith("cohere.embed-")) {
      inferredBatchSize = 64;
      inferredConcurrency = 4;
    }
  }

  const resolvedBatchSize = options.batchSize !== undefined && options.batchSize !== ""
    ? Number(options.batchSize)
    : inferredBatchSize;
  const resolvedConcurrency = options.concurrency !== undefined && options.concurrency !== ""
    ? Number(options.concurrency)
    : inferredConcurrency;

  if (!Number.isInteger(resolvedBatchSize) || resolvedBatchSize <= 0) {
    throw new Error(`Invalid batchSize: ${options.batchSize}`);
  }
  if (!Number.isInteger(resolvedConcurrency) || resolvedConcurrency <= 0) {
    throw new Error(`Invalid concurrency: ${options.concurrency}`);
  }

  return Object.freeze({
    ...base,
    embeddingModel: resolvedEmbeddingModel,
    rerankerModel: resolvedRerankerModel,
    dimensions: resolvedDimensions,
    batchSize: resolvedBatchSize,
    concurrency: resolvedConcurrency,
  });
}

export function isDefaultCloudflareProfile(profile) {
  return profile?.provider === "cloudflare" &&
    profile.embeddingModel === embeddingModel &&
    profile.rerankerModel === rerankerModel &&
    profile.dimensions === dimensions;
}
