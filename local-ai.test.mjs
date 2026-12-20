import assert from "node:assert/strict";
import test from "node:test";
import {
  buildClarificationOptions,
  buildJapaneseQueryRewritePrompt,
  buildStrictSelectionPrompt,
  buildSummaryPrompt,
  combineChatRetrieval,
  createLocalAiProvider,
  createLocalTranslator,
  dedupeRecords,
  detectSensitiveInput,
  evaluateRecordFreshness,
  extractRecordTopic,
  hasContactIntent,
  isNonJapaneseQuery,
  mergeCandidateLists,
  normalizeAvailability,
  normalizeLanguageTag,
  parseExpandedKeywords,
  parseJapaneseRewrite,
  parseStrictSelection,
  resolveAutoChatMode,
  resolveBrowserLanguage,
  resolveChatMode,
  safeHref,
  selectRelevantContacts,
  verifySummaryGrounding,
} from "./static/local-ai.mjs";

test("resolveChatMode and normalizeAvailability handle valid and fallback values", () => {
  assert.equal(resolveChatMode("strict"), "strict");
  assert.equal(resolveChatMode("summary"), "summary");
  assert.equal(resolveChatMode("unknown"), "summary");
  assert.equal(resolveChatMode(undefined), "summary");

  assert.equal(normalizeAvailability("available"), "available");
  assert.equal(normalizeAvailability("readily"), "available");
  assert.equal(normalizeAvailability("downloadable"), "downloadable");
  assert.equal(normalizeAvailability("after-download"), "downloadable");
  assert.equal(normalizeAvailability("downloading"), "downloading");
  assert.equal(normalizeAvailability("no"), "unavailable");
  assert.equal(normalizeAvailability(undefined), "unavailable");
});

test("safeHref permits safe links and blocks unsafe protocols or traversal", () => {
  assert.equal(safeHref("/a-b-26.html#answer"), "/a-b-26.html#answer");
  assert.equal(safeHref("https://www.soumu.go.jp/"), "https://www.soumu.go.jp/");
  assert.equal(safeHref("javascript:alert(1)"), "#");
  assert.equal(safeHref("//evil.example/a"), "#");
  assert.equal(safeHref("/\\evil.example"), "#");
  assert.equal(safeHref("https://user:pass@example.com/"), "#");
  assert.equal(safeHref("/foo\nbar"), "#");
  assert.equal(safeHref("tel:0335804111"), "#");
  assert.equal(safeHref("tel:0335804111", { allowTel: true }), "tel:0335804111");
});

test("dedupeRecords prefers original over distribution and mergeCandidateLists preserves order", () => {
  const dist = {
    id: "A-b-26",
    kind: "faq",
    question: "児童手当の申請",
    answer: "転入先の市区町村で申請します。",
    sourceRole: "distribution",
  };
  const orig = {
    id: "orig-1",
    kind: "faq",
    question: "児童手当の申請",
    answer: "転入先の市区町村で申請します。",
    sourceRole: "original",
  };
  const contact = {
    id: "P-20",
    kind: "contact",
    question: "法務省代表電話番号",
    answer: "法務省全般のお問い合わせ",
  };

  const deduped = dedupeRecords([dist, orig, contact]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].id, "orig-1");
  assert.equal(deduped[1].id, "P-20");

  const merged = mergeCandidateLists([contact], [dist, orig], 2);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "P-20");
  assert.equal(merged[1].id, "orig-1");
});

test("buildStrictSelectionPrompt and parseStrictSelection validate JSON selection", () => {
  const candidates = [
    { question: "Q1", detail: "子育て", answer: "A1" },
    { question: "Q2", detail: "税", answer: "A2" },
  ];
  const { systemPrompt, userPrompt, schema } = buildStrictSelectionPrompt("Q1?", candidates);
  assert.match(systemPrompt, /sourceは0/);
  assert.equal(schema.properties.source.type, "integer");
  const parsedPrompt = JSON.parse(userPrompt);
  assert.equal(parsedPrompt.passages.length, 2);
  assert.equal(parsedPrompt.passages[0].source, 1);

  assert.deepEqual(parseStrictSelection('{"source": 2}', candidates), { matched: candidates[1], sourceIndex: 2 });
  assert.deepEqual(parseStrictSelection({ source: 0 }, candidates), { matched: null, sourceIndex: 0 });
  assert.deepEqual(parseStrictSelection('{"source": 99}', candidates), { matched: null, sourceIndex: 0 });
  assert.deepEqual(parseStrictSelection("not-json", candidates), { matched: null, sourceIndex: 0 });
});

test("buildSummaryPrompt caps history, numbers sources, and respects maxChars", () => {
  const candidates = [
    { question: "児童手当について", detail: "子育て", url: "/a-b-26.html", answer: "ア".repeat(2000) },
    { question: "届出期限", detail: "子育て", url: "/a-b-27.html", answer: "イ".repeat(2000) },
  ];
  const { systemPrompt, userPrompt } = buildSummaryPrompt("手続きはいつまで？", candidates, {
    history: ["最初の質問", "二つ目の質問", "直近の質問"],
    maxChars: 900,
  });
  assert.match(systemPrompt, /\[1\]/);
  assert.ok(!userPrompt.includes("最初の質問"), "should keep only last 2 turns");
  assert.ok(userPrompt.includes("二つ目の質問"));
  assert.ok(userPrompt.includes("直近の質問"));
  assert.ok(userPrompt.includes("[1] 児童手当について"));
  assert.ok(userPrompt.length <= 900, `expected <= 900 chars, got ${userPrompt.length}`);

  const empty = buildSummaryPrompt("質問", [], {});
  assert.match(empty.userPrompt, /参照できる出典がありません/);
});

