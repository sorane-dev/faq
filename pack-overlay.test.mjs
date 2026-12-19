import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { dedupeRecords } from "./static/local-ai.mjs";
import {
  composeOverlayRecords,
  isAllowedOverlayManifestUrl,
  loadOverlayPack,
  matchMunicipalityByPostal,
  validateLgCode,
  validateOverlayManifest,
  verifySha256Hex,
} from "./static/pack-overlay.mjs";

function makeOverlayPayload(overrides = {}) {
  const records = [
    {
      id: "lg-999997-f-ab26",
      kind: "faq",
      topic: "子育て",
      overrides: "A-b-26",
      overrideMode: "supplement",
      question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。",
      answer: "架空モデル市本庁舎2階「子育て支援課」で認定請求書をご提出ください。",
      pageUrl: "https://example.lg.jp/faq/ab26/",
      relatedContactId: "lg-999997-c-childcare",
      verifiedAt: "2026-12-01",
    },
    {
      id: "lg-999997-f-ce2",
      kind: "faq",
      topic: "医療保険",
      overrides: "C-e-2",
      overrideMode: "replace",
      question: "高額療養費制度とは何ですか。",
      answer: "架空モデル市国保医療課で申請できます（サンプル）。",
      pageUrl: "https://example.lg.jp/faq/ce2/",
      verifiedAt: "2026-12-01",
    },
    {
      id: "lg-999997-f-medical",
      kind: "faq",
      topic: "子育て",
      question: "子ども医療費助成制度について",
      answer: "0歳から18歳年度末まで対象です（サンプル）。",
      pageUrl: "https://example.lg.jp/faq/medical/",
      relatedContactId: "lg-999997-c-childcare",
    },
    {
      id: "lg-999997-c-childcare",
      kind: "contact",
      topic: "子育て",
      question: "架空モデル市 子育て支援課窓口",
      answer: "児童手当・子ども医療費助成の受付。",
      pageUrl: "https://example.lg.jp/contacts/childcare/",
      contact: {
        hours: "平日 8:30～17:00",
        channels: [{ kind: "phone", number: "0300001234", label: "03-0000-1234" }],
      },
    },
  ];
  const recordsContent = JSON.stringify({ schemaVersion: 1, packId: "lg-999997", kind: "overlay", records });
  const recordsBytes = Buffer.byteLength(recordsContent, "utf8");
  const recordsSha256 = createHash("sha256").update(recordsContent, "utf8").digest("hex");
  const manifest = {
    schemaVersion: 1,
    packId: "lg-999997",
    kind: "overlay",
    extends: "govbot-ja",
    municipality: {
      lgCode: "999997",
      name: "架空モデル市",
      prefecture: "テスト県",
      postalPrefixes: ["99900", "99901"],
      portalUrl: "https://example.lg.jp/",
    },
    title: "架空モデル市FAQ",
    lang: "ja",
    version: "2026-12-19-test",
    generatedAt: "2026-12-19T00:00:00.000Z",
    checkedAt: "2026-12-19T00:00:00.000Z",
    source: {
      id: "lg-999997-sample",
      title: "架空モデル市FAQ",
      publisher: "架空モデル市",
      role: "original",
      url: "https://example.lg.jp/faq/",
      licenseUrl: "https://example.lg.jp/license/",
    },
    counts: { total: records.length, faq: 3, contact: 1, topics: 2 },
    files: {
      records: { path: `records-${recordsSha256.slice(0, 16)}.json`, bytes: recordsBytes, sha256: recordsSha256 },
      index: { path: "index-0000000000000000.json", bytes: 10, sha256: "0".repeat(64) },
    },
    ...overrides,
  };
  return { manifest, records, recordsContent };
}

