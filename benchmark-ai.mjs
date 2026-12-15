import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { resolveAwsAuth } from "./aws-credentials.mjs";
import { createBedrockAI, createBedrockClient } from "./bedrock.mjs";
import { decodeEmbedding, resolveSemanticProfile } from "./semantic.mjs";

export async function createBenchmarkAI(cache, options = {}) {
  await mkdir(cache, { recursive: true });
  const profile = options.profile ?? resolveSemanticProfile();
  const calls = new Map();
  const usage = { requests: 0, neurons: 0, inputTokens: 0, rerankQueries: 0 };

  if (profile.provider === "cloudflare") {
    function runAI(model, input) {
      const key = createHash("sha256").update(JSON.stringify([model, input])).digest("hex");
      if (!calls.has(key)) calls.set(key, infer());
      return calls.get(key);

      async function infer() {
        const path = join(cache, key + ".json");
        const cached = await readFile(path, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (cached) return JSON.parse(cached);
        const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
        assert.ok(account && /^[0-9a-f]{32}$/.test(account) && token, "Set Workers AI account and token");
        const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`;
        for (let attempt = 0; ; attempt++) {
          const response = await fetch(url, {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(45_000),
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(input),
          });
          if (response.ok) {
            const { success, result } = await response.json();
            assert.ok(success && result, `No inference result for ${model}`);
            usage.requests++;
            usage.neurons += result.usage?.neurons ?? 0;
            await writeFile(path, JSON.stringify(result));
            return result;
          }
          await response.body?.cancel();
          if (attempt === 3 || (response.status !== 429 && response.status < 500)) {
            throw new Error(`Inference failed for ${model}: HTTP ${response.status}`);
          }
          await pause(1000 * 2 ** attempt);
        }
      }
    }

    const ai = {
      run: runAI,
      async embedQuery(query) {
        const result = await runAI(profile.embeddingModel, {
          input: [profile.formatQuery(query)],
          dimensions: profile.dimensions,
          encoding_format: "base64",
        });
        return decodeEmbedding(result.data[0].embedding, profile.dimensions);
      },
      async rerank(query, passages) {
        const { response } = await runAI(profile.rerankerModel, {
          query,
          contexts: passages.map((text) => ({ text })),
          top_k: passages.length,
        });
        return response;
      },
    };

    return { runAI, ai, usage, waitForCalls: () => Promise.all(calls.values()) };
  }

  if (profile.provider === "bedrock") {
    const bedrockClient = options.bedrockClient ?? createBedrockClient(resolveAwsAuth({ region: options.region }));

    function cachedBedrock(op, modelId, params, execute) {
      const key = createHash("sha256")
        .update(JSON.stringify(["bedrock", bedrockClient.region, op, modelId, params]))
        .digest("hex");
      if (!calls.has(key)) {
        calls.set(key, (async () => {
          const path = join(cache, key + ".json");
          const cached = await readFile(path, "utf8").catch((error) => {
            if (error.code !== "ENOENT") throw error;
          });
          if (cached) return JSON.parse(cached);
          const result = await execute();
          await writeFile(path, JSON.stringify(result));
          return result;
        })());
      }
      return calls.get(key);
    }

    const ai = {
      async embedQuery(query) {
        const formatted = profile.formatQuery ? profile.formatQuery(query) : query;
        const cached = await cachedBedrock(
          "embed",
          profile.embeddingModel,
          { query: formatted, dimensions: profile.dimensions },
          async () => {
            let callTokens = 0;
            const bedrockAI = createBedrockAI({
              client: bedrockClient,
              profile,
              onUsage(event) {
                usage.requests += event.requests ?? 0;
                if (event.type === "embed") {
                  callTokens += event.inputTokens ?? 0;
                  usage.inputTokens += event.inputTokens ?? 0;
                }
              },
            });
            const vector = await bedrockAI.embedQuery(query);
            return { vector: Array.from(vector), inputTokens: callTokens };
          },
        );
        assert.equal(cached.vector.length, profile.dimensions, "Cached embedding dimensions mismatch");
        return Float32Array.from(cached.vector);
      },
      async rerank(query, passages) {
        const cached = await cachedBedrock(
          "rerank",
          profile.rerankerModel,
          { query, passages },
          async () => {
            const bedrockAI = createBedrockAI({
              client: bedrockClient,
              profile,
              onUsage(event) {
                usage.requests += event.requests ?? 0;
                if (event.type === "rerank") {
                  usage.rerankQueries += event.rerankQueries ?? 0;
                }
              },
            });
            const response = await bedrockAI.rerank(query, passages);
            return { response };
          },
        );
        return cached.response;
      },
    };

    return {
      runAI() {
        throw new Error("runAI() is only supported for Cloudflare Workers AI profile; use ai.embedQuery / ai.rerank");
      },
      ai,
      usage,
      waitForCalls: () => Promise.all(calls.values()),
    };
  }

  throw new Error(`Unsupported benchmark AI provider: ${profile.provider}`);
}
