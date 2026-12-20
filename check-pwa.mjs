import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const origin = process.argv[2] ?? "http://localhost:4187";
const semantic = process.argv.includes("--semantic");
const browser = await chromium.launch({ args: ["--enable-features=WebMCP"] });

try {
  const context = await browser.newContext({ locale: "ja-JP" });
  const page = await context.newPage();
  const errors = [];
  const requested = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requested.push(new URL(request.url()).pathname));
  await page.goto(origin);
  const manifestLink = page.locator('link[rel="manifest"]');
  const manifest = await (await page.request.get(new URL(await manifestLink.getAttribute("href"), origin).href)).json();
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.deepEqual(manifest.icons.map(({ sizes }) => sizes), ["192x192", "512x512"]);
  const iconLink = page.locator('link[rel="icon"]');
  assert.equal((await page.request.get(new URL(await iconLink.getAttribute("href"), origin).href)).status(), 200);
  assert.equal((await page.request.get(new URL("/favicon.ico", origin).href)).status(), 200);
  await expect(page.locator("#offline-settings")).toHaveCount(0);
  assert.equal(await page.evaluate(() => caches.match("/data/offline-active").then(Boolean)), false);

  const form = page.getByLabel("ご質問を入力してください");
  const phrase = "戸籍の写しを取るつもりなのですが、本籍がどこなのか分かりません。自分で確認する手段は何がありますか？";
  const response = page.waitForResponse((candidate) =>
    candidate.request().method() === "POST" && new URL(candidate.url()).pathname === "/api/search");
  await form.fill(phrase);
  await form.press("Enter");
  const onlineSearch = await response;
  assert.equal(onlineSearch.status(), 200, "Initial online FAQ search must return HTTP 200");
  const cloud = await onlineSearch.json();
  assert.ok(cloud.results.length);
  if (semantic) assert.equal(cloud.retrieval, "semantic");
  await expect(page.locator("#chat-log .chat-card, #chat-log .chat-candidate-item").first()).toBeVisible();
  assert.ok(requested.every((path) => !/^\/data\/(?:search-|related-|vectors-)/.test(path)));

  await page.evaluate(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    dispatchEvent(new Event("appinstalled"));
  });
  await expect.poll(() => page.evaluate(() => caches.match("/data/offline-active").then(Boolean)), { timeout: 35_000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  const pack = await page.evaluate(async () => (await caches.match("/data/offline-active")).json());
  assert.ok(pack.version);
  assert.equal(await page.evaluate((url) => caches.match(url).then(Boolean), pack.vectors), false);

  await page.goto(new URL("/data.html", origin).href);
  await expect(page.locator("#offline-settings [role=status]")).toContainText("オフラインで利用できます");
  const [serviceWorker] = context.serviceWorkers();
  await serviceWorker.evaluate((current) => {
    const original = self.fetch;
    self.fetch = async (resource, options) => {
      if (resource === "/offline.json") {
        self.fetch = original;
        return Response.json({
          ...current,
          version: current.version === "0000000000000000" ? "0000000000000001" : "0000000000000000",
          related: "/data/nonexistent-offline-test.json",
        });
      }
      return original(resource, options);
    };
  }, pack);
  await page.getByRole("button", { name: "保存データを更新" }).click();
  await expect(page.locator("#offline-settings [role=status]")).toContainText("最新のデータを保存できませんでした");
  assert.equal(await page.evaluate(async () => (await caches.match("/data/offline-active")).json().then(({ version }) => version)), pack.version);

  await page.goto(origin);
  await context.route("**/api/search", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await form.fill("A-b-26");
  await form.press("Enter");
  await expect(page.locator("#chat-log .chat-meta").last()).toContainText("端末の保存データで検索");
  await expect(page.locator("#chat-log .chat-msg--bot").last().locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();

  await context.setOffline(true);
  await page.goto(origin);
  await expect(form).toBeVisible();
  await expect(page.locator("#offline-settings")).toHaveCount(0);
  await form.fill("A-b-26");
  await form.press("Enter");
  await expect(page.locator("#chat-log .chat-msg--bot").last().locator("a[href='/a-b-26.html#answer']").first()).toBeVisible();
  await expect(page.locator("#chat-log .chat-meta").last()).toContainText("端末の保存データで検索");

  const offlineResult = await page.evaluate(async () => {
    const context = document.modelContext;
    const tool = (await context.getTools()).find(({ name }) => name === "search_site");
    const args = { query: "A-b-26", limit: 1 };
    const result = await context.executeTool(tool, typeof tool.inputSchema === "string" ? JSON.stringify(args) : args);
    return typeof result === "string" ? JSON.parse(result) : result;
  });
  assert.equal(offlineResult.results[0].url, new URL("/a-b-26.html", origin).href);
  assert.ok(offlineResult.results[0].sourceUrl);
  await page.locator("#chat-log .chat-msg--bot").last().locator("a[href='/a-b-26.html#answer']").first().click();
  await expect(page.locator("#offline-title")).toContainText("他の市区町村へ転居");
  await expect(page.locator("#offline-content")).toContainText("転入先の市区町村で申請手続");
  await expect(page.getByRole("link", { name: "出典を開く（オンライン）" })).toHaveAttribute("href", /^https:\/\/.*\.go\.jp\//);

  await page.goto(origin);
  await form.fill("0335804111");
  await form.press("Enter");
  const office = page.locator('#chat-log .chat-candidate-item:has(a[href="/contacts/p-20.html"])').last();
  await expect(office.locator('a[href="tel:0335804111"]')).toBeVisible();
  await expect(office.locator(".result-contact-details")).toContainText("平日9:30～18:15");
  await office.locator('a[href="/contacts/p-20.html"]').click();
  await expect(page.locator("#offline-title")).toHaveText("法務省代表電話番号");
  await expect(page.locator("#offline-content a[href='tel:0335804111']")).toBeVisible();
  assert.deepEqual(errors, []);
  await context.close();

  const installed = await browser.newContext();
  await installed.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  const app = await installed.newPage();
  await app.goto(origin);
  await expect.poll(() => app.evaluate(() => caches.match("/data/offline-active").then(Boolean)), { timeout: 35_000 }).toBe(true);
  await installed.close();
  console.log(`FAQ PWA checks passed for ${origin}`);
} finally {
  await browser.close();
}
