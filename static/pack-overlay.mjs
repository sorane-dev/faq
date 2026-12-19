const controlCharPattern = /[\x00-\x1f\x7f]/;
const packIdPattern = /^[a-z0-9][a-z0-9-]{1,47}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;

export function validateLgCode(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return false;
  const digits = [...code].map((ch) => ch.charCodeAt(0) - 48);
  const sum = digits[0] * 6 + digits[1] * 5 + digits[2] * 4 + digits[3] * 3 + digits[4] * 2;
  const rem = sum % 11;
  const expected = rem === 0 ? 1 : rem === 1 ? 0 : 11 - rem;
  return digits[5] === expected;
}

function safeOverlayUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || controlCharPattern.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function isAllowedOverlayManifestUrl(rawUrl, { baseOrigin, allowedOrigins = [] } = {}) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || controlCharPattern.test(trimmed) || trimmed.includes("\\")) return false;
  if (trimmed.includes("..")) return false;

  let resolved;
  try {
    resolved = baseOrigin ? new URL(trimmed, baseOrigin) : new URL(trimmed);
  } catch {
    return false;
  }
  if (resolved.username || resolved.password) return false;
  if (resolved.protocol !== "https:" && resolved.protocol !== "http:") return false;
  if (!resolved.pathname.endsWith("/manifest.json")) return false;
  if (resolved.search || resolved.hash) return false;

  let normalizedBaseOrigin = null;
  if (baseOrigin) {
    try {
      normalizedBaseOrigin = new URL(baseOrigin).origin;
    } catch {
      normalizedBaseOrigin = null;
    }
  }

  if (normalizedBaseOrigin && resolved.origin === normalizedBaseOrigin) {
    return resolved.pathname.startsWith("/packs/");
  }

  const isLocalOrigin = (value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    } catch {
      return false;
    }
  };
  const allowLocalDev = Boolean(normalizedBaseOrigin && isLocalOrigin(normalizedBaseOrigin));
  if (resolved.protocol !== "https:" && !(allowLocalDev && isLocalOrigin(resolved.origin))) return false;
  const normalizedAllowed = new Set(
    (Array.isArray(allowedOrigins) ? allowedOrigins : [])
      .map((origin) => {
        try {
          const parsed = new URL(origin);
          if (parsed.protocol === "https:") return parsed.origin;
          if (allowLocalDev && isLocalOrigin(parsed.origin)) return parsed.origin;
          return null;
        } catch {
          return null;
        }
      })
      .filter(Boolean),
  );
  return normalizedAllowed.has(resolved.origin);
}

export function validateOverlayManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { valid: false, reason: "manifest-not-object" };
  }
  if (manifest.schemaVersion !== 1) return { valid: false, reason: "unsupported-schema-version" };
  if (manifest.kind !== "overlay") return { valid: false, reason: "not-overlay-pack" };
  if (typeof manifest.packId !== "string" || !packIdPattern.test(manifest.packId)) {
    return { valid: false, reason: "invalid-pack-id" };
  }
  const municipality = manifest.municipality;
  if (!municipality || typeof municipality !== "object") {
    return { valid: false, reason: "missing-municipality" };
  }
  if (!validateLgCode(municipality.lgCode)) {
    return { valid: false, reason: "invalid-lg-code" };
  }
  if (typeof municipality.name !== "string" || !municipality.name.trim()) {
    return { valid: false, reason: "missing-municipality-name" };
  }
  for (const field of ["records", "index"]) {
    const ref = manifest.files?.[field];
    if (
      !ref
      || typeof ref.path !== "string"
      || !ref.path
      || ref.path.includes("/")
      || ref.path.includes("\\")
      || ref.path.includes("..")
      || !Number.isInteger(ref.bytes)
      || ref.bytes <= 0
      || typeof ref.sha256 !== "string"
      || !sha256Pattern.test(ref.sha256)
    ) {
      return { valid: false, reason: `invalid-file-ref-${field}` };
    }
  }
  return { valid: true };
}

export async function verifySha256Hex(data, expectedHex) {
  if (typeof expectedHex !== "string" || !sha256Pattern.test(expectedHex.toLowerCase())) {
    return false;
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    throw new Error("Web Crypto subtle.digest unavailable");
  }
  let bytes;
  if (typeof data === "string") {
    bytes = new TextEncoder().encode(data);
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    return false;
  }
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  const actual = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return actual === expectedHex.toLowerCase();
}

