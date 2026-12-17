#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAQ_DIR = path.resolve(HERE, "..");
const DEFAULT_DIST_DIR = path.resolve(FAQ_DIR, "dist");
const DEFAULT_OUT_DIR = path.resolve(HERE, "build");
const ZIP_UNPACKED_LIMIT_BYTES = 200 * 1024 * 1024;
const WEBMCP_SPECIFIER = "@sorane/search/assets/webmcp.mjs";
const AI_ANSWER_SPECIFIER = "@sorane/search/assets/ai-answer.mjs";

const FAQ_RUNTIME_FILES = [
  "aws/handler.mjs",
  "aws/static-assets.mjs",
  "worker.mjs",
  "semantic.mjs",
  "bedrock.mjs",
  "question-relevance/policy.mjs",
  "contact-routing/rank.mjs",
  "static/related-search.mjs",
  "static/offline-data.mjs",
];

export function parsePackageArgs(argv = process.argv.slice(2)) {
  let distDir = DEFAULT_DIST_DIR;
  let outDir = DEFAULT_OUT_DIR;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dist" && i + 1 < argv.length) {
      distDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--dist=")) {
      distDir = path.resolve(arg.slice("--dist=".length));
    } else if (arg === "--out" && i + 1 < argv.length) {
      outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      outDir = path.resolve(arg.slice("--out=".length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { distDir, outDir, help };
}

function copyFileEnsuringDir(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Required runtime file not found: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function measureTree(rootDir) {
  let fileCount = 0;
  let totalBytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(fullPath).size;
      }
    }
  }
  return { fileCount, totalBytes };
}

export function packageAwsLambda({
  distDir = DEFAULT_DIST_DIR,
  outDir = DEFAULT_OUT_DIR,
} = {}) {
  const resolvedDist = path.resolve(distDir);
  const resolvedOut = path.resolve(outDir);

  if (!fs.existsSync(resolvedDist) || !fs.statSync(resolvedDist).isDirectory()) {
    throw new Error(`Dist directory not found: ${resolvedDist}`);
  }

  fs.rmSync(resolvedOut, { recursive: true, force: true });
  fs.mkdirSync(resolvedOut, { recursive: true });

  for (const relPath of FAQ_RUNTIME_FILES) {
    copyFileEnsuringDir(path.join(FAQ_DIR, relPath), path.join(resolvedOut, relPath));
  }

  copyFileEnsuringDir(
    fileURLToPath(import.meta.resolve(WEBMCP_SPECIFIER)),
    path.join(resolvedOut, "static/webmcp.mjs"),
  );
  copyFileEnsuringDir(
    fileURLToPath(import.meta.resolve(AI_ANSWER_SPECIFIER)),
    path.join(resolvedOut, "static/ai-answer.mjs"),
  );

  const searchSrcPath = path.join(FAQ_DIR, "static/search.mjs");
  const searchDestPath = path.join(resolvedOut, "static/search.mjs");
  if (!fs.existsSync(searchSrcPath)) {
    throw new Error(`Required runtime file not found: ${searchSrcPath}`);
  }
  const searchCode = fs.readFileSync(searchSrcPath, "utf8");
  const rewrittenSearchCode = searchCode
    .replaceAll(WEBMCP_SPECIFIER, "./webmcp.mjs")
    .replaceAll(AI_ANSWER_SPECIFIER, "./ai-answer.mjs");
  if (rewrittenSearchCode.includes("../../packages/") || rewrittenSearchCode.includes("@sorane/")) {
    throw new Error("Rewritten static/search.mjs still references workspace or package imports");
  }
  fs.mkdirSync(path.dirname(searchDestPath), { recursive: true });
  fs.writeFileSync(searchDestPath, rewrittenSearchCode, "utf8");

  const outDistDir = path.join(resolvedOut, "dist");
  fs.cpSync(resolvedDist, outDistDir, { recursive: true });

  fs.writeFileSync(
    path.join(resolvedOut, "package.json"),
    `${JSON.stringify({ name: "sorane-faq-aws", private: true, type: "module" }, null, 2)}\n`,
    "utf8",
  );

  const offlinePath = path.join(outDistDir, "offline.json");
  if (!fs.existsSync(offlinePath)) {
    throw new Error(`Built dist directory is missing offline.json: ${offlinePath}`);
  }

  const offline = JSON.parse(fs.readFileSync(offlinePath, "utf8"));
  for (const field of ["index", "related"]) {
    const ref = typeof offline?.[field] === "string" ? offline[field].replace(/^\/+/, "") : "";
    if (!ref || !fs.existsSync(path.join(outDistDir, ref))) {
      throw new Error(`Built dist directory is missing offline.json ${field} asset: ${ref || `(missing ${field})`}`);
    }
  }

  const vectorsRef = typeof offline?.vectors === "string" ? offline.vectors.replace(/^\/+/, "") : "";
  const missingVectors = !vectorsRef || !fs.existsSync(path.join(outDistDir, vectorsRef));
  if (missingVectors) {
    console.warn(
      `Warning: offline.json vectors asset is missing (${vectorsRef || "no vectors field"}); semantic vector search will fall back to keyword search and contact-routing will report unavailable.`,
    );
  }

  const { fileCount, totalBytes } = measureTree(resolvedOut);
  const overZipLimit = totalBytes > ZIP_UNPACKED_LIMIT_BYTES;
  if (overZipLimit) {
    const mb = (totalBytes / (1024 * 1024)).toFixed(1);
    console.warn(
      `Warning: Lambda bundle unzipped size is ${mb} MB (> 200 MB); consider container image deployment via faq/aws/Dockerfile.`,
    );
  }

  return {
    outDir: resolvedOut,
    fileCount,
    totalBytes,
    missingVectors,
    overZipLimit,
    semantic: offline?.semantic ?? null,
  };
}

function main() {
  const args = parsePackageArgs();
  if (args.help) {
    console.log("Usage: node faq/aws/package.mjs [--dist <dir>] [--out <dir>]");
    return;
  }

  const summary = packageAwsLambda(args);
  const mb = (summary.totalBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `Packaged AWS Lambda bundle at ${summary.outDir} (${summary.fileCount} files, ${mb} MB${summary.missingVectors ? ", missing vectors" : ""})`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
