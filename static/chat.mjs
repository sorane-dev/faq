import { registerContentTools, registerSearchTool } from "@sorane/search/assets/webmcp.mjs";
import {
  hasLocalSearchAlias,
  normalize,
  prepareFaqs,
  prepareIndex,
  prioritizeOtherKind,
  retrieveFaqs,
  searchWithRelated,
} from "./search.mjs";
import {
  combineChatRetrieval,
  createLocalAiProvider,
  dedupeRecords,
  hasContactIntent,
  mergeCandidateLists,
  resolveChatMode,
  safeHref,
  selectRelevantContacts,
} from "./local-ai.mjs";
import { readSaved, savedSet } from "./offline-data.mjs";

const kinds = { faq: "FAQ", contact: "窓口", directory: "窓口一覧", source: "公式の案内" };
const modeStorageKey = "faq-chat-ai-mode-v2";
const offlineDateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" });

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

function buildContactDetails(contact) {
  const content = document.createDocumentFragment();
  const channels = el("p", "result-contact-links");
  for (const channel of contact.channels ?? []) {
    const isPhone = channel.kind === "phone";
    const raw = isPhone ? `tel:${String(channel.number ?? "").replace("#", "%23")}` : channel.url;
    const href = safeHref(raw, { allowTel: isPhone });
    if (href === "#") continue;
    const link = el("a", undefined, channel.label);
    link.href = href;
    channels.append(link);
  }
  if (channels.childElementCount) content.append(channels);

  const fields = el("dl", "result-contact-details");
  for (const [label, value] of [
    ["電話・連絡方法", contact.phone],
    ["受付時間", contact.hours],
    ["所在地", contact.address],
    ["メール", contact.email],
    ["FAX", contact.fax],
  ]) {
    if (!value) continue;
    fields.append(el("dt", undefined, label), el("dd", undefined, value));
  }
  if (fields.childElementCount) content.append(fields);
  return content;
}

function buildMetaLine(record, { short = false } = {}) {
  if (short) {
    const parts = [];
    if (record.kind !== "faq") parts.push(kinds[record.kind] ?? "案内");
    if (record.detail) parts.push(record.detail);
    return parts.join(" · ");
  }
  const parts = [kinds[record.kind] ?? "案内"];
  if (record.detail) parts.push(record.detail);
  return parts.join(" · ");
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === 20;
}

function loadSavedMode() {
  try {
    return resolveChatMode(localStorage.getItem(modeStorageKey));
  } catch {
    return "summary";
  }
}

function saveMode(mode) {
  try {
    localStorage.setItem(modeStorageKey, resolveChatMode(mode));
  } catch {
    // Ignore storage restrictions.
  }
}

