#!/usr/bin/env node
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAwsAuth } from "../aws-credentials.mjs";
import { createBedrockClient } from "../bedrock.mjs";
import { resolveSemanticProfile } from "../semantic.mjs";
import { createLambdaHandler } from "./handler.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_DIR = path.resolve(HERE, "..", "dist");
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4187;
const MAX_BODY_BYTES = 1024 * 1024;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function parseDevServerArgs(argv = process.argv.slice(2)) {
  let distDir = DEFAULT_DIST_DIR;
  let host = DEFAULT_HOST;
  let port = DEFAULT_PORT;
  let noAi = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--no-ai") {
      noAi = true;
    } else if (arg === "--dist" && i + 1 < argv.length) {
      distDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--dist=")) {
      distDir = path.resolve(arg.slice("--dist=".length));
    } else if (arg === "--host" && i + 1 < argv.length) {
      host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--port" && i + 1 < argv.length) {
      port = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--port=")) {
      port = Number.parseInt(arg.slice("--port=".length), 10);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${port}`);
  }

  return { distDir, host, port, noAi, help };
}

function normalizeRemoteAddress(address) {
  if (!address) return "127.0.0.1";
  if (address.startsWith("::ffff:")) return address.slice("::ffff:".length);
  return address;
}

export function nodeRequestToApiGatewayEvent(req, bodyBuffer, { host = DEFAULT_HOST, port = DEFAULT_PORT } = {}) {
  const multiValueHeaders = {};
  const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i]).toLowerCase();
    const value = String(rawHeaders[i + 1]);
    if (!multiValueHeaders[name]) {
      multiValueHeaders[name] = [];
    }
    multiValueHeaders[name].push(value);
  }
  if (!multiValueHeaders["x-forwarded-proto"]) {
    multiValueHeaders["x-forwarded-proto"] = ["http"];
  }

  const hostHeader = multiValueHeaders.host?.[0] || `${host}:${port}`;
  let url;
  try {
    url = new URL(req.url || "/", `http://${hostHeader}`);
  } catch {
    throw httpError(400, "Bad request");
  }
  const multiValueQueryStringParameters = {};
  let hasQuery = false;
  for (const key of new Set(url.searchParams.keys())) {
    hasQuery = true;
    multiValueQueryStringParameters[key] = url.searchParams.getAll(key);
  }

  const hasBody = bodyBuffer && bodyBuffer.length > 0;
  return {
    resource: "/{proxy+}",
    path: url.pathname,
    httpMethod: (req.method || "GET").toUpperCase(),
    multiValueHeaders,
    multiValueQueryStringParameters: hasQuery ? multiValueQueryStringParameters : null,
    requestContext: {
      domainName: hostHeader,
      identity: {
        sourceIp: normalizeRemoteAddress(req.socket?.remoteAddress),
      },
    },
    body: hasBody ? bodyBuffer.toString("base64") : null,
    isBase64Encoded: Boolean(hasBody),
  };
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.pause();
        reject(httpError(413, "Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

function writeProxyResult(req, res, result) {
  const statusCode = Number(result?.statusCode || 200);
  if (result?.headers) {
    for (const [key, value] of Object.entries(result.headers)) {
      if (value !== undefined) {
        res.setHeader(key, value);
      }
    }
  }
  if (result?.multiValueHeaders) {
    for (const [key, values] of Object.entries(result.multiValueHeaders)) {
      if (Array.isArray(values)) {
        res.setHeader(key, values);
      }
    }
  }

  res.statusCode = statusCode;
  if ((req.method || "GET").toUpperCase() === "HEAD" || result?.body == null || result.body === "") {
    res.end();
    return;
  }

  if (result.isBase64Encoded) {
    res.end(Buffer.from(result.body, "base64"));
  } else {
    res.end(result.body, "utf8");
  }
}

export function createDevServer({
  distDir = DEFAULT_DIST_DIR,
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  noAi = false,
  env = process.env,
  bedrockClient,
  fetch,
  execFile,
} = {}) {
  const effectiveEnv = noAi && !bedrockClient
    ? { ...env, FAQ_DISABLE_AI: "true" }
    : env;

  const semantic = resolveSemanticProfile({
    profile: effectiveEnv.FAQ_AI_PROFILE?.trim() || "bedrock-amazon",
    embeddingModel: effectiveEnv.FAQ_EMBEDDING_MODEL,
    rerankerModel: effectiveEnv.FAQ_RERANKER_MODEL,
    dimensions: effectiveEnv.FAQ_EMBEDDING_DIMENSIONS,
  });

  let resolvedBedrockClient = bedrockClient;
  let aiStatus = "disabled";
  if (effectiveEnv.FAQ_DISABLE_AI !== "true" && semantic.provider === "bedrock") {
    if (resolvedBedrockClient) {
      aiStatus = `bedrock ${resolvedBedrockClient.region ?? semantic.id} ${semantic.embeddingModel} + ${semantic.rerankerModel}`;
    } else {
      const auth = resolveAwsAuth({ env: effectiveEnv, execFile });
      const rawTimeout = effectiveEnv.FAQ_BEDROCK_TIMEOUT_MS?.trim();
      const timeoutMs = rawTimeout ? Number(rawTimeout) : 2500;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`Invalid numeric setting FAQ_BEDROCK_TIMEOUT_MS: ${effectiveEnv.FAQ_BEDROCK_TIMEOUT_MS}`);
      }
      const allowedRegions = effectiveEnv.FAQ_AWS_ALLOWED_REGIONS
        ? effectiveEnv.FAQ_AWS_ALLOWED_REGIONS.split(",").map((entry) => entry.trim()).filter(Boolean)
        : undefined;
      resolvedBedrockClient = createBedrockClient({
        ...auth,
        allowedRegions,
        ...(fetch ? { fetch } : {}),
        timeoutMs,
        maxRetries: 1,
        baseDelayMs: 100,
      });
      aiStatus = `bedrock ${auth.region} ${semantic.embeddingModel} + ${semantic.rerankerModel}`;
    }
  }

  const lambdaHandler = createLambdaHandler({
    assetsDir: distDir,
    env: effectiveEnv,
    bedrockClient: resolvedBedrockClient,
    fetch,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const bodyBuffer = await readRequestBody(req);
      const event = nodeRequestToApiGatewayEvent(req, bodyBuffer, { host, port });
      const result = await lambdaHandler(event);
      writeProxyResult(req, res, result);
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (!res.headersSent) {
        res.statusCode = statusCode;
        res.setHeader("content-type", "application/json; charset=utf-8");
        if (statusCode === 413) {
          res.setHeader("connection", "close");
        }
        res.end(JSON.stringify({ error: error?.message || "Internal server error" }), () => {
          if (statusCode === 413) req.destroy();
        });
      } else {
        res.destroy();
      }
    }
  });

  server.aiStatus = aiStatus;
  return server;
}

async function main() {
  const args = parseDevServerArgs();
  if (args.help) {
    console.log("Usage: node faq/aws/dev-server.mjs [--dist <dir>] [--host <ip>] [--port <n>] [--no-ai]");
    return;
  }

  const server = createDevServer(args);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(args.port, args.host, resolve);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : args.port;
  console.log(
    `FAQ AWS Lambda local server listening on http://${args.host}:${actualPort} (dist=${args.distDir}, ai=${server.aiStatus})`,
  );

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
