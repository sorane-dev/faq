#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildOverlayPack,
  validateLgCode,
  writeKnowledgePacks,
  type OverlayPackContactInput,
  type OverlayPackFaqInput,
  type OverlayPackInput,
} from "./packs.ts";

export interface CsvOverlayMeta {
  lgCode: string;
  name: string;
  prefecture: string;
  postalPrefixes?: string[];
  portalUrl?: string;
  packId?: string;
  sourceTitle?: string;
  licenseUrl?: string;
  checkedAt?: string;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function parseCsv(rawText: string): Array<Record<string, string>> {
  const input = String(rawText ?? "").replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw new Error("Unterminated quoted field in CSV");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((values) => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < headers.length; i += 1) {
      const key = headers[i];
      if (!key) continue;
      obj[key] = (values[i] ?? "").trim();
    }
    return obj;
  });
}

export function csvRowsToOverlayInput(
  rows: Array<Record<string, string>>,
  meta: CsvOverlayMeta,
): OverlayPackInput {
  if (!validateLgCode(meta.lgCode)) {
    throw new Error(`Invalid JIS X 0402 lgCode: ${meta.lgCode}`);
  }
  const name = meta.name?.trim();
  const prefecture = meta.prefecture?.trim();
  if (!name || !prefecture) {
    throw new Error("Municipality name and prefecture are required");
  }
  if (!rows.length) {
    throw new Error("CSV contains no data rows");
  }

  const portalUrl = meta.portalUrl?.trim() || "";
  if (portalUrl && !isSafeHttpUrl(portalUrl)) {
    throw new Error(`Invalid portal URL: ${portalUrl}`);
  }

  const seenIds = new Set<string>();
  const faqs: OverlayPackFaqInput[] = [];
  const contacts: OverlayPackContactInput[] = [];
  let fallbackOriginUrl = portalUrl;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const lineNo = i + 2;
    const id = (row.id ?? "").trim();
    const kind = (row.kind ?? "faq").trim().toLowerCase();
    const topic = (row.topic ?? "").trim() || "独自案内";
    const question = (row.question ?? "").trim();
    const answer = (row.answer ?? "").trim();
    if (!id) throw new Error(`Row ${lineNo}: missing id`);
    if (seenIds.has(id)) throw new Error(`Row ${lineNo}: duplicate id "${id}"`);
    seenIds.add(id);

    if (kind !== "faq" && kind !== "contact") {
      throw new Error(`Row ${lineNo} (${id}): kind must be "faq" or "contact", got "${kind}"`);
    }
    if (!question || !answer) {
      throw new Error(`Row ${lineNo} (${id}): question and answer are required`);
    }

    const rawPageUrl = (row.pageUrl || row.localUrl || portalUrl).trim();
    if (!rawPageUrl || !isSafeHttpUrl(rawPageUrl)) {
      throw new Error(`Row ${lineNo} (${id}): valid http(s) pageUrl (or --portal) is required`);
    }
    if (!fallbackOriginUrl) fallbackOriginUrl = rawPageUrl;

    if (kind === "contact") {
      const contact: OverlayPackContactInput = {
        id,
        topic,
        name: question,
        service: answer,
        pageUrl: rawPageUrl,
        ...(row.phone ? { phone: row.phone } : {}),
        ...(row.hours ? { hours: row.hours } : {}),
        ...(row.address ? { address: row.address } : {}),
        ...(row.email ? { email: row.email } : {}),
        ...(row.fax ? { fax: row.fax } : {}),
      };
      contacts.push(contact);
      continue;
    }

    const overrides = (row.overrides ?? "").trim();
    const overrideMode = (row.overrideMode ?? "").trim().toLowerCase();
    if (overrideMode && overrideMode !== "replace" && overrideMode !== "supplement") {
      throw new Error(`Row ${lineNo} (${id}): overrideMode must be "replace" or "supplement"`);
    }
    if (overrideMode && !overrides) {
      throw new Error(`Row ${lineNo} (${id}): overrides is required when overrideMode is set`);
    }

    const faq: OverlayPackFaqInput = {
      id,
      topic,
      question,
      answer,
      pageUrl: rawPageUrl,
      ...(overrides ? { overrides, overrideMode: (overrideMode || "supplement") as "replace" | "supplement" } : {}),
      ...(row.relatedContactId ? { relatedContactId: row.relatedContactId } : {}),
      ...(row.verifiedAt ? { verifiedAt: row.verifiedAt } : {}),
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    };
    faqs.push(faq);
  }

  const sourceUrl = portalUrl || fallbackOriginUrl;
  const licenseUrl = meta.licenseUrl?.trim() || sourceUrl;
  if (!isSafeHttpUrl(licenseUrl)) {
    throw new Error(`Invalid licenseUrl: ${licenseUrl}`);
  }

  const postalPrefixes = (meta.postalPrefixes ?? [])
    .map((p) => p.replace(/[^0-9]/g, ""))
    .filter(Boolean);

  return {
    ...(meta.packId ? { packId: meta.packId } : {}),
    ...(meta.checkedAt ? { checkedAt: meta.checkedAt } : {}),
    municipality: {
      lgCode: meta.lgCode,
      name,
      prefecture,
      ...(postalPrefixes.length ? { postalPrefixes } : {}),
      ...(portalUrl ? { portalUrl } : {}),
    },
    source: {
      id: `lg-${meta.lgCode}`,
      title: meta.sourceTitle?.trim() || `${name} よくある質問`,
      publisher: name,
      url: sourceUrl,
      licenseUrl,
    },
    faqs,
    ...(contacts.length ? { contacts } : {}),
  };
}

