import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import AxeBuilder from "@axe-core/playwright";
import { chromium, expect } from "@playwright/test";

const cliArgs = process.argv.slice(2);
let origin = "http://localhost:4187";
let reportPath = null;
for (let i = 0; i < cliArgs.length; i += 1) {
  const arg = cliArgs[i];
  if (arg === "--report" && i + 1 < cliArgs.length) {
    reportPath = cliArgs[++i];
  } else if (arg.startsWith("--report=")) {
    reportPath = arg.slice("--report=".length);
  } else if (!arg.startsWith("-")) {
    origin = arg;
  }
}
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const auditChecks = [];

function formatViolations(label, violations) {
  const lines = [`Accessibility violations found on ${label} (${violations.length}):`];
  for (const v of violations) {
    lines.push(`- [${v.impact ?? "unknown"}] ${v.id}: ${v.help} (${v.helpUrl})`);
    for (const node of v.nodes.slice(0, 5)) {
      lines.push(`  target: ${node.target.join(", ")}`);
      if (node.failureSummary) {
        lines.push(`  summary: ${node.failureSummary.replace(/\s+/g, " ").trim()}`);
      }
    }
    if (v.nodes.length > 5) {
      lines.push(`  ... and ${v.nodes.length - 5} more node(s)`);
    }
  }
  return lines.join("\n");
}

async function auditPage(page, label, { expectedLang = "ja" } = {}) {
  const lang = await page.locator("html").getAttribute("lang");
  assert.equal(lang, expectedLang, `Expected <html lang="${expectedLang}"> on ${label}, got "${lang}"`);

  const positiveTabindex = await page.locator("[tabindex]").evaluateAll((els) =>
    els
      .map((el) => ({ tag: el.tagName, tabindex: Number(el.getAttribute("tabindex")) }))
      .filter((entry) => Number.isFinite(entry.tabindex) && entry.tabindex > 0),
  );
  assert.deepEqual(positiveTabindex, [], `Disallowed positive tabindex on ${label}: ${JSON.stringify(positiveTabindex)}`);

  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  auditChecks.push({
    label,
    lang,
    passCount: results.passes.length,
    violationCount: results.violations.length,
  });
  assert.equal(results.violations.length, 0, formatViolations(label, results.violations));
}

async function submitChat(page, text) {
  const input = page.locator("#chat-input");
  const submit = page.locator(".chat-submit-btn");
  await input.fill(text);
  await expect(submit).toBeVisible();
  await input.press("Enter");
  await expect(submit).toBeHidden();
}

const browser = await chromium.launch();
try {
  // 1. Desktop ja-JP interactive states & static pages
  const jaCtx = await browser.newContext({ locale: "ja-JP", viewport: { width: 1440, height: 1000 } });
  const page = await jaCtx.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    delete globalThis.LanguageModel;
  });

  // Home idle
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("#chat-log .chat-choice").first().waitFor();
  await auditPage(page, "/ (desktop ja-JP idle)");

  // Exact FAQ quote card + freshness metadata + zero-PII feedback controls
  await submitChat(page, "A-b-26");
  const lastBot = page.locator("#chat-log .chat-msg--bot").last();
  await lastBot.locator("blockquote.chat-quote").waitFor();
  await lastBot.locator(".chat-feedback-btn").first().waitFor();
  await auditPage(page, "/ (desktop ja-JP quote card)");
  await lastBot.locator('.chat-feedback-btn[data-feedback-outcome="helpful"]').click();
  await expect(lastBot.locator(".chat-feedback-status")).toBeVisible();
  await auditPage(page, "/ (desktop ja-JP feedback submitted)");

  // Broad multi-topic query -> clarification chips + candidates
  await submitChat(page, "申請");
  await page.locator("#chat-log .chat-msg--bot").last().locator(".chat-candidate-list, .chat-card").first().waitFor();
  await auditPage(page, "/ (desktop ja-JP broad query)");

  // PII input warning state
  const input = page.locator("#chat-input");
  await input.fill("マイナンバー 1234-5678-9012 について");
  await input.press("Enter");
  await expect(page.locator("#chat-pii-warning")).toBeVisible();
  await auditPage(page, "/ (desktop ja-JP PII warning)");

  // Static content pages
  for (const path of ["/a-b-26.html", "/topics/childcare.html", "/data.html", "/contact-data.html", "/contacts/p-20.html", "/accessibility.html", "/privacy.html", "/terms.html"]) {
    const res = await page.goto(new URL(path, origin).href, { waitUntil: "domcontentloaded" });
    assert.ok(res && res.ok(), `Expected HTTP 200 for ${path}`);
    await auditPage(page, `${path} (desktop ja-JP)`);
  }

  assert.deepEqual(pageErrors, []);
  await jaCtx.close();

  // 2. Mobile 390px ja-JP
  const mobileCtx = await browser.newContext({
    locale: "ja-JP",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const mobilePage = await mobileCtx.newPage();
  await mobilePage.addInitScript(() => {
    delete globalThis.LanguageModel;
  });
  await mobilePage.goto(origin, { waitUntil: "domcontentloaded" });
  await mobilePage.locator("#chat-log .chat-choice").first().waitFor();
  assert.ok(
    await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Expected zero horizontal overflow on 390px mobile viewport",
  );
  await auditPage(mobilePage, "/ (mobile 390px ja-JP idle)");
  await mobileCtx.close();

  // 3. Desktop en-US locale
  const enCtx = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
  const enPage = await enCtx.newPage();
  await enPage.addInitScript(() => {
    delete globalThis.LanguageModel;
  });
  await enPage.goto(origin, { waitUntil: "domcontentloaded" });
  await enPage.locator("#chat-log .chat-choice").first().waitFor();
  await auditPage(enPage, "/ (desktop en-US idle)");
  await enCtx.close();

  // 4. Embed page (desktop & 390px mobile)
  const embedCtx = await browser.newContext({ locale: "ja-JP", viewport: { width: 420, height: 640 } });
  const embedPage = await embedCtx.newPage();
  await embedPage.addInitScript(() => {
    delete globalThis.LanguageModel;
  });
  await embedPage.goto(new URL("/embed.html", origin).href, { waitUntil: "domcontentloaded" });
  await embedPage.locator("#chat-log .chat-choice").first().waitFor();
  assert.ok(
    await embedPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Expected zero horizontal overflow on /embed.html (420px)",
  );
  await auditPage(embedPage, "/embed.html (420px ja-JP idle)");
  await embedPage.setViewportSize({ width: 390, height: 640 });
  assert.ok(
    await embedPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Expected zero horizontal overflow on /embed.html (390px)",
  );
  await auditPage(embedPage, "/embed.html (390px ja-JP idle)");
  await embedCtx.close();

  if (reportPath) {
    writeFileSync(reportPath, `${JSON.stringify({
      checkedAt: new Date().toISOString(),
      origin,
      standard: "WCAG 2.1 AA / JIS X 8341-3:2016 AA",
      tool: "@axe-core/playwright",
      totalChecks: auditChecks.length,
      totalViolations: auditChecks.reduce((sum, item) => sum + item.violationCount, 0),
      checks: auditChecks,
    }, null, 2)}\n`, "utf8");
  }

  console.log(`FAQ accessibility checks passed (WCAG 2.1 AA / JIS X 8341-3:2016 AA) for ${origin}`);
} finally {
  await browser.close();
}
