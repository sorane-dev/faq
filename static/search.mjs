import { questionEvidence, rankRelated, relatedTerms } from "./related-search.mjs";

const aliases = new Map([
  ["引っ越し", "転居"], ["引越し", "転居"], ["引越", "転居"],
  ["引っ越す", "転居"], ["引っ越した", "転居した"], ["旅券", "パスポート"],
]);
export const normalizeAliases = Object.freeze(Object.fromEntries(aliases));
const aliasPattern = new RegExp([...aliases.keys()].sort((a, b) => b.length - a.length).join("|"), "g");
const stopWords = new Set(["する", "した", "ある", "たい", "について", "ください", "知り", "どう", "でき", "ます", "です", "教え", "方法", "どこ", "でも"]);
const searchAliases = {
  子ども手当: "児童手当", 子供手当: "児童手当",
  マイナカード: "マイナンバーカード", マイナ保険証: "マイナンバーカード 保険証",
  なくし: "紛失し", 取り下げ: "取下げ", 健康保険証: "保険証", 育休: "育児休業",
};
export const qaSearchAliases = Object.freeze({ ...searchAliases });
const qaAliasPattern = new RegExp(Object.keys(searchAliases).join("|"), "g");
const qaStopWords = new Set([
  "いつ", "どこ", "いくら", "なに", "もの", "こと", "あと", "ため", "教え", "知り", "方法",
  "場合", "必要", "手続き", "手続", "できる", "する", "した", "なっ", "なり", "なる",
  "でき", "あり", "ある", "いい", "どう", "たい", "ます", "です", "ください", "でしょう",
  "くだ", "さい", "質問", "この", "自分", "したら", "から", "まで", "しまっ", "けど", "申請",
  "何", "方", "連絡",
]);
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : null;

export function normalize(value, foldKana = true) {
  const text = value.normalize("NFKC").toLowerCase().replace(aliasPattern, (match) => aliases.get(match))
    .replace(/\s+/g, " ").trim();
  return foldKana ? text.replace(/[ァ-ヶ]/g, (match) => String.fromCharCode(match.charCodeAt(0) - 0x60)) : text;
}

export function hasLocalSearchAlias(rawQuery) {
  const raw = String(rawQuery ?? "");
  const normalized = raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  aliasPattern.lastIndex = 0;
  qaAliasPattern.lastIndex = 0;
  return aliasPattern.test(normalized) || qaAliasPattern.test(normalize(raw, false));
}

function queryTerms(value, rawValue) {
  const pieces = value.split(/[\s、。!?：:,]+/).filter(Boolean);
  if (pieces.length > 1 || !segmenter) return [...new Set(pieces)];
  // Keep the original script until after segmentation so that ドア remains one word.
  const words = [...segmenter.segment(normalize(rawValue, false))].map(({ segment, isWordLike }) =>
    isWordLike && segment.length > 1 && !stopWords.has(segment) ? normalize(segment) : null).filter(Boolean);
  return [...new Set(words.length > 1 ? words : pieces)];
}

export function prepareIndex(records) {
  return records.map((record, order) => ({
    ...record,
    order,
    normalizedId: normalize(record.id),
    questionKey: normalize(record.question),
    answerKey: normalize([record.answer, record.keywords].filter(Boolean).join(" ")),
  }));
}

export function searchEntries(index, rawQuery) {
  const query = normalize(rawQuery);
  if (!query) return [];
  const terms = queryTerms(query, rawQuery);
  const results = [];
  for (const record of index) {
    const { questionKey, answerKey, normalizedId } = record;
    if (normalizedId === query) {
      results.push({ record, score: 1000 });
      continue;
    }
    const exact = questionKey === query ? 22
      : questionKey.includes(query) ? 14
        : answerKey.includes(query) ? 5 : 0;
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      const points = questionKey.includes(term) ? 8 : answerKey.includes(term) ? 2 : 0;
      if (points) matched++;
      score += points;
    }
    if (exact || (matched > 0 && matched === terms.length)) {
      results.push({ record, score: exact + score });
    }
  }
  results.sort((a, b) => b.score - a.score || a.record.order - b.record.order);
  return distinctRecords(results.map(({ record }) => record), query);
}

export function distinctRecords(records, exactId) {
  const positions = new Map();
  const distinct = [];
  for (const record of records) {
    const key = [record.kind, record.question, record.answer]
      .map((value) => value.normalize("NFKC").replace(/\s+/g, " ").trim()).join("\0");
    const position = positions.get(key);
    if (position === undefined) {
      positions.set(key, distinct.length);
      distinct.push(record);
      continue;
    }
    const earlier = distinct[position];
    if (record.kind === "faq" && record.sourceRole === "original" && earlier.sourceRole === "distribution" &&
        (!exactId || earlier.normalizedId !== exactId) && (!record.related || earlier.related)) {
      distinct[position] = record;
    }
  }
  return distinct;
}

