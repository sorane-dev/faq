const lang = "ja-JP";
const options = { langs: [lang], processLocally: true };
const errors = {
  "audio-capture": "マイクが見つかりません。キーボードで入力できます。",
  "not-allowed": "マイクの使用が許可されていません。ブラウザーの設定を確認してください。",
  "no-speech": "音声を聞き取れませんでした。もう一度お試しください。",
};

function mountVoice(container) {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  if (!Recognition || !("processLocally" in Recognition.prototype) ||
      typeof Recognition.available !== "function") return;

  const form = container.closest("form");
  const input = form.querySelector("input[type=search]");
  const button = container.querySelector("button");
  const status = container.querySelector('[role="status"]');
  const readyLabel = "音声で入力";
  const setupLabel = "日本語の音声入力を準備";
  let active;
  let available;

  function reset() {
    active = undefined;
    button.textContent = readyLabel;
    button.removeAttribute("aria-disabled");
  }

  function cancel() {
    if (!active) return;
    const recognition = active;
    reset();
    recognition.abort();
    status.textContent = "";
  }

  function start() {
    const draft = input.value.trimEnd();
    if (draft.length >= input.maxLength) {
      status.textContent = "入力できる文字数に達しました。検索欄の文字を減らしてからお試しください。";
      return;
    }
    const recognition = new Recognition();
    recognition.lang = lang;
    recognition.processLocally = true;
    let complete = false;
    const original = input.value;
    recognition.onresult = ({ results }) => {
      if (active !== recognition || input.value !== original) return;
      const transcript = Array.from(results)
        .filter((result) => result.isFinal).map((result) => result[0].transcript).join(" ").trim();
      if (!transcript) return;
      const text = [draft, transcript].filter(Boolean).join(" ");
      const value = text.slice(0, input.maxLength).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
      if (value === draft) return;
      input.value = value;
      complete = true;
      status.textContent = text.length > input.maxLength
        ? "文字数の上限まで入力しました。内容を確認してください。"
        : "入力しました。内容を確認してから検索できます。";
    };
    recognition.onerror = ({ error }) => {
      if (active !== recognition) return;
      reset();
      status.textContent = errors[error] ?? "端末で音声を認識できませんでした。キーボードで入力できます。";
    };
    recognition.onend = () => {
      if (active !== recognition) return;
      reset();
      if (!complete) status.textContent = errors["no-speech"];
    };

    active = recognition;
    button.textContent = "音声入力を終了";
    status.textContent = "端末内で音声を認識します。検索したい言葉を話してください。";
    try {
      recognition.start();
    } catch {
      reset();
      status.textContent = "音声入力を開始できませんでした。キーボードで入力できます。";
    }
  }

  button.textContent = readyLabel;
  container.hidden = false;
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    if (active) {
      button.setAttribute("aria-disabled", "true");
      active.stop();
      return;
    }
    if (available === "available") {
      start();
      return;
    }
    if (!available) {
      button.setAttribute("aria-disabled", "true");
      try {
        const support = await Recognition.available(options);
        if (support === "available") {
          available = support;
          start();
        } else if (["downloadable", "downloading"].includes(support) && typeof Recognition.install === "function") {
          available = support;
          button.textContent = setupLabel;
          status.textContent = "初回は日本語の認識データをダウンロードします。";
        } else {
          status.textContent = "このブラウザーでは日本語の端末内音声認識を利用できません。";
        }
      } catch {
        status.textContent = "音声入力を確認できませんでした。キーボードで入力できます。";
      } finally {
        button.removeAttribute("aria-disabled");
      }
      return;
    }

    button.setAttribute("aria-disabled", "true");
    status.textContent = "日本語の音声入力を準備しています。";
    let installed = false;
    try {
      installed = await Recognition.install({ langs: options.langs });
    } catch {
      // The user can retry without losing the search text.
    } finally {
      button.removeAttribute("aria-disabled");
    }
    if (installed) {
      available = "available";
      button.textContent = readyLabel;
      status.textContent = "準備ができました。「音声で入力」を押すとマイクを使います。";
    } else {
      status.textContent = "音声入力を準備できませんでした。キーボードで入力できます。";
    }
  });
  input.addEventListener("input", cancel);
  form.addEventListener("submit", cancel);
  window.addEventListener("pagehide", cancel);
  window.addEventListener("hashchange", cancel);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
}

const container = document.querySelector(".voice-input");
if (container) void mountVoice(container);
