import {
  buildClarificationOptions,
  detectSensitiveInput,
  evaluateRecordFreshness,
  safeHref,
} from "../static/local-ai.mjs";

const DEFAULT_BASE_URL = "https://faq.sorane.dev";
const DEFAULT_TOPICS = ["子育て", "医療保険", "年金", "戸籍"];
const PII_KIND_LABELS = Object.freeze({
  mynumber: "マイナンバー",
  "pension-number": "基礎年金番号",
  "credit-card": "クレジットカード番号",
  "mobile-phone": "携帯電話番号",
  "personal-email": "個人メールアドレス",
});
const MAX_LINE_MESSAGES = 5;
const MAX_LINE_TEXT_LENGTH = 5000;
const MAX_LINE_QUICK_REPLIES = 13;
const MAX_QUICK_REPLY_LABEL = 20;
const MAX_QUICK_REPLY_TEXT = 120;

function toUtf8Bytes(rawBody) {
  if (rawBody instanceof Uint8Array) return rawBody;
  if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody);
  return new TextEncoder().encode(String(rawBody ?? ""));
}

function decodeBase64(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    return null;
  }
  try {
    const binary = globalThis.atob(trimmed);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function verifyLineSignature(rawBody, signatureHeader, channelSecret) {
  if (typeof channelSecret !== "string" || !channelSecret) return false;
  if (typeof signatureHeader !== "string" || !signatureHeader.trim()) return false;
  const provided = decodeBase64(signatureHeader);
  if (!provided || provided.byteLength !== 32) return false;

  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.importKey !== "function" || typeof subtle.sign !== "function") {
    throw new Error("Web Crypto subtle API unavailable");
  }
  const key = await subtle.importKey(
    "raw",
    new TextEncoder().encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(await subtle.sign("HMAC", key, toUtf8Bytes(rawBody)));
  return constantTimeEqual(expected, provided);
}

export function extractLineTextEvents(payload, { maxLength = 120 } = {}) {
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const extracted = [];
  for (const event of events) {
    if (event?.type !== "message" || event?.message?.type !== "text") continue;
    const replyToken = typeof event.replyToken === "string" ? event.replyToken.trim() : "";
    const text = typeof event.message.text === "string" ? event.message.text.trim() : "";
    if (!replyToken || !text || text.length > maxLength) continue;
    // Intentionally drop source.userId, source.groupId, source.roomId for zero-PII processing.
    extracted.push({ replyToken, text });
  }
  return extracted;
}

function truncateText(text, maxLength) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function resolvePublicUrl(rawUrl, baseUrl) {
  const safe = safeHref(rawUrl);
  if (safe === "#") return null;
  if (safe.startsWith("/")) {
    try {
      const resolved = new URL(safe, baseUrl);
      return resolved.protocol === "https:" || resolved.protocol === "http:" ? resolved.href : null;
    } catch {
      return null;
    }
  }
  return safe;
}

function toQuickReplyItems(entries) {
  const items = [];
  const seen = new Set();
  for (const entry of entries) {
    if (items.length >= MAX_LINE_QUICK_REPLIES) break;
    const label = truncateText(entry.label, MAX_QUICK_REPLY_LABEL);
    const text = String(entry.text ?? "").trim().slice(0, MAX_QUICK_REPLY_TEXT);
    if (!label || !text || seen.has(text)) continue;
    seen.add(text);
    items.push({
      type: "action",
      action: {
        type: "message",
        label,
        text,
      },
    });
  }
  return items;
}

function formatContactLines(record, baseUrl) {
  const lines = [];
  if (record.scope === "municipality" && record.municipalityName) {
    lines.push(`【自治体案内（${record.municipalityName}）】`);
  }
  lines.push(`相談窓口: ${record.question}`);
  if (record.contact?.phone) lines.push(`電話: ${record.contact.phone}`);
  if (record.contact?.hours) lines.push(`受付時間: ${record.contact.hours}`);
  const detailUrl = resolvePublicUrl(record.url, baseUrl);
  const officialUrl = resolvePublicUrl(record.localUrl || record.agencyUrl || record.sourceUrl, baseUrl);
  if (detailUrl) lines.push(`詳細: ${detailUrl}`);
  if (officialUrl && officialUrl !== detailUrl) lines.push(`公式案内: ${officialUrl}`);
  return lines.join("\n");
}

function formatFaqLines(record, baseUrl, now, maxTextLength) {
  const lines = [];
  if (record.scope === "municipality" && record.municipalityName) {
    lines.push(`【自治体案内（${record.municipalityName}）】`);
  }
  lines.push(record.question);

  const freshness = evaluateRecordFreshness(record, { now });
  if (freshness.status === "expired" && freshness.expiresAt) {
    lines.push(`※掲載期限目安（${freshness.expiresAt}）を過ぎています。最新情報は公式ページでご確認ください。`);
  } else if (freshness.status === "snapshot" && freshness.snapshotAt) {
    lines.push(`※${freshness.snapshotAt}取得の保存版です。最新情報は公式ページでご確認ください。`);
  } else if (freshness.status === "stale" && freshness.verifiedAt) {
    lines.push(`※最終確認日（${freshness.verifiedAt}）から時間が経っています。最新情報は公式ページでご確認ください。`);
  }

  const footerLines = [];
  if (freshness.verifiedAt) footerLines.push(`確認日: ${freshness.verifiedAt}`);
  const pageUrl = resolvePublicUrl(record.url, baseUrl);
  const officialUrl = resolvePublicUrl(record.answerReferralUrl || record.agencyUrl || record.sourceUrl, baseUrl);
  const localUrl = record.scope === "municipality" ? resolvePublicUrl(record.localUrl, baseUrl) : null;
  if (pageUrl) footerLines.push(`回答ページ: ${pageUrl}`);
  if (officialUrl && officialUrl !== pageUrl) footerLines.push(`公式案内: ${officialUrl}`);
  if (localUrl && localUrl !== pageUrl && localUrl !== officialUrl) {
    footerLines.push(`${record.municipalityName || "自治体"}公式: ${localUrl}`);
  }

  const headerText = lines.join("\n");
  const footerText = footerLines.join("\n");
  const overhead = headerText.length + (footerText ? footerText.length + 2 : 0) + 2;
  const answerBudget = Math.max(80, maxTextLength - overhead);
  const answerExcerpt = truncateText(record.answer ?? "", answerBudget);

  const parts = [headerText];
  if (answerExcerpt) parts.push(answerExcerpt);
  if (footerText) parts.push(footerText);
  return truncateText(parts.join("\n\n"), maxTextLength);
}

export function buildLinePiiWarningMessages(kinds = []) {
  const labels = (Array.isArray(kinds) ? kinds : [])
    .map((kind) => PII_KIND_LABELS[kind] ?? kind)
    .filter(Boolean);
  const detail = labels.length ? `（${labels.join("・")}）` : "";
  return [{
    type: "text",
    text: `個人情報と思われる情報${detail}が含まれていたため、検索を行いませんでした。該当箇所を削除してから、手続き名や制度名のみでご質問ください。`,
  }];
}

export function formatLineReplyMessages({
  query = "",
  results = [],
  routing,
  contacts = [],
  baseUrl = DEFAULT_BASE_URL,
  now = new Date(),
  maxMessages = 3,
  maxTextLength = 1000,
} = {}) {
  const safeMaxMessages = Math.max(1, Math.min(MAX_LINE_MESSAGES, Number(maxMessages) || 3));
  const safeMaxText = Math.max(120, Math.min(MAX_LINE_TEXT_LENGTH, Number(maxTextLength) || 1000));
  const list = Array.isArray(results) ? results : [];
  const extraContacts = Array.isArray(contacts) ? contacts : [];

  if (!list.length) {
    const safeBase = resolvePublicUrl(baseUrl, DEFAULT_BASE_URL) ?? DEFAULT_BASE_URL;
    const quickReplyItems = toQuickReplyItems(
      DEFAULT_TOPICS.map((topic) => ({ label: topic, text: topic })),
    );
    return [{
      type: "text",
      text: truncateText(
        `該当する公式FAQや窓口が見つかりませんでした。短いキーワードや制度名でお試しください。\n\n一覧・検索: ${safeBase}`,
        safeMaxText,
      ),
      ...(quickReplyItems.length ? { quickReply: { items: quickReplyItems } } : {}),
    }];
  }

  const messages = [];
  const top = list[0];
  const isContactTop = routing === "matched" || top.kind === "contact" || top.kind === "directory";

  if (isContactTop) {
    messages.push({
      type: "text",
      text: truncateText(formatContactLines(top, baseUrl), safeMaxText),
    });
  } else {
    messages.push({
      type: "text",
      text: formatFaqLines(top, baseUrl, now, safeMaxText),
    });

    const linkedContact = extraContacts[0] ?? list.find((item) => item?.kind === "contact" || item?.kind === "directory");
    if (linkedContact && messages.length < safeMaxMessages) {
      messages.push({
        type: "text",
        text: truncateText(formatContactLines(linkedContact, baseUrl), safeMaxText),
      });
    }
  }

  const clarification = buildClarificationOptions(query, list);
  const quickReplySource = clarification.needed
    ? clarification.topics.map((option) => ({ label: option.topic, text: option.refinedQuery }))
    : list
        .slice(1, 5)
        .filter((item) => item?.kind === "faq" && item?.question)
        .map((item) => ({ label: item.question, text: item.question }));
  const quickReplyItems = toQuickReplyItems(quickReplySource);
  if (quickReplyItems.length) {
    messages[messages.length - 1].quickReply = { items: quickReplyItems };
  }

  return messages.slice(0, safeMaxMessages);
}

function defaultLineLogger(entry) {
  try {
    console.log(JSON.stringify(entry));
  } catch {
    // Logging must never fail webhook handling.
  }
}

export function createLineWebhookHandler({
  channelSecret,
  search,
  baseUrl = DEFAULT_BASE_URL,
  replyClient,
  logger = defaultLineLogger,
} = {}) {
  function emitLog(entry) {
    if (typeof logger !== "function") return;
    try {
      logger(entry);
    } catch {
      // Logging must never fail webhook handling.
    }
  }

  return {
    async handleRequest(request) {
      const started = performance.now();
      if (request.method !== "POST") {
        emitLog({ event: "channel.line", level: "warn", status: 405, eventCount: 0, repliedCount: 0, piiBlockedCount: 0, latencyMs: Math.round(performance.now() - started) });
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }

      const rawBody = new Uint8Array(await request.arrayBuffer());
      const signature = request.headers.get("x-line-signature") ?? "";
      const valid = await verifyLineSignature(rawBody, signature, channelSecret);
      if (!valid) {
        emitLog({ event: "channel.line", level: "warn", status: 401, eventCount: 0, repliedCount: 0, piiBlockedCount: 0, latencyMs: Math.round(performance.now() - started) });
        return Response.json({ error: "Invalid signature" }, { status: 401 });
      }

      let payload;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
      } catch {
        emitLog({ event: "channel.line", level: "warn", status: 400, eventCount: 0, repliedCount: 0, piiBlockedCount: 0, latencyMs: Math.round(performance.now() - started) });
        return Response.json({ error: "Invalid JSON" }, { status: 400 });
      }

      const events = extractLineTextEvents(payload);
      let repliedCount = 0;
      let piiBlockedCount = 0;
      const replies = [];

      for (const { replyToken, text } of events) {
        const pii = detectSensitiveInput(text);
        let messages;
        if (pii.detected) {
          piiBlockedCount += 1;
          messages = buildLinePiiWarningMessages(pii.kinds);
        } else {
          const searchResult = typeof search === "function" ? await search({ query: text }) : { results: [] };
          messages = formatLineReplyMessages({
            query: text,
            results: searchResult?.results ?? [],
            routing: searchResult?.routing,
            contacts: searchResult?.contacts ?? [],
            baseUrl,
          });
        }
        if (typeof replyClient === "function") {
          await replyClient(replyToken, messages);
        }
        replies.push({ messageCount: messages.length, piiBlocked: pii.detected });
        repliedCount += 1;
      }

      emitLog({
        event: "channel.line",
        level: "info",
        status: 200,
        eventCount: events.length,
        repliedCount,
        piiBlockedCount,
        latencyMs: Math.round(performance.now() - started),
      });

      return Response.json({
        ok: true,
        eventCount: events.length,
        repliedCount,
        piiBlockedCount,
        replies,
      }, { status: 200 });
    },
  };
}
