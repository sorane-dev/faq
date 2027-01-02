import { escapeHtml, isSafeUrl } from "@sorane/core";

export const ANSWER_LINK_RE = /<([^<>]+?),\s*(https?:\/\/[^<>\s]+)>/gi;

export function answerText(answer: string): string {
  return answer.replace(ANSWER_LINK_RE, "$1").replace(/\s+/g, " ").trim();
}

export function safeHrefAttr(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return "#";
  return escapeHtml(trimmed);
}
