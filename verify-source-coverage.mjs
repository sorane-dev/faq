import { readFile } from "node:fs/promises";
import { reusablePolicy } from "./candidates.ts";

function countsBySource({ sources, entries }) {
  const urls = new Map(sources.map(({ id, url }) => [id, url]));
  const counts = new Map();
  for (const { sourceId } of entries) {
    const url = urls.get(sourceId);
    if (!url) throw new Error(`Unattributed FAQ source: ${sourceId}`);
    counts.set(url, (counts.get(url) ?? 0) + 1);
  }
  return counts;
}

export function lostSourceCoverage(previous, current, references) {
  const available = countsBySource(current);
  const tracked = new Map(references.map(({ url, publisher }) => [url, publisher]));
  const publishers = new Map();
  const isMajorLoss = (before, after) => before >= 20 && after * 2 < before;
  const losses = [...countsBySource(previous)].flatMap(([url, before]) => {
    if (!tracked.has(url) || !reusablePolicy(url)) return [];
    const after = available.get(url) ?? 0;
    const publisher = tracked.get(url);
    if (publisher) {
      const total = publishers.get(publisher) ?? { publisher, before: 0, after: 0 };
      total.before += before;
      total.after += after;
      publishers.set(publisher, total);
    }
    return isMajorLoss(before, after) ? [{ url, before, after }] : [];
  });
  // Some publishers have one FAQ per URL. Check those losses in aggregate too.
  return [...losses, ...[...publishers.values()].filter(({ before, after }) => isMajorLoss(before, after))];
}

if (import.meta.main) {
  const previousPath = process.argv[2] ?? "https://faq.sorane.dev/data/faq-current.json";
  const previous = previousPath.startsWith("https://")
    ? await fetch(previousPath, { signal: AbortSignal.timeout(20_000) }).then((response) => {
      if (!response.ok) throw new Error(`Could not read published FAQ baseline: HTTP ${response.status}`);
      return response.json();
    })
    : JSON.parse(await readFile(previousPath, "utf8"));
  const data = new URL("./dist/data/", import.meta.url);
  const [current, registry] = await Promise.all(["faq-current.json", "faq-sources-current.json"]
    .map(async (path) => JSON.parse(await readFile(new URL(path, data), "utf8"))));
  const losses = lostSourceCoverage(previous, current, registry.sources);
  if (losses.length) {
    for (const { url, publisher, before, after } of losses) {
      console.error(`FAQ source lost coverage: ${before} → ${after}: ${url ?? publisher}`);
    }
    process.exitCode = 1;
  } else {
    console.log("FAQ source coverage passed against the published baseline");
  }
}
