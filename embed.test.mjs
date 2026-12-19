import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import {
  buildEmbedIframeUrl,
  isLocalDevOrigin,
  isSafeCssLength,
  normalizeEmbedOptions,
} from "./static/embed-core.mjs";
import {
  buildLinePiiWarningMessages,
  createLineWebhookHandler,
  extractLineTextEvents,
  formatLineReplyMessages,
  verifyLineSignature,
} from "./channel-adapter/line.mjs";

if (!globalThis.crypto?.subtle) {
  globalThis.crypto = webcrypto;
}

async function signLineBody(body, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return Buffer.from(sig).toString("base64");
}

test("isSafeCssLength accepts bounded CSS units and rejects unsafe values", () => {
  assert.equal(isSafeCssLength("640px"), "640px");
  assert.equal(isSafeCssLength("40rem"), "40rem");
  assert.equal(isSafeCssLength("80dvh"), "80dvh");
  assert.equal(isSafeCssLength("100%"), "100%");
  assert.equal(isSafeCssLength("120px"), "640px");
  assert.equal(isSafeCssLength("5000px"), "640px");
  assert.equal(isSafeCssLength("calc(100vh - 10px)"), "640px");
  assert.equal(isSafeCssLength("100vw"), "640px");
  assert.equal(isSafeCssLength(""), "640px");
});

test("isLocalDevOrigin accepts localhost/127.0.0.1 HTTP only", () => {
  assert.equal(isLocalDevOrigin("http://localhost:4187"), true);
  assert.equal(isLocalDevOrigin("http://127.0.0.1:4188"), true);
  assert.equal(isLocalDevOrigin("http://example.com"), false);
  assert.equal(isLocalDevOrigin("https://localhost:4187"), false);
});

test("buildEmbedIframeUrl allows same-origin packs and host-origin HTTPS packs, rejects third-party URLs", () => {
  const base = buildEmbedIframeUrl({
    scriptOrigin: "https://faq.sorane.dev",
    overlayPack: "/packs/lg-999997/manifest.json",
    query: "児童手当",
    hostOrigin: "https://city.example.lg.jp",
  });
  assert.equal(base.overlayAccepted, true);
  assert.equal(base.overlayRejected, false);
  const parsedBase = new URL(base.src);
  assert.equal(parsedBase.origin, "https://faq.sorane.dev");
  assert.equal(parsedBase.pathname, "/embed.html");
  const baseParams = new URLSearchParams(parsedBase.hash.slice(1));
  assert.equal(baseParams.get("overlay"), "/packs/lg-999997/manifest.json");
  assert.equal(baseParams.get("q"), "児童手当");

  const hostPack = buildEmbedIframeUrl({
    scriptOrigin: "https://faq.sorane.dev",
    overlayPack: "https://city.example.lg.jp/faq/manifest.json",
    hostOrigin: "https://city.example.lg.jp",
  });
  assert.equal(hostPack.overlayAccepted, true);
  assert.equal(hostPack.overlayRejected, false);
  assert.equal(
    new URLSearchParams(new URL(hostPack.src).hash.slice(1)).get("overlay"),
    "https://city.example.lg.jp/faq/manifest.json",
  );

  const thirdParty = buildEmbedIframeUrl({
    scriptOrigin: "https://faq.sorane.dev",
    overlayPack: "https://evil.example/packs/x/manifest.json",
    hostOrigin: "https://city.example.lg.jp",
  });
  assert.equal(thirdParty.overlayAccepted, false);
  assert.equal(thirdParty.overlayRejected, true);
  assert.equal(new URL(thirdParty.src).hash, "");

  const traversal = buildEmbedIframeUrl({
    scriptOrigin: "https://faq.sorane.dev",
    overlayPack: "/packs/../secret/manifest.json",
    hostOrigin: "https://city.example.lg.jp",
  });
  assert.equal(traversal.overlayAccepted, false);
  assert.equal(traversal.overlayRejected, true);

  const queryOverlay = buildEmbedIframeUrl({
    scriptOrigin: "https://faq.sorane.dev",
    overlayPack: "/packs/lg-999997/manifest.json?evil=1",
    hostOrigin: "https://city.example.lg.jp",
  });
  assert.equal(queryOverlay.overlayAccepted, false);
  assert.equal(queryOverlay.overlayRejected, true);

  const httpHost = buildEmbedIframeUrl({
    scriptOrigin: "https://faq.sorane.dev",
    overlayPack: "http://city.example.lg.jp/manifest.json",
    hostOrigin: "https://city.example.lg.jp",
  });
  assert.equal(httpHost.overlayAccepted, false);
  assert.equal(httpHost.overlayRejected, true);
});

