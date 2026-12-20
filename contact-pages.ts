import type { MunicipalChatbotSnapshot, SourceReference } from "./model.ts";
import { escapeHtml, isSafeUrl } from "@sorane/core";
import { contactsData, contactsHome, contactUrl, type Contact, type ContactChannel } from "./contacts.ts";
import { MUNICIPAL_CHATBOTS_SURVEY_URL } from "./municipal-chatbots.ts";

function safeHrefAttr(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return "#";
  return escapeHtml(trimmed);
}

const count = new Intl.NumberFormat("ja-JP");
export const municipalChatbotsData = "/data/municipal-chatbots-current.json";
export const municipalChatbotsHome = "/contact-data.html#municipal-chatbots";

function contactList(contacts: Contact[]) {
  return `<ul class="items contact-list">${contacts.map((contact) =>
    `<li><a href="${contactUrl(contact.id)}">${escapeHtml(contact.name)}</a></li>`).join("")}</ul>`;
}

export function contactBrowse(contacts: Contact[], officialDirectories: SourceReference[] = []): string {
  const sorted = [...contacts].sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
  const directories = officialDirectories.length ? `
      <p><strong>機関別の公式窓口一覧</strong></p>
      <ul class="items official-contact-list" aria-label="機関別の公式窓口一覧">${officialDirectories.map((source) =>
        `<li><a href="${safeHrefAttr(source.url)}">${escapeHtml(source.title)}</a></li>`).join("")}</ul>` : "";
  return `
    <details id="contacts" class="contact-browse">
      <summary>窓口一覧</summary>
      ${directories}
      ${directories ? "<p><strong>個別の窓口</strong></p>" : ""}
      ${contactList(sorted)}
    </details>`;
}

function municipalChatbotSection(contacts: Contact[], snapshot: MunicipalChatbotSnapshot | undefined): string {
  if (!contacts.length) return "";
  const prefCount = new Set(contacts.map((c) => c.prefecture).filter(Boolean)).size;
  const byRegion = new Map<string, Map<string, Contact[]>>();
  for (const contact of contacts) {
    const region = contact.region || "その他";
    const pref = contact.prefecture || "その他";
    if (!byRegion.has(region)) byRegion.set(region, new Map());
    const prefMap = byRegion.get(region)!;
    if (!prefMap.has(pref)) prefMap.set(pref, []);
    prefMap.get(pref)!.push(contact);
  }
  const regionBlocks = [...byRegion.entries()].map(([region, prefMap]) => {
    const regionCount = [...prefMap.values()].reduce((sum, list) => sum + list.length, 0);
    const prefHtml = [...prefMap.entries()].map(([pref, list]) => `
        <h3>${escapeHtml(pref)}</h3>
        <ul class="items contact-list">${list.map((contact) => {
          const labels = contact.channels.map((ch) => ch.label).join("・");
          return `<li><a href="${contactUrl(contact.id)}">${escapeHtml(contact.municipality ?? contact.name)}</a>${
            labels ? `<p class="result-topic">${escapeHtml(labels)}</p>` : ""
          }</li>`;
        }).join("")}</ul>`).join("");
    return `
      <details class="municipal-region">
        <summary>${escapeHtml(region)}（${count.format(regionCount)}自治体）</summary>
        ${prefHtml}
      </details>`;
  }).join("");

  return `
    <section id="municipal-chatbots" class="municipal-chatbots" aria-labelledby="municipal-chatbots-heading">
      <h2 id="municipal-chatbots-heading">自治体のチャットボット一覧</h2>
      <p>${count.format(prefCount)}都道府県・${count.format(contacts.length)}自治体の公式チャットボット・LINE案内を地域・都道府県別に掲載しています。デジタル庁・総務省 Govbot「自治体のチャットボットを探す」掲載データをもとに整形しています（未掲載の自治体は各自治体の公式ホームページをご確認ください）。</p>
      <ul class="items">
        ${snapshot?.entries.length ? `<li><a href="${municipalChatbotsData}">自治体のチャットボット一覧（JSON）</a></li>` : ""}
        <li><a href="${MUNICIPAL_CHATBOTS_SURVEY_URL}">総務省 令和7年度「地方自治体におけるAI・RPAの実証実験・導入状況等調査」</a></li>
      </ul>
      ${regionBlocks}
    </section>`;
}

function channelLink(channel: ContactChannel) {
  if (channel.kind === "phone") {
    return `<li><a href="tel:${escapeHtml(channel.number.replace("#", "%23"))}">${escapeHtml(channel.label)}</a></li>`;
  }
  return `<li><a href="${safeHrefAttr(channel.url)}">${escapeHtml(channel.label)}</a></li>`;
}

function readableField(value: string): string {
  return escapeHtml(value.replace(/<([^<>]+?),\s*https?:\/\/[^<>\s]+>/gi, "$1")).replace(/\n/g, "<br>");
}

function td(label: string, value?: string) {
  if (!value) return "";
  return `<dt>${label}</dt><dd>${readableField(value)}</dd>`;
}

