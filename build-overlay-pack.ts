#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOverlayPack, writeKnowledgePacks, type OverlayPackInput } from "./packs.ts";

function parseArgs(argv: string[]) {
  let inputPath: string | undefined;
  let outDir = "dist";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--out" && i + 1 < argv.length) {
      outDir = argv[++i];
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (!arg.startsWith("-") && !inputPath) {
      inputPath = arg;
    } else {
      throw new Error(`Unknown option or unexpected argument: ${arg}`);
    }
  }

  return { inputPath, outDir: resolve(outDir), help };
}

function main() {
  const { inputPath, outDir, help } = parseArgs(process.argv.slice(2));
  if (help || !inputPath) {
    console.log("Usage: node --import tsx build-overlay-pack.ts <overlay-input.json> [--out <dir>]");
    process.exit(help ? 0 : 1);
  }

  const raw = readFileSync(resolve(inputPath), "utf8");
  const input = JSON.parse(raw) as OverlayPackInput;
  const pack = buildOverlayPack(input);
  writeKnowledgePacks(outDir, [pack], pack.manifest.generatedAt);

  console.log(
    JSON.stringify(
      {
        packId: pack.packId,
        kind: pack.manifest.kind,
        extends: pack.manifest.extends,
        version: pack.manifest.version,
        municipality: pack.manifest.municipality,
        counts: pack.manifest.counts,
        manifestPath: `/packs/${pack.packId}/manifest.json`,
        files: pack.manifest.files,
      },
      null,
      2,
    ),
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
