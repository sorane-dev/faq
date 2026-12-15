import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_BEDROCK_REGION, validateAwsRegion } from "./bedrock.mjs";
import { isDefaultCloudflareProfile, resolveSemanticProfile } from "./semantic.mjs";

const VALUE_FLAGS = new Set([
  "--profile",
  "--embedding-model",
  "--reranker-model",
  "--dimensions",
  "--region",
  "--assets",
  "--vectors",
  "--concurrency",
  "--min-cosine",
  "--min-margin",
  "--max-outside",
  "--max-unanswerable",
]);

function parseFiniteNumber(raw, flag) {
  const num = Number(raw);
  if (raw === "" || !Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for ${flag}: ${raw}`);
  }
  return num;
}

function parseNonNegativeInt(raw, flag) {
  const num = Number(raw);
  if (raw === "" || !Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid non-negative integer for ${flag}: ${raw}`);
  }
  return num;
}

export function parseSemanticCliArgs(argv, env = process.env) {
  const positional = [];
  const flags = new Map();
  let tune = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tune") {
      tune = true;
      continue;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const name = arg.slice(0, eqIndex);
      if (VALUE_FLAGS.has(name)) {
        flags.set(name, arg.slice(eqIndex + 1));
        continue;
      }
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      flags.set(arg, argv[++i]);
      continue;
    }
    positional.push(arg);
  }

  const profile = resolveSemanticProfile({
    profile: flags.get("--profile") ?? env.FAQ_AI_PROFILE ?? "cloudflare",
    embeddingModel: flags.get("--embedding-model") ?? env.FAQ_EMBEDDING_MODEL,
    rerankerModel: flags.get("--reranker-model") ?? env.FAQ_RERANKER_MODEL,
    dimensions: flags.get("--dimensions") ?? env.FAQ_EMBEDDING_DIMENSIONS,
    concurrency: flags.get("--concurrency"),
  });

  const explicitRegion = flags.get("--region");
  const region = explicitRegion?.trim() ||
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim() ||
    DEFAULT_BEDROCK_REGION;
  if (profile.provider === "bedrock" || explicitRegion !== undefined) {
    validateAwsRegion(region);
  }

  const minCosine = flags.has("--min-cosine") ? parseFiniteNumber(flags.get("--min-cosine"), "--min-cosine") : undefined;
  const minMargin = flags.has("--min-margin") ? parseFiniteNumber(flags.get("--min-margin"), "--min-margin") : undefined;
  const maxOutside = flags.has("--max-outside") ? parseNonNegativeInt(flags.get("--max-outside"), "--max-outside") : undefined;
  const maxUnanswerable = flags.has("--max-unanswerable")
    ? parseNonNegativeInt(flags.get("--max-unanswerable"), "--max-unanswerable")
    : undefined;

  return {
    positional,
    profile,
    region,
    assetsDir: flags.get("--assets"),
    vectorsPath: flags.get("--vectors"),
    concurrency: profile.concurrency,
    tune,
    minCosine,
    minMargin,
    maxOutside,
    maxUnanswerable,
  };
}

export function resolveAssetPath(assetDir, assetUrl) {
  const relative = assetUrl.replace(/^\//, "");
  const nested = join(assetDir, relative);
  if (existsSync(nested)) return nested;
  return join(assetDir, basename(assetUrl));
}

export function resolveVectorsPath(assetDir, files, profile, explicitVectorsPath, { forWrite = false } = {}) {
  if (explicitVectorsPath) return resolve(explicitVectorsPath);
  const normalizedVectors = files.vectors ? files.vectors.replace(/^\//, "") : undefined;
  const matchesBuildSemantic = files.semantic?.embeddingModel === profile.embeddingModel &&
    files.semantic?.dimensions === profile.dimensions;

  if ((isDefaultCloudflareProfile(profile) || matchesBuildSemantic) && normalizedVectors) {
    if (forWrite) {
      const nestedDir = join(assetDir, dirname(normalizedVectors));
      return existsSync(nestedDir) ? join(assetDir, normalizedVectors) : join(assetDir, basename(normalizedVectors));
    }
    return resolveAssetPath(assetDir, files.vectors);
  }

  const indexBase = files.index ? basename(files.index, ".json").replace(/^search-/, "") || "index" : "index";
  const modelHash = createHash("sha256").update(profile.embeddingModel).digest("hex").slice(0, 8);
  const filename = `vectors-${indexBase}-${profile.id}-${modelHash}-${profile.dimensions}.f32`;
  const dataDir = join(assetDir, "data");
  return existsSync(dataDir) ? join(dataDir, filename) : join(assetDir, filename);
}
