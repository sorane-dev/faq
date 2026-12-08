import type { Entry, SourceReference } from "./model.ts";

const plantVarieties = "植物品種の権利と制度（種苗法）";

const foodLoss = {
  publisher: "農林水産省",
  title: "ろすのん・ポスター等（啓発資材）",
  url: "https://www.maff.go.jp/j/shokusan/recycle/syoku_loss/keihatsu.html",
};
const foodReporting = {
  publisher: "農林水産省",
  title: "食品リサイクル法に基づく定期報告の方法",
  url: "https://www.maff.go.jp/j/shokusan/recycle/syokuhin/s_houkoku/index.html",
};
const packaging = {
  publisher: "経済産業省",
  title: "容器包装の識別表示Q&A（プラマーク・紙マーク）",
  url: "https://www.meti.go.jp/policy/recycle/main/admin_info/law/02/faq/faq1.html",
};

export const govbotReplacementSources: SourceReference[] = [foodLoss, foodReporting, packaging]
  .map((source) => ({ ...source, kind: "article", status: "linked" }));

export function govbotReplacement({ id, topic }: Entry) {
  // The workbook marks these two unrelated series as plant variety protection.
  if (topic !== plantVarieties) return undefined;
  if (/^MF-B-a-\d+$/i.test(id)) return foodLoss;
  if (/^MF-B-[b-l]-\d+$/i.test(id)) return foodReporting;
  if (/^MF-C-[a-g]-\d+$/i.test(id)) return packaging;
}

const agricultureGuides = [
  { series: /^MF-A-/i, topic: "有機JAS", url: "https://www.maff.go.jp/j/jas/jas_kikaku/yuuki.html" },
  { series: /^MF-D-/i, topic: plantVarieties, url: "https://www.maff.go.jp/j/shokusan/hinshu/" },
  { series: /^MF-E-/i, topic: "令和8年熊本地震被災者支援情報", url: "https://www.maff.go.jp/j/saigai/r8_kumamotojishin.html" },
];

export function govbotAgency(entry: Entry) {
  const guide = agricultureGuides.find(({ series, topic }) => series.test(entry.id) && topic === entry.topic);
  return guide ? { agency: "農林水産省", agencyUrl: guide.url } : undefined;
}
