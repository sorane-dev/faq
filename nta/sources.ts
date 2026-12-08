import type { Element, Root } from "hast";
import rehypeParse from "rehype-parse";
import { unified } from "unified";
import { createHash } from "node:crypto";
import { getGovernment } from "../fetch-government.ts";

const origin = "https://www.nta.go.jp";
const answerPath = "/taxes/shiraberu/taxanswer/";
const filingPath = "/taxes/shiraberu/shinkoku/qa/";
const casesPath = "/law/shitsugi/";
const invoicePath = "/taxes/shiraberu/zeimokubetsu/shohi/keigenzeiritsu/";
export const terms = origin + "/chuijiko/copy.htm";

export type Collection = "tax-answer" | "filing-faq" | "tax-case" | "invoice-faq";
export interface Target {
  collection: Collection;
  id: string;
  url: string;
  indexUrl: string;
  title: string;
  category?: string;
  edition?: string;
  format: "html" | "pdf";
  document?: true;
}

export interface Resource {
  url: string;
  contentType: string;
  bytes: Buffer;
}
export type LoadResource = (url: string) => Promise<Resource>;

export async function fetchNta(url: string): Promise<Resource> {
  const { url: resolved, headers, bytes } = await getGovernment(url, url.endsWith(".pdf") ? 24 * 1024 * 1024 : 4 * 1024 * 1024);
  return { url: resolved.href, contentType: headers.get("content-type") ?? "", bytes };
}

export interface Page {
  url: string;
  body: Element;
  sha256: string;
}

const parser = unified().use(rehypeParse);
export const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export function* elements(node: Element | Root, tag?: string): Generator<Element> {
  if (node.type === "element" && (!tag || node.tagName === tag)) yield node;
  for (const child of node.children) {
    if (child.type === "element") yield* elements(child, tag);
  }
}

export function text(node: Element): string {
  return node.children.map((child) => child.type === "text" ? child.value : child.type === "element" ? text(child) : "").join("");
}

export function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parsePage(resource: Resource): Page {
  if (!resource.contentType.includes("text/html")) throw new Error(`Expected HTML: ${resource.url}`);
  const preview = resource.bytes.subarray(0, 4096).toString("latin1");
  const charset = (resource.contentType + ";" + preview).match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
  const document = parser.parse(new TextDecoder(charset).decode(resource.bytes));
  const body = new URL(resource.url).pathname === invoicePath + "invoice.htm"
    ? [...elements(document, "body")][0]
    : [...elements(document)].find((element) => element.properties.id === "contents");
  if (!body || ![...elements(body, "h1")].length) throw new Error(`Missing article heading: ${resource.url}`);
  return { url: resource.url, body, sha256: digest(resource.bytes) };
}

function* officialLinks(page: Page) {
  for (const element of elements(page.body, "a")) {
    const href = element.properties.href;
    if (typeof href !== "string") continue;
    const url = URL.parse(href, page.url);
    if (url?.origin !== origin || url.username || url.password) continue;
    url.search = "";
    yield { url, label: compact(text(element)), element };
  }
}

function unique(targets: Target[]): Target[] {
  const byId = new Map<string, Target>();
  for (const target of targets) {
    const previous = byId.get(target.id);
    if (previous && previous.url !== target.url) throw new Error(`Ambiguous ${target.collection} ID ${target.id}`);
    if (!previous) byId.set(target.id, target);
  }
  return [...byId.values()];
}

function requireEntries(targets: Target[], url: string): Target[] {
  const result = unique(targets);
  if (!result.length) throw new Error(`No eligible entries at ${url}`);
  return result;
}