export function matchesKind(record, kind) {
  return !kind || record.kind === kind || (kind === "contact" && record.kind === "directory");
}

export function prioritizeOtherKind(records, visible) {
  if (records.length <= visible) return records;
  const other = records[0].kind === "faq" ? ["contact", "directory"] : ["faq"];
  const position = records.findIndex((record) => other.includes(record.kind));
  if (position >= visible) {
    const [record] = records.splice(position, 1);
    records.splice(visible - 1, 0, record);
  }
  return records;
}

export async function searchWithRelated(index, text, kind, loadRelated) {
  const acceptsKind = (result) => matchesKind(result, kind);
  const matches = searchEntries(index, text).filter(acceptsKind);
  const limit = (records) => (kind ? records : prioritizeOtherKind(records, 50)).slice(0, 50);
  const query = normalize(text);
  if (matches.length >= 5 || matches.some(({ normalizedId, questionKey }) =>
    normalizedId === query || questionKey === query)) return limit(matches);

  const words = relatedTerms(text, normalize);
  if (words.terms.size < 2 && !words.expansion.size) return limit(matches);
  const postings = await loadRelated();
  if (!postings) return limit(matches);
  const evidence = !kind || kind === "faq" ? questionEvidence(postings, index.length, text, normalize) : null;
  const related = rankRelated(postings, index.length, words)
    .filter((order) => !evidence || evidence.has(order))
    .map((order) => index[order]).filter(acceptsKind)
    .map((record) => ({ ...record, related: true }));
  return limit(distinctRecords([...matches, ...related]));
}

export function prepareFaqs(records) {
  return prepareIndex(records.filter(({ kind, answer }) => kind === "faq" && answer));
}

function questionSubject(question) {
  return normalize(question).replace(/[。!?]+$/, "")
    .replace(/(?:とは|って)(?:何|なん|なに)(?:ですか)?$|について(?:教えて(?:ください)?|知りたい)?$/, "").trim();
}

export function retrieveFaqs(index, question) {
  const text = normalize(question, false).replace(qaAliasPattern, (match) => searchAliases[match]);
  const query = normalize(text).replace(/[。、!?]+$/, "");
  const exactId = index.find(({ normalizedId }) => normalizedId === query);
  if (exactId) return [{ ...exactId, canAnswer: true }];
  if (!segmenter) return searchEntries(index, text).slice(0, 4);

  const terms = [...new Set([...segmenter.segment(text)]
    .filter(({ segment, isWordLike }) => isWordLike && (segment.length > 1 || /\p{Script=Han}/u.test(segment))
      && !qaStopWords.has(segment))
    .map(({ segment }) => normalize(segment)))];
  if (!terms.length) {
    // The Japanese segmenter can split names written in hiragana into single characters.
    const subject = questionSubject(text);
    if (subject.length < 2 || qaStopWords.has(subject)) return [];
    terms.push(subject);
  }
  const asksDeadline = /いつまで|期限/.test(query);

  // Rare terms in FAQ titles carry more weight than mentions in answer text.
  const scores = new Float64Array(index.length);
  const matched = new Uint8Array(index.length);
  const titleMatch = new Uint8Array(index.length);
  for (const term of terms) {
    const points = index.map(({ questionKey, answerKey }) => questionKey.includes(term) ? 3 : answerKey.includes(term) ? 1 : 0);
    const frequency = points.reduce((count, point) => count + Number(point > 0), 0);
    const weight = Math.log1p(index.length / (frequency + 1)) * (term.length === 1 ? 0.3 : 1);
    for (let i = 0; i < points.length; i++) {
      scores[i] += points[i] * weight;
      if (points[i]) matched[i]++;
      if (points[i] === 3) titleMatch[i] = 1;
    }
  }

  const seen = new Set();
  return index.map((record, i) => {
    const deadline = /いつまで|期限/.test(record.questionKey);
    return {
      record,
      score: scores[i] + (record.questionKey.includes(query) ? 16 : 0) + (asksDeadline && deadline ? 5 : 0),
      matched: matched[i],
      // Partial matches can be shown as links. Generation needs coverage of the whole question.
      canAnswer: titleMatch[i] === 1 && matched[i] === terms.length && (!asksDeadline || deadline),
    };
  }).filter(({ matched, score }) => matched >= Math.min(terms.length, 2) && score >= 5)
    .sort((a, b) => b.score - a.score || a.record.order - b.record.order)
    .filter(({ record }) => {
      const key = record.question + "\0" + record.answer;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 4).map(({ record, canAnswer }) => ({ ...record, canAnswer }));
}
