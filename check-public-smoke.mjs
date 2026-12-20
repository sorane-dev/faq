import assert from "node:assert/strict";

const rawOrigin = process.argv[2] ?? "https://faq.sorane.dev";
const origin = rawOrigin.replace(/\/+$/, "");

async function checkHtmlPage(pathname, headingPattern) {
  const url = `${origin}${pathname}`;
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15_000) });
  assert.equal(res.status, 200, `Expected HTTP 200 for ${pathname}, got ${res.status}`);
  const xfo = res.headers.get("x-frame-options") ?? "";
  assert.equal(xfo.toUpperCase(), "DENY", `Expected X-Frame-Options: DENY on ${pathname}, got "${xfo}"`);
  const body = await res.text();
  assert.match(body, headingPattern, `Expected heading matching ${headingPattern} on ${pathname}`);
}

await checkHtmlPage("/accessibility.html", /アクセシビリティ方針・試験結果/);
await checkHtmlPage("/privacy.html", /プライバシー・AI利用方針/);

const embedHtmlRes = await fetch(`${origin}/embed.html`, { signal: AbortSignal.timeout(15_000) });
assert.equal(embedHtmlRes.status, 200, `Expected HTTP 200 for /embed.html, got ${embedHtmlRes.status}`);
const embedRobots = embedHtmlRes.headers.get("x-robots-tag") ?? "";
assert.match(embedRobots, /noindex/i, `Expected X-Robots-Tag: noindex on /embed.html, got "${embedRobots}"`);
const embedXfo = embedHtmlRes.headers.get("x-frame-options") ?? "";
assert.notEqual(embedXfo.toUpperCase(), "DENY", `Expected /embed.html not to send X-Frame-Options: DENY`);
const embedCsp = embedHtmlRes.headers.get("content-security-policy") ?? "";
assert.match(embedCsp, /frame-ancestors\s+https:/i, `Expected /embed.html CSP to allow HTTPS frame-ancestors, got "${embedCsp}"`);

const embedJsRes = await fetch(`${origin}/embed.js`, { signal: AbortSignal.timeout(15_000) });
assert.equal(embedJsRes.status, 200, `Expected HTTP 200 for /embed.js, got ${embedJsRes.status}`);
assert.equal(
  (embedJsRes.headers.get("cross-origin-resource-policy") ?? "").toLowerCase(),
  "cross-origin",
  "Expected Cross-Origin-Resource-Policy: cross-origin on /embed.js",
);
assert.equal(
  embedJsRes.headers.get("access-control-allow-origin") ?? "",
  "*",
  "Expected Access-Control-Allow-Origin: * on /embed.js",
);
const embedJsBody = await embedJsRes.text();
assert.match(embedJsBody, /normalizeEmbedOptions/, "Expected normalizeEmbedOptions in /embed.js");
assert.match(embedJsBody, /\/embed\.html/, "Expected /embed.html reference in /embed.js");

// Read-only / non-polluting security & zero-PII checks for /api/feedback
const getFeedback = await fetch(`${origin}/api/feedback`, { method: "GET", signal: AbortSignal.timeout(15_000) });
assert.equal(getFeedback.status, 405, `Expected HTTP 405 for GET /api/feedback, got ${getFeedback.status}`);
assert.match(getFeedback.headers.get("allow") ?? "", /POST/i, "Expected Allow: POST on GET /api/feedback");

const piiFeedback = await fetch(`${origin}/api/feedback`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Origin: origin,
  },
  body: JSON.stringify({
    outcome: "helpful",
    mode: "strict",
    retrieval: "online",
    query: "must-be-rejected",
  }),
  signal: AbortSignal.timeout(15_000),
});
assert.equal(piiFeedback.status, 400, `Expected HTTP 400 for /api/feedback with forbidden query key, got ${piiFeedback.status}`);

const crossOriginFeedback = await fetch(`${origin}/api/feedback`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Origin: "https://evil.example",
  },
  body: JSON.stringify({
    outcome: "helpful",
    mode: "strict",
    retrieval: "online",
  }),
  signal: AbortSignal.timeout(15_000),
});
assert.equal(crossOriginFeedback.status, 403, `Expected HTTP 403 for cross-origin POST /api/feedback, got ${crossOriginFeedback.status}`);

console.log(`FAQ public smoke checks passed for ${origin}`);
