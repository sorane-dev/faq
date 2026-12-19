import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyHeaders, parseHeaders } from "./aws/static-assets.mjs";
import { extractContact } from "./contacts.ts";
import { govbotAgency } from "./govbot.ts";
import type { Entry, Snapshot } from "./model.ts";
import { buildGovbotPack, buildOverlayPack, safeHttpUrl, validateLgCode, writeKnowledgePacks } from "./packs.ts";
import { rankRelated, relatedTerms } from "./static/related-search.mjs";
import { normalize } from "./static/search.mjs";

function makeFixture() {
  const snapshot: Snapshot = {
    source: "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq",
    workbook: "https://www.soumu.go.jp/main_content/001102261.xlsx",
    date: "2026-12-18",
    sha256: "a".repeat(64),
    entries: [],
  };

  const govbotFaqs: Entry[] = [
    {
      id: "A-b-26",
      topic: "子育て",
      question: "他の市区町村へ転居した場合、\n児童手当の手続きはどうなりますか。",
      answer: "転入先の市区町村で申請手続を行ってください。<公式案内, https://www.cfa.go.jp/policies/kokoseido/jidouteate/>",
    },
    {
      id: "D-e-03",
      topic: "年金",
      question: "ねんきんダイヤルの電話番号を教えてください。",
      answer: "日本年金機構の相談窓口にお問い合わせください。<危険リンク, javascript:alert(1)> <認証付き, https://user:pass@example.go.jp/>",
      answerStatus: "official-referral",
      answerReferralUrl: "https://www.nenkin.go.jp/",
    },
    {
      id: "MF-A-001",
      topic: "有機JAS",
      question: "有機JASマークについて教えてください。",
      answer: "農林水産省の案内をご確認ください。",
    },
    {
      id: "X-bad-ref",
      topic: "税",
      question: "無効な参照URLテスト",
      answer: "テスト本文です。",
      answerStatus: "official-referral",
      answerReferralUrl: "javascript:void(0)",
    },
  ];

  const contactEntry: Entry = {
    id: "U-15",
    topic: "国等の相談窓口はこちら",
    question: "ねんきんダイヤル",
    answer: [
      "ねんきんダイヤル",
      "対象業務等：年金に関する一般的なご相談",
      "電話番号：0570-05-1165",
      "受付時間：月曜日 8:30～19:00",
      "担当：日本年金機構",
      "Webサイト：<公式, https://www.nenkin.go.jp/section/tel/>",
    ].join("\n"),
  };
  const contact = extractContact(contactEntry);
  assert.ok(contact);

  return { snapshot, govbotFaqs, contacts: [contact] };
}