export async function discover(load: LoadResource = fetchNta): Promise<Target[]> {
  const page = async (path: string) => parsePage(await load(origin + path));
  const answer = await page(answerPath + "code/index.htm");
  const taxAnswer: Target[] = [];
  for (const { url, label } of officialLinks(answer)) {
    if (!url.pathname.startsWith(answerPath)) continue;
    const id = url.pathname.match(/\/(\d{4}(?:-\d+)?)\.htm$/)?.[1];
    if (!id && /^\d{4}(?:[-−]\d+)?\s/.test(label.normalize("NFKC"))) {
      throw new Error(`Unknown Tax Answer URL: ${url.href}`);
    }
    if (!id) continue;
    url.hash = "";
    taxAnswer.push({ collection: "tax-answer", id, url: url.href,
      title: label, indexUrl: answer.url, format: "html" });
  }

  const filing = await page(filingPath + "01.htm");
  // The stable index includes the applicable filing year in its introductory text.
  const edition = compact(text(filing.body)).normalize("NFKC").match(/((?:令和|平成)\s*\d+\s*年分)の確定申告/)?.[1].replace(/\s/g, "");
  if (!edition) throw new Error(`Missing filing year: ${filing.url}`);
  const filingFaq: Target[] = [];
  for (const { url, label } of officialLinks(filing)) {
    const id = label.normalize("NFKC").match(/^Q(\d+)/)?.[1];
    if (!url.pathname.startsWith(filingPath) || !id) continue;
    if (!url.hash) throw new Error(`Missing filing question anchor: ${url.href}`);
    filingFaq.push({ collection: "filing-faq", id: `${edition}/Q${id}`, url: url.href,
      title: label, indexUrl: filing.url, edition, format: "html" });
  }

  const cases = await page(casesPath + "01.htm");
  const casesFaq: Target[] = [];
  const caseCategories = new Map<string, string>();
  for (const { url, label } of officialLinks(cases)) {
    if (/^\/law\/shitsugi\/[a-z]+\/01\.htm$/.test(url.pathname)) caseCategories.set(url.pathname, label);
  }
  if (!caseCategories.size) throw new Error(`Missing case categories: ${cases.url}`);
  function caseTarget(url: URL, label: string, indexUrl: string, category?: string): Target {
    const id = url.pathname.slice(casesPath.length).replace(/\.htm$/, "");
    if (!/^[a-z]+\/\d+[a-z]?\/\d+(?:-\d+)?$/.test(id)) throw new Error(`Unknown case URL: ${url.href}`);
    url.hash = "";
    return { collection: "tax-case", id, url: url.href, title: label, indexUrl, category, format: "html" };
  }
  for (const [categoryPath, category] of caseCategories) {
    const index = await page(categoryPath);
    const prefix = categoryPath.slice(0, -6);
    const candidates: Target[] = [];
    for (const { url, label } of officialLinks(index)) {
      if (!url.pathname.startsWith(prefix) || url.pathname === categoryPath || !label) continue;
      candidates.push(caseTarget(url, label, index.url, category));
    }
    casesFaq.push(...requireEntries(candidates, index.url));
  }
  const latestLink = [...officialLinks(cases)].find(({ url }) => url.pathname.startsWith(casesPath + "shinki"));
  if (latestLink) {
    const latest = await page(latestLink.url.pathname);
    for (const { url, label } of officialLinks(latest)) {
      const group = /^\/law\/shitsugi\/([a-z]+)\/\d+[a-z]?\/\d+(?:-\d+)?\.htm$/.exec(url.pathname)?.[1];
      if (group && label) casesFaq.push(caseTarget(url, label, latest.url, caseCategories.get(casesPath + group + "/01.htm")));
    }
  }

  const invoice = await page(invoicePath + "qa_invoice_mokuji.htm");
  const invoiceGuide = await page(invoicePath + "invoice_faq.htm");
  const currentGuide = [...officialLinks(invoiceGuide)].find(({ url, label }) =>
    url.pathname.startsWith(invoicePath) && url.pathname.endsWith(".htm") &&
    label.normalize("NFKC").startsWith("消費税の仕入税額控除制度における適格請求書等保存方式に関するQ&A"));
  if (!currentGuide) throw new Error(`Missing current invoice Q&A guide: ${invoiceGuide.url}`);
  const guide = await page(currentGuide.url.pathname);
  const guidePdf = [...officialLinks(guide)].find(({ url, label }) =>
    url.pathname.startsWith(invoicePath + "pdf/") && url.pathname.endsWith(".pdf") && label.startsWith("一括ダウンロード"));
  if (!guidePdf) throw new Error(`Missing full invoice Q&A PDF: ${guide.url}`);
  const invoiceEdition = currentGuide.label.normalize("NFKC").match(/\(([^()]+(?:改訂|更新))\)/)?.[1];
  if (!invoiceEdition) throw new Error(`Missing revision date for the full invoice Q&A: ${guide.url}`);
  const invoiceFaq: Target[] = [];
  for (const { url, label, element } of officialLinks(invoice)) {
    if (!url.pathname.startsWith(invoicePath + "pdf/qa/")) continue;
    const id = url.pathname.match(/\/(\d+(?:-\d+)?)\.pdf$/i)?.[1];
    if (!id) throw new Error(`Unknown invoice question PDF: ${url.href}`);
    url.hash = "";
    const heading = [...elements(element)].find(({ tagName }) => tagName === "b" || tagName === "strong");
    invoiceFaq.push({ collection: "invoice-faq", id, url: url.href,
      title: heading ? compact(text(heading)) : label.replace(/\s*[（(]PDF[^）)]*[）)]\s*$/i, ""),
      indexUrl: invoice.url, edition: invoiceEdition, format: "pdf" });
  }

  // Preserve the source collections, including supplemental sheets that duplicate revised questions.
  const invoiceDocuments: Target[] = [{
    collection: "invoice-faq", id: guidePdf.url.pathname.split("/").at(-1)!, url: guidePdf.url.href,
    title: currentGuide.label, indexUrl: guide.url, format: "pdf", document: true, edition: invoiceEdition,
  }];
  for (const index of [invoiceGuide, await page(invoicePath + "invoice.htm")]) {
    for (const { url, label } of officialLinks(index)) {
      if (!url.pathname.startsWith(invoicePath + "pdf/") || !url.pathname.endsWith(".pdf") ||
          !/^(インボイスの取扱いに関するご質問|多く寄せられるご質問|消費税の仕入税額控除制度における適格請求書等保存方式に関するQ&A)/.test(label.normalize("NFKC"))) continue;
      url.hash = "";
      invoiceDocuments.push({ collection: "invoice-faq", id: url.pathname.split("/").at(-1)!, url: url.href,
        title: label.replace(/\s*[（(]PDF[^）)]*[）)]\s*$/i, ""), indexUrl: index.url, format: "pdf", document: true });
    }
  }
  return [
    ...requireEntries(taxAnswer, answer.url),
    ...requireEntries(filingFaq, filing.url),
    ...requireEntries(casesFaq, cases.url),
    ...requireEntries(invoiceFaq, invoice.url),
    ...requireEntries(invoiceDocuments, invoice.url),
  ];
}
