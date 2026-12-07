import { catalogHome, governmentUrl, type Dataset } from "./model.ts";
import { getGovernment } from "./fetch-government.ts";

const api = "https://data.e-gov.go.jp/data/api/3/action/";

interface Package {
  name: string;
  title: string;
  organization?: string;
  url?: string;
  landingPage?: string;
  num_resources?: number | string;
  res_url?: string[];
  res_name?: string[];
  res_format?: string[];
}

interface Resource {
  name: string;
  url: string;
  format: string;
}

async function ckan<T>(action: string, args: Record<string, string>): Promise<T> {
  const url = `${api}${action}?${new URLSearchParams(args)}`;
  const { bytes } = await getGovernment(url, 32 * 1024 * 1024);
  const { success, result } = JSON.parse(bytes.toString("utf8")) as { success: boolean; result: T };
  if (!success || result == null) throw new Error(`e-Gov ${action} failed`);
  return result;
}

export async function collectCatalog(): Promise<Dataset[]> {
  const pageSize = 500;
  const organizations = await ckan<{ name: string; title: string }[]>("organization_list", { all_fields: "true" });
  const publishers = new Map(organizations.map(({ name, title }) => [name, title]));
  const datasets = new Map<string, Dataset>();
  let total: number | undefined;
  for (let start = 0; total === undefined || start < total; start += pageSize) {
    const { count, results } = await ckan<{ count: number; results: Package[] }>("package_search", {
      rows: String(pageSize), start: String(start), sort: "name asc",
      fl: "name,title,organization,landingPage,url,num_resources,res_url,res_name,res_format",
    });
    total ??= count;
    if (!Number.isSafeInteger(total) || total < 1 || count !== total ||
        results.length !== Math.min(pageSize, total - start)) {
      throw new Error("The e-Gov catalog changed or returned an incomplete page. Retry the collection.");
    }
    for (const item of results) {
      if (!/^[a-z0-9_-]+$/i.test(item.name) || !item.title || datasets.has(item.name)) {
        throw new Error(`Invalid or duplicate e-Gov dataset: ${item.name}`);
      }
      const urls = item.res_url ?? [];
      const names = item.res_name ?? [];
      const formats = item.res_format ?? [];
      let raw: Resource[];
      if (Number(item.num_resources ?? urls.length) !== urls.length || names.length !== urls.length || formats.length !== urls.length) {
        const full = await ckan<{ resources: Resource[] }>("package_show", { id: item.name });
        raw = full.resources;
      } else {
        raw = urls.map((url, i) => ({ url, name: names[i], format: formats[i] }));
      }
      const resources = new Map<string, Dataset["resources"][number]>();
      for (const resource of raw) {
        const url = governmentUrl(resource.url);
        if (!url || resources.has(url)) continue;
        resources.set(url, { url, title: resource.name || url, format: resource.format || "" });
      }
      const publisherId = item.organization || "other";
      const landingPage = governmentUrl(item.landingPage);
      const publisherPage = governmentUrl(item.url);
      datasets.set(item.name, {
        name: item.name, title: item.title, publisherId,
        publisher: publishers.get(publisherId) ?? publisherId,
        url: new URL(item.name, catalogHome).href,
        landingPage: landingPage ?? publisherPage,
        publisherPage: landingPage && publisherPage !== landingPage ? publisherPage : undefined,
        resources: [...resources.values()],
      });
    }
    if (start % 2500 === 0) console.log(`e-Gov: ${datasets.size} / ${total} datasets`);
  }
  console.log(`e-Gov: ${datasets.size} datasets`);
  return [...datasets.values()];
}

if (import.meta.main) {
  const { writeFile } = await import("node:fs/promises");
  const output = process.argv[2];
  if (!output) throw new Error("usage: node faq/catalog.ts OUTPUT.json");
  await writeFile(output, JSON.stringify(await collectCatalog()));
}
