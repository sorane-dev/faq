export interface Entry {
  id: string;
  topic: string;
  question: string;
  answer: string;
  sourceId?: string;
  sourceUrl?: string;
  originalId?: string;
}

export interface Snapshot {
  source: string;
  workbook: string;
  date: string;
  sha256: string;
  entries: Entry[];
}

export interface FaqSource {
  id: string;
  title: string;
  publisher: string;
  url: string;
  license: string;
  catalogUrl?: string;
}

export interface Dataset {
  name: string;
  title: string;
  publisher: string;
  publisherId: string;
  url: string;
  landingPage?: string;
  publisherPage?: string;
  resources: { title: string; url: string; format: string }[];
}

export const govbotSource: FaqSource = {
  id: "govbot",
  title: "総務省 Govbot FAQ",
  publisher: "総務省",
  url: "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq",
  license: "https://www.soumu.go.jp/menu_kyotsuu/policy/tyosaku.html",
};

export const catalogHome = "https://data.e-gov.go.jp/data/ja/dataset/";
export const catalogTerms = "https://data.e-gov.go.jp/info/terms/";

export function faqLabel(value: string): boolean {
  return /\bFAQ|\bQ\s*[&＆]\s*A|よくある(?:ご|お|御)?(?:質問|問[い]?合[わ]?せ)|質疑応答/i.test(value.normalize("NFKC"));
}

export interface Collection {
  checkedAt: string;
  govbot: Snapshot;
  sources: FaqSource[];
  entries: Entry[];
  datasets: Dataset[];
}

export function governmentUrl(value: string | undefined, base?: string): string | undefined {
  if (!value?.trim()) return;
  try {
    const url = new URL(value, base);
    if (["https:", "http:"].includes(url.protocol) && url.hostname.endsWith(".go.jp") &&
        !url.port && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
}
