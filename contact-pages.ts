import { escapeHtml } from "@sorane/core";
import { contactsData, contactsHome, contactUrl, type Contact, type ContactChannel } from "./contacts.ts";

const count = new Intl.NumberFormat("ja-JP");
const kindLabel = { phone: "電話", web: "Web案内", chat: "チャット" } as const;
const pageSize = 30;

function card(contact: Contact): string {
  const types = [...new Set(contact.channels.map((channel) => kindLabel[channel.kind]))];
  const details = [contact.operator?.split("\n")[0], ...types].filter(Boolean);
  return `<li>
    <h3><a href="${contactUrl(contact.id)}">${escapeHtml(contact.name)}</a></h3>
    <p>${escapeHtml(contact.service.replace(/\s+/g, " "))}</p>
    ${details.length ? `<p class="contact-kinds">${escapeHtml(details.join(" · "))}</p>` : ""}
  </li>`;
}

function channelLink(channel: ContactChannel) {
  if (channel.kind === "phone") {
    return `<li><a href="tel:${escapeHtml(channel.number.replace("#", "%23"))}">${escapeHtml(channel.label)}</a></li>`;
  }
  return `<li><a href="${escapeHtml(channel.url)}">${escapeHtml(channel.label)}</a></li>`;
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
  baseUrl: string;
  html: (path: string, title: string, body: string, scripts?: string[]) => void;
  write: (path: string, body: string) => void;
}) {
  const { contacts, source, checkedAt, baseUrl, html, write } = options;
  const sorted = [...contacts].sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
  const pages = Math.ceil(sorted.length / pageSize);
  const listUrl = (page: number) => page === 1 ? contactsHome : `/contacts/page-${page}.html`;
  const checkedText = checkedAt
    ? new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" }).format(new Date(checkedAt))
    : undefined;
  const breadcrumb = `<p class="breadcrumb"><a href="/">FAQを探す</a> / <a href="${contactsHome}">窓口を探す</a></p>`;

  write(contactsData.slice(1), JSON.stringify({
    schemaVersion: 1,
    checkedAt,
    source,
    entries: sorted.map((entry) => ({ ...entry, url: baseUrl + contactUrl(entry.id) })),
  }, null, 2) + "\n");

  for (let page = 1; page <= pages; page++) {
    const title = page === 1 ? "窓口を探す" : `窓口を探す（${page}ページ）`;
    const search = page === 1 ? `
      <form id="contact-search" data-directory="${contactsData}" hidden>
        <label for="contact-query">窓口名や相談内容</label>
        <div class="search-row">
          <input type="search" id="contact-query" maxlength="120" placeholder="例：年金、税関、子育て">
          <button type="submit">検索</button>
        </div>
        <label class="topic-select" for="contact-kind">連絡手段
          <select id="contact-kind">
            <option value="">すべて</option>
            <option value="phone">電話</option>
            <option value="web">Web案内</option>
            <option value="chat">チャット</option>
          </select>
        </label>
      </form>
      <section id="contact-results" aria-labelledby="contact-results-heading" hidden>
        <h2 id="contact-results-heading">検索結果</h2>
        <p id="contact-status" role="status"></p>
        <ul id="contact-hits" class="items contact-cards"></ul>
        <button id="contact-more" class="secondary" type="button" hidden>次の結果を表示</button>
      </section>` : "";
    html(listUrl(page).slice(1), title, `
      ${breadcrumb}
      <article class="contact-page">
        <h1>${title}</h1>
        <p class="summary-count"${checkedAt ? ` data-checked-at="${escapeHtml(checkedAt)}"` : ""}>${count.format(contacts.length)}件の窓口</p>
        ${page === 1 ? `
          <p>国の相談窓口や電話・Web案内を、窓口名や相談したい内容から探せます。</p>
          <p><a href="/contact-data.html">窓口データと出典</a></p>` : ""}
        ${search}
        <section id="contact-browse" aria-labelledby="contact-browse-heading">
          <h2 id="contact-browse-heading">窓口一覧</h2>
          <ul class="items contact-cards">${sorted.slice((page - 1) * pageSize, page * pageSize).map(card).join("")}</ul>
          <nav class="pager" aria-label="窓口一覧のページ">
            ${page > 1 ? `<a class="secondary" href="${listUrl(page - 1)}">前のページ</a>` : ""}
            <span>${page} / ${pages}</span>
            ${page < pages ? `<a class="secondary" href="${listUrl(page + 1)}">次のページ</a>` : ""}
          </nav>
        </section>
      </article>`, page === 1 ? ["/static/contacts.mjs"] : []);
  }

  for (const contact of sorted) {
    const phone = contact.channels.filter(({ kind }) => kind === "phone");
    const web = contact.channels.filter(({ kind }) => kind !== "phone");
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
          <p><a href="${escapeHtml(source.url)}">出典　総務省 Govbot</a> · ${escapeHtml(contact.id)}
            · <a href="${escapeHtml(source.license)}">利用条件</a></p>
        </section>
      </article>`);
  }

  html("contact-data.html", "窓口データ", `
    ${breadcrumb}
    <article class="dataset-page">
      <h1>窓口データ</h1>
      <p class="summary-count">${count.format(contacts.length)}件の窓口${checkedText ? ` · ${checkedText}確認` : ""}</p>
      <p>総務省 Govbot の${escapeHtml(source.date)}版から、窓口名、対象業務、受付時間、担当と連絡手段を整形しました。各レコードに原典のIDと本文を収録しています。</p>
      <ul class="items">
        <li><a href="${contactsData}">窓口データ（JSON）</a></li>
        <li><a href="${escapeHtml(source.workbook)}">総務省の原本（Excel）</a></li>
        <li><a href="${escapeHtml(source.url)}">総務省の配布ページ</a> · <a href="${escapeHtml(source.license)}">利用条件</a></li>
        <li><a href="/catalog-dcat.jsonld">データカタログ（DCAT）</a></li>
      </ul>
    </article>`);
}
