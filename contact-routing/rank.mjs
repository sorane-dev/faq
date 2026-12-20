import { dimensions } from "../semantic.mjs";
import { normalize } from "../static/search.mjs";

function contactKey(record) {
  const phones = record.contact?.channels?.filter(({ kind }) => kind === "phone").map(({ number }) => number);
  return [normalize(record.question), normalize(record.answer), phones?.sort().join(",") ?? ""].join("\0");
}

export function exactContacts(records, query) {
  const key = normalize(query);
  const phone = key.replace(/[\s()\-‐−–―ー]/g, "");
  const direct = records.find((record) => record.normalizedId === key);
  if (direct) return [direct];
  const matches = records.filter((record) => record.questionKey === key ||
    (/^(?:#\d{4}|18[89]|0\d{9,10})$/.test(phone) &&
      record.contact?.channels?.some((channel) => channel.kind === "phone" && channel.number === phone)));
  const seen = new Set();
  return matches.filter((record) => isNewContact(seen, record)).slice(0, 3);
}

export function needsLocalOffice(query) {
  if (/チャットボット|chatbot/i.test(query)) return false;
  return /(?:市|区|町|村)役所|(?:都|道|府|県)庁|運転免許センター/.test(query) &&
    /窓口|担当|電話|番号|予約|申し込|発行|連絡|混雑/.test(query);
}

function isNewContact(seen, record) {
  const key = contactKey(record);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export const contactThresholds = Object.freeze({ minCosine: 0.70, minMargin: 0.018 });

export function rankContacts(contacts, queryVector, vectors, dims = dimensions) {
  const ranked = [];
  for (const record of contacts) {
    let score = 0;
    const offset = record.order * dims;
    for (let i = 0; i < dims; i++) score += queryVector[i] * vectors[offset + i];
    if (Number.isFinite(score)) ranked.push({ record, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.record.order - b.record.order);
  const seen = new Set();
  return ranked.filter(({ record }) => isNewContact(seen, record));
}

export function selectContact(ranked, thresholds = contactThresholds) {
  // Calibrated on the development cases in cases.jsonl. Scores are cosine similarities.
  const [first, second] = ranked;
  if (!first || first.score < thresholds.minCosine || (second && first.score - second.score < thresholds.minMargin)) return [];
  return [first.record];
}
