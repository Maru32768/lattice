import type { Bounds, OverlayLabels } from "../api";
import type { T } from "../i18n";
import type { LanguageMode } from "../reader/mixed";

/** A WebView2 shown again needs a moment to draw; the still under it stays until then. */
export const SHOW_SETTLE_MS = 150;
/** How long the bounds are checked every frame after the placeholder appears or resizes (layout settling, fonts, banners). */
export const FOLLOW_MS = 600;
/** How long a still captured ahead of an overlay (see `warm`) may stand in for the page. */
export const WARM_MS = 10_000;
/** Panes whose popovers and menus stay inside the pane, off the page webview (the nav's open beside it). */
export const OFF_PAGE_PANES = new Set(["list", "chat"]);

export function boundsOf(el: HTMLElement | null): Bounds | null {
  const r = el?.getBoundingClientRect();
  return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
}

export interface PageLang {
  mode: LanguageMode;
  percent: number;
}

/** The overlay's switch and ratio for a language choice: 原文 = off, 訳文 = 100%. */
export const overlayOf = (l: PageLang) => ({ enabled: l.mode !== "original", percent: l.mode === "translated" ? null : l.percent });

/** The overlay's tooltip text in the display language. */
export const overlayLabels = (t: T): OverlayLabels => ({
  lang: t.lang,
  original: t("reader.original"),
  translated: t("reader.translated"),
  flip: t("overlay.flip"),
  translating: t("reader.translatingEllipsis"),
  failed: t("overlay.failed"),
  retry: t("overlay.retry"),
  save_word: t("vocab.save"),
  saved_word: t("vocab.savedShort"),
  outline: t("browserView.outline"),
  translate_page: t("browserView.translate"),
  retranslate_page: t("browserView.retranslate"),
  pdf_failed: t("browserView.pdfFailed"),
  pdf_layout: t("browserView.pdfLayout"),
  pdf_scroll: t("browserView.pdfScroll"),
  pdf_single: t("browserView.pdfSingle"),
  pdf_spread: t("browserView.pdfSpread"),
  pdf_cover: t("browserView.pdfCover"),
  pdf_spread_rtl: t("browserView.pdfSpreadRtl"),
  pdf_cover_rtl: t("browserView.pdfCoverRtl"),
  find: t("keys.docFind"),
});

/** Splits an http(s)-like URL into scheme, host, and path for emphasized display. */
export function splitDisplayUrl(url: string): { scheme: string; host: string; rest: string } | null {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(url);
  return m ? { scheme: m[1]!, host: m[2]!, rest: m[3]! } : null;
}
