import { createLineWebhookHandler } from "../../channel-adapter/line.mjs";

const DEFAULT_FAQ_BASE_URL = "https://faq.sorane.dev";
const LINE_REPLY_ENDPOINT = "https://api.line.me/v2/bot/message/reply";

async function searchFaq(baseUrl, query) {
  const endpoint = new URL("/api/search", baseUrl);
  const res = await fetch(endpoint.href, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: endpoint.origin,
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return { results: [] };
  return res.json();
}

async function sendLineReply(accessToken, replyToken, messages) {
  if (!accessToken) {
    throw new Error("LINE_CHANNEL_ACCESS_TOKEN is not configured");
  }
  const res = await fetch(LINE_REPLY_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ replyToken, messages }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`LINE Reply API returned HTTP ${res.status}`);
  }
}

export default {
  async fetch(request, env) {
    const baseUrl = env.FAQ_BASE_URL || DEFAULT_FAQ_BASE_URL;
    const line = createLineWebhookHandler({
      channelSecret: env.LINE_CHANNEL_SECRET,
      baseUrl,
      search: ({ query }) => searchFaq(baseUrl, query),
      replyClient: (replyToken, messages) => sendLineReply(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, messages),
    });
    return line.handleRequest(request);
  },
};