test("validateLgCode verifies official JIS X 0402 check digits", () => {
  for (const valid of ["131041", "141003", "271004", "999997"]) {
    assert.equal(validateLgCode(valid), true, `expected valid lgCode: ${valid}`);
  }
  for (const invalid of ["", "13104", "1310410", "131042", "999990", "abcdef", null, undefined]) {
    assert.equal(validateLgCode(invalid), false, `expected invalid lgCode: ${invalid}`);
  }
});

test("isAllowedOverlayManifestUrl and validateOverlayManifest enforce origin, path, and schema safety", () => {
  const baseOrigin = "https://faq.sorane.dev";
  assert.equal(isAllowedOverlayManifestUrl("/packs/lg-999997/manifest.json", { baseOrigin }), true);
  assert.equal(isAllowedOverlayManifestUrl("https://faq.sorane.dev/packs/lg-999997/manifest.json", { baseOrigin }), true);
  assert.equal(
    isAllowedOverlayManifestUrl("https://data.example.lg.jp/packs/lg-999997/manifest.json", {
      baseOrigin,
      allowedOrigins: ["https://data.example.lg.jp"],
    }),
    true,
  );

  for (const bad of [
    "https://evil.example/packs/lg-999997/manifest.json",
    "http://data.example.lg.jp/packs/lg-999997/manifest.json",
    "/other/lg-999997/manifest.json",
    "/packs/lg-999997/../secret/manifest.json",
    "/packs/lg-999997/records.json",
    "/packs/lg-999997/manifest.json?foo=bar",
    "javascript:alert(1)",
    "https://user:pass@faq.sorane.dev/packs/lg-999997/manifest.json",
  ]) {
    assert.equal(isAllowedOverlayManifestUrl(bad, { baseOrigin }), false, `expected disallowed: ${bad}`);
  }

  const { manifest } = makeOverlayPayload();
  assert.deepEqual(validateOverlayManifest(manifest), { valid: true });
  assert.equal(validateOverlayManifest({ ...manifest, kind: "base" }).valid, false);
  assert.equal(validateOverlayManifest({ ...manifest, schemaVersion: 2 }).valid, false);
  assert.equal(validateOverlayManifest({ ...manifest, municipality: { ...manifest.municipality, lgCode: "999990" } }).valid, false);
  assert.equal(
    validateOverlayManifest({
      ...manifest,
      files: { ...manifest.files, records: { ...manifest.files.records, path: "../escape.json" } },
    }).valid,
    false,
  );
});

test("verifySha256Hex and loadOverlayPack verify integrity and reject tampering", async () => {
  const { manifest, recordsContent } = makeOverlayPayload();
  assert.equal(await verifySha256Hex(recordsContent, manifest.files.records.sha256), true);
  assert.equal(await verifySha256Hex(recordsContent + " ", manifest.files.records.sha256), false);

  const manifestUrl = "/packs/lg-999997/manifest.json";
  const recordsUrl = `https://faq.sorane.dev/packs/lg-999997/${manifest.files.records.path}`;
  const validFetch = async (url) => {
    if (url === `https://faq.sorane.dev${manifestUrl}`) return new Response(JSON.stringify(manifest), { status: 200 });
    if (url === recordsUrl) return new Response(recordsContent, { status: 200 });
    return new Response(null, { status: 404 });
  };

  const loaded = await loadOverlayPack(manifestUrl, { baseOrigin: "https://faq.sorane.dev", fetchImpl: validFetch });
  assert.equal(loaded.manifest.packId, "lg-999997");
  assert.equal(loaded.records.length, 4);

  const tamperedFetch = async (url) => {
    if (url === `https://faq.sorane.dev${manifestUrl}`) return new Response(JSON.stringify(manifest), { status: 200 });
    if (url === recordsUrl) return new Response(recordsContent.replace("架空", "改竄"), { status: 200 });
    return new Response(null, { status: 404 });
  };
  await assert.rejects(
    () => loadOverlayPack(manifestUrl, { baseOrigin: "https://faq.sorane.dev", fetchImpl: tamperedFetch }),
    /SHA-256/,
  );

  await assert.rejects(
    () => loadOverlayPack("https://evil.example/packs/lg-999997/manifest.json", { baseOrigin: "https://faq.sorane.dev", fetchImpl: validFetch }),
    /Disallowed/,
  );
});

