const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_SCRIPT_ORIGIN = "https://faq.sorane.dev";
const DEFAULT_HEIGHT = "640px";
const DEFAULT_TITLE = "くらしの行政FAQチャット";
const DEFAULT_BUTTON_LABEL = "FAQで質問する";

export function isLocalDevOrigin(origin) {
  if (typeof origin !== "string") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" || parsed.username || parsed.password) return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

export function isSafeCssLength(value, fallback = DEFAULT_HEIGHT) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(px|rem|vh|dvh|%)$/.exec(trimmed);
  if (!match) return fallback;
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount)) return fallback;
  if (unit === "px" && amount >= 320 && amount <= 1200) return `${amount}px`;
  if (unit === "rem" && amount >= 20 && amount <= 75) return `${amount}rem`;
  if ((unit === "vh" || unit === "dvh") && amount >= 40 && amount <= 100) return `${amount}${unit}`;
  if (unit === "%" && amount >= 50 && amount <= 100) return `${amount}%`;
  return fallback;
}

function normalizeAllowedOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string") return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === "https:" || isLocalDevOrigin(parsed.origin)) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeOverlayParam(rawOverlay, { scriptOrigin, hostOrigin }) {
  if (typeof rawOverlay !== "string") {
    return { value: null, accepted: false, rejected: false };
  }
  const trimmed = rawOverlay.trim();
  if (!trimmed) {
    return { value: null, accepted: false, rejected: false };
  }
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("\\") || trimmed.includes("..")) {
    return { value: null, accepted: false, rejected: true };
  }

  // Relative path on the FAQ host itself (must live under /packs/ and end with /manifest.json).
  if (trimmed.startsWith("/")) {
    try {
      const resolved = new URL(trimmed, scriptOrigin);
      if (
        resolved.origin === scriptOrigin
        && resolved.pathname.startsWith("/packs/")
        && resolved.pathname.endsWith("/manifest.json")
        && !resolved.search
        && !resolved.hash
      ) {
        return { value: resolved.pathname, accepted: true, rejected: false };
      }
    } catch {
      return { value: null, accepted: false, rejected: true };
    }
    return { value: null, accepted: false, rejected: true };
  }

  let resolved;
  try {
    resolved = new URL(trimmed);
  } catch {
    return { value: null, accepted: false, rejected: true };
  }
  if (resolved.username || resolved.password) {
    return { value: null, accepted: false, rejected: true };
  }
  if (resolved.search || resolved.hash || !resolved.pathname.endsWith("/manifest.json")) {
    return { value: null, accepted: false, rejected: true };
  }
  if (resolved.origin === scriptOrigin) {
    if (!resolved.pathname.startsWith("/packs/")) {
      return { value: null, accepted: false, rejected: true };
    }
    return { value: resolved.pathname, accepted: true, rejected: false };
  }

  const isHttps = resolved.protocol === "https:";
  const isLocalPair = isLocalDevOrigin(resolved.origin) && isLocalDevOrigin(scriptOrigin);
  if (hostOrigin && resolved.origin === hostOrigin && (isHttps || isLocalPair)) {
    return { value: resolved.href, accepted: true, rejected: false };
  }
  return { value: null, accepted: false, rejected: true };
}

export function buildEmbedIframeUrl({
  scriptOrigin = DEFAULT_SCRIPT_ORIGIN,
  overlayPack = "",
  query = "",
  hostOrigin = "",
} = {}) {
  const normalizedScriptOrigin = normalizeAllowedOrigin(scriptOrigin) ?? DEFAULT_SCRIPT_ORIGIN;
  const normalizedHostOrigin = normalizeAllowedOrigin(hostOrigin);
  const overlay = normalizeOverlayParam(overlayPack, {
    scriptOrigin: normalizedScriptOrigin,
    hostOrigin: normalizedHostOrigin,
  });

  const params = new URLSearchParams();
  if (overlay.accepted && overlay.value) {
    params.set("overlay", overlay.value);
  }
  const cleanQuery = typeof query === "string" ? query.trim().slice(0, 160) : "";
  if (cleanQuery && !CONTROL_CHAR_RE.test(cleanQuery)) {
    params.set("q", cleanQuery);
  }

  const hash = params.toString();
  return {
    src: `${normalizedScriptOrigin}/embed.html${hash ? `#${hash}` : ""}`,
    overlayAccepted: overlay.accepted,
    overlayRejected: overlay.rejected,
  };
}

export function normalizeEmbedOptions(dataset = {}, { scriptOrigin, hostOrigin } = {}) {
  const mode = dataset.mode === "floating" ? "floating" : "inline";
  const height = isSafeCssLength(dataset.height, DEFAULT_HEIGHT);
  const rawTitle = typeof dataset.title === "string" ? dataset.title.replace(CONTROL_CHAR_RE, "").trim() : "";
  const title = rawTitle ? rawTitle.slice(0, 120) : DEFAULT_TITLE;
  const rawButtonLabel = typeof dataset.buttonLabel === "string"
    ? dataset.buttonLabel.replace(CONTROL_CHAR_RE, "").trim()
    : "";
  const buttonLabel = rawButtonLabel ? rawButtonLabel.slice(0, 40) : DEFAULT_BUTTON_LABEL;
  const target = typeof dataset.target === "string" ? dataset.target.replace(CONTROL_CHAR_RE, "").trim() : "";

  const iframeUrl = buildEmbedIframeUrl({
    scriptOrigin,
    overlayPack: dataset.overlayPack ?? "",
    query: dataset.query ?? "",
    hostOrigin,
  });

  return {
    mode,
    height,
    title,
    buttonLabel,
    target,
    src: iframeUrl.src,
    overlayAccepted: iframeUrl.overlayAccepted,
    overlayRejected: iframeUrl.overlayRejected,
  };
}
