import { escapeHtml, isSafeUrl } from "@sorane/core";
import { govbotSource, type FaqSource } from "./model.ts";

function safeHrefAttr(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return "#";
  return escapeHtml(trimmed);
}

const count = new Intl.NumberFormat("ja-JP");
const etaxBase = "https://www.e-tax.nta.go.jp/toiawase/";
const etaxCategories = [
  {
    title: "e-Tax・作成コーナーの上位70 FAQ",
    index: "faq70.htm",
    folders: ["faq/gaiyo", "faq/zizen", "faq/nyuryoku", "faq/sousin", "faq/error"],
  },
  { title: "e-Tax利用の簡便化", index: "qaindex/qakanbenka.htm", folders: ["qa/kanbenka"] },
  { title: "インストール・初期登録", index: "qaindex/yokuaru_03.htm", folders: ["qa/yokuaru03"] },
  { title: "電子申告の義務化", index: "qaindex/qagimuka.htm", folders: ["qa/gimuka"] },
  { title: "税理士・税理士法人等向け", index: "qaindex/yokuaru_08.htm", folders: ["qa/yokuaru08", "qa/shomei"] },
  { title: "社会保障・税番号制度", index: "qaindex/qamynumber.htm", folders: ["qa/mynumber"] },
  { title: "データ送信・送信確認", index: "qaindex/yokuaru_05.htm", folders: ["qa/yokuaru05"] },
];
const otherEtax = { title: "その他のe-Tax FAQ", index: "yokuaru.htm", folders: [] };

function sourceLink(source: FaqSource) {
  return `<a class="faq-source-link" href="${safeHrefAttr(source.url)}">${escapeHtml(source.title)}</a>`;
}

export function renderSourceList(sources: FaqSource[], counts: ReadonlyMap<string, number>) {
  const total = (list: FaqSource[]) => count.format(list.reduce((sum, source) => sum + (counts.get(source.id) ?? 0), 0));
  const etax = sources.filter(({ url }) => url.startsWith(etaxBase));
  const categories = Map.groupBy(etax, ({ url }) => {
    const folder = url.slice(etaxBase.length).split("/", 2).join("/");
    return etaxCategories.find(({ folders }) => folders.includes(folder)) ?? otherEtax;
  });

  function renderEtax() {
    const licenses = new Set(etax.map(({ license }) => license));
    return `<li><details id="faq-sources-etax">
      <summary>国税庁 › e-Taxのよくある質問（${total(etax)}問）</summary>
      <p><a href="${etaxBase}yokuaru.htm">e-Tax公式のFAQ目次</a>${[...licenses].map((license) =>
        ` · <a href="${safeHrefAttr(license)}">利用条件</a>`).join("")}</p>
      ${[...etaxCategories, otherEtax].map((category) => {
        const list = categories.get(category);
        if (!list) return "";
        return `<details class="faq-source-category">
          <summary>${category.title}（${total(list)}問）</summary>
          <p><a href="${etaxBase}${category.index}">公式目次</a></p>
          <ul class="items">${list.map((source) => `<li>${sourceLink(source)}${source.catalogUrl
            ? ` · <a href="${safeHrefAttr(source.catalogUrl)}">e-Govのデータセット</a>` : ""}</li>`).join("")}</ul>
        </details>`;
      }).join("")}
    </details></li>`;
  }

  return sources.map((source) => {
    if (source === etax[0]) return renderEtax();
    if (source.url.startsWith(etaxBase)) return "";
    return `<li>${sourceLink(source)}
      <p>${source.id === govbotSource.id ? "配布元 " : ""}${escapeHtml(source.publisher)} · ${count.format(counts.get(source.id) ?? 0)}件
      · <a href="${safeHrefAttr(source.license)}">利用条件</a>${source.catalogUrl
        ? ` · <a href="${safeHrefAttr(source.catalogUrl)}">e-Govのデータセット</a>` : ""}</p></li>`;
  }).join("\n");
}
