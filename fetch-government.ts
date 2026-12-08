import { setTimeout } from "node:timers/promises";
import robotsParser from "robots-parser";
import { governmentUrl } from "./model.ts";

const agent = "SoraneFAQ";
const requestHeaders = { "User-Agent": "SoraneFAQ/1.0 (+https://faq.sorane.dev/data.html)" };
const robots = new Map<string, Promise<ReturnType<typeof robotsParser>>>();
const lastRequest = new Map<string, number>();

export class RequestError extends Error {
  status: number;
  url: URL;
  constructor(url: URL, status: number) {
    super(`${url.href} returned HTTP ${status}`);
    this.status = status;
    this.url = url;
  }
}

async function request(url: URL): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: requestHeaders, redirect: "manual", signal: AbortSignal.timeout(45_000),
      });
      if (response.status < 400) return response;
      await response.body?.cancel();
      throw new RequestError(url, response.status);
    } catch (error) {
      if (attempt === 2 || (error instanceof RequestError && error.status < 500 && error.status !== 429)) throw error;
      await setTimeout(2000 * (attempt + 1));
    }
  }
}

async function boundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(`Response exceeded ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks, size);
}

async function readRobots(origin: string) {
  const url = new URL("/robots.txt", origin);
  try {
    const response = await request(url);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Unexpected robots.txt redirect at ${url.href}`);
    }
    return robotsParser(url.href, (await boundedBody(response, 512_000)).toString("utf8"));
  } catch (error) {
    if (error instanceof RequestError && [404, 410].includes(error.status)) return robotsParser(url.href, "");
    throw error;
  }
}

export async function getGovernment(value: string, maxBytes: number) {
  const original = governmentUrl(value);
  if (!original || new URL(original).protocol !== "https:") throw new Error(`Unsupported crawl URL: ${value}`);
  let url = new URL(original);
  const origin = url.origin;
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!robots.has(origin)) robots.set(origin, readRobots(origin));
    const rules = await robots.get(origin)!;
    if (rules.isAllowed(url.href, agent) === false) throw new Error(`robots.txt disallows ${url.href}`);
    const delay = Math.max(350, (rules.getCrawlDelay(agent) ?? 0) * 1000);
    const next = Math.max(Date.now(), (lastRequest.get(origin) ?? 0) + delay);
    lastRequest.set(origin, next);
    await setTimeout(Math.max(0, next - Date.now()));

    const response = await request(url);
    if (response.ok) return { url, headers: response.headers, bytes: await boundedBody(response, maxBytes) };
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!response.status.toString().startsWith("3") || !location) break;
    const redirect = new URL(location, url);
    if (redirect.origin !== origin || redirect.username || redirect.password) {
      throw new Error(`Unexpected cross-origin redirect at ${url.href}`);
    }
    url = redirect;
  }
  throw new Error(`Unable to retrieve ${value}`);
}

export async function getHtml(url: string) {
  const response = await getGovernment(url, 4 * 1024 * 1024);
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/html")) throw new Error(`Expected HTML at ${url}`);
  const preview = response.bytes.subarray(0, 4096).toString("latin1");
  const charset = (type + ";" + preview).match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
  return { url: response.url.href, text: new TextDecoder(charset).decode(response.bytes) };
}
