import { normalize, prepareIndex, prioritizeOtherKind, searchWithRelated } from "./search.mjs";
import { prepareFaqs, retrieveFaqs } from "./qa.mjs";
import {
  combineChatRetrieval,
  createLocalAiProvider,
  mergeCandidateLists,
  resolveChatMode,
  safeHref,
} from "./local-ai.mjs";
import { readSaved, savedSet } from "./offline-data.mjs";

const kinds = { faq: "FAQ", contact: "窓口", directory: "窓口一覧", source: "公式の案内" };
const modeStorageKey = "faq-chat-ai-mode";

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

function buildMetaLine(record) {
  const parts = [kinds[record.kind] ?? "案内"];
  if (record.related) parts.push("関連候補");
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
  const submitBtn = form?.querySelector('button[type="submit"]');
  const contactBtn = root.querySelector("#chat-contact-btn");
  const logEl = root.querySelector("#chat-log");
  const resetBtn = root.querySelector("#chat-reset");
  const aiStatusEl = root.querySelector("#chat-ai-status");
  const aiSetupBtn = root.querySelector("#chat-ai-setup");
  const onlineToggle = root.querySelector("#chat-online-toggle");
  const modeInputs = [...root.querySelectorAll('input[name="chat-ai-mode"]')];
  if (!form || !input || !logEl || !aiStatusEl || !aiSetupBtn) return;

  const provider = createLocalAiProvider({ lang: "ja" });
  let currentMode = loadSavedMode();
  let lastAiState = "unavailable";
  let contactMode = false;
  let activeController = null;
  let requestSeq = 0;
  let menuPromise;
  let dataPromise;
  let offlineCache;
  let recentUserQuestions = [];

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

  function setContactMode(enabled) {
    contactMode = Boolean(enabled);
    input.placeholder = contactMode
      ? "例：法務省の代表電話、年金の相談窓口"
      : "例：引っ越すと児童手当はどうなりますか？";
    if (contactBtn) {
      contactBtn.setAttribute("aria-pressed", String(contactMode));
    }
  }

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
      if (saved) {
        if (offlineCache?.name !== saved.cacheName) offlineCache = { name: saved.cacheName };
        records = await readSaved(saved, "index").catch(() => null);
        if (records) {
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
      return { all, faqs, byId, loadRelated: relatedLoader };
    })().catch((error) => {
      dataPromise = undefined;
      throw error;
    });
    return dataPromise;
  }

  async function updateAiStatus() {
    const state = await provider.availability();
    lastAiState = state;
    aiSetupBtn.hidden = state !== "downloadable" && state !== "downloading";
    if (state === "available") {
      aiStatusEl.textContent = `端末内AIを利用できます（${provider.label}）。`;
      provider.warmUp?.(currentMode).catch(() => {});
    } else if (!aiSetupBtn.hidden) {
      aiStatusEl.textContent = "端末内AIの準備が必要です（初回のみモデル取得、未準備でも検索は利用できます）。";
    } else {
      aiStatusEl.textContent = "このブラウザーでは端末内AIを利用できないため、検索結果と選択肢で案内します。";
    }
    return state;
  }

  async function prepareAi() {
    aiSetupBtn.disabled = true;
    aiStatusEl.textContent = "端末内AIを準備しています…";
    try {
      await provider.prepare({
        onProgress(loaded) {
          const pct = Math.max(0, Math.min(100, Math.round(loaded * 100)));
          aiStatusEl.textContent = `端末内AIを準備しています（${pct}%）…`;
        },
      });
      return await updateAiStatus();
    } catch {
      aiStatusEl.textContent = "端末内AIを準備できませんでした。検索結果と選択肢はそのまま使えます。";
      return "unavailable";
    } finally {
      aiSetupBtn.disabled = false;
    }
  }

  aiSetupBtn.addEventListener("click", () => {
    prepareAi().catch(() => {});
  });

  function renderChoiceButtons(container, items) {
    const group = el("div", "chat-choices");
    for (const item of items) {
      if (item.href) {
        const link = el("a", "chat-choice chat-choice--link", item.label);
        link.href = safeHref(item.href);
        group.append(link);
      } else {
        const button = el("button", "chat-choice", item.label);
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
    card.append(el("p", "chat-card-meta", buildMetaLine(record)));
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

  function renderCandidateList(container, records, { heading, onPick } = {}) {
    if (!records.length) return;
    if (heading) container.append(el("p", "chat-subhead", heading));
    const list = el("ul", "chat-candidate-list");
    for (const record of records) {
      const item = el("li", "chat-candidate-item");
      item.append(el("span", "chat-candidate-meta", buildMetaLine(record)));

      if (record.kind === "faq" && onPick) {
        const pickBtn = el("button", "chat-candidate-btn", record.question);
        pickBtn.type = "button";
        pickBtn.addEventListener("click", () => onPick(record));
        item.append(pickBtn);
        const link = el("a", "chat-candidate-link", "回答ページ");
        link.href = recordLinkHref(record);
        item.append(link);
      } else {
        const link = el("a", "chat-candidate-link", record.question);
        link.href = recordLinkHref(record);
        item.append(link);
      }

      if (record.answer) {
        const excerpt = record.answer.length > 120 ? `${record.answer.slice(0, 120)}…` : record.answer;
        item.append(el("p", "chat-candidate-snippet", excerpt));
      }
      if (record.contact) {
        item.append(buildContactDetails(record.contact));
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
      if (record.detail) {
        li.append(el("span", "chat-citation-detail", `（${record.detail}）`));
      }
      if (record.contact) {
        li.append(buildContactDetails(record.contact));
      }
      list.append(li);
    }
    container.append(list);
  }

  function showFaqDetailBubble(record) {
    appendUserBubble(record.question);
    const { bubble } = appendBotBubble();
    const badges = el("div", "chat-badges");
    badges.append(el("span", "chat-badge", "公式FAQ原文"));
    bubble.append(badges);
    renderFaqQuoteCard(bubble, record);
    renderChoiceButtons(bubble, [
      { label: "分野一覧に戻る", onClick: () => renderWelcome() },
      { label: "相談窓口を探す", onClick: () => startContactPrompt() },
    ]);
    scrollToLatest(bubble);
  }

  function startContactPrompt() {
    appendUserBubble("相談窓口を探す");
    setContactMode(true);
    const { bubble } = appendBotBubble();
    bubble.append(el("p", "chat-text", "どのような件の相談窓口・電話番号をお探しですか？下の入力欄に入力して送信してください。"));
    renderChoiceButtons(bubble, [
      {
        label: "通常のFAQ質問に戻る",
        onClick: () => {
          setContactMode(false);
          const { bubble: b } = appendBotBubble();
          b.append(el("p", "chat-text", "通常のFAQ・窓口検索に戻りました。質問を入力してください。"));
        },
      },
      { label: "窓口一覧ページを見る", href: "/#contacts" },
    ]);
    input.focus();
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
      );
    } catch {
      bubble.append(el("p", "chat-text", "分野一覧を読み込めませんでした。下の入力欄から検索できます。"));
      renderChoiceButtons(bubble, [{ label: "分野一覧ページを開く", href: "/#topics" }]);
    }
  }

  function handleTopicSelect(topic) {
    appendUserBubble(topic.label);
    const { bubble } = appendBotBubble();
    const samples = Array.isArray(topic.samples) ? topic.samples : [];
    bubble.append(
      el("p", "chat-text", `「${topic.label}」（${Number(topic.count ?? 0).toLocaleString("ja-JP")}件）の代表的な質問です。項目を選ぶか、下の入力欄から具体的に質問してください。`),
    );
    const items = samples.map((sample) => ({
      label: sample.question,
      faqId: sample.id,
      onClick: () => handleSampleFaq(sample, topic),
    }));
    items.push({ label: `「${topic.label}」の全FAQを見る`, href: topic.url });
    items.push({ label: "分野一覧に戻る", onClick: () => renderWelcome() });
    renderChoiceButtons(bubble, items);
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
        renderChoiceButtons(bubble, [{ label: sample.question, href: sample.url }]);
        return;
      }
      status.remove();
      const badges = el("div", "chat-badges");
      badges.append(el("span", "chat-badge", "公式FAQ原文"));
      bubble.append(badges);
      renderFaqQuoteCard(bubble, record);
      renderChoiceButtons(bubble, [
        ...(topic ? [{ label: `「${topic.label}」の質問に戻る`, onClick: () => handleTopicSelect(topic) }] : []),
        { label: "分野一覧に戻る", onClick: () => renderWelcome() },
      ]);
      scrollToLatest(bubble);
    } catch {
      status.textContent = "FAQ本文を読み込めませんでした。ページリンクからご確認ください。";
      renderChoiceButtons(bubble, [{ label: sample.question, href: sample.url }]);
    }
  }

  async function renderWelcome({ announce = false } = {}) {
    if (announce) appendUserBubble("分野一覧に戻る");
    const { bubble } = appendBotBubble();
    bubble.append(
      el("p", "chat-text", "こんにちは。暮らしの行政手続きや制度について案内します。下の分野を選ぶか、入力欄に質問を入力してください。"),
    );
    try {
      const menu = await loadMenu();
      const items = (menu.majorTopics ?? []).map((topic) => ({
        label: topic.label,
        onClick: () => handleTopicSelect(topic),
      }));
      if (menu.otherTopics?.length) {
        items.push({ label: "すべての分野を見る", onClick: () => renderAllTopics() });
      }
      if (menu.totalContacts) {
        items.push({ label: "相談窓口を探す", onClick: () => startContactPrompt() });
      }
      renderChoiceButtons(bubble, items);
    } catch {
      bubble.append(el("p", "chat-text", "メニューを読み込めませんでした。下の入力欄から検索するか、分野一覧ページをご利用ください。"));
      renderChoiceButtons(bubble, [
        { label: "分野一覧を見る", href: "/#topics" },
        { label: "相談窓口を見る", href: "/#contacts" },
      ]);
    }
    scrollToLatest(bubble);
  }

  async function searchOnline(text, { mode, signal } = {}) {
    if (!onlineToggle?.checked || !navigator.onLine) return null;
    const response = await fetch("/api/search", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: text, ...(mode ? { mode } : {}) }),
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

  async function retrieveForQuery(queryText, { isContact, signal } = {}) {
    if (isContact) {
      const online = await searchOnline(queryText, { mode: "contact-routing", signal }).catch(() => null);
      signal?.throwIfAborted();
      if (online?.routing === "matched" && online.results.length) {
        return { results: online.results, source: "semantic-contact" };
      }
      const { all, loadRelated } = await loadRecords();
      signal?.throwIfAborted();
      const localContacts = await searchWithRelated(all, queryText, "contact", loadRelated);
      return { results: localContacts, source: "local" };
    }

    const [online, localResult] = await Promise.all([
      searchOnline(queryText, { signal }).catch(() => null),
      loadRecords().then(
        (data) => ({ ok: true, data }),
        (error) => ({ ok: false, error }),
      ),
    ]);
    signal?.throwIfAborted();
    if (!localResult.ok && !online) throw localResult.error;

    const localData = localResult.ok ? localResult.data : null;
    const localFaqs = localData ? retrieveFaqs(localData.faqs, queryText) : [];
    const needsLocalRelated = !(online?.retrieval === "semantic" && online.results.length) && Boolean(localData);
    const localRelated = needsLocalRelated
      ? await searchWithRelated(localData.all, queryText, undefined, localData.loadRelated)
      : [];
    signal?.throwIfAborted();

    const combined = combineChatRetrieval({
      queryText,
      online,
      localFaqs,
      localRelated,
      normalize,
    });
    if (!online) prioritizeOtherKind(combined.results, 8);
    return combined;
  }

  async function handleQuestion(rawText, { modeOverride, contactOnly, reuseRetrieval } = {}) {
    const text = String(rawText ?? "").trim();
    if (!text) return;

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const { signal } = controller;
    const mySeq = ++requestSeq;

    const activeMode = resolveChatMode(modeOverride ?? currentMode);
    if (modeOverride) setModeUi(activeMode);

    const isContactQuery = Boolean(contactOnly ?? contactMode);
    if (contactMode) setContactMode(false);

    appendUserBubble(
      reuseRetrieval
        ? (activeMode === "summary" ? "要約（ストリーミング）モードで再確認" : "厳格（引用）モードで確認")
        : text,
    );

    const { bubble } = appendBotBubble();
    const badges = el("div", "chat-badges");
    badges.hidden = true;
    const statusRow = el("div", "chat-status-row");
    const thinkingEl = el("span", "chat-thinking");
    thinkingEl.setAttribute("aria-hidden", "true");
    thinkingEl.append(el("span"), el("span"), el("span"));
    const statusEl = el("p", "chat-status", isContactQuery ? "相談窓口を探しています…" : "公開FAQと窓口を探しています…");
    statusRow.append(thinkingEl, statusEl);
    const inlineActions = el("div", "chat-inline-actions");
    const stopBtn = el("button", "secondary chat-stop-btn", "中断");
    stopBtn.type = "button";
    function stopThinking() {
      thinkingEl.remove();
    }
    function clearInlineActions() {
      if (inlineActions.contains(document.activeElement)) {
        input.focus();
      }
      inlineActions.replaceChildren();
    }
    stopBtn.addEventListener("click", () => {
      if (mySeq === requestSeq && activeController === controller) {
        controller.abort();
      }
    });
    inlineActions.append(stopBtn);
    const bodyEl = el("div", "chat-answer-body");
    bubble.append(badges, statusRow, inlineActions, bodyEl);
    scrollToLatest(bubble);

    let activeSummaryEl = null;
    let activeCitationsWrap = null;
    let activePendingPreview = null;
    let streamedText = "";

    try {
      let retrieval = reuseRetrieval;
      const aiState = await updateAiStatus();
      signal.throwIfAborted();

      if (!retrieval) {
        retrieval = await retrieveForQuery(text, { isContact: isContactQuery, signal });
        signal.throwIfAborted();

        if (
          !isContactQuery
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
            const usedKeywords = [];
            for (const kw of keywords.slice(0, 2)) {
              const extra = await retrieveForQuery(kw, { isContact: false, signal });
              signal.throwIfAborted();
              if (extra.results.length) {
                usedKeywords.push(kw);
                extraAll.push(...extra.results);
                extraStrict.push(...(extra.strictPool ?? []));
              }
            }
            if (extraAll.length) {
              retrieval = {
                ...retrieval,
                results: mergeCandidateLists(retrieval.results, extraAll, 8),
                strictPool: mergeCandidateLists(retrieval.strictPool, extraStrict, 4),
                expandedKeywords: usedKeywords,
              };
            }
          }
        }
      }

      if (mySeq !== requestSeq) {
        stopThinking();
        clearInlineActions();
        return;
      }

      const badgeItems = [];
      if (isContactQuery) {
        badgeItems.push("相談窓口案内");
      } else {
        badgeItems.push(activeMode === "summary" ? "要約（ストリーミング）" : "厳格（引用のみ）");
      }
      if (retrieval.source === "semantic" || retrieval.source === "semantic-contact") {
        badgeItems.push("セマンティック検索");
      } else if (retrieval.source === "online") {
        badgeItems.push("オンライン検索");
      } else {
        badgeItems.push("端末内検索");
      }
      if (aiState === "available" && !isContactQuery) {
        badgeItems.push(provider.label);
      }
      badges.replaceChildren(...badgeItems.map((label) => el("span", "chat-badge", label)));
      badges.hidden = false;

      if (retrieval.expandedKeywords?.length) {
        bodyEl.append(el("p", "chat-expanded", `補足検索語: ${retrieval.expandedKeywords.join(" / ")}`));
      }

      if (isContactQuery) {
        stopThinking();
        clearInlineActions();
        if (retrieval.results.length) {
          statusEl.textContent = "相談窓口の候補が見つかりました。連絡先・受付時間をご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), { onPick: showFaqDetailBubble });
        } else {
          statusEl.textContent = "該当する相談窓口が見つかりませんでした。窓口一覧ページもご確認ください。";
        }
        renderChoiceButtons(bodyEl, [
          { label: "窓口一覧ページを見る", href: "/#contacts" },
          { label: "分野一覧に戻る", onClick: () => renderWelcome() },
        ]);
        return;
      }

      if (!retrieval.results.length) {
        stopThinking();
        clearInlineActions();
        statusEl.textContent = "該当する公式FAQや窓口が見つかりませんでした。短いキーワードや制度名でお試しください。";
        renderChoiceButtons(bodyEl, [
          { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          { label: "相談窓口を探す", onClick: () => startContactPrompt() },
        ]);
        return;
      }

      if (aiState !== "available") {
        stopThinking();
        clearInlineActions();
        statusEl.textContent = aiState === "unavailable"
          ? "関連する公式FAQ・窓口を表示します（このブラウザーでは端末内AIは未対応です）。"
          : "関連する公式FAQ・窓口を表示します。端末内AIを準備すると回答の選定・要約も行えます。";
        renderCandidateList(bodyEl, retrieval.results.slice(0, 5), {
          heading: "関連する公式FAQ・窓口（項目を選ぶと本文を表示します）",
          onPick: showFaqDetailBubble,
        });
        const choices = [{ label: "分野一覧に戻る", onClick: () => renderWelcome() }];
        if (aiState === "downloadable" || aiState === "downloading") {
          choices.unshift({
            label: "端末内AIを準備して回答する",
            onClick: async () => {
              const ready = await prepareAi();
              if (ready === "available") {
                handleQuestion(text, { modeOverride: activeMode, reuseRetrieval: retrieval });
              }
            },
          });
        }
        renderChoiceButtons(bodyEl, choices);
        return;
      }

      if (activeMode === "strict") {
        const strictPool = (retrieval.strictPool ?? []).slice(0, 4);
        if (!strictPool.length) {
          stopThinking();
          clearInlineActions();
          statusEl.textContent = "回答を直接裏付ける公式FAQを確認できませんでした。関連する候補・公式案内をご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), {
            heading: "関連する候補",
            onPick: showFaqDetailBubble,
          });
          renderChoiceButtons(bodyEl, [
            {
              label: "要約（ストリーミング）モードで試す",
              onClick: () => handleQuestion(text, { modeOverride: "summary", reuseRetrieval: retrieval }),
            },
            { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          ]);
          return;
        }

        statusEl.textContent = "端末内AIが該当する公式FAQを選定しています…";
        const pendingPreview = el("div", "chat-pending-preview");
        activePendingPreview = pendingPreview;
        renderCandidateList(pendingPreview, strictPool, {
          heading: "確認中の公式FAQ候補（先に開くこともできます）",
          onPick: showFaqDetailBubble,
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
          stopThinking();
          clearInlineActions();
          return;
        }
        stopThinking();
        clearInlineActions();

        if (!matched) {
          statusEl.textContent = "質問に直接答える公式FAQを特定できませんでした。関連候補からご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), {
            heading: "関連する候補",
            onPick: showFaqDetailBubble,
          });
          renderChoiceButtons(bodyEl, [
            {
              label: "要約（ストリーミング）モードで試す",
              onClick: () => handleQuestion(text, { modeOverride: "summary", reuseRetrieval: retrieval }),
            },
            { label: "分野一覧に戻る", onClick: () => renderWelcome() },
          ]);
          return;
        }

        statusEl.textContent = "根拠となる公式FAQが見つかりました。";
        renderFaqQuoteCard(bodyEl, matched);
        const others = retrieval.results.filter((item) => item !== matched && item.url !== matched.url).slice(0, 3);
        if (others.length) {
          renderCandidateList(bodyEl, others, {
            heading: "あわせて確認できる候補",
            onPick: showFaqDetailBubble,
          });
        }
        renderChoiceButtons(bodyEl, [
          {
            label: "要約（ストリーミング）モードで試す",
            onClick: () => handleQuestion(text, { modeOverride: "summary", reuseRetrieval: retrieval }),
          },
          { label: "分野一覧に戻る", onClick: () => renderWelcome() },
        ]);
      } else {
        const summarySources = retrieval.results.slice(0, 4);
        statusEl.textContent = "端末内AIが回答を準備しています…";
        const summaryEl = el("p", "chat-summary");
        summaryEl.dataset.streaming = "true";
        activeSummaryEl = summaryEl;
        const citationsWrap = el("div", "chat-citations-wrap");
        citationsWrap.append(el("p", "chat-subhead", "参照している公式FAQ"));
        renderCitations(citationsWrap, summarySources);
        activeCitationsWrap = citationsWrap;
        bodyEl.append(summaryEl, citationsWrap);
        scrollToLatest(bubble);

        let firstTokenSeen = false;
        const { text: summaryText } = await provider.summarizeAnswer(text, summarySources, {
          history: recentUserQuestions,
          signal,
          onChunk(partial) {
            if (mySeq !== requestSeq) return;
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              stopThinking();
              statusEl.textContent = "端末内AIが回答を生成しています…";
            }
            streamedText = partial;
            summaryEl.textContent = partial;
            scrollToLatest(summaryEl, { onlyIfNearBottom: true });
          },
        });
        if (mySeq !== requestSeq) {
          stopThinking();
          delete summaryEl.dataset.streaming;
          activeSummaryEl = null;
          clearInlineActions();
          return;
        }
        stopThinking();
        delete summaryEl.dataset.streaming;
        activeSummaryEl = null;
        clearInlineActions();

        if (!summaryText) {
          summaryEl.remove();
          citationsWrap.remove();
          activeCitationsWrap = null;
          statusEl.textContent = "要約を生成できませんでした。下の候補をご確認ください。";
          renderCandidateList(bodyEl, retrieval.results.slice(0, 5), { onPick: showFaqDetailBubble });
        } else {
          summaryEl.textContent = summaryText;
          statusEl.textContent = "端末内AIが検索結果をもとにまとめました。";
          bodyEl.append(el("p", "chat-note", "端末内AIによる参考要約です。手続きの前に上の出典・公式ページをご確認ください。"));
          activeCitationsWrap = null;
        }
        renderChoiceButtons(bodyEl, [
          {
            label: "厳格（引用）モードで見る",
            onClick: () => handleQuestion(text, { modeOverride: "strict", reuseRetrieval: retrieval }),
          },
          { label: "分野一覧に戻る", onClick: () => renderWelcome() },
        ]);
      }

      if (!reuseRetrieval) {
        recentUserQuestions = [...recentUserQuestions, text].slice(-2);
      }
    } catch (error) {
      stopThinking();
      activePendingPreview?.remove();
      if (activeSummaryEl) delete activeSummaryEl.dataset.streaming;
      clearInlineActions();
      if (mySeq !== requestSeq) {
        if (isAbortError(error)) {
          if (!streamedText) {
            activeSummaryEl?.remove();
            activeCitationsWrap?.remove();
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
        }
        statusEl.textContent = streamedText
          ? "回答の生成を中断しました（途中まで表示しています）。"
          : "回答の作成を中断しました。";
        return;
      }
      activeSummaryEl?.remove();
      activeCitationsWrap?.remove();
      statusEl.textContent = "回答を完了できませんでした。時間をおくか、分野一覧からご確認ください。";
      renderChoiceButtons(bodyEl, [{ label: "分野一覧に戻る", onClick: () => renderWelcome() }]);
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
    handleQuestion(text);
  });

  contactBtn?.addEventListener("click", () => {
    const text = input.value.trim();
    if (!text) {
      startContactPrompt();
      return;
    }
    input.value = "";
    handleQuestion(text, { contactOnly: true });
  });

  resetBtn?.addEventListener("click", () => {
    activeController?.abort();
    activeController = null;
    requestSeq += 1;
    recentUserQuestions = [];
    setContactMode(false);
    logEl.replaceChildren();
    renderWelcome();
    input.focus();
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
  if (submitBtn) submitBtn.disabled = false;
  updateAiStatus().catch(() => {});
  renderWelcome().then(loadHashQuery);
}

if (typeof document !== "undefined") {
  const root = document.querySelector(".chat-app");
  if (root) mountChat(root);
}
