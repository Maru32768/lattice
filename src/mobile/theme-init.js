// Runs synchronously in <head> before paint so a dark-OS phone never flashes the light paper background.
(() => {
  const dark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "paper";
})();