function parseCliArgs(argv: string[]) {
  let csvPath = "";
  let lgCode = "";
  let name = "";
  let prefecture = "";
  let postal = "";
  let portalUrl = "";
  let outJson = "";
  let buildOut = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lg-code" && i + 1 < argv.length) lgCode = argv[++i];
    else if (arg === "--name" && i + 1 < argv.length) name = argv[++i];
    else if (arg === "--prefecture" && i + 1 < argv.length) prefecture = argv[++i];
    else if (arg === "--postal" && i + 1 < argv.length) postal = argv[++i];
    else if (arg === "--portal" && i + 1 < argv.length) portalUrl = argv[++i];
    else if (arg === "--out-json" && i + 1 < argv.length) outJson = argv[++i];
    else if (arg === "--build-out" && i + 1 < argv.length) buildOut = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node --import tsx csv-overlay.ts <records.csv> --lg-code <6桁> --name <自治体名> --prefecture <都道府県> [--postal 99900,99901] [--portal https://...] [--out-json <file>] [--build-out <dir>]",
      );
      process.exit(0);
    } else if (!arg.startsWith("-") && !csvPath) {
      csvPath = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!csvPath || !lgCode || !name || !prefecture) {
    throw new Error("Required: <records.csv> --lg-code <6桁> --name <自治体名> --prefecture <都道府県>");
  }
  return { csvPath, lgCode, name, prefecture, postal, portalUrl, outJson, buildOut };
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const raw = readFileSync(resolve(args.csvPath), "utf8");
  const rows = parseCsv(raw);
  const input = csvRowsToOverlayInput(rows, {
    lgCode: args.lgCode,
    name: args.name,
    prefecture: args.prefecture,
    postalPrefixes: args.postal ? args.postal.split(",") : undefined,
    portalUrl: args.portalUrl || undefined,
  });

  if (args.outJson) {
    const dest = resolve(args.outJson);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(input, null, 2)}\n`, "utf8");
    console.log(`Wrote overlay JSON: ${dest}`);
  }
  if (args.buildOut) {
    const pack = buildOverlayPack(input);
    const result = writeKnowledgePacks(resolve(args.buildOut), [pack], input.checkedAt ?? new Date().toISOString().slice(0, 10));
    console.log(`Built overlay pack: ${pack.manifest.packId} (${result.registryPath})`);
  }
  if (!args.outJson && !args.buildOut) {
    process.stdout.write(`${JSON.stringify(input, null, 2)}\n`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
