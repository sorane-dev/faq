import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

export const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".jsonld": "application/ld+json; charset=utf-8",
  ".ttl": "text/turtle; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".f32": "application/octet-stream",
  ".okfc": "application/vnd.sqlite3",
  ".sqlite3": "application/vnd.sqlite3",
});

const TEXT_APPLICATION_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/manifest+json",
  "application/javascript",
  "application/ecmascript",
  "application/xml",
]);

export function contentTypeForPath(pathname) {
  const ext = extname(pathname).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

export function isBinaryContentType(contentType) {
  if (!contentType) return true;
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (!mediaType) return true;
  if (mediaType.startsWith("text/")) return false;
  if (mediaType === "image/svg+xml") return false;
  return !TEXT_APPLICATION_TYPES.has(mediaType);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePathPattern(pattern) {
  const tokens = [];
  let regexSource = "^";
  let index = 0;

  while (index < pattern.length) {
    const ch = pattern[index];
    if (ch === "*") {
      regexSource += "(.*)";
      tokens.push({ type: "splat" });
      index++;
      continue;
    }
    if (ch === ":") {
      const match = /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(pattern.slice(index));
      if (match) {
        regexSource += "([^/]+)";
        tokens.push({ type: "param", name: match[1] });
        index += match[0].length;
        continue;
      }
    }
    regexSource += escapeRegex(ch);
    index++;
  }
  regexSource += "$";
  return { regex: new RegExp(regexSource), tokens };
}

function expandRedirectTarget(target, match, tokens) {
  if (!match) return target;
  let splatValue = "";
  const params = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const value = match[i + 1] ?? "";
    if (token.type === "splat") {
      splatValue = value;
    } else if (token.type === "param") {
      params.set(token.name, value);
    }
  }
  let expanded = target.replace(/:splat\b/g, splatValue);
  if (params.size) {
    expanded = expanded.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (full, name) =>
      params.has(name) ? params.get(name) : full);
  }
  return expanded;
}

export function parseRedirects(text) {
  const rules = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const [source, target, rawStatus] = parts;
    if (!source.startsWith("/")) continue;
    const status = rawStatus ? Number(rawStatus) : 301;
    if (![200, 301, 302, 303, 307, 308].includes(status)) continue;
    const { regex, tokens } = compilePathPattern(source);
    rules.push({ source, target, status, regex, tokens });
  }
  return rules;
}

export function parseHeaders(text) {
  const rules = [];
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (!/^\s/.test(rawLine)) {
      if (!trimmed.startsWith("/")) {
        current = null;
        continue;
      }
      const { regex } = compilePathPattern(trimmed);
      current = { pattern: trimmed, regex, operations: [] };
      rules.push(current);
      continue;
    }

    if (!current) continue;
    if (trimmed.startsWith("!")) {
      const name = trimmed.slice(1).trim();
      if (name) current.operations.push({ action: "delete", name });
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (colon > 0) {
      const name = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      if (name) current.operations.push({ action: "append", name, value });
    }
  }

  return rules;
}

export function applyHeaders(headers, rules, pathname) {
  for (const rule of rules) {
    if (!rule.regex.test(pathname)) continue;
    for (const op of rule.operations) {
      if (op.action === "delete") {
        headers.delete(op.name);
      } else {
        headers.append(op.name, op.value);
      }
    }
  }
  return headers;
}

function appendQueryToLocation(target, search) {
  if (!search || target.includes("?")) return target;
  const hashIndex = target.indexOf("#");
  if (hashIndex === -1) return target + search;
  return target.slice(0, hashIndex) + search + target.slice(hashIndex);
}

function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue) return false;
  if (headerValue.trim() === "*") return true;
  const normalizedTarget = etag.replace(/^W\//, "");
  return headerValue.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === normalizedTarget);
}

