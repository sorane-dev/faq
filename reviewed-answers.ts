import { createHash } from "node:crypto";
import type { Entry } from "./model.ts";

// Apply a verified referral only to the question and answer examined in the source.
const answerReferrals = new Map([
  ["D-b-66", {
    digest: "3e4d1c1f82ffe854434b7311eca83762281a8686145c9010572d79024d0709b3",
    title: "日本年金機構「従業員が70歳になったとき」",
    url: "https://www.nenkin.go.jp/shinsei/kounen/tekiyo/hihokensha/20140218.html",
    note: "配布元の回答は年金事務所の受付時間についての記載です。70歳到達時の手続きは、日本年金機構の案内をご確認ください。",
  }],
  ["MC-B-e-12", {
    digest: "6ae0559e21c3805a1c88876f3e5aa4c148fccf09e1f425d0d5cbed10b287b456",
    title: "経済産業省「AI事業者ガイドライン」",
    url: "https://www.meti.go.jp/shingikai/mono_info_service/ai_shakai_jisso/20260331_report.html",
    note: "配布元の回答は教育・リテラシーについての記載です。AI利用者のリスク分析は、AI事業者ガイドラインをご確認ください。",
  }],
  ["jp-ed7f5e1aba3680b88d09-7e7d1bced59ce4b542f2", {
    digest: "2de9eb3d63b52ec75102278407360b6831ceedcccdebf772b0b51d3927f26e29",
    title: "厚生労働省「産休・育休中の経済的支援 かんたん試算ツール」",
    url: "https://shussan.ikukyu-simu.mhlw.go.jp/",
    note: "公式FAQの例（2）は、条件に示す賃金額と計算式に記載された額が異なります。給付金の目安は、厚生労働省の試算ツールでご確認ください。",
  }],
  ["C-h-88", {
    digest: "d204567e91fd7c90434ea198787ed183251ab689ec04a208b6e8b3da8ecf4092",
    title: "厚生労働省「資格確認書について」",
    url: "https://www.mhlw.go.jp/stf/newpage_45470.html",
    note: "配布元の回答にある後期高齢者医療の暫定取扱いは2026年7月末までのものです。8月以降の交付は、ご加入の後期高齢者医療広域連合の案内をご確認ください。",
  }],
  ["B-f-8", {
    digest: "a27ff2e5aa423b7184752349710ff4fbd447dabb93aa08ba7e7f1cc773250130",
    title: "デジタル庁「金融機関で公金受取口座の手続きを行う方法」",
    url: "https://www.digital.go.jp/policies/account_registration/procedure-financial-institution",
    note: "2025年4月から、対応する金融機関の窓口等で公金受取口座を登録できます。必要書類と取扱金融機関は、デジタル庁の案内をご確認ください。",
  }],
  ["B-f-28", {
    digest: "ecad7ddab556785ba764f6b125083177edce62feabb887fd5e0f15b183e8f066",
    title: "デジタル庁「公金受取口座登録制度の概要」Q11",
    url: "https://www.digital.go.jp/policies/account_registration/faq-program#11",
    note: "配布元の回答は開始前の案内です。公金受取口座の登録と預貯金口座付番の違いは、デジタル庁の現行FAQをご確認ください。",
  }],
  ["jp-c70a2128ea9a92cc1e69-9d2a73a1fd36014d254f", {
    digest: "2d3efd77eedeecf152900c3f26e13339df22834a7059ab52e8802c7dc046486c",
    title: "消費者庁「指針に関するQ&A」Q28（知識の習得）",
    url: "https://www.caa.go.jp/policies/policy/representation/fair_labeling/faq/guideline#q28",
    note: "消費者庁のQ26では届出や資格・免許等は不要と説明しています。原典の3項目目は文が途中で終わっているため、知識の習得に関する説明はQ28をご確認ください。",
  }],
]);

export function reviewAnswer(entry: Entry): Entry {
  const review = answerReferrals.get(entry.id);
  if (!review) return entry;
  const digest = createHash("sha256").update(entry.question + "\0" + entry.answer).digest("hex");
  if (digest !== review.digest) return entry;
  return {
    ...entry,
    answerStatus: "official-referral",
    answerReferralUrl: review.url,
    answer: `【掲載時の注記】${review.note}\n<${review.title},${review.url}>`,
  };
}
