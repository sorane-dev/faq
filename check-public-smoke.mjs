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
await checkHtmlPage("/terms.html", /利用規約/);
await checkHtmlPage("/contact-data.html", /municipal-chatbots/);

const muniJsonRes = await fetch(`${origin}/data/municipal-chatbots-current.json`, { signal: AbortSignal.timeout(15_000) });
assert.equal(muniJsonRes.status, 200, `Expected HTTP 200 for /data/municipal-chatbots-current.json, got ${muniJsonRes.status}`);
const muniJson = await muniJsonRes.json();
assert.ok(Array.isArray(muniJson.entries) && muniJson.entries.length >= 100, "Expected >= 100 municipal chatbots in JSON");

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

const homeRes = await fetch(`${origin}/`, { signal: AbortSignal.timeout(15_000) });
assert.equal(homeRes.status, 200, `Expected HTTP 200 for /, got ${homeRes.status}`);
const contentSignal = homeRes.headers.get("content-signal") ?? "";
assert.match(contentSignal, /ai-train=yes/i, `Expected Content-Signal ai-train=yes on /, got "${contentSignal}"`);
assert.match(contentSignal, /search=yes/i, `Expected Content-Signal search=yes on /, got "${contentSignal}"`);
assert.match(contentSignal, /ai-input=yes/i, `Expected Content-Signal ai-input=yes on /, got "${contentSignal}"`);
assert.equal(homeRes.headers.get("tdm-reservation"), "0", "Expected TDM-Reservation: 0 on /");

const dcatTtlRes = await fetch(`${origin}/catalog-dcat.ttl`, { signal: AbortSignal.timeout(15_000) });
assert.equal(dcatTtlRes.status, 200, `Expected HTTP 200 for /catalog-dcat.ttl, got ${dcatTtlRes.status}`);
assert.match(await dcatTtlRes.text(), /dcat:Catalog/, "Expected dcat:Catalog in /catalog-dcat.ttl");

const dpRes = await fetch(`${origin}/datapackage.json`, { signal: AbortSignal.timeout(15_000) });
assert.equal(dpRes.status, 200, `Expected HTTP 200 for /datapackage.json, got ${dpRes.status}`);
const dp = await dpRes.json();
assert.ok(Array.isArray(dp.resources) && dp.resources.length > 0, "Expected non-empty resources in /datapackage.json");

const csvwRes = await fetch(`${origin}/csvw/data-metadata.json`, { signal: AbortSignal.timeout(15_000) });
assert.equal(csvwRes.status, 200, `Expected HTTP 200 for /csvw/data-metadata.json, got ${csvwRes.status}`);
const csvw = await csvwRes.json();
assert.equal(csvw.tableSchema?.columns?.length, 11, "Expected 11 columns in /csvw/data-metadata.json");

const odrlRes = await fetch(`${origin}/policy.odrl.jsonld`, { signal: AbortSignal.timeout(15_000) });
assert.equal(odrlRes.status, 200, `Expected HTTP 200 for /policy.odrl.jsonld, got ${odrlRes.status}`);
const odrl = await odrlRes.json();
assert.ok(Array.isArray(odrl["@graph"]) && odrl["@graph"].length > 0, "Expected non-empty @graph in /policy.odrl.jsonld");

const tdmRepRes = await fetch(`${origin}/.well-known/tdmrep.json`, { signal: AbortSignal.timeout(15_000) });
assert.equal(tdmRepRes.status, 200, `Expected HTTP 200 for /.well-known/tdmrep.json, got ${tdmRepRes.status}`);
const tdmRep = await tdmRepRes.json();
assert.ok(
  Array.isArray(tdmRep) && tdmRep.some((entry) => entry.location === "/*" && entry["tdm-reservation"] === 0),
  "Expected wildcard tdm-reservation=0 entry in /.well-known/tdmrep.json",
);

console.log(`FAQ public smoke checks passed for ${origin}`);
