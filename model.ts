export interface Entry {
  id: string;
  topic: string;
  question: string;
  answer: string;
  answerStatus?: "official-referral";
  answerReferralUrl?: string;
  sourceId?: string;
  sourceUrl?: string;
  originalId?: string;
  verifiedAt?: string;
  effectiveFrom?: string;
  expiresAt?: string;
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
  snapshotAt?: string;
}

export const govbotSource: FaqSource = {
  id: "govbot",
  title: "総務省 Govbot FAQ",
  publisher: "総務省",
  url: "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq",
  license: "https://www.soumu.go.jp/menu_kyotsuu/policy/tyosaku.html",
};

export interface MunicipalChatbotLink {
  label: string;
  url: string;
}

export interface MunicipalChatbotRecord {
  id: string;
  region: string;
  prefecture: string;
  municipality: string;
  links: MunicipalChatbotLink[];
  notes?: string[];
  description?: string;
  originalText: string;
}

export interface MunicipalChatbotSnapshot {
  sourceUrl: string;
  pageUrl: string;
  fetchedAt: string;
  entries: MunicipalChatbotRecord[];
}

export interface Collection {
  checkedAt: string;
  references?: SourceReference[];
  govbot: Snapshot;
  sources: FaqSource[];
  entries: Entry[];
  municipalChatbots?: MunicipalChatbotSnapshot;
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

export type CandidateKind = "faq" | "contact" | "article" | "index" | "pdf" | "review" | "unavailable";

export interface CandidateSource {
  url: string;
  title: string;
  publisher: string;
  kind: CandidateKind;
}

export interface SourceReference extends CandidateSource {
  status: "collected" | "linked" | "unavailable";
  license?: string;
  checkedAt?: string;
  snapshotAt?: string;
  questions?: { title: string; url: string }[];
}
