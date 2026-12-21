#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const DISALLOWED_PII_KEYS = Object.freeze([
  "query",
  "text",
  "message",
  "comment",
  "body",
  "ip",
  "clientIp",
  "sourceIp",
  "userId",
  "groupId",
  "roomId",
  "replyToken",
  "email",
  "phone",
  "address",
  "cookie",
  "authorization",
]);

const DISALLOWED_SET = new Set(DISALLOWED_PII_KEYS);

function checkObjectForPii(value, path, violations) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      checkObjectForPii(value[i], `${path}[${i}]`, violations);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (DISALLOWED_SET.has(key)) {
      violations.push(keyPath);
    }
    checkObjectForPii(nested, keyPath, violations);
  }
}

export function assertZeroPiiLogEntry(entry) {
  const violations = [];
  checkObjectForPii(entry, "", violations);
  return { clean: violations.length === 0, violations };
}

function pushIfObjectEvent(out, candidate) {
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && typeof candidate.event === "string") {
    out.push(candidate);
    return true;
  }
  return false;
}

function tryParseJsonLine(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function parseNdjsonLines(rawText) {
  const raw = String(rawText ?? "").trim();
  if (!raw) return [];

  const entries = [];
  const wholeDoc = tryParseJsonLine(raw);
  if (wholeDoc && Array.isArray(wholeDoc.events)) {
    for (const item of wholeDoc.events) {
      const inner = typeof item?.message === "string" ? tryParseJsonLine(item.message) : item;
      pushIfObjectEvent(entries, inner);
    }
    return entries;
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const parsed = tryParseJsonLine(rawLine);
    if (!parsed) continue;
    if (pushIfObjectEvent(entries, parsed)) continue;
    // Cloudflare `wrangler tail --format json` envelope.
    if (Array.isArray(parsed.logs)) {
      for (const log of parsed.logs) {
        const msgs = Array.isArray(log?.message) ? log.message : [log?.message];
        for (const msg of msgs) {
          const inner = typeof msg === "string" ? tryParseJsonLine(msg) : msg;
          pushIfObjectEvent(entries, inner);
        }
      }
      continue;
    }
    // AWS CloudWatch single-line event envelope.
    if (typeof parsed.message === "string") {
      const inner = tryParseJsonLine(parsed.message);
      pushIfObjectEvent(entries, inner);
    }
  }
  return entries;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

function increment(map, key) {
  const label = key == null || key === "" ? "unknown" : String(key);
  map[label] = (map[label] ?? 0) + 1;
}

function rate(numerator, denominator) {
  if (!denominator) return 0;
  return Number((numerator / denominator).toFixed(4));
}

export function aggregateKpiLogs(entries = []) {
  const piiViolations = [];
  const searchLatencies = [];
  const searchByRetrieval = {};
  const searchByMode = {};
  let searchTotal = 0;
  const inference = { measuredRequests: 0, embeddingAttempts: 0, rerankAttempts: 0 };
  let searchOkCount = 0;
  let zeroResultsCount = 0;
  let fallbackCount = 0;

  let feedbackTotal = 0;
  let helpful = 0;
  let notHelpful = 0;
  let outdated = 0;
  const feedbackByMode = {};
  const feedbackByPackId = {};
  const attentionMap = new Map();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;

    const audit = assertZeroPiiLogEntry(entry);
    if (!audit.clean) {
      for (const field of audit.violations) {
        piiViolations.push({ index: i, event: entry.event ?? null, field });
      }
    }

    if (entry.event === "api.search") {
      searchTotal += 1;
      if ([entry.embeddingAttempts, entry.rerankAttempts].every(n => n === 0 || n === 1)) {
        inference.measuredRequests++;
        inference.embeddingAttempts += entry.embeddingAttempts;
        inference.rerankAttempts += entry.rerankAttempts;
      }
      increment(searchByRetrieval, entry.retrieval);
      increment(searchByMode, entry.mode);
      if (Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0) {
        searchLatencies.push(entry.latencyMs);
      }
      if (entry.status >= 200 && entry.status < 300) {
        searchOkCount += 1;
        if (entry.zeroResults === true) zeroResultsCount += 1;
      }
      if (entry.fallbackReason) fallbackCount += 1;
      continue;
    }

    if (entry.event === "api.feedback" && entry.status === 202) {
      feedbackTotal += 1;
      increment(feedbackByMode, entry.mode);
      if (entry.packId) increment(feedbackByPackId, entry.packId);
      if (entry.outcome === "helpful") helpful += 1;
      else if (entry.outcome === "not_helpful") notHelpful += 1;
      else if (entry.outcome === "outdated") outdated += 1;

      if (entry.faqId && (entry.outcome === "not_helpful" || entry.outcome === "outdated")) {
        const current = attentionMap.get(entry.faqId) ?? { faqId: entry.faqId, notHelpful: 0, outdated: 0, total: 0 };
        if (entry.outcome === "not_helpful") current.notHelpful += 1;
        if (entry.outcome === "outdated") current.outdated += 1;
        current.total += 1;
        attentionMap.set(entry.faqId, current);
      }
    }
  }

  const attentionQueue = [...attentionMap.values()]
    .sort((a, b) => b.total - a.total || b.outdated - a.outdated || a.faqId.localeCompare(b.faqId));

  return {
    search: {
      total: searchTotal,
      inference,
      okCount: searchOkCount,
      zeroResultsCount,
      zeroResultsRate: rate(zeroResultsCount, searchOkCount),
      fallbackCount,
      fallbackRate: rate(fallbackCount, searchTotal),
      latencyMs: {
        p50: percentile(searchLatencies, 50),
        p95: percentile(searchLatencies, 95),
      },
      byRetrieval: searchByRetrieval,
      byMode: searchByMode,
    },
    feedback: {
      total: feedbackTotal,
      helpful,
      notHelpful,
      outdated,
      resolutionRate: rate(helpful, helpful + notHelpful),
      byMode: feedbackByMode,
      byPackId: feedbackByPackId,
      attentionQueue,
    },
    piiAudit: {
      clean: piiViolations.length === 0,
      violations: piiViolations,
    },
  };
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

export function formatKpiMarkdown(summary) {
  const lines = [
    "# 公共FAQ KPI 集計レポート（ゼロPII）",
    "",
    `- PII監査: ${summary.piiAudit.clean ? "異常なし（0件）" : `要確認（${summary.piiAudit.violations.length}件）`}`,
    "",
    "## 検索（`api.search`）",
    `- 総リクエスト: ${summary.search.total}（成功: ${summary.search.okCount}）`,
    `- 推論試行は埋め込み ${summary.search.inference.embeddingAttempts} 回、再順位付け ${summary.search.inference.rerankAttempts} 回（計測済み ${summary.search.inference.measuredRequests}/${summary.search.total} 件）`,
    `- 0件率: ${pct(summary.search.zeroResultsRate)}（${summary.search.zeroResultsCount}件）`,
    `- フォールバック率: ${pct(summary.search.fallbackRate)}（${summary.search.fallbackCount}件）`,
    `- レイテンシ: p50=${summary.search.latencyMs.p50}ms / p95=${summary.search.latencyMs.p95}ms`,
    "",
    "## フィードバック（`api.feedback`）",
    `- 有効回答数: ${summary.feedback.total}`,
    `- 解決した: ${summary.feedback.helpful} / 解決しなかった: ${summary.feedback.notHelpful} / 古い・リンク切れ: ${summary.feedback.outdated}`,
    `- 自己解決率（helpful / (helpful + not_helpful)）: ${pct(summary.feedback.resolutionRate)}`,
  ];

  if (summary.feedback.attentionQueue.length) {
    lines.push("", "## 要点検 FAQ（`outdated` + `not_helpful` 順）", "| FAQ ID | 合計 | 古い・リンク切れ | 解決しなかった |", "| --- | ---: | ---: | ---: |");
    for (const item of summary.feedback.attentionQueue.slice(0, 20)) {
      lines.push(`| ${item.faqId} | ${item.total} | ${item.outdated} | ${item.notHelpful} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function main() {
  const args = process.argv.slice(2);
  let markdown = false;
  let filePath = null;
  for (const arg of args) {
    if (arg === "--markdown") markdown = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node chat-eval/kpi.mjs [ndjson-file] [--markdown]");
      return;
    } else if (!filePath) {
      filePath = arg;
    }
  }
  const raw = filePath ? fs.readFileSync(filePath, "utf8") : fs.readFileSync(0, "utf8");
  const summary = aggregateKpiLogs(parseNdjsonLines(raw));
  if (markdown) {
    process.stdout.write(formatKpiMarkdown(summary));
  } else {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main();
}
