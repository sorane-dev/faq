const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("ja", { granularity: "word" }) : null;
const stop = new Set("こと もの ため 場合 方 する した すれ でき できる です ます ある あり でした いく いる おり なる なり なっ ない おく いい どう どこ いつ まで から など による ついて 知り 教え ください くだ さい でしょう".split(" "));
export const relatedStopWords = Object.freeze([...stop]);
const aliases = new Map([
  ["子供手当", "児童手当"], ["子ども手当", "児童手当"],
  ["マイナ保険証", "マイナンバーカード 健康保険証"],
  ["マイナカード", "マイナンバーカード"], ["マイナンバーのカード", "マイナンバーカード"],
  ["マイナンバーの番号", "個人番号"],
  ["失業手当", "雇用保険 基本手当"], ["失業保険", "雇用保険"],
  ["離職した証明", "離職票"], ["ネット通販", "通信販売"], ["通販サイト", "通信販売"],
  ["電子確定申告", "e-Tax 電子申告"], ["税のネット申告", "e-Tax 電子申告"],
  ["年金の掛け金", "国民年金 保険料"], ["年金の支払いを後から", "国民年金保険料 追納"],
  ["戸籍のコピー", "戸籍証明書 戸籍謄本"], ["戸籍の写し", "戸籍証明書 戸籍謄本"],
  ["家の権利証", "登記識別情報 登記済証"], ["在留ビザ", "在留資格"],
  ["資格外の仕事", "資格外活動許可"], ["発表された揺れの強さ", "震度"],
  ["豪雨の一番強い警報", "大雨特別警報"], ["合言葉", "パスワード"],
  ["相談の電話先", "相談窓口"],
]);
export const relatedAliases = Object.freeze(Object.fromEntries(aliases));
const aliasPattern = new RegExp([...aliases.keys()].join("|"), "g");
const generalQuestionWords = new Set("何 分 確認 方法 手段 必要 可能 手続 手続き 申請 相談 案内 所管 管轄 自分 問い合わせ 問合せ 電話 番号 受付 場所 制度 情報 担当".split(" "));
export const relatedGeneralQuestionWords = Object.freeze([...generalQuestionWords]);
const fieldWeights = [3, 1, 1];
const lengthWeights = [0.45, 0.75, 0.45];

function words(value, normalize) {
  if (!segmenter) return [];
  return Array.from(segmenter.segment(normalize(value)), ({ segment, isWordLike }) =>
    isWordLike && (segment.length > 1 || /\p{Script=Han}/u.test(segment)) && !stop.has(segment) ? segment : null,
  ).filter(Boolean);
}

export function relatedTerms(query, normalize) {
  const original = query.normalize("NFKC");
  const expanded = original.replace(aliasPattern, (word) => ` ${aliases.get(word)} `);
  return {
    terms: new Set(words(query, normalize)),
    expansion: expanded === original ? new Set() : new Set(words(expanded, normalize)),
  };
}

export function questionEvidence(postings, count, query, normalize) {
  const expanded = normalize(query, false).replace(aliasPattern, (word) => ` ${aliases.get(word)} `);
  const orders = new Set();
  if (!segmenter) return orders;
  const terms = new Set();
  for (const { segment, isWordLike } of segmenter.segment(expanded)) {
    if (!isWordLike || segment.length < 2 || stop.has(segment) || generalQuestionWords.has(segment)) continue;
    if (!/^[ぁ-ゖ]+$/u.test(segment)) terms.add(normalize(segment));
  }
  // Very common words can rank candidates but are weak evidence that the subject matches.
  for (const term of terms) {
    if (!Object.hasOwn(postings, term)) continue;
    const docs = postings[term];
    if (docs.length / 2 > Math.max(5, count * 0.09)) continue;
    for (let i = 0; i < docs.length; i += 2) orders.add(docs[i]);
  }
  return orders;
}

export function buildRelatedIndex(records, normalize) {
  const fields = records.map(({ question, answer, detail, keywords }) =>
    [question, answer.slice(0, 500), [detail, keywords].filter(Boolean).join(" ")].map((field) => words(field, normalize)));
  const averages = fieldWeights.map((_, i) =>
    fields.reduce((sum, doc) => sum + doc[i].length, 0) / fields.length || 1);
  const postings = new Map();
  for (const [order, doc] of fields.entries()) {
    const frequencies = new Map();
    for (const [i, tokens] of doc.entries()) {
      const weight = fieldWeights[i] / (1 - lengthWeights[i] + lengthWeights[i] * tokens.length / averages[i]);
      for (const word of tokens) frequencies.set(word, (frequencies.get(word) ?? 0) + weight);
    }
    for (const [word, frequency] of frequencies) {
      if (!postings.has(word)) postings.set(word, []);
      // Store each document's length-adjusted BM25F contribution as a scaled integer.
      postings.get(word).push(order, Math.round(1e4 * frequency / (frequency + 1.2)));
    }
  }
  return Object.fromEntries(postings);
}

export function rankRelated(postings, count, { terms, expansion }) {
  function rank(words) {
    const scores = new Float64Array(count);
    const matches = new Uint8Array(count);
    for (const word of words) {
      if (!Object.hasOwn(postings, word)) continue;
      const docs = postings[word];
      const frequency = docs.length / 2;
      const weight = Math.log1p((count - frequency + 0.5) / (frequency + 0.5));
      for (let i = 0; i < docs.length; i += 2) {
        const record = docs[i];
        scores[record] += weight * docs[i + 1];
        matches[record]++;
      }
    }
    const minimum = Math.min(words.size, 2);
    const ranks = [];
    if (!minimum) return ranks;
    for (let record = 0; record < count; record++) {
      if (matches[record] >= minimum) ranks.push([record, scores[record]]);
    }
    return ranks
      .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  }

  const original = rank(terms);
  if (!expansion.size) return original.map(([record]) => record);
  const combined = new Map();
  for (const results of [original.slice(0, 50), rank(expansion).slice(0, 50)]) {
    for (const [rank, [record]] of results.entries()) {
      combined.set(record, (combined.get(record) ?? 0) + 1 / (31 + rank));
    }
  }
  return [...combined].sort((a, b) => b[1] - a[1]).map(([record]) => record);
}