test("parseExpandedKeywords dedupes, filters exact query, and caps at 4", () => {
  const keywords = parseExpandedKeywords(
    JSON.stringify({ keywords: ["児童手当", "児童手当", "転居 手続き", "転居 手続き", "支給要件", "申請期限", "届出窓口", "余分"] }),
    "児童手当",
  );
  assert.deepEqual(keywords, ["転居 手続き", "支給要件", "申請期限", "届出窓口"]);
  assert.deepEqual(parseExpandedKeywords("invalid", "q"), []);
});

test("createLocalAiProvider prefers native mobile bridge over Web Prompt API", async () => {
  let bridgeCalls = 0;
  let webCalls = 0;
  const candidate = { id: "A-b-26", question: "転居したときの児童手当", answer: "15日以内に申請してください。" };
  const provider = createLocalAiProvider({
    lang: "ja",
    bridge: {
      label: "Apple Foundation Models",
      async availability() {
        bridgeCalls += 1;
        return "available";
      },
      async expandKeywords() {
        return ["児童手当", "転居"];
      },
      async selectStrictAnswer(question, candidates) {
        assert.equal(question, "引っ越したら？");
        return { source: candidates.length };
      },
      async summarizeAnswer(question, candidates, { onChunk }) {
        onChunk?.("15日以内に申請してください [1]。");
        return { text: "15日以内に申請してください [1]。", sources: candidates };
      },
    },
    languageModel: {
      async availability() {
        webCalls += 1;
        return "available";
      },
      async create() {
        webCalls += 1;
        throw new Error("Should not use Web Prompt API when bridge is present");
      },
    },
  });

  assert.equal(provider.id, "native-bridge");
  assert.equal(provider.label, "Apple Foundation Models");
  assert.equal(await provider.availability(), "available");
  assert.deepEqual(await provider.expandKeywords("引っ越したら？"), ["児童手当", "転居"]);
  assert.deepEqual(await provider.selectStrictAnswer("引っ越したら？", [candidate]), {
    matched: candidate,
    sourceIndex: 1,
  });
  let streamed = "";
  const summary = await provider.summarizeAnswer("引っ越したら？", [candidate], {
    onChunk(text) {
      streamed = text;
    },
  });
  assert.equal(streamed, "15日以内に申請してください [1]。");
  assert.equal(summary.text, "15日以内に申請してください [1]。");
  assert.equal(bridgeCalls, 1);
  assert.equal(webCalls, 0);
});

test("createLocalAiProvider runs Web Prompt API prepare, strict selection, streaming summary, and destroys sessions", async () => {
  let state = "downloadable";
  let destroyed = 0;
  let lastUsageCheck = false;
  const candidate = { id: "A-b-26", question: "転居したときの児童手当", answer: "15日以内に申請してください。" };

  const languageModel = {
    async availability() {
      return state;
    },
    async create(options) {
      if (options.monitor) {
        const listeners = [];
        options.monitor({
          addEventListener(name, fn) {
            if (name === "downloadprogress") listeners.push(fn);
          },
        });
        for (const fn of listeners) fn({ loaded: 0.5 });
        for (const fn of listeners) fn({ loaded: 1 });
        state = "available";
      }
      return {
        inputQuota: 100,
        async measureInputUsage() {
          lastUsageCheck = true;
          return 120;
        },
        destroy() {
          destroyed += 1;
        },
        async prompt(input, promptOpts) {
          if (promptOpts?.responseConstraint?.required?.[0] === "keywords") {
            return JSON.stringify({ keywords: ["児童手当", "認定請求"] });
          }
          if (promptOpts?.responseConstraint?.required?.[0] === "source") {
            return JSON.stringify({ source: 1 });
          }
          return "fallback response";
        },
        async *promptStreaming() {
          yield "転入先の市区町村で";
          yield "15日以内に申請が必要です [1]。";
        },
      };
    },
  };

  const provider = createLocalAiProvider({ lang: "ja", bridge: undefined, languageModel });
  assert.equal(provider.id, "web-prompt-api");
  assert.equal(await provider.availability(), "downloadable");

  const progressEvents = [];
  assert.equal(await provider.prepare({ onProgress: (v) => progressEvents.push(v) }), "available");
  assert.deepEqual(progressEvents, [0.5, 1]);
  assert.equal(await provider.availability(), "available");

  assert.deepEqual(await provider.expandKeywords("引っ越ししたら？"), ["児童手当", "認定請求"]);
  assert.deepEqual(await provider.selectStrictAnswer("引っ越ししたら？", [candidate]), {
    matched: candidate,
    sourceIndex: 1,
  });

  const chunks = [];
  const summary = await provider.summarizeAnswer("引っ越ししたら？", [candidate], {
    onChunk: (partial) => chunks.push(partial),
  });
  assert.equal(lastUsageCheck, true);
  assert.deepEqual(chunks, [
    "転入先の市区町村で",
    "転入先の市区町村で15日以内に申請が必要です [1]。",
  ]);
  assert.equal(summary.text, "転入先の市区町村で15日以内に申請が必要です [1]。");
  assert.equal(destroyed, 4);
});

test("createLocalAiProvider falls back to session.prompt and cleans up on errors or unavailable API", async () => {
  let destroyed = 0;
  const candidate = { question: "Q", answer: "A" };
  const promptOnlyProvider = createLocalAiProvider({
    bridge: undefined,
    languageModel: {
      async availability() {
        return "available";
      },
      async create() {
        return {
          destroy() {
            destroyed += 1;
          },
          async prompt() {
            return "要約テスト [1]。";
          },
        };
      },
    },
  });

  const result = await promptOnlyProvider.summarizeAnswer("Q", [candidate]);
  assert.equal(result.text, "要約テスト [1]。");
  assert.equal(destroyed, 1);

  const errorProvider = createLocalAiProvider({
    bridge: undefined,
    languageModel: {
      async availability() {
        return "available";
      },
      async create() {
        return {
          destroy() {
            destroyed += 1;
          },
          async prompt() {
            throw new Error("Inference failed");
          },
        };
      },
    },
  });
  await assert.rejects(() => errorProvider.selectStrictAnswer("Q", [candidate]), /Inference failed/);
  assert.equal(destroyed, 2);

  const noneProvider = createLocalAiProvider({ bridge: undefined, languageModel: undefined });
  assert.equal(noneProvider.id, "none");
  assert.equal(await noneProvider.availability(), "unavailable");
  assert.deepEqual(await noneProvider.selectStrictAnswer("Q", [candidate]), { matched: null, sourceIndex: 0 });
  assert.deepEqual(await noneProvider.summarizeAnswer("Q", [candidate]), { text: "", sources: [], lang: "ja" });
});

