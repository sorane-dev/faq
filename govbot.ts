import type { Entry, SourceReference } from "./model.ts";

const plantVarieties = "植物品種の権利と制度（種苗法）";
const groupedRecycling = "食品ロス削減・食品リサイクル・容器包装リサイクル";

const correctedGuides = [
  {
    series: /^MF-B-a-\d+$/i,
    topic: "食品ロス削減",
    publisher: "農林水産省",
    title: "ろすのん・ポスター等（啓発資材）",
    url: "https://www.maff.go.jp/j/shokusan/recycle/syoku_loss/keihatsu.html",
  },
  {
    series: /^MF-B-[b-l]-\d+$/i,
    topic: "食品リサイクル",
    publisher: "農林水産省",
    title: "食品リサイクル法に基づく定期報告の方法",
    url: "https://www.maff.go.jp/j/shokusan/recycle/syokuhin/s_houkoku/index.html",
  },
  {
    series: /^MF-C-[a-g]-\d+$/i,
    topic: "容器包装の識別表示",
    publisher: "経済産業省",
    title: "容器包装の識別表示Q&A（プラマーク・紙マーク）",
    url: "https://www.meti.go.jp/policy/recycle/main/admin_info/law/02/faq/faq1.html",
  },
];

export const govbotAdditionalGuides: SourceReference[] = correctedGuides
  .map(({ publisher, title, url }) => ({ publisher, title, url, kind: "article", status: "linked" }));

export function correctGovbotTopic(entry: Entry): Entry {
  // Keep verified series distinct when Govbot groups the three topics together.
  if (entry.topic !== plantVarieties && entry.topic !== groupedRecycling) return entry;
  const guide = correctedGuides.find(({ series }) => series.test(entry.id));
  return guide ? { ...entry, topic: guide.topic } : entry;
}

const agricultureGuides = [
  { series: /^MF-A-/i, topic: "有機JAS", url: "https://www.maff.go.jp/j/jas/jas_kikaku/yuuki.html" },
  { series: /^MF-D-/i, topic: plantVarieties, url: "https://www.maff.go.jp/j/shokusan/hinshu/" },
  { series: /^MF-E-/i, topic: "令和8年熊本地震被災者支援情報", url: "https://www.maff.go.jp/j/saigai/r8_kumamotojishin.html" },
];

export function govbotAgency(entry: Entry) {
  const corrected = correctedGuides.find(({ series, topic }) => series.test(entry.id) && topic === entry.topic);
  if (corrected) return { agency: corrected.publisher, agencyUrl: corrected.url };
  const guide = agricultureGuides.find(({ series, topic }) => series.test(entry.id) && topic === entry.topic);
  return guide ? { agency: "農林水産省", agencyUrl: guide.url } : undefined;
}
