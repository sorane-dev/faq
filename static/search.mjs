import { registerContentTools, registerSearchTool } from "@sorane/search/assets/webmcp.mjs";
import { setupAiAnswer } from "@sorane/search/assets/ai-answer.mjs";
import { questionEvidence, rankRelated, relatedTerms } from "./related-search.mjs";
import { readSaved, savedSet } from "./offline-data.mjs";

const kinds = { faq: "FAQ", contact: "窓口", directory: "窓口一覧", source: "公式の案内" };

const aliases = new Map([
  ["引っ越し", "転居"], ["引越し", "転居"], ["引越", "転居"],
  ["引っ越す", "転居"], ["引っ越した", "転居した"], ["旅券", "パスポート"],
]);
const aliasPattern = new RegExp([...aliases.keys()].sort((a, b) => b.length - a.length).join("|"), "g");
const stopWords = new Set(["する", "した", "ある", "たい", "について", "ください", "知り", "どう", "でき", "ます", "です", "教え", "方法", "どこ", "でも"]);
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : null;

export function normalize(value, foldKana = true) {
  const text = value.normalize("NFKC").toLowerCase().replace(aliasPattern, (match) => aliases.get(match))
    .replace(/\s+/g, " ").trim();
  return foldKana ? text.replace(/[ァ-ヶ]/g, (match) => String.fromCharCode(match.charCodeAt(0) - 0x60)) : text;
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

function contactDetails(contact) {
  const content = document.createDocumentFragment();
  const channels = document.createElement("p");
  channels.className = "result-contact-links";
  for (const channel of contact.channels ?? []) {
    const phone = channel.kind === "phone";
    const url = phone
      ? URL.parse(`tel:${channel.number.replace("#", "%23")}`)
      : URL.parse(channel.url);
    if (!url || url.username || url.password || (!phone && !["http:", "https:"].includes(url.protocol))) continue;
    const link = document.createElement("a");
    link.href = url.href;
    link.textContent = channel.label;
    channels.append(link);
  }
  if (channels.childElementCount) content.append(channels);

  const fields = document.createElement("dl");
  fields.className = "result-contact-details";
  for (const [label, value] of [
    ["電話・連絡方法", contact.phone], ["受付時間", contact.hours], ["所在地", contact.address],
    ["メール", contact.email], ["FAX", contact.fax],
  ]) {
    if (!value) continue;
    const name = document.createElement("dt");
    name.textContent = label;
    const text = document.createElement("dd");
    text.textContent = value;
    fields.append(name, text);
  }
  if (fields.childElementCount) content.append(fields);
  return content;
}

function safeHref(raw) {
  if (typeof raw !== "string") return "#";
  const trimmed = raw.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\")) {
    return "#";
  }
  if (trimmed.startsWith("/")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "#";
  } catch {
    return "#";
  }
}

