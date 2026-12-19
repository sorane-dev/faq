import {
  hasLocalSearchAlias,
  normalize,
  prioritizeOtherKind,
  retrieveFaqs,
  searchWithRelated,
} from "./search.mjs";
import {
  combineChatRetrieval,
  dedupeRecords,
  hasContactIntent,
  selectRelevantContacts,
} from "./local-ai.mjs";

export async function executeChatRetrieval({
  queryText,
  onlineEnabled = true,
  aiState = "unavailable",
  hasSavedOffline = false,
  forceLocal = false,
  searchOnline,
  loadRecords,
  signal,
} = {}) {
  const online = onlineEnabled && typeof searchOnline === "function"
    ? await searchOnline(queryText, { signal }).catch(() => null)
    : null;
  signal?.throwIfAborted?.();

  const shouldLoadLocal = Boolean(
    forceLocal
    || hasSavedOffline
    || aiState === "available"
    || hasLocalSearchAlias(queryText)
    || online?.results?.some((item) => item?.relatedContactId)
    || !onlineEnabled
    || !online
    || !online.results.length,
  );

  let localResult = { ok: false, data: null, error: null };
  if (shouldLoadLocal && typeof loadRecords === "function") {
    localResult = await loadRecords().then(
      (data) => ({ ok: true, data, error: null }),
      (error) => ({ ok: false, data: null, error }),
    );
    signal?.throwIfAborted?.();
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
  signal?.throwIfAborted?.();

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

  let contactRoutingTriggered = false;
  if (!contacts.length && onlineEnabled && typeof searchOnline === "function"
      && (hasContactIntent(queryText) || !combined.results.length)) {
    contactRoutingTriggered = true;
    const routed = await searchOnline(queryText, { mode: "contact-routing", signal }).catch(() => null);
    signal?.throwIfAborted?.();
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
    contactRoutingTriggered,
    usedLocalIndex: Boolean(localData),
  };
}
