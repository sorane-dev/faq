import assert from "node:assert/strict";

export function deployVersion(text, worker) {
  const entries = text.trim().split("\n").map(line => JSON.parse(line));
  const deployments = entries.filter(e => e.type === "deploy" && e.worker_name === worker);
  assert.equal(deployments.length, 1);
  assert.match(deployments[0].version_id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  return deployments[0].version_id;
}