test("composeOverlayRecords merges supplement, replace, and additions and dedupeRecords prioritizes municipality scope", () => {
  const { manifest, records } = makeOverlayPayload();
  const baseRecords = [
    {
      id: "A-b-26",
      kind: "faq",
      topic: "子育て",
      url: "/a-b-26.html",
      question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。",
      answer: "転入先の市区町村で15日以内に手続きが必要です。",
      detail: "子育て · 総務省 Govbot（配布元）",
      sourceRole: "distribution",
      verifiedAt: "2026-12-02",
    },
    {
      id: "C-e-2",
      kind: "faq",
      topic: "医療保険",
      url: "/c-e-2.html",
      question: "高額療養費制度とは何ですか。",
      answer: "国の共通案内です。",
      detail: "医療保険 · 総務省 Govbot（配布元）",
      sourceRole: "distribution",
    },
    {
      id: "D-d-01",
      kind: "faq",
      topic: "年金",
      url: "/d-d-01.html",
      question: "国民年金保険料の免除",
      answer: "申請できます。",
      detail: "年金 · 総務省 Govbot（配布元）",
      sourceRole: "distribution",
    },
  ];

  const composed = composeOverlayRecords(baseRecords, { manifest, records });
  assert.deepEqual(composed.stats, {
    baseCount: 3,
    addedCount: 2,
    supplementedCount: 1,
    replacedCount: 1,
  });
  assert.equal(composed.records.length, 5);
  assert.equal(composed.contacts.length, 1);
  assert.equal(composed.records[0].id, "lg-999997-f-medical");
  assert.equal(composed.records[0].scope, "municipality");

  const ab26 = composed.records.find((r) => r.id === "A-b-26");
  assert.equal(ab26.scope, "municipality");
  assert.equal(ab26.overrideMode, "supplement");
  assert.equal(ab26.relatedContactId, "lg-999997-c-childcare");
  assert.match(ab26.answer, /【架空モデル市の案内】/);
  assert.match(ab26.answer, /【国の共通案内】/);
  assert.equal(ab26.localUrl, "https://example.lg.jp/faq/ab26/");

  const ce2 = composed.records.find((r) => r.id === "C-e-2");
  assert.equal(ce2.overrideMode, "replace");
  assert.equal(ce2.answer, "架空モデル市国保医療課で申請できます（サンプル）。");

  // dedupeRecords keeps municipality override even when national record comes first
  const deduped = dedupeRecords([baseRecords[0], ab26]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].scope, "municipality");
  assert.match(deduped[0].answer, /【架空モデル市の案内】/);

  const dedupedReversed = dedupeRecords([ab26, baseRecords[0]]);
  assert.equal(dedupedReversed.length, 1);
  assert.equal(dedupedReversed[0].scope, "municipality");
});

test("matchMunicipalityByPostal matches longest postal prefix and municipality name", () => {
  const entries = [
    { packId: "lg-131041", municipality: { lgCode: "131041", name: "新宿区", postalPrefixes: ["160"] } },
    { packId: "lg-999997", municipality: { lgCode: "999997", name: "架空モデル市", postalPrefixes: ["99900", "99901"] } },
  ];
  assert.equal(matchMunicipalityByPostal("〒999-0012 の児童手当", entries)?.packId, "lg-999997");
  assert.equal(matchMunicipalityByPostal("1600022 転居", entries)?.packId, "lg-131041");
  assert.equal(matchMunicipalityByPostal("架空モデル市の子育て窓口", entries)?.packId, "lg-999997");
  assert.equal(matchMunicipalityByPostal("000-0000 転居", entries), null);
});
