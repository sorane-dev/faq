import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const origin = process.argv[2] ?? "http://localhost:4187";
const browser = await chromium.launch();

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("暮らしの手続きを、用件から探す。");
  await expect(page.locator(".data-callout p")).toHaveText(/^総務省 Govbot の.+版を収録した試作サイトです。$/);
  await expect(page.locator(".topic-card")).toHaveCount(27);
  const cloud = page.locator(".topic-cloud");
  const renderedCounts = await cloud.locator(".topic-card").evaluateAll((links) => links.map((link) => ({
    topic: link.querySelector(".topic-name").textContent,
    count: Number(link.querySelector(".topic-count").textContent.replace(/[^0-9]/g, "")),
    size: parseFloat(getComputedStyle(link.querySelector(".topic-name")).fontSize),
  })));
  const orderedCounts = [...renderedCounts].sort((a, b) => b.count - a.count);
  assert.ok(orderedCounts[0].size > orderedCounts.at(-1).size);
  assert.ok(orderedCounts.every((entry, i) => i === 0 || entry.size <= orderedCounts[i - 1].size));
  assert.equal(orderedCounts.reduce((total, entry) => total + entry.count, 0), 4617);
  const bars = await page.locator(".coverage meter").evaluateAll((meters) => meters.map((meter) => [meter.value, meter.max]));
  assert.deepEqual(bars, orderedCounts.slice(0, 5).map(({ count }) => [count, orderedCounts[0].count]));
  await expect(page.locator(".sample-grid .question-card")).toHaveCount(3);
  await page.getByRole("link", { name: /高額療養費制度とは何ですか。/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("高額療養費制度とは何ですか。");
  await page.goto(origin);
  await expect(page.getByLabel("公開FAQを検索")).toBeVisible();
  const query = page.getByLabel("公開FAQを検索");
  for (const term of ["児童手当 引っ越し", "児童手当 引越し", "児童手当 転居", "A-b-26"]) {
    await query.fill(term);
    await query.press("Enter");
    await expect(page.locator("#hits a").first()).toHaveAttribute("href", "/a-b-26.html");
  }
  assert.equal(new URL(page.url()).search, "", "search terms stay in the fragment");
  await page.locator("#hits a").first().click();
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
  await expect(page.locator("#hits a").first()).toHaveAttribute("href", "/b-b-48.html");
  await page.getByLabel("分野で絞り込む").selectOption("childcare");
  await expect(page.getByRole("status")).toContainText("この分野に一致するFAQはありません");
  await expect(page.locator("#search-help")).toBeVisible();
  await page.getByLabel("分野で絞り込む").selectOption("");
  await expect(page.locator("#hits a")).toHaveCount(12);
  await page.getByRole("button", { name: "次の結果を表示" }).click();
  await expect(page.locator("#hits a")).toHaveCount(24);
  await expect(page.locator("#hits a").nth(12)).toBeFocused();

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
  const entries = (await data.json()).entries;
  assert.equal(entries.length, 4617);
  const countsByTopic = new Map();
  for (const { topic } of entries) countsByTopic.set(topic, (countsByTopic.get(topic) ?? 0) + 1);
  assert.equal(countsByTopic.size, 27);
  for (const { topic, count } of orderedCounts) assert.equal(count, countsByTopic.get(topic));
  await expect(page.locator(".breakdown-table tbody tr")).toHaveCount(27);
  await expect(page.locator(".breakdown-table tfoot")).toContainText("4,617件");
  await expect(page.locator(".breakdown-table tbody tr").first()).toContainText("警察関係");
  const csvResponse = await page.request.get(new URL(csv, origin).toString());
  assert.ok(csvResponse.ok());
  assert.match(await csvResponse.text(), /^ID,第一階層,問い,回答,回答ページ/);
  const pack = await page.request.get(new URL("/okf/units/childcare.okfc", origin).toString());
  assert.ok(pack.ok());
  assert.equal((await pack.body()).subarray(0, 15).toString(), "SQLite format 3");
  assert.equal((await page.request.get(new URL("/unlisted-faq.html", origin).toString())).status(), 404);
  assert.deepEqual(errors, []);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await mobile.goto(origin);
  if (process.env.FAQ_SCREENSHOT) await mobile.screenshot({ path: process.env.FAQ_SCREENSHOT });
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await mobile.getByRole("link", { name: "児童手当・引っ越し", exact: true }).click();
  await expect(mobile.locator("#hits a").first()).toHaveAttribute("href", "/a-b-26.html");

  const noScript = await browser.newPage({ javaScriptEnabled: false });
  await noScript.goto(origin);
  await noScript.getByRole("link", { name: /子育て/ }).first().click();
  await expect(noScript.getByRole("heading", { level: 1 })).toHaveText("子育て");
  console.log("FAQ smoke checks passed for " + origin);
} finally {
  await browser.close();
}
