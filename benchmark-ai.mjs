import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

export async function createBenchmarkAI(cache) {
  await mkdir(cache, { recursive: true });
  const calls = new Map();
  const usage = { requests: 0, neurons: 0 };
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

  return { runAI, usage, waitForCalls: () => Promise.all(calls.values()) };
}
