import { prepareIndex, searchFaq } from "./search.mjs";

const form = document.querySelector("#contact-search");
const input = form.querySelector("#contact-query");
const select = form.querySelector("#contact-kind");
const results = document.querySelector("#contact-results");
const hits = document.querySelector("#contact-hits");
const status = document.querySelector("#contact-status");
const more = document.querySelector("#contact-more");
const browse = document.querySelector("#contact-browse");
const labels = { phone: "電話", web: "Web案内", chat: "チャット" };
const pageSize = 20;
let records;
let revision = 0;
let matches = [];

function addResults() {
  const rendered = hits.children.length;
  for (const contact of matches.slice(rendered, rendered + pageSize)) {
    const item = document.createElement("li");
    const heading = document.createElement("h3");
    const link = document.createElement("a");
    link.href = "/contacts/" + encodeURIComponent(contact.id.toLowerCase()) + ".html";
    link.textContent = contact.name;
    heading.append(link);
    const summary = document.createElement("p");
    summary.textContent = contact.service;
    const kinds = document.createElement("p");
    kinds.className = "contact-kinds";
    kinds.textContent = [
      contact.operator?.split("\n")[0], ...new Set(contact.channels.map(({ kind }) => labels[kind])),
    ].filter(Boolean).join(" · ");
    item.append(heading, summary);
    if (kinds.textContent) item.append(kinds);
    hits.append(item);
  }
  more.hidden = hits.children.length >= matches.length;
  status.textContent = `${matches.length.toLocaleString("ja-JP")}件（${hits.children.length.toLocaleString("ja-JP")}件表示）`;
}

async function refresh() {
  const current = ++revision;
  const query = input.value.trim();
  const kind = select.value;
  hits.replaceChildren();
  more.hidden = true;
  results.hidden = !query && !kind;
  browse.hidden = !results.hidden;
  if (results.hidden) {
    results.removeAttribute("aria-busy");
    return;
  }

  status.textContent = "窓口を検索しています。";
  results.setAttribute("aria-busy", "true");
  try {
    records ??= fetch(form.dataset.directory).then((response) => {
      if (!response.ok) throw new Error("Contact directory unavailable");
      return response.json();
    }).then(({ entries }) => prepareIndex(entries.map((entry) => ({
      ...entry,
      question: entry.name,
      answer: [entry.service, entry.operator, entry.context, entry.originalLabel, entry.phone, entry.address].join(" "),
    })))).catch((error) => {
      records = undefined;
      throw error;
    });
    const index = await records;
    if (current !== revision) return;
    const filtered = kind ? index.filter((entry) => entry.channels.some((channel) => channel.kind === kind)) : index;
    matches = query ? searchFaq(filtered, query) : filtered;
    if (matches.length) addResults();
    else {
      status.textContent = "該当する窓口はありません。相談したい内容を短い言葉で検索してください。";
      browse.hidden = false;
    }
  } catch {
    if (current !== revision) return;
    status.textContent = "検索用データを読み込めませんでした。窓口一覧から探せます。";
    browse.hidden = false;
  } finally {
    if (current === revision) results.removeAttribute("aria-busy");
  }
}

function loadAddress() {
  const params = new URLSearchParams(location.hash.slice(1));
  input.value = (params.get("q") ?? "").slice(0, 120);
  select.value = Object.hasOwn(labels, params.get("kind")) ? params.get("kind") : "";
  refresh();
}

function submit() {
  const params = new URLSearchParams();
  if (input.value.trim()) params.set("q", input.value.trim());
  if (select.value) params.set("kind", select.value);
  history.replaceState(null, "", params.size ? "#" + params : location.pathname);
  refresh();
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  submit();
});
select.addEventListener("change", submit);
more.addEventListener("click", () => {
  const index = hits.children.length;
  addResults();
  hits.children[index]?.querySelector("a").focus();
});
window.addEventListener("hashchange", loadAddress);
form.hidden = false;
loadAddress();