test("normalizeEmbedOptions validates mode, height, title, and buttonLabel", () => {
  const inline = normalizeEmbedOptions({ height: "9999px", mode: "unknown" }, { scriptOrigin: "https://faq.sorane.dev" });
  assert.equal(inline.mode, "inline");
  assert.equal(inline.height, "640px");
  assert.equal(inline.title, "くらしの行政FAQチャット");
  assert.equal(inline.buttonLabel, "FAQで質問する");

  const floating = normalizeEmbedOptions({
    mode: "floating",
    height: "560px",
    title: "架空モデル市FAQ",
    buttonLabel: "質問する",
    overlayPack: "/packs/lg-999997/manifest.json",
  }, { scriptOrigin: "http://127.0.0.1:4187", hostOrigin: "http://127.0.0.1:4199" });
  assert.equal(floating.mode, "floating");
  assert.equal(floating.height, "560px");
  assert.equal(floating.title, "架空モデル市FAQ");
  assert.equal(floating.buttonLabel, "質問する");
  assert.equal(floating.overlayAccepted, true);
});

test("verifyLineSignature validates HMAC-SHA256 signatures in constant time", async () => {
  const secret = "test-channel-secret";
  const body = JSON.stringify({ events: [] });
  const sig = await signLineBody(body, secret);
  assert.equal(await verifyLineSignature(body, sig, secret), true);
  assert.equal(await verifyLineSignature(`${body} `, sig, secret), false);
  assert.equal(await verifyLineSignature(body, sig, "wrong-secret"), false);
  assert.equal(await verifyLineSignature(body, "not-base64!", secret), false);
  assert.equal(await verifyLineSignature(body, "", secret), false);
  assert.equal(await verifyLineSignature(body, sig, ""), false);
});

test("extractLineTextEvents strips userId/groupId/roomId and filters non-text events", () => {
  const events = extractLineTextEvents({
    events: [
      {
        type: "message",
        replyToken: "tok-1",
        source: { type: "user", userId: "U1234567890", groupId: "G1", roomId: "R1" },
        message: { type: "text", text: "  児童手当の手続き  " },
      },
      {
        type: "message",
        replyToken: "tok-2",
        source: { type: "user", userId: "U999" },
        message: { type: "image" },
      },
      {
        type: "follow",
        replyToken: "tok-3",
        source: { type: "user", userId: "U888" },
      },
      {
        type: "message",
        replyToken: "tok-4",
        message: { type: "text", text: "あ".repeat(121) },
      },
    ],
  });
  assert.deepEqual(events, [{ replyToken: "tok-1", text: "児童手当の手続き" }]);
  assert.equal("userId" in events[0], false);
  assert.equal("source" in events[0], false);
});

