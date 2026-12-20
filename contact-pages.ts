import type { SourceReference } from "./model.ts";
import { escapeHtml, isSafeUrl } from "@sorane/core";
import { contactsData, contactsHome, contactUrl, type Contact, type ContactChannel } from "./contacts.ts";

function safeHrefAttr(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return "#";
  return escapeHtml(trimmed);
}

const count = new Intl.NumberFormat("ja-JP");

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
  baseUrl: string;
  html: (path: string, title: string, body: string) => void;
  write: (path: string, body: string) => void;
}) {
  const { contacts, source, checkedAt, baseUrl, html, write } = options;
  const sorted = [...contacts].sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
  const checkedText = checkedAt
    ? new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" }).format(new Date(checkedAt))
    : undefined;
  const breadcrumb = `<p class="breadcrumb"><a href="/">チャット</a> / <a href="${contactsHome}">窓口一覧</a></p>`;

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

  for (const contact of sorted) {
    const phone = contact.channels.filter(({ kind }) => kind === "phone");
    const web = contact.channels.filter(({ kind }) => kind !== "phone");
    const attrUrl = contact.sourceUrl ?? source.url;
    const attrLabel = contact.sourceLabel ?? "総務省 Govbot";
    const attrLicense = contact.sourceLicense ?? source.license;
    html(contactUrl(contact.id).slice(1), contact.name, `
      ${breadcrumb}
      <article class="contact-page">
        <h1>${escapeHtml(contact.name)}</h1>
        <section id="answer" aria-labelledby="contact-info-heading">
          <h2 id="contact-info-heading">相談できること</h2>
          <p>${readableField(contact.service)}</p>
          ${phone.length || web.length ? `<nav class="contact-actions" aria-label="連絡手段">
            ${phone.length ? '<a class="secondary" href="#contact-phone">電話番号を見る</a>' : ""}
            ${web.length ? '<a class="secondary" href="#contact-web">Web案内を見る</a>' : ""}
          </nav>` : ""}
          <dl class="contact-fields">
            ${td("受付時間", contact.hours)}
            ${td("担当", contact.operator)}
            ${td("所在地", contact.address)}
            ${td("通話料・利用料", contact.cost)}
            ${td("メール", contact.email)}
            ${td("FAX", contact.fax)}
            ${!phone.length && !web.length ? td("連絡方法", contact.phone ?? contact.chat) : ""}
          </dl>
          ${phone.length ? `<h2 id="contact-phone">電話で相談する</h2><ul class="items">${phone.map(channelLink).join("")}</ul>` : ""}
          ${web.length ? `<h2 id="contact-web">Webで確認する</h2><ul class="items">${web.map(channelLink).join("")}</ul>` : ""}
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
      <p class="summary-count">${count.format(sorted.length)}件の窓口${checkedText ? ` · ${checkedText}確認` : ""}</p>
      <p>総務省 Govbot の${escapeHtml(source.date)}版から、窓口名、対象業務、受付時間、担当と連絡手段を整形しました。各レコードに原典のIDと本文を収録しています。</p>
      <ul class="items">
        <li><a href="${contactsData}">窓口データ（JSON）</a></li>
        <li><a href="${safeHrefAttr(source.workbook)}">総務省の原本（Excel）</a></li>
        <li><a href="${safeHrefAttr(source.url)}">総務省の配布ページ</a> · <a href="${safeHrefAttr(source.license)}">利用条件</a></li>
        <li><a href="/catalog-dcat.jsonld">データカタログ（DCAT）</a></li>
      </ul>
      ${contactBrowse(sorted, options.officialDirectories)}
    </article>`);
}
