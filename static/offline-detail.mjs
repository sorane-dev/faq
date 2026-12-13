import { readSaved, savedSet } from "./offline-data.mjs";

const title = document.querySelector("#offline-title");
const details = document.querySelector("#offline-content");
const dateLabel = document.querySelector("#offline-date");
const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" });

function element(name, text) {
  const node = document.createElement(name);
  node.textContent = text;
  return node;
}

function link(label, href) {
  const url = URL.parse(href);
  if (!url || !["https:", "http:", "tel:"].includes(url.protocol)) return null;
  const result = element("a", label);
  result.href = url.href;
  return result;
}

function fields(contact) {
  const list = document.createElement("dl");
  list.className = "contact-fields";
  for (const [label, value] of [
    ["受付時間", contact.hours], ["担当", contact.operator], ["所在地", contact.address],
    ["電話番号", contact.phone], ["FAX", contact.fax], ["利用料", contact.cost],
  ]) {
    if (value) list.append(element("dt", label), element("dd", value));
  }
  return list;
}

async function mount() {
  const pack = await savedSet();
  if (!pack) return;
  dateLabel.textContent = `保存済みデータ（${date.format(new Date(pack.checkedAt))}確認分）`;
  const path = location.pathname;
  const record = (await readSaved(pack, "index")).find(({ url }) => url === path);
  if (!record) return;
  title.textContent = record.question;
  if (record.kind === "faq") title.classList.add("faq-question-lead");
  details.replaceChildren();
  if (record.detail) details.append(element("p", record.detail));
  details.append(element("p", record.answer));
  if (record.kind === "contact") {
    const { entries } = await readSaved(pack, "contacts");
    const contact = entries.find(({ id }) => id.toLowerCase() === record.id.toLowerCase());
    if (contact) {
      details.append(fields(contact));
      const channels = document.createElement("ul");
      for (const channel of contact.channels) {
        const href = channel.kind === "phone" ? `tel:${channel.number.replace("#", "%23")}` : channel.url;
        const anchor = link(channel.label, href);
        if (anchor) {
          const item = document.createElement("li");
          item.append(anchor);
          channels.append(item);
        }
      }
      if (channels.children.length) details.append(channels);
    }
  }
  const official = link("出典を開く（オンライン）", record.sourceUrl);
  if (official) details.append(official);
  const agency = link(record.agency || "案内機関を開く（オンライン）", record.agencyUrl);
  if (agency) details.append(element("br", ""), agency);
}

mount().catch(() => {
  details.append(element("p", "保存済みデータを読み込めませんでした。"));
});
