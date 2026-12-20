#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const URL_FIELDS = ["agencyUrl", "sourceUrl", "answerReferralUrl", "localUrl"];

function extractRecords(doc) {
  if (Array.isArray(doc)) return doc;
  if (Array.isArray(doc?.entries)) return doc.entries;
  if (Array.isArray(doc?.records)) return doc.records;
  return [];
}

export function extractOfficialUrls(doc, { limit } = {}) {
  const seen = new Set();
  for (const record of extractRecords(doc)) {
    if (!record || typeof record !== "object") continue;
    for (const field of URL_FIELDS) {
      const raw = record[field];
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) continue;
        parsed.hash = "";
        seen.add(parsed.href);
      } catch {
        // Ignore malformed URLs during extraction.
      }
    }
  }
  const urls = [...seen].sort();
  return Number.isInteger(limit) && limit > 0 ? urls.slice(0, limit) : urls;
}

async function probeUrl(url, { fetchImpl, timeoutMs }) {
  async function attempt(method) {
    return fetchImpl(url, {
      method,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  try {
    let res = await attempt("HEAD");
    if (res.status === 405 || res.status === 501) {
      res = await attempt("GET");
    }
    if (res.status >= 200 && res.status < 400) {
      return { url, classification: "ok", status: res.status };
    }
    if (res.status === 403 || res.status === 429) {
      return { url, classification: "blocked", status: res.status };
    }
    return { url, classification: "broken", status: res.status };
  } catch (error) {
    return {
      url,
      classification: "broken",
      status: null,
      error: error?.name === "TimeoutError" ? "timeout" : (error?.message || "network-error"),
    };
  }
}

export async function checkUrlHealth(
  urls,
  {
    fetchImpl = globalThis.fetch,
    concurrency = 6,
    timeoutMs = 10_000,
  } = {},
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation required");
  }
  const list = Array.isArray(urls) ? urls : [];
  const results = new Array(list.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, list.length || 1));

  async function runWorker() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) break;
      results[index] = await probeUrl(list[index], { fetchImpl, timeoutMs });
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const ok = results.filter((r) => r.classification === "ok");
  const blocked = results.filter((r) => r.classification === "blocked");
  const broken = results.filter((r) => r.classification === "broken");
  return {
    checkedAt: new Date().toISOString(),
    total: results.length,
    okCount: ok.length,
    blockedCount: blocked.length,
    brokenCount: broken.length,
    ok,
    blocked,
    broken,
  };
}

export function formatLinkReportMarkdown(report) {
  const lines = [
    "# 公式リンク死活点検レポート",
    "",
    `- 点検対象: ${report.total} 件`,
    `- 正常 (2xx/3xx): **${report.okCount}** 件`,
    `- Bot制御・制限 (403/429、非致命): ${report.blockedCount} 件`,
    `- 要確認・リンク切れ: **${report.brokenCount}** 件`,
  ];
  if (report.broken.length) {
    lines.push("", "## リンク切れ・要確認 URL");
    for (const item of report.broken) {
      const detail = item.status !== null ? `HTTP ${item.status}` : (item.error ?? "error");
      lines.push(`- ${item.url} (${detail})`);
    }
  }
  if (report.blocked.length) {
    lines.push("", "## Bot制御・アクセス制限（手動確認目安）");
    for (const item of report.blocked) {
      lines.push(`- ${item.url} (HTTP ${item.status})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function main() {
  const args = process.argv.slice(2);
  let markdown = false;
  let limit;
  let concurrency = 6;
  let timeoutMs = 10_000;
  let inputFile = "";

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--markdown") markdown = true;
    else if (arg === "--limit" && i + 1 < args.length) limit = Number(args[++i]);
    else if (arg === "--concurrency" && i + 1 < args.length) concurrency = Number(args[++i]);
    else if (arg === "--timeout-ms" && i + 1 < args.length) timeoutMs = Number(args[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node check-links.mjs <faq-current.json> [--limit N] [--concurrency N] [--timeout-ms N] [--markdown]");
      return;
    } else if (!arg.startsWith("-") && !inputFile) {
      inputFile = arg;
    }
  }
  if (!inputFile) throw new Error("Expected <faq-current.json>");
  const doc = JSON.parse(fs.readFileSync(inputFile, "utf8"));
  const urls = extractOfficialUrls(doc, { limit });
  checkUrlHealth(urls, { concurrency, timeoutMs }).then((report) => {
    process.stdout.write(markdown ? formatLinkReportMarkdown(report) : `${JSON.stringify(report, null, 2)}\n`);
    if (report.brokenCount > 0) process.exitCode = 1;
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main();
}
