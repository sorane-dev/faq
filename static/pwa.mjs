import { savedSet } from "./offline-data.mjs";

const section = document.querySelector("#offline-settings");
if ("serviceWorker" in navigator && "caches" in window) {
  const status = section?.querySelector("[role=status]") ?? null;
  const save = section?.querySelector("#save-offline") ?? null;
  const install = section?.querySelector("#install-app") ?? null;
  const installed = matchMedia("(display-mode: standalone)");
  const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" });
  let pending;
  let prompt;
  const worker = navigator.serviceWorker.register("/sw.js", { type: "module" });

  function show(pack) {
    if (status) {
      status.textContent = pack
        ? `オフラインで利用できます。データは${date.format(new Date(pack.checkedAt))}確認分。`
        : "FAQと窓口情報を端末に保存できます。";
    }
    if (save) {
      save.textContent = pack ? "保存データを更新" : "オフライン用データを保存";
    }
  }

  async function message() {
    const { active } = await navigator.serviceWorker.ready;
    const channel = new MessageChannel();
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        channel.port1.close();
        reject(new Error("Offline update timed out"));
      }, 105_000);
      channel.port1.onmessage = ({ data }) => {
        clearTimeout(deadline);
        channel.port1.close();
        if (data.pack) resolve(data.pack);
        else reject(new Error("Offline update failed"));
      };
      active.postMessage("save-offline", [channel.port2]);
    });
  }

  function prepare(announce) {
    if (pending || !navigator.onLine) return;
    if (save) save.disabled = true;
    if (announce && status) status.textContent = "オフライン用データを保存しています。";
    pending = message().then(show).catch(async () => {
      const previous = await savedSet().catch(() => null);
      show(previous);
      if (announce && status) status.textContent += " 最新のデータを保存できませんでした。";
    }).finally(() => {
      pending = undefined;
      if (save) save.disabled = false;
    });
  }

  save?.addEventListener("click", () => prepare(true));
  if (install) {
    addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      prompt = event;
      install.hidden = false;
    });
    install.addEventListener("click", async () => {
      if (!prompt) return;
      install.hidden = true;
      try {
        await prompt.prompt();
      } catch {
        // The browser can withdraw the install prompt while this page is open.
      } finally {
        prompt = undefined;
      }
    });
  }
  addEventListener("appinstalled", () => prepare(true));
  addEventListener("online", async () => {
    if (installed.matches || navigator.standalone || await savedSet().catch(() => null)) prepare(false);
  });
  worker.then(async () => {
    const previous = await savedSet().catch(() => null);
    show(previous);
    if (section) section.hidden = false;
    if (installed.matches || navigator.standalone || previous) prepare(!previous);
  }).catch(async () => {
    const previous = await savedSet().catch(() => null);
    if (previous) {
      show(previous);
      if (section) section.hidden = false;
    }
  });
}
