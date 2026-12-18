import assert from "node:assert/strict";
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

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(page.getByRole("link", { name: "AIでFAQを探す（実験）" })).toHaveCount(0);
  await expect(page.locator(".data-callout p")).toHaveText(multiSource
    ? /公式出典からFAQを収録/ : /総務省 Govbot の.+版を収録/);
  if (expectedSnapshot) await expect(page.locator(".hero .summary-count")).toHaveAttribute("data-checked-at", expectedSnapshot);
  const cloud = page.locator(".topic-cloud");
  const renderedCounts = await cloud.locator(".topic-card").evaluateAll((links) => links.map((link) => ({
    topic: link.querySelector(".topic-name").textContent,
    count: Number(link.querySelector(".topic-count").textContent.replace(/[^0-9]/g, "")),
    size: parseFloat(getComputedStyle(link.querySelector(".topic-name")).fontSize),
  })));
  const orderedCounts = [...renderedCounts].sort((a, b) => b.count - a.count);
  assert.ok(orderedCounts[0].size > orderedCounts.at(-1).size);
  assert.ok(orderedCounts.every((entry, i) => i === 0 || entry.size <= orderedCounts[i - 1].size));
  const faqCount = orderedCounts.reduce((total, entry) => total + entry.count, 0);
  assert.ok(faqCount > 0);
  const bars = await page.locator(".coverage meter").evaluateAll((meters) => meters.map((meter) => [meter.value, meter.max]));
  assert.deepEqual(bars, orderedCounts.slice(0, 5).map(({ count }) => [count, orderedCounts[0].count]));
  await expect(page.locator(".sample-grid .question-card")).toHaveCount(3);
  await page.getByRole("link", { name: /高額療養費制度とは何ですか。/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("高額療養費制度とは何ですか。");
  await page.goto(origin);
  await expect(page.getByLabel("FAQ・窓口を検索")).toBeVisible();
  const query = page.getByLabel("FAQ・窓口を検索");
  for (const term of ["児童手当 引っ越し", "児童手当 引越し", "児童手当 転居", "A-b-26"]) {
    await query.fill(term);
    await query.press("Enter");
    await expect(page.locator("#hits > li > a").first()).toHaveAttribute("href", "/a-b-26.html");
  }
  assert.equal(new URL(page.url()).search, "", "search terms stay in the fragment");
  await page.locator("#hits > li > a").first().click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("他の市区町村へ転居");
  await expect(page.locator(".faq-answer")).toContainText("A-b-26");
  await expect(page.locator(".faq-answer").getByText("総務省 Govbot FAQ", { exact: false })).toBeVisible();
  await page.getByRole("link", { name: "子育ての質問一覧" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("子育て");
  await expect(page.locator(".topic-items li")).toHaveCount(40);
  await page.getByRole("link", { name: "次のページ" }).click();
  await expect(page.locator(".topic-items")).toHaveAttribute("start", "41");

  await page.goto(origin);
  await query.fill("マイナンバーカード 暗証番号");
  await query.press("Enter");
  await expect(page.locator("#hits > li > a").first()).toHaveAttribute("href", "/b-b-48.html");
  await expect(page.locator("#hits > li > a")).toHaveCount(12);
  await page.getByRole("button", { name: "次の結果を表示" }).click();
  await expect(page.locator("#hits > li > a")).toHaveCount(24);
  await expect(page.locator("#hits > li > a").nth(12)).toBeFocused();

  if (multiSource) {
    await query.fill("教科書 海外赴任");
    await query.press("Enter");
    const textbook = page.locator("#hits li").filter({ hasText: "文部科学省" }).filter({ hasText: "海外赴任" });
    await expect(textbook.first()).toBeVisible();
    await textbook.first().locator("a").click();
    await expect(page.locator(".faq-answer").getByRole("link", { name: /文部科学省.+教科書/ })).toHaveAttribute(
      "href", "https://www.mext.go.jp/a_menu/shotou/kyoukasho/010301.htm#10");
    await page.goto(origin);
    await query.fill("公金受取口座 金融機関");
    await query.press("Enter");
    await expect(page.locator("#hits li").filter({ hasText: "デジタル庁" }).first()).toBeVisible();
  }

  await page.getByRole("link", { name: "FAQデータ", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("FAQデータ");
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
  assert.equal(countsByTopic.size, orderedCounts.length);
  for (const { topic, count } of orderedCounts) assert.equal(count, countsByTopic.get(topic));
  await expect(page.locator(".breakdown-table tbody tr")).toHaveCount(countsByTopic.size);
  await expect(page.locator(".breakdown-table tfoot")).toContainText(faqCount.toLocaleString("ja-JP") + "件");
  await expect(page.locator(".breakdown-table tbody tr").first()).toContainText("警察関係");
  const csvResponse = await page.request.get(new URL(csv, origin).toString());
  assert.ok(csvResponse.ok());
  assert.match(await csvResponse.text(), /^ID,第一階層,問い,回答,回答ページ/);
  const pack = await page.request.get(new URL("/okf/units/childcare.okfc", origin).toString());
  assert.ok(pack.ok());
  assert.equal((await pack.body()).subarray(0, 15).toString(), "SQLite format 3");
  assert.equal((await page.request.get(new URL("/unlisted-faq.html", origin).toString())).status(), 404);
  if (multiSource) {
    const sourceSection = new URL("/data.html#sources", origin).href;
    await page.getByRole("link", { name: "FAQの出典", exact: true }).click();
    await expect(page).toHaveURL(sourceSection);
    for (const path of ["/sources/index.html", "/sources/faq.html"]) {
      await page.goto(new URL(path, origin).href);
      await expect(page).toHaveURL(sourceSection);
    }
    for (const path of ["/sources/catalog.json", "/sources/org_1500-1.html", "/sources/org_1500-1.json"]) {
      const oldPage = await page.request.get(new URL(path, origin).href);
      assert.equal(oldPage.status(), 404, path);
    }
  }
  await page.getByRole("link", { name: "窓口データ", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("窓口データ");
  const directoryResponse = await page.request.get(new URL("/data/contacts-current.json", origin).href);
  assert.ok(directoryResponse.ok());
  const directory = await directoryResponse.json();
  assert.equal(directory.schemaVersion, 1);
  if (expectedSnapshot) assert.equal(directory.checkedAt, expectedSnapshot);
  assert.equal(directory.source.workbook, govbot.workbook);
  const contactIds = new Set(directory.entries.map(({ id }) => id));
  assert.equal(contactIds.size, directory.entries.length);
  assert.ok(contactIds.size > 0);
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
    [...entries.filter(({ sourceId }) => sourceId === "govbot").map(({ id }) => id), ...contactIds].sort(),
    archive.entries.map(({ id }) => id).sort(),
  );
  const dcatResponse = await page.request.get(new URL("/catalog-dcat.jsonld", origin).href);
  assert.ok(dcatResponse.ok());
  assert.match(await dcatResponse.text(), /sorane-government-contacts/);

  await page.goto(new URL("/#contacts", origin).href);
  await expect(page).toHaveURL(new URL("/#contacts", origin).href);
  await expect(page.getByRole("heading", { name: "窓口一覧", exact: true })).toHaveCount(0);
  await expect(page.locator("main > :last-child")).toHaveAttribute("id", "contacts");
  await expect(page.locator("#contacts > summary")).toHaveText("窓口一覧");
  assert.equal(await page.locator("input[type=search]").count(), 1);
  await expect(page.locator(".hero .summary-count")).toContainText(`${contactIds.size.toLocaleString("ja-JP")}件の窓口`);
  const indexPath = await page.locator("#faq-search").getAttribute("data-index");
  const indexResponse = await page.request.get(new URL(indexPath, origin).href);
  assert.ok(indexResponse.ok());
  const index = await indexResponse.json();
  assert.deepEqual(index.filter(({ kind }) => kind === "contact").map(({ id }) => id).sort(), [...contactIds].sort());
  assert.deepEqual(index.filter(({ kind }) => kind === "faq").map(({ id }) => id).sort(), entries.map(({ id }) => id).sort());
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

  await query.fill("03-3580-4111");
  const contactRouting = page.getByRole("button", { name: "問い合わせ先を探す" });
  await contactRouting.click();
  await expect(page.locator("#results-heading")).toHaveText("問い合わせ先の候補");
  await expect(page.locator("#hits > li > a").first()).toHaveAttribute("href", "/contacts/p-20.html");
  await expect(page.locator('#hits a[href="tel:0335804111"]')).toBeVisible();
  await page.reload();
  await expect(page.locator("#results-heading")).toHaveText("問い合わせ先の候補");
  await expect(page.locator('#hits a[href="tel:0335804111"]')).toBeVisible();
  await query.fill("区役所の住民票担当の電話番号を教えて");
  await contactRouting.click();
  await expect(page.locator("#search-status")).toContainText("案内できる窓口が見つかりませんでした");
  await expect(page.getByRole("link", { name: "窓口一覧を見る" })).toBeVisible();

  await query.fill("年金");
  await query.press("Enter");
  await expect(page.locator("#results-heading")).toHaveText("検索結果");
  await expect(page.locator('#hits li[data-kind="contact"]').first()).toBeVisible();
  await expect(page.locator('#hits li[data-kind="faq"]').first()).toBeVisible();
  await query.fill("ねんきんダイヤル");
  await query.press("Enter");
  await expect(page.locator('#hits li[data-kind="faq"] a[href="/d-e-03.html"]')).toBeVisible();
  await expect(page.locator('#hits li[data-kind="contact"] a[href="/contacts/u-15.html"]')).toBeVisible();
  await query.fill("法務省 代表電話");
  await query.press("Enter");
  await expect(page.locator("#hits > li > a").first()).toHaveAttribute("href", "/contacts/p-20.html");
  const ministry = page.locator('#hits > li:has(> a[href="/contacts/p-20.html"])');
  await expect(ministry.locator('a[href="tel:0335804111"]')).toBeVisible();
  await expect(ministry.locator(".result-contact-details")).toContainText("平日9:30～18:15");
  await page.locator("#hits > li > a").first().click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("法務省代表電話番号");
  await expect(page.locator('a[href="tel:0335804111"]')).toBeVisible();
  await expect(page.getByText("受付時間", { exact: true })).toBeVisible();
  await page.goBack();
  await expect(query).toHaveValue("法務省 代表電話");
  await expect(page.locator("#hits > li > a").first()).toHaveAttribute("href", "/contacts/p-20.html");
  await query.fill("teamnite@nite.go.jp");
  await query.press("Enter");
  const nite = page.locator('#hits > li:has(> a[href="/contacts/w-82.html"])');
  await expect(nite).toContainText("teamnite@nite.go.jp");
  await query.fill("");
  await query.press("Enter");
  await expect(page.locator("#search-results")).toBeHidden();
  await page.goto(new URL("/p-20.html#answer", origin).href);
  await expect(page).toHaveURL(new URL("/contacts/p-20.html#answer", origin).href);
  for (const legacyList of ["/topics/group-44c7d971e9e9-page-2.html", "/contacts/index.html", "/contacts/page-2.html"]) {
    await page.goto(new URL(legacyList, origin).href);
    await expect(page).toHaveURL(new URL("/#contacts", origin).href);
  }
  await query.fill("日本企業支援窓口");
  await query.press("Enter");
  await expect(page.locator("#hits > li > a").first()).toHaveAttribute("href", "/contacts/q-2.html");
  const overseas = page.locator('#hits > li:has(> a[href="/contacts/q-2.html"])');
  await expect(overseas.locator('a[href="https://www.mofa.go.jp/mofaj/annai/page22_000526.html"]')).toBeVisible();
  await page.locator("#hits > li > a").first().click();
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  await expect(page.locator("main").getByRole("link", { name: "外務省ウェブサイト" })).toBeVisible();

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
    await query.fill("ねんきんダイヤル");
    await query.press("Enter");
    await expect(page.locator('#hits li[data-kind="contact"]').first()).toBeVisible();
    const humanUrls = await page.locator("#hits > li > a").evaluateAll((links) => links.map(({ href }) => href));
    const result = await invoke({ query: "ねんきんダイヤル", limit: 8 });
    assert.deepEqual(result.results.map(({ url }) => url), humanUrls.slice(0, 8));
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
    await query.fill(paraphrase);
    await query.press("Enter");
    const expectedPath = "/mj-g-f-1.html";
    await expect(page.locator(`#hits li:has(a[href="${expectedPath}"])`)).toContainText("関連候補");
    const paraphraseUrls = await page.locator("#hits > li > a").evaluateAll((links) => links.map(({ href }) => href));
    const related = await invoke({ query: paraphrase, limit: 5 });
    assert.deepEqual(related.results.map(({ url }) => url), paraphraseUrls.slice(0, 5));
    assert.equal(related.results.find(({ url }) => new URL(url).pathname === expectedPath)?.match, "related");
    const exact = await invoke({ query: "MJ-G-f-1", limit: 1 });
    assert.equal(new URL(exact.results[0].url).pathname, expectedPath);
    assert.equal(exact.results[0].match, undefined);
    if (expanded) {
      const directory = await invoke({ query: "登記管轄一覧表", kind: "contact" });
      assert.ok(directory.results.some(({ kind, url }) =>
        kind === "directory" && url === "https://houmukyoku.moj.go.jp/homu/static/kankatsu.html"));
      const result = await invoke({ query: "指定可能な文字", kind: "faq", limit: 8 });
      assert.ok(result.results.some(({ sourceUrl }) => sourceUrl.startsWith("https://shinsei.e-gov.go.jp/")));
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

  const failedRelated = await browser.newPage({ serviceWorkers: "block" });
  await failedRelated.route("**/api/search", (route) => route.abort());
  await failedRelated.route("**/data/related-*.json", (route) => route.abort());
  await failedRelated.goto(origin);
  const fallbackQuery = failedRelated.getByLabel("FAQ・窓口を検索");
  await fallbackQuery.fill("戸籍の写しを取るつもりなのですが、本籍がどこなのか分かりません。自分で確認する手段は何がありますか？");
  await fallbackQuery.press("Enter");
  await expect(failedRelated.locator("#search-status")).toHaveText(/一致するFAQ・窓口はありません/);
  await fallbackQuery.fill("MJ-G-f-1");
  await fallbackQuery.press("Enter");
  await expect(failedRelated.locator("#hits > li > a").first()).toHaveAttribute("href", "/mj-g-f-1.html");
  await failedRelated.close();

  assert.deepEqual(errors, []);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await mobile.goto(origin);
  if (process.env.FAQ_SCREENSHOT) await mobile.screenshot({ path: process.env.FAQ_SCREENSHOT });
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const textSize = mobile.getByLabel("文字サイズ");
  const normalSize = await mobile.locator("html").evaluate((html) => parseFloat(getComputedStyle(html).fontSize));
  await textSize.selectOption("extra-large");
  await expect.poll(() => mobile.locator("html").evaluate((html) => parseFloat(getComputedStyle(html).fontSize)))
    .toBe(normalSize * 1.5);
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await mobile.getByRole("link", { name: "児童手当・引っ越し", exact: true }).click();
  await expect(mobile.locator("#hits > li > a").first()).toHaveAttribute("href", "/a-b-26.html");
  await mobile.locator("#hits > li > a").first().click();
  await expect(textSize).toHaveValue("extra-large");
  await expect(mobile.locator("html")).toHaveAttribute("data-text-size", "extra-large");
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await textSize.selectOption("normal");

  const noScript = await browser.newPage({ javaScriptEnabled: false });
  await noScript.goto(origin);
  await expect(noScript.getByLabel("文字サイズ")).toBeHidden();
  await noScript.getByRole("link", { name: /子育て/ }).first().click();
  await expect(noScript.getByRole("heading", { level: 1 })).toHaveText("子育て");
  await noScript.goto(new URL("/#contacts", origin).href);
  await expect(noScript).toHaveURL(new URL("/#contacts", origin).href);
  const disclosure = noScript.locator("details#contacts");
  const officialLinks = disclosure.locator(".official-contact-list a");
  await expect(officialLinks).toHaveCount(directory.directories?.length ?? 0);
  await expect(disclosure.locator(".contact-list li:visible")).toHaveCount(0);
  await disclosure.locator("summary").click();
  await expect(disclosure.getByRole("link", { name: "ねんきんダイヤル", exact: true })).toBeVisible();
  await expect(disclosure.getByRole("link", { name: "日本企業支援窓口", exact: true })).toBeVisible();
  await expect(disclosure.locator(".contact-list li")).toHaveCount(contactIds.size);
  if (directory.directories?.length) {
    await expect(officialLinks.first()).toBeVisible();
    assert.deepEqual(await officialLinks.evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
      directory.directories.map(({ url }) => url));
  }

  const qaUrl = new URL("/labs/qa.html", origin).href;
  await page.goto(new URL("/data.html", origin).href, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "AIでFAQを探す（実験）" }).click();
  await expect(page).toHaveURL(qaUrl);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex");

  const qa = await browser.newPage();
  await qa.addInitScript(() => { delete globalThis.LanguageModel; });
  await qa.goto(qaUrl, { waitUntil: "domcontentloaded" });
  await expect(qa.locator("#qa-model-status")).toContainText("関連FAQや公式案内を表示します");
  await qa.getByLabel("質問", { exact: true }).fill("引っ越すけど子ども手当はどうなる？");
  await qa.getByRole("button", { name: "質問する" }).click();
  await expect(qa.locator("#qa-sources a").first()).toHaveAttribute("href", "/a-b-26.html#answer");
  await expect(qa).toHaveURL(qaUrl);
  await qa.getByLabel("質問", { exact: true }).fill("ろすのんとは何ですか？");
  await qa.getByRole("button", { name: "質問する" }).click();
  await expect(qa.locator("#qa-sources a").first()).toHaveAttribute("href", "/mf-b-a-1.html#answer");
  await qa.close();

  const withAi = await browser.newPage();
  await withAi.addInitScript(() => {
    let prepared = false;
    globalThis.qaPromptCount = 0;
    globalThis.LanguageModel = {
      availability: async () => prepared ? "available" : "downloadable",
      create: async (options) => {
        if (!prepared && !navigator.userActivation.isActive) throw new Error("User activation needed");
        prepared = true;
        return {
          destroy() {},
          async prompt(input, { responseConstraint }) {
            const { passages } = JSON.parse(input);
            if (!passages.length || options.expectedOutputs[0].languages[0] !== "ja" || responseConstraint.type !== "object") {
              throw new Error("Japanese structured output expected");
            }
            return JSON.stringify({ source: ++globalThis.qaPromptCount === 1 ? 1 : 99 });
          },
        };
      },
    };
  });
  await withAi.goto(qaUrl, { waitUntil: "domcontentloaded" });
  await withAi.getByRole("button", { name: "ChromeのAIを準備する" }).click();
  await expect(withAi.locator("#qa-model-status")).toContainText("AIで回答できます");
  const qaIndex = new URL(await withAi.locator("#qa-form").getAttribute("data-index"), origin).href;
  const requests = [];
  withAi.on("request", (request) => {
    if (request.resourceType() === "script" &&
      request.url().startsWith("https://static.cloudflareinsights.com/beacon.min.js")) return;
    requests.push({ url: request.url(), method: request.method() });
  });
  await withAi.getByLabel("質問", { exact: true }).fill("引っ越すけど子ども手当はどうなる？");
  await withAi.getByRole("button", { name: "質問する" }).click();
  await expect(withAi.locator("#qa-answer blockquote")).toHaveText(index.find(({ id }) => id === "A-b-26").answer);
  const citation = withAi.locator("#qa-citation a");
  await expect(citation).toHaveAttribute("href", "/a-b-26.html#answer");
  const citationPage = await withAi.request.get(new URL(await citation.getAttribute("href"), origin).href);
  assert.ok(citationPage.ok());
  assert.match(await citationPage.text(), /id="answer"/);
  await withAi.getByRole("button", { name: "質問する" }).click();
  await expect(withAi.locator("#qa-status")).toContainText("根拠を確認できませんでした");
  await expect(withAi.locator("#qa-answer")).toBeHidden();
  await withAi.getByLabel("質問", { exact: true }).fill("火星の住民票はどこに申請しますか？");
  await withAi.getByRole("button", { name: "質問する" }).click();
  await expect(withAi.locator("#qa-status")).toContainText("根拠を確認できませんでした");
  await expect(withAi.locator("#qa-answer")).toBeHidden();
  assert.equal(await withAi.evaluate(() => globalThis.qaPromptCount), 2);
  assert.deepEqual(requests, [{ url: qaIndex, method: "GET" }]);
  await checkVoiceInput(qaUrl);
  await checkHomeAiAnswer(origin);
  await checkChatEntryRedirect(origin);
  await checkChatView(origin, index);
  assert.deepEqual(errors, []);
  console.log("FAQ smoke checks passed for " + origin);
} finally {
  await browser.close();
}


async function checkVoiceInput(qaUrl) {
  const page = await browser.newPage();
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
  });

  for (const path of ["/", "/index.html", "/chat.html", "/labs/qa.html", "/a-b-26.html"]) {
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
  const voice = page.locator(".voice-input");
  const button = voice.getByRole("button");
  const status = voice.getByRole("status");
  const query = page.getByLabel("FAQ・窓口を検索");
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));
  await query.fill("児童手当");
  await expect(button).toHaveText("音声で入力");
  await button.click();
  await expect(button).toHaveText("日本語の音声入力を準備");
  await button.click();
  await expect(button).toHaveText("音声で入力");
  await button.click();
  await expect(button).toHaveText("音声入力を終了");
  await page.evaluate(() => {
    const recognition = globalThis.testRecognition;
    recognition.onresult({ results: [Object.assign([{ transcript: "引っ越し" }], { isFinal: true })] });
    recognition.onend();
  });
  await expect(query).toHaveValue("児童手当 引っ越し");
  await expect(status).toContainText("内容を確認");
  await expect(page).toHaveURL(new URL("/", origin).href);
  await expect(page.locator("#search-results")).toBeHidden();
  assert.deepEqual(requests, []);

  await query.press("Enter");
  await expect(page.locator("#hits a").first()).toHaveAttribute("href", "/a-b-26.html");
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
  await expect(button).toHaveText("音声で入力");
  await expect(status).toContainText("マイクの使用が許可されていません");
  await expect(query).toHaveValue("手入力");

  await page.goto(qaUrl);
  await expect(button).toHaveText("音声で入力");
  await expect(page.getByLabel("質問", { exact: true })).toBeVisible();
  await page.close();

  const unsupported = await browser.newPage();
  await unsupported.addInitScript(() => {
    globalThis.SpeechRecognition = class {
      start() { throw new Error("Remote recognition must not start"); }
    };
  });
  await unsupported.goto(origin);
  await expect(unsupported.locator(".voice-input")).toBeHidden();
  await expect(unsupported.getByLabel("FAQ・窓口を検索")).toBeVisible();
  await unsupported.close();
}

async function checkHomeAiAnswer(origin) {
  const unavailable = await browser.newPage();
  await unavailable.addInitScript(() => { delete globalThis.LanguageModel; });
  await unavailable.goto(origin);
  await unavailable.getByLabel("FAQ・窓口を検索").fill("児童手当 引っ越し");
  await unavailable.getByLabel("FAQ・窓口を検索").press("Enter");
  await expect(unavailable.locator("#hits > li > a").first()).toHaveAttribute("href", "/a-b-26.html");
  await expect(unavailable.locator("#search-ai")).toBeHidden();
  await unavailable.close();

  const available = await browser.newPage();
  const pageErrors = [];
  available.on("pageerror", (error) => pageErrors.push(error.message));
  await available.addInitScript(() => {
    const createSession = () => ({
      prompt: async () => JSON.stringify({ keywords: [] }),
      promptStreaming: async function* () {
        yield "転居時は手続が必要です[1]。";
      },
      clone: async () => createSession(),
      destroy: () => {},
    });
    globalThis.LanguageModel = {
      availability: async () => "available",
      create: async () => createSession(),
    };
  });
  await available.goto(new URL("/?view=search", origin).href);
  await available.getByLabel("FAQ・窓口を検索").fill("児童手当 引っ越し");
  await available.getByLabel("FAQ・窓口を検索").press("Enter");
  const panel = available.locator("#search-ai");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".search-ai-status")).toHaveText("完了");
  await expect(panel.locator(".search-ai-body")).toHaveText("転居時は手続が必要です[1]。");
  await expect(panel.locator("[data-search-ai-sources] a").first()).toHaveAttribute("href", new URL("/a-b-26.html", origin).href);
  assert.deepEqual(pageErrors, []);
  await available.close();
}

async function checkChatEntryRedirect(origin) {
  const chatUrl = new URL("/chat.html", origin).href;
  const searchOptOutUrl = new URL("/?view=search", origin).href;

  const available = await browser.newPage();
  const availableErrors = [];
  available.on("pageerror", (error) => availableErrors.push(error.message));
  await available.addInitScript(() => {
    globalThis.LanguageModel = {
      availability: async () => "available",
      create: async () => ({ destroy() {} }),
    };
  });
  await available.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(available).toHaveURL(chatUrl);
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("くらしの行政FAQ チャット");

  await available.locator(".breadcrumb").getByRole("link", { name: "FAQ・窓口を検索" }).click();
  await expect(available).toHaveURL(searchOptOutUrl);
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(available.locator("html")).not.toHaveAttribute("data-chat-redirect", "pending");

  const homeUrlPattern = new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(?:index\\.html)?$`);
  await available.locator("a.site-title").click();
  await expect(available).toHaveURL(homeUrlPattern);
  await available.waitForLoadState("load");
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(available.locator("html")).not.toHaveAttribute("data-chat-redirect", "pending");

  await available.locator(".site-nav").getByRole("link", { name: "チャットで探す" }).click();
  await expect(available).toHaveURL(chatUrl);
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("くらしの行政FAQ チャット");
  await expect(available.locator("#chat-form")).toBeVisible();

  await available.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(available).toHaveURL(chatUrl);
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("くらしの行政FAQ チャット");

  await available.goto(new URL("/#topics", origin).href, { waitUntil: "domcontentloaded" });
  await available.waitForLoadState("load");
  await expect(available).toHaveURL(new URL("/#topics", origin).href);
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(available.locator("html")).not.toHaveAttribute("data-chat-redirect", "pending");

  await available.goto(new URL("/data.html", origin).href, { waitUntil: "domcontentloaded" });
  await available.goto(new URL("/#q=A-b-26", origin).href, { waitUntil: "domcontentloaded" });
  await expect(available.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(available.locator("#hits > li > a").first()).toHaveAttribute("href", "/a-b-26.html");
  assert.deepEqual(availableErrors, []);
  await available.close();

  const downloadable = await browser.newPage();
  const downloadableErrors = [];
  downloadable.on("pageerror", (error) => downloadableErrors.push(error.message));
  await downloadable.addInitScript(() => {
    globalThis.LanguageModel = {
      availability: async () => "downloadable",
      create: async () => ({ destroy() {} }),
    };
  });
  await downloadable.goto(origin, { waitUntil: "domcontentloaded" });
  await expect(downloadable).toHaveURL(chatUrl);
  await expect(downloadable.locator("#chat-ai-banner")).toBeVisible();
  assert.deepEqual(downloadableErrors, []);
  await downloadable.close();

  const unavailable = await browser.newPage();
  const unavailableErrors = [];
  unavailable.on("pageerror", (error) => unavailableErrors.push(error.message));
  await unavailable.addInitScript(() => {
    globalThis.LanguageModel = {
      availability: async () => "unavailable",
      create: async () => ({ destroy() {} }),
    };
  });
  await unavailable.goto(origin, { waitUntil: "domcontentloaded" });
  await unavailable.waitForLoadState("load");
  await expect(unavailable).toHaveURL(new URL("/", origin).href);
  await expect(unavailable.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(unavailable.locator("html")).not.toHaveAttribute("data-chat-redirect", "pending");
  assert.deepEqual(unavailableErrors, []);
  await unavailable.close();
}

async function checkChatView(origin, index) {
  const chatUrl = new URL("/chat.html", origin).href;
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => { delete globalThis.LanguageModel; });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator(".site-nav").getByRole("link", { name: "チャットで探す" }).click();
  await expect(page).toHaveURL(chatUrl);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("くらしの行政FAQ チャット");
  await expect(page.locator("#chat-settings")).toBeHidden();
  await expect(page.locator("#chat-ai-banner")).toBeHidden();
  await expect(page.locator("#chat-log .chat-choice", { hasText: "子育て" }).first()).toBeVisible();

  await page.locator("#chat-log .chat-choice", { hasText: "子育て" }).first().click();
  await expect(page.locator("#chat-log .chat-msg--user").last()).toHaveText("子育て");
  const sampleChoice = page.locator("#chat-log .chat-msg--bot").last().locator("button.chat-choice").first();
  await expect(sampleChoice).toBeVisible();
  const sampleId = await sampleChoice.getAttribute("data-faq-id");
  const sampleQuestion = (await sampleChoice.textContent()).trim();
  await sampleChoice.click();
  const sampleEntry = index.find((item) => item.kind === "faq" && (sampleId ? item.id === sampleId : item.question === sampleQuestion));
  assert.ok(sampleEntry, "Clicked sample FAQ should exist in search index");
  await expect(page.locator("#chat-log blockquote.chat-quote").last()).toHaveText(sampleEntry.answer);

  await page.getByRole("button", { name: "設定" }).click();
  await expect(page.locator("#chat-settings")).toBeVisible();
  await expect(page.locator("#chat-ai-status")).toContainText("検索結果と選択肢で案内します");
  await page.getByRole("button", { name: "設定" }).click();
  await expect(page.locator("#chat-settings")).toBeHidden();

  await page.locator("#chat-input").fill("引っ越すけど子ども手当はどうなる？");
  await page.locator("#chat-form").getByRole("button", { name: "送信" }).click();
  await expect(page.locator("#chat-log a[href='/a-b-26.html#answer']").first()).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "chat.html should fit 390px viewport");
  assert.deepEqual(pageErrors, []);
  await page.close();

  const aiChat = await browser.newPage();
  const aiErrors = [];
  aiChat.on("pageerror", (error) => aiErrors.push(error.message));
  const semanticFixtures = [
    index.find(({ id }) => id === "A-b-27"),
    index.find(({ id }) => id === "A-b-1"),
    ...index.filter(({ kind, id }) => kind === "faq" && id !== "A-b-26" && id !== "A-b-27" && id !== "A-b-1"),
  ]
    .filter(Boolean)
    .slice(0, 2)
    .map(({ kind, question, answer, detail, url, contact, sourceUrl, sourceRole, sourcePublisher, agency, agencyUrl, answerStatus, answerReferralUrl }) => ({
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
          async prompt(input, { responseConstraint } = {}) {
            if (responseConstraint?.required?.[0] === "source") {
              const parsed = JSON.parse(input);
              if (!parsed.passages?.length || options.expectedOutputs[0].languages[0] !== "ja") {
                throw new Error("Expected Japanese strict selection input");
              }
              return JSON.stringify({ source: 1 });
            }
            return JSON.stringify({ keywords: [] });
          },
          async *promptStreaming(input) {
            if (!input.includes("<sources>")) throw new Error("Expected grounded summary prompt");
            yield "転入先の市区町村で";
            yield "15日以内に手続きが必要です [1]。";
          },
        });
        return makeSession();
      },
    };
  });
  await aiChat.goto(chatUrl, { waitUntil: "domcontentloaded" });
  await expect(aiChat.locator("#chat-ai-banner")).toBeVisible();
  await aiChat.getByRole("button", { name: "端末内AIを準備する" }).click();
  await expect(aiChat.locator("#chat-ai-banner")).toBeHidden();

  await aiChat.locator("#chat-input").fill("引っ越すけど子ども手当はどうなる？");
  await aiChat.locator("#chat-form").getByRole("button", { name: "送信" }).click();
  const expectedAnswer = index.find(({ id }) => id === "A-b-26").answer;
  await expect(aiChat.locator("#chat-log .chat-meta").last()).toContainText("セマンティック検索");
  await expect(aiChat.locator("#chat-log .chat-summary").last()).toContainText("15日以内に手続きが必要です [1]。");
  await expect(aiChat.locator("#chat-log .chat-summary").last()).not.toHaveAttribute("data-streaming", "true");
  await expect(aiChat.locator("#chat-log .chat-summary").last()).not.toHaveAttribute("aria-busy", "true");
  await expect(aiChat.locator("#chat-log .chat-thinking")).toHaveCount(0);
  await expect(aiChat.locator("#chat-log .chat-status-row").last()).toBeHidden();
  await expect(aiChat.locator("#chat-log .chat-citations a[href='/a-b-26.html#answer']").last()).toBeVisible();

  await aiChat.getByRole("button", { name: "原文で確認" }).last().click();
  await expect(aiChat.locator("#chat-log blockquote.chat-quote").last()).toHaveText(expectedAnswer);
  await expect(aiChat.locator("#chat-log .chat-card-links a[href='/a-b-26.html#answer']").last()).toBeVisible();

  const apiPosts = [];
  aiChat.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/search") {
      apiPosts.push(request.url());
    }
  });
  await aiChat.getByRole("button", { name: "設定" }).click();
  await expect(aiChat.locator('.chat-app input[name="chat-ai-mode"][value="summary"]')).toBeChecked();
  await aiChat.locator('.chat-app input[name="chat-ai-mode"][value="strict"]').check();
  await expect(aiChat.locator('.chat-app input[name="chat-ai-mode"][value="strict"]')).toBeChecked();
  await aiChat.locator("#chat-online-toggle").uncheck();
  await aiChat.getByRole("button", { name: "設定" }).click();
  await aiChat.locator("#chat-input").fill("A-b-26");
  await aiChat.locator("#chat-form").getByRole("button", { name: "送信" }).click();
  await expect(aiChat.locator("#chat-log blockquote.chat-quote").last()).toHaveText(expectedAnswer);
  await expect(aiChat.locator("#chat-log .chat-meta").last()).toContainText("端末内検索");
  assert.deepEqual(apiPosts, []);

  await aiChat.getByRole("button", { name: "はじめから" }).click();
  await expect(aiChat.locator("#chat-log .chat-msg")).toHaveCount(1);
  await expect(aiChat.locator("#chat-log .chat-choice", { hasText: "子育て" }).first()).toBeVisible();
  assert.deepEqual(aiErrors, []);
  await aiChat.close();
}