export async function loadOverlayPack(
  manifestUrl,
  {
    baseOrigin,
    allowedOrigins = [],
    fetchImpl = globalThis.fetch,
    verifyIntegrity = true,
    signal,
  } = {},
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation required");
  }
  if (!isAllowedOverlayManifestUrl(manifestUrl, { baseOrigin, allowedOrigins })) {
    throw new Error(`Disallowed overlay manifest URL: ${manifestUrl}`);
  }
  const resolvedManifestUrl = baseOrigin ? new URL(manifestUrl, baseOrigin).href : new URL(manifestUrl).href;
  const manifestRes = await fetchImpl(resolvedManifestUrl, {
    cache: "no-cache",
    ...(signal ? { signal } : {}),
  });
  if (!manifestRes?.ok) {
    throw new Error(`Overlay manifest unavailable (${manifestRes?.status ?? "error"})`);
  }
  const manifest = await manifestRes.json();
  const validation = validateOverlayManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid overlay manifest: ${validation.reason}`);
  }

  const recordsUrl = new URL(manifest.files.records.path, resolvedManifestUrl);
  if (recordsUrl.origin !== new URL(resolvedManifestUrl).origin || recordsUrl.pathname.includes("..")) {
    throw new Error("Overlay records file escaped manifest origin");
  }

  const recordsRes = await fetchImpl(recordsUrl.href, {
    cache: "force-cache",
    ...(signal ? { signal } : {}),
  });
  if (!recordsRes?.ok) {
    throw new Error(`Overlay records unavailable (${recordsRes?.status ?? "error"})`);
  }
  const bytes = new Uint8Array(await recordsRes.arrayBuffer());
  if (verifyIntegrity) {
    if (bytes.byteLength !== manifest.files.records.bytes) {
      throw new Error(`Overlay records byte length mismatch (expected ${manifest.files.records.bytes}, got ${bytes.byteLength})`);
    }
    const ok = await verifySha256Hex(bytes, manifest.files.records.sha256);
    if (!ok) {
      throw new Error("Overlay records SHA-256 verification failed");
    }
  }

  const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!doc || doc.schemaVersion !== 1 || !Array.isArray(doc.records)) {
    throw new Error("Invalid overlay records payload");
  }
  return { manifest, records: doc.records };
}

function toRuntimeOverlayRecord(record, manifest) {
  const municipality = manifest.municipality;
  const safePageUrl = safeOverlayUrl(record.pageUrl) ?? "#";
  const safeSourceUrl = safeOverlayUrl(manifest.source?.url) ?? safePageUrl;
  const detailParts = [record.topic, municipality.name, record.detail].filter(Boolean);
  return {
    id: record.id,
    kind: record.kind === "contact" ? "contact" : "faq",
    topic: record.topic || "",
    url: safePageUrl,
    localUrl: safePageUrl,
    question: String(record.question ?? "").trim(),
    answer: String(record.answer ?? "").trim(),
    detail: detailParts.join(" · "),
    ...(record.keywords ? { keywords: record.keywords } : {}),
    ...(record.contact ? { contact: record.contact } : {}),
    ...(record.agency ? { agency: record.agency } : {}),
    ...(record.agencyUrl ? { agencyUrl: safeOverlayUrl(record.agencyUrl) ?? undefined } : {}),
    ...(record.answerStatus ? { answerStatus: record.answerStatus } : {}),
    ...(record.answerReferralUrl ? { answerReferralUrl: safeOverlayUrl(record.answerReferralUrl) ?? undefined } : {}),
    ...(record.relatedContactId ? { relatedContactId: record.relatedContactId } : {}),
    ...(record.verifiedAt ? { verifiedAt: record.verifiedAt } : {}),
    ...(record.effectiveFrom ? { effectiveFrom: record.effectiveFrom } : {}),
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    sourceUrl: safeSourceUrl,
    sourcePublisher: municipality.name,
    sourceRole: "original",
    scope: "municipality",
    municipalityName: municipality.name,
    municipalityCode: municipality.lgCode,
    packId: manifest.packId,
  };
}

export function composeOverlayRecords(baseRecords, overlayPack) {
  const base = Array.isArray(baseRecords) ? baseRecords : [];
  if (!overlayPack?.manifest || !Array.isArray(overlayPack.records)) {
    return {
      records: [...base],
      contacts: base.filter((r) => r?.kind === "contact" || r?.kind === "directory"),
      stats: { baseCount: base.length, addedCount: 0, supplementedCount: 0, replacedCount: 0 },
    };
  }

  const { manifest, records: overlayRecords } = overlayPack;
  const municipalityName = manifest.municipality?.name ?? manifest.packId;
  const municipalityCode = manifest.municipality?.lgCode ?? "";

  const baseById = new Map();
  for (const [idx, record] of base.entries()) {
    if (record?.id) baseById.set(String(record.id).toLowerCase(), idx);
  }

  const nextBase = base.slice();
  const additions = [];
  let addedCount = 0;
  let supplementedCount = 0;
  let replacedCount = 0;

  for (const overlayRecord of overlayRecords) {
    if (!overlayRecord || typeof overlayRecord !== "object") continue;
    const runtime = toRuntimeOverlayRecord(overlayRecord, manifest);
    const targetId = typeof overlayRecord.overrides === "string" && overlayRecord.overrides.trim()
      ? overlayRecord.overrides.trim().toLowerCase()
      : null;

    if (targetId && baseById.has(targetId)) {
      const idx = baseById.get(targetId);
      const original = nextBase[idx];
      const mode = overlayRecord.overrideMode === "replace" ? "replace" : "supplement";

      if (mode === "replace") {
        nextBase[idx] = {
          ...runtime,
          id: original.id,
          url: original.url,
          topic: runtime.topic || original.topic || "",
          question: runtime.question || original.question,
          detail: [runtime.topic || original.topic, `${municipalityName}の案内`].filter(Boolean).join(" · "),
          overrides: original.id,
          overrideMode: "replace",
          relatedContactId: runtime.relatedContactId || original.relatedContactId,
        };
        replacedCount += 1;
      } else {
        const mergedAnswer = `【${municipalityName}の案内】\n${runtime.answer}\n\n【国の共通案内】\n${original.answer}`;
        nextBase[idx] = {
          ...original,
          answer: mergedAnswer,
          localNote: runtime.answer,
          localUrl: runtime.localUrl,
          overrides: original.id,
          overrideMode: "supplement",
          scope: "municipality",
          municipalityName,
          municipalityCode,
          packId: manifest.packId,
          detail: [original.detail, `${municipalityName}の補足あり`].filter(Boolean).join(" · "),
          verifiedAt: runtime.verifiedAt || original.verifiedAt,
          effectiveFrom: runtime.effectiveFrom || original.effectiveFrom,
          expiresAt: runtime.expiresAt || original.expiresAt,
          relatedContactId: runtime.relatedContactId || original.relatedContactId,
        };
        supplementedCount += 1;
      }
      continue;
    }

    additions.push(runtime);
    addedCount += 1;
  }

  const merged = [...additions, ...nextBase];
  return {
    records: merged,
    contacts: merged.filter((r) => r?.kind === "contact" || r?.kind === "directory"),
    stats: {
      baseCount: base.length,
      addedCount,
      supplementedCount,
      replacedCount,
    },
  };
}

export function matchMunicipalityByPostal(queryText, entries = []) {
  const text = String(queryText ?? "").normalize("NFKC").trim();
  if (!text || !Array.isArray(entries) || !entries.length) return null;

  const postalMatch = text.match(/〒?\s*(\d{3})[\s\-‐−–―]?(\d{4})(?!\d)/);
  if (postalMatch) {
    const postal = `${postalMatch[1]}${postalMatch[2]}`;
    let best = null;
    let bestLen = 0;
    for (const entry of entries) {
      const municipality = entry?.municipality;
      if (!municipality || !Array.isArray(municipality.postalPrefixes)) continue;
      for (const prefixRaw of municipality.postalPrefixes) {
        const prefix = String(prefixRaw ?? "").replace(/\D/g, "");
        if (prefix.length >= 3 && postal.startsWith(prefix) && prefix.length > bestLen) {
          best = entry;
          bestLen = prefix.length;
        }
      }
    }
    if (best) return best;
  }

  for (const entry of entries) {
    const name = String(entry?.municipality?.name ?? "").trim();
    if (name && text.includes(name)) return entry;
  }
  return null;
}