test("dedupeRecords deduplicates by canonical URL and retains earlier full-text record", () => {
  const fullLocal = {
    id: "A-b-26",
    kind: "faq",
    question: "児童手当を受け取っている人が他の市区町村へ転出する時は、手続が必要でしょうか。",
    answer: "A".repeat(2200),
    url: "/a-b-26.html",
    sourceRole: "distribution",
  };
  const truncatedOnline = {
    kind: "faq",
    question: "児童手当を受け取っている人が他の市区町村へ転出する時は、手続が必要でしょうか。",
    answer: "A".repeat(1800),
    url: "/A-B-26.html#answer",
    sourceRole: "distribution",
    related: true,
  };

  const deduped = dedupeRecords([fullLocal, truncatedOnline]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].answer.length, 2200);
  assert.equal(deduped[0].id, "A-b-26");
});

test("combineChatRetrieval merges strict local matches ahead of semantic results and handles fallbacks", () => {
  const normalize = (value) => String(value ?? "").normalize("NFKC").toLowerCase().trim();
  const ab26 = {
    id: "A-b-26",
    kind: "faq",
    question: "転出時の児童手当の手続",
    answer: "15日以内に転入先の市区町村で申請が必要です。",
    url: "/a-b-26.html",
    canAnswer: true,
  };
  const ab27 = {
    kind: "faq",
    question: "単身赴任時の児童手当",
    answer: "単身赴任等の場合の案内です。",
    url: "/a-b-27.html",
    related: true,
  };
  const ab1 = {
    kind: "faq",
    question: "児童手当の制度",
    answer: "児童手当制度の概要です。",
    url: "/a-b-1.html",
    related: true,
  };

  const semanticWithLocal = combineChatRetrieval({
    queryText: "引っ越すけど子ども手当はどうなる？",
    online: { retrieval: "semantic", results: [ab27, ab1] },
    localFaqs: [ab26],
    normalize,
  });
  assert.equal(semanticWithLocal.source, "semantic");
  assert.deepEqual(semanticWithLocal.results.map(({ url }) => url), ["/a-b-26.html", "/a-b-27.html", "/a-b-1.html"]);
  assert.deepEqual(semanticWithLocal.strictPool.map(({ url }) => url), ["/a-b-26.html", "/a-b-27.html", "/a-b-1.html"]);

  const semanticOnly = combineChatRetrieval({
    queryText: "引っ越すけど子ども手当はどうなる？",
    online: { retrieval: "semantic", results: [ab27, ab1] },
    localFaqs: [{ ...ab26, id: "A-b-99", url: "/a-b-99.html", canAnswer: false }],
    normalize,
  });
  assert.equal(semanticOnly.source, "semantic");
  assert.equal(semanticOnly.results[0].url, "/a-b-27.html");
  assert.equal(semanticOnly.strictPool[0].url, "/a-b-27.html");

  const nonSemanticOnline = combineChatRetrieval({
    queryText: "A-b-26",
    online: { retrieval: "online", results: [{ ...ab26, id: undefined, canAnswer: undefined }, ab27] },
    localFaqs: [],
    normalize,
  });
  assert.equal(nonSemanticOnline.source, "online");
  assert.deepEqual(nonSemanticOnline.strictPool.map(({ url }) => url), ["/a-b-26.html"]);

  const nonSemanticPriority = combineChatRetrieval({
    queryText: "子ども手当 引っ越し",
    online: { retrieval: "online", results: [ab27] },
    localFaqs: [ab26],
    normalize,
  });
  assert.equal(nonSemanticPriority.source, "online");
  assert.equal(nonSemanticPriority.results[0].url, "/a-b-26.html");
  assert.deepEqual(nonSemanticPriority.strictPool.map(({ url }) => url), ["/a-b-26.html"]);

  const offlineLocal = combineChatRetrieval({
    queryText: "引っ越し",
    online: null,
    localFaqs: [ab26, { ...ab27, canAnswer: false }],
    localRelated: [ab1],
    normalize,
  });
  assert.equal(offlineLocal.source, "local");
  assert.deepEqual(offlineLocal.results.map(({ url }) => url), ["/a-b-26.html", "/a-b-27.html", "/a-b-1.html"]);
  assert.deepEqual(offlineLocal.strictPool.map(({ url }) => url), ["/a-b-26.html"]);
});

test("buildStrictSelectionPrompt trims passages to 450 chars and buildSummaryPrompt caps at 950 chars by default", () => {
  const longCandidate = {
    question: "児童手当の手続",
    detail: "子育て",
    url: "/a-b-26.html",
    answer: "あ".repeat(1200),
  };
  const strictPrompt = buildStrictSelectionPrompt("質問", [longCandidate]);
  const parsedStrict = JSON.parse(strictPrompt.userPrompt);
  assert.equal(parsedStrict.passages[0].text.length, 450);

  const summaryPrompt = buildSummaryPrompt("質問", [
    longCandidate,
    { ...longCandidate, question: "別FAQ2", url: "/a-b-27.html", answer: "い".repeat(1200) },
    { ...longCandidate, question: "別FAQ3", url: "/a-b-28.html", answer: "う".repeat(1200) },
    { ...longCandidate, question: "別FAQ4", url: "/a-b-29.html", answer: "え".repeat(1200) },
  ]);
  assert.ok(summaryPrompt.userPrompt.length <= 950, `expected <= 950 chars, got ${summaryPrompt.userPrompt.length}`);
  assert.ok(summaryPrompt.userPrompt.includes("[1] "));
  assert.ok(summaryPrompt.userPrompt.includes("[2] "));
  assert.ok(summaryPrompt.userPrompt.includes("[3] "));
  assert.ok(!summaryPrompt.userPrompt.includes("[4] "));
  assert.ok(!summaryPrompt.userPrompt.includes("URL:"));
});

