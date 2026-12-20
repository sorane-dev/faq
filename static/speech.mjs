const LINK_TAG_RE = /<([^<>,\n]+),\s*https?:\/\/[^>\n]+>/gi;
const URL_RE = /https?:\/\/[^\s<>()[\]（）「」『』。、！？]+/gi;
const LEADING_BULLET_RE = /^[\s\u3000]*[▸▶●■▪▫•・※]+[\s\u3000]*/gm;
const INLINE_BULLET_RE = /[▸▶●■▪▫]+/g;
const TRAILING_PUNCT_RE = /[。！？!?\.：:]$/;

export function isSpeechSynthesisSupported(
  synth = globalThis.speechSynthesis,
  Utterance = globalThis.SpeechSynthesisUtterance,
) {
  return Boolean(
    synth
    && typeof synth.speak === "function"
    && typeof synth.cancel === "function"
    && typeof Utterance === "function",
  );
}

function normalizeLangTag(rawLang) {
  const clean = String(rawLang ?? "").trim();
  if (!clean) return "ja-JP";
  if (/^ja(?:[-_]|$)/i.test(clean)) return "ja-JP";
  if (/^en(?:[-_]|$)/i.test(clean)) return clean.replace(/_/g, "-");
  return clean.replace(/_/g, "-");
}

function joinWithPause(parts, isJapanese) {
  const sep = isJapanese ? "。" : ". ";
  let out = "";
  for (const raw of parts) {
    const part = String(raw ?? "").trim();
    if (!part) continue;
    if (!out) {
      out = part;
    } else if (TRAILING_PUNCT_RE.test(out)) {
      out += isJapanese ? part : ` ${part}`;
    } else {
      out += `${sep}${part}`;
    }
  }
  return out;
}

export function formatTextForSpeech(raw, { maxLength = 700, lang = "ja-JP" } = {}) {
  const text = String(raw ?? "");
  if (!text.trim()) return "";
  const isJapanese = /^ja/i.test(lang);
  const pause = isJapanese ? "。" : ". ";

  const lines = text
    .replace(LINK_TAG_RE, "$1")
    .replace(URL_RE, "")
    .replace(/[（(]\s*[)）]/g, "")
    .replace(LEADING_BULLET_RE, "")
    .replace(INLINE_BULLET_RE, " ")
    .replace(/※[\s\u3000]*/g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\u3000]+/g, " ").trim())
    .filter(Boolean);

  let joined = joinWithPause(lines, isJapanese)
    .replace(/。{2,}/g, "。")
    .replace(/([！？!?])。/g, "$1")
    .replace(/\s+([。、！？])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!Number.isFinite(maxLength) || maxLength <= 0 || joined.length <= maxLength) {
    return joined;
  }

  const head = joined.slice(0, maxLength);
  const boundaryMatch = Math.max(
    head.lastIndexOf("。"),
    head.lastIndexOf("！"),
    head.lastIndexOf("？"),
    head.lastIndexOf("!"),
    head.lastIndexOf("?"),
    head.lastIndexOf(". "),
  );
  if (boundaryMatch >= Math.floor(maxLength * 0.45)) {
    const cutAt = head.slice(boundaryMatch, boundaryMatch + 2) === ". " ? boundaryMatch + 1 : boundaryMatch + 1;
    joined = head.slice(0, cutAt).trim();
  } else {
    joined = head.replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
  }
  return joined.replace(new RegExp(`${pause.replace(".", "\\.")}$`), (match) => match);
}