export function renderContacts(options: {
  contacts: Contact[];
  source: { url: string; workbook: string; license: string; date: string };
  checkedAt?: string;
  officialDirectories?: SourceReference[];
  municipalChatbots?: MunicipalChatbotSnapshot;
  baseUrl: string;
  html: (path: string, title: string, body: string) => void;
  write: (path: string, body: string) => void;
}) {
  const { contacts, source, checkedAt, municipalChatbots, baseUrl, html, write } = options;
  const sorted = [...contacts].sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
  const govbotContacts = sorted.filter((c) => c.sourceKind !== "municipal-chatbot");
  const municipalContacts = contacts.filter((c) => c.sourceKind === "municipal-chatbot");
  const checkedText = checkedAt
    ? new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" }).format(new Date(checkedAt))
    : undefined;
  const defaultBreadcrumb = `<p class="breadcrumb"><a href="/">チャット</a> / <a href="${contactsHome}">窓口一覧</a></p>`;
  const municipalBreadcrumb = `<p class="breadcrumb"><a href="/">チャット</a> / <a href="${municipalChatbotsHome}">自治体のチャットボット一覧</a></p>`;

  write(contactsData.slice(1), JSON.stringify({
    schemaVersion: 1,
    checkedAt,
    source,
    ...(options.officialDirectories?.length ? { directories: options.officialDirectories } : {}),
    entries: sorted.map((entry) => ({
      ...entry,
      sourceKind: entry.sourceKind ?? "govbot",
      url: baseUrl + contactUrl(entry.id),
    })),
  }, null, 2) + "\n");

  if (municipalChatbots?.entries.length) {
    write(municipalChatbotsData.slice(1), JSON.stringify({
      schemaVersion: 1,
      checkedAt: checkedAt ?? municipalChatbots.fetchedAt,
      ...municipalChatbots,
    }, null, 2) + "\n");
  }

  for (const contact of sorted) {
    const isMunicipal = contact.sourceKind === "municipal-chatbot";
    const phone = contact.channels.filter(({ kind }) => kind === "phone");
    const web = contact.channels.filter(({ kind }) => kind !== "phone");
    const attrUrl = contact.sourceUrl ?? source.url;
    const attrLabel = contact.sourceLabel ?? "総務省 Govbot";
    const attrLicense = contact.sourceLicense ?? source.license;
    html(contactUrl(contact.id).slice(1), contact.name, `
      ${isMunicipal ? municipalBreadcrumb : defaultBreadcrumb}
      <article class="contact-page">
        <h1>${escapeHtml(contact.name)}</h1>
        <section id="answer" aria-labelledby="contact-info-heading">
          <h2 id="contact-info-heading">${isMunicipal ? "案内内容" : "相談できること"}</h2>
          <p>${readableField(contact.service)}</p>
          ${phone.length || web.length ? `<nav class="contact-actions" aria-label="連絡手段">
            ${phone.length ? '<a class="secondary" href="#contact-phone">電話番号を見る</a>' : ""}
            ${web.length ? `<a class="secondary" href="#contact-web">${isMunicipal ? "チャットボットを見る" : "Web案内を見る"}</a>` : ""}
          </nav>` : ""}
          <dl class="contact-fields">
            ${td("地域", contact.region)}
            ${td("都道府県", contact.prefecture)}
            ${td("自治体", contact.municipality)}
            ${td("受付時間", contact.hours)}
            ${td("担当", contact.operator)}
            ${td("所在地", contact.address)}
            ${td("通話料・利用料", contact.cost)}
            ${td("メール", contact.email)}
            ${td("FAX", contact.fax)}
            ${!phone.length && !web.length ? td("連絡方法", contact.phone ?? contact.chat) : ""}
          </dl>
          ${phone.length ? `<h2 id="contact-phone">電話で相談する</h2><ul class="items">${phone.map(channelLink).join("")}</ul>` : ""}
          ${web.length ? `<h2 id="contact-web">${isMunicipal ? "チャットボットで相談する" : "Webで確認する"}</h2>${isMunicipal ? "<p>※ これから先は外部のサイトに移動します。</p>" : ""}<ul class="items">${web.map(channelLink).join("")}</ul>` : ""}
          <details class="contact-original">
            <summary>原本の記載を確認する</summary>
            <p>${escapeHtml(contact.originalLabel).replace(/\n/g, "<br>")}</p>
            <p>${escapeHtml(contact.originalText).replace(/\n/g, "<br>")}</p>
          </details>
          <p><a href="${safeHrefAttr(attrUrl)}">出典　${escapeHtml(attrLabel)}</a> · ${escapeHtml(contact.id)}
            · <a href="${safeHrefAttr(attrLicense)}">利用条件</a></p>
        </section>
      </article>`);
  }

  html("contact-data.html", "窓口一覧・データ", `
    <p class="breadcrumb"><a href="/">チャットに戻る</a> / 窓口一覧・データ</p>
    <article class="dataset-page">
      <h1>窓口一覧・データ</h1>
      <p class="summary-count">国等の相談窓口 ${count.format(govbotContacts.length)}件${municipalContacts.length ? ` · 自治体チャットボット ${count.format(municipalContacts.length)}件` : ""}${checkedText ? ` · ${checkedText}確認` : ""}</p>
      <p>総務省 Govbot の${escapeHtml(source.date)}版から、窓口名、対象業務、受付時間、担当と連絡手段を整形しました。各レコードに原典のIDと本文を収録しています。</p>
      <ul class="items">
        <li><a href="${contactsData}">窓口データ（JSON）</a></li>
        <li><a href="${safeHrefAttr(source.workbook)}">総務省の原本（Excel）</a></li>
        <li><a href="${safeHrefAttr(source.url)}">総務省の配布ページ</a> · <a href="${safeHrefAttr(source.license)}">利用条件</a></li>
        <li><a href="/catalog-dcat.jsonld">データカタログ（DCAT）</a></li>
      </ul>
      ${contactBrowse(govbotContacts, options.officialDirectories)}
      ${municipalChatbotSection(municipalContacts, municipalChatbots)}
    </article>`);
}