test("createLocalAiProvider warms up once, clones base sessions, evicts on role change, and handles async streams", async () => {
  let baseCreated = 0;
  let cloneCount = 0;
  let activeBases = 0;
  let destroyedBases = 0;
  let destroyedClones = 0;
  const candidate = { id: "A-b-26", question: "転居したときの児童手当", answer: "15日以内に申請してください。" };

  const languageModel = {
    async availability() {
      return "available";
    },
    async create() {
      baseCreated += 1;
      activeBases += 1;
      const makeClone = () => ({
        contextWindow: 6144,
        async measureContextUsage() {
          throw new Error("Should skip context measurement when prompt fits well under 50% of contextWindow");
        },
        destroy() {
          destroyedClones += 1;
        },
        async prompt(input, promptOpts) {
          if (promptOpts?.responseConstraint?.required?.[0] === "source") {
            return JSON.stringify({ source: 1 });
          }
          return JSON.stringify({ keywords: [] });
        },
        promptStreaming() {
          return Promise.resolve({
            async *[Symbol.asyncIterator]() {
              yield "転入先で";
              yield "申請してください [1]。";
            },
          });
        },
      });
      return {
        async clone() {
          cloneCount += 1;
          return makeClone();
        },
        destroy() {
          activeBases -= 1;
          destroyedBases += 1;
        },
      };
    },
  };

  const provider = createLocalAiProvider({ lang: "ja", bridge: undefined, languageModel });
  assert.equal(await provider.warmUp("summary"), true);
  assert.equal(await provider.warmUp("summary"), true);
  assert.equal(baseCreated, 1);
  assert.equal(activeBases, 1);

  const chunks1 = [];
  const res1 = await provider.summarizeAnswer("Q1", [candidate], { onChunk: (t) => chunks1.push(t) });
  const res2 = await provider.summarizeAnswer("Q2", [candidate]);
  assert.equal(baseCreated, 1);
  assert.equal(cloneCount, 2);
  assert.equal(destroyedClones, 2);
  assert.deepEqual(chunks1, ["転入先で", "転入先で申請してください [1]。"]);
  assert.equal(res1.text, "転入先で申請してください [1]。");
  assert.equal(res2.text, "転入先で申請してください [1]。");

  const strictRes = await provider.selectStrictAnswer("Q3", [candidate]);
  assert.equal(strictRes.matched, candidate);
  assert.equal(baseCreated, 2);
  assert.equal(destroyedBases, 1);
  assert.equal(activeBases, 1);
  assert.equal(cloneCount, 3);
  assert.equal(destroyedClones, 3);

  provider.dispose();
  assert.equal(destroyedBases, 2);
  assert.equal(activeBases, 0);
});

test("summarizeAnswer measures context usage and shrinks prompt when contextWindow is small", async () => {
  let measured = 0;
  let streamedPromptLength = 0;
  const largeCandidate = {
    id: "A-b-26",
    question: "転居したときの児童手当",
    answer: "う".repeat(1200),
  };

  const languageModel = {
    async availability() {
      return "available";
    },
    async create() {
      return {
        contextWindow: 200,
        async measureContextUsage() {
          measured += 1;
          return 400;
        },
        destroy() {},
        async *promptStreaming(prompt) {
          streamedPromptLength = prompt.length;
          yield "短縮後応答 [1]。";
        },
      };
    },
  };

  const provider = createLocalAiProvider({ lang: "ja", bridge: undefined, languageModel });
  const result = await provider.summarizeAnswer("引っ越し後の児童手当について", [largeCandidate]);
  assert.equal(measured, 1);
  assert.ok(streamedPromptLength < 600, `expected shrunk prompt (< 600 chars), got ${streamedPromptLength}`);
  assert.equal(result.text, "短縮後応答 [1]。");
});

