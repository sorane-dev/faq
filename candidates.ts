import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getHtml, RequestError } from "./fetch-government.ts";
import { governmentUrl, type CandidateSource, type Entry, type FaqSource, type SourceReference } from "./model.ts";

interface Question {
  question: string;
  answer: string;
  anchor: string | null;
}

interface Extracted {
  url: string;
  title?: string;
  questions: Question[];
  links?: { href: string; title: string }[];
  snapshotAt?: string;
}

interface CrawlInput {
  url: string;
  title: string;
  file: string;
  kind: CandidateSource["kind"];
  layout?: "mhlw-benefits";
}

const mhlwBenefits = new Map([
  ["0000139508", "雇用保険"],
  ["0000158500", "育児休業等給付"],
  ["0000158665", "介護休業給付"],
  ["0000197028", "教育訓練給付"],
].map(([page, topic]) => [
  `https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/${page}.html`,
  { topic, terms: "https://www.mhlw.go.jp/chosakuken/index.html" },
]));

const policies = [
  { scope: "https://shinsei.e-gov.go.jp/contents/", terms: "https://www.e-gov.go.jp/terms/", topic: "電子申請" },
  { scope: "https://www.cfa.go.jp/policies/kokoseido/jidouteate/faq", terms: "https://www.cfa.go.jp/copyright-policy/", topic: "子育て" },
  { scope: "https://www.moj.go.jp/isa/", terms: "https://www.moj.go.jp/isa/copyright/index2.html", topic: "出入国・在留" },
  { scope: "https://www.moj.go.jp/MINJI/", terms: "https://www.moj.go.jp/hisho06_00280.html", topic: "戸籍" },
  { scope: "https://houmukyoku.moj.go.jp/homu/", terms: "https://houmukyoku.moj.go.jp/homu/static/qanda_index.html", topic: "登記・供託" },
  { scope: "https://www.caa.go.jp/policies/policy/representation/fair_labeling/faq/", terms: "https://www.caa.go.jp/terms_of_use/", topic: "消費生活" },
  { scope: "https://www.jftc.go.jp/", terms: "https://www.jftc.go.jp/kiyaku/index.html", topic: "公正取引" },
  { scope: "https://www.jma.go.jp/jma/kishou/know/faq/", terms: "https://www.jma.go.jp/jma/kishou/info/coment.html", topic: "気象・防災" },
  { scope: "https://www.nenkin.go.jp/section/faq/", terms: "https://www.nenkin.go.jp/info/aboutweb/aboutsite.html", topic: "年金" },
  { scope: "https://www.e-tax.nta.go.jp/toiawase/", terms: "https://www.e-tax.nta.go.jp/chuijiko/chosakuken.htm", topic: "税" },
] as const;

export function reusablePolicy(url: string) {
  return mhlwBenefits.get(url) ?? policies.find(({ scope }) => url.startsWith(scope) &&
    (scope.endsWith("/") || url.length === scope.length || url[scope.length] === "/"));
}

const kindValues = new Set(["faq", "contact", "article", "index", "pdf", "review", "unavailable"]);

export function parseCandidateManifest(input: string): CandidateSource[] {
  const seen = new Set<string>();
  return input.trim().split("\n").map((line) => {
    const seed = JSON.parse(line) as CandidateSource;
    const url = governmentUrl(seed.url);
    if (!url || !url.startsWith("https:") || url !== seed.url || new URL(url).hash ||
        !seed.title || !seed.publisher || !kindValues.has(seed.kind) || seen.has(url)) {
      throw new Error(`Invalid or duplicate candidate source: ${seed.url}`);
    }
    seen.add(url);
    return seed;
  });
}

