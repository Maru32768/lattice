/**
 * Tracks floating UI rectangles against drawn child-browser webviews (design-review §44 D7).
 * Separating registration from "clear" lets an overlay ask overlapping webviews to hide behind
 * their still before the overlay becomes visible, avoiding split-frame tearing (H22).
 */
export interface BoxRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function rectsIntersect(a: BoxRect, b: BoxRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

let rects: BoxRect[] = [];
/** Covers that leave keyboard shortcuts to the shell (e.g. unpinned drawer, tooltips): excluded from `openOverlays`. */
const keyless = new Set<BoxRect>();
/** Currently drawn native page webviews by tab key; a webview hidden behind its still is absent. */
const pages = new Map<string, () => BoxRect | undefined>();
const watchers = new Set<() => void>();

function notify() {
  for (const w of watchers) {
    w();
  }
}

export function watchCover(w: () => void): () => void {
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
}

/** Reports an overlay's rectangle; returns the function that withdraws it. `keys`: it owns the keyboard while open. */
export function coverRect(r: BoxRect, keys = true): () => void {
  rects = [...rects, r];
  if (!keys) {
    keyless.add(r);
  }
  notify();
  let withdrawn = false;
  return () => {
    if (withdrawn) {
      return;
    }
    withdrawn = true;
    rects = rects.filter((x) => x !== r);
    keyless.delete(r);
    notify();
  };
}

/** How many overlays that own the keyboard are open right now. */
export const openOverlays = () => rects.length - keyless.size;

/** Whether any registered cover overlaps `box`. */
export function isBoxCovered(box: BoxRect | undefined): boolean {
  return !!box && rects.some((r) => rectsIntersect(r, box));
}

/** Reports a page webview as drawn (`rect`) or hidden behind its still (`null`). */
export function pageDrawn(key: string, rect: (() => BoxRect | undefined) | null): void {
  if (rect) {
    pages.set(key, rect);
  } else {
    pages.delete(key);
  }
  notify();
}

/** Page `key` is drawn and no overlay covers it, so a focus it reports came from a click on it. */
export function pageClickable(key: string): boolean {
  const b = pages.get(key)?.();
  return !!b && !rects.some((r) => rectsIntersect(r, b));
}

/** Whether any native page webview is currently drawn. */
export const hasDrawnPage = () => pages.size > 0;

/** Whether any drawn page webview currently overlaps `r`. */
export function isUnderPage(r: BoxRect): boolean {
  for (const p of pages.values()) {
    const b = p();
    if (b && rectsIntersect(b, r)) {
      return true;
    }
  }
  return false;
}

/** Clears module state between unit tests. */
export function resetCoverStateForTest(): void {
  rects = [];
  keyless.clear();
  pages.clear();
  watchers.clear();
}
