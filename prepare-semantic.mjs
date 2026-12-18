import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolveAwsAuth } from "./aws-credentials.mjs";
import { createBedrockAI, createBedrockClient } from "./bedrock.mjs";
import {
  formatCloudflareEmbeddingError,
  readCloudflareErrorCodes,
  validateCloudflareConfig,
} from "./cloudflare-auth.mjs";
import { decodeEmbedding } from "./semantic.mjs";
import { parseSemanticCliArgs, resolveAssetPath, resolveVectorsPath } from "./semantic-cli.mjs";

const { profile, region, assetsDir, vectorsPath, concurrency } = parseSemanticCliArgs(process.argv.slice(2));
const resolvedAssetsDir = assetsDir ? resolve(assetsDir) : fileURLToPath(new URL("./dist/", import.meta.url));
const files = JSON.parse(await readFile(join(resolvedAssetsDir, "offline.json"), "utf8"));
const records = JSON.parse(await readFile(resolveAssetPath(resolvedAssetsDir, files.index), "utf8"));
const target = resolveVectorsPath(resolvedAssetsDir, files, profile, vectorsPath, { forWrite: true });
await mkdir(dirname(target), { recursive: true });

const output = new Float32Array(records.length * profile.dimensions);
let next = 0;

if (profile.provider === "cloudflare") {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const { issue } = validateCloudflareConfig({ token, accountId: account });
  if (issue === "invalid_token_format") {
    throw new Error("CLOUDFLARE_API_TOKEN must be a raw Cloudflare API token without whitespace or Bearer prefix");
  }
  if (issue) {
    throw new Error("Set valid CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for embedding");
  }
  const modelUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${profile.embeddingModel}`;
  let neurons = 0;

  async function embed(input) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(modelUrl, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ input, dimensions: profile.dimensions, encoding_format: "base64" }),
        signal: AbortSignal.timeout(45_000),
      }).catch(() => null);
      if (response?.ok) {
        const { success, result } = await response.json();
        if (success && result?.data?.length === input.length) return result;
        throw new Error("Embedding API returned an incomplete batch");
      }
      if (attempt === 3 || (response && response.status !== 429 && response.status < 500)) {
        const errorCodes = await readCloudflareErrorCodes(response);
        throw new Error(formatCloudflareEmbeddingError(response?.status, errorCodes));
      }
      await response?.body?.cancel();
      await pause(1000 * 2 ** attempt);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < records.length) {
      const start = next;
      next += profile.batchSize;
      const batch = records.slice(start, start + profile.batchSize).map(profile.formatDocument);
      const { data, usage } = await embed(batch);
      const indices = new Set(data.map(({ index }) => index));
      if (indices.size !== batch.length || !data.every(({ index }) => Number.isInteger(index) && index >= 0 && index < batch.length)) {
        throw new Error("Embedding API returned invalid batch indices");
      }
      for (const { index, embedding } of data) {
        output.set(decodeEmbedding(embedding, profile.dimensions), (start + index) * profile.dimensions);
      }
      neurons += usage?.neurons ?? 0;
    }
  }));

  const temporary = target + ".tmp";
  await writeFile(temporary, Buffer.from(output.buffer));
  await rename(temporary, target);
  console.log(`Embedded ${records.length} public records (${neurons.toFixed(2)} Neurons) -> ${target}`);
} else if (profile.provider === "bedrock") {
  const auth = resolveAwsAuth({ region });
  const client = createBedrockClient(auth);
  let requests = 0;
  let inputTokens = 0;
  const ai = createBedrockAI({
    client,
    profile,
    onUsage(event) {
      requests += event.requests ?? 0;
      if (event.type === "embed") inputTokens += event.inputTokens ?? 0;
    },
  });

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < records.length) {
      const start = next;
      next += profile.batchSize;
      const batch = records.slice(start, start + profile.batchSize).map(profile.formatDocument);
      const vectorsBatch = await ai.embedDocuments(batch);
      for (let idx = 0; idx < vectorsBatch.length; idx++) {
        output.set(vectorsBatch[idx], (start + idx) * profile.dimensions);
      }
    }
  }));

  const temporary = target + ".tmp";
  await writeFile(temporary, Buffer.from(output.buffer));
  await rename(temporary, target);
  console.log(
    `Embedded ${records.length} public records with ${profile.embeddingModel} ` +
      `(${profile.dimensions}d, ${client.region}, ${requests} requests, ${inputTokens} tokens) -> ${target}`,
  );
} else {
  throw new Error(`Unsupported embedding provider: ${profile.provider}`);
}