test("summarizeAnswer consumes ReadableStream via getReader, deduplicates cumulative chunks, and cancels on abort", async () => {
  const candidate = { id: "A-b-26", question: "転居したときの児童手当", answer: "15日以内に申請してください。" };
  let destroyed = 0;
  let canceled = 0;
  let streamKind = "delta";
  const encoder = (chunks, { holdAfter } = {}) => new ReadableStream({
    async start(controller) {
      for (let i = 0; i < chunks.length; i++) {
        controller.enqueue(chunks[i]);
        if (holdAfter === i) return;
      }
      controller.close();
    },
    cancel() {
      canceled += 1;
    },
  });

  const languageModel = {
    async availability() {
      return "available";
    },
    async create() {
      return {
        destroy() {
          destroyed += 1;
        },
        promptStreaming() {
          if (streamKind === "delta") {
            return encoder(["転入先の市区町村で", "15日以内に申請が必要です [1]。"]);
          }
          if (streamKind === "cumulative") {
            return encoder(["転入先の市区町村で", "転入先の市区町村で15日以内に", "転入先の市区町村で15日以内に申請が必要です [1]。"]);
          }
          return encoder(["最初のチャンク"], { holdAfter: 0 });
        },
      };
    },
  };

  const provider = createLocalAiProvider({ lang: "ja", bridge: undefined, languageModel });
  const deltaEvents = [];
  const deltaResult = await provider.summarizeAnswer("引っ越し", [candidate], {
    onChunk(full, delta) {
      deltaEvents.push([full, delta]);
    },
  });
  assert.deepEqual(deltaEvents, [
    ["転入先の市区町村で", "転入先の市区町村で"],
    ["転入先の市区町村で15日以内に申請が必要です [1]。", "15日以内に申請が必要です [1]。"],
  ]);
  assert.equal(deltaResult.text, "転入先の市区町村で15日以内に申請が必要です [1]。");

  streamKind = "cumulative";
  const cumEvents = [];
  const cumResult = await provider.summarizeAnswer("引っ越し", [candidate], {
    onChunk(full, delta) {
      cumEvents.push([full, delta]);
    },
  });
  assert.deepEqual(cumEvents, [
    ["転入先の市区町村で", "転入先の市区町村で"],
    ["転入先の市区町村で15日以内に", "15日以内に"],
    ["転入先の市区町村で15日以内に申請が必要です [1]。", "申請が必要です [1]。"],
  ]);
  assert.equal(cumResult.text, "転入先の市区町村で15日以内に申請が必要です [1]。");

  streamKind = "abort";
  const abortController = new AbortController();
  const abortEvents = [];
  await assert.rejects(
    provider.summarizeAnswer("引っ越し", [candidate], {
      signal: abortController.signal,
      onChunk(full, delta) {
        abortEvents.push([full, delta]);
        abortController.abort();
      },
    }),
    (err) => err?.name === "AbortError",
  );
  assert.deepEqual(abortEvents, [["最初のチャンク", "最初のチャンク"]]);
  assert.equal(canceled, 1);
  assert.equal(destroyed, 3);
});

test("hasContactIntent detects phone numbers and consultation wording", () => {
  for (const query of ["03-3580-4111", "0335804111", "#8000", "188", "年金の相談窓口", "法務省の電話番号", "問い合わせ先を教えて", "受付時間", "横浜市のチャットボット", "自治体のチャットボット一覧", "市の公式LINE"]) {
    assert.equal(hasContactIntent(query), true, query);
  }
  for (const query of ["", "児童手当 引っ越し", "高額療養費制度とは何ですか", "マイナンバーカード 更新"]) {
    assert.equal(hasContactIntent(query), false, query);
  }
});

test("selectRelevantContacts ranks matched contacts, resolves relatedContactId, dedupes, and limits", () => {
  const nenkinDial = {
    id: "U-15",
    kind: "contact",
    url: "/contacts/u-15.html",
    question: "ねんきんダイヤル",
    answer: "年金に関するご相談",
  };
  const houmu = {
    id: "P-20",
    kind: "contact",
    url: "/contacts/p-20.html",
    question: "法務省代表電話番号",
    answer: "法務省全般のお問い合わせ",
  };
  const directory = {
    id: "source-1",
    kind: "directory",
    url: "https://www.nenkin.go.jp/section/tel/index.html",
    question: "全国の相談窓口一覧",
    answer: "一覧ページ",
  };
  const faq = {
    id: "D-e-03",
    kind: "faq",
    url: "/d-e-03.html",
    question: "年金の相談先",
    answer: "ねんきんダイヤルへご連絡ください。",
    relatedContactId: "U-15",
  };
  const byId = new Map([["u-15", nenkinDial], ["p-20", houmu]]);

  assert.deepEqual(
    selectRelevantContacts({ results: [faq], extraContacts: [houmu], byId, limit: 2 }),
    [houmu, nenkinDial],
  );
  assert.deepEqual(
    selectRelevantContacts({ results: [nenkinDial, faq], extraContacts: [nenkinDial, directory, houmu], byId, limit: 2 }),
    [nenkinDial, directory],
  );
  assert.deepEqual(
    selectRelevantContacts({ results: [faq], extraContacts: [], byId, limit: 2 }),
    [nenkinDial],
  );
  assert.deepEqual(
    selectRelevantContacts({ results: [{ id: "X-1", kind: "faq", url: "/x-1.html", question: "q", answer: "a" }], byId }),
    [],
  );
});

test("resolveAutoChatMode, normalizeLanguageTag, and resolveBrowserLanguage handle locales properly", () => {
  assert.equal(resolveAutoChatMode("available"), "summary");
  assert.equal(resolveAutoChatMode("downloadable"), "strict");
  assert.equal(resolveAutoChatMode("downloading"), "strict");
  assert.equal(resolveAutoChatMode("unavailable"), "strict");

  assert.deepEqual(normalizeLanguageTag("ja-JP"), { tag: "ja-JP", base: "ja", isJapanese: true });
  assert.deepEqual(normalizeLanguageTag("en-US"), { tag: "en-US", base: "en", isJapanese: false });
  assert.deepEqual(normalizeLanguageTag("zh-TW"), { tag: "zh-Hant", base: "zh-Hant", isJapanese: false });
  assert.deepEqual(normalizeLanguageTag("zh_hant_hk"), { tag: "zh-Hant", base: "zh-Hant", isJapanese: false });
  assert.deepEqual(normalizeLanguageTag("zh-CN"), { tag: "zh", base: "zh", isJapanese: false });
  assert.deepEqual(normalizeLanguageTag("ko_KR"), { tag: "ko-KR", base: "ko", isJapanese: false });
  assert.deepEqual(normalizeLanguageTag(""), { tag: "ja", base: "ja", isJapanese: true });
  assert.deepEqual(normalizeLanguageTag("invalid!"), { tag: "ja", base: "ja", isJapanese: true });

  assert.deepEqual(resolveBrowserLanguage({ languages: ["en-GB", "ja"], language: "ja-JP" }), {
    tag: "en-GB",
    base: "en",
    isJapanese: false,
  });
  assert.deepEqual(resolveBrowserLanguage({ language: "fr-FR" }), {
    tag: "fr-FR",
    base: "fr",
    isJapanese: false,
  });
  assert.deepEqual(resolveBrowserLanguage({}), {
    tag: "ja",
    base: "ja",
    isJapanese: true,
  });
});

