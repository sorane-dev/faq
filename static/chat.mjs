import { registerContentTools, registerSearchTool } from "@sorane/search/assets/webmcp.mjs";
import { executeChatRetrieval } from "./chat-retrieval.mjs";
import {
  normalize,
  prepareFaqs,
  prepareIndex,
  prioritizeOtherKind,
  searchWithRelated,
} from "./search.mjs";
import {
  buildClarificationOptions,
  createLocalAiProvider,
  createLocalTranslator,
  dedupeRecords,
  detectSensitiveInput,
  evaluateRecordFreshness,
  isNonJapaneseQuery,
  mergeCandidateLists,
  resolveAutoChatMode,
  resolveBrowserLanguage,
  safeHref,
  verifySummaryGrounding,
} from "./local-ai.mjs";
import {
  composeOverlayRecords,
  isAllowedOverlayManifestUrl,
  loadOverlayPack,
  matchMunicipalityByPostal,
} from "./pack-overlay.mjs";
import { buildRelatedIndex } from "./related-search.mjs";
import { readSaved, savedSet } from "./offline-data.mjs";
import { buildReplySpeechText, createSpeechController } from "./speech.mjs";

const offlineDateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" });
const enDateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "Asia/Tokyo" });

const UI_COPY = {
  ja: {
    kinds: { faq: "FAQ", contact: "窓口", directory: "窓口一覧", source: "公式の案内" },
    welcome: "お聞きになりたいことはどのようなことですか？\n分野を選ぶか、下の入力欄からそのまま質問できます。",
    placeholder: "ご質問を入力してください。",
    reset: "はじめから",
    allTopics: "その他の分野はこちら",
    backToTopics: "分野一覧に戻る",
    backToTopic: (label) => `「${label}」の質問に戻る`,
    topicListCount: () => "お聞きになりたいことを次の中からお選びください。",
    topicSamples: (label) => `「${label}」について、お聞きになりたいことを次の中からお選びください。`,
    topicAllFaqs: (label) => `「${label}」の全FAQを見る`,
    menuError: "分野一覧を読み込めませんでした。下の入力欄から検索できます。",
    openTopics: "分野一覧ページを開く",
    openContacts: "国等の相談窓口はこちら",
    ttsAutoLabel: "自動読み上げ",
    ttsAutoAria: "回答の自動読み上げ",
    ttsSpeak: "読み上げ",
    ttsStop: "停止",
    ttsSpeakAria: "回答を音声で読み上げる",
    ttsStopAria: "読み上げを停止",
    loadingFaq: "FAQ本文を読み込んでいます…",
    loadFaqError: "FAQ本文を読み込めませんでした。ページリンクからご確認ください。",
    detailLinkFallback: "詳細ページでご確認ください。",
    searching: "FAQと窓口を探しています…",
    rewriting: "日本語でFAQを再検索しています…",
    expanding: "補足キーワードで再検索しています…",
    generatingStart: "端末内AIで回答を準備しています…",
    generatingStream: "回答を生成しています…",
    stop: "中断",
    noResults: "お調べの内容に該当する回答が見つかりませんでした。表現を変えて入力するか、分野や相談窓口からお選びください。",
    relatedHeading: "関連する公式FAQ・窓口",
    relatedStatus: "関連する公式FAQ・窓口を表示します。",
    relatedContacts: "関連する相談窓口",
    matchedContacts: "該当する相談窓口",
    otherCandidates: (count) => `その他の関連候補（${count}件）`,
    citations: "参考FAQ",
    translationLabel: "翻訳（端末内AI・原文は下を参照）",
    translatedSearchNote: (terms) => `日本語での再検索語: ${terms.join(" / ")}`,
    expandedSearchNote: (terms) => `補足検索語: ${terms.join(" / ")}`,
    officialReferralNote: "この項目は所管機関の公式案内もあわせてご確認ください。",
    openFaqPage: "回答ページを開く",
    openDetailPage: "詳細ページを開く",
    openOfficial: (agency) => (agency ? `${agency}の公式案内` : "公式ページで確認"),
    candidateLink: "回答ページ",
    aiBannerReady: "端末内AIを準備すると、要約回答を利用できます。",
    aiBannerSetup: "端末内AIを準備する",
    aiBannerPreparing: "端末内AIを準備しています…",
    aiBannerProgress: (pct) => `端末内AIを準備しています（${pct}%）…`,
    aiBannerFailed: "端末内AIを準備できませんでした。公式FAQの引用で案内します。",
    footerQuote: "公式FAQ引用",
    footerSummary: "要約",
    footerContact: "相談窓口",
    sourceSemantic: "セマンティック検索",
    sourceOnline: "オンライン検索",
    sourceLocal: "端末内検索",
    sourceSaved: (dateStr) => `端末の保存データで検索（${dateStr}確認分）`,
    summaryFailed: "要約を生成できませんでした。公式FAQの原文・候補をご確認ください。",
    abortedPartial: "回答の生成を中断しました（途中まで表示しています）。",
    aborted: "回答の作成を中断しました。",
    error: "回答を完了できませんでした。時間をおくか、分野一覧からご確認ください。",
    contactFields: {
      phone: "電話・連絡方法",
      hours: "受付時間",
      address: "所在地",
      email: "メール",
      fax: "FAX",
    },
    noteBeforeTerms: "名前、住所、収入、マイナンバーなどの個人情報は入力しないでください。回答は一般的な事項の案内であり、最新・個別の内容は公式ページや窓口でご確認ください。ご利用前に",
    termsLink: "利用規約",
    noteAfterTerms: "をご確認ください。",
    piiKinds: {
      mynumber: "マイナンバー",
      "pension-number": "基礎年金番号",
      "credit-card": "クレジットカード番号",
      "mobile-phone": "携帯電話番号",
      "personal-email": "個人メールアドレス",
    },
    piiBlocked: (labels) => `個人情報と思われる情報（${labels.join("・")}）が含まれているため送信を止めました。該当箇所を削除してからお試しください。`,
    groundingFallback: "要約内の数値や連絡先を公式FAQと照合できなかったため、公式FAQの原文を表示しています。",
    verifiedDate: (dateStr) => `${dateStr}確認`,
    freshnessExpired: (dateStr) => `掲載期限目安（${dateStr}）を過ぎています。最新の制度内容は公式ページや窓口でご確認ください。`,
    freshnessSnapshot: (dateStr) => `${dateStr}取得の保存版です。最新の内容は公式ページでご確認ください。`,
    freshnessStale: (dateStr) => `最終確認日（${dateStr}）から時間が経っています。最新の内容は公式ページでご確認ください。`,
    clarifyLabel: "複数の分野に該当しました。どの分野について詳しく知りたいですか？",
    clarifyGroupAria: "分野で絞り込む",
    clarifyChip: (topic, count) => `${topic}（${count}件）`,
    overlayActive: (name) => `${name}のFAQ・窓口を重ねて表示中`,
    overlayPortal: (name) => `${name}の公式サイト`,
    overlayClear: "国の共通FAQのみに戻す",
    overlayError: "自治体パックを読み込めなかったため、国の共通FAQのみ表示しています。",
    scopeMunicipality: (name) => `自治体案内（${name}）`,
    openLocalOfficial: (name) => `${name}の公式案内`,
    feedbackGroupAria: "この回答は役に立ちましたか？",
    feedbackHelpful: "解決した",
    feedbackNotHelpful: "解決しなかった",
    feedbackOutdated: "情報が古い・リンク切れ",
    feedbackThanks: "ご回答ありがとうございます。",
    overlayPickerLabel: "自治体を重ねる",
    overlayPickerPlaceholder: "郵便番号・自治体名（例：999-0001）",
    overlayPickerSelect: "自治体パックを選択",
    overlayPickerDefaultOption: "国の共通FAQのみ",
    overlayPickerApply: "適用",
    overlayPickerNoMatch: "該当する自治体パックが見つかりません。",
  },
  en: {
    kinds: { faq: "FAQ", contact: "Contact", directory: "Directory", source: "Official guide" },
    welcome: "What would you like to ask about?\nChoose a topic or type your question directly below.",
    placeholder: "Enter your question.",
    reset: "Start over",
    allTopics: "Other topics",
    backToTopics: "Back to topics",
    backToTopic: (label) => `Back to ${label}`,
    topicListCount: () => "Please choose a topic below (Japanese FAQs).",
    topicSamples: (label) => `Choose a question about "${label}" below.`,
    topicAllFaqs: (label) => `View all FAQs in "${label}"`,
    menuError: "Could not load topics. You can search using the input box below.",
    openTopics: "Browse topics",
    openContacts: "Government consultation offices",
    ttsAutoLabel: "Auto-read",
    ttsAutoAria: "Auto-read answers aloud",
    ttsSpeak: "Read aloud",
    ttsStop: "Stop",
    ttsSpeakAria: "Read aloud",
    ttsStopAria: "Stop reading aloud",
    loadingFaq: "Loading FAQ details…",
    loadFaqError: "Could not load FAQ details. Please open the linked page.",
    detailLinkFallback: "Please check the official detail page.",
    searching: "Searching Japanese FAQs and contacts…",
    rewriting: "Translating query to search Japanese FAQs…",
    expanding: "Searching with related Japanese keywords…",
    generatingStart: "Preparing an on-device summary…",
    generatingStream: "Generating answer…",
    stop: "Stop",
    noResults: "No matching answer was found. Try rephrasing your question, or browse topics and consultation offices below.",
    relatedHeading: "Related official FAQs and contacts",
    relatedStatus: "Showing related official FAQs and contacts (Japanese originals).",
    relatedContacts: "Related consultation offices",
    matchedContacts: "Matching consultation offices",
    otherCandidates: (count) => `Other related candidates (${count})`,
    citations: "Sources (Japanese)",
    translationLabel: "On-device translation (see Japanese original below)",
    translatedSearchNote: (terms) => `Japanese search terms: ${terms.join(" / ")}`,
    expandedSearchNote: (terms) => `Expanded Japanese terms: ${terms.join(" / ")}`,
    officialReferralNote: "Please also confirm the official guidance from the responsible agency.",
    openFaqPage: "Open FAQ page",
    openDetailPage: "Open detail page",
    openOfficial: (agency) => (agency ? `Official guide (${agency})` : "Official page"),
    candidateLink: "Open page",
    aiBannerReady: "Prepare on-device AI to enable summarized answers in your browser language.",
    aiBannerSetup: "Prepare on-device AI",
    aiBannerPreparing: "Preparing on-device AI…",
    aiBannerProgress: (pct) => `Preparing on-device AI (${pct}%)…`,
    aiBannerFailed: "Could not prepare on-device AI. Showing official FAQ quotes instead.",
    footerQuote: "Official FAQ quote",
    footerSummary: "Summary",
    footerContact: "Contact",
    sourceSemantic: "Semantic search",
    sourceOnline: "Online search",
    sourceLocal: "Local index",
    sourceSaved: (dateStr) => `Saved offline index (${dateStr})`,
    summaryFailed: "Could not generate a summary. Showing official Japanese FAQ sources instead.",
    abortedPartial: "Stopped generating (partial answer shown).",
    aborted: "Cancelled.",
    error: "Could not complete the answer. Please try again later or browse topics.",
    contactFields: {
      phone: "Phone / contact",
      hours: "Hours",
      address: "Address",
      email: "Email",
      fax: "FAX",
    },
    noteBeforeTerms: "Do not enter personal information (such as name, address, income, or My Number). Answers provide general information based on published FAQs; confirm current or case-specific details on official pages or with the relevant office. See the ",
    termsLink: "Terms of Use",
    noteAfterTerms: " before use.",
    piiKinds: {
      mynumber: "My Number (12 digits)",
      "pension-number": "Basic Pension Number",
      "credit-card": "credit card number",
      "mobile-phone": "mobile phone number",
      "personal-email": "personal email address",
    },
    piiBlocked: (labels) => `Submission blocked because possible personal information (${labels.join(", ")}) was detected. Please remove it and try again.`,
    groundingFallback: "Some numbers or contact details in the summary could not be verified against the official FAQ, so the verbatim original is shown instead.",
    verifiedDate: (dateStr) => `Verified ${dateStr}`,
    freshnessExpired: (dateStr) => `This FAQ is past its review/expiry date (${dateStr}). Please check the official page or contact office for current rules.`,
    freshnessSnapshot: (dateStr) => `Archived snapshot captured on ${dateStr}. Please check the official page for the latest information.`,
    freshnessStale: (dateStr) => `Last verified on ${dateStr}. Please confirm the latest details on the official page.`,
    clarifyLabel: "Matches span multiple topics. Which topic are you asking about?",
    clarifyGroupAria: "Narrow by topic",
    clarifyChip: (topic, count) => `${topic} (${count})`,
    overlayActive: (name) => `Showing ${name} local guidance overlaid on national FAQs`,
    overlayPortal: (name) => `${name} official website`,
    overlayClear: "Reset to national FAQs",
    overlayError: "Could not load municipality overlay pack; showing national FAQs only.",
    scopeMunicipality: (name) => `Local guidance (${name})`,
    openLocalOfficial: (name) => `${name} official page`,
    feedbackGroupAria: "Was this answer helpful?",
    feedbackHelpful: "Helpful",
    feedbackNotHelpful: "Not helpful",
    feedbackOutdated: "Outdated or broken link",
    feedbackThanks: "Thank you for your feedback.",
    overlayPickerLabel: "Add municipality",
    overlayPickerPlaceholder: "Postal code or city name",
    overlayPickerSelect: "Choose municipality pack",
    overlayPickerDefaultOption: "National FAQs only",
    overlayPickerApply: "Apply",
    overlayPickerNoMatch: "No matching municipality pack found.",
  },
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function recordLinkHref(record) {
  const base = safeHref(record?.url);
  if (record?.kind === "faq" && base !== "#" && base.startsWith("/") && !base.includes("#")) {
    return `${base}#answer`;
  }
  return base;
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === 20;
}

function applyEmbedLinkTarget(link, isEmbed) {
  if (!isEmbed || !link) return link;
  const href = link.getAttribute("href") ?? "";
  if (!href || href === "#" || href.toLowerCase().startsWith("tel:")) return link;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function isCrossOriginFrame() {
  try {
    if (window.self === window.top) return false;
    return window.top.location.origin !== location.origin;
  } catch {
    return true;
  }
}

function isAllowedEmbedParentOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === "https:") return parsed.origin;
    if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function getEmbedParentOrigin() {
  try {
    if (window.self === window.top) return null;
  } catch {
    // Cross-origin frame; inspect ancestorOrigins / referrer below.
  }
  const ancestor = location.ancestorOrigins?.[0];
  const fromAncestor = isAllowedEmbedParentOrigin(ancestor);
  if (fromAncestor) return fromAncestor;
  return isAllowedEmbedParentOrigin(document.referrer);
}

function buildContactDetails(contact, copy, { isEmbed = false } = {}) {
  const content = document.createDocumentFragment();
  const channels = el("p", "result-contact-links");
  for (const channel of contact.channels ?? []) {
    const isPhone = channel.kind === "phone";
    const raw = isPhone ? `tel:${String(channel.number ?? "").replace("#", "%23")}` : channel.url;
    const href = safeHref(raw, { allowTel: isPhone });
    if (href === "#") continue;
    const link = el("a", undefined, channel.label);
    link.href = href;
    applyEmbedLinkTarget(link, isEmbed);
    channels.append(link);
  }
  if (channels.childElementCount) content.append(channels);

  const fields = el("dl", "result-contact-details");
  for (const [label, value] of [
    [copy.contactFields.phone, contact.phone],
    [copy.contactFields.hours, contact.hours],
    [copy.contactFields.address, contact.address],
    [copy.contactFields.email, contact.email],
    [copy.contactFields.fax, contact.fax],
  ]) {
    if (!value) continue;
    fields.append(el("dt", undefined, label), el("dd", undefined, value));
  }
  if (fields.childElementCount) content.append(fields);
  return content;
}

function buildMetaLine(record, copy, { short = false } = {}) {
  if (short) {
    const parts = [];
    if (record.kind !== "faq") parts.push(copy.kinds[record.kind] ?? copy.kinds.source);
    if (record.detail) parts.push(record.detail);
    return parts.join(" · ");
  }
  const parts = [copy.kinds[record.kind] ?? copy.kinds.source];
  if (record.detail) parts.push(record.detail);
  return parts.join(" · ");
}

function mountChat(root) {
  const form = root.querySelector("#chat-form");
  const input = root.querySelector("#chat-input");
  const submitBtn = form?.querySelector(".chat-submit-btn") ?? form?.querySelector('button[type="submit"]');
  const logEl = root.querySelector("#chat-log");
  const resetBtn = root.querySelector("#chat-reset");
  const ttsToggleBtn = root.querySelector("#chat-tts-toggle");
  const aiBannerEl = root.querySelector("#chat-ai-banner");
  const aiBannerTextEl = root.querySelector("#chat-ai-banner-text");
  const aiSetupBtn = root.querySelector("#chat-ai-setup");
  const overlayBannerEl = root.querySelector("#chat-overlay-banner");
  const overlayPickerEl = root.querySelector("#chat-overlay-picker");
  const piiWarningEl = root.querySelector("#chat-pii-warning");
  const noteEl = root.querySelector("#chat-note");
  if (!form || !input || !logEl || !aiSetupBtn) return;

  const browserLang = resolveBrowserLanguage(globalThis.navigator);
  const copy = browserLang.isJapanese ? UI_COPY.ja : UI_COPY.en;
  if (!browserLang.isJapanese) {
    input.placeholder = copy.placeholder;
    if (resetBtn) resetBtn.textContent = copy.reset;
    aiSetupBtn.textContent = copy.aiBannerSetup;
    if (aiBannerTextEl) aiBannerTextEl.textContent = copy.aiBannerReady;
  }

  const provider = createLocalAiProvider({ lang: "ja", outputLang: browserLang.tag });
  const localTranslator = createLocalTranslator();
  const TTS_AUTO_KEY = "sorane-faq-tts-auto";
  const speakButtons = new Map();
  let speakIdSeq = 0;
  let autoSpeak = false;

  function syncSpeakButton(btn, isSpeaking) {
    if (!btn) return;
    const labelEl = btn.querySelector(".chat-speak-label");
    btn.setAttribute("aria-pressed", isSpeaking ? "true" : "false");
    btn.setAttribute("aria-label", isSpeaking ? copy.ttsStopAria : copy.ttsSpeakAria);
    if (isSpeaking) btn.dataset.speaking = "true";
    else delete btn.dataset.speaking;
    if (labelEl) labelEl.textContent = isSpeaking ? copy.ttsStop : copy.ttsSpeak;
  }

  const speech = createSpeechController({
    onStateChange({ speaking, id }) {
      for (const [entryId, btn] of speakButtons.entries()) {
        if (!btn.isConnected) {
          speakButtons.delete(entryId);
          continue;
        }
        syncSpeakButton(btn, Boolean(speaking && id === entryId));
      }
    },
  });

  function syncTtsToggle() {
    if (!ttsToggleBtn) return;
    ttsToggleBtn.textContent = copy.ttsAutoLabel;
    ttsToggleBtn.setAttribute("aria-label", copy.ttsAutoAria);
    ttsToggleBtn.setAttribute("aria-pressed", autoSpeak ? "true" : "false");
  }

  if (ttsToggleBtn && speech.isSupported()) {
    try {
      autoSpeak = localStorage.getItem(TTS_AUTO_KEY) === "on";
    } catch {
      autoSpeak = false;
    }
    syncTtsToggle();
    ttsToggleBtn.hidden = false;
    ttsToggleBtn.addEventListener("click", () => {
      autoSpeak = !autoSpeak;
      syncTtsToggle();
      try {
        localStorage.setItem(TTS_AUTO_KEY, autoSpeak ? "on" : "off");
      } catch {
        // Keep the current page setting when browser storage is blocked.
      }
      if (!autoSpeak && speech.isSpeaking()) speech.stop();
    });
  }

  function makeSvgIcon(className, paths) {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", className);
    for (const attrs of paths) {
      const node = document.createElementNS(svgNS, attrs.tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k !== "tag") node.setAttribute(k, v);
      }
      svg.append(node);
    }
    return svg;
  }

  function createSpeakControl(getSpeechPayload) {
    if (!speech.isSupported() || typeof getSpeechPayload !== "function") return null;
    const entryId = `tts-${++speakIdSeq}`;
    const btn = el("button", "chat-speak-btn");
    btn.type = "button";
    const speakerIcon = makeSvgIcon("icon-speaker", [
      { tag: "polygon", points: "11 5 6 9 2 9 2 15 6 15 11 19 11 5", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linejoin": "round" },
      { tag: "path", d: "M15.5 8.5a5 5 0 0 1 0 7", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round" },
      { tag: "path", d: "M18.8 5.5a9.5 9.5 0 0 1 0 13", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round" },
    ]);
    const stopIcon = makeSvgIcon("icon-stop", [
      { tag: "rect", x: "6", y: "6", width: "12", height: "12", rx: "2", fill: "currentColor" },
    ]);
    const labelEl = el("span", "chat-speak-label", copy.ttsSpeak);
    btn.append(speakerIcon, stopIcon, labelEl);
    syncSpeakButton(btn, false);
    speakButtons.set(entryId, btn);

    const speak = () => {
      const payload = getSpeechPayload();
      const { text, lang } = buildReplySpeechText(payload);
      if (!text) return false;
      return speech.speak(text, { id: entryId, lang });
    };

    btn.addEventListener("click", () => {
      if (speech.isSpeaking() && speech.activeId() === entryId) {
        speech.stop();
        return;
      }
      speak();
    });

    return { button: btn, speak, id: entryId };
  }

  let lastAiState = "unavailable";
  let activeController = null;
  let requestSeq = 0;
  let menuPromise;
  let dataPromise;
  let offlineCache;
  let activeOverlay = null;
  let activeOverlayUrl = null;
  let recentUserQuestions = [];

  const isEmbed = form.dataset.embed === "true";
  const parentOrigin = isEmbed ? getEmbedParentOrigin() : null;
  if (noteEl && !browserLang.isJapanese) {
    const termsAnchor = el("a", "", copy.termsLink);
    termsAnchor.href = "/terms.html";
    applyEmbedLinkTarget(termsAnchor, isEmbed);
    noteEl.replaceChildren(
      document.createTextNode(copy.noteBeforeTerms),
      termsAnchor,
      document.createTextNode(copy.noteAfterTerms),
    );
  }

  function renderOverlayBanner(overlay, { errorText } = {}) {
    if (!overlayBannerEl) return;
    overlayBannerEl.replaceChildren();
    if (errorText) {
      overlayBannerEl.append(el("p", "chat-overlay-banner-text", errorText));
      overlayBannerEl.hidden = false;
      return;
    }
    if (!overlay?.manifest) {
      overlayBannerEl.hidden = true;
      return;
    }
    const municipality = overlay.manifest.municipality;
    const name = municipality?.name ?? overlay.manifest.packId;
    overlayBannerEl.append(el("p", "chat-overlay-banner-text", copy.overlayActive(name)));
    const actions = el("div", "chat-overlay-banner-actions");
    const portalHref = safeHref(municipality?.portalUrl);
    if (portalHref !== "#") {
      const portalLink = el("a", undefined, copy.overlayPortal(name));
      portalLink.href = portalHref;
      applyEmbedLinkTarget(portalLink, isEmbed);
      actions.append(portalLink);
    }
    const clearBtn = el("button", "secondary chat-overlay-clear", copy.overlayClear);
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => clearOverlay());
    actions.append(clearBtn);
    overlayBannerEl.append(actions);
    overlayBannerEl.hidden = false;
  }

  let overlayPickerSelectEl = null;

  function syncOverlayPicker() {
    if (!overlayPickerSelectEl) return;
    overlayPickerSelectEl.value = activeOverlayUrl ?? "";
  }

  function clearOverlay() {
    activeOverlay = null;
    activeOverlayUrl = null;
    dataPromise = undefined;
    renderOverlayBanner(null);
    syncOverlayPicker();
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.has("overlay")) {
      params.delete("overlay");
      const nextHash = params.toString();
      history.replaceState(null, "", nextHash ? `#${nextHash}` : location.pathname + location.search);
    }
  }

  async function activateOverlay(rawUrl) {
    const trimmed = String(rawUrl ?? "").trim();
    if (!trimmed) return false;
    if (trimmed === activeOverlayUrl && activeOverlay) return true;
    const allowedOrigins = isEmbed && parentOrigin ? [parentOrigin] : [];
    if (!isAllowedOverlayManifestUrl(trimmed, { baseOrigin: location.origin, allowedOrigins })) {
      renderOverlayBanner(null, { errorText: copy.overlayError });
      return false;
    }
    try {
      const loaded = await loadOverlayPack(trimmed, { baseOrigin: location.origin, allowedOrigins });
      activeOverlay = loaded;
      activeOverlayUrl = trimmed;
      dataPromise = undefined;
      renderOverlayBanner(loaded);
      syncOverlayPicker();
      return true;
    } catch {
      activeOverlay = null;
      activeOverlayUrl = null;
      dataPromise = undefined;
      renderOverlayBanner(null, { errorText: copy.overlayError });
      syncOverlayPicker();
      return false;
    }
  }

  async function loadOverlayRegistryPicker() {
    if (!overlayPickerEl) return;
    const res = await fetch("/packs/registry.json", { cache: "no-cache" }).catch(() => null);
    if (!res?.ok) return;
    const registry = await res.json().catch(() => null);
    const entries = (Array.isArray(registry?.packs) ? registry.packs : [])
      .filter((entry) => entry?.kind === "overlay" && entry?.municipality?.lgCode && typeof entry?.manifestPath === "string");
    if (!entries.length) {
      overlayPickerEl.hidden = true;
      return;
    }

    overlayPickerEl.replaceChildren();
    const label = el("label", "chat-overlay-picker-label", copy.overlayPickerLabel);
    label.htmlFor = "chat-overlay-search";

    const searchInput = el("input", "chat-overlay-picker-input");
    searchInput.id = "chat-overlay-search";
    searchInput.type = "search";
    searchInput.placeholder = copy.overlayPickerPlaceholder;
    searchInput.autocomplete = "off";

    const selectEl = el("select", "chat-overlay-picker-select");
    selectEl.id = "chat-overlay-select";
    selectEl.setAttribute("aria-label", copy.overlayPickerSelect);
    const defaultOpt = el("option", undefined, copy.overlayPickerDefaultOption);
    defaultOpt.value = "";
    selectEl.append(defaultOpt);
    for (const entry of entries) {
      const opt = el("option", undefined, entry.municipality.name);
      opt.value = entry.manifestPath;
      selectEl.append(opt);
    }
    overlayPickerSelectEl = selectEl;

    const applyBtn = el("button", "secondary chat-overlay-picker-btn", copy.overlayPickerApply);
    applyBtn.type = "button";

    const statusEl = el("p", "chat-overlay-picker-status");
    statusEl.setAttribute("role", "status");

    function updateMatchFromInput() {
      const raw = searchInput.value.trim();
      if (!raw) {
        statusEl.textContent = "";
        return null;
      }
      const matched = matchMunicipalityByPostal(raw, entries);
      if (matched) {
        selectEl.value = matched.manifestPath;
        statusEl.textContent = "";
        return matched;
      }
      statusEl.textContent = copy.overlayPickerNoMatch;
      return null;
    }

    searchInput.addEventListener("input", updateMatchFromInput);
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        const matched = updateMatchFromInput();
        if (matched) activateOverlay(matched.manifestPath);
      }
    });
    applyBtn.addEventListener("click", () => {
      const matched = searchInput.value.trim() ? updateMatchFromInput() : null;
      const targetPath = matched?.manifestPath ?? selectEl.value;
      if (targetPath) activateOverlay(targetPath);
      else clearOverlay();
    });

    overlayPickerEl.append(label, searchInput, selectEl, applyBtn, statusEl);
    syncOverlayPicker();
    overlayPickerEl.hidden = false;
  }

  function clearPiiWarning() {
    if (piiWarningEl) {
      piiWarningEl.textContent = "";
      piiWarningEl.hidden = true;
    }
    input.removeAttribute("aria-invalid");
    if (input.getAttribute("aria-describedby") === "chat-pii-warning") {
      input.removeAttribute("aria-describedby");
    }
  }

  function showPiiWarning(kinds) {
    const labels = kinds.map((kind) => copy.piiKinds?.[kind] ?? kind);
    if (piiWarningEl) {
      piiWarningEl.textContent = copy.piiBlocked(labels);
      piiWarningEl.hidden = false;
    }
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", "chat-pii-warning");
    input.focus();
  }

  function syncSubmitButton() {
    const hasText = Boolean(input.value.trim());
    if (submitBtn) {
      submitBtn.hidden = !hasText;
      submitBtn.disabled = !hasText;
    }
    if (piiWarningEl && !piiWarningEl.hidden && !detectSensitiveInput(input.value).detected) {
      clearPiiWarning();
    }
  }

  input.addEventListener("input", syncSubmitButton);
  input.addEventListener("change", syncSubmitButton);
  input.addEventListener("voiceinput", syncSubmitButton);
  input.addEventListener("focus", () => {
    if (lastAiState === "available") provider.warmUp?.("summary").catch(() => {});
  });

  function scrollToLatest(node, { onlyIfNearBottom = false } = {}) {
    if (onlyIfNearBottom) {
      if (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight > 120) return;
      logEl.scrollTop = logEl.scrollHeight;
      return;
    }
    logEl.scrollTop = logEl.scrollHeight;
    if (typeof node?.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }

  function appendUserBubble(text) {
    const row = el("div", "chat-msg chat-msg--user");
    const bubble = el("div", "chat-bubble chat-bubble--user");
    bubble.append(el("p", "chat-text", text));
    row.append(bubble);
    logEl.append(row);
    scrollToLatest(row);
    return row;
  }

  function appendBotBubble() {
    const row = el("div", "chat-msg chat-msg--bot");
    const bubble = el("div", "chat-bubble chat-bubble--bot");
    row.append(bubble);
    logEl.append(row);
    scrollToLatest(row);
    return { row, bubble };
  }

  async function loadMenu() {
    menuPromise ??= fetch(form.dataset.menu).then((response) => {
      if (!response.ok) throw new Error("Menu unavailable");
      return response.json();
    }).catch((error) => {
      menuPromise = undefined;
      throw error;
    });
    return menuPromise;
  }

  async function loadRecords() {
    dataPromise ??= (async () => {
      const saved = await savedSet().catch(() => null);
      let records;
      let relatedLoader;
      let savedAt = null;
      if (saved) {
        if (offlineCache?.name !== saved.cacheName) offlineCache = { name: saved.cacheName };
        records = await readSaved(saved, "index").catch(() => null);
        if (records) {
          savedAt = saved.checkedAt ?? null;
          relatedLoader = () => (offlineCache.related ??= readSaved(saved, "related").catch(() => null));
        }
      }
      if (!records) {
        const res = await fetch(form.dataset.index);
        if (!res.ok) throw new Error("FAQ index unavailable");
        records = await res.json();
        let relatedCache;
        relatedLoader = () => (relatedCache ??= fetch(form.dataset.related).then((r) => (r.ok ? r.json() : null)).catch(() => null));
      }
      const overlaySnapshot = activeOverlay;
      if (overlaySnapshot) {
        const composed = composeOverlayRecords(records, overlaySnapshot);
        records = composed.records;
        const composedRelated = buildRelatedIndex(records, normalize);
        relatedLoader = async () => composedRelated;
      }
      const all = prepareIndex(records);
      const faqs = prepareFaqs(records);
      const byId = new Map(all.map((record) => [String(record.id).toLowerCase(), record]));
      return { all, faqs, byId, loadRelated: relatedLoader, savedAt };
    })().catch((error) => {
      dataPromise = undefined;
      throw error;
    });
    return dataPromise;
  }

  async function updateAiStatus() {
    const state = await provider.availability();
    lastAiState = state;
    const needsDownload = state === "downloadable" || state === "downloading";
    if (aiBannerEl) aiBannerEl.hidden = !needsDownload;
    aiSetupBtn.hidden = !needsDownload;
    if (state === "available") {
      provider.warmUp?.("summary").catch(() => {});
    } else if (needsDownload && aiBannerTextEl) {
      aiBannerTextEl.textContent = copy.aiBannerReady;
    }
    return state;
  }

  async function prepareAi() {
    aiSetupBtn.disabled = true;
    if (aiBannerTextEl) aiBannerTextEl.textContent = copy.aiBannerPreparing;
    try {
      await provider.prepare({
        onProgress(loaded) {
          const pct = Math.max(0, Math.min(100, Math.round(loaded * 100)));
          if (aiBannerTextEl) aiBannerTextEl.textContent = copy.aiBannerProgress(pct);
        },
      });
      return await updateAiStatus();
    } catch {
      if (aiBannerTextEl) aiBannerTextEl.textContent = copy.aiBannerFailed;
      return "unavailable";
    } finally {
      aiSetupBtn.disabled = false;
    }
  }

  aiSetupBtn.addEventListener("click", () => {
    prepareAi().catch(() => {});
  });

  function renderChoiceButtons(container, items, { layout = "grid" } = {}) {
    if (!items.length) return;
    const classMap = {
      grid: "chat-choices chat-topic-grid",
      list: "chat-choices chat-question-list",
      inline: "chat-subactions",
    };
    const group = el("div", classMap[layout] ?? classMap.grid);
    const itemClass = layout === "inline" ? "chat-subaction" : "chat-choice";
    for (const item of items) {
      if (item.href) {
        const link = el("a", layout === "inline" ? itemClass : `${itemClass} chat-choice--link`, item.label);
        link.href = safeHref(item.href);
        applyEmbedLinkTarget(link, isEmbed);
        group.append(link);
      } else {
        const button = el("button", itemClass, item.label);
        button.type = "button";
        if (item.faqId) button.dataset.faqId = item.faqId;
        button.addEventListener("click", item.onClick);
        group.append(button);
      }
    }
    container.append(group);
  }

  function renderTranslationCallout(container, translatedQuestion, translatedAnswer, langTag, { insertBefore } = {}) {
    if (!translatedQuestion && !translatedAnswer) return null;
    const box = el("div", "chat-translation");
    box.lang = langTag;
    box.append(el("p", "chat-translation-label", copy.translationLabel));
    if (translatedQuestion) box.append(el("p", "chat-translation-title", translatedQuestion));
    if (translatedAnswer) box.append(el("p", "chat-translation-body", translatedAnswer));
    if (insertBefore) {
      container.insertBefore(box, insertBefore);
    } else {
      container.append(box);
    }
    return box;
  }

  async function translateRecordForBrowser(record, { allowDownload = false, signal } = {}) {
    if (browserLang.isJapanese || !record) return null;
    const [q, a] = await Promise.all([
      record.question
        ? localTranslator.translate(record.question, {
            sourceLanguage: "ja",
            targetLanguage: browserLang.base,
            allowDownload,
            signal,
          }).catch(() => null)
        : null,
      record.answer
        ? localTranslator.translate(record.answer, {
            sourceLanguage: "ja",
            targetLanguage: browserLang.base,
            allowDownload,
            signal,
          }).catch(() => null)
        : null,
    ]);
    if (!q && !a) return null;
    return { question: q, answer: a };
  }

  function formatRecordDate(dateStr) {
    if (!dateStr) return "";
    const parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? `${dateStr}T00:00:00Z` : dateStr);
    if (Number.isNaN(parsed.getTime())) return dateStr;
    return (browserLang.isJapanese ? offlineDateFormat : enDateFormat).format(parsed);
  }

  function renderClarificationChips(container, queryText, retrieval) {
    const clarification = buildClarificationOptions(queryText, retrieval?.results ?? [], {
      strictPool: retrieval?.strictPool ?? [],
    });
    if (!clarification.needed) return null;
    const wrap = el("div", "chat-clarify");
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", copy.clarifyGroupAria);
    wrap.append(el("p", "chat-clarify-label", copy.clarifyLabel));
    const chips = el("div", "chat-clarify-chips");
    for (const option of clarification.topics) {
      const btn = el("button", "chat-clarify-chip", copy.clarifyChip(option.topic, option.count));
      btn.type = "button";
      btn.addEventListener("click", () => handleQuestion(option.refinedQuery));
      chips.append(btn);
    }
    wrap.append(chips);
    container.append(wrap);
    return wrap;
  }

  function renderFaqQuoteCard(container, record) {
    const card = el("div", "chat-card");
    if (record.scope === "municipality" && record.municipalityName) {
      card.append(el("p", "chat-scope-badge", copy.scopeMunicipality(record.municipalityName)));
    }
    const freshness = evaluateRecordFreshness(record);
    let metaText = buildMetaLine(record, copy);
    if (freshness.verifiedAt && !(freshness.status === "snapshot" && metaText.includes("保存版"))) {
      const formattedVerified = copy.verifiedDate(formatRecordDate(freshness.verifiedAt));
      metaText = metaText ? `${metaText} · ${formattedVerified}` : formattedVerified;
    }
    if (metaText) card.append(el("p", "chat-card-meta", metaText));
    card.append(el("p", "chat-card-title", record.question));

    if (record.answerStatus === "official-referral" && record.answerReferralUrl) {
      card.append(el("p", "chat-card-note", copy.officialReferralNote));
    }

    if (freshness.status === "expired" && freshness.expiresAt) {
      card.append(el("p", "chat-card-note chat-card-note--freshness chat-card-note--expired", copy.freshnessExpired(formatRecordDate(freshness.expiresAt))));
    } else if (freshness.status === "snapshot" && freshness.snapshotAt) {
      card.append(el("p", "chat-card-note chat-card-note--freshness", copy.freshnessSnapshot(formatRecordDate(freshness.snapshotAt))));
    } else if (freshness.status === "stale" && freshness.verifiedAt) {
      card.append(el("p", "chat-card-note chat-card-note--freshness", copy.freshnessStale(formatRecordDate(freshness.verifiedAt))));
    }

    const quote = el("blockquote", "chat-quote", record.answer);
    quote.lang = "ja";
    card.append(quote);

    if (record.contact) {
      card.append(buildContactDetails(record.contact, copy, { isEmbed }));
    }

    const links = el("div", "chat-card-links");
    const pageLink = el("a", undefined, record.kind === "faq" ? copy.openFaqPage : copy.openDetailPage);
    pageLink.href = recordLinkHref(record);
    applyEmbedLinkTarget(pageLink, isEmbed);
    links.append(pageLink);

    const officialRaw = record.answerReferralUrl || record.agencyUrl || record.sourceUrl;
    const officialHref = safeHref(officialRaw);
    if (officialHref !== "#" && officialHref !== pageLink.href) {
      const officialLink = el("a", undefined, copy.openOfficial(record.agency));
      officialLink.href = officialHref;
      applyEmbedLinkTarget(officialLink, isEmbed);
      links.append(officialLink);
    }
    const localHref = safeHref(record.localUrl);
    if (record.scope === "municipality" && localHref !== "#" && localHref !== pageLink.href && localHref !== officialHref) {
      const localLink = el("a", undefined, copy.openLocalOfficial(record.municipalityName || ""));
      localLink.href = localHref;
      applyEmbedLinkTarget(localLink, isEmbed);
      links.append(localLink);
    }
    card.append(links);
    container.append(card);
    return card;
  }

  function renderCandidateList(container, records, { heading, onPick, compact = false } = {}) {
    if (!records.length) return;
    if (heading) container.append(el("p", "chat-subhead", heading));
    const list = el("ul", "chat-candidate-list");
    for (const record of records) {
      const item = el("li", "chat-candidate-item");
      if (!compact) {
        const meta = buildMetaLine(record, copy, { short: true });
        if (meta) item.append(el("span", "chat-candidate-meta", meta));
      }

      if (record.kind === "faq" && onPick) {
        const pickBtn = el("button", "chat-candidate-btn", record.question);
        pickBtn.type = "button";
        pickBtn.addEventListener("click", () => onPick(record));
        item.append(pickBtn);
        if (!compact) {
          const link = el("a", "chat-candidate-link", copy.candidateLink);
          link.href = recordLinkHref(record);
          applyEmbedLinkTarget(link, isEmbed);
          item.append(link);
        }
      } else {
        const link = el("a", "chat-candidate-link", record.question);
        link.href = recordLinkHref(record);
        applyEmbedLinkTarget(link, isEmbed);
        item.append(link);
      }

      if (!compact) {
        if (record.answer) {
          const excerpt = record.answer.length > 100 ? `${record.answer.slice(0, 100)}…` : record.answer;
          item.append(el("p", "chat-candidate-snippet", excerpt));
        }
        if (record.contact) {
          item.append(buildContactDetails(record.contact, copy, { isEmbed }));
        }
      }
      list.append(item);
    }
    container.append(list);
  }

  function renderCitations(container, sources) {
    if (!sources.length) return;
    const list = el("ol", "chat-citations");
    for (const record of sources) {
      const li = el("li");
      const link = el("a", undefined, record.question);
      link.href = recordLinkHref(record);
      link.lang = "ja";
      applyEmbedLinkTarget(link, isEmbed);
      li.append(link);
      list.append(li);
    }
    container.append(list);
  }

  const FEEDBACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
  const FEEDBACK_PACK_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

  function extractRecordFeedbackId(record) {
    if (!record) return undefined;
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    if (FEEDBACK_ID_RE.test(rawId)) return rawId;
    const rawUrl = typeof record.url === "string" ? record.url.trim() : "";
    const match = /^\/([a-z0-9][a-z0-9_-]{0,63})\.html(?:[?#].*)?$/i.exec(rawUrl);
    if (match && FEEDBACK_ID_RE.test(match[1])) return match[1];
    return undefined;
  }

  function mapFeedbackRetrieval(retrieval) {
    if (activeOverlay) return "overlay";
    if (retrieval?.savedAt) return "offline";
    if (retrieval?.source === "semantic") return "semantic";
    if (retrieval?.source === "semantic-contact") return "contact-semantic";
    if (retrieval?.source === "online") return "online";
    if (retrieval?.source === "local") return "local";
    return "none";
  }

  function submitFeedback(payload) {
    if (isEmbed && isCrossOriginFrame()) return;
    fetch("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  }

  function renderReplyFooter(container, metaText, feedbackContext, getSpeechPayload) {
    const footer = el("div", "chat-footer");
    if (metaText) footer.append(el("span", "chat-meta", metaText));
    const actions = el("div", "chat-footer-actions");
    const speakControl = createSpeakControl(getSpeechPayload);
    if (speakControl) actions.append(speakControl.button);
    if (feedbackContext && feedbackContext.mode && feedbackContext.retrieval) {
      const group = el("div", "chat-feedback");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", copy.feedbackGroupAria);
      const buttons = [];
      const choices = [
        ["helpful", copy.feedbackHelpful],
        ["not_helpful", copy.feedbackNotHelpful],
        ...(feedbackContext.faqId ? [["outdated", copy.feedbackOutdated]] : []),
      ];
      for (const [outcome, label] of choices) {
        const btn = el("button", "chat-feedback-btn", label);
        btn.type = "button";
        btn.dataset.feedbackOutcome = outcome;
        btn.setAttribute("aria-pressed", "false");
        btn.addEventListener("click", () => {
          for (const other of buttons) {
            other.disabled = true;
            other.setAttribute("aria-pressed", other === btn ? "true" : "false");
          }
          const status = el("span", "chat-feedback-status", copy.feedbackThanks);
          status.setAttribute("role", "status");
          group.append(status);
          const packId = activeOverlay?.manifest?.packId;
          const payload = {
            outcome,
            ...(feedbackContext.faqId ? { faqId: feedbackContext.faqId } : {}),
            mode: feedbackContext.mode,
            retrieval: feedbackContext.retrieval,
            locale: browserLang.base,
            ...(packId && FEEDBACK_PACK_RE.test(packId) ? { packId } : {}),
          };
          submitFeedback(payload);
        });
        buttons.push(btn);
        group.append(btn);
      }
      actions.append(group);
    }
    if (actions.childElementCount) footer.append(actions);
    container.append(footer);
    return { footer, speakControl };
  }

  function renderRelatedContacts(container, contacts, { heading = copy.relatedContacts } = {}) {
    if (!Array.isArray(contacts) || !contacts.length) return null;
    const wrap = el("div", "chat-contacts-wrap");
    renderCandidateList(wrap, contacts, { heading });
    container.append(wrap);
    return wrap;
  }

  async function resolveLinkedContact(record) {
    if (!record?.relatedContactId) return null;
    const data = await loadRecords().catch(() => null);
    return data?.byId?.get(String(record.relatedContactId).toLowerCase()) ?? null;
  }

  function showFaqDetailBubble(record) {
    speech.stop();
    appendUserBubble(record.question);
    const { bubble } = appendBotBubble();
    const card = renderFaqQuoteCard(bubble, record);
    let translatedRef = null;
    const { speakControl } = renderReplyFooter(bubble, copy.footerQuote, null, () => ({
      kind: "faq",
      record,
      translated: translatedRef,
      lang: translatedRef ? browserLang.tag : "ja-JP",
    }));
    const actions = el("div");
    renderChoiceButtons(actions, [
      { label: copy.backToTopics, onClick: () => renderWelcome() },
    ], { layout: "inline" });
    bubble.append(actions);
    if (!browserLang.isJapanese) {
      translateRecordForBrowser(record, { allowDownload: true }).then((translated) => {
        if (!translated || !bubble.isConnected) return;
        translatedRef = translated;
        renderTranslationCallout(bubble, translated.question, translated.answer, browserLang.tag, { insertBefore: card });
        scrollToLatest(bubble, { onlyIfNearBottom: true });
      }).catch(() => {});
    } else if (autoSpeak) {
      speakControl?.speak();
    }
    if (record.relatedContactId) {
      resolveLinkedContact(record).then((linked) => {
        if (!linked || !bubble.isConnected) return;
        const wrap = el("div", "chat-contacts-wrap");
        renderCandidateList(wrap, [linked], { heading: copy.relatedContacts });
        bubble.insertBefore(wrap, actions);
        scrollToLatest(bubble, { onlyIfNearBottom: true });
      }).catch(() => {});
    }
    scrollToLatest(bubble);
  }

  async function renderAllTopics() {
    appendUserBubble(copy.allTopics);
    const { bubble } = appendBotBubble();
    try {
      const menu = await loadMenu();
      const topics = [...(menu.majorTopics ?? []), ...(menu.otherTopics ?? [])];
      bubble.append(el("p", "chat-text", copy.topicListCount(topics.length)));
      renderChoiceButtons(
        bubble,
        topics.map((topic) => ({
          label: topic.label,
          onClick: () => handleTopicSelect(topic),
        })),
        { layout: "grid" },
      );
    } catch {
      bubble.append(el("p", "chat-text", copy.menuError));
      renderChoiceButtons(bubble, [{ label: copy.openTopics, href: "/data.html#breakdown" }], { layout: "inline" });
    }
  }

  function handleTopicSelect(topic) {
    appendUserBubble(topic.label);
    const { bubble } = appendBotBubble();
    const samples = Array.isArray(topic.samples) ? topic.samples : [];
    const formattedCount = Number(topic.count ?? 0).toLocaleString(browserLang.isJapanese ? "ja-JP" : "en-US");
    bubble.append(el("p", "chat-text", copy.topicSamples(topic.label, formattedCount)));
    renderChoiceButtons(
      bubble,
      samples.map((sample) => ({
        label: sample.question,
        faqId: sample.id,
        onClick: () => handleSampleFaq(sample, topic),
      })),
      { layout: "list" },
    );
    renderChoiceButtons(bubble, [
      { label: copy.topicAllFaqs(topic.label), href: topic.url },
      { label: copy.backToTopics, onClick: () => renderWelcome() },
    ], { layout: "inline" });
    scrollToLatest(bubble);
  }

  async function handleSampleFaq(sample, topic) {
    speech.stop();
    appendUserBubble(sample.question);
    const { bubble } = appendBotBubble();
    const status = el("p", "chat-status", copy.loadingFaq);
    bubble.append(status);
    try {
      const { byId } = await loadRecords();
      const record = byId.get(String(sample.id).toLowerCase());
      if (!record) {
        status.textContent = copy.detailLinkFallback;
        renderChoiceButtons(bubble, [{ label: sample.question, href: sample.url }], { layout: "inline" });
        return;
      }
      status.remove();
      const card = renderFaqQuoteCard(bubble, record);
      let translatedRef = null;
      if (!browserLang.isJapanese) {
        const translated = await translateRecordForBrowser(record, { allowDownload: true }).catch(() => null);
        if (translated && bubble.isConnected) {
          translatedRef = translated;
          renderTranslationCallout(bubble, translated.question, translated.answer, browserLang.tag, { insertBefore: card });
        }
      }
      if (record.relatedContactId) {
        const linked = byId.get(String(record.relatedContactId).toLowerCase());
        if (linked) renderRelatedContacts(bubble, [linked]);
      }
      const { speakControl } = renderReplyFooter(bubble, copy.footerQuote, null, () => ({
        kind: "faq",
        record,
        translated: translatedRef,
        lang: translatedRef ? browserLang.tag : "ja-JP",
      }));
      if (autoSpeak) speakControl?.speak();
      renderChoiceButtons(bubble, [
        ...(topic ? [{ label: copy.backToTopic(topic.label), onClick: () => handleTopicSelect(topic) }] : []),
        { label: copy.backToTopics, onClick: () => renderWelcome() },
      ], { layout: "inline" });
      scrollToLatest(bubble);
    } catch {
      status.textContent = copy.loadFaqError;
      renderChoiceButtons(bubble, [{ label: sample.question, href: sample.url }], { layout: "inline" });
    }
  }

  async function renderWelcome({ announce = false } = {}) {
    if (announce) appendUserBubble(copy.backToTopics);
    const { bubble } = appendBotBubble();
    bubble.append(el("p", "chat-text", copy.welcome));
    try {
      const menu = await loadMenu();
      const topicItems = (menu.majorTopics ?? []).map((topic) => ({
        label: topic.label,
        onClick: () => handleTopicSelect(topic),
      }));
      renderChoiceButtons(bubble, topicItems, { layout: "grid" });
      const subActions = [
        ...(menu.otherTopics?.length ? [{ label: copy.allTopics, onClick: () => renderAllTopics() }] : []),
      ];
      renderChoiceButtons(bubble, subActions, { layout: "inline" });
    } catch {
      bubble.append(el("p", "chat-text", copy.menuError));
      renderChoiceButtons(bubble, [
        { label: copy.openTopics, href: "/data.html#breakdown" },
        { label: copy.openContacts, href: "/contact-data.html#contacts" },
      ], { layout: "inline" });
    }
    scrollToLatest(bubble);
  }

  async function searchOnline(text, { kind, mode, signal } = {}) {
    if (!navigator.onLine) return null;
    const response = await fetch("/api/search", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: text, ...(kind ? { kind } : {}), ...(mode ? { mode } : {}) }),
      signal: AbortSignal.any([AbortSignal.timeout(4000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) return null;
    const payload = await response.json();
    if (!Array.isArray(payload?.results)) return null;
    return {
      results: payload.results,
      retrieval: payload.retrieval === "semantic" ? "semantic" : "online",
      routing: payload.routing,
    };
  }

  async function retrieveForQuery(queryText, { aiState, signal } = {}) {
    const saved = await savedSet().catch(() => null);
    signal?.throwIfAborted();
    const crossOriginEmbed = isEmbed && isCrossOriginFrame();
    return executeChatRetrieval({
      queryText,
      onlineEnabled: Boolean(navigator.onLine) && !crossOriginEmbed,
      aiState,
      hasSavedOffline: Boolean(saved),
      forceLocal: Boolean(activeOverlay) || crossOriginEmbed,
      searchOnline,
      loadRecords,
      signal,
    });
  }

  async function rewriteToJapanese(queryText, aiState, { signal } = {}) {
    const detected = await localTranslator.detectLanguage(queryText, { signal }).catch(() => null);
    signal?.throwIfAborted();
    const inputLang = detected && detected !== "ja"
      ? detected
      : (!browserLang.isJapanese ? browserLang.base : "en");

    const queries = [];
    const seen = new Set();
    const addQuery = (value) => {
      const clean = String(value ?? "").replace(/\s+/g, " ").trim();
      if (!clean) return;
      const key = clean.normalize("NFKC").toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      queries.push(clean);
    };

    if (aiState === "available") {
      const rewrite = await provider.translateToJapaneseQueries(queryText, { inputLang, signal }).catch(() => ({
        query: "",
        keywords: [],
      }));
      signal?.throwIfAborted();
      addQuery(rewrite?.query);
      for (const kw of rewrite?.keywords ?? []) addQuery(kw);
      if (queries.length) return { queries: queries.slice(0, 3), method: "llm" };
    }

    const translated = await localTranslator.translate(queryText, {
      sourceLanguage: inputLang,
      targetLanguage: "ja",
      allowDownload: true,
      signal,
    }).catch(() => null);
    signal?.throwIfAborted();
    if (translated) {
      addQuery(translated);
      return { queries: queries.slice(0, 3), method: "translator" };
    }
    return { queries: [], method: null };
  }

  function mergeRetrievals(base, extras, meta = {}) {
    let results = [...(base?.results ?? [])];
    let strictPool = [...(base?.strictPool ?? [])];
    let contacts = [...(base?.contacts ?? [])];
    let source = base?.source ?? "local";
    let savedAt = base?.savedAt ?? null;

    for (const extra of extras) {
      if (!extra?.results?.length) continue;
      if (source !== "semantic" && extra.source === "semantic") source = "semantic";
      else if (source === "local" && extra.source === "online") source = "online";
      if (!savedAt && extra.savedAt) savedAt = extra.savedAt;
      results = mergeCandidateLists(results, extra.results, 8);
      strictPool = mergeCandidateLists(strictPool, extra.strictPool ?? [], 4);
      contacts = mergeCandidateLists(contacts, extra.contacts ?? [], 3);
    }

    return {
      ...base,
      ...meta,
      source,
      savedAt,
      results,
      strictPool,
      contacts,
    };
  }

  async function renderStrictResponse({
    queryText,
    bodyEl,
    statusEl,
    stopThinking,
    clearStopBtn,
    hideStatusRow,
    bubble,
    retrieval,
    retrievalLabel,
    mySeq,
    signal,
    shouldAutoSpeak = false,
  }) {
    const contacts = retrieval.contacts ?? [];
    if (contacts.length && retrieval.results.every((item) => item.kind === "contact" || item.kind === "directory")) {
      hideStatusRow();
      renderRelatedContacts(bodyEl, contacts, { heading: copy.matchedContacts });
      const { speakControl } = renderReplyFooter(
        bodyEl,
        `${copy.footerContact} · ${retrievalLabel}`,
        {
          faqId: extractRecordFeedbackId(contacts[0]),
          mode: "contact",
          retrieval: mapFeedbackRetrieval(retrieval),
        },
        () => ({ kind: "contact", contacts }),
      );
      if (shouldAutoSpeak && mySeq === requestSeq) speakControl?.speak();
      return;
    }

    const strictPool = (retrieval.strictPool ?? []).slice(0, 4);
    const matched = strictPool[0] ?? (
      (retrieval.translatedQueries?.length || retrieval.results.length === 1)
        ? retrieval.results.find((item) => item?.kind === "faq" && item.answer) ?? null
        : null
    );
    if (matched) {
      hideStatusRow();
      const card = renderFaqQuoteCard(bodyEl, matched);
      let translatedRef = null;
      if (!browserLang.isJapanese) {
        const translated = await translateRecordForBrowser(matched, { allowDownload: true, signal }).catch(() => null);
        if (mySeq !== requestSeq) return;
        if (translated && bodyEl.isConnected) {
          translatedRef = translated;
          renderTranslationCallout(bodyEl, translated.question, translated.answer, browserLang.tag, { insertBefore: card });
        }
      }
      const linkedContact = await resolveLinkedContact(matched);
      if (mySeq !== requestSeq) return;
      const matchedContacts = dedupeRecords([
        ...(linkedContact ? [linkedContact] : []),
        ...contacts,
      ]).slice(0, 2);
      if (matchedContacts.length) {
        renderRelatedContacts(bodyEl, matchedContacts);
      }
      const others = retrieval.results.filter((item) => item !== matched && item.url !== matched.url).slice(0, 3);
      if (others.length) {
        const more = el("details", "chat-more");
        more.append(el("summary", undefined, copy.otherCandidates(others.length)));
        renderCandidateList(more, others, { onPick: showFaqDetailBubble });
        bodyEl.append(more);
      }
      const { speakControl } = renderReplyFooter(
        bodyEl,
        `${copy.footerQuote} · ${retrievalLabel}`,
        {
          faqId: extractRecordFeedbackId(matched),
          mode: "strict",
          retrieval: mapFeedbackRetrieval(retrieval),
        },
        () => ({
          kind: "faq",
          record: matched,
          translated: translatedRef,
          lang: translatedRef ? browserLang.tag : "ja-JP",
        }),
      );
      if (shouldAutoSpeak && mySeq === requestSeq) speakControl?.speak();
      return;
    }

    stopThinking();
    clearStopBtn();
    statusEl.textContent = copy.relatedStatus;
    renderClarificationChips(bodyEl, queryText, retrieval);
    const topResults = retrieval.results.slice(0, 5);
    renderCandidateList(bodyEl, topResults, { onPick: showFaqDetailBubble });
    const shownUrls = new Set(topResults.map((item) => item.url));
    const extraContacts = contacts.filter((item) => !shownUrls.has(item.url)).slice(0, 2);
    if (extraContacts.length) {
      renderRelatedContacts(bodyEl, extraContacts);
    }
    const { speakControl } = renderReplyFooter(
      bodyEl,
      retrievalLabel,
      {
        faqId: extractRecordFeedbackId(topResults[0]),
        mode: "strict",
        retrieval: mapFeedbackRetrieval(retrieval),
      },
      () => ({
        kind: "candidates",
        statusText: copy.relatedStatus,
        candidates: topResults,
        lang: browserLang.tag,
      }),
    );
    if (shouldAutoSpeak && mySeq === requestSeq) speakControl?.speak();
  }

  async function handleQuestion(rawText, { viaVoice = false } = {}) {
    const text = String(rawText ?? "").trim();
    if (!text) return;
    const shouldAutoSpeak = autoSpeak || viaVoice;

    speech.stop();
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const { signal } = controller;
    const mySeq = ++requestSeq;

    appendUserBubble(text);

    const { bubble } = appendBotBubble();
    const statusRow = el("div", "chat-status-row");
    const thinkingEl = el("span", "chat-thinking");
    thinkingEl.setAttribute("aria-hidden", "true");
    thinkingEl.append(el("span"), el("span"), el("span"));
    const statusEl = el("p", "chat-status", copy.searching);
    const stopBtn = el("button", "secondary chat-stop-btn", copy.stop);
    stopBtn.type = "button";
    function stopThinking() {
      thinkingEl.remove();
    }
    function clearStopBtn() {
      if (document.activeElement === stopBtn) {
        input.focus();
      }
      stopBtn.remove();
    }
    function hideStatusRow() {
      stopThinking();
      clearStopBtn();
      statusRow.hidden = true;
    }
    stopBtn.addEventListener("click", () => {
      if (mySeq === requestSeq && activeController === controller) {
        speech.stop();
        controller.abort();
      }
    });
    statusRow.append(thinkingEl, statusEl, stopBtn);
    const bodyEl = el("div", "chat-answer-body");
    bubble.append(statusRow, bodyEl);
    scrollToLatest(bubble);

    let activeSummaryEl = null;
    let activeCitationsWrap = null;
    let activeContactsWrap = null;
    let streamedText = "";

    try {
      const aiState = await updateAiStatus();
      signal.throwIfAborted();
      const activeMode = resolveAutoChatMode(aiState);
      const nonJapanese = isNonJapaneseQuery(text);
      let retrieval;

      if (nonJapanese) {
        if (aiState === "available" || localTranslator.isSupported?.()) {
          statusEl.textContent = copy.rewriting;
        }
        const { queries } = await rewriteToJapanese(text, aiState, { signal });
        signal.throwIfAborted();
        if (queries.length) {
          statusEl.textContent = copy.searching;
          const extras = [];
          const usedQueries = [];
          const seenUrls = new Set();
          for (const q of queries.slice(0, 3)) {
            const candidate = await retrieveForQuery(q, { aiState, signal });
            signal.throwIfAborted();
            if (candidate.results.length) {
              let added = false;
              for (const item of candidate.results) {
                const key = item?.url || item?.question;
                if (key && !seenUrls.has(key)) {
                  seenUrls.add(key);
                  added = true;
                }
              }
              if (added) {
                usedQueries.push(q);
                extras.push(candidate);
              }
              if (candidate.results.length >= 2 && candidate.strictPool?.length) break;
            }
          }
          if (extras.length) {
            retrieval = mergeRetrievals(extras[0], extras.slice(1), { translatedQueries: usedQueries });
          } else {
            retrieval = await retrieveForQuery(text, { aiState, signal });
          }
        } else {
          retrieval = await retrieveForQuery(text, { aiState, signal });
        }
      } else {
        retrieval = await retrieveForQuery(text, { aiState, signal });
        signal.throwIfAborted();

        if (
          aiState === "available"
          && retrieval.results.length < 2
          && !(retrieval.strictPool?.length)
          && text.length >= 2
        ) {
          statusEl.textContent = copy.expanding;
          const rewrite = await provider.translateToJapaneseQueries(text, { signal }).catch(() => ({
            query: "",
            keywords: [],
          }));
          signal.throwIfAborted();
          const expansionTerms = dedupeStrings([rewrite?.query, ...(rewrite?.keywords ?? [])], text).slice(0, 2);
          if (expansionTerms.length) {
            const extras = [];
            const usedKeywords = [];
            for (const kw of expansionTerms) {
              const extra = await retrieveForQuery(kw, { aiState, signal });
              signal.throwIfAborted();
              if (extra.results.length) {
                usedKeywords.push(kw);
                extras.push(extra);
              }
            }
            if (extras.length) {
              retrieval = mergeRetrievals(retrieval, extras, { expandedKeywords: usedKeywords });
            }
          }
        } else if (aiState !== "available" && !retrieval.results.length && !browserLang.isJapanese) {
          statusEl.textContent = copy.rewriting;
          const translated = await localTranslator.translate(text, {
            sourceLanguage: browserLang.base,
            targetLanguage: "ja",
            allowDownload: true,
            signal,
          }).catch(() => null);
          signal.throwIfAborted();
          if (translated && translated.normalize("NFKC").toLowerCase() !== text.normalize("NFKC").toLowerCase()) {
            const reSearched = await retrieveForQuery(translated, { aiState, signal });
            signal.throwIfAborted();
            if (reSearched.results.length) {
              retrieval = { ...reSearched, translatedQueries: [translated] };
            }
          }
        }
      }

      if (mySeq !== requestSeq) {
        hideStatusRow();
        return;
      }

      const retrievalLabel = retrieval.savedAt
        ? copy.sourceSaved(offlineDateFormat.format(new Date(retrieval.savedAt)))
        : (retrieval.source === "semantic" || retrieval.source === "semantic-contact")
          ? copy.sourceSemantic
          : retrieval.source === "online"
            ? copy.sourceOnline
            : copy.sourceLocal;

      if (retrieval.translatedQueries?.length) {
        bodyEl.append(el("p", "chat-expanded", copy.translatedSearchNote(retrieval.translatedQueries)));
      } else if (retrieval.expandedKeywords?.length) {
        bodyEl.append(el("p", "chat-expanded", copy.expandedSearchNote(retrieval.expandedKeywords)));
      }

      if (!retrieval.results.length) {
        stopThinking();
        clearStopBtn();
        statusEl.textContent = copy.noResults;
        const { speakControl } = renderReplyFooter(bodyEl, "", null, () => ({
          kind: "empty",
          noResultsText: copy.noResults,
          lang: browserLang.tag,
        }));
        if (shouldAutoSpeak && mySeq === requestSeq) speakControl?.speak();
        renderChoiceButtons(bodyEl, [
          { label: copy.backToTopics, onClick: () => renderWelcome() },
          { label: copy.openContacts, href: "/contact-data.html#contacts" },
        ], { layout: "inline" });
        return;
      }

      const contacts = retrieval.contacts ?? [];
      if (contacts.length && retrieval.results.every((item) => item.kind === "contact" || item.kind === "directory")) {
        hideStatusRow();
        renderRelatedContacts(bodyEl, contacts, { heading: copy.matchedContacts });
        const { speakControl } = renderReplyFooter(
          bodyEl,
          `${copy.footerContact} · ${retrievalLabel}`,
          {
            faqId: extractRecordFeedbackId(contacts[0]),
            mode: "contact",
            retrieval: mapFeedbackRetrieval(retrieval),
          },
          () => ({ kind: "contact", contacts }),
        );
        if (shouldAutoSpeak && mySeq === requestSeq) speakControl?.speak();
        return;
      }

      if (activeMode !== "summary") {
        await renderStrictResponse({
          queryText: text,
          bodyEl,
          statusEl,
          stopThinking,
          clearStopBtn,
          hideStatusRow,
          bubble,
          retrieval,
          retrievalLabel,
          mySeq,
          signal,
          shouldAutoSpeak,
        });
      } else {
        const summarySources = retrieval.results.slice(0, 3);
        const plannedLang = provider.getOutputLanguage?.() || "ja";
        statusEl.textContent = copy.generatingStart;
        const summaryEl = el("p", "chat-summary");
        if (plannedLang !== "ja") summaryEl.lang = plannedLang;
        summaryEl.dataset.streaming = "true";
        summaryEl.setAttribute("aria-busy", "true");
        activeSummaryEl = summaryEl;
        const citationsWrap = el("div", "chat-citations-wrap");
        citationsWrap.append(el("p", "chat-subhead", copy.citations));
        renderCitations(citationsWrap, summarySources);
        activeCitationsWrap = citationsWrap;
        bodyEl.append(summaryEl, citationsWrap);
        if (contacts.length) {
          activeContactsWrap = renderRelatedContacts(bodyEl, contacts.slice(0, 2));
        }
        scrollToLatest(bubble);

        let firstTokenSeen = false;
        const { text: summaryText, lang: summaryLang } = await provider.summarizeAnswer(text, summarySources, {
          history: recentUserQuestions,
          signal,
          onChunk(partial, delta) {
            if (mySeq !== requestSeq) return;
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              stopThinking();
              statusEl.textContent = copy.generatingStream;
            }
            streamedText = partial;
            if (typeof delta === "string" && summaryEl.textContent.length + delta.length === partial.length) {
              summaryEl.append(delta);
            } else {
              summaryEl.textContent = partial;
            }
            scrollToLatest(summaryEl, { onlyIfNearBottom: true });
          },
        });
        if (mySeq !== requestSeq) {
          hideStatusRow();
          delete summaryEl.dataset.streaming;
          summaryEl.removeAttribute("aria-busy");
          activeSummaryEl = null;
          return;
        }
        delete summaryEl.dataset.streaming;
        summaryEl.removeAttribute("aria-busy");
        activeSummaryEl = null;

        if (!summaryText) {
          summaryEl.remove();
          citationsWrap.remove();
          activeContactsWrap?.remove();
          activeCitationsWrap = null;
          activeContactsWrap = null;
          await renderStrictResponse({
            queryText: text,
            bodyEl,
            statusEl,
            stopThinking,
            clearStopBtn,
            hideStatusRow,
            bubble,
            retrieval,
            retrievalLabel,
            mySeq,
            signal,
            shouldAutoSpeak,
          });
        } else {
          let finalText = summaryText;
          let finalLang = summaryLang || plannedLang || "ja";
          let grounding = verifySummaryGrounding(summaryText, summarySources);
          if (grounding.ok && !browserLang.isJapanese && finalLang === "ja") {
            const translatedSummary = await localTranslator.translate(summaryText, {
              sourceLanguage: "ja",
              targetLanguage: browserLang.base,
              allowDownload: true,
              signal,
            }).catch(() => null);
            if (mySeq !== requestSeq) return;
            if (translatedSummary) {
              const translatedGrounding = verifySummaryGrounding(translatedSummary, summarySources);
              if (translatedGrounding.ok) {
                finalText = translatedSummary;
                finalLang = browserLang.tag;
              } else {
                grounding = translatedGrounding;
              }
            }
          }
          if (!grounding.ok) {
            summaryEl.remove();
            citationsWrap.remove();
            activeContactsWrap?.remove();
            activeCitationsWrap = null;
            activeContactsWrap = null;
            const guardNote = el("p", "chat-guard-note", copy.groundingFallback);
            guardNote.setAttribute("role", "status");
            bodyEl.append(guardNote);
            await renderStrictResponse({
              queryText: text,
              bodyEl,
              statusEl,
              stopThinking,
              clearStopBtn,
              hideStatusRow,
              bubble,
              retrieval,
              retrievalLabel,
              mySeq,
              signal,
              shouldAutoSpeak,
            });
          } else {
            hideStatusRow();
            summaryEl.textContent = finalText;
            if (finalLang !== "ja") {
              summaryEl.lang = finalLang;
            } else {
              summaryEl.removeAttribute("lang");
            }
            activeCitationsWrap = null;
            activeContactsWrap = null;
            renderClarificationChips(bodyEl, text, retrieval);
            const { speakControl } = renderReplyFooter(
              bodyEl,
              `${copy.footerSummary} · ${retrievalLabel}`,
              {
                faqId: extractRecordFeedbackId(summarySources[0]),
                mode: "summary",
                retrieval: mapFeedbackRetrieval(retrieval),
              },
              () => ({ kind: "summary", summaryText: finalText, lang: finalLang }),
            );
            if (shouldAutoSpeak && mySeq === requestSeq) speakControl?.speak();
          }
        }
      }

      recentUserQuestions = [...recentUserQuestions, text].slice(-2);
    } catch (error) {
      stopThinking();
      if (activeSummaryEl) {
        delete activeSummaryEl.dataset.streaming;
        activeSummaryEl.removeAttribute("aria-busy");
      }
      clearStopBtn();
      if (mySeq !== requestSeq) {
        if (isAbortError(error)) {
          if (!streamedText) {
            activeSummaryEl?.remove();
            activeCitationsWrap?.remove();
            activeContactsWrap?.remove();
          }
          statusEl.textContent = streamedText ? copy.abortedPartial : copy.aborted;
        }
        return;
      }
      if (isAbortError(error)) {
        if (!streamedText) {
          activeSummaryEl?.remove();
          activeCitationsWrap?.remove();
          activeContactsWrap?.remove();
        }
        statusEl.textContent = streamedText ? copy.abortedPartial : copy.aborted;
        return;
      }
      activeSummaryEl?.remove();
      activeCitationsWrap?.remove();
      activeContactsWrap?.remove();
      statusEl.textContent = copy.error;
      renderChoiceButtons(bodyEl, [{ label: copy.backToTopics, onClick: () => renderWelcome() }], { layout: "inline" });
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  }

  function dedupeStrings(values, exclude = "") {
    const excludeKey = String(exclude).normalize("NFKC").toLowerCase().trim();
    const seen = new Set();
    const out = [];
    for (const value of values) {
      const clean = String(value ?? "").replace(/\s+/g, " ").trim();
      if (!clean) continue;
      const key = clean.normalize("NFKC").toLowerCase();
      if (key === excludeKey || seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const viaVoice = form.dataset.inputSource === "voice";
    const text = input.value.trim();
    if (!text) return;
    const pii = detectSensitiveInput(text);
    if (pii.detected) {
      showPiiWarning(pii.kinds);
      return;
    }
    clearPiiWarning();
    input.value = "";
    syncSubmitButton();
    handleQuestion(text, { viaVoice });
  });

  resetBtn?.addEventListener("click", () => {
    speech.stop();
    activeController?.abort();
    activeController = null;
    requestSeq += 1;
    recentUserQuestions = [];
    speakButtons.clear();
    clearPiiWarning();
    logEl.replaceChildren();
    renderWelcome();
    input.focus();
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
      required: ["query"],
      additionalProperties: false,
    },
    async execute(inputArgs, { signal } = {}) {
      if (!inputArgs || typeof inputArgs !== "object" || Array.isArray(inputArgs) ||
          Object.keys(inputArgs).some((key) => !["query", "kind", "limit"].includes(key))) {
        throw new TypeError("Expected query, optional kind and limit");
      }
      const { query: text, kind, limit = 8 } = inputArgs;
      if (typeof text !== "string" || !text.trim() || text.length > 120 ||
          (kind !== undefined && !["faq", "contact", "source"].includes(kind)) ||
          !Number.isInteger(limit) || limit < 1 || limit > 20) {
        throw new TypeError("Invalid FAQ search input");
      }
      signal?.throwIfAborted();
      const online = await searchOnline(text.trim(), { kind, signal }).catch(() => null);
      signal?.throwIfAborted();
      let matches;
      if (online) {
        matches = [...online.results];
      } else {
        const { all, loadRelated } = await loadRecords();
        signal?.throwIfAborted();
        matches = await searchWithRelated(all, text.trim(), kind, loadRelated);
      }
      if (!kind) prioritizeOtherKind(matches, 12);
      return {
        count: matches.length,
        results: matches.slice(0, limit).map((result) => ({
          kind: result.kind,
          title: result.question,
          detail: result.detail,
          text: result.answer.slice(0, 1800),
          url: new URL(result.url, document.baseURI).href,
          ...(result.contact ? { contact: result.contact } : {}),
          ...(result.related ? { match: "related" } : {}),
          ...(result.sourceUrl ? { sourceUrl: result.sourceUrl } : {}),
          ...(result.sourceRole ? { sourceRole: result.sourceRole, sourcePublisher: result.sourcePublisher } : {}),
          ...(result.agency ? { agency: result.agency, agencyUrl: result.agencyUrl } : {}),
          ...(result.answerStatus ? { answerStatus: result.answerStatus, answerReferralUrl: result.answerReferralUrl } : {}),
          ...(result.topic ? { topic: result.topic } : {}),
          ...(result.verifiedAt ? { verifiedAt: result.verifiedAt } : {}),
          ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
        })),
      };
    },
  });

  async function loadHashQuery() {
    const params = new URLSearchParams(location.hash.slice(1));
    const overlayParam = (params.get("overlay") ?? form.dataset.overlayPack ?? "").trim();
    if (overlayParam) {
      await activateOverlay(overlayParam);
    }
    const q = (params.get("q") ?? "").trim().slice(0, 160);
    if (q) {
      handleQuestion(q);
    }
  }

  window.addEventListener("hashchange", loadHashQuery);
  window.addEventListener("faq:voice-start", () => speech.stop());
  window.addEventListener("pagehide", () => {
    speech.stop();
    provider.dispose?.();
    localTranslator.dispose?.();
  });
  form.hidden = false;
  syncSubmitButton();
  updateAiStatus().catch(() => {});
  loadOverlayRegistryPicker().catch(() => {});
  renderWelcome().then(loadHashQuery);
}

if (typeof document !== "undefined") {
  const root = document.querySelector(".chat-app");
  if (root) mountChat(root);
}
