import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { storeSnapshot } from "./database.ts";
import { extract, invoiceGuideNumbers, invoiceNumber, type FaqRecord, type PdfRecord } from "./extract.ts";
import { discover, fetchNta, type LoadResource, type Target } from "./sources.ts";

export async function collectNtaDatabase(path: string, load: LoadResource = fetchNta): Promise<void> {
  const startedAt = new Date().toISOString();
  const targets = await discover(load);
  const resources = new Map<string, Target[]>();
  for (const target of targets) {
    const url = new URL(target.url);
    url.hash = "";
    const group = resources.get(url.href);
    if (group) group.push(target);
    else resources.set(url.href, [target]);
  }
  console.log(`Discovered ${targets.length} records in ${resources.size} official resources`);

  const records: FaqRecord[] = [];
  const pdfs: PdfRecord[] = [];
  const errors: Error[] = [];
  const queue = resources.entries();
  let completed = 0;
  async function collect() {
    for (const [url, group] of queue) {
      try {
        const resource = await load(url);
        for (const target of group) {
          const { faq, pdf } = extract(resource, target);
          if (faq) records.push(faq);
          if (pdf) pdfs.push(pdf);
        }
      } catch (cause) {
        errors.push(new Error(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`));
      }
      if (++completed % 100 === 0) console.log(`Processed ${completed}/${resources.size}`);
    }
  }
  // The existing fetcher spaces request starts per host and honors robots.txt.
  await Promise.all(Array.from({ length: 5 }, () => collect()));
  if (errors.length) throw new AggregateError(errors, `${errors.length} resources failed; the database was left intact`);

  const guide = pdfs.find(({ target }) => target.document && target.edition);
  if (!guide) throw new Error("Missing full invoice Q&A guide");
  const numberedQuestions = invoiceGuideNumbers(guide.text);
  const indexedQuestions = new Set(records.filter(({ target }) => target.collection === "invoice-faq")
    .map(({ target }) => invoiceNumber(target.id)));
  if (numberedQuestions.size !== indexedQuestions.size || [...indexedQuestions].some((id) => !numberedQuestions.has(id))) {
    throw new Error("Invoice Q&A index and full PDF disagree; the database was left intact");
  }

  await mkdir(dirname(path), { recursive: true });
  const counts = storeSnapshot(path, startedAt, targets, records, pdfs);
  console.log(JSON.stringify({ database: path, counts, pdfs: pdfs.length }));
}

if (import.meta.main) {
  await collectNtaDatabase(process.argv[2] ?? join(import.meta.dirname, "..", ".sorane", "nta-faq.sqlite3"));
}
