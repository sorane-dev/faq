#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const TRACKED_FIELDS = ["question", "answer", "url", "verifiedAt", "expiresAt"];

function extractRecords(doc) {
  if (Array.isArray(doc)) return doc;
  if (Array.isArray(doc?.entries)) return doc.entries;
  if (Array.isArray(doc?.records)) return doc.records;
  throw new Error("Expected JSON with entries[] or records[] array");
}

function normalizedValue(value) {
  if (value === undefined || value === null) return "";
  return String(value).replace(/\r\n/g, "\n").trim();
}

function topicOf(record) {
  const topic = normalizedValue(record?.topic);
  if (topic) return topic;
  const detail = normalizedValue(record?.detail);
  return detail || "未分類";
}

function mapById(records) {
  const map = new Map();
  for (const record of records) {
    const rawId = normalizedValue(record?.id);
    if (!rawId) continue;
    map.set(rawId.toLowerCase(), { ...record, id: rawId });
  }
  return map;
}

function addTopicDelta(byTopic, topic, field) {
  const bucket = byTopic[topic] ?? { added: 0, removed: 0, modified: 0 };
  bucket[field] += 1;
  byTopic[topic] = bucket;
}

export function diffCollections(previousDoc, currentDoc) {
  const prevMap = mapById(extractRecords(previousDoc));
  const currMap = mapById(extractRecords(currentDoc));
  const added = [];
  const removed = [];
  const modified = [];
  const byTopic = {};
  let unchangedCount = 0;

  for (const [key, curr] of currMap.entries()) {
    const prev = prevMap.get(key);
    if (!prev) {
      added.push({ id: curr.id, topic: topicOf(curr), question: normalizedValue(curr.question) });
      addTopicDelta(byTopic, topicOf(curr), "added");
      continue;
    }
    const changedFields = [];
    for (const field of TRACKED_FIELDS) {
      if (normalizedValue(prev[field]) !== normalizedValue(curr[field])) {
        changedFields.push(field);
      }
    }
    if (changedFields.length) {
      modified.push({
        id: curr.id,
        topic: topicOf(curr),
        question: normalizedValue(curr.question),
        changedFields,
      });
      addTopicDelta(byTopic, topicOf(curr), "modified");
    } else {
      unchangedCount += 1;
    }
  }

  for (const [key, prev] of prevMap.entries()) {
    if (!currMap.has(key)) {
      removed.push({ id: prev.id, topic: topicOf(prev), question: normalizedValue(prev.question) });
      addTopicDelta(byTopic, topicOf(prev), "removed");
    }
  }

  added.sort((a, b) => a.id.localeCompare(b.id));
  removed.sort((a, b) => a.id.localeCompare(b.id));
  modified.sort((a, b) => a.id.localeCompare(b.id));

  return {
    addedCount: added.length,
    removedCount: removed.length,
    modifiedCount: modified.length,
    unchangedCount,
    byTopic,
    added,
    removed,
    modified,
  };
}

export function formatDiffMarkdown(diff) {
  const lines = [
    "# FAQ コレクション差分サマリ",
    "",
    `- 追加: **${diff.addedCount}** 件`,
    `- 更新: **${diff.modifiedCount}** 件`,
    `- 削除: **${diff.removedCount}** 件`,
    `- 変更なし: ${diff.unchangedCount} 件`,
  ];

  const topics = Object.keys(diff.byTopic).sort((a, b) => a.localeCompare(b, "ja"));
  if (topics.length) {
    lines.push("", "## 分野別内訳", "| 分野 | 追加 | 更新 | 削除 |", "| --- | ---: | ---: | ---: |");
    for (const topic of topics) {
      const b = diff.byTopic[topic];
      lines.push(`| ${topic} | ${b.added} | ${b.modified} | ${b.removed} |`);
    }
  }
  if (diff.added.length) {
    lines.push("", "## 追加された項目");
    for (const item of diff.added.slice(0, 30)) {
      lines.push(`- \`${item.id}\` (${item.topic}): ${item.question}`);
    }
  }
  if (diff.modified.length) {
    lines.push("", "## 更新された項目");
    for (const item of diff.modified.slice(0, 30)) {
      lines.push(`- \`${item.id}\` (${item.topic}) [${item.changedFields.join(", ")}]: ${item.question}`);
    }
  }
  if (diff.removed.length) {
    lines.push("", "## 削除された項目");
    for (const item of diff.removed.slice(0, 30)) {
      lines.push(`- \`${item.id}\` (${item.topic}): ${item.question}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function main() {
  const args = process.argv.slice(2);
  let markdown = false;
  const files = [];
  for (const arg of args) {
    if (arg === "--markdown") markdown = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node diff-collection.mjs <previous.json> <current.json> [--markdown]");
      return;
    } else if (!arg.startsWith("-")) {
      files.push(arg);
    }
  }
  if (files.length !== 2) {
    throw new Error("Expected <previous.json> <current.json>");
  }
  const previous = JSON.parse(fs.readFileSync(files[0], "utf8"));
  const current = JSON.parse(fs.readFileSync(files[1], "utf8"));
  const diff = diffCollections(previous, current);
  process.stdout.write(markdown ? formatDiffMarkdown(diff) : `${JSON.stringify(diff, null, 2)}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main();
}
