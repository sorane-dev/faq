import { escapeHtml } from "@sorane/core";
import { catalogHome, catalogTerms, faqLabel, type Dataset } from "./model.ts";

const count = new Intl.NumberFormat("ja-JP");

function link(url: string, label: string): string {
  return `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
}

export function renderCatalog(
  datasets: Dataset[],
  checked: { label: string; iso: string },
  indexedUrls: Set<string>,
  html: (path: string, title: string, body: string) => void,
  write: (path: string, text: string) => void,
) {
  const pageSize = 100;
  const publishers = new Map<string, Dataset[]>();
  for (const dataset of datasets) {
    const list = publishers.get(dataset.publisherId) ?? [];
    list.push(dataset);
    publishers.set(dataset.publisherId, list);
  }
  const groups = [...publishers].sort(([, [a]], [, [b]]) => a.publisher.localeCompare(b.publisher, "ja"));
  const manifest = [];
  const candidates = new Map<string, { title: string; dataset: Dataset; format: string }>();
  const resourceUrls = new Set<string>();

  function datasetHtml(dataset: Dataset) {
    return `<li><h2>${link(dataset.url, dataset.title)}</h2>
      ${dataset.landingPage ? `<p>${link(dataset.landingPage, "配布元のページ")}</p>` : ""}
      ${dataset.publisherPage ? `<p>${link(dataset.publisherPage, "データセットの関連ページ")}</p>` : ""}
      ${dataset.resources.length ? `<ul>${dataset.resources.map(({ title, url, format }) =>
        `<li>${link(url, title)}${format ? " <small>" + escapeHtml(format) + "</small>" : ""}</li>`).join("")}</ul>` : ""}</li>`;
  }

  const breadcrumbs = '<p class="breadcrumb"><a href="/data.html">FAQデータ</a> / <a href="/sources/index.html">政府データの出典</a></p>';
  for (const [id, records] of groups) {
    const publisher = records[0].publisher;
    records.sort((a, b) => a.title.localeCompare(b.title, "ja") || a.name.localeCompare(b.name));
    const prefix = "sources/" + encodeURIComponent(id);
    const pages = Math.ceil(records.length / pageSize);
    const files = [];
    for (let page = 1; page <= pages; page++) {
      const path = `${prefix}-${page}`;
      const batch = records.slice((page - 1) * pageSize, page * pageSize);
      files.push(`/${path}.json`);
      write(`${path}.json`, JSON.stringify(batch) + "\n");
      html(`${path}.html`, publisher, `${breadcrumbs}
        <article class="dataset-page"><h1>${escapeHtml(publisher)}</h1>
        <p>${count.format(records.length)}件 · ${page} / ${pages}ページ · ${link(`/${path}.json`, "このページのJSON")}</p>
        <ul class="items catalog-list">${batch.map(datasetHtml).join("")}</ul>
        <nav class="pager" aria-label="一覧のページ">
          ${page > 1 ? link(`/${prefix}-${page - 1}.html`, "前のページ") : ""}
          ${page < pages ? link(`/${prefix}-${page + 1}.html`, "次のページ") : ""}
        </nav></article>`);
    }
    manifest.push({ publisher, count: records.length, url: `/${prefix}-1.html`, pages: files });
    for (const dataset of records) {
      if (dataset.landingPage) resourceUrls.add(dataset.landingPage);
      if (dataset.publisherPage) resourceUrls.add(dataset.publisherPage);
      for (const { title, url, format } of dataset.resources) {
        resourceUrls.add(url);
        if (faqLabel(title) || faqLabel(new URL(url).pathname) || (faqLabel(dataset.title) && dataset.resources.length === 1)) {
          if (!candidates.has(url)) candidates.set(url, { title, dataset, format });
        }
      }
    }
  }

  const candidateRows = [...candidates].sort(([, a], [, b]) =>
    a.dataset.publisher.localeCompare(b.dataset.publisher, "ja") || a.title.localeCompare(b.title, "ja"));
  html("sources/faq.html", "カタログで見つかったFAQ資料", `${breadcrumbs}
    <article class="dataset-page"><h1>カタログで見つかったFAQ資料</h1>
    <p>${count.format(candidates.size)}件。資料名やURLからFAQの候補を抽出しています。配布元のサイトで内容と利用条件を確認できます。</p>
    <ul class="items catalog-list">${candidateRows.map(([url, { title, dataset, format }]) => `<li>
      <strong>${link(url, title)}</strong>
      <p>${escapeHtml(dataset.publisher)} · ${link(dataset.url, "e-Govのデータセット")}${format ? " · " + escapeHtml(format) : ""}
      · ${indexedUrls.has(url) ? "FAQ本文を収録" : "配布URLを収録"}</p></li>`).join("")}</ul>
    </article>`);
  html("sources/index.html", "政府データの出典", `
    <p class="breadcrumb"><a href="/data.html">FAQデータ</a> / 政府データの出典</p>
    <article class="dataset-page"><h1>政府データの出典</h1>
    <p>${checked.label}確認 · ${count.format(datasets.length)}データセット · go.jp上の配布・掲載URL ${count.format(resourceUrls.size)}件</p>
    <p>e-Govデータポータルを掲載元別に閲覧できます。データセットの詳細ページと、登録されているgo.jpの配布URLを掲載しています。</p>
    <ul class="items">
      <li>${link("/sources/faq.html", "カタログで見つかったFAQ資料")}（${count.format(candidates.size)}件）</li>
      <li>${link("/sources/catalog.json", "データソース一覧（JSON）")}</li>
      <li>${link(catalogHome, "出典：e-Govデータポータル")} · ${link(catalogTerms, "利用規約")}</li>
    </ul>
    <h2>掲載元</h2>
    <ul class="items">${manifest.map((group) =>
      `<li>${link(group.url, group.publisher)}（${count.format(group.count)}件）</li>`).join("")}</ul>
    </article>`);
  write("sources/catalog.json", JSON.stringify({
    checked: checked.label, checkedAt: checked.iso, source: catalogHome, license: catalogTerms, datasets: datasets.length,
    urls: resourceUrls.size, faqCandidates: candidates.size, publishers: manifest,
  }, null, 2) + "\n");
  console.log(`Catalog: ${datasets.length} datasets, ${resourceUrls.size} unique go.jp URLs, ${candidates.size} FAQ candidates`);
}
