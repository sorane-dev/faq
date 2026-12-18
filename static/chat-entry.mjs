import {
  ENTRY_VIEW_STORAGE_KEY,
  createLocalAiProvider,
  isLocalAiUsableState,
  shouldConsiderChatRedirect,
} from "./local-ai.mjs";

export function readStoredEntryView(storage = globalThis.sessionStorage) {
  try {
    return storage?.getItem?.(ENTRY_VIEW_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function writeStoredEntryView(value, storage = globalThis.sessionStorage) {
  try {
    if (value == null) {
      storage?.removeItem?.(ENTRY_VIEW_STORAGE_KEY);
    } else {
      storage?.setItem?.(ENTRY_VIEW_STORAGE_KEY, String(value));
    }
  } catch {
    // Ignore storage restrictions.
  }
}

export async function maybeRedirectToChat({
  loc = globalThis.location,
  doc = globalThis.document,
  storage = globalThis.sessionStorage,
  provider = createLocalAiProvider({ lang: "ja" }),
  chatUrl = "/chat.html",
  revealDelayMs = 150,
  maxRedirectWaitMs = 1500,
} = {}) {
  if (!loc) return false;
  if (new URLSearchParams(loc.search ?? "").get("view") === "search") {
    writeStoredEntryView("search", storage);
    return false;
  }

  const storedPreference = readStoredEntryView(storage);
  if (!shouldConsiderChatRedirect({
    pathname: loc.pathname,
    search: loc.search,
    hash: loc.hash,
    storedPreference,
  })) {
    return false;
  }

  if (!provider || provider.id === "none") return false;

  const root = doc?.documentElement;
  let revealTimer;
  const clearPending = () => {
    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
    }
    root?.removeAttribute?.("data-chat-redirect");
  };

  try {
    if (root && revealDelayMs > 0) {
      root.setAttribute?.("data-chat-redirect", "pending");
      revealTimer = setTimeout(clearPending, revealDelayMs);
    }

    let timeoutTimer;
    const availabilityPromise = Promise.resolve()
      .then(() => provider.availability())
      .catch(() => "unavailable");
    const state = maxRedirectWaitMs > 0
      ? await Promise.race([
          availabilityPromise,
          new Promise((resolve) => {
            timeoutTimer = setTimeout(() => resolve("unavailable"), maxRedirectWaitMs);
          }),
        ]).finally(() => {
          if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
        })
      : await availabilityPromise;

    if (!isLocalAiUsableState(state)) {
      clearPending();
      return false;
    }

    if (loc.hash && loc.hash !== "#") {
      clearPending();
      return false;
    }

    const queryInput = doc?.querySelector?.("#query");
    if (queryInput && (doc.activeElement === queryInput || String(queryInput.value ?? "").trim().length > 0)) {
      clearPending();
      return false;
    }

    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
    }
    if (typeof loc.replace === "function") {
      loc.replace(chatUrl);
    } else {
      loc.href = chatUrl;
    }
    return true;
  } catch {
    clearPending();
    return false;
  }
}

if (typeof document !== "undefined" && typeof location !== "undefined") {
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) document.documentElement?.removeAttribute("data-chat-redirect");
  });
  maybeRedirectToChat().catch(() => {});
}