test("isNonJapaneseQuery distinguishes foreign queries from Japanese, IDs, phones, emails, and ASCII acronyms", () => {
  for (const query of [
    "How do I apply for child allowance?",
    "moving child allowance",
    "아동수당 이사",
    "пособие на ребенка",
    "การย้ายที่อยู่",
  ]) {
    assert.equal(isNonJapaneseQuery(query), true, `expected non-Japanese: ${query}`);
  }
  for (const query of [
    "",
    "A-b-26",
    "MJ-G-f-1",
    "03-3580-4111",
    "#8000",
    "teamnite@nite.go.jp",
    "https://www.soumu.go.jp/",
    "e-Tax",
    "FAQ",
    "児童手当 引っ越し",
    "e-Taxの使い方",
    "My Number カード",
  ]) {
    assert.equal(isNonJapaneseQuery(query), false, `expected not non-Japanese: ${query}`);
  }
});

test("buildSummaryPrompt supports non-Japanese target languages and buildJapaneseQueryRewritePrompt/parseJapaneseRewrite validate output", () => {
  const candidates = [{ question: "児童手当について", detail: "子育て", answer: "15日以内に申請が必要です。" }];
  const enPrompt = buildSummaryPrompt("moving child allowance", candidates, { lang: "en-US" });
  assert.match(enPrompt.systemPrompt, /in English/);
  assert.match(enPrompt.userPrompt, /Answer concisely in English/);
  assert.match(enPrompt.userPrompt, /\[1\] 児童手当について/);

  const rewrite = buildJapaneseQueryRewritePrompt("child allowance after moving");
  assert.equal(rewrite.schema.properties.query.type, "string");
  assert.deepEqual(rewrite.schema.required, ["query", "keywords"]);
  assert.deepEqual(
    parseJapaneseRewrite(
      JSON.stringify({ query: "児童手当 転居 手続き", keywords: ["児童手当", "転居", "児童手当", "認定請求"] }),
      "child allowance after moving",
    ),
    { query: "児童手当 転居 手続き", keywords: ["児童手当", "転居", "認定請求"] },
  );
  assert.deepEqual(parseJapaneseRewrite("not-json", "q"), { query: "", keywords: [] });
});

test("createLocalAiProvider negotiates output language, falls back to ja for unsupported languages, and probes rewrite input languages", async () => {
  const availabilityCalls = [];
  const createCalls = [];
  const candidate = { id: "A-b-26", question: "転居したときの児童手当", answer: "15日以内に申請してください。" };

  const languageModel = {
    async availability(opts) {
      availabilityCalls.push(opts);
      const out = opts?.expectedOutputs?.[0]?.languages?.[0];
      const ins = opts?.expectedInputs?.[0]?.languages ?? [];
      if (out === "en" && ins.includes("en")) return "available";
      if (out === "ja" && (ins.length === 1 || ins.includes("en"))) return "available";
      return "unavailable";
    },
    async create(opts) {
      createCalls.push(opts);
      return {
        destroy() {},
        async prompt(input, promptOpts) {
          if (promptOpts?.responseConstraint?.required?.[0] === "query") {
            return JSON.stringify({ query: "児童手当 転居", keywords: ["児童手当", "転居"] });
          }
          return "Apply within 15 days [1].";
        },
        async *promptStreaming() {
          yield "Apply within 15 days [1].";
        },
      };
    },
  };

  // English browser locale: native en output & en->ja rewrite
  const enProvider = createLocalAiProvider({ lang: "ja", outputLang: "en-US", bridge: undefined, languageModel });
  assert.equal(await enProvider.availability(), "available");
  assert.equal(enProvider.getOutputLanguage(), "en");
  const rewritten = await enProvider.translateToJapaneseQueries("How do I apply for child allowance after moving?", { inputLang: "en" });
  assert.deepEqual(rewritten, { query: "児童手当 転居", keywords: ["児童手当", "転居"] });
  const enSummary = await enProvider.summarizeAnswer("moving", [candidate]);
  assert.equal(enSummary.lang, "en");
  assert.equal(enSummary.text, "Apply within 15 days [1].");
  assert.deepEqual(createCalls[0].expectedInputs[0].languages, ["ja", "en"]);
  assert.deepEqual(createCalls[0].expectedOutputs[0].languages, ["ja"]);
  assert.deepEqual(createCalls[1].expectedOutputs[0].languages, ["en"]);

  // Korean browser locale (unsupported by mock LanguageModel): falls back to ja output
  const koProvider = createLocalAiProvider({ lang: "ja", outputLang: "ko-KR", bridge: undefined, languageModel });
  assert.equal(await koProvider.availability(), "available");
  assert.equal(koProvider.getOutputLanguage(), "ja");
  const koSummary = await koProvider.summarizeAnswer("이사", [candidate]);
  assert.equal(koSummary.lang, "ja");
  assert.ok(availabilityCalls.some((c) => c?.expectedOutputs?.[0]?.languages?.[0] === "ko"));
});

