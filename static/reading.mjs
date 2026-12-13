const control = document.querySelector(".text-size");
const select = control.querySelector("select");
const key = "sorane-faq-text-size";

function apply(value) {
  if (!["normal", "large", "extra-large"].includes(value)) return;
  document.documentElement.dataset.textSize = value;
  select.value = value;
}

try {
  apply(localStorage.getItem(key));
} catch {
  // The setting still works on this page when browser storage is blocked.
}
select.addEventListener("change", () => {
  apply(select.value);
  try {
    localStorage.setItem(key, select.value);
  } catch {
    // Keep the current page's setting.
  }
});
window.addEventListener("storage", (event) => {
  if (event.key === key) apply(event.newValue ?? "normal");
});
control.hidden = false;