function mountChat(root) {
  const form = root.querySelector("#chat-form");
  const input = root.querySelector("#chat-input");
  const submitBtn = form?.querySelector(".chat-submit-btn") ?? form?.querySelector('button[type="submit"]');
  const logEl = root.querySelector("#chat-log");
  const resetBtn = root.querySelector("#chat-reset");
  const settingsToggle = root.querySelector("#chat-settings-toggle");
  const settingsEl = root.querySelector("#chat-settings");
  const aiBannerEl = root.querySelector("#chat-ai-banner");
  const aiBannerTextEl = root.querySelector("#chat-ai-banner-text");
  const aiStatusEl = root.querySelector("#chat-ai-status");
  const aiSetupBtn = root.querySelector("#chat-ai-setup");
  const onlineToggle = root.querySelector("#chat-online-toggle");
  const modeInputs = [...root.querySelectorAll('input[name="chat-ai-mode"]')];
  if (!form || !input || !logEl || !aiStatusEl || !aiSetupBtn) return;

  const provider = createLocalAiProvider({ lang: "ja" });
  let currentMode = loadSavedMode();
  let lastAiState = "unavailable";
  let activeController = null;
  let requestSeq = 0;
  let menuPromise;
  let dataPromise;
  let offlineCache;
  let recentUserQuestions = [];

  function syncSubmitButton() {
    const hasText = Boolean(input.value.trim());
    if (submitBtn) {
      submitBtn.hidden = !hasText;
      submitBtn.disabled = !hasText;
    }
  }

  function setSettingsOpen(open) {
    if (!settingsEl || !settingsToggle) return;
    settingsEl.hidden = !open;
    settingsToggle.setAttribute("aria-expanded", String(Boolean(open)));
  }

  settingsToggle?.addEventListener("click", () => {
    if (!settingsEl) return;
    setSettingsOpen(settingsEl.hidden);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !settingsEl || settingsEl.hidden) return;
    const focusInside = settingsEl.contains(document.activeElement);
    setSettingsOpen(false);
    if (focusInside) settingsToggle?.focus();
  });

  for (const radio of modeInputs) {
    radio.checked = radio.value === currentMode;
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      currentMode = resolveChatMode(radio.value);
      saveMode(currentMode);
      if (lastAiState === "available") {
        provider.warmUp?.(currentMode).catch(() => {});
      }
    });
  }

  function setModeUi(mode) {
    currentMode = resolveChatMode(mode);
    saveMode(currentMode);
    for (const radio of modeInputs) {
      radio.checked = radio.value === currentMode;
    }
    if (lastAiState === "available") {
      provider.warmUp?.(currentMode).catch(() => {});
    }
  }

  input.addEventListener("input", syncSubmitButton);
  input.addEventListener("change", syncSubmitButton);
  input.addEventListener("voiceinput", syncSubmitButton);
  input.addEventListener("focus", () => {
    if (lastAiState === "available") provider.warmUp?.(currentMode).catch(() => {});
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
    const avatar = el("span", "chat-msg-avatar", "FAQ");
    avatar.setAttribute("aria-hidden", "true");
    const bubble = el("div", "chat-bubble chat-bubble--bot");
    row.append(avatar, bubble);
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
      aiStatusEl.textContent = `端末内AIを利用できます（${provider.label}）。`;
      provider.warmUp?.(currentMode).catch(() => {});
    } else if (needsDownload) {
      aiStatusEl.textContent = "端末内AIの準備が必要です（初回のみモデル取得、未準備でも検索できます）。";
      if (aiBannerTextEl) aiBannerTextEl.textContent = "端末内AIを準備すると、要約や該当FAQの選定を行えます。";
    } else {
      aiStatusEl.textContent = "このブラウザーでは端末内AIを利用できないため、検索結果と選択肢で案内します。";
    }
    return state;
  }

  async function prepareAi() {
    aiSetupBtn.disabled = true;
    if (aiBannerTextEl) aiBannerTextEl.textContent = "端末内AIを準備しています…";
    aiStatusEl.textContent = "端末内AIを準備しています…";
    try {
      await provider.prepare({
        onProgress(loaded) {
          const pct = Math.max(0, Math.min(100, Math.round(loaded * 100)));
          const msg = `端末内AIを準備しています（${pct}%）…`;
          if (aiBannerTextEl) aiBannerTextEl.textContent = msg;
          aiStatusEl.textContent = msg;
        },
      });
      return await updateAiStatus();
    } catch {
      const msg = "端末内AIを準備できませんでした。検索結果と選択肢はそのまま使えます。";
      if (aiBannerTextEl) aiBannerTextEl.textContent = msg;
      aiStatusEl.textContent = msg;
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

  function renderFaqQuoteCard(container, record) {
    const card = el("div", "chat-card");
    const metaText = buildMetaLine(record);
    if (metaText) card.append(el("p", "chat-card-meta", metaText));
    card.append(el("p", "chat-card-title", record.question));

    if (record.answerStatus === "official-referral" && record.answerReferralUrl) {
      const notice = el("p", "chat-card-note", "この項目は所管機関の公式案内もあわせてご確認ください。");
      card.append(notice);
    }

    const quote = el("blockquote", "chat-quote", record.answer);
    card.append(quote);

    if (record.contact) {
      card.append(buildContactDetails(record.contact));
    }

    const links = el("div", "chat-card-links");
    const pageLink = el("a", undefined, record.kind === "faq" ? "回答ページを開く" : "詳細ページを開く");
    pageLink.href = recordLinkHref(record);
    links.append(pageLink);

    const officialRaw = record.answerReferralUrl || record.agencyUrl || record.sourceUrl;
    const officialHref = safeHref(officialRaw);
    if (officialHref !== "#" && officialHref !== pageLink.href) {
      const officialLabel = record.agency ? `${record.agency}の公式案内` : "公式ページで確認";
      const officialLink = el("a", undefined, officialLabel);
      officialLink.href = officialHref;
      links.append(officialLink);
    }
    card.append(links);
    container.append(card);
  }

  function renderCandidateList(container, records, { heading, onPick, compact = false } = {}) {
    if (!records.length) return;
    if (heading) container.append(el("p", "chat-subhead", heading));
    const list = el("ul", "chat-candidate-list");
    for (const record of records) {
      const item = el("li", "chat-candidate-item");
      if (!compact) {
        const meta = buildMetaLine(record, { short: true });
        if (meta) item.append(el("span", "chat-candidate-meta", meta));
      }

      if (record.kind === "faq" && onPick) {
        const pickBtn = el("button", "chat-candidate-btn", record.question);
        pickBtn.type = "button";
        pickBtn.addEventListener("click", () => onPick(record));
        item.append(pickBtn);
        if (!compact) {
          const link = el("a", "chat-candidate-link", "回答ページ");
          link.href = recordLinkHref(record);
          item.append(link);
        }
      } else {
        const link = el("a", "chat-candidate-link", record.question);
        link.href = recordLinkHref(record);
        item.append(link);
      }

      if (!compact) {
        if (record.answer) {
          const excerpt = record.answer.length > 100 ? `${record.answer.slice(0, 100)}…` : record.answer;
          item.append(el("p", "chat-candidate-snippet", excerpt));
        }
        if (record.contact) {
          item.append(buildContactDetails(record.contact));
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
      li.append(link);
      list.append(li);
    }
    container.append(list);
  }

  function renderReplyFooter(container, metaText, action) {
    const footer = el("div", "chat-footer");
    footer.append(el("span", "chat-meta", metaText));
    if (action) {
      const btn = el("button", "chat-footer-action", action.label);
      btn.type = "button";
      btn.addEventListener("click", action.onClick);
      footer.append(btn);
    }
    container.append(footer);
  }

  function renderRelatedContacts(container, contacts, { heading = "関連する相談窓口" } = {}) {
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
    appendUserBubble(record.question);
    const { bubble } = appendBotBubble();
    renderFaqQuoteCard(bubble, record);
    const actions = el("div");
    renderChoiceButtons(actions, [
      { label: "分野一覧に戻る", onClick: () => renderWelcome() },
    ], { layout: "inline" });
    bubble.append(actions);
    if (record.relatedContactId) {
      resolveLinkedContact(record).then((linked) => {
        if (!linked || !bubble.isConnected) return;
        const wrap = el("div", "chat-contacts-wrap");
        renderCandidateList(wrap, [linked], { heading: "関連する相談窓口" });
        bubble.insertBefore(wrap, actions);
        scrollToLatest(bubble, { onlyIfNearBottom: true });
      }).catch(() => {});
    }
    scrollToLatest(bubble);
  }

  async function renderAllTopics() {
    appendUserBubble("すべての分野を見る");
    const { bubble } = appendBotBubble();
    try {
      const menu = await loadMenu();
      const topics = [...(menu.majorTopics ?? []), ...(menu.otherTopics ?? [])];
      bubble.append(el("p", "chat-text", `収録している全${topics.length}分野から選択できます。`));
      renderChoiceButtons(
        bubble,
        topics.map((topic) => ({
          label: topic.label,
          onClick: () => handleTopicSelect(topic),
        })),
        { layout: "grid" },
      );
    } catch {
      bubble.append(el("p", "chat-text", "分野一覧を読み込めませんでした。下の入力欄から検索できます。"));
      renderChoiceButtons(bubble, [{ label: "分野一覧ページを開く", href: "/#topics" }], { layout: "inline" });
    }
  }

  function handleTopicSelect(topic) {
    appendUserBubble(topic.label);
    const { bubble } = appendBotBubble();
    const samples = Array.isArray(topic.samples) ? topic.samples : [];
    bubble.append(
      el("p", "chat-text", `「${topic.label}」（${Number(topic.count ?? 0).toLocaleString("ja-JP")}件）の代表的な質問です。`),
    );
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
      { label: `「${topic.label}」の全FAQを見る`, href: topic.url },
      { label: "分野一覧に戻る", onClick: () => renderWelcome() },
    ], { layout: "inline" });
    scrollToLatest(bubble);
  }

  async function handleSampleFaq(sample, topic) {
    appendUserBubble(sample.question);
    const { bubble } = appendBotBubble();
    const status = el("p", "chat-status", "FAQ本文を読み込んでいます…");
    bubble.append(status);
    try {
      const { byId } = await loadRecords();
      const record = byId.get(String(sample.id).toLowerCase());
      if (!record) {
        status.textContent = "詳細ページでご確認ください。";
        renderChoiceButtons(bubble, [{ label: sample.question, href: sample.url }], { layout: "inline" });
        return;
      }
      status.remove();
      renderFaqQuoteCard(bubble, record);
      if (record.relatedContactId) {
        const linked = byId.get(String(record.relatedContactId).toLowerCase());
        if (linked) renderRelatedContacts(bubble, [linked]);
      }
      renderChoiceButtons(bubble, [
        ...(topic ? [{ label: `「${topic.label}」の質問に戻る`, onClick: () => handleTopicSelect(topic) }] : []),
        { label: "分野一覧に戻る", onClick: () => renderWelcome() },
      ], { layout: "inline" });
      scrollToLatest(bubble);
    } catch {
      status.textContent = "FAQ本文を読み込めませんでした。ページリンクからご確認ください。";
      renderChoiceButtons(bubble, [{ label: sample.question, href: sample.url }], { layout: "inline" });
    }
  }

  async function renderWelcome({ announce = false } = {}) {
    if (announce) appendUserBubble("分野一覧に戻る");
    const { bubble } = appendBotBubble();
    bubble.append(
      el("p", "chat-text", "こんにちは。暮らしの手続きや制度をご案内します。分野を選ぶか、下の入力欄から質問してください。"),
    );
    try {
      const menu = await loadMenu();
      const topicItems = (menu.majorTopics ?? []).map((topic) => ({
        label: topic.label,
        onClick: () => handleTopicSelect(topic),
      }));
      renderChoiceButtons(bubble, topicItems, { layout: "grid" });
      if (menu.otherTopics?.length) {
        renderChoiceButtons(bubble, [
          { label: "すべての分野を見る", onClick: () => renderAllTopics() },
        ], { layout: "inline" });
      }
    } catch {
      bubble.append(el("p", "chat-text", "メニューを読み込めませんでした。下の入力欄から検索するか、分野一覧ページをご利用ください。"));
      renderChoiceButtons(bubble, [
        { label: "分野一覧を見る", href: "/#topics" },
        { label: "窓口一覧を見る", href: "/#contacts" },
      ], { layout: "inline" });
    }
    scrollToLatest(bubble);
  }

  async function searchOnline(text, { kind, mode, signal } = {}) {
    if (!onlineToggle?.checked || !navigator.onLine) return null;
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
    const onlineEnabled = Boolean(onlineToggle?.checked && navigator.onLine);
    const [online, saved] = await Promise.all([
      onlineEnabled ? searchOnline(queryText, { signal }).catch(() => null) : Promise.resolve(null),
      savedSet().catch(() => null),
    ]);
    signal?.throwIfAborted();

    const shouldLoadLocal = Boolean(
      saved
      || aiState === "available"
      || hasLocalSearchAlias(queryText)
      || online?.results?.some((item) => item?.relatedContactId)
      || !onlineEnabled
      || !online
      || !online.results.length,
    );

    let localResult = { ok: false, data: null, error: null };
    if (shouldLoadLocal) {
      localResult = await loadRecords().then(
        (data) => ({ ok: true, data, error: null }),
        (error) => ({ ok: false, data: null, error }),
      );
      signal?.throwIfAborted();
    }
    if (!localResult.ok && !online) {
      throw localResult.error ?? new Error("Search unavailable");
    }

    const localData = localResult.ok ? localResult.data : null;
    const localFaqs = localData ? retrieveFaqs(localData.faqs, queryText) : [];
    const needsLocalRelated = !(online?.retrieval === "semantic" && online.results.length) && Boolean(localData);
    const localRelated = needsLocalRelated
      ? await searchWithRelated(localData.all, queryText, undefined, localData.loadRelated)
      : [];
    signal?.throwIfAborted();

    let combined = combineChatRetrieval({
      queryText,
      online,
      localFaqs,
      localRelated,
      normalize,
    });
    if (!online) prioritizeOtherKind(combined.results, 8);

    let contacts = selectRelevantContacts({
      results: combined.results,
      extraContacts: [...(online?.results ?? []), ...localRelated],
      byId: localData?.byId,
      limit: 3,
    });

    if (!contacts.length && onlineEnabled && (hasContactIntent(queryText) || !combined.results.length)) {
      const routed = await searchOnline(queryText, { mode: "contact-routing", signal }).catch(() => null);
      signal?.throwIfAborted();
      if (routed?.routing === "matched" && routed.results.length) {
        contacts = dedupeRecords(routed.results).slice(0, 3);
        if (!combined.results.length) {
          combined = { results: contacts, source: "semantic-contact", strictPool: [] };
        }
      }
    }

    return {
      ...combined,
      contacts,
      savedAt: !online ? (localData?.savedAt ?? null) : null,
    };
  }

  async function handleQuestion(rawText, { modeOverride, reuseRetrieval } = {}) {
    const text = String(rawText ?? "").trim();
    if (!text) return;

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const { signal } = controller;
    const mySeq = ++requestSeq;

    const activeMode = resolveChatMode(modeOverride ?? currentMode);

    appendUserBubble(
      reuseRetrieval
        ? (activeMode === "summary" ? "要約でみる" : "原文で確認")
        : text,
    );

    const { bubble } = appendBotBubble();
    const statusRow = el("div", "chat-status-row");
    const thinkingEl = el("span", "chat-thinking");
    thinkingEl.setAttribute("aria-hidden", "true");
    thinkingEl.append(el("span"), el("span"), el("span"));
    const statusEl = el("p", "chat-status", "FAQと窓口を探しています…");
    const stopBtn = el("button", "secondary chat-stop-btn", "中断");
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
    let activePendingPreview = null;
    let streamedText = "";

    try {
      const aiState = await updateAiStatus();
      signal.throwIfAborted();
      let retrieval = reuseRetrieval;
      if (!retrieval) {
        retrieval = await retrieveForQuery(text, { aiState, signal });
        signal.throwIfAborted();
      }

      if (
        !reuseRetrieval
        && aiState === "available"
        && retrieval.results.length < 2
        && !(retrieval.strictPool?.length)
        && text.length >= 6
      ) {
        statusEl.textContent = "補足キーワードで再検索しています…";
        const keywords = await provider.expandKeywords(text, { signal });
        signal.throwIfAborted();
        if (keywords.length) {
          const extraAll = [];
          const extraStrict = [];
          const extraContacts = [];
          const usedKeywords = [];
          for (const kw of keywords.slice(0, 2)) {
            const extra = await retrieveForQuery(kw, { aiState, signal });
            signal.throwIfAborted();
            if (extra.results.length) {
              usedKeywords.push(kw);
              extraAll.push(...extra.results);
              extraStrict.push(...(extra.strictPool ?? []));
              extraContacts.push(...(extra.contacts ?? []));
            }
          }
          if (extraAll.length) {
            retrieval = {
              ...retrieval,
              results: mergeCandidateLists(retrieval.results, extraAll, 8),
              strictPool: mergeCandidateLists(retrieval.strictPool, extraStrict, 4),
              contacts: mergeCandidateLists(retrieval.contacts, extraContacts, 3),
              expandedKeywords: usedKeywords,
            };
          }
        }
      }

      if (mySeq !== requestSeq) {
        hideStatusRow();
        return;
      }

      const retrievalLabel = retrieval.savedAt
        ? `端末の保存データで検索（${offlineDateFormat.format(new Date(retrieval.savedAt))}確認分）`
        : (retrieval.source === "semantic" || retrieval.source === "semantic-contact")
          ? "セマンティック検索"
          : retrieval.source === "online"
            ? "オンライン検索"
            : "端末内検索";

      if (retrieval.expandedKeywords?.length) {
        bodyEl.append(el("p", "chat-expanded", `補足検索語: ${retrieval.expandedKeywords.join(" / ")}`));
      }

      if (!retrieval.results.length) {
        stopThinking();
        clearStopBtn();
        statusEl.textContent = "該当する公式FAQや窓口が見つかりませんでした。短いキーワードや制度名でお試しください。";
        renderChoiceButtons(bodyEl, [
          { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          { label: "窓口一覧を見る", href: "/#contacts" },
        ], { layout: "inline" });
        return;
      }

      if (aiState !== "available") {
        stopThinking();
        clearStopBtn();
        statusEl.textContent = aiState === "unavailable"
          ? "関連する公式FAQ・窓口を表示します。"
          : "関連する公式FAQ・窓口を表示します（端末内AIを準備すると要約も行えます）。";
        const topResults = retrieval.results.slice(0, 5);
        renderCandidateList(bodyEl, topResults, {
          onPick: showFaqDetailBubble,
        });
        const shownUrls = new Set(topResults.map((item) => item.url));
        const extraContacts = (retrieval.contacts ?? []).filter((item) => !shownUrls.has(item.url)).slice(0, 2);
        if (extraContacts.length) {
          renderRelatedContacts(bodyEl, extraContacts);
        }
        const inlineChoices = [];
        if (aiState === "downloadable" || aiState === "downloading") {
          inlineChoices.push({
            label: "端末内AIを準備して回答する",
            onClick: async () => {
              const ready = await prepareAi();
              if (ready === "available") {
                handleQuestion(text, { modeOverride: activeMode, reuseRetrieval: retrieval });
              }
            },
          });
        }
        renderChoiceButtons(bodyEl, inlineChoices, { layout: "inline" });
        renderReplyFooter(bodyEl, retrievalLabel);
        return;
      }

      const contacts = retrieval.contacts ?? [];
      if (contacts.length && retrieval.results.every((item) => item.kind === "contact" || item.kind === "directory")) {
        hideStatusRow();
        renderRelatedContacts(bodyEl, contacts, { heading: "該当する相談窓口" });
        renderReplyFooter(bodyEl, `相談窓口 · ${retrievalLabel}`);
        return;
      }

      if (activeMode === "strict") {
        const strictPool = (retrieval.strictPool ?? []).slice(0, 4);
        if (!strictPool.length) {
          if (contacts.length) {
            hideStatusRow();
            renderRelatedContacts(bodyEl, contacts, { heading: "該当する相談窓口" });
            renderReplyFooter(bodyEl, `相談窓口 · ${retrievalLabel}`);
            return;
          }
          stopThinking();
          clearStopBtn();
          statusEl.textContent = "回答を直接裏付ける公式FAQを確認できませんでした。関連候補をご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), {
            onPick: showFaqDetailBubble,
          });
          renderChoiceButtons(bodyEl, [
            {
              label: "要約でみる",
              onClick: () => handleQuestion(text, { modeOverride: "summary", reuseRetrieval: retrieval }),
            },
            { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          ], { layout: "inline" });
          return;
        }

        statusEl.textContent = "公式FAQを確認しています…";
        const pendingPreview = el("div", "chat-pending-preview");
        activePendingPreview = pendingPreview;
        renderCandidateList(pendingPreview, strictPool, {
          heading: "確認中のFAQ候補",
          onPick: showFaqDetailBubble,
          compact: true,
        });
        bodyEl.append(pendingPreview);
        scrollToLatest(bubble);

        let matched;
        try {
          ({ matched } = await provider.selectStrictAnswer(text, strictPool, { signal }));
        } finally {
          pendingPreview.remove();
          if (activePendingPreview === pendingPreview) activePendingPreview = null;
        }
        if (mySeq !== requestSeq) {
          hideStatusRow();
          return;
        }

        if (!matched) {
          stopThinking();
          clearStopBtn();
          statusEl.textContent = "質問に直接答える公式FAQを特定できませんでした。関連候補をご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), {
            onPick: showFaqDetailBubble,
          });
          renderChoiceButtons(bodyEl, [
            {
              label: "要約でみる",
              onClick: () => handleQuestion(text, { modeOverride: "summary", reuseRetrieval: retrieval }),
            },
            { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          ], { layout: "inline" });
          return;
        }

        hideStatusRow();
        renderFaqQuoteCard(bodyEl, matched);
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
          more.append(el("summary", undefined, `その他の関連候補（${others.length}件）`));
          renderCandidateList(more, others, { onPick: showFaqDetailBubble });
          bodyEl.append(more);
        }
        renderReplyFooter(bodyEl, `公式FAQ引用 · ${retrievalLabel}`, {
          label: "要約でみる",
          onClick: () => handleQuestion(text, { modeOverride: "summary", reuseRetrieval: retrieval }),
        });
      } else {
        const summarySources = retrieval.results.slice(0, 3);
        statusEl.textContent = "端末内AIで回答を準備しています…";
        const summaryEl = el("p", "chat-summary");
        summaryEl.dataset.streaming = "true";
        summaryEl.setAttribute("aria-busy", "true");
        activeSummaryEl = summaryEl;
        const citationsWrap = el("div", "chat-citations-wrap");
        citationsWrap.append(el("p", "chat-subhead", "参考FAQ"));
        renderCitations(citationsWrap, summarySources);
        activeCitationsWrap = citationsWrap;
        bodyEl.append(summaryEl, citationsWrap);
        if (contacts.length) {
          activeContactsWrap = renderRelatedContacts(bodyEl, contacts.slice(0, 2));
        }
        scrollToLatest(bubble);

        let firstTokenSeen = false;
        const { text: summaryText } = await provider.summarizeAnswer(text, summarySources, {
          history: recentUserQuestions,
          signal,
          onChunk(partial, delta) {
            if (mySeq !== requestSeq) return;
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              stopThinking();
              statusEl.textContent = "回答を生成しています…";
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
          stopThinking();
          clearStopBtn();
          summaryEl.remove();
          citationsWrap.remove();
          activeContactsWrap?.remove();
          activeCitationsWrap = null;
          activeContactsWrap = null;
          statusEl.textContent = "要約を生成できませんでした。下の候補をご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), { onPick: showFaqDetailBubble });
          renderChoiceButtons(bodyEl, [
            {
              label: "原文で確認",
              onClick: () => handleQuestion(text, { modeOverride: "strict", reuseRetrieval: retrieval }),
            },
            { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          ], { layout: "inline" });
        } else {
          hideStatusRow();
          summaryEl.textContent = summaryText;
          activeCitationsWrap = null;
          activeContactsWrap = null;
          renderReplyFooter(bodyEl, `要約 · ${retrievalLabel}`, {
            label: "原文で確認",
            onClick: () => handleQuestion(text, { modeOverride: "strict", reuseRetrieval: retrieval }),
          });
        }
      }

      if (!reuseRetrieval) {
        recentUserQuestions = [...recentUserQuestions, text].slice(-2);
      }
    } catch (error) {
      stopThinking();
      activePendingPreview?.remove();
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
          statusEl.textContent = streamedText
            ? "回答の生成を中断しました（途中まで表示しています）。"
            : "回答の作成を中断しました。";
        }
        return;
      }
      if (isAbortError(error)) {
        if (!streamedText) {
          activeSummaryEl?.remove();
          activeCitationsWrap?.remove();
          activeContactsWrap?.remove();
        }
        statusEl.textContent = streamedText
          ? "回答の生成を中断しました（途中まで表示しています）。"
          : "回答の作成を中断しました。";
        return;
      }
      activeSummaryEl?.remove();
      activeCitationsWrap?.remove();
      activeContactsWrap?.remove();
      statusEl.textContent = "回答を完了できませんでした。時間をおくか、分野一覧からご確認ください。";
      renderChoiceButtons(bodyEl, [{ label: "分野一覧に戻る", onClick: () => renderWelcome() }], { layout: "inline" });
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    syncSubmitButton();
    handleQuestion(text);
  });

  resetBtn?.addEventListener("click", () => {
    activeController?.abort();
    activeController = null;
    requestSeq += 1;
    recentUserQuestions = [];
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
        })),
      };
    },
  });

  function loadHashQuery() {
    const params = new URLSearchParams(location.hash.slice(1));
    const q = (params.get("q") ?? "").trim().slice(0, 160);
    const requestedMode = params.get("mode");
    if (requestedMode === "strict" || requestedMode === "summary") {
      setModeUi(requestedMode);
    }
    if (q) {
      handleQuestion(q);
    }
  }

  window.addEventListener("hashchange", loadHashQuery);
  window.addEventListener("pagehide", () => provider.dispose?.());
  form.hidden = false;
  syncSubmitButton();
  updateAiStatus().catch(() => {});
  renderWelcome().then(loadHashQuery);
}

if (typeof document !== "undefined") {
  const root = document.querySelector(".chat-app");
  if (root) mountChat(root);
}
