import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";

const origin = process.argv[2] ?? "http://localhost:4187";
const multiSource = process.argv.includes("--multi-source");
const expanded = process.argv.includes("--expanded");
const webMcp = process.argv.includes("--webmcp");
const expectedSnapshot = process.argv.includes("--expect-current")
  ? JSON.parse(readFileSync(new URL("./dist/data/faq-current.json", import.meta.url), "utf8")).checkedAt
  : undefined;
if (process.argv.includes("--expect-current")) assert.ok(expectedSnapshot, "The build must have a publication timestamp");
const browser = await chromium.launch(webMcp ? { args: ["--enable-features=WebMCP"] } : {});

function lastBot(page) {
  return page.locator("#chat-log .chat-msg--bot").last();
}

async function submitChat(page, text, { viaButton = false } = {}) {
  const input = page.locator("#chat-input");
  const submit = page.locator(".chat-submit-btn");
  await input.fill(text);
  await expect(submit).toBeVisible();
  if (viaButton) {
    await submit.click();
  } else {
    await input.press("Enter");
  }
  await expect(submit).toBeHidden();
}

try {
  const jaContext = await browser.newContext({ locale: "ja-JP", viewport: { width: 1440, height: 1000 } });
  const page = await jaContext.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("行政相談チャット");
  await expect(page.locator(".chat-app .summary-count")).toHaveCount(0);
  await expect(page.locator("#faq-search")).toHaveCount(0);
  await expect(page.locator("#contact-routing")).toHaveCount(0);
  await expect(page.locator("#chat-settings-toggle")).toHaveCount(0);
  await expect(page.locator("#chat-settings")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "相談窓口を探す" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "AIでFAQを探す（実験）" })).toHaveCount(0);
  await expect(page.locator(".site-nav")).toHaveCount(0);
  await expect(page.locator("#topics")).toHaveCount(0);
  await expect(page.locator(".topic-cloud")).toHaveCount(0);
  await expect(page.locator(".sample-questions")).toHaveCount(0);
  await expect(page.locator(".data-callout")).toHaveCount(0);
  await expect(page.locator("#offline-settings")).toHaveCount(0);
  await expect(page.locator("#contacts")).toHaveCount(0);
  if (expectedSnapshot) await expect(page.locator(".chat-app")).toHaveAttribute("data-checked-at", expectedSnapshot);
  await page.locator(".footer-nav").getByRole("link", { name: "FAQデータ", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("FAQデータ");
  const breakdownCounts = await page.locator(".breakdown-table tbody tr").evaluateAll((rows) => rows.map((row) => ({
    topic: row.querySelector("th").textContent,
    count: Number(row.querySelector("td").textContent.replace(/[^0-9]/g, "")),
  })));
  const faqCount = breakdownCounts.reduce((total, entry) => total + entry.count, 0);
  assert.ok(faqCount > 0);
  await expect(page.locator(".breakdown-table tfoot td").first()).toHaveText(`${faqCount.toLocaleString("ja-JP")}件`);
  await expect(page.locator("#offline-settings")).toHaveCount(1);

  await page.goto(origin);
  await expect(page.getByLabel("ご質問を入力してください")).toBeVisible();
  await expect(page.locator(".chat-submit-btn")).toBeHidden();
  for (const term of ["児童手当 引っ越し", "児童手当 引越し", "児童手当 転居", "A-b-26"]) {
    await submitChat(page, term);
    await expect(lastBot(page).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();
  }
  assert.equal(new URL(page.url()).search, "", "search terms do not leak into URL query string");
  await lastBot(page).locator("a[href='/a-b-26.html#answer']").first().click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("他の市区町村へ転居");
  await expect(page.locator(".faq-answer")).toContainText("A-b-26");
  await expect(page.locator(".faq-answer").getByText("総務省 Govbot FAQ", { exact: false })).toBeVisible();
  await page.getByRole("link", { name: "子育ての質問一覧" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("子育て");
  await expect(page.locator(".topic-items li")).toHaveCount(40);
  await page.getByRole("link", { name: "次のページ" }).click();
  await expect(page.locator(".topic-items")).toHaveAttribute("start", "41");

  if (multiSource) {
    await page.goto(origin);
    await submitChat(page, "教科書 海外赴任");
    const textbook = lastBot(page).locator(".chat-card, .chat-candidate-item").filter({ hasText: "海外赴任" }).filter({ hasText: "教科書" });
    await expect(textbook.first()).toBeVisible();
    await textbook.first().locator("a[href$='#answer']").first().click();
    await expect(page.locator(".faq-answer").getByRole("link", { name: /文部科学省.+教科書/ })).toHaveAttribute(
      "href", "https://www.mext.go.jp/a_menu/shotou/kyoukasho/010301.htm#10");
    await page.goto(origin);
    await submitChat(page, "公金受取口座 金融機関");
    const digitalAccount = lastBot(page).locator(".chat-card, .chat-candidate-item").filter({ hasText: "公金受取口座" }).first();
    await expect(digitalAccount).toBeVisible();
    await digitalAccount.locator("a[href$='#answer']").first().click();
    await expect(page.locator(".faq-answer").getByText("デジタル庁", { exact: false })).toBeVisible();
  }

  await page.getByRole("link", { name: "FAQデータ", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("FAQデータ");
  await expect(page.getByRole("link", { name: "AIでFAQを探す（実験）" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "サイト生成ツールのソースコード（GitHub）" }))
    .toHaveAttribute("href", "https://github.com/sorane-dev/sites");
  const links = await page.locator("main a[href]").evaluateAll((anchors) =>
    anchors.map((a) => a.getAttribute("href")));
  const json = links.find((link) => /^\/data\/faq-.+\.json$/.test(link));
  const csv = links.find((link) => /^\/data\/faq-.+\.csv$/.test(link));
  assert.ok(json && csv && links.includes("/okf/registry.json"));
  const data = await page.request.get(new URL(json, origin).toString());
  assert.ok(data.ok());
  const { entries, sources, checkedAt, govbot } = await data.json();
  if (expectedSnapshot) assert.equal(checkedAt, expectedSnapshot);
  assert.equal(entries.length, faqCount);
  if (multiSource) {
    assert.ok(sources.length > 4);
    assert.ok(entries.every(({ sourceUrl }) => new URL(sourceUrl).hostname.endsWith(".go.jp")));
    assert.deepEqual(sources.map(({ id }) => id).sort(), [...new Set(entries.map(({ sourceId }) => sourceId))].sort());
    const officialLinks = await page.locator("#faq-sources .faq-source-link").evaluateAll((anchors) =>
      anchors.map((link) => [link.href, link.textContent]));
    assert.deepEqual(officialLinks.sort(), sources.map(({ title, url }) => [url, title]).sort());
    const etaxIds = new Set(sources.filter(({ url }) =>
      url.startsWith("https://www.e-tax.nta.go.jp/toiawase/")).map(({ id }) => id));
    const etax = page.locator("#faq-sources-etax");
    await expect(etax).toHaveCount(etaxIds.size ? 1 : 0);
    if (etaxIds.size) {
      const questionCount = entries.filter(({ sourceId }) => etaxIds.has(sourceId)).length;
      const summary = etax.locator(":scope > summary");
      await expect(summary).toHaveText(`国税庁 › e-Taxのよくある質問（${questionCount.toLocaleString("ja-JP")}問）`);
      const categories = etax.locator(":scope > .faq-source-category");
      await expect(categories.first()).toBeHidden();
      await summary.press("Enter");
      await expect(categories.first()).toBeVisible();
      await expect(etax.locator(".faq-source-link")).toHaveCount(etaxIds.size);
      const category = categories.first();
      const original = category.locator(".faq-source-link").first();
      await expect(original).toBeHidden();
      await category.locator("summary").press("Enter");
      await expect(original).toBeVisible();
    }
    await expect(page.locator("#faq-sources").getByRole("link", { name: "e-Govのデータセット" })).toHaveAttribute(
      "href", "https://data.e-gov.go.jp/data/ja/dataset/mext_20140912_0825");
  }
  const countsByTopic = new Map();
  for (const { topic } of entries) countsByTopic.set(topic, (countsByTopic.get(topic) ?? 0) + 1);
  assert.equal(countsByTopic.size, breakdownCounts.length);
  for (const { topic, count } of breakdownCounts) assert.equal(count, countsByTopic.get(topic));
  await expect(page.locator(".breakdown-table tbody tr")).toHaveCount(countsByTopic.size);
  await expect(page.locator(".breakdown-table tfoot")).toContainText(faqCount.toLocaleString("ja-JP") + "件");
  await expect(page.locator(".breakdown-table tbody tr").first()).toContainText("警察関係");
  const csvResponse = await page.request.get(new URL(csv, origin).toString());
  assert.ok(csvResponse.ok());
  assert.match(await csvResponse.text(), /^ID,第一階層,問い,回答,回答ページ/);
  const pack = await page.request.get(new URL("/okf/units/childcare.okfc", origin).toString());
  assert.ok(pack.ok());
  assert.equal((await pack.body()).subarray(0, 15).toString(), "SQLite format 3");
  const packRegistryRes = await page.request.get(new URL("/packs/registry.json", origin).toString());
  assert.ok(packRegistryRes.ok());
  assert.equal(packRegistryRes.headers()["access-control-allow-origin"], "*");
  assert.equal(packRegistryRes.headers()["cross-origin-resource-policy"], "cross-origin");
  assert.match(packRegistryRes.headers()["cache-control"] ?? "", /no-cache/);
  const packRegistry = await packRegistryRes.json();
  assert.equal(packRegistry.schemaVersion, 1);
  const govbotEntry = packRegistry.packs.find(({ packId }) => packId === "govbot-ja");
  assert.ok(govbotEntry);
  assert.equal(govbotEntry.manifestPath, "/packs/govbot-ja/manifest.json");
  const govbotManifestRes = await page.request.get(new URL(govbotEntry.manifestPath, origin).toString());
  assert.ok(govbotManifestRes.ok());
  assert.equal(govbotManifestRes.headers()["access-control-allow-origin"], "*");
  assert.equal(govbotManifestRes.headers()["cross-origin-resource-policy"], "cross-origin");
  assert.match(govbotManifestRes.headers()["cache-control"] ?? "", /no-cache/);
  const govbotManifest = await govbotManifestRes.json();
  const expectedGovbotFaqs = entries.filter((entry) => (entry.sourceId ?? "govbot") === "govbot").length;
  assert.equal(govbotManifest.counts.faq, expectedGovbotFaqs);
  assert.equal(govbotManifest.counts.total, govbotManifest.counts.faq + govbotManifest.counts.contact);
  const manifestUrl = new URL(govbotEntry.manifestPath, origin);
  const recordsFileRes = await page.request.get(new URL(govbotManifest.files.records.path, manifestUrl).toString());
  assert.ok(recordsFileRes.ok());
  assert.equal(recordsFileRes.headers()["access-control-allow-origin"], "*");
  assert.equal(recordsFileRes.headers()["cross-origin-resource-policy"], "cross-origin");
  assert.match(recordsFileRes.headers()["cache-control"] ?? "", /immutable/);
  const recordsBuf = await recordsFileRes.body();
  assert.equal(recordsBuf.byteLength, govbotManifest.files.records.bytes);
  assert.equal(createHash("sha256").update(recordsBuf).digest("hex"), govbotManifest.files.records.sha256);
  const indexFileRes = await page.request.get(new URL(govbotManifest.files.index.path, manifestUrl).toString());
  assert.ok(indexFileRes.ok());
  assert.equal(indexFileRes.headers()["access-control-allow-origin"], "*");
  assert.equal(indexFileRes.headers()["cross-origin-resource-policy"], "cross-origin");
  assert.match(indexFileRes.headers()["cache-control"] ?? "", /immutable/);
  const indexBuf = await indexFileRes.body();
  assert.equal(indexBuf.byteLength, govbotManifest.files.index.bytes);
  assert.equal(createHash("sha256").update(indexBuf).digest("hex"), govbotManifest.files.index.sha256);
  const packRecords = JSON.parse(recordsBuf.toString("utf8"));
  const packIndex = JSON.parse(indexBuf.toString("utf8"));
  assert.equal(packRecords.records.length, packIndex.docCount);
  assert.equal((await page.request.get(new URL("/unlisted-faq.html", origin).href)).status(), 404);
  assert.equal((await page.request.get(new URL("/labs/qa.html", origin).href)).status(), 404);
  for (const oldChat of ["/chat.html", "/chat"]) {
    const redirectRes = await page.request.get(new URL(oldChat, origin).href, { maxRedirects: 0 });
    assert.equal(redirectRes.status(), 301, oldChat);
    assert.equal(new URL(redirectRes.headers().location, origin).pathname, "/", oldChat);
  }
  if (multiSource) {
    const sourceSection = new URL("/data.html#sources", origin).href;
    await expect(page.locator("#sources")).toBeVisible();
    for (const path of ["/sources/index.html", "/sources/faq.html"]) {
      await page.goto(new URL(path, origin).href);
      await expect(page).toHaveURL(sourceSection);
    }
    for (const path of ["/sources/catalog.json", "/sources/org_1500-1.html", "/sources/org_1500-1.json"]) {
      const oldPage = await page.request.get(new URL(path, origin).href);
      assert.equal(oldPage.status(), 404, path);
    }
    const incidentFaq = sources.find((source) => source.url === "https://www.digital.go.jp/press/20261225_01/FAQ");
    assert.ok(incidentFaq, "Expected Digital Agency 2026-12-25 FAQ source");
    assert.ok(entries.filter(({ sourceId }) => sourceId === incidentFaq.id).length >= 10);
  }
  await page.getByRole("link", { name: "窓口一覧・データ", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("窓口一覧・データ");
  const directoryResponse = await page.request.get(new URL("/data/contacts-current.json", origin).href);
  assert.ok(directoryResponse.ok());
  const directory = await directoryResponse.json();
  assert.equal(directory.schemaVersion, 1);
  if (expectedSnapshot) assert.equal(directory.checkedAt, expectedSnapshot);
  assert.equal(directory.source.workbook, govbot.workbook);
  const contactIds = new Set(directory.entries.map(({ id }) => id));
  const govbotContactIds = new Set(directory.entries.filter(({ sourceKind }) => sourceKind !== "municipal-chatbot").map(({ id }) => id));
  assert.equal(contactIds.size, directory.entries.length);
  assert.equal(govbotContactIds.size, directory.entries.length);
  assert.ok(govbotContactIds.size > 0);
  assert.ok(entries.every(({ id }) => !contactIds.has(id)));
  assert.ok(directory.entries.every(({ service, originalText, url }) =>
    service && originalText && new URL(url).pathname.startsWith("/contacts/")));

  if (expanded) {
    const sourcesResponse = await page.request.get(new URL("/data/faq-sources-current.json", origin).href);
    assert.ok(sourcesResponse.ok());
    const registry = await sourcesResponse.json();
    if (expectedSnapshot) assert.equal(registry.checkedAt, expectedSnapshot);
    assert.ok(registry.sources.length >= 3_469);
    assert.equal(new Set(registry.sources.map(({ url }) => url)).size, registry.sources.length);
    const catalogue = await browser.newPage();
    await catalogue.goto(new URL("/data.html", origin).href);
    assert.equal(await catalogue.locator("#source-candidates ul > li > a").count(), registry.sources.length);
    await catalogue.close();
    const pensionSourceIds = new Set(sources.filter(({ publisher }) => publisher === "日本年金機構").map(({ id }) => id));
    assert.ok(entries.some(({ sourceId }) => pensionSourceIds.has(sourceId)) ||
      registry.sources.some((source) => source.publisher === "日本年金機構" && source.questions?.length));
    assert.ok(registry.sources.some((source) => source.publisher === "裁判所" && source.status === "linked" && source.questions?.length));
    const originalPledge = "jp-60b693984049f27dadaa-da97ee90f89c1a583895";
    const labeledPledge = "jp-60b693984049f27dadaa-238ff6ed829832434085";
    const pledges = entries.filter(({ id }) => id === originalPledge || id === labeledPledge);
    if (pledges.length === 1) {
      const [pledge] = pledges;
      const alias = pledge.id === originalPledge ? labeledPledge : originalPledge;
      const response = await page.request.get(new URL(`/${alias}.html`, origin).href, { maxRedirects: 0 });
      assert.equal(response.status(), 301);
      assert.equal(new URL(response.headers().location, origin).pathname, `/${pledge.id}.html`);
    }
    const saved = sources.find(({ snapshotAt }) => snapshotAt);
    if (saved) {
      const { url } = entries.find(({ sourceId }) => sourceId === saved.id);
      const stored = await browser.newPage();
      await stored.goto(new URL(new URL(url).pathname, origin).href);
      await expect(stored.getByText(/取得の保存版/)).toBeVisible();
      await stored.close();
    }
    assert.ok(sources.some((source) => source.url.startsWith("https://shinsei.e-gov.go.jp/")));
    assert.ok(entries.some((entry) => entry.topic === "電子申請" && entry.answer.length > 12));
    assert.ok(directory.directories.some(({ url }) => url === "https://houmukyoku.moj.go.jp/homu/static/kankatsu.html"));
  }

  const archiveResponse = await page.request.get(new URL(`/data/faq-${govbot.date}.json`, origin).href);
  assert.ok(archiveResponse.ok());
  const archive = await archiveResponse.json();
  assert.deepEqual(
    [...entries.filter(({ sourceId }) => sourceId === "govbot").map(({ id }) => id), ...govbotContactIds].sort(),
    archive.entries.map(({ id }) => id).sort(),
  );
  const dcatResponse = await page.request.get(new URL("/catalog-dcat.jsonld", origin).href);
  assert.ok(dcatResponse.ok());
  assert.match(await dcatResponse.text(), /sorane-government-contacts/);

  await page.goto(new URL("/contact-data.html#contacts", origin).href);
  await expect(page).toHaveURL(new URL("/contact-data.html#contacts", origin).href);
  await expect(page.getByRole("heading", { name: "窓口一覧・データ", exact: true })).toBeVisible();
  await expect(page.locator("#contacts > summary")).toHaveText("窓口一覧");
  await expect(page.locator("#municipal-chatbots")).toHaveCount(0);
  for (const removedPath of [
    "/data/municipal-chatbots-current.json",
    "/municipal-chatbots",
    "/contacts/muni-cb-0000000000.html",
  ]) {
    const removedResponse = await page.request.get(new URL(removedPath, origin).href, { maxRedirects: 0 });
    assert.equal(removedResponse.status(), 404, `Expected 404 for ${removedPath}`);
  }
  await page.goto(new URL("/terms.html", origin).href);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("利用規約");
  await expect(page.locator('a[href^="https://www.govbot.go.jp/"]').first()).toBeVisible();
  await page.goto(origin);
  assert.equal(await page.locator("input[type=search]").count(), 1);
  await expect(page.locator(".chat-app .summary-count")).toHaveCount(0);
  await expect(page.locator("#chat-note").getByRole("link", { name: "利用規約" })).toHaveAttribute("href", "/terms.html");
  await expect(page.locator("#chat-log").locator('a[href*="municipal-chatbots"]')).toHaveCount(0);
  await submitChat(page, "横浜市のチャットボット");
  await expect(lastBot(page).locator(".chat-candidate-item, .chat-card").filter({ hasText: "横浜市" }).first()).toBeVisible();
  await expect(lastBot(page).locator('a[href^="https://"]').first()).toBeVisible();
  await submitChat(page, "自治体のチャットボット");
  await expect(lastBot(page).locator('a[href^="https://"]').first()).toBeVisible();
  await page.goto(origin);
  const indexPath = await page.locator("#chat-form").getAttribute("data-index");
  const indexResponse = await page.request.get(new URL(indexPath, origin).href);
  assert.ok(indexResponse.ok());
  const index = await indexResponse.json();
  const muniIndexRecords = index.filter(({ kind, id }) => kind === "contact" && String(id).startsWith("muni-cb-"));
  assert.ok(muniIndexRecords.length >= 100, `Expected >= 100 municipal chatbot records in search index, got ${muniIndexRecords.length}`);
  assert.ok(muniIndexRecords.every(({ url }) => /^https?:\/\//.test(url)));
  assert.deepEqual(
    index.filter(({ kind, id }) => kind === "contact" && !String(id).startsWith("muni-cb-")).map(({ id }) => id).sort(),
    [...contactIds].sort(),
  );
  assert.deepEqual(index.filter(({ kind }) => kind === "faq").map(({ id }) => id).sort(), entries.map(({ id }) => id).sort());
  assert.equal(index.find(({ id }) => id === "D-e-03")?.relatedContactId, "U-15");
  assert.ok(!entries.some(({ id, topic }) => /^MF-[BC]-/i.test(id) && topic === "植物品種の権利と制度（種苗法）"));
  const foodLossUrl = "https://www.maff.go.jp/j/shokusan/recycle/syoku_loss/keihatsu.html";
  const foodLoss = entries.find(({ id }) => id === "MF-B-a-1");
  assert.equal(foodLoss.topic, "食品ロス削減");
  assert.equal(foodLoss.agencyUrl, foodLossUrl);
  assert.equal(foodLoss.sourceRole, "distribution");
  assert.match(foodLoss.answer, /食品ロス削減国民運動のロゴマーク/);
  const restored = await page.request.get(new URL("/mf-b-a-1.html", origin).href, { maxRedirects: 0 });
  assert.equal(restored.status(), 200);
  const restoredHtml = await restored.text();
  assert.match(restoredHtml, /食品ロス削減国民運動のロゴマーク/);
  assert.ok(restoredHtml.includes(foodLossUrl));
  assert.ok(!restoredHtml.includes("種苗法"));
  const plant = entries.find(({ id }) => id === "MF-D-A-a-1");
  assert.equal(plant.agency, "農林水産省");
  assert.equal(plant.sourcePublisher, "総務省");
  assert.equal(plant.sourceRole, "distribution");
  assert.equal(plant.agencyUrl, "https://www.maff.go.jp/j/shokusan/hinshu/");

  await submitChat(page, "03-3580-4111");
  await expect(lastBot(page).locator('a[href="/contacts/p-20.html"]').first()).toBeVisible();
  await expect(lastBot(page).locator('a[href="tel:0335804111"]').first()).toBeVisible();

  await submitChat(page, "年金");
  await expect(lastBot(page).locator(".chat-card, .chat-candidate-item").first()).toBeVisible();
  await submitChat(page, "ねんきんダイヤル");
  await expect(lastBot(page).locator('a[href="/d-e-03.html#answer"]').first()).toBeVisible();
  await expect(lastBot(page).locator('a[href="/contacts/u-15.html"]').first()).toBeVisible();

  await submitChat(page, "法務省 代表電話");
  const ministry = lastBot(page).locator('.chat-candidate-item:has(a[href="/contacts/p-20.html"])').first();
  await expect(ministry.locator('a[href="tel:0335804111"]')).toBeVisible();
  await expect(ministry.locator(".result-contact-details")).toContainText("平日9:30～18:15");
  await ministry.locator('a[href="/contacts/p-20.html"]').click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("法務省代表電話番号");
  await expect(page.locator('a[href="tel:0335804111"]')).toBeVisible();
  await expect(page.getByText("受付時間", { exact: true })).toBeVisible();

  await page.goto(origin);
  await submitChat(page, "teamnite@nite.go.jp");
  const nite = lastBot(page).locator('.chat-candidate-item:has(a[href="/contacts/w-82.html"])');
  await expect(nite).toContainText("teamnite@nite.go.jp");

  await page.goto(new URL("/p-20.html#answer", origin).href);
  await expect(page).toHaveURL(new URL("/contacts/p-20.html#answer", origin).href);
  for (const legacyList of ["/topics/group-44c7d971e9e9-page-2.html", "/contacts/index.html", "/contacts/page-2.html"]) {
    await page.goto(new URL(legacyList, origin).href);
    await expect(page).toHaveURL(new URL("/contact-data.html#contacts", origin).href);
  }
  await page.goto(origin);
  await submitChat(page, "日本企業支援窓口");
  const overseas = lastBot(page).locator('.chat-candidate-item:has(a[href="/contacts/q-2.html"])').first();
  await expect(overseas.locator('a[href="https://www.mofa.go.jp/mofaj/annai/page22_000526.html"]')).toBeVisible();
  await overseas.locator('a[href="/contacts/q-2.html"]').click();
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  await expect(page.locator("main").getByRole("link", { name: "外務省ウェブサイト" })).toBeVisible();

  await page.goto(new URL("/#q=A-b-26", origin).href);
  await expect(lastBot(page).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();

  await page.goto(new URL("/d-e-03.html", origin).href);
  await expect(page.getByRole("link", { name: "窓口情報を見る — ねんきんダイヤル" }))
    .toHaveAttribute("href", "/contacts/u-15.html");

  if (webMcp) {
    await page.goto(origin);
    await expect.poll(() => page.evaluate(async () => {
      const context = document.modelContext;
      return (await context?.getTools() ?? []).filter(({ name }) => name === "search_site").length;
    })).toBe(1);
    const invoke = (input) => page.evaluate(async (input) => {
      const context = document.modelContext;
      const tool = (await context.getTools()).find(({ name }) => name === "search_site");
      if (!tool.annotations.readOnlyHint || !tool.annotations.untrustedContentHint) throw new Error("Unsafe tool annotations");
      const output = await context.executeTool(tool, typeof tool.inputSchema === "string" ? JSON.stringify(input) : input);
      return typeof output === "string" ? JSON.parse(output) : output;
    }, input);
    const result = await invoke({ query: "ねんきんダイヤル", limit: 8 });
    const reviewed = entries.find(({ answerStatus }) => answerStatus === "official-referral");
    if (reviewed) {
      const { results: [answer] } = await invoke({ query: reviewed.id });
      assert.equal(answer.answerStatus, reviewed.answerStatus);
      assert.equal(answer.answerReferralUrl, reviewed.answerReferralUrl);
      assert.equal(answer.sourceUrl, reviewed.sourceUrl);
    }
    assert.ok(result.results.some(({ kind }) => kind === "faq"));
    assert.ok(result.results.some(({ kind }) => kind === "contact"));
    assert.ok(result.results.every(({ sourceUrl }) => new URL(sourceUrl).hostname.endsWith(".go.jp")));
    assert.ok((await invoke({ query: "ねんきんダイヤル", kind: "contact" })).results.every(({ kind }) => kind === "contact"));
    const { results: [office] } = await invoke({ query: "0335804111", kind: "contact", limit: 1 });
    assert.equal(new URL(office.url).pathname, "/contacts/p-20.html");
    assert.ok(office.contact.hours.includes("平日9:30～18:15"));
    assert.ok(office.contact.channels.some(({ kind, number }) => kind === "phone" && number === "0335804111"));
    const paraphrase = "戸籍の写しを取るつもりなのですが、本籍がどこなのか分かりません。自分で確認する手段は何がありますか？";
    const expectedPath = "/mj-g-f-1.html";
    const related = await invoke({ query: paraphrase, limit: 5 });
    assert.equal(related.results.find(({ url }) => new URL(url).pathname === expectedPath)?.match, "related");
    const exact = await invoke({ query: "MJ-G-f-1", limit: 1 });
    assert.equal(new URL(exact.results[0].url).pathname, expectedPath);
    assert.equal(exact.results[0].match, undefined);
    if (expanded) {
      const directoryRes = await invoke({ query: "登記管轄一覧表", kind: "contact" });
      assert.ok(directoryRes.results.some(({ kind, url }) =>
        kind === "directory" && url === "https://houmukyoku.moj.go.jp/homu/static/kankatsu.html"));
      const egovRes = await invoke({ query: "指定可能な文字", kind: "faq", limit: 8 });
      assert.ok(egovRes.results.some(({ sourceUrl }) => sourceUrl.startsWith("https://shinsei.e-gov.go.jp/")));
    }
    assert.deepEqual(await invoke({ query: "えふぃいがかがけぜ", limit: 2 }), { count: 0, results: [] });
    await assert.rejects(invoke({ query: "年金", limit: 21 }));
    const foodLossResults = await invoke({ query: "ろすのん", limit: 5 });
    assert.equal(foodLossResults.results[0].url, new URL("/mf-b-a-1.html", origin).href);
    assert.equal(foodLossResults.results[0].agency, "農林水産省");
    assert.equal(foodLossResults.results[0].agencyUrl, foodLossUrl);
    assert.match(foodLossResults.results[0].text, /食品ロス削減国民運動のロゴマーク/);
    assert.ok(foodLossResults.results.every(({ detail }) => !detail.includes("種苗法")));
    const foodLossGuide = await invoke({ query: "ろすのん", kind: "source" });
    assert.ok(foodLossGuide.results.some(({ kind, sourcePublisher, url }) =>
      kind === "source" && sourcePublisher === "農林水産省" && url === foodLossUrl));
    const [plantResult] = (await invoke({ query: "MF-D-A-a-1", limit: 1 })).results;
    assert.equal(plantResult.agency, plant.agency);
    assert.equal(plantResult.agencyUrl, plant.agencyUrl);
    assert.equal(plantResult.sourceRole, "distribution");
  }

  const failedRelatedCtx = await browser.newContext({ locale: "ja-JP", serviceWorkers: "block" });
  const failedRelated = await failedRelatedCtx.newPage();
  await failedRelated.route("**/api/search", (route) => route.abort());
  await failedRelated.route("**/data/related-*.json", (route) => route.abort());
  await failedRelated.goto(origin);
  await submitChat(failedRelated, "えふぃいがかがけぜ");
  await expect(lastBot(failedRelated).locator(".chat-status")).toContainText("見つかりませんでした");
  await submitChat(failedRelated, "MJ-G-f-1");
  await expect(lastBot(failedRelated).locator("a[href='/mj-g-f-1.html#answer']").first()).toBeVisible();
  await failedRelatedCtx.close();

  assert.deepEqual(errors, []);

  const mobileCtx = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobile = await mobileCtx.newPage();
  await mobile.goto(origin);
  if (process.env.FAQ_SCREENSHOT) await mobile.screenshot({ path: process.env.FAQ_SCREENSHOT });
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const textSize = mobile.getByLabel("文字サイズ");
  const normalSize = await mobile.locator("html").evaluate((html) => parseFloat(getComputedStyle(html).fontSize));
  await textSize.selectOption("extra-large");
  await expect.poll(() => mobile.locator("html").evaluate((html) => parseFloat(getComputedStyle(html).fontSize)))
    .toBe(normalSize * 1.5);
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await submitChat(mobile, "児童手当 引っ越し");
  await expect(lastBot(mobile).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();
  await lastBot(mobile).locator("a[href='/a-b-26.html#answer']").first().click();
  await expect(textSize).toHaveValue("extra-large");
  await expect(mobile.locator("html")).toHaveAttribute("data-text-size", "extra-large");
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await textSize.selectOption("normal");
  await mobileCtx.close();

  const noScriptCtx = await browser.newContext({ locale: "ja-JP", javaScriptEnabled: false });
  const noScript = await noScriptCtx.newPage();
  await noScript.goto(origin);
  await expect(noScript.getByLabel("文字サイズ")).toBeHidden();
  await expect(noScript.locator(".chat-noscript")).toBeVisible();
  await noScript.getByRole("link", { name: "分野別のFAQ" }).click();
  await expect(noScript).toHaveURL(new URL("/data.html#breakdown", origin).href);
  await noScript.getByRole("link", { name: /子育て/ }).first().click();
  await expect(noScript.getByRole("heading", { level: 1 })).toHaveText("子育て");
  await noScript.goto(new URL("/contact-data.html#contacts", origin).href);
  await expect(noScript).toHaveURL(new URL("/contact-data.html#contacts", origin).href);
  const disclosure = noScript.locator("details#contacts");
  const officialLinks = disclosure.locator(".official-contact-list a");
  await expect(officialLinks).toHaveCount(directory.directories?.length ?? 0);
  await expect(disclosure.locator(".contact-list li:visible")).toHaveCount(0);
  await disclosure.locator("summary").click();
  await expect(disclosure.getByRole("link", { name: "ねんきんダイヤル", exact: true })).toBeVisible();
  await expect(disclosure.getByRole("link", { name: "日本企業支援窓口", exact: true })).toBeVisible();
  await expect(disclosure.locator(".contact-list li")).toHaveCount(govbotContactIds.size);
  if (directory.directories?.length) {
    await expect(officialLinks.first()).toBeVisible();
    assert.deepEqual(await officialLinks.evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
      directory.directories.map(({ url }) => url));
  }
  await noScriptCtx.close();

  await jaContext.close();
  await checkVoiceInput(origin);
  await checkChatView(origin, index);
  await checkMultilingualChat(origin, index);
  assert.deepEqual(errors, []);
  console.log("FAQ smoke checks passed for " + origin);
} finally {
  await browser.close();
}

async function checkVoiceInput(origin) {
  const voiceCtx = await browser.newContext({ locale: "ja-JP" });
  const page = await voiceCtx.newPage();
  await page.addInitScript(() => {
    let installed = false;
    class Recognition {
      static async available({ langs, processLocally }) {
        if (langs[0] !== "ja-JP" || !processLocally) throw new Error("Use local Japanese speech recognition");
        return installed ? "available" : "downloadable";
      }
      static async install({ langs, processLocally }) {
        if (langs[0] !== "ja-JP" || !processLocally || !navigator.userActivation.isActive) {
          throw new Error("User-initiated Japanese language pack installation required");
        }
        return installed = true;
      }
      get processLocally() { return this.local; }
      set processLocally(value) { this.local = value; }
      start() {
        if (!installed || !this.local || this.lang !== "ja-JP") throw new Error("Recognition must stay on device");
        globalThis.testRecognition = this;
      }
      stop() { this.onend(); }
      abort() { this.aborted = true; this.onend(); }
    }
    globalThis.SpeechRecognition = Recognition;
    globalThis.testSpeech = { spoken: [], cancels: 0, last: null };
    globalThis.SpeechSynthesisUtterance = class {
      constructor(text) {
        this.text = text;
        this.lang = "";
        this.onend = null;
        this.onerror = null;
      }
    };
    Object.defineProperty(globalThis, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [{ name: "Test JA", lang: "ja-JP", localService: true }],
        speak(u) {
          globalThis.testSpeech.spoken.push({ text: u.text, lang: u.lang });
          globalThis.testSpeech.last = u;
        },
        cancel() {
          globalThis.testSpeech.cancels += 1;
        },
      },
    });
  });

  for (const path of ["/", "/index.html", "/a-b-26.html"]) {
    const url = new URL(path, origin).href;
    const response = await page.request.get(url);
    assert.ok(response.ok());
    const policy = response.headers()["permissions-policy"];
    const speechPage = path !== "/a-b-26.html";
    assert.match(policy, speechPage ? /microphone=\(self\)/ : /microphone=\(\)/);
    if (speechPage) {
      assert.match(policy, /on-device-speech-recognition=\(self\)/);
      assert.doesNotMatch(policy, /microphone=\(\)/);
    }
  }

  await page.goto(origin);
  const button = page.locator(".chat-voice-btn");
  const ttsToggle = page.locator("#chat-tts-toggle");
  const submit = page.locator(".chat-submit-btn");
  const status = page.locator("#voice-status");
  const query = page.getByLabel("ご質問を入力してください");
  const requests = [];
  page.on("request", (request) => {
    if (request.method() === "POST") requests.push(request.url());
  });
  await expect(button).toBeVisible();
  await expect(ttsToggle).toBeVisible();
  await expect(ttsToggle).toHaveAttribute("aria-pressed", "false");
  await expect(button).toHaveAccessibleName("音声で入力");
  await expect(submit).toBeHidden();
  await button.click();
  await expect(button).toHaveAccessibleName("日本語の音声入力を準備");
  await button.click();
  await expect(button).toHaveAccessibleName("音声で入力");
  await button.click();
  await expect(button).toHaveAccessibleName("音声入力を終了");
  await expect(button).toHaveAttribute("data-voice-state", "recording");
  await page.evaluate(() => {
    globalThis.testRecognition.onresult({ results: [Object.assign([{ transcript: "児童手当 引っ越し" }], { isFinal: true })] });
  });
  await expect(query).toHaveValue("児童手当 引っ越し");
  await expect(submit).toBeVisible();
  assert.deepEqual(requests, []);

  await page.evaluate(() => {
    globalThis.testRecognition.onend();
  });
  await expect(submit).toBeHidden();
  await expect(status).toContainText("音声で送信しました。");
  await expect(lastBot(page).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => globalThis.testSpeech.spoken.length)).toBeGreaterThan(0);
  const spokenTexts = await page.evaluate(() => globalThis.testSpeech.spoken.map((item) => item.text).join(" "));
  assert.ok(!spokenTexts.includes("https://"), `Expected spoken text without raw URLs, got: ${spokenTexts}`);

  const speakBtn = lastBot(page).locator(".chat-speak-btn").first();
  await expect(speakBtn).toBeVisible();
  await expect(speakBtn).toHaveAttribute("aria-pressed", "true");
  await speakBtn.click();
  await expect(speakBtn).toHaveAttribute("aria-pressed", "false");

  await ttsToggle.click();
  await expect(ttsToggle).toHaveAttribute("aria-pressed", "true");
  await speakBtn.click();
  await expect(speakBtn).toHaveAttribute("aria-pressed", "true");
  const cancelsBeforeMic = await page.evaluate(() => globalThis.testSpeech.cancels);
  await button.click();
  await expect.poll(() => page.evaluate(() => globalThis.testSpeech.cancels)).toBeGreaterThan(cancelsBeforeMic);
  await expect(speakBtn).toHaveAttribute("aria-pressed", "false");

  await ttsToggle.click();
  await expect(ttsToggle).toHaveAttribute("aria-pressed", "false");

  const requestsBeforePii = requests.length;
  await page.evaluate(() => {
    const recognition = globalThis.testRecognition;
    recognition.onresult({ results: [Object.assign([{ transcript: "マイナンバー 1234-5678-9012" }], { isFinal: true })] });
    recognition.onend();
  });
  await expect(page.locator("#chat-pii-warning")).toBeVisible();
  assert.equal(requests.length, requestsBeforePii);
  await query.fill("");

  await button.click();
  await query.fill("手入力");
  await page.evaluate(() => {
    const recognition = globalThis.testRecognition;
    if (!recognition.aborted) throw new Error("Typing should cancel recognition");
    recognition.onresult({ results: [Object.assign([{ transcript: "遅れて届いた結果" }], { isFinal: true })] });
  });
  await expect(query).toHaveValue("手入力");

  await button.click();
  await page.evaluate(() => globalThis.testRecognition.onerror({ error: "not-allowed" }));
  await expect(button).toHaveAccessibleName("音声で入力");
  await expect(status).toContainText("マイクの使用が許可されていません");
  await expect(query).toHaveValue("手入力");
  await voiceCtx.close();

  const unsupportedCtx = await browser.newContext({ locale: "ja-JP" });
  const unsupported = await unsupportedCtx.newPage();
  await unsupported.addInitScript(() => {
    globalThis.SpeechRecognition = class {
      start() { throw new Error("Remote recognition must not start"); }
    };
  });
  await unsupported.goto(origin);
  await expect(unsupported.locator(".chat-voice-btn")).toBeHidden();
  await expect(unsupported.getByLabel("ご質問を入力してください")).toBeVisible();
  await unsupportedCtx.close();
}

async function checkChatView(origin, index) {
  const jaCtx = await browser.newContext({ locale: "ja-JP" });
  const page = await jaCtx.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => { delete globalThis.LanguageModel; });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("行政相談チャット");
  await expect(page.locator("#chat-settings-toggle")).toHaveCount(0);
  await expect(page.locator("#chat-settings")).toHaveCount(0);
  await expect(page.locator("#chat-ai-banner")).toBeHidden();
  await expect(page.locator("#chat-log .chat-choice", { hasText: "子育て" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "相談窓口を探す" })).toHaveCount(0);

  await page.locator("#chat-log .chat-choice", { hasText: "子育て" }).first().click();
  await expect(page.locator("#chat-log .chat-msg--user").last()).toHaveText("子育て");
  const sampleChoice = lastBot(page).locator("button.chat-choice").first();
  await expect(sampleChoice).toBeVisible();
  const sampleId = await sampleChoice.getAttribute("data-faq-id");
  const sampleQuestion = (await sampleChoice.textContent()).trim();
  await sampleChoice.click();
  const sampleEntry = index.find((item) => item.kind === "faq" && (sampleId ? item.id === sampleId : item.question === sampleQuestion));
  assert.ok(sampleEntry, "Clicked sample FAQ should exist in search index");
  await expect(page.locator("#chat-log blockquote.chat-quote").last()).toHaveText(sampleEntry.answer);

  // Strict mode runs automatically when Web Prompt API is unavailable
  const expectedAb26 = index.find(({ id }) => id === "A-b-26").answer;
  await submitChat(page, "引っ越すけど子ども手当はどうなる？", { viaButton: true });
  await expect(lastBot(page).locator("blockquote.chat-quote")).toHaveText(expectedAb26);
  await expect(lastBot(page).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();

  await submitChat(page, "D-e-03");
  await expect(lastBot(page).locator(".chat-contacts-wrap a[href='/contacts/u-15.html']").first()).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "chat UI should fit 390px viewport");
  assert.deepEqual(pageErrors, []);
  await jaCtx.close();

  const aiCtx = await browser.newContext({ locale: "ja-JP" });
  const aiChat = await aiCtx.newPage();
  const aiErrors = [];
  aiChat.on("pageerror", (error) => aiErrors.push(error.message));
  const semanticFixtures = [
    index.find(({ id }) => id === "A-b-27"),
    index.find(({ id }) => id === "A-b-1"),
    ...index.filter(({ kind, id }) => kind === "faq" && id !== "A-b-26" && id !== "A-b-27" && id !== "A-b-1"),
  ]
    .filter(Boolean)
    .slice(0, 2)
    .map(({ kind, question, answer, detail, url, contact, sourceUrl, sourceRole, sourcePublisher, agency, agencyUrl, answerStatus, answerReferralUrl, relatedContactId }) => ({
      kind,
      question,
      answer: String(answer ?? "").slice(0, 1800),
      detail,
      url,
      contact,
      sourceUrl,
      related: true,
      sourceRole,
      sourcePublisher,
      agency,
      agencyUrl,
      answerStatus,
      answerReferralUrl,
      ...(relatedContactId ? { relatedContactId } : {}),
    }));
  await aiChat.route("**/api/search", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ retrieval: "semantic", results: semanticFixtures }),
      });
      return;
    }
    await route.continue();
  });
  await aiChat.addInitScript(() => {
    let prepared = false;
    globalThis.LanguageModel = {
      availability: async () => (prepared ? "available" : "downloadable"),
      create: async (options) => {
        if (!prepared && !navigator.userActivation.isActive) throw new Error("User activation needed");
        prepared = true;
        const makeSession = () => ({
          destroy() {},
          async clone() {
            return makeSession();
          },
          async prompt() {
            return JSON.stringify({ query: "", keywords: [] });
          },
          async *promptStreaming(input) {
            if (!input.includes("<sources>") || options.expectedOutputs[0].languages[0] !== "ja") {
              throw new Error("Expected Japanese grounded summary prompt");
            }
            yield "転入先の市区町村で";
            yield "15日以内に手続きが必要です [1]。";
          },
        });
        return makeSession();
      },
    };
  });
  await aiChat.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(aiChat.locator("#chat-settings-toggle")).toHaveCount(0);
  await expect(aiChat.locator("#chat-ai-banner")).toBeVisible();
  await aiChat.getByRole("button", { name: "端末内AIを準備する" }).click();
  await expect(aiChat.locator("#chat-ai-banner")).toBeHidden();

  // Summary mode runs automatically once Web Prompt API is available
  await submitChat(aiChat, "引っ越すけど子ども手当はどうなる？");
  await expect(aiChat.locator("#chat-log .chat-meta").last()).toContainText("セマンティック検索");
  await expect(aiChat.locator("#chat-log .chat-meta").last()).toContainText("要約");
  await expect(aiChat.locator("#chat-log .chat-summary").last()).toContainText("15日以内に手続きが必要です [1]。");
  await expect(aiChat.locator("#chat-log .chat-summary").last()).not.toHaveAttribute("data-streaming", "true");
  await expect(aiChat.locator("#chat-log .chat-summary").last()).not.toHaveAttribute("aria-busy", "true");
  await expect(aiChat.locator("#chat-log .chat-thinking")).toHaveCount(0);
  await expect(aiChat.locator("#chat-log .chat-status-row").last()).toBeHidden();
  await expect(aiChat.locator("#chat-log .chat-citations a[href='/a-b-26.html#answer']").last()).toBeVisible();
  await expect(aiChat.getByRole("button", { name: "原文で確認" })).toHaveCount(0);

  await aiChat.getByRole("button", { name: "はじめから" }).click();
  await expect(aiChat.locator("#chat-log .chat-msg")).toHaveCount(1);
  await expect(aiChat.locator("#chat-log .chat-choice", { hasText: "子育て" }).first()).toBeVisible();
  assert.deepEqual(aiErrors, []);
  await aiCtx.close();
}

async function checkMultilingualChat(origin, index) {
  const expectedAb26 = index.find(({ id }) => id === "A-b-26").answer;

  // Case 1: Web Prompt API available in en-US browser locale (English -> Japanese re-search -> English summary)
  const llmCtx = await browser.newContext({ locale: "en-US" });
  const llmPage = await llmCtx.newPage();
  const llmErrors = [];
  llmPage.on("pageerror", (error) => llmErrors.push(error.message));
  await llmPage.addInitScript(() => {
    globalThis.LanguageModel = {
      availability: async () => "available",
      create: async (options) => {
        const outLang = options?.expectedOutputs?.[0]?.languages?.[0];
        const makeSession = () => ({
          destroy() {},
          async clone() {
            return makeSession();
          },
          async prompt(_input, { responseConstraint } = {}) {
            if (responseConstraint?.required?.[0] === "query") {
              return JSON.stringify({ query: "児童手当 転居", keywords: ["児童手当", "転居"] });
            }
            return JSON.stringify({ source: 0 });
          },
          async *promptStreaming(input) {
            if (outLang !== "en" || !input.includes("Answer concisely in English")) {
              throw new Error(`Expected English summary output, got ${outLang}`);
            }
            yield "Please apply at your new municipality ";
            yield "within 15 days after moving [1].";
          },
        });
        return makeSession();
      },
    };
  });
  await llmPage.goto(origin, { waitUntil: "domcontentloaded" });
  await submitChat(llmPage, "How do I apply for child allowance after moving?");
  await expect(lastBot(llmPage).locator(".chat-expanded")).toContainText("児童手当 転居");
  await expect(lastBot(llmPage).locator(".chat-summary[lang='en']")).toContainText("within 15 days after moving [1].");
  await expect(lastBot(llmPage).locator(".chat-citations a[href='/a-b-26.html#answer']")).toBeVisible();
  assert.deepEqual(llmErrors, []);
  await llmCtx.close();

  // Case 2: Strict mode (no Web Prompt API) with Translator API in en-US locale
  const trCtx = await browser.newContext({ locale: "en-US" });
  const trPage = await trCtx.newPage();
  const trErrors = [];
  trPage.on("pageerror", (error) => trErrors.push(error.message));
  await trPage.addInitScript(() => {
    delete globalThis.LanguageModel;
    globalThis.Translator = {
      availability: async ({ sourceLanguage, targetLanguage }) => {
        if ((sourceLanguage === "en" && targetLanguage === "ja") || (sourceLanguage === "ja" && targetLanguage === "en")) {
          return "available";
        }
        return "unavailable";
      },
      create: async ({ sourceLanguage, targetLanguage }) => ({
        destroy() {},
        async translate(text) {
          if (sourceLanguage === "en" && targetLanguage === "ja") return "児童手当 転居";
          if (sourceLanguage === "ja" && targetLanguage === "en") return `Translated: ${text.slice(0, 40)}`;
          return text;
        },
      }),
    };
  });
  await trPage.goto(origin, { waitUntil: "domcontentloaded" });
  await submitChat(trPage, "child allowance moving");
  await expect(lastBot(trPage).locator(".chat-expanded")).toContainText("児童手当 転居");
  await expect(lastBot(trPage).locator(".chat-translation[lang^='en']")).toContainText("Translated:");
  await expect(lastBot(trPage).locator("blockquote.chat-quote")).toHaveText(expectedAb26);
  await expect(lastBot(trPage).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();
  assert.deepEqual(trErrors, []);
  await trCtx.close();

  // Case 3: iOS Safari / Firefox fallback (neither LanguageModel nor Translator API) routes non-Japanese query to /api/search
  const ab26Record = index.find(({ id }) => id === "A-b-26");
  const safariCtx = await browser.newContext({ locale: "en-US" });
  const safariPage = await safariCtx.newPage();
  const safariErrors = [];
  safariPage.on("pageerror", (error) => safariErrors.push(error.message));
  let crossLingualRequests = 0;
  await safariPage.route("**/api/search", async (route) => {
    if (route.request().method() === "POST") {
      crossLingualRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          retrieval: "semantic",
          results: [{
            kind: ab26Record.kind,
            question: ab26Record.question,
            answer: ab26Record.answer,
            detail: ab26Record.detail,
            url: ab26Record.url,
            sourceUrl: ab26Record.sourceUrl,
            related: true,
            sourceRole: ab26Record.sourceRole,
            sourcePublisher: ab26Record.sourcePublisher,
          }],
        }),
      });
      return;
    }
    await route.continue();
  });
  await safariPage.addInitScript(() => {
    delete globalThis.LanguageModel;
    delete globalThis.Translator;
    delete globalThis.LanguageDetector;
  });
  await safariPage.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(safariPage.locator("#chat-note")).toContainText("Do not enter personal information");
  await submitChat(safariPage, "child allowance after moving");
  await expect(lastBot(safariPage).locator("blockquote.chat-quote")).toHaveText(expectedAb26);
  await expect(lastBot(safariPage).locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();
  assert.ok(crossLingualRequests >= 1, "expected English query to reach /api/search");
  assert.deepEqual(safariErrors, []);
  await safariCtx.close();

  // Case 4: PII input guard blocks submission before /api/search and clears when removed
  const guardCtx = await browser.newContext({ locale: "ja-JP" });
  const guardPage = await guardCtx.newPage();
  const guardErrors = [];
  guardPage.on("pageerror", (error) => guardErrors.push(error.message));
  let piiPostCount = 0;
  guardPage.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/search") {
      piiPostCount += 1;
    }
  });
  await guardPage.addInitScript(() => { delete globalThis.LanguageModel; });
  await guardPage.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(guardPage.locator("#chat-note")).toContainText("個人情報は入力しないでください");
  const guardInput = guardPage.locator("#chat-input");
  await guardInput.fill("マイナンバー 1234-5678-9012 について");
  await guardInput.press("Enter");
  await expect(guardPage.locator("#chat-pii-warning")).toBeVisible();
  await expect(guardPage.locator("#chat-pii-warning")).toContainText("マイナンバー");
  await expect(guardInput).toHaveAttribute("aria-invalid", "true");
  await expect(guardInput).toHaveValue("マイナンバー 1234-5678-9012 について");
  assert.equal(piiPostCount, 0, "PII input must not be sent to /api/search");
  await guardInput.fill("マイナンバーについて");
  await expect(guardPage.locator("#chat-pii-warning")).toBeHidden();
  await expect(guardInput).not.toHaveAttribute("aria-invalid", "true");
  assert.deepEqual(guardErrors, []);
  await guardCtx.close();

  // Case 5: Summary grounding guard catches hallucinated deadline and falls back to verbatim quote
  const hallCtx = await browser.newContext({ locale: "ja-JP" });
  const hallPage = await hallCtx.newPage();
  const hallErrors = [];
  hallPage.on("pageerror", (error) => hallErrors.push(error.message));
  await hallPage.route("**/api/search", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          retrieval: "semantic",
          results: [{
            kind: ab26Record.kind,
            question: ab26Record.question,
            answer: ab26Record.answer,
            detail: ab26Record.detail,
            url: ab26Record.url,
            sourceUrl: ab26Record.sourceUrl,
            related: true,
            sourceRole: ab26Record.sourceRole,
            sourcePublisher: ab26Record.sourcePublisher,
          }],
        }),
      });
      return;
    }
    await route.continue();
  });
  await hallPage.addInitScript(() => {
    globalThis.LanguageModel = {
      availability: async () => "available",
      create: async () => {
        const makeSession = () => ({
          destroy() {},
          async clone() {
            return makeSession();
          },
          async prompt() {
            return JSON.stringify({ query: "", keywords: [] });
          },
          async *promptStreaming() {
            yield "90日以内に手続きが必要です [1]。";
          },
        });
        return makeSession();
      },
    };
  });
  await hallPage.goto(origin, { waitUntil: "domcontentloaded" });
  await submitChat(hallPage, "引っ越すけど子ども手当はどうなる？");
  await expect(lastBot(hallPage).locator(".chat-guard-note")).toBeVisible();
  await expect(lastBot(hallPage).locator(".chat-summary")).toHaveCount(0);
  await expect(lastBot(hallPage).locator("blockquote.chat-quote")).toHaveText(expectedAb26);
  assert.deepEqual(hallErrors, []);
  await hallCtx.close();

  // Case 6: Quote card hides source metadata line (Govbot-aligned) and broad multi-topic query renders clarification chips
  const m2aCtx = await browser.newContext({ locale: "ja-JP" });
  const m2aPage = await m2aCtx.newPage();
  const m2aErrors = [];
  m2aPage.on("pageerror", (error) => m2aErrors.push(error.message));
  await m2aPage.addInitScript(() => { delete globalThis.LanguageModel; });
  await m2aPage.goto(origin, { waitUntil: "domcontentloaded" });
  await submitChat(m2aPage, "A-b-26");
  await expect(lastBot(m2aPage).locator("blockquote.chat-quote")).toBeVisible();
  await expect(lastBot(m2aPage).locator(".chat-card-meta")).toHaveCount(0);
  await submitChat(m2aPage, "申請");
  const clarify = lastBot(m2aPage).locator(".chat-clarify");
  await expect(clarify).toBeVisible();
  await expect(lastBot(m2aPage).locator(".chat-candidate-meta")).toHaveCount(0);
  const chipCount = await clarify.locator(".chat-clarify-chip").count();
  assert.ok(chipCount >= 2, `Expected >= 2 clarification chips for broad query "申請", got ${chipCount}`);
  await clarify.locator(".chat-clarify-chip").first().click();
  await expect(lastBot(m2aPage).locator(".chat-card, .chat-candidate-list").first()).toBeVisible();
  assert.deepEqual(m2aErrors, []);
  await m2aCtx.close();
}



