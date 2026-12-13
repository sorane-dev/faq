import { readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { decodeEmbedding, dimensions, documentInput, embeddingModel } from "./semantic.mjs";

const root = new URL("./dist/", import.meta.url);
const { index, vectors } = JSON.parse(await readFile(new URL("offline.json", root), "utf8"));
const records = JSON.parse(await readFile(new URL(index.slice(1), root), "utf8"));
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !/^[0-9a-f]{32}$/.test(account) || !token) {
  throw new Error("Set valid CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for embedding");
}
const modelUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${embeddingModel}`;
const output = new Float32Array(records.length * dimensions);
const batchSize = 64;
let next = 0;
let neurons = 0;

async function embed(input) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(modelUrl, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input, dimensions, encoding_format: "base64" }),
      signal: AbortSignal.timeout(45_000),
    }).catch(() => null);
    if (response?.ok) {
      const { success, result } = await response.json();
      if (success && result?.data?.length === input.length) return result;
      throw new Error("Embedding API returned an incomplete batch");
    }
    if (attempt === 3 || (response && response.status !== 429 && response.status < 500)) {
      throw new Error(`Embedding API request failed (${response?.status ?? "timeout"})`);
    }
    await response?.body?.cancel();
    await pause(1000 * 2 ** attempt);
  }
}

await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < records.length) {
    const start = next;
    next += batchSize;
    const batch = records.slice(start, start + batchSize).map(documentInput);
    const { data, usage } = await embed(batch);
    const indices = new Set(data.map(({ index }) => index));
    if (indices.size !== batch.length || !data.every(({ index }) => Number.isInteger(index) && index >= 0 && index < batch.length)) {
      throw new Error("Embedding API returned invalid batch indices");
    }
    for (const { index, embedding } of data) {
      output.set(decodeEmbedding(embedding), (start + index) * dimensions);
    }
    neurons += usage?.neurons ?? 0;
  }
}));
const target = new URL(vectors.slice(1), root);
const temporary = new URL(vectors.slice(1) + ".tmp", root);
await writeFile(temporary, Buffer.from(output.buffer));
await rename(temporary, target);
console.log(`Embedded ${records.length} public records (${neurons.toFixed(2)} Neurons)`);
