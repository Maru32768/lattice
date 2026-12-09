import React from "react";
import ReactDOM from "react-dom/client";
// Bundled so the app works offline under the CSP (default-src 'self').
// The same faces as the user's NoodleMap: Noto Sans JP, Shippori Mincho and JetBrains Mono.
import "@fontsource-variable/noto-sans-jp/wght.css";
import "@fontsource/shippori-mincho/400.css";
import "@fontsource/shippori-mincho/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./theme.css";
import App from "./app/App";
import { HOST } from "./app/host";
import { hydrateWorkspace } from "./app/workspace";
import { api, windows } from "./api";
import { ja } from "./i18n/ja";
import { guardDrops } from "./lib/files";
import { errorFilter } from "./lib/uiErrors";
import { DataProvider } from "./queries/provider";
import { initTypography } from "./reader/typography";

initTypography();
guardDrops();

// WebView2's console goes with the window: an error nothing caught (React reports its own render
// errors here too) is kept in the app log instead.
const filter = errorFilter();
const logUiError = (e: unknown) => {
  const record = filter(e instanceof Error ? (e.stack ?? String(e)) : String(e), performance.now());
  if (record !== null) {
    api.logUiError(record).catch(() => {});
  }
};
window.addEventListener("error", (e) => logUiError(e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => logUiError(e.reason));

// A document window may be the spare, loaded ahead and hidden: it mounts once it is given a layout,
// and never when it is closed unused (the wait fails then). design-review §29.
const adopted = HOST.kind === "doc" ? windows.adopted() : Promise.resolve();
adopted.then(
  () => {
    // A pre-warmed spare window reads prefs before waiting; refresh once adopted in case the user changed theme meanwhile.
    initTypography();
    hydrateWorkspace();
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <DataProvider>
          <App />
        </DataProvider>
      </React.StrictMode>,
    );
  },
  () => {},
);

// The JP font is split into ~120 subsets fetched on first use, so a menu opened for the first time
// drew its box a frame or more before its text (H8). Fetch the ones the UI's own text needs up front.
const uiText = [...new Set(Object.values(ja).join(""))].join("");
requestIdleCallback(() => {
  for (const w of [400, 500, 600]) {
    document.fonts.load(`${w} 12px "Noto Sans JP Variable"`, uiText).catch(() => {});
  }
});