test("createLocalTranslator detects languages, translates with caching, respects allowDownload, and disposes instances", async () => {
  let detectorDestroyed = 0;
  let translatorCreated = 0;
  let translatorDestroyed = 0;

  const localTranslator = createLocalTranslator({
    languageDetector: {
      async availability() {
        return "available";
      },
      async create() {
        return {
          async detect() {
            return [{ detectedLanguage: "en", confidence: 0.96 }];
          },
          destroy() {
            detectorDestroyed += 1;
          },
        };
      },
    },
    translator: {
      async availability({ sourceLanguage, targetLanguage }) {
        if (sourceLanguage === "en" && targetLanguage === "ja") return "available";
        if (sourceLanguage === "ja" && targetLanguage === "en") return "downloadable";
        return "unavailable";
      },
      async create({ sourceLanguage, targetLanguage }) {
        translatorCreated += 1;
        return {
          async translate(text) {
            return sourceLanguage === "en" && targetLanguage === "ja"
              ? `JA:${text}`
              : `EN:${text}`;
          },
          destroy() {
            translatorDestroyed += 1;
          },
        };
      },
    },
  });

  assert.equal(await localTranslator.detectLanguage("child allowance moving"), "en");
  assert.equal(detectorDestroyed, 1);

  assert.equal(await localTranslator.translate("hello", { sourceLanguage: "en", targetLanguage: "ja" }), "JA:hello");
  assert.equal(await localTranslator.translate("world", { sourceLanguage: "en", targetLanguage: "ja" }), "JA:world");
  assert.equal(translatorCreated, 1, "should cache translator instance by language pair");

  // downloadable pair is skipped when allowDownload is false
  assert.equal(await localTranslator.translate("児童手当", { sourceLanguage: "ja", targetLanguage: "en", allowDownload: false }), null);
  assert.equal(await localTranslator.translate("児童手当", { sourceLanguage: "ja", targetLanguage: "en", allowDownload: true }), "EN:児童手当");
  assert.equal(translatorCreated, 2);

  // same language or unsupported pair returns null
  assert.equal(await localTranslator.translate("児童手当", { sourceLanguage: "ja", targetLanguage: "ja" }), null);
  assert.equal(await localTranslator.translate("児童手当", { sourceLanguage: "ja", targetLanguage: "fr", allowDownload: true }), null);

  localTranslator.dispose();
  assert.equal(translatorDestroyed, 2);
});

test("isNonJapaneseQuery detects Simplified and Traditional Chinese queries", () => {
  for (const query of ["儿童津贴 搬家", "兒童津貼 搬家", "怎么申请护照"]) {
    assert.equal(isNonJapaneseQuery(query), true, `expected non-Japanese Chinese query: ${query}`);
  }
  for (const query of ["児童手当 転居", "確定申告 期限", "極秘個人情報_PII_SENTINEL_98765"]) {
    assert.equal(isNonJapaneseQuery(query), false, `expected Japanese/mixed non-Chinese query: ${query}`);
  }
});

test("verifySummaryGrounding validates facts, amounts, eras, kanji numerals, phones, URLs, emails, and citations", () => {
  const sources = [
    {
      question: "他の市区町村へ転居した場合、児童手当の手続きはどうなりますか。",
      answer: "転出予定日の翌日から15日以内に手続きが必要です。上限は1万円（十五日以内、令和6年開始）です。詳しくは https://www.cfa.go.jp/policies/kokoseido/ または support@example.go.jp へ。",
      detail: "子育て",
      sourceUrl: "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq",
      contact: {
        phone: "03-3580-4111",
        hours: "平日9:30～18:15",
        channels: [{ kind: "phone", number: "0335804111", label: "03-3580-4111" }],
      },
    },
    {
      question: "相談窓口",
      answer: "平日にお問い合わせください。半年（6か月）の猶予があります。",
      detail: "窓口",
    },
  ];

  // Grounded JA & EN summaries pass
  assert.deepEqual(verifySummaryGrounding("転入先の市区町村で15日以内に手続きが必要です [1]。", sources), { ok: true, reasons: [] });
  assert.deepEqual(verifySummaryGrounding("Apply within 15 days after moving [1].", sources), { ok: true, reasons: [] });
  assert.deepEqual(verifySummaryGrounding("上限は10,000円（10,000 yen）で、2024年開始です [1]。", sources), { ok: true, reasons: [] });
  assert.deepEqual(verifySummaryGrounding("窓口は03-3580-4111、公式案内は https://www.cfa.go.jp/policies/kokoseido/ です [1]。", sources), { ok: true, reasons: [] });
  assert.deepEqual(verifySummaryGrounding("連絡先は support@example.go.jp で、6か月の猶予があります [1][2]。", sources), { ok: true, reasons: [] });
  assert.deepEqual(verifySummaryGrounding("15日以内（十五日）に申請し、令和6年以降のルールを確認してください [1]。", sources), { ok: true, reasons: [] });

  // Empty summary
  assert.deepEqual(verifySummaryGrounding("   ", sources), { ok: false, reasons: ["empty-summary"] });

  // Hallucinated facts fail with specific reason codes
  assert.deepEqual(verifySummaryGrounding("90日以内に手続きが必要です [1]。", sources), { ok: false, reasons: ["ungrounded-quantity"] });
  assert.deepEqual(verifySummaryGrounding("Apply within 30 days [1].", sources), { ok: false, reasons: ["ungrounded-quantity"] });
  assert.deepEqual(verifySummaryGrounding("給付額は5万円です [1]。", sources), { ok: false, reasons: ["ungrounded-amount"] });
  assert.deepEqual(verifySummaryGrounding("Benefit is 50,000 yen [1].", sources), { ok: false, reasons: ["ungrounded-amount"] });
  assert.deepEqual(verifySummaryGrounding("令和9年から開始します [1]。", sources), { ok: false, reasons: ["ungrounded-date"] });
  assert.deepEqual(verifySummaryGrounding("Starts in 2029 [1].", sources), { ok: false, reasons: ["ungrounded-date"] });
  assert.deepEqual(verifySummaryGrounding("Deadline is March 20 [1].", sources), { ok: false, reasons: ["ungrounded-date"] });
  assert.deepEqual(verifySummaryGrounding("お問い合わせは 03-9999-9999 です [1]。", sources), { ok: false, reasons: ["ungrounded-phone"] });
  assert.deepEqual(verifySummaryGrounding("詳細は https://evil.example/help を確認 [1]。", sources), { ok: false, reasons: ["ungrounded-url"] });
  assert.deepEqual(verifySummaryGrounding("メールは fake@gmail.com です [1]。", sources), { ok: false, reasons: ["ungrounded-email"] });
  assert.deepEqual(verifySummaryGrounding("手続きが必要です [3]。", sources), { ok: false, reasons: ["invalid-citation"] });
  assert.deepEqual(verifySummaryGrounding("手続きが必要です [0]。", sources), { ok: false, reasons: ["invalid-citation"] });
});

