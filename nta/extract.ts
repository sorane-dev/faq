import { execFileSync } from "node:child_process";
import type { Element, ElementContent } from "hast";
import { headingQuestions } from "../crawl.ts";
import { compact, digest, elements, parsePage, text, type Page, type Resource, type Target } from "./sources.ts";

export interface RecordFields {
  title: string;
  question: string;
  answer: string;
  category?: string;
  sourceAsOf?: string;
}

const blockTags = new Set(["article", "div", "section", "p", "dl", "dt", "dd", "li", "tr", "h2", "h3", "h4", "h5"]);
const skippedTags = new Set(["img", "script", "style", "nav", "button", "template", "noscript"]);
const skippedClasses = new Set(["skip", "breadcrumb", "page-header", "contents-feedback"]);

function plain(node: ElementContent, base: string): string {
  if (node.type === "text") return node.value.replace(/[\t\n\r]+/g, " ");
  if (node.type !== "element" || skippedTags.has(node.tagName) ||
      (Array.isArray(node.properties.className) && node.properties.className.some((name) => skippedClasses.has(String(name))))) return "";
  if (node.tagName === "br") return "\n";
  const value = node.children.map((child) => plain(child, base)).join("");
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    const url = URL.parse(node.properties.href, base);
    if (url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
        value.trim() && !node.properties.href.startsWith("#")) return `${value.trim()} <${url.href}>`;
  }
  if (node.tagName === "th" || node.tagName === "td") return compact(value) + "\t";
  return blockTags.has(node.tagName) ? "\n" + value + "\n" : value;
}

function clean(value: string): string {
  return value.split("\n").map((line) => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function dateIn(value: string): string | undefined {
  return value.normalize("NFKC").match(/(?:令和|平成|昭和)\s*(?:\d+|元)\s*年\s*\d+\s*月\s*\d+\s*日\s*現在/)?.[0].replace(/\s/g, "");
}

function article(page: Page): { title: string; body: string } {
  const first = [...elements(page.body, "h1")][0];
  const area = [...elements(page.body)].find((element) => element.properties.id === "bodyArea") ?? page.body;
  return { title: compact(text(first)), body: clean(plain(area, page.url)) };
}

function filing(page: Page, target: Target): RecordFields {
  const id = target.id.split("/Q").at(-1);
  const row = headingQuestions({ type: "root", children: [page.body] }, page.url, true).find((entry) => entry.id === id);
  const anchor = decodeURIComponent(new URL(target.url).hash.slice(1));
  if (!row || ![...elements(page.body)].some((element) => element.properties.id === anchor || element.properties.name === anchor)) {
    throw new Error(`Missing question or anchor: ${target.url}`);
  }
  const answer = row.answer.replace(/^[AＡ][\s:：]+/, "");
  if (!answer) throw new Error(`Missing filing answer: ${target.url}`);
  return { title: row.question, question: row.question, answer, category: article(page).title };
}

export function readHtml(page: Page, target: Target): RecordFields {
  if (target.collection === "filing-faq") return filing(page, target);
  const { title, body } = article(page);
  const sourceAsOf = dateIn(body);
  if (target.collection === "tax-answer") {
    const sourceId = title.normalize("NFKC").match(/^No\s*\.\s*(\d{4}(?:[-−]\d+)?)/i)?.[1].replace("−", "-");
    if (sourceId !== target.id || !body) throw new Error(`Missing Tax Answer code or body: ${target.url}`);
    const category = body.match(/^対象税目\s*\n+([^\n]+)/m)?.[1];
    return { title, question: title, answer: body, category, sourceAsOf };
  }

  const questionHead = /^[【〔\[（(]?\s*(?:照会要旨|質問(?:要旨)?)\s*[】〕\]）)]?\s*$/m;
  const answerHead = /^[【〔\[（(]?\s*(?:回答要旨|回答)\s*[】〕\]）)]?\s*$/m;
  const question = questionHead.exec(body);
  const answer = answerHead.exec(body);
  if (!title || !question || !answer || answer.index <= question.index) throw new Error(`Missing case question or answer: ${target.url}`);
  const questionText = body.slice(question.index + question[0].length, answer.index).trim();
  const answerText = body.slice(answer.index + answer[0].length).trim();
  if (!questionText || !answerText) throw new Error(`Empty case question or answer: ${target.url}`);
  return { title, question: questionText, answer: answerText, category: target.category, sourceAsOf };
}

export function pdfText(resource: Resource): string {
  if (!resource.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error(`Expected PDF: ${resource.url}`);
  const value = execFileSync("pdftotext", ["-layout", "-enc", "UTF-8", "-", "-"], {
    input: resource.bytes, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000,
  }).replace(/\f/g, "\n\n").trim();
  if (!value || !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value)) {
    throw new Error(`No extractable Japanese text: ${resource.url}`);
  }
  return value;
}

export function invoiceNumber(id: string): string {
  return id.normalize("NFKC").replace(/\s/g, "").replace(/[‐‑−]/g, "-").split("-").map(Number).join("-");
}

export function invoiceGuideNumbers(value: string): Set<string> {
  return new Set([...value.normalize("NFKC").matchAll(/^[^\S\n]*問[^\S\n]*(\d+(?:[^\S\n]*[-‐‑−][^\S\n]*\d+)?)(?=[^\S\n]+\S|[^\d\s‐‑−-])/gm)]
    .map((match) => invoiceNumber(match[1])));
}

export function invoiceQuestion(value: string, target: Target): RecordFields {
  const answerMarker = /^\s*[【［\[（(]\s*答\s*[】］\]）)]/m.exec(value);
  if (!answerMarker) throw new Error(`Missing invoice answer: ${target.url}`);
  const front = value.slice(0, answerMarker.index);
  const number = /(?:^|\n)\s*問\s*([0-9０-９]+(?:\s*[-－‐‑−]\s*[0-9０-９]+)?)\s*/.exec(front);
  if (!number || invoiceNumber(number[1]) !== invoiceNumber(target.id)) {
    throw new Error(`Invoice question number does not match ${target.id}: ${target.url}`);
  }
  const question = compact(front.slice(number.index + number[0].length)).replace(/\s*【[^】]*(?:改訂|追加)[^】]*】\s*$/, "");
  const title = front.slice(0, number.index).split("\n").map((line) => line.trim()).filter(Boolean).at(-1)?.replace(/^[（(](.*)[）)]$/, "$1") ?? target.title;
  const answer = value.slice(answerMarker.index + answerMarker[0].length).trim();
  if (!question || !answer) throw new Error(`Empty invoice question or answer: ${target.url}`);
  return { title, question, answer, category: "インボイス制度" };
}

export interface FaqRecord extends RecordFields {
  target: Target;
  sha256: string;
}

export interface PdfRecord {
  target: Target;
  sha256: string;
  text: string;
  bytes: Buffer;
}

export function extract(resource: Resource, target: Target): { faq?: FaqRecord; pdf?: PdfRecord } {
  if (target.format === "html") {
    const page = parsePage(resource);
    return { faq: { ...readHtml(page, target), target, sha256: page.sha256 } };
  }
  const text = pdfText(resource);
  const sha256 = digest(resource.bytes);
  const pdf = { target, sha256, text, bytes: resource.bytes };
  return target.document ? { pdf } : { faq: { ...invoiceQuestion(text, target), target, sha256 }, pdf };
}
