import { savedAsset, savedSet, stateCache, stateUrl, updatesUrl } from "./offline-data.mjs";

const prefix = "faq-offline-pack-";
let update;

async function prepare() {
  const previous = await savedSet();
  const response = await fetch(updatesUrl, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error("Offline manifest unavailable");
  const pack = await response.json();
  const files = [
    pack.home,
    pack.detail,
    ...(pack.chat ? [pack.chat] : []),
    pack.index,
    pack.related,
    pack.contacts,
    ...pack.assets,
  ];
  if (!/^[a-f0-9]{16}$/.test(pack.version) || files.some((file) =>
    typeof file !== "string" || !file.startsWith("/") || new URL(file, self.location.origin).origin !== self.location.origin)) {
    throw new Error("Invalid offline manifest");
  }
  if (previous?.version === pack.version && (await Promise.all(files.map((file) => savedAsset(previous, file)))).every(Boolean)) {
    return previous;
  }

  const cacheName = prefix + pack.version + "-" + crypto.randomUUID();
  const current = { ...pack, cacheName };
  const cache = await caches.open(cacheName);
  try {
    // Only publish the pointer once the whole new version has arrived.
    const signal = AbortSignal.timeout(90_000);
    await cache.addAll(files.map((url) => new Request(url, { cache: "reload", signal })));
    const state = await caches.open(stateCache);
    await state.put(stateUrl, Response.json(current));
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
  const keys = await caches.keys();
  await Promise.allSettled(keys.filter((key) =>
    key.startsWith(prefix) && key !== cacheName && key !== previous?.cacheName).map((key) => caches.delete(key)));
  return current;
}

self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  if (event.data !== "save-offline" || !event.ports[0]) return;
  update ??= prepare().finally(() => { update = undefined; });
  event.waitUntil(update.then(
    (pack) => event.ports[0].postMessage({ pack }),
    () => event.ports[0].postMessage({ error: "保存できませんでした" }),
  ));
});

async function navigation(request, pathname) {
  try {
    const response = await fetch(request, { signal: AbortSignal.timeout(3500) });
    if (response.status < 500) return response;
  } catch {
    // The saved home or detail view also works when the origin cannot be reached.
  }
  const pack = await savedSet();
  if (pack) {
    const file = pathname === "/" || pathname === "/index.html"
      ? pack.home
      : (pathname === "/chat.html" || pathname === "/chat") && pack.chat
        ? pack.chat
        : pack.detail;
    const response = await savedAsset(pack, file);
    if (response) return response;
  }
  return new Response("接続できません。オンラインでFAQを開き、オフライン用データを保存してください。", {
    status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    event.respondWith(navigation(request, url.pathname));
    return;
  }
  if (url.pathname === updatesUrl) return;
  event.respondWith((async () => {
    const pack = await savedSet();
    const saved = pack && await savedAsset(pack, request);
    return saved || fetch(request);
  })());
});
