export const stateCache = "faq-offline-state";
export const stateUrl = "/data/offline-active";
export const updatesUrl = "/offline.json";

export async function savedSet() {
  if (!("caches" in globalThis)) return null;
  const response = await caches.match(stateUrl, { cacheName: stateCache });
  return response ? response.json() : null;
}

export async function savedAsset(set, file) {
  return caches.match(file, { cacheName: set.cacheName });
}

export async function readSaved(set, key) {
  const response = await savedAsset(set, set[key]);
  if (!response) throw new Error("Offline data unavailable");
  return response.json();
}