function key(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

function reference(source: CandidateSource): SourceReference {
  const status = source.kind === "unavailable" ? "unavailable" : "linked";
  return { ...source, status };
}

function originalLink(url: string, anchor: string | null): string {
  if (!anchor) return url;
  const link = new URL(url);
  link.hash = encodeURIComponent(anchor);
  return link.href;
}

export function mergeCandidateFaq(
  seeds: CandidateSource[],
  priorEntries: Entry[],
  existingSources: FaqSource[],
  results: Map<string, Extracted>,
  failures: Set<string>,
  checkedAt: string,
): { references: SourceReference[]; sources: FaqSource[]; entries: Entry[] } {
  const references: SourceReference[] = [];
  const sources: FaqSource[] = [];
  const entries: Entry[] = [];
  const existingUrls = new Set(existingSources.map(({ url }) => url.split("#", 1)[0]));
  const seen = new Set(priorEntries.map(({ question, answer }) => key(question) + "\0" + key(answer)));

  for (const seed of seeds) {
    const page = results.get(seed.url);
    const item = reference(seed);
    if (failures.has(seed.url)) {
      item.status = "unavailable";
      item.checkedAt = checkedAt;
    }
    references.push(item);
    if (!page) continue;
    item.status = "linked";
    item.checkedAt = page.snapshotAt ?? checkedAt;
    item.title = page.title || seed.title;
    if (!page.questions.length || existingUrls.has(page.url)) continue;
    item.kind = "faq";

    const policy = reusablePolicy(page.url);
    if (!policy) {
      item.questions = page.questions.map((q) => ({ title: q.question, url: originalLink(page.url, q.anchor) }));
      continue;
    }

    const id = "jp-" + hash(page.url);
    const fresh: Entry[] = [];
    for (const q of page.questions) {
      const signature = key(q.question) + "\0" + key(q.answer);
      if (seen.has(signature)) continue;
      seen.add(signature);
      const originalId = q.anchor || hash(key(q.question));
      fresh.push({
        id: id + "-" + hash(key(q.question)),
        topic: policy.topic, question: q.question, answer: q.answer,
        sourceId: id, sourceUrl: originalLink(page.url, q.anchor), originalId,
      });
    }
    if (!fresh.length) continue;
    item.status = "collected";
    item.license = policy.terms;
    existingUrls.add(page.url);
    entries.push(...fresh);
    if (page.snapshotAt) item.snapshotAt = page.snapshotAt;
    sources.push({ id, title: item.title, publisher: seed.publisher, url: page.url, license: policy.terms,
      ...(page.snapshotAt ? { snapshotAt: page.snapshotAt } : {}) });
  }
  return { references, sources, entries };
}

async function crawlPages(seeds: CandidateSource[], directory: string) {
  const byOrigin = Map.groupBy(seeds, ({ url }) => new URL(url).origin);
  const groups = byOrigin.values();
  const inputs: CrawlInput[] = [];
  const parents = new Map<string, string[]>();
  const failures = new Set<string>();
  const robotsForbidden = new Set<string>();

  async function consumeOrigin() {
    for (const group of groups) {
      for (const seed of group) {
        try {
          const page = await getHtml(seed.url);
          const requests = parents.get(page.url);
          if (requests) {
            requests.push(seed.url);
            continue;
          }
          const file = join(directory, hash(page.url) + ".html");
          await writeFile(file, page.text);
          parents.set(page.url, [seed.url]);
          inputs.push({
            url: page.url, title: seed.title, file, kind: seed.kind,
            layout: mhlwBenefits.has(page.url) ? "mhlw-benefits" : undefined,
          });
        } catch (error) {
          failures.add(seed.url);
          if (error instanceof RequestError && error.status === 403 && error.url.pathname === "/robots.txt") {
            robotsForbidden.add(seed.url);
          }
          console.warn(`Candidate FAQ: ${seed.url}: ${error instanceof Error ? error.message : error}`);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: 18 }, consumeOrigin));
  const output = execFileSync("python3", [join(import.meta.dirname, "extract-candidates.py")], {
    input: inputs.map((input) => JSON.stringify(input) + "\n").join(""),
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  }).trim();
  const results = new Map<string, Extracted>();
  for (const line of output ? output.split("\n") : []) {
    const page = JSON.parse(line) as Extracted;
    for (const url of parents.get(page.url) ?? []) results.set(url, page);
  }
  return { results, failures, robotsForbidden };
}

export function useSavedCandidatePages(seeds: CandidateSource[], results: Map<string, Extracted>,
  robotsForbidden: Set<string>, saved: { publisher: string; license: string; snapshotAt: string; pages: Extracted[] }) {
  for (const page of saved.pages) {
    if (results.has(page.url) || !robotsForbidden.has(page.url)) continue;
    const seed = seeds.find(({ kind, url }) => kind === "faq" && url === page.url);
    if (seed?.publisher !== saved.publisher || reusablePolicy(page.url)?.terms !== saved.license) continue;
    results.set(page.url, { ...page, snapshotAt: saved.snapshotAt });
    console.log(`Candidate FAQ: retained ${page.questions.length} answers collected on ${saved.snapshotAt}: ${page.url}`);
  }
}

const linkScopes = [
  {
    origin: "https://www.nenkin.go.jp",
    index: /^\/section\/faq\//,
    question: /^\/section\/faq\/.+\/\d{8}[^/]*\.html$/,
  },
  {
    origin: "https://faq.myna.go.jp",
    index: /^\/(?:category\/show(?:\/\d+)?|)$/,
    question: /^\/faq\/show\/\d+$/,
  },
  {
    origin: "https://www.e-tax.nta.go.jp",
    index: /^\/toiawase\/(?:yokuaru\.htm|(?:qa|faq)\/.+)$/,
    question: /^\/toiawase\/(?:qa|faq)\/.+\.html?$/,
  },
];

function indexScope(url: string) {
  const { origin, pathname } = new URL(url);
  return linkScopes.find((scope) => origin === scope.origin && scope.index.test(pathname));
}

export function discoverCandidatePages(seeds: CandidateSource[], results: Map<string, Extracted>) {
  const known = new Set(seeds.map(({ url }) => url));
  const counts = new Map<string, number>();
  const found: CandidateSource[] = [];
  for (const seed of seeds) {
    if (seed.kind !== "index") continue;
    const scope = indexScope(seed.url);
    const page = results.get(seed.url);
    if (!scope || !page?.links || indexScope(page.url) !== scope) continue;
    for (const { href, title } of page.links) {
      if ((counts.get(scope.origin) ?? 0) >= 80) break;
      const absolute = governmentUrl(href, page.url);
      if (!absolute) continue;
      const url = new URL(absolute);
      if (url.origin !== scope.origin || !scope.question.test(url.pathname)) continue;
      url.hash = "";
      url.search = scope.origin === "https://faq.myna.go.jp" ? "site_domain=default" : "";
      if (known.has(url.href)) continue;
      known.add(url.href);
      counts.set(scope.origin, (counts.get(scope.origin) ?? 0) + 1);
      found.push({ url: url.href, title, publisher: seed.publisher, kind: "review" });
    }
  }
  return found;
}

export async function collectCandidateSources(priorEntries: Entry[], existingSources: FaqSource[]) {
  const seeds = parseCandidateManifest(await readFile(join(import.meta.dirname, "candidate-sources.jsonl"), "utf8"));
  // Indexes, articles, PDF files and directories retain their audited URLs in the source catalogue.
  // Recheck previous retrieval failures alongside the HTML FAQ candidates.
  const targets = seeds.filter(({ kind, url }) => kind === "faq" || kind === "review" ||
    (kind === "unavailable" && !/\.pdf$/i.test(new URL(url).pathname)));
  const directory = await mkdtemp(join(tmpdir(), "sorane-official-faq-"));
  try {
    const indexes = seeds.filter(({ kind, url }) => kind === "index" && indexScope(url));
    const first = await crawlPages([...targets, ...indexes], directory);
    const discovered = discoverCandidatePages(seeds, first.results);
    const next = await crawlPages(discovered, directory);
    const results = new Map([...first.results, ...next.results]);
    const failures = new Set([...first.failures, ...next.failures]);
    for (const file of ["./source-snapshots/jftc.json", "./source-snapshots/shinsei-egov.json"]) {
      const saved = JSON.parse(await readFile(new URL(file, import.meta.url), "utf8"));
      useSavedCandidatePages(seeds, results, first.robotsForbidden, saved);
    }
    for (const item of discovered) {
      if (results.get(item.url)?.questions.length) item.kind = "faq";
    }
    const checkedAt = new Date().toISOString();
    const added = mergeCandidateFaq([...seeds, ...discovered], priorEntries, existingSources, results, failures, checkedAt);
    const missingBenefits = [...mhlwBenefits.keys()].filter((url) => !results.get(url)?.questions.length);
    if (missingBenefits.length) {
      throw new Error(`MHLW benefit FAQ extraction incomplete: ${missingBenefits.join(", ")}`);
    }
    const previouslyConfirmed = targets.filter(({ kind }) => kind === "faq").length;
    const stillConfirmed = targets.filter(({ kind, url }) => kind === "faq" && results.get(url)?.questions.length).length;
    // A systemic access or layout regression should leave the last successful release in place.
    if (stillConfirmed * 2 < previouslyConfirmed || !added.entries.length) {
      throw new Error(`Candidate extraction incomplete: ${stillConfirmed}/${previouslyConfirmed} FAQ pages and ${added.entries.length} reusable answers`);
    }
    console.log(`Candidate FAQ: ${added.entries.length} new answers, ${added.references.length} sources, ${failures.size} retrieval errors`);
    return added;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
