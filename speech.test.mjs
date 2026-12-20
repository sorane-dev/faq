import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReplySpeechText,
  createSpeechController,
  formatTextForSpeech,
  isSpeechSynthesisSupported,
  pickSpeechVoice,
  splitSpeechChunks,
} from "./static/speech.mjs";

test("isSpeechSynthesisSupported validates synth and utterance constructor", () => {
  assert.equal(isSpeechSynthesisSupported(null, undefined), false);
  assert.equal(isSpeechSynthesisSupported({ speak() {} }, class {}), false);
  assert.equal(isSpeechSynthesisSupported({ speak() {}, cancel() {} }, class {}), true);
});

test("formatTextForSpeech cleans markup, URLs, bullets, and truncates on sentence boundaries", () => {
  const raw = [
    "▸かいさぽなび",
    "悩み事に応じた相談窓口を探すツールです。",
    "▸スマートフォンは<こちら,https://liff.line.me/example?id=1>から",
    "詳細は https://example.go.jp/guide をご覧ください。",
    "※　利用にはLINE登録が必要です。",
  ].join("\n");

  const cleaned = formatTextForSpeech(raw);
  assert.ok(!cleaned.includes("https://"));
  assert.ok(!cleaned.includes("▸"));
  assert.ok(!cleaned.includes("※"));
  assert.match(cleaned, /かいさぽなび。悩み事に応じた相談窓口を探すツールです。/);
  assert.match(cleaned, /こちら/);
  assert.match(cleaned, /利用にはLINE登録が必要です。/);

  const long = "これはテストの文章です。".repeat(40);
  const truncated = formatTextForSpeech(long, { maxLength: 100 });
  assert.ok(truncated.length <= 100);
  assert.ok(truncated.endsWith("。"));
});

test("splitSpeechChunks keeps chunks within maxChunkLength and prefers sentence boundaries", () => {
  const text = "最初の文です。二番目の文です。三番目のとても長い文をテストしています。四番目の文です。";
  const chunks = splitSpeechChunks(text, 25);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 25));
  assert.equal(chunks.join(""), text);
});

test("buildReplySpeechText formats summary, faq, translated faq, contact, candidates, and empty replies", () => {
  const summary = buildReplySpeechText({
    kind: "summary",
    summaryText: "児童手当は https://example.go.jp で申請できます。",
    lang: "ja-JP",
  });
  assert.equal(summary.lang, "ja-JP");
  assert.ok(!summary.text.includes("https://"));

  const faqJa = buildReplySpeechText({
    kind: "faq",
    record: { question: "引っ越し時の手続きは？", answer: "転入先の市区町村で申請します。" },
  });
  assert.equal(faqJa.lang, "ja-JP");
  assert.match(faqJa.text, /引っ越し時の手続きは？/);
  assert.match(faqJa.text, /転入先の市区町村で申請します。/);

  const faqEn = buildReplySpeechText({
    kind: "faq",
    record: { question: "日本語の質問", answer: "日本語の回答" },
    translated: { question: "How do I move?", answer: "Apply at your new city office." },
    lang: "en-US",
  });
  assert.equal(faqEn.lang, "en-US");
  assert.match(faqEn.text, /How do I move\?/);

  const contact = buildReplySpeechText({
    kind: "contact",
    contacts: [
      {
        question: "横浜市のチャットボット",
        answer: "公式案内です（https://example.lg.jp）。",
        contact: { hours: "平日9:00〜17:00", phone: "045-000-0000" },
      },
    ],
  });
  assert.ok(!contact.text.includes("https://"));
  assert.match(contact.text, /横浜市のチャットボット/);
  assert.match(contact.text, /平日9:00〜17:00/);
  assert.match(contact.text, /045-000-0000/);

  const candidates = buildReplySpeechText({
    kind: "candidates",
    statusText: "関連する公式FAQ・窓口を表示します。",
    candidates: [{ question: "候補1" }, { question: "候補2" }, { question: "候補3" }, { question: "候補4" }],
  });
  assert.match(candidates.text, /候補1/);
  assert.match(candidates.text, /候補3/);
  assert.ok(!candidates.text.includes("候補4"));

  const empty = buildReplySpeechText({
    kind: "empty",
    noResultsText: "該当する回答が見つかりませんでした。",
    lang: "ja",
  });
  assert.equal(empty.text, "該当する回答が見つかりませんでした。");
});

test("pickSpeechVoice prefers local exact match, then local prefix, then remote matches", () => {
  const remoteExact = { name: "Remote ja-JP", lang: "ja-JP", localService: false };
  const localPrefix = { name: "Local ja", lang: "ja", localService: true };
  const localExact = { name: "Local ja-JP", lang: "ja-JP", localService: true };
  assert.equal(pickSpeechVoice([remoteExact, localPrefix, localExact], "ja-JP"), localExact);
  assert.equal(pickSpeechVoice([remoteExact, localPrefix], "ja-JP"), localPrefix);
  assert.equal(pickSpeechVoice([remoteExact], "ja-JP"), remoteExact);
  assert.equal(pickSpeechVoice([{ name: "fr-FR", lang: "fr-FR", localService: true }], "ja-JP"), undefined);
});

test("createSpeechController plays chunks sequentially and cancels cleanly without leaking stale callbacks", () => {
  const spoken = [];
  let cancels = 0;
  const states = [];
  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = "";
      this.voice = undefined;
      this.onend = null;
      this.onerror = null;
    }
  }
  const synth = {
    getVoices: () => [{ name: "Kyoko", lang: "ja-JP", localService: true }],
    speak(u) { spoken.push(u); },
    cancel() { cancels += 1; },
  };

  const controller = createSpeechController({
    synth,
    Utterance: MockUtterance,
    onStateChange: (state) => states.push(state),
  });

  assert.equal(controller.isSupported(), true);
  assert.equal(controller.speak("一文目です。二文目です。", { id: "tts-1", lang: "ja-JP", maxChunkLength: 8 }), true);
  assert.equal(controller.isSpeaking(), true);
  assert.equal(controller.activeId(), "tts-1");
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].voice.name, "Kyoko");

  // Advance first chunk to trigger second chunk.
  spoken[0].onend();
  assert.equal(spoken.length, 2);
  assert.equal(controller.isSpeaking(), true);

  // Stop mid-playback and verify stale callback does not restart or flip state.
  controller.stop();
  assert.equal(controller.isSpeaking(), false);
  assert.equal(controller.activeId(), null);
  assert.ok(cancels >= 2);
  spoken[1].onend();
  assert.equal(spoken.length, 2);

  // Error stops cleanly.
  assert.equal(controller.speak("エラー確認。", { id: "tts-2", lang: "ja-JP" }), true);
  spoken[2].onerror();
  assert.equal(controller.isSpeaking(), false);
  assert.equal(states.at(-1).speaking, false);
});
