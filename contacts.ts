import type { Entry } from "./model.ts";

export const contactTopic = "国等の相談窓口はこちら";
export const contactsHome = "/contact-data.html#contacts";
export const contactsData = "/data/contacts-current.json";

const fieldLabels = {
  "対象業務等": "service",
  "電話番号": "phone",
  "電話": "phone",
  "受付時間": "hours",
  "通話料": "cost",
  "利用料": "cost",
  "通信料": "cost",
  "担当": "operator",
  "チャットボットはこちら": "chat",
  "メールアドレス": "email",
  "メール": "email",
  "FAX": "fax",
  "ＦＡＸ": "fax",
  "ファクス": "fax",
  "ファックス": "fax",
  "所在地": "address",
  "住所": "address",
} as const;

type ContactField = typeof fieldLabels[keyof typeof fieldLabels];

export type ContactChannel =
  | { kind: "phone"; number: string; label: string }
  | { kind: "web" | "chat"; url: string; label: string };

export interface Contact {
  id: string;
  name: string;
  service: string;
  operator?: string;
  address?: string;
  hours?: string;
  cost?: string;
  phone?: string;
  email?: string;
  fax?: string;
  chat?: string;
  channels: ContactChannel[];
  context: string;
  originalLabel: string;
  originalText: string;
  sourceKind?: "govbot" | "municipal-chatbot";
  region?: string;
  prefecture?: string;
  municipality?: string;
  sourceUrl?: string;
  sourceLabel?: string;
  sourceLicense?: string;
}

export function contactUrl(id: string): string {
  return `/contacts/${id.toLowerCase()}.html`;
}

function httpUrl(value: string): string | undefined {
  const url = URL.parse(value);
  if (url && !url.username && !url.password && ["https:", "http:"].includes(url.protocol)) return url.href;
}

export function officialLinks(value: string): { url: string; label: string }[] {
  const links = new Map<string, string>();
  const labeled = /<([^<>]+?),\s*(https?:\/\/[^<>\s]+)>/gi;
  const remaining = value.replace(labeled, (_, label: string, href: string) => {
    const url = httpUrl(href);
    if (url) links.set(url, label.trim());
    return "";
  });
  for (const match of remaining.matchAll(/https?:\/\/[^<>\s、。）」]+/gi)) {
    const url = httpUrl(match[0]);
    if (url && !links.has(url)) links.set(url, "公式の案内");
  }
  return [...links].map(([url, label]) => ({ url, label }));
}

function phoneChannels(field: string): ContactChannel[] {
  const phones = new Map<string, string>();
  for (const line of field.split("\n")) {
    const plain = line.normalize("NFKC").replace(/https?:\/\/\S+/gi, "")
      .split(/FAX|ファクス|ファックス/i, 1)[0].trim();
    const pattern = /(?<![#\d])(?:#\d{4}|(?:188|189)(?!\d)|0\d{1,4}(?:[-‐−–―ー]\d{1,6}){1,2})(?!\d)/g;
    for (const matched of plain.matchAll(pattern)) {
      const number = matched[0].replace(/[^#\d]/g, "");
      if ((number.length >= 10 && number.length <= 11) || /^(?:#\d{4}|188|189)$/.test(number)) {
        if (!phones.has(number)) phones.set(number, line.trim());
      }
    }
  }
  return [...phones].map(([number, label]) => ({ kind: "phone", number, label }));
}

const verifiedContactGuides = new Map([
  ["E-14", { url: "https://www.jftc.go.jp/soudan/soudan/freelance.html", label: "公正取引委員会のフリーランス相談窓口" }],
  ["W-82", { url: "https://www.nite.go.jp/nite/innovation/index.html", label: "製品評価技術基盤機構のチームNITE案内" }],
]);

export function extractContact(entry: Entry): Contact | undefined {
  const lines = entry.answer.split(/\r?\n/);
  const fields = new Map<ContactField, string[]>();
  const prefix: string[] = [];
  let target = prefix;
  for (const line of lines) {
    const field = /^\s*([^:：]+?)\s*[:：]\s*(.*)$/.exec(line) ?? /^\s*[（(](メール)[）)]\s*(.+)$/.exec(line);
    const label = field?.[1].trim();
    const key = label && Object.hasOwn(fieldLabels, label) ? fieldLabels[label as keyof typeof fieldLabels] : undefined;
    if (key && field) {
      target = fields.get(key) ?? [];
      fields.set(key, target);
      if (target.length) target.push("");
      target.push(field[2]);
    } else {
      target.push(line);
    }
  }
  const field = (name: ContactField) => fields.get(name)?.join("\n").trim() || undefined;
  const service = field("service");
  if (!service) {
    if (entry.topic === contactTopic) throw new Error(`Missing contact service description for ${entry.id}`);
    return undefined;
  }

  const phone = field("phone");
  const chat = field("chat");
  const channels: ContactChannel[] = [
    ...phoneChannels(phone ?? ""),
    ...officialLinks(chat ?? "").map((link) => ({ kind: "chat" as const, ...link })),
  ];
  const linked = new Set(channels.flatMap((channel) => channel.kind === "phone" ? [] : [channel.url]));
  for (const link of officialLinks(entry.answer)) {
    if (!linked.has(link.url)) channels.push({ kind: "web", ...link });
  }
  const guide = verifiedContactGuides.get(entry.id);
  if (guide && !channels.length) channels.push({ kind: "web", ...guide });
  const name = prefix.join(" ").replace(/\s+/g, " ").trim() || entry.question.replace(/\s+/g, " ").trim();
  return {
    id: entry.id, name, service, operator: field("operator"), address: field("address"),
    hours: field("hours"), cost: field("cost"), phone, email: field("email"), fax: field("fax"), chat,
    channels, context: entry.topic, originalLabel: entry.question, originalText: entry.answer,
  };
}