function splitLongSegment(segment, maxChunkLength) {
  const chunks = [];
  let rest = segment.trim();
  while (rest.length > maxChunkLength) {
    const slice = rest.slice(0, maxChunkLength);
    let cut = Math.max(slice.lastIndexOf("、"), slice.lastIndexOf(","), slice.lastIndexOf(" "), slice.lastIndexOf("／"));
    if (cut < Math.floor(maxChunkLength * 0.4)) {
      cut = maxChunkLength;
      if (/[\uD800-\uDBFF]$/u.test(rest.slice(0, cut))) cut -= 1;
    } else {
      cut += 1;
    }
    const piece = rest.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function splitSpeechChunks(text, maxChunkLength = 140) {
  const clean = String(text ?? "").trim();
  if (!clean) return [];
  if (!Number.isFinite(maxChunkLength) || maxChunkLength <= 0 || clean.length <= maxChunkLength) {
    return [clean];
  }
  const sentences = clean.match(/[^。！？!?]+[。！？!?]*|[^。！？!?]+$/g) ?? [clean];
  const chunks = [];
  let current = "";
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (sentence.length > maxChunkLength) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      chunks.push(...splitLongSegment(sentence, maxChunkLength));
      continue;
    }
    if (!current) {
      current = sentence;
    } else if (current.length + sentence.length <= maxChunkLength) {
      current += sentence;
    } else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export function buildReplySpeechText(payload = {}) {
  const {
    kind,
    summaryText,
    record,
    translated,
    contacts,
    candidates,
    statusText,
    noResultsText,
    lang = "ja-JP",
    maxLength = 700,
  } = payload;

  if (kind === "summary") {
    const resolvedLang = normalizeLangTag(lang);
    return {
      text: formatTextForSpeech(summaryText, { maxLength, lang: resolvedLang }),
      lang: resolvedLang,
    };
  }

  if (kind === "faq") {
    if (translated && (translated.question || translated.answer)) {
      const resolvedLang = normalizeLangTag(lang);
      const isJa = /^ja/i.test(resolvedLang);
      const combined = joinWithPause([translated.question, translated.answer], isJa);
      return {
        text: formatTextForSpeech(combined, { maxLength, lang: resolvedLang }),
        lang: resolvedLang,
      };
    }
    const combined = joinWithPause([record?.question, record?.answer], true);
    return {
      text: formatTextForSpeech(combined, { maxLength, lang: "ja-JP" }),
      lang: "ja-JP",
    };
  }

  if (kind === "contact") {
    const list = Array.isArray(contacts) ? contacts.slice(0, 2) : [];
    const parts = [];
    for (const item of list) {
      if (!item) continue;
      const itemParts = [item.question, item.answer];
      if (item.contact?.hours) itemParts.push(`受付時間は${item.contact.hours}`);
      if (item.contact?.phone) itemParts.push(`電話番号は${item.contact.phone}`);
      parts.push(joinWithPause(itemParts, true));
    }
    return {
      text: formatTextForSpeech(joinWithPause(parts, true), { maxLength, lang: "ja-JP" }),
      lang: "ja-JP",
    };
  }

  if (kind === "candidates") {
    const titles = (Array.isArray(candidates) ? candidates : [])
      .slice(0, 3)
      .map((item) => item?.question)
      .filter(Boolean);
    const resolvedLang = normalizeLangTag(statusText && !/^ja/i.test(lang) ? lang : "ja-JP");
    const isJa = /^ja/i.test(resolvedLang);
    const parts = [statusText, ...titles];
    return {
      text: formatTextForSpeech(joinWithPause(parts, isJa), { maxLength, lang: "ja-JP" }),
      lang: "ja-JP",
    };
  }

  if (kind === "empty") {
    const resolvedLang = normalizeLangTag(lang);
    return {
      text: formatTextForSpeech(noResultsText, { maxLength, lang: resolvedLang }),
      lang: resolvedLang,
    };
  }

  return { text: "", lang: normalizeLangTag(lang) };
}

export function pickSpeechVoice(voices, lang = "ja-JP") {
  if (!Array.isArray(voices) || !voices.length) return undefined;
  const target = normalizeLangTag(lang).toLowerCase();
  const prefix = target.split("-")[0];
  const matchesExact = (voice) => String(voice?.lang ?? "").replace(/_/g, "-").toLowerCase() === target;
  const matchesPrefix = (voice) => String(voice?.lang ?? "").replace(/_/g, "-").toLowerCase().split("-")[0] === prefix;

  return (
    voices.find((voice) => voice?.localService && matchesExact(voice))
    ?? voices.find((voice) => voice?.localService && matchesPrefix(voice))
    ?? voices.find(matchesExact)
    ?? voices.find(matchesPrefix)
  );
}

export function createSpeechController({
  synth = globalThis.speechSynthesis,
  Utterance = globalThis.SpeechSynthesisUtterance,
  onStateChange = () => {},
} = {}) {
  const supported = isSpeechSynthesisSupported(synth, Utterance);
  let sessionId = 0;
  let speaking = false;
  let activeId = null;

  function emit(nextSpeaking, nextId) {
    speaking = nextSpeaking;
    activeId = nextSpeaking ? nextId : null;
    try {
      onStateChange({ speaking, id: activeId });
    } catch {
      // UI listener errors must not break speech cleanup.
    }
  }

  function stop() {
    sessionId += 1;
    const wasSpeaking = speaking;
    if (supported) {
      try {
        synth.cancel();
      } catch {
        // Ignore cancel errors on restricted runtimes.
      }
    }
    if (wasSpeaking || activeId !== null) emit(false, null);
  }

  function speak(rawText, { id = null, lang = "ja-JP", maxChunkLength = 140 } = {}) {
    if (!supported) return false;
    const resolvedLang = normalizeLangTag(lang);
    const chunks = splitSpeechChunks(rawText, maxChunkLength);
    if (!chunks.length) return false;

    stop();
    const mySession = sessionId;
    let voice;
    try {
      const voices = typeof synth.getVoices === "function" ? synth.getVoices() : [];
      voice = pickSpeechVoice(voices, resolvedLang);
    } catch {
      voice = undefined;
    }

    emit(true, id);

    let index = 0;
    const speakNext = () => {
      if (mySession !== sessionId) return;
      if (index >= chunks.length) {
        emit(false, null);
        return;
      }
      const chunk = chunks[index++];
      let utterance;
      try {
        utterance = new Utterance(chunk);
        utterance.lang = resolvedLang;
        if (voice) utterance.voice = voice;
        utterance.onend = () => {
          if (mySession !== sessionId) return;
          speakNext();
        };
        utterance.onerror = () => {
          if (mySession !== sessionId) return;
          emit(false, null);
        };
        synth.speak(utterance);
      } catch {
        if (mySession === sessionId) emit(false, null);
      }
    };

    speakNext();
    return true;
  }

  return {
    isSupported: () => supported,
    isSpeaking: () => speaking,
    activeId: () => activeId,
    speak,
    stop,
  };
}