test("detectSensitiveInput blocks personal identifiers while allowing official contacts, IDs, URLs, and amounts", () => {
  // Blocked cases
  assert.deepEqual(detectSensitiveInput("マイナンバー 123456789012"), { detected: true, kinds: ["mynumber"] });
  assert.deepEqual(detectSensitiveInput("1234-5678-9012 について"), { detected: true, kinds: ["mynumber"] });
  assert.deepEqual(detectSensitiveInput("１２３４-５６７８-９０１２"), { detected: true, kinds: ["mynumber"] });
  assert.deepEqual(detectSensitiveInput("基礎年金番号 1234-567890"), { detected: true, kinds: ["pension-number"] });
  assert.deepEqual(detectSensitiveInput("カード 4242-4242-4242-4242"), { detected: true, kinds: ["credit-card"] });
  assert.deepEqual(detectSensitiveInput("携帯 090-1234-5678"), { detected: true, kinds: ["mobile-phone"] });
  assert.deepEqual(detectSensitiveInput("08012345678 に折り返し"), { detected: true, kinds: ["mobile-phone"] });
  assert.deepEqual(detectSensitiveInput("連絡先は user@gmail.com です"), { detected: true, kinds: ["personal-email"] });

  // Allowed cases
  for (const allowed of [
    "",
    "児童手当 引っ越し",
    "A-b-26",
    "MJ-G-f-1",
    "03-3580-4111",
    "0570-00-5901",
    "0120-123-456",
    "#8000",
    "teamnite@nite.go.jp",
    "info@city.sample.lg.jp",
    "https://example.go.jp/doc/123456789012",
    "100000000000円",
    "100000000000 yen",
  ]) {
    assert.deepEqual(detectSensitiveInput(allowed), { detected: false, kinds: [] }, `should allow: ${allowed}`);
  }
});

test("evaluateRecordFreshness classifies current, stale, snapshot, expired, and unknown records", () => {
  const now = new Date("2026-12-19T00:00:00Z");

  assert.deepEqual(evaluateRecordFreshness({ verifiedAt: "2026-12-01" }, { now }), {
    status: "current",
    verifiedAt: "2026-12-01",
    expiresAt: null,
    snapshotAt: null,
    ageDays: 18,
  });

  assert.deepEqual(evaluateRecordFreshness({ verifiedAt: "2026-01-01" }, { now }), {
    status: "stale",
    verifiedAt: "2026-01-01",
    expiresAt: null,
    snapshotAt: null,
    ageDays: 352,
  });

  assert.deepEqual(evaluateRecordFreshness({ verifiedAt: "2026-12-01", snapshotAt: "2026-11-15" }, { now }), {
    status: "snapshot",
    verifiedAt: "2026-11-15",
    expiresAt: null,
    snapshotAt: "2026-11-15",
    ageDays: 18,
  });

  assert.deepEqual(evaluateRecordFreshness({ verifiedAt: "2026-04-01", expiresAt: "2026-07-31" }, { now }), {
    status: "expired",
    verifiedAt: "2026-04-01",
    expiresAt: "2026-07-31",
    snapshotAt: null,
    ageDays: 262,
  });

  // Still valid on the expiry date itself (UTC end-of-day inclusive)
  assert.equal(evaluateRecordFreshness({ verifiedAt: "2026-12-01", expiresAt: "2026-12-19" }, { now }).status, "current");

  assert.deepEqual(evaluateRecordFreshness({}, { now }), {
    status: "unknown",
    verifiedAt: null,
    expiresAt: null,
    snapshotAt: null,
    ageDays: null,
  });
});

test("extractRecordTopic and buildClarificationOptions narrow broad multi-topic queries only when ambiguous", () => {
  assert.equal(extractRecordTopic({ topic: "子育て", detail: "別のラベル · 総務省" }), "子育て");
  assert.equal(extractRecordTopic({ detail: "年金 · 日本年金機構" }), "年金");
  assert.equal(extractRecordTopic({}), "");

  const multiTopicResults = [
    { kind: "faq", topic: "子育て", question: "児童手当の申請" },
    { kind: "faq", topic: "子育て", question: "保育所の申請" },
    { kind: "faq", topic: "年金", question: "年金免除の申請" },
    { kind: "faq", topic: "税", question: "確定申告の申請" },
    { kind: "contact", detail: "窓口一覧", question: "総合窓口" },
  ];

  assert.deepEqual(buildClarificationOptions("申請", multiTopicResults), {
    needed: true,
    topics: [
      { topic: "子育て", count: 2, refinedQuery: "申請 子育て" },
      { topic: "年金", count: 1, refinedQuery: "申請 年金" },
      { topic: "税", count: 1, refinedQuery: "申請 税" },
    ],
  });

  // Unambiguous single-topic strictPool suppresses clarification chips
  assert.deepEqual(
    buildClarificationOptions("児童手当 申請", multiTopicResults, {
      strictPool: [{ kind: "faq", topic: "子育て" }],
    }),
    { needed: false, topics: [] },
  );

  // Single-topic results, exact IDs, phone numbers, emails, URLs suppress clarification chips
  assert.deepEqual(
    buildClarificationOptions("申請", multiTopicResults.slice(0, 2)),
    { needed: false, topics: [] },
  );
  assert.deepEqual(buildClarificationOptions("A-b-26", multiTopicResults), { needed: false, topics: [] });
  assert.deepEqual(buildClarificationOptions("03-3580-4111", multiTopicResults), { needed: false, topics: [] });
  assert.deepEqual(buildClarificationOptions("teamnite@nite.go.jp", multiTopicResults), { needed: false, topics: [] });
});