function mountSearch(form) {
  const query = form.querySelector("#query");
  const results = document.querySelector("#search-results");
  const status = document.querySelector("#search-status");
  const searchMode = document.querySelector("#search-mode");
  const hits = document.querySelector("#hits");
  const more = document.querySelector("#more-results");
  const help = document.querySelector("#search-help");
  const heading = document.querySelector("#results-heading");
  const routingButton = form.querySelector("#contact-routing");
  const routingHelp = document.querySelector("#contact-routing-help");
  const aiAnswer = setupAiAnswer(results, { lang: "ja", maxSources: 5, queryExpansion: true });
  const toAiSources = (list) => list.map((record) => ({
    title: record.question,
    heading: [kinds[record.kind], record.detail].filter(Boolean).join(" · "),
    url: safeHref(record.url),
    text: record.answer,
  }));
  const pageSize = 12;
  let index;
  let relatedIndex;
  let request = 0;
  let toolRequest = 0;
  let matches = [];
  let rendered = 0;
  let activeSearch;
  let offline;

  function addResults() {
    const fragment = document.createDocumentFragment();
    for (const record of matches.slice(rendered, rendered + pageSize)) {
      const item = document.createElement("li");
      item.dataset.kind = record.kind;
      const label = document.createElement("span");
      label.className = "result-topic";
      const kind = document.createElement("span");
      kind.className = "result-kind";
      kind.textContent = kinds[record.kind];
      label.append(kind);
      if (record.related) label.append(" · 関連候補");
      if (record.detail) label.append(" · " + record.detail);
      const link = document.createElement("a");
      link.href = safeHref(record.url);
      link.textContent = record.question;
      const snippet = document.createElement("p");
      snippet.textContent = record.answer.length > 150 ? record.answer.slice(0, 150) + "…" : record.answer;
      item.append(label, link, snippet);
      if (record.contact) item.append(contactDetails(record.contact));
      fragment.append(item);
    }
    hits.append(fragment);
    rendered = hits.children.length;
    more.hidden = rendered >= matches.length;
    status.textContent = matches.length.toLocaleString("ja-JP") + "件（" +
      rendered.toLocaleString("ja-JP") + "件表示）";
  }

  function loadIndex(url) {
    return fetch(url).then((response) => {
      if (!response.ok) throw new Error("Search index unavailable");
      return response.json();
    });
  }

  function loadRelated() {
    relatedIndex ??= loadIndex(form.dataset.related).catch(() => {
      relatedIndex = undefined;
      return null;
    });
    return relatedIndex;
  }

  async function searchLocally(text, kind) {
    const saved = await savedSet().catch(() => null);
    if (saved) {
      if (offline?.name !== saved.cacheName) offline = { name: saved.cacheName };
      const data = offline;
      data.index ??= readSaved(saved, "index").then(prepareIndex).catch(() => null);
      const records = await data.index;
      if (records) {
        const load = () => data.related ??= readSaved(saved, "related").catch(() => null);
        return { matches: await searchWithRelated(records, text, kind, load), savedAt: saved.checkedAt };
      }
    }
    index ??= loadIndex(form.dataset.index).then(prepareIndex).catch((error) => {
      index = undefined;
      throw error;
    });
    return { matches: await searchWithRelated(await index, text, kind, loadRelated), local: true };
  }

  async function searchOnline(text, kind, signal, mode) {
    if (!navigator.onLine) return null;
    const response = await fetch("/api/search", {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: text, kind, mode }),
      signal: AbortSignal.any([AbortSignal.timeout(4000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) return null;
    const result = await response.json();
    return Array.isArray(result.results) ? { matches: result.results, routing: result.routing } : null;
  }

  async function findMatches(text, kind, signal) {
    const online = await searchOnline(text, kind, signal).catch(() => null);
    signal?.throwIfAborted();
    const result = online ?? await searchLocally(text, kind);
    if (!kind) prioritizeOtherKind(result.matches, pageSize);
    return result;
  }

  function showMatches(found) {
    matches = found.matches;
    rendered = 0;
    if (found.routing) {
      if (matches.length) {
        searchMode.textContent = "取扱業務と連絡先を確認してから、お問い合わせください。";
        searchMode.hidden = false;
        addResults();
      } else {
        status.textContent = found.routing === "no-match"
          ? "収録データから案内できる窓口が見つかりませんでした。手続き名や制度名を加えてお試しください。"
          : "オンラインで窓口候補を探せませんでした。「検索」からキーワードでお探しください。";
        routingHelp.hidden = false;
      }
      return;
    }
    if (found.savedAt) {
      const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" });
      searchMode.textContent = `端末の保存データで検索しています（${date.format(new Date(found.savedAt))}確認分）。`;
    } else {
      searchMode.textContent = found.local ? "キーワードで検索しています。" : "";
    }
    searchMode.hidden = !searchMode.textContent;
    if (matches.length) addResults();
    else {
      status.textContent = "一致するFAQ・窓口はありません。短いキーワードでお試しください。";
      help.hidden = false;
    }
  }

  async function refresh(scroll = false, routeContact = false) {
    aiAnswer.cancel();
    activeSearch?.abort();
    const controller = new AbortController();
    activeSearch = controller;
    const revision = ++request;
    const text = query.value.trim();
    hits.replaceChildren();
    more.hidden = true;
    help.hidden = true;
    if (routingHelp) routingHelp.hidden = true;
    heading.textContent = routeContact ? "問い合わせ先の候補" : "検索結果";
    searchMode.hidden = true;
    results.hidden = !text;
    if (!text) {
      aiAnswer.clear();
      results.removeAttribute("aria-busy");
      return;
    }
    if (routeContact) aiAnswer.clear();
    status.textContent = routeContact ? "問い合わせ先を探しています。" : "FAQと窓口を検索しています。";
    results.setAttribute("aria-busy", "true");
    try {
      const found = routeContact
        ? await searchOnline(text, undefined, controller.signal, "contact-routing").catch(() => null)
        : await findMatches(text, undefined, controller.signal);
      if (revision !== request) return;
      if (routeContact && !found?.routing) showMatches({ matches: [], routing: "unavailable" });
      else {
        showMatches(found);
        if (!routeContact) {
          aiAnswer.onSearch({
            query: text,
            results: toAiSources(found.matches),
            runSearch: async (expandedQuery, sig) => toAiSources((await findMatches(expandedQuery, undefined, sig)).matches),
          }).catch(() => {});
        }
      }
    } catch {
      if (revision !== request) return;
      aiAnswer.clear();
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
    refresh(scroll && !!query.value, Boolean(routingButton && params.get("mode") === "contact"));
  }

  function updateAddress(term, routeContact = false) {
    const params = new URLSearchParams({ q: term });
    if (routeContact) params.set("mode", "contact");
    const address = term ? "#" + params : `${location.pathname}${location.search}`;
    history.replaceState(null, "", address);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const term = query.value.trim();
    const routeContact = Boolean(routingButton && event.submitter === routingButton);
    updateAddress(term, routeContact);
    refresh(!!term, routeContact);
  });
  more.addEventListener("click", () => {
    const firstNewIndex = rendered;
    addResults();
    hits.children[firstNewIndex]?.querySelector("a").focus();
  });
  registerContentTools(form, {
    tokenizeQuery: (query) => normalize(query).split(/\s+/).filter(Boolean),
    normalizeText: normalize,
  });
  registerSearchTool({
    description: "Search Japanese government FAQs, contact offices and official guides. Returns results with source URLs and excerpts, plus published contact channels and hours when available. When sourceRole is distribution, sourcePublisher identifies the data distributor. When present, agency and agencyUrl identify the institution and its official guide for the subject. An official-referral answerStatus directs you to answerReferralUrl for the authoritative guidance. Verify that related matches cover the question before using them to answer.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 120 },
        kind: { type: "string", enum: ["faq", "contact", "source"], description: "Optional filter. Contact includes official directory links." },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      },
      required: ["query"], additionalProperties: false,
    },
    async execute(input, { signal } = {}) {
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).some((key) => !["query", "kind", "limit"].includes(key))) {
        throw new TypeError("Expected query, optional kind and limit");
      }
      const { query: text, kind, limit = 8 } = input;
      if (typeof text !== "string" || !text.trim() || text.length > 120 ||
          (kind !== undefined && !["faq", "contact", "source"].includes(kind)) ||
          !Number.isInteger(limit) || limit < 1 || limit > 20) {
        throw new TypeError("Invalid FAQ search input");
      }
      signal?.throwIfAborted();
      const revision = request;
      const toolRevision = ++toolRequest;
      const found = await findMatches(text.trim(), kind, signal);
      signal?.throwIfAborted();
      if (revision === request && toolRevision === toolRequest) {
        activeSearch?.abort();
        aiAnswer.clear();
        ++request;
        query.value = text.trim();
        updateAddress(query.value);
        hits.replaceChildren();
        more.hidden = true;
        help.hidden = true;
        if (routingHelp) routingHelp.hidden = true;
        heading.textContent = "検索結果";
        results.hidden = false;
        results.removeAttribute("aria-busy");
        showMatches(found);
      }
      return {
        count: found.matches.length,
        results: found.matches.slice(0, limit).map((result) => ({
          kind: result.kind, title: result.question, detail: result.detail,
          text: result.answer.slice(0, 1800), url: new URL(result.url, document.baseURI).href,
          ...(result.contact ? { contact: result.contact } : {}),
          ...(result.related ? { match: "related" } : {}),
          ...(result.sourceUrl ? { sourceUrl: result.sourceUrl } : {}),
          ...(result.sourceRole ? { sourceRole: result.sourceRole, sourcePublisher: result.sourcePublisher } : {}),
          ...(result.agency ? { agency: result.agency, agencyUrl: result.agencyUrl } : {}),
          ...(result.answerStatus ? { answerStatus: result.answerStatus, answerReferralUrl: result.answerReferralUrl } : {}),
        })),
      };
    },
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
