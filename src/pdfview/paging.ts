/**
 * How the PDF's pages are laid out: one under another, or one page or two to a screen, turned like a book's. The reader
 * picks a right-bound spread: a vertical Japanese book seldom says it is one.
 */
export const LAYOUTS = ["scroll", "single", "spread", "cover", "spread-rtl", "cover-rtl"] as const;
export type Layout = (typeof LAYOUTS)[number];

export const layoutOf = (saved: string | null): Layout => LAYOUTS.find((l) => l === saved) ?? "scroll";

/** A right-bound book reads its spreads from the right, and ← turns forward. */
export const rightBound = (layout: Layout) => layout === "spread-rtl" || layout === "cover-rtl";

/**
 * Where a page stands in a two-page layout, by row and column from 1, or null in the others. A cover layout leaves the
 * first slot empty, so the first page stands alone on the side a book's front faces. A right-bound one swaps the columns.
 */
export function slotOf(index: number, layout: Layout): { row: number; col: 1 | 2 } | null {
  if (layout === "scroll" || layout === "single") {
    return null;
  }
  const at = layout.startsWith("cover") ? index + 1 : index;
  return { row: Math.floor(at / 2) + 1, col: (at % 2 === 0) !== rightBound(layout) ? 1 : 2 };
}

/** Rows within this many px of where the view is count as where it is: layout rounds to fractions of a pixel. */
const SAME = 2;

/** The row to turn to from `at`, given each row's scroll position in order; null at either end. */
export function turn(rows: number[], at: number, dir: 1 | -1): number | null {
  if (dir > 0) {
    return rows.find((top) => top > at + SAME) ?? null;
  }
  return rows.findLast((top) => top < at - SAME) ?? null;
}

/** Which way a key turns the page. A right-bound book turns forward with ←. */
export function turnOf(key: string, shift: boolean, rtl: boolean): 1 | -1 | null {
  if (key === " ") {
    return shift ? -1 : 1;
  }
  if (shift) {
    return null;
  }
  switch (key) {
    case "ArrowDown":
    case "PageDown":
      return 1;
    case "ArrowUp":
    case "PageUp":
      return -1;
    case "ArrowRight":
      return rtl ? -1 : 1;
    case "ArrowLeft":
      return rtl ? 1 : -1;
    default:
      return null;
  }
}

/** A touchpad sends a stream of wheel events for one swipe: a pause this long (ms) starts the next turn. */
const WHEEL_PAUSE = 250;

/**
 * The turn a wheel event makes, 0 for none: one per swipe, however many events it sends. Every event moves `last`,
 * the swipe's latest, so a long swipe never turns twice. Sideways, as on a touchpad, counts when it is the larger.
 */
export function wheelTurn(last: number, now: number, dx: number, dy: number): { last: number; dir: 1 | -1 | 0 } {
  const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
  return { last: now, dir: now - last <= WHEEL_PAUSE || !delta ? 0 : delta > 0 ? 1 : -1 };
}
