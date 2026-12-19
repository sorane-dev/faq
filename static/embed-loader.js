function findEmbedScript() {
  if (document.currentScript && document.currentScript.tagName === "SCRIPT") {
    return document.currentScript;
  }
  const scripts = document.querySelectorAll('script[src*="/embed.js"]:not([data-sorane-mounted])');
  return scripts.length ? scripts[scripts.length - 1] : null;
}

function applyDualFocusRing(el) {
  el.addEventListener("focus", () => {
    let visible = true;
    try {
      visible = el.matches(":focus-visible");
    } catch {
      visible = true;
    }
    if (!visible) return;
    el.style.outline = "4px solid #1a1a1c";
    el.style.outlineOffset = "2px";
    el.style.boxShadow = "0 0 0 2px #ffd43d";
  });
  el.addEventListener("blur", () => {
    el.style.outline = "";
    el.style.outlineOffset = "";
    el.style.boxShadow = "";
  });
}

function createEmbedIframe(options, { lazy = false, srcOnCreate = true } = {}) {
  const iframe = document.createElement("iframe");
  iframe.title = options.title;
  iframe.setAttribute(
    "sandbox",
    "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox",
  );
  iframe.referrerPolicy = "strict-origin-when-cross-origin";
  if (lazy) iframe.loading = "lazy";
  if (srcOnCreate) iframe.src = options.src;
  return iframe;
}

function mountInline(script, options) {
  const iframe = createEmbedIframe(options, { lazy: true, srcOnCreate: true });
  iframe.style.width = "100%";
  iframe.style.height = options.height;
  iframe.style.border = "1px solid #d8d8db";
  iframe.style.borderRadius = "12px";
  iframe.style.display = "block";
  iframe.style.background = "#ffffff";
  iframe.style.boxSizing = "border-box";

  let container = null;
  if (options.target) {
    try {
      container = document.querySelector(options.target);
    } catch {
      container = null;
    }
  }
  if (!container) {
    container = document.createElement("div");
    container.className = "sorane-faq-embed";
    if (script.parentNode) {
      script.parentNode.insertBefore(container, script.nextSibling);
    } else if (document.body) {
      document.body.appendChild(container);
    }
  }
  container.appendChild(iframe);
}

function mountFloating(options) {
  const panelId = "sorane-faq-panel-" + Math.random().toString(36).slice(2, 10);

  const root = document.createElement("div");
  root.className = "sorane-faq-floating";
  root.style.position = "fixed";
  root.style.right = "16px";
  root.style.bottom = "16px";
  root.style.zIndex = "2147483000";
  root.style.display = "flex";
  root.style.flexDirection = "column";
  root.style.alignItems = "flex-end";
  root.style.gap = "12px";
  root.style.maxWidth = "calc(100vw - 24px)";

  const panel = document.createElement("div");
  panel.id = panelId;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", options.title);
  panel.hidden = true;
  panel.style.width = "min(420px, calc(100vw - 24px))";
  panel.style.height = "min(640px, calc(100dvh - 104px))";
  panel.style.background = "#ffffff";
  panel.style.border = "1px solid #d8d8db";
  panel.style.borderRadius = "12px";
  panel.style.boxShadow = "0 12px 32px rgba(26, 26, 28, 0.2)";
  panel.style.overflow = "hidden";
  panel.style.display = "none";
  panel.style.flexDirection = "column";

  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  header.style.gap = "8px";
  header.style.padding = "6px 8px 6px 14px";
  header.style.borderBottom = "1px solid #d8d8db";
  header.style.background = "#f8f8fb";
  header.style.color = "#1a1a1c";
  header.style.fontFamily = "system-ui, -apple-system, sans-serif";
  header.style.fontSize = "14px";
  header.style.fontWeight = "700";

  const headerTitle = document.createElement("span");
  headerTitle.textContent = options.title;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "閉じる");
  closeBtn.textContent = "×";
  closeBtn.style.minWidth = "44px";
  closeBtn.style.minHeight = "44px";
  closeBtn.style.border = "1px solid transparent";
  closeBtn.style.borderRadius = "8px";
  closeBtn.style.background = "transparent";
  closeBtn.style.color = "#1a1a1c";
  closeBtn.style.fontSize = "22px";
  closeBtn.style.lineHeight = "1";
  closeBtn.style.cursor = "pointer";
  applyDualFocusRing(closeBtn);

  header.appendChild(headerTitle);
  header.appendChild(closeBtn);

  const iframe = createEmbedIframe(options, { lazy: false, srcOnCreate: false });
  iframe.style.flex = "1 1 auto";
  iframe.style.width = "100%";
  iframe.style.minHeight = "0";
  iframe.style.border = "0";
  iframe.style.display = "block";
  iframe.style.background = "#ffffff";

  panel.appendChild(header);
  panel.appendChild(iframe);

  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.textContent = options.buttonLabel;
  launcher.setAttribute("aria-expanded", "false");
  launcher.setAttribute("aria-controls", panelId);
  launcher.style.minHeight = "48px";
  launcher.style.padding = "0 18px";
  launcher.style.border = "2px solid #0017c1";
  launcher.style.borderRadius = "9999px";
  launcher.style.background = "#0017c1";
  launcher.style.color = "#ffffff";
  launcher.style.fontFamily = "system-ui, -apple-system, sans-serif";
  launcher.style.fontSize = "15px";
  launcher.style.fontWeight = "700";
  launcher.style.lineHeight = "1.2";
  launcher.style.cursor = "pointer";
  launcher.style.boxShadow = "0 4px 12px rgba(0, 23, 193, 0.25)";
  applyDualFocusRing(launcher);

  let loaded = false;
  function setOpen(open) {
    if (open && !loaded) {
      iframe.src = options.src;
      loaded = true;
    }
    panel.hidden = !open;
    panel.style.display = open ? "flex" : "none";
    launcher.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      closeBtn.focus();
    } else {
      launcher.focus();
    }
  }

  launcher.addEventListener("click", () => setOpen(panel.hidden));
  closeBtn.addEventListener("click", () => setOpen(false));
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      setOpen(false);
    }
  });

  root.appendChild(panel);
  root.appendChild(launcher);
  document.body.appendChild(root);
}

const scriptEl = findEmbedScript();
if (scriptEl) {
  scriptEl.dataset.soraneMounted = "true";
  let scriptOrigin = "https://faq.sorane.dev";
  try {
    if (scriptEl.src) {
      scriptOrigin = new URL(scriptEl.src, location.href).origin;
    }
  } catch {
    scriptOrigin = "https://faq.sorane.dev";
  }
  const hostOrigin = typeof location !== "undefined" ? location.origin : "";
  const options = normalizeEmbedOptions(scriptEl.dataset || {}, { scriptOrigin, hostOrigin });

  if (options.mode === "floating") {
    if (document.body) {
      mountFloating(options);
    } else {
      document.addEventListener("DOMContentLoaded", () => mountFloating(options), { once: true });
    }
  } else {
    mountInline(scriptEl, options);
  }
}
