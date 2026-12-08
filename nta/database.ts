import { DatabaseSync } from "node:sqlite";
import type { FaqRecord, PdfRecord } from "./extract.ts";
import { terms, type Target } from "./sources.ts";

const schema = `
  CREATE TABLE IF NOT EXISTS nta_faq_snapshot (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    started_at TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    license_url TEXT NOT NULL,
    counts_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS nta_faq_pdf (
    id TEXT PRIMARY KEY,
    source_url TEXT NOT NULL UNIQUE,
    index_url TEXT NOT NULL,
    title TEXT NOT NULL,
    edition TEXT,
    document INTEGER NOT NULL CHECK (document IN (0, 1)),
    sha256 TEXT NOT NULL,
    extracted_text TEXT NOT NULL,
    pdf BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS nta_faq (
    collection TEXT NOT NULL CHECK (collection IN ('tax-answer', 'filing-faq', 'tax-case', 'invoice-faq')),
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    category TEXT,
    edition TEXT,
    source_as_of TEXT,
    source_url TEXT NOT NULL,
    index_url TEXT NOT NULL,
    source_sha256 TEXT NOT NULL,
    pdf_id TEXT REFERENCES nta_faq_pdf(id),
    PRIMARY KEY (collection, id)
  ) STRICT;
`;

export function storeSnapshot(
  path: string,
  startedAt: string,
  targets: Target[],
  records: FaqRecord[],
  pdfs: PdfRecord[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  const key = (target: Target) => `${target.collection}/${target.id}`;
  const expected = new Set(targets.filter((target) => !target.document).map(key));
  const expectedPdfs = new Set(targets.filter((target) => target.format === "pdf").map(key));
  for (const { target } of records) {
    if (!expected.delete(key(target))) throw new Error(`Unexpected or duplicate FAQ: ${key(target)}`);
    counts[target.collection] = (counts[target.collection] ?? 0) + 1;
  }
  for (const { target } of pdfs) {
    if (!expectedPdfs.delete(key(target))) throw new Error(`Unexpected or duplicate PDF: ${key(target)}`);
  }
  if (expected.size || expectedPdfs.size || Object.keys(counts).length !== 4) {
    throw new Error(`Incomplete snapshot: ${expected.size} missing FAQs; ${expectedPdfs.size} missing PDFs`);
  }

  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    db.exec(schema);
    const prior = db.prepare("SELECT started_at, counts_json FROM nta_faq_snapshot WHERE id = 1")
      .get() as { started_at: string; counts_json: string } | undefined;
    if (prior && prior.started_at >= startedAt) throw new Error("A newer collection has already been committed");
    if (prior) {
      const priorCounts = JSON.parse(prior.counts_json) as Record<string, number>;
      for (const [collection, count] of Object.entries(counts)) {
        if (count < 0.9 * priorCounts[collection]) throw new Error(`Unexpected drop in ${collection}: ${priorCounts[collection]} -> ${count}`);
      }
    }

    db.exec("DELETE FROM nta_faq; DELETE FROM nta_faq_pdf; DELETE FROM nta_faq_snapshot");
    const insertPdf = db.prepare(`
      INSERT INTO nta_faq_pdf (id, source_url, index_url, title, edition, document, sha256, extracted_text, pdf)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const archive of pdfs) {
      const target = archive.target;
      insertPdf.run(target.id, target.url, target.indexUrl, target.title, target.edition ?? null,
        target.document ? 1 : 0, archive.sha256, archive.text, archive.bytes);
    }
    const insertFaq = db.prepare(`
      INSERT INTO nta_faq (collection, id, title, question, answer, category, edition, source_as_of,
        source_url, index_url, source_sha256, pdf_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const record of records) {
      const target = record.target;
      insertFaq.run(target.collection, target.id, record.title, record.question, record.answer,
        record.category ?? null, target.edition ?? null, record.sourceAsOf ?? null,
        target.url, target.indexUrl, record.sha256, target.format === "pdf" ? target.id : null);
    }
    db.prepare(`
      INSERT INTO nta_faq_snapshot (id, started_at, checked_at, license_url, counts_json)
      VALUES (1, ?, ?, ?, ?)
    `).run(startedAt, new Date().toISOString(), terms, JSON.stringify(counts));
    db.exec("COMMIT");
  } finally {
    // SQLite rolls back the open transaction on close if any insert fails.
    db.close();
  }
  return counts;
}
