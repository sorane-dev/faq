const aliases = new Map([
  ["引っ越し", "転居"], ["引越し", "転居"], ["引越", "転居"],
  ["引っ越す", "転居"], ["引っ越した", "転居した"], ["旅券", "パスポート"],
]);
const aliasPattern = new RegExp([...aliases.keys()].sort((a, b) => b.length - a.length).join("|"), "g");
const stopWords = new Set(["する", "した", "ある", "たい", "について", "ください", "知り", "どう", "でき", "ます", "です", "教え", "方法"]);
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : null;

export function normalize(value, foldKana = true) {
  const text = value.normalize("NFKC").toLowerCase().replace(aliasPattern, (match) => aliases.get(match))
    .replace(/\s+/g, " ").trim();
  return foldKana ? text.replace(/[ァ-ヶ]/g, (match) => String.fromCharCode(match.charCodeAt(0) - 0x60)) : text;
}

function queryTerms(value) {
  const pieces = value.split(/[\s、。!?：:,]+/).filter(Boolean);
  if (pieces.length > 1 || !segmenter) return [...new Set(pieces)];
  const words = [...segmenter.segment(value)].map(({ segment, isWordLike }) =>
    isWordLike && segment.length > 1 && !stopWords.has(segment) ? segment : null).filter(Boolean);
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
  const terms = queryTerms(query);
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
  const seen = new Set();
  return results.map(({ record }) => record).filter((record) => {
    const key = [record.kind, record.question, record.answer].join("\0");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mountSearch(form) {
  const query = form.querySelector("#query");
  const results = document.querySelector("#search-results");
  const status = document.querySelector("#search-status");
  const hits = document.querySelector("#hits");
  const more = document.querySelector("#more-results");
  const help = document.querySelector("#search-help");
  const pageSize = 12;
  let index;
  let request = 0;
  let matches = [];
  let rendered = 0;

  function addResults() {
    const fragment = document.createDocumentFragment();
    for (const record of matches.slice(rendered, rendered + pageSize)) {
      const item = document.createElement("li");
      item.dataset.kind = record.kind;
      const label = document.createElement("span");
      label.className = "result-topic";
      const kind = document.createElement("span");
      kind.className = "result-kind";
      kind.textContent = record.kind === "contact" ? "窓口" : "FAQ";
      label.append(kind);
      if (record.detail) label.append(" · " + record.detail);
      const link = document.createElement("a");
      link.href = record.url;
      link.textContent = record.question;
      const snippet = document.createElement("p");
      snippet.textContent = record.answer.length > 150 ? record.answer.slice(0, 150) + "…" : record.answer;
      item.append(label, link, snippet);
      fragment.append(item);
    }
    hits.append(fragment);
    rendered = hits.children.length;
    more.hidden = rendered >= matches.length;
    status.textContent = matches.length.toLocaleString("ja-JP") + "件（" +
      rendered.toLocaleString("ja-JP") + "件表示）";
  }

  async function refresh(scroll = false) {
    const revision = ++request;
    const text = query.value.trim();
    hits.replaceChildren();
    more.hidden = true;
    help.hidden = true;
    results.hidden = !text;
    if (!text) {
      results.removeAttribute("aria-busy");
      return;
    }
    status.textContent = "FAQと窓口を検索しています。";
    results.setAttribute("aria-busy", "true");
    try {
      index ??= fetch(form.dataset.index).then((response) => {
        if (!response.ok) throw new Error("Search index unavailable");
        return response.json();
      }).then(prepareIndex).catch((error) => {
        index = undefined;
        throw error;
      });
      const records = await index;
      if (revision !== request) return;
      matches = searchEntries(records, text);
      rendered = 0;
      if (matches.length) {
        // Give the best result of each matching kind a place on the first page.
        const otherKind = matches.findIndex((record) => record.kind !== matches[0].kind);
        if (otherKind >= pageSize) {
          const [record] = matches.splice(otherKind, 1);
          matches.splice(pageSize - 1, 0, record);
        }
        addResults();
      } else {
        status.textContent = "一致するFAQ・窓口はありません。短いキーワードでお試しください。";
        help.hidden = false;
      }
    } catch {
      if (revision !== request) return;
      status.textContent = "検索用データを読み込めませんでした。下の一覧からお探しください。";
      help.hidden = false;
    } finally {
      if (revision === request) {
        results.removeAttribute("aria-busy");
        if (scroll) results.scrollIntoView({ block: "start" });
      }
    }
  }

  function loadAddress(scroll = false) {
    const params = new URLSearchParams(location.hash.slice(1));
    query.value = (params.get("q") ?? "").slice(0, 120);
    refresh(scroll && !!query.value);
  }

  function submit() {
    const term = query.value.trim();
    const address = term ? "#" + new URLSearchParams({ q: term }) : location.pathname;
    history.replaceState(null, "", address);
    refresh(!!term);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  more.addEventListener("click", () => {
    const firstNewIndex = rendered;
    addResults();
    hits.children[firstNewIndex]?.querySelector("a").focus();
  });
  window.addEventListener("hashchange", () => loadAddress(true));
  document.querySelector(".search-examples").hidden = false;
  form.hidden = false;
  loadAddress();
}

if (typeof document !== "undefined") {
  const form = document.querySelector("#faq-search");
  if (form) mountSearch(form);
}
