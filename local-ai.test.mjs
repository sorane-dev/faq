import assert from "node:assert/strict";
import test from "node:test";
import {
  ENTRY_VIEW_STORAGE_KEY,
  buildStrictSelectionPrompt,
  buildSummaryPrompt,
  combineChatRetrieval,
  createLocalAiProvider,
  dedupeRecords,
  isLocalAiUsableState,
  mergeCandidateLists,
  normalizeAvailability,
  parseExpandedKeywords,
  parseStrictSelection,
  resolveChatMode,
  safeHref,
  shouldConsiderChatRedirect,
} from "./static/local-ai.mjs";
import {
  maybeRedirectToChat,
  readStoredEntryView,
  writeStoredEntryView,
} from "./static/chat-entry.mjs";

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
  assert.deepEqual(await noneProvider.summarizeAnswer("Q", [candidate]), { text: "", sources: [] });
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

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function createFakeDoc({ activeQuery = false, queryValue = "" } = {}) {
  const attrs = new Map();
  const queryInput = { value: queryValue };
  const doc = {
    activeElement: activeQuery ? queryInput : null,
    documentElement: {
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
    },
    querySelector(selector) {
      return selector === "#query" ? queryInput : null;
    },
  };
  return { doc, attrs, queryInput };
}

test("isLocalAiUsableState and shouldConsiderChatRedirect validate entry conditions", () => {
  for (const usable of ["available", "readily", "downloadable", "after-download", "downloading"]) {
    assert.equal(isLocalAiUsableState(usable), true, usable);
  }
  for (const unusable of ["unavailable", "no", undefined, null, "invalid"]) {
    assert.equal(isLocalAiUsableState(unusable), false, String(unusable));
  }

  assert.equal(shouldConsiderChatRedirect({ pathname: "/", search: "", hash: "" }), true);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/index.html", search: "", hash: "" }), true);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/index.html", search: "", hash: "#" }), true);

  assert.equal(shouldConsiderChatRedirect({ pathname: "/chat.html", search: "", hash: "" }), false);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/", search: "?view=search", hash: "" }), false);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/", search: "", hash: "#topics" }), false);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/", search: "", hash: "#contacts" }), false);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/", search: "", hash: "#q=test" }), false);
  assert.equal(shouldConsiderChatRedirect({ pathname: "/", search: "", hash: "", storedPreference: "search" }), false);
});

test("maybeRedirectToChat redirects when local AI is usable and skips when unavailable or opted out", async () => {
  for (const availabilityState of ["available", "downloadable"]) {
    const replaced = [];
    const { doc, attrs } = createFakeDoc();
    const storage = createMemoryStorage();
    const loc = {
      pathname: "/",
      search: "",
      hash: "",
      replace(url) {
        replaced.push(url);
      },
    };
    const redirected = await maybeRedirectToChat({
      loc,
      doc,
      storage,
      provider: { id: "web-prompt-api", availability: async () => availabilityState },
      revealDelayMs: 50,
      maxRedirectWaitMs: 500,
    });
    assert.equal(redirected, true);
    assert.deepEqual(replaced, ["/chat.html"]);
    assert.equal(attrs.get("data-chat-redirect"), "pending");
  }

  const optedOutLoc = {
    pathname: "/",
    search: "?view=search",
    hash: "",
    replace() {
      throw new Error("Should not redirect on ?view=search");
    },
  };
  const optOutStorage = createMemoryStorage();
  const { doc: optOutDoc, attrs: optOutAttrs } = createFakeDoc();
  const optOutResult = await maybeRedirectToChat({
    loc: optedOutLoc,
    doc: optOutDoc,
    storage: optOutStorage,
    provider: { id: "web-prompt-api", availability: async () => "available" },
  });
  assert.equal(optOutResult, false);
  assert.equal(readStoredEntryView(optOutStorage), "search");
  assert.equal(optOutStorage.getItem(ENTRY_VIEW_STORAGE_KEY), "search");
  assert.equal(optOutAttrs.has("data-chat-redirect"), false);

  const storedStorage = createMemoryStorage();
  writeStoredEntryView("search", storedStorage);
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: createFakeDoc().doc,
    storage: storedStorage,
    provider: { id: "web-prompt-api", availability: async () => "available" },
  }), false);

  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "#topics", replace() { throw new Error("unexpected"); } },
    doc: createFakeDoc().doc,
    storage: createMemoryStorage(),
    provider: { id: "web-prompt-api", availability: async () => "available" },
  }), false);

  const noneDoc = createFakeDoc();
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: noneDoc.doc,
    storage: createMemoryStorage(),
    provider: createLocalAiProvider({ lang: "ja", bridge: undefined, languageModel: undefined }),
  }), false);
  assert.equal(noneDoc.attrs.has("data-chat-redirect"), false);

  const unavailableDoc = createFakeDoc();
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: unavailableDoc.doc,
    storage: createMemoryStorage(),
    provider: { id: "web-prompt-api", availability: async () => "unavailable" },
  }), false);
  assert.equal(unavailableDoc.attrs.has("data-chat-redirect"), false);
});

test("maybeRedirectToChat aborts on query interaction, timeout, or error, and supports native bridge", async () => {
  const focusDoc = createFakeDoc({ activeQuery: false });
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: focusDoc.doc,
    storage: createMemoryStorage(),
    provider: {
      id: "web-prompt-api",
      async availability() {
        focusDoc.doc.activeElement = focusDoc.queryInput;
        return "available";
      },
    },
  }), false);
  assert.equal(focusDoc.attrs.has("data-chat-redirect"), false);

  const typedDoc = createFakeDoc({ queryValue: "" });
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: typedDoc.doc,
    storage: createMemoryStorage(),
    provider: {
      id: "web-prompt-api",
      async availability() {
        typedDoc.queryInput.value = "児童手当";
        return "available";
      },
    },
  }), false);
  assert.equal(typedDoc.attrs.has("data-chat-redirect"), false);

  const timeoutDoc = createFakeDoc();
  let resolveSlow;
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: timeoutDoc.doc,
    storage: createMemoryStorage(),
    provider: {
      id: "web-prompt-api",
      availability: () => new Promise((resolve) => { resolveSlow = resolve; }),
    },
    revealDelayMs: 5,
    maxRedirectWaitMs: 15,
  }), false);
  assert.equal(timeoutDoc.attrs.has("data-chat-redirect"), false);
  resolveSlow?.("unavailable");

  const errorDoc = createFakeDoc();
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/", search: "", hash: "", replace() { throw new Error("unexpected"); } },
    doc: errorDoc.doc,
    storage: createMemoryStorage(),
    provider: {
      id: "web-prompt-api",
      async availability() {
        throw new Error("boom");
      },
    },
  }), false);
  assert.equal(errorDoc.attrs.has("data-chat-redirect"), false);

  const nativeReplaced = [];
  const nativeProvider = createLocalAiProvider({
    lang: "ja",
    bridge: { label: "Apple Foundation Models", availability: async () => "available" },
    languageModel: undefined,
  });
  assert.equal(await maybeRedirectToChat({
    loc: { pathname: "/index.html", search: "", hash: "", replace(url) { nativeReplaced.push(url); } },
    doc: createFakeDoc().doc,
    storage: createMemoryStorage(),
    provider: nativeProvider,
  }), true);
  assert.deepEqual(nativeReplaced, ["/chat.html"]);
});

