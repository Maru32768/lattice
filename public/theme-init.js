// Runs synchronously in <head> before paint so data-theme matches the stored preference or OS dark mode immediately.
(() => {
  const valid = new Set(["paper", "white", "sepia", "dark"]);
  let theme = "system";
  try {
    const raw = localStorage.getItem("lattice.typography");
    if (raw) {
      /** @type {unknown} */
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && "theme" in parsed && typeof parsed.theme === "string") {
        theme = parsed.theme;
      }
    }
  } catch {
    // Ignore unavailable storage or malformed JSON and fall back to OS preference.
  }
  const dark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = valid.has(theme) ? theme : dark ? "dark" : "paper";
})();
