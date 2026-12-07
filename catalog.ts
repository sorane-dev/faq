import { getGovernment } from "./fetch-government.ts";
import { governmentUrl } from "./model.ts";

export async function findCatalogResource(id: string, scope: RegExp): Promise<{ url: string; catalogUrl: string }> {
  const query = new URLSearchParams({ id });
  const endpoint = "https://data.e-gov.go.jp/data/api/3/action/package_show";
  const { bytes } = await getGovernment(`${endpoint}?${query}`, 4 * 1024 * 1024);
  const { success, result } = JSON.parse(bytes.toString("utf8")) as {
    success: boolean;
    result?: { name: string; resources: { url: string; format: string }[] };
  };
  if (!success || result?.name !== id || !Array.isArray(result.resources)) {
    throw new Error(`Could not locate ${id} in e-Gov`);
  }

  for (const resource of result.resources) {
    const url = governmentUrl(resource.url);
    if (resource.format?.toUpperCase() === "HTML" && url && scope.test(url)) {
      const catalogUrl = new URL(id, "https://data.e-gov.go.jp/data/ja/dataset/").href;
      return { url, catalogUrl };
    }
  }
  throw new Error(`No supported FAQ page in e-Gov dataset ${id}`);
}
