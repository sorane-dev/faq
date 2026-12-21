import { deployVersion } from "./deploy-version.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { artifactDigest } from "./artifact-digest.mjs";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const config = json("wrangler.jsonc");
assert.equal(config.observability.redact_query_string, true);
assert.equal(config.observability.logs.invocation_logs, false);
const dependencies = json("package.json").dependencies;
const lock = json("package-lock.json").packages;
const packages = {};
for (const name of ["@sorane/core", "@sorane/okf", "@sorane/search"]) {
  const path = "node_modules/" + name;
  const { version, integrity } = lock[path];
  assert.equal(dependencies[name], version);
  assert.equal(json(path + "/package.json").version, version);
  assert.match(integrity, /^sha512-/);
  packages[name] = { version, integrity };
}
assert.equal(new Set(Object.values(packages).map(p => p.version)).size, 1);
const receipt = {
  commit: process.env.GITHUB_SHA,
  run: process.env.GITHUB_RUN_ID,
  attempt: process.env.GITHUB_RUN_ATTEMPT,
  node: process.version,
  wrangler: json("node_modules/wrangler/package.json").version,
  lockSha256: hash("package-lock.json"),
  configSha256: hash("wrangler.jsonc"),
  packages,
  staticAssets: await artifactDigest("dist"),
  dryRunBundle: await artifactDigest(".sorane/bundle"),
};
const output = process.argv[2];
if (output) {
  receipt.workerVersion = deployVersion(readFileSync(output, "utf8"), config.name);
}
console.log(JSON.stringify(receipt, null, 2));