test("safeHttpUrl rejects control characters, embedded credentials, and non-HTTP schemes", () => {
  assert.equal(safeHttpUrl("https://faq.sorane.dev/a-b-26.html"), "https://faq.sorane.dev/a-b-26.html");
  assert.equal(safeHttpUrl("http://example.go.jp/path"), "http://example.go.jp/path");
  assert.equal(safeHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(safeHttpUrl("data:text/html,<script>"), undefined);
  assert.equal(safeHttpUrl("https://user:pass@example.go.jp/"), undefined);
  assert.equal(safeHttpUrl("https://example.go.jp/\nfoo"), undefined);
});

test("buildGovbotPack produces deterministic manifest, records, and BM25F index", () => {
  const fixture = makeFixture();
  const options = {
    baseUrl: "https://faq.sorane.dev/",
    checkedAt: "2026-12-18T22:41:28.197Z",
    snapshot: fixture.snapshot,
    govbotFaqs: fixture.govbotFaqs,
    contacts: fixture.contacts,
    relatedContactIds: { "D-e-03": "U-15", "A-b-26": "MISSING-ID" },
    govbotAgency,
    entryUrl: (entry: Entry) => `/${entry.id.toLowerCase()}.html`,
    contactUrl: (id: string) => `/contacts/${id.toLowerCase()}.html`,
  };

  const pack = buildGovbotPack(options);
  const packAgain = buildGovbotPack(options);
  assert.deepEqual(pack.manifest, packAgain.manifest);
  assert.equal(pack.recordsFile.content, packAgain.recordsFile.content);
  assert.equal(pack.indexFile.content, packAgain.indexFile.content);

  assert.equal(pack.manifest.schemaVersion, 1);
  assert.equal(pack.manifest.packId, "govbot-ja");
  assert.deepEqual(pack.manifest.counts, { total: 5, faq: 4, contact: 1, topics: 4 });
  assert.equal(pack.manifest.source.id, "govbot");
  assert.equal(pack.manifest.source.role, "distribution");
  assert.equal(pack.manifest.source.workbookDate, "2026-12-18");

  const recordsDoc = JSON.parse(pack.recordsFile.content);
  assert.equal(recordsDoc.schemaVersion, 1);
  assert.equal(recordsDoc.records.length, 5);

  const ab26 = recordsDoc.records.find((r: { id: string }) => r.id === "A-b-26");
  assert.equal(ab26.question, "他の市区町村へ転居した場合、 児童手当の手続きはどうなりますか。");
  assert.equal(ab26.answer, "転入先の市区町村で申請手続を行ってください。公式案内");
  assert.equal(ab26.pageUrl, "https://faq.sorane.dev/a-b-26.html");
  assert.deepEqual(ab26.links, [{ label: "公式案内", url: "https://www.cfa.go.jp/policies/kokoseido/jidouteate/" }]);
  assert.equal(ab26.verifiedAt, "2026-12-18");
  assert.equal("relatedContactId" in ab26, false);

  const de03 = recordsDoc.records.find((r: { id: string }) => r.id === "D-e-03");
  assert.equal(de03.answerStatus, "official-referral");
  assert.equal(de03.answerReferralUrl, "https://www.nenkin.go.jp/");
  assert.equal(de03.relatedContactId, "U-15");
  assert.equal("links" in de03, false);

  const mfa = recordsDoc.records.find((r: { id: string }) => r.id === "MF-A-001");
  assert.equal(mfa.agency, "農林水産省");
  assert.equal(mfa.agencyUrl, "https://www.maff.go.jp/j/jas/jas_kikaku/yuuki.html");

  const badRef = recordsDoc.records.find((r: { id: string }) => r.id === "X-bad-ref");
  assert.equal(badRef.answerStatus, "official-referral");
  assert.equal("answerReferralUrl" in badRef, false);

  const u15 = recordsDoc.records.find((r: { id: string }) => r.id === "U-15");
  assert.equal(u15.kind, "contact");
  assert.equal(u15.pageUrl, "https://faq.sorane.dev/contacts/u-15.html");
  assert.equal(u15.detail, "日本年金機構");
  assert.ok(u15.contact.channels.some((c: { kind: string; number?: string }) => c.kind === "phone" && c.number === "0570051165"));

  const indexDoc = JSON.parse(pack.indexFile.content);
  assert.equal(indexDoc.schemaVersion, 1);
  assert.equal(indexDoc.algorithm, "bm25f-ja-v1");
  assert.equal(indexDoc.docCount, recordsDoc.records.length);
  assert.equal(indexDoc.aliases["引っ越し"], "転居");
  assert.equal(indexDoc.aliases["子ども手当"], "児童手当");
  assert.equal(indexDoc.aliases["育休"], "育児休業");
  assert.ok(Array.isArray(indexDoc.stopWords) && indexDoc.stopWords.length > 0);
  assert.ok(Array.isArray(indexDoc.generalQuestionWords) && indexDoc.generalQuestionWords.length > 0);

  const ranked = rankRelated(indexDoc.postings, indexDoc.docCount, relatedTerms("児童手当 引っ越し", normalize));
  assert.ok(ranked.length > 0);
  assert.equal(recordsDoc.records[ranked[0]].id, "A-b-26");
});

test("writeKnowledgePacks writes files with matching SHA-256 and byte lengths", () => {
  const fixture = makeFixture();
  const pack = buildGovbotPack({
    baseUrl: "https://faq.sorane.dev",
    checkedAt: "2026-12-18T22:41:28.197Z",
    snapshot: fixture.snapshot,
    govbotFaqs: fixture.govbotFaqs,
    contacts: fixture.contacts,
    relatedContactIds: { "D-e-03": "U-15" },
    govbotAgency,
    entryUrl: (entry: Entry) => `/${entry.id.toLowerCase()}.html`,
    contactUrl: (id: string) => `/contacts/${id.toLowerCase()}.html`,
  });

  const dir = mkdtempSync(join(tmpdir(), "sorane-faq-packs-"));
  try {
    const written = writeKnowledgePacks(dir, [pack], "2026-12-18T22:41:28.197Z");
    assert.equal(written.registryPath, "/packs/registry.json");
    assert.equal(written.immutablePaths.length, 2);

    const registry = JSON.parse(readFileSync(join(dir, written.registryPath), "utf8"));
    assert.equal(registry.schemaVersion, 1);
    assert.equal(registry.packs.length, 1);
    assert.equal(registry.packs[0].manifestPath, "/packs/govbot-ja/manifest.json");
    assert.equal(
      registry.packs[0].totalBytes,
      pack.manifest.files.records.bytes + pack.manifest.files.index.bytes,
    );

    const manifest = JSON.parse(readFileSync(join(dir, "packs/govbot-ja/manifest.json"), "utf8"));
    for (const ref of [manifest.files.records, manifest.files.index]) {
      const buf = readFileSync(join(dir, "packs/govbot-ja", ref.path));
      assert.equal(buf.byteLength, ref.bytes);
      assert.equal(createHash("sha256").update(buf).digest("hex"), ref.sha256);
    }

    const rules = parseHeaders([
      "/*",
      "  Cross-Origin-Resource-Policy: same-origin",
      "/packs/*",
      "  ! Cross-Origin-Resource-Policy",
      "  Cross-Origin-Resource-Policy: cross-origin",
      "  Access-Control-Allow-Origin: *",
      "/packs/registry.json",
      "  Cache-Control: no-cache",
      "/packs/:pack/manifest.json",
      "  Cache-Control: no-cache",
      ...written.immutablePaths.flatMap((p) => [p, "  Cache-Control: public, max-age=31536000, immutable"]),
    ].join("\n"));

    const manifestHeaders = applyHeaders(new Headers(), rules, "/packs/govbot-ja/manifest.json");
    assert.equal(manifestHeaders.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal(manifestHeaders.get("access-control-allow-origin"), "*");
    assert.equal(manifestHeaders.get("cache-control"), "no-cache");

    const registryHeaders = applyHeaders(new Headers(), rules, "/packs/registry.json");
    assert.equal(registryHeaders.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal(registryHeaders.get("access-control-allow-origin"), "*");
    assert.equal(registryHeaders.get("cache-control"), "no-cache");

    const recordsHeaders = applyHeaders(new Headers(), rules, written.immutablePaths[0]);
    assert.equal(recordsHeaders.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal(recordsHeaders.get("access-control-allow-origin"), "*");
    assert.equal(recordsHeaders.get("cache-control"), "public, max-age=31536000, immutable");

    const homeHeaders = applyHeaders(new Headers(), rules, "/");
    assert.equal(homeHeaders.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(homeHeaders.get("access-control-allow-origin"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateLgCode and buildOverlayPack produce deterministic, sanitized municipality overlay packs", () => {
  assert.equal(validateLgCode("131041"), true);
  assert.equal(validateLgCode("999997"), true);
  assert.equal(validateLgCode("131042"), false);

  const sample = JSON.parse(readFileSync(join(process.cwd(), "examples/municipality-overlay-sample.json"), "utf8"));
  const packA = buildOverlayPack(sample);
  const packB = buildOverlayPack(sample);
  assert.deepEqual(packA.manifest, packB.manifest);
  assert.equal(packA.recordsFile.content, packB.recordsFile.content);
  assert.equal(packA.indexFile.content, packB.indexFile.content);
  assert.equal(packA.packId, "lg-999997");
  assert.equal(packA.manifest.kind, "overlay");
  assert.equal(packA.manifest.extends, "govbot-ja");
  assert.equal(packA.manifest.municipality?.lgCode, "999997");
  assert.deepEqual(packA.manifest.counts, { total: 4, faq: 3, contact: 1, topics: 2 });

  // Rejects invalid lgCode
  assert.throws(
    () => buildOverlayPack({ ...sample, municipality: { ...sample.municipality, lgCode: "999990" } }),
    /lgCode/,
  );

  // Rejects unsafe URLs
  assert.throws(
    () => buildOverlayPack({ ...sample, source: { ...sample.source, url: "javascript:alert(1)" } }),
    /Invalid overlay source URL/,
  );

  // Writing base + overlay keeps govbot-ja intact while propagating overlay registry metadata
  const fixture = makeFixture();
  const basePack = buildGovbotPack({
    baseUrl: "https://faq.sorane.dev",
    checkedAt: "2026-12-18T22:41:28.197Z",
    snapshot: fixture.snapshot,
    govbotFaqs: fixture.govbotFaqs,
    contacts: fixture.contacts,
    relatedContactIds: { "D-e-03": "U-15" },
    govbotAgency,
    entryUrl: (entry: Entry) => `/${entry.id.toLowerCase()}.html`,
    contactUrl: (id: string) => `/contacts/${id.toLowerCase()}.html`,
  });

  const dir = mkdtempSync(join(tmpdir(), "sorane-faq-overlay-"));
  try {
    writeKnowledgePacks(dir, [basePack, packA], "2026-12-19T00:00:00.000Z");
    const registry = JSON.parse(readFileSync(join(dir, "packs/registry.json"), "utf8"));
    assert.equal(registry.packs.length, 2);
    assert.equal(registry.packs[0].packId, "govbot-ja");
    assert.equal("municipality" in registry.packs[0], false);
    assert.equal(registry.packs[1].packId, "lg-999997");
    assert.equal(registry.packs[1].kind, "overlay");
    assert.equal(registry.packs[1].extends, "govbot-ja");
    assert.equal(registry.packs[1].municipality.name, "架空モデル市");

    const recordsBuf = readFileSync(join(dir, "packs/lg-999997", packA.manifest.files.records.path));
    assert.equal(recordsBuf.byteLength, packA.manifest.files.records.bytes);
    assert.equal(createHash("sha256").update(recordsBuf).digest("hex"), packA.manifest.files.records.sha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