test("formatLineReplyMessages handles overlay, freshness, contact, clarification, and no-results limits", () => {
  const noResults = formatLineReplyMessages({ query: "存在しない質問", results: [] });
  assert.equal(noResults.length, 1);
  assert.match(noResults[0].text, /見つかりませんでした/);
  assert.ok(noResults[0].quickReply.items.length > 0);

  const faqMessages = formatLineReplyMessages({
    query: "申請",
    now: new Date("2026-12-19T00:00:00Z"),
    results: [
      {
        kind: "faq",
        topic: "子育て",
        scope: "municipality",
        municipalityName: "架空モデル市",
        question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。",
        answer: "転入先の市区町村で申請手続を行ってください。".repeat(40),
        url: "/a-b-26.html",
        sourceUrl: "https://www.soumu.go.jp/",
        localUrl: "https://example.lg.jp/childcare/",
        verifiedAt: "2026-01-01",
        expiresAt: "2026-06-30",
      },
      {
        kind: "faq",
        topic: "医療保険",
        question: "高額療養費制度の申請方法は？",
        answer: "申請手続きです。",
        url: "/c-e-2.html",
      },
    ],
    contacts: [
      {
        kind: "contact",
        question: "架空モデル市 子育て支援課窓口",
        url: "/contacts/lg-childcare.html",
        contact: { phone: "00-0000-0000", hours: "平日8:30〜17:15" },
      },
    ],
    maxTextLength: 400,
  });
  assert.equal(faqMessages.length, 2);
  assert.ok(faqMessages[0].text.length <= 400);
  assert.match(faqMessages[0].text, /【自治体案内（架空モデル市）】/);
  assert.match(faqMessages[0].text, /掲載期限目安（2026-06-30）/);
  assert.match(faqMessages[0].text, /https:\/\/faq\.sorane\.dev\/a-b-26\.html/);
  assert.match(faqMessages[0].text, /https:\/\/example\.lg\.jp\/childcare\//);
  assert.match(faqMessages[1].text, /相談窓口: 架空モデル市 子育て支援課窓口/);
  assert.match(faqMessages[1].text, /電話: 00-0000-0000/);
  assert.ok(faqMessages[1].quickReply.items.length >= 2);
  for (const item of faqMessages[1].quickReply.items) {
    assert.ok(item.action.label.length <= 20);
    assert.ok(item.action.text.length <= 120);
  }

  const piiMsgs = buildLinePiiWarningMessages(["mynumber"]);
  assert.equal(piiMsgs.length, 1);
  assert.match(piiMsgs[0].text, /マイナンバー/);
});

test("createLineWebhookHandler verifies signature, blocks PII without search, and emits zero-PII logs", async () => {
  const secret = "line-secret-xyz";
  const logs = [];
  const searchCalls = [];
  const replyCalls = [];

  const handler = createLineWebhookHandler({
    channelSecret: secret,
    baseUrl: "https://faq.sorane.dev",
    search: async ({ query }) => {
      searchCalls.push(query);
      return {
        results: [{
          kind: "faq",
          question: "児童手当の手続き",
          answer: "転入先の市区町村で申請手続を行ってください。",
          url: "/a-b-26.html",
        }],
      };
    },
    replyClient: async (token, messages) => {
      replyCalls.push({ token, messages });
    },
    logger: (entry) => logs.push(entry),
  });

  // 405 on GET
  const getRes = await handler.handleRequest(new Request("https://faq.sorane.dev/line", { method: "GET" }));
  assert.equal(getRes.status, 405);

  // 401 on bad signature
  const badSigRes = await handler.handleRequest(new Request("https://faq.sorane.dev/line", {
    method: "POST",
    headers: { "content-type": "application/json", "x-line-signature": "bad" },
    body: JSON.stringify({ events: [] }),
  }));
  assert.equal(badSigRes.status, 401);

  // 200 with 1 normal event + 1 PII event
  const payload = JSON.stringify({
    events: [
      {
        type: "message",
        replyToken: "reply-normal",
        source: { type: "user", userId: "U_SECRET_USER_1" },
        message: { type: "text", text: "児童手当" },
      },
      {
        type: "message",
        replyToken: "reply-pii",
        source: { type: "user", userId: "U_SECRET_USER_2" },
        message: { type: "text", text: "マイナンバー 1234-5678-9012 です" },
      },
    ],
  });
  const sig = await signLineBody(payload, secret);
  const okRes = await handler.handleRequest(new Request("https://faq.sorane.dev/line", {
    method: "POST",
    headers: { "content-type": "application/json", "x-line-signature": sig },
    body: payload,
  }));
  assert.equal(okRes.status, 200);
  const data = await okRes.json();
  assert.equal(data.eventCount, 2);
  assert.equal(data.repliedCount, 2);
  assert.equal(data.piiBlockedCount, 1);

  assert.deepEqual(searchCalls, ["児童手当"]);
  assert.equal(replyCalls.length, 2);
  assert.match(replyCalls[0].messages[0].text, /児童手当の手続き/);
  assert.match(replyCalls[1].messages[0].text, /個人情報と思われる情報/);
  assert.doesNotMatch(replyCalls[1].messages[0].text, /1234-5678-9012/);

  const rawLogs = JSON.stringify(logs);
  assert.doesNotMatch(rawLogs, /U_SECRET_USER/);
  assert.doesNotMatch(rawLogs, /reply-normal/);
  assert.doesNotMatch(rawLogs, /1234-5678-9012/);
  assert.doesNotMatch(rawLogs, /児童手当/);
});
