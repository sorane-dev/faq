import { collectCandidateSources } from "./candidates.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Element, Root } from "hast";
import rehypeParse from "rehype-parse";
import { unified } from "unified";
import { findCatalogResource } from "./catalog.ts";
import { getGovernment, getHtml } from "./fetch-government.ts";
import { governmentUrl, govbotSource, type Collection, type Entry, type FaqSource, type Snapshot } from "./model.ts";
import { collectMunicipalChatbots } from "./municipal-chatbots.ts";

const html = unified().use(rehypeParse);
const digital = "https://www.digital.go.jp";
const mhlw = "https://www.mhlw.go.jp";
const skipped = new Set(["button", "iframe", "img", "nav", "script", "style", "svg", "template"]);
const blocks = new Set(["dd", "div", "dl", "dt", "li", "ol", "p", "section", "table", "tr", "ul"]);

function* elements(node: Element | Root, tags?: Set<string>): Generator<Element> {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (!tags || tags.has(child.tagName)) yield child;
    yield* elements(child, tags);
  }
}

function content(node: Element, base?: string): string {
  if (skipped.has(node.tagName) || node.properties.hidden === true) return "";
  if (node.tagName === "br") return "\n";
  const text = node.children.map((child) =>
    child.type === "text" ? child.value.replace(/[\t\n\r]+/g, " ") : child.type === "element" ? content(child, base) : "",
  ).join("");
  if (node.tagName === "a" && base && typeof node.properties.href === "string" && text.trim()) {
    const url = governmentUrl(node.properties.href, base);
    if (url) return `<${text.trim().replace(/[<>]/g, "")}, ${url.replace(/[<>]/g, encodeURIComponent)}>`;
  }
  if (node.tagName === "td" || node.tagName === "th") return text + "　";
  return blocks.has(node.tagName) ? "\n" + text + "\n" : text;
}