export function createStaticAssets(assetsDir) {
  const rootDir = resolve(assetsDir);
  const etagCache = new Map();
  let configPromise;

  async function loadConfig() {
    if (!configPromise) {
      configPromise = (async () => {
        const [redirectsText, headersText] = await Promise.all([
          readFile(resolve(rootDir, "_redirects"), "utf8").catch((err) => (err.code === "ENOENT" ? "" : Promise.reject(err))),
          readFile(resolve(rootDir, "_headers"), "utf8").catch((err) => (err.code === "ENOENT" ? "" : Promise.reject(err))),
        ]);
        return {
          redirects: parseRedirects(redirectsText),
          headers: parseHeaders(headersText),
        };
      })();
    }
    return configPromise;
  }

  function resolveSafeFile(pathname) {
    if (typeof pathname !== "string" || pathname.includes("\0") || pathname.includes("\\")) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes("\0") || decoded.includes("\\")) return null;
    const stripped = decoded.replace(/^\/+/, "");
    if (!stripped) return null;
    const candidate = resolve(rootDir, stripped);
    const rel = relative(rootDir, candidate);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    if (rel === "_headers" || rel === "_redirects") return null;
    return candidate;
  }

  async function readStaticFile(pathname) {
    const filePath = resolveSafeFile(pathname);
    if (!filePath) return null;
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return null;
      const cacheKey = `${filePath}\0${info.mtimeMs}\0${info.size}`;
      let etag = etagCache.get(cacheKey);
      if (!etag) {
        if (etagCache.size > 10_000) etagCache.clear();
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(filePath)) hash.update(chunk);
        etag = `"${hash.digest("hex").slice(0, 16)}"`;
        etagCache.set(cacheKey, etag);
      }
      return { filePath, size: info.size, etag };
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  }

  return {
    async fetch(input) {
      const request = input instanceof Request ? input : new Request(input);
      const url = new URL(request.url);
      const { redirects, headers: headerRules } = await loadConfig();

      if (request.method !== "GET" && request.method !== "HEAD") {
        const headers = new Headers({ Allow: "GET, HEAD" });
        applyHeaders(headers, headerRules, url.pathname);
        return new Response(null, { status: 405, headers });
      }

      let servePath = url.pathname;
      const headerPath = url.pathname;

      for (const rule of redirects) {
        const match = rule.regex.exec(url.pathname);
        if (!match) continue;
        const expanded = expandRedirectTarget(rule.target, match, rule.tokens);
        if (rule.status === 200) {
          servePath = new URL(expanded, "https://faq.sorane.dev").pathname;
          break;
        }
        const headers = new Headers({
          Location: appendQueryToLocation(expanded, url.search),
        });
        applyHeaders(headers, headerRules, headerPath);
        return new Response(null, { status: rule.status, headers });
      }

      const file = await readStaticFile(servePath);
      if (!file) {
        const notFoundFile = await readStaticFile("/404.html");
        const headers = new Headers({
          "Content-Type": notFoundFile ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        });
        applyHeaders(headers, headerRules, headerPath);
        const length = notFoundFile?.size ?? Buffer.byteLength("Not Found");
        const body = request.method === "HEAD" ? null : notFoundFile
          ? Readable.toWeb(createReadStream(notFoundFile.filePath)) : "Not Found";
        headers.set("Content-Length", String(length));
        return new Response(body, { status: 404, headers });
      }

      const headers = new Headers({
        "Content-Type": contentTypeForPath(file.filePath),
        "Content-Length": String(file.size),
        ETag: file.etag,
      });
      applyHeaders(headers, headerRules, headerPath);

      if (matchesIfNoneMatch(request.headers.get("If-None-Match"), file.etag)) {
        headers.delete("Content-Length");
        return new Response(null, { status: 304, headers });
      }

      const body = request.method === "HEAD" ? null : Readable.toWeb(createReadStream(file.filePath));
      return new Response(body, { status: 200, headers });
    },
  };
}