function clean(value: string): string {
  return value.split("\n").map((line) => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function idOf(node: Element | undefined): string | undefined {
  const id = node?.properties.id ?? node?.properties.name;
  return typeof id === "string" && id ? id : undefined;
}

interface Question {
  id: string;
  question: string;
  answer: string;
  anchor?: string;
}

const questionHeading = /^Q(\d+(?:-\d+)*)(?![\d-])[.：:]?\s*(\S.*)$/i;
const answerHeading = /^A(\d+(?:-\d+)*)$/i;
const unnumberedQuestionHeading = /^Q[.：:]\s*(\S.*)$/i;
const answerPrefix = /^[AＡ][.：:]\s*/;

export function headingQuestions(document: Root, url: string, answerFollowsQuestion = false): Question[] {
  const headings = new Set(["h2", "h3", "h4", "h5", "h6"]);
  const results: Question[] = [];
  for (const parent of elements(document)) {
    const children = parent.children.filter((node): node is Element => node.type === "element");
    let pending: { id: string; question: string; anchor?: string; answer?: string[]; answerLevel?: number } | undefined;
    function finish() {
      if (!pending) return;
      const answer = clean(pending.answer?.join("") ?? "");
      if (answer) {
        const { id, question, anchor } = pending;
        results.push({ id, question, anchor, answer });
      }
      pending = undefined;
    }
    for (const child of children) {
      if (headings.has(child.tagName)) {
        const label = clean(content(child)).replace(/[ＱＡ０-９－：]/g, (char) => char.normalize("NFKC"));
        const level = Number(child.tagName[1]);
        const question = questionHeading.exec(label);
        const answer = answerHeading.exec(label);
        if (answer && pending?.id === answer[1]) {
          pending.answer = [];
          pending.answerLevel = level;
          continue;
        }
        if (!question && !answer && pending?.answer && level > (pending.answerLevel ?? 6)) {
          pending.answer.push("\n" + content(child, url) + "\n");
          continue;
        }
        finish();
        if (question) pending = {
          id: question[1], question: question[2], anchor: idOf(child),
          answer: answerFollowsQuestion ? [] : undefined,
          answerLevel: answerFollowsQuestion ? level : undefined,
        };
      } else {
        pending?.answer?.push(content(child, url));
      }
    }
    finish();
  }
  return results;
}

export function unnumberedHeadingQuestions(document: Root, url: string): Question[] {
  const headings = new Set(["h2", "h3", "h4", "h5", "h6"]);
  const results: Question[] = [];
  for (const parent of elements(document)) {
    const children = parent.children.filter((node): node is Element => node.type === "element");
    let sectionAnchor: string | undefined;
    let sectionLevel: number | undefined;
    let pending: { question: string; anchor?: string; answer: string[]; answerLevel: number } | undefined;
    function finish() {
      if (!pending) return;
      const answer = clean(pending.answer.join("")).replace(answerPrefix, "");
      if (answer) {
        results.push({ id: String(results.length + 1), question: pending.question, anchor: pending.anchor, answer });
      }
      pending = undefined;
    }
    for (const child of children) {
      if (headings.has(child.tagName)) {
        const label = clean(content(child)).replace(/[ＱＡ０-９－：．]/g, (char) => char.normalize("NFKC"));
        const level = Number(child.tagName[1]);
        const question = unnumberedQuestionHeading.exec(label);
        if (!question && pending && level > pending.answerLevel) {
          pending.answer.push("\n" + content(child, url) + "\n");
          continue;
        }
        finish();
        if (question) {
          pending = {
            question: question[1],
            anchor: idOf(child) ?? sectionAnchor,
            answer: [],
            answerLevel: level,
          };
        } else if (sectionLevel === undefined || level <= sectionLevel || idOf(child)) {
          sectionAnchor = idOf(child);
          sectionLevel = level;
        }
      } else if (pending) {
        pending.answer.push(content(child, url));
      }
    }
    finish();
  }
  return results;
}

export function tableQuestions(document: Root, url: string): Question[] {
  const out: Question[] = [];
  let pending: { id: string; question: string; anchor?: string } | undefined;
  const parents = new Map<Element, Element>();
  for (const parent of elements(document)) {
    for (const child of parent.children) {
      if (child.type === "element") parents.set(child, parent);
    }
  }
  for (const row of elements(document, new Set(["tr"]))) {
    const cells = row.children.filter((node): node is Element =>
      node.type === "element" && (node.tagName === "td" || node.tagName === "th"));
    if (cells.length !== 2) continue;
    const label = clean(content(cells[0])).normalize("NFKC");
    const question = /^Q(\d+)$/.exec(label);
    if (question) {
      const table = parents.get(parents.get(row)!);
      pending = {
        id: question[1], question: clean(content(cells[1])),
        anchor: idOf(cells[0]) ?? idOf(row) ?? idOf(table),
      };
    } else if (pending && (label === "A" || label === "A" + pending.id)) {
      const answer = clean(content(cells[1], url));
      if (answer && pending.question) out.push({ ...pending, answer });
      pending = undefined;
    }
  }
  return out;
}

function hasClass(node: Element, name: string): boolean {
  return Array.isArray(node.properties.className) && node.properties.className.includes(name);
}

export function definitionQuestions(document: Root, url: string): Question[] {
  const results: Question[] = [];
  for (const list of elements(document, new Set(["dl"]))) {
    if (!hasClass(list, "faq-list")) continue;
    let pending: { id: string; question: string; anchor?: string } | undefined;
    for (const node of list.children) {
      if (node.type !== "element") continue;
      const children = node.children.filter((child): child is Element => child.type === "element");
      const label = children.find((child) => hasClass(child, "faq-head") || hasClass(child, "q-head") || hasClass(child, "a-head"));
      const body = children.find((child) => hasClass(child, "q-body") || hasClass(child, "a-body"));
      const code = label ? clean(content(label)).normalize("NFKC") : "";
      const question = /^Q(\d+(?:-\d+)*)$/i.exec(code);
      if (question && body) {
        pending = { id: question[1], question: clean(content(body)), anchor: idOf(node) };
      } else if (pending && answerHeading.exec(code)?.[1] === pending.id && body) {
        const answer = clean(content(body, url));
        if (answer && pending.question) results.push({ ...pending, answer });
        pending = undefined;
      } else {
        pending = undefined;
      }
    }
  }
  return results;
}

function pageLinks(document: Root, base: string, pattern: RegExp): string[] {
  const urls = new Set<string>();
  for (const anchor of elements(document, new Set(["a"]))) {
    const href = anchor.properties.href;
    const url = typeof href === "string" && governmentUrl(href, base);
    if (!url) continue;
    const target = new URL(url);
    if (target.origin === new URL(base).origin && pattern.test(target.pathname)) {
      target.hash = "";
      target.search = "";
      urls.add(target.href);
    }
  }
  return [...urls];
}

async function readPage(url: string) {
  const page = await getHtml(url);
  return { url: page.url, document: html.parse(page.text) };
}

async function collectGovbot(): Promise<Snapshot> {
  const page = await readPage(govbotSource.url);
  const faq = [...elements(page.document)].filter((node) =>
    hasClass(node, "faq-box"));
  if (faq.length !== 1) throw new Error("Expected a single Govbot download section");
  const links = [...elements(faq[0], new Set(["a"]))].flatMap((node) => {
    const href = typeof node.properties.href === "string" && governmentUrl(node.properties.href, page.url);
    return href && new URL(href).origin === new URL(page.url).origin && /\.xlsx$/i.test(new URL(href).pathname) ? [href] : [];
  });
  const date = clean(content(faq[0])).normalize("NFKC").match(/(令和|平成)(元|\d+)年\s*(\d+)月\s*(\d+)日/);
  if (links.length !== 1 || !date) throw new Error("Could not identify the current Govbot workbook and publication date");
  const year = (date[1] === "令和" ? 2018 : 1988) + (date[2] === "元" ? 1 : Number(date[2]));
  const published = [year, date[3].padStart(2, "0"), date[4].padStart(2, "0")].join("-");
  const { bytes } = await getGovernment(links[0], 8 * 1024 * 1024);
  const temp = await mkdtemp(join(tmpdir(), "sorane-govbot-"));
  try {
    const file = join(temp, "govbot.xlsx");
    await writeFile(file, bytes);
    const snapshot = JSON.parse(execFileSync("python3", [
      join(import.meta.dirname, "import-govbot.py"), file, "--published", links[0], published,
    ], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })) as Snapshot;
    if (snapshot.entries.length < 4000) throw new Error("Unexpectedly small Govbot workbook");
    return snapshot;
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
}

async function collectPages(): Promise<{ sources: FaqSource[]; entries: Entry[] }> {
  const sources: FaqSource[] = [];
  const entries: Entry[] = [];
  const seen = new Set<string>();
  const digitalTerms = digital + "/copyright-policy";
  const myn = await readPage(digital + "/policies/mynumber/explanation");
  const account = await readPage(digital + "/policies/account_registration");
  const mynLinks = pageLinks(myn.document, myn.url, /^\/policies\/mynumber_faq_\d+$/);
  const accountLinks = pageLinks(account.document, account.url, /^\/policies\/account_registration\/faq-(?:program|registration|utilization)(?:\/[\w-]+)?$/);
  if (mynLinks.length < 9 || accountLinks.length < 3) throw new Error("An official FAQ directory is incomplete");

  async function collect(url: string, publisher: string, license: string, topic: string,
                         parse: typeof headingQuestions, minimum = 1, catalogUrl?: string) {
    const page = await readPage(url);
    if (seen.has(page.url)) return;
    seen.add(page.url);
    const title = [...elements(page.document, new Set(["h1"]))].map((node) => clean(content(node))).find(Boolean);
    const questions = parse(page.document, page.url);
    if (!title || questions.length < minimum) throw new Error(`Unexpected FAQ layout or empty result: ${url}`);
    const id = "faq-" + createHash("sha256").update(page.url).digest("hex").slice(0, 12);
    const labels = new Set<string>();
    for (const item of questions) {
      if (labels.has(item.id)) throw new Error(`Duplicate Q${item.id} on ${url}`);
      labels.add(item.id);
      const sourceUrl = new URL(page.url);
      if (item.anchor) sourceUrl.hash = encodeURIComponent(item.anchor);
      entries.push({
        id: `${id}-q${item.id}`, topic, question: item.question, answer: item.answer,
        sourceId: id, sourceUrl: sourceUrl.href, originalId: `Q${item.id}`,
      });
    }
    sources.push({ id, title, publisher, license, url: page.url, catalogUrl });
    console.log(`${publisher} / ${title}: ${questions.length} FAQs`);
  }

  for (const url of mynLinks) await collect(url, "デジタル庁", digitalTerms, "マイナンバー", headingQuestions);
  for (const url of accountLinks) {
    const parse = url.endsWith("/pension-confirm")
      ? (page: Root, source: string) => headingQuestions(page, source, true) : headingQuestions;
    await collect(url, "デジタル庁", digitalTerms, "公金受取口座", parse);
  }
  await collect(digital + "/policies/moving_onestop_service/faq-01",
    "デジタル庁", digitalTerms, "引越し手続き", headingQuestions, 10);
  await collect(digital + "/press/20261225_01/FAQ",
    "デジタル庁", digitalTerms, "マイナンバー", unnumberedHeadingQuestions, 10);
  await collect(mhlw + "/stf/newpage_40406.html", "厚生労働省", mhlw + "/chosakuken/index.html", "医療保険", tableQuestions, 30);

  const ppc = "https://www.ppc.go.jp";
  const ppcTerms = ppc + "/notice/kiyaku/";
  await collect(ppc + "/personalinfo/faq/APPI_QA/", "個人情報保護委員会", ppcTerms, "個人情報保護", definitionQuestions, 100);

  const textbook = await findCatalogResource(
    "mext_20140912_0825", /^https:\/\/www\.mext\.go\.jp\/a_menu\/shotou\/kyoukasho\/[^/?#]+\.htm$/,
  );
  await collect(textbook.url, "文部科学省", "https://www.mext.go.jp/b_menu/1351168.htm",
    "教育・教科書", tableQuestions, 10, textbook.catalogUrl);

  return { sources, entries };
}

if (import.meta.main) {
  const output = process.argv[2] ?? join(import.meta.dirname, ".sorane", "collection.json");
  const [govbot, { sources, entries }, municipalChatbots] = await Promise.all([
    collectGovbot(),
    collectPages(),
    collectMunicipalChatbots(),
  ]);
  const additional = await collectCandidateSources([...govbot.entries, ...entries], sources);
  const collection: Collection = {
    checkedAt: new Date().toISOString(),
    govbot,
    sources: [...sources, ...additional.sources],
    entries: [...entries, ...additional.entries],
    references: additional.references,
    municipalChatbots,
  };
  await mkdir(dirname(output), { recursive: true });
  const temporary = output + "." + process.pid + ".tmp";
  await writeFile(temporary, JSON.stringify(collection));
  await rename(temporary, output);
  console.log(`Collected ${govbot.entries.length + collection.entries.length} records and ${municipalChatbots.entries.length} municipal chatbots from ${1 + collection.sources.length} official sources`);
}
