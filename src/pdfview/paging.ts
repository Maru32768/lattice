/** How the PDF's pages are laid out: one under another, or one page or two to a screen, turned like a book's. */
export const LAYOUTS = ["scroll", "single", "spread", "cover"] as const;
export type Layout = (typeof LAYOUTS)[number];

export const layoutOf = (saved: string | null): Layout => LAYOUTS.find((l) => l === saved) ?? "scroll";

/** Rows within this many px of where the view is count as where it is: layout rounds to fractions of a pixel. */
const SAME = 2;

/** The row to turn to from `at`, given each row's scroll position in order; null at either end. */
export function turn(rows: number[], at: number, dir: 1 | -1): number | null {
  if (dir > 0) {
    return rows.find((top) => top > at + SAME) ?? null;
  }
  return rows.findLast((top) => top < at - SAME) ?? null;
}

/** Which way a key turns the page. A right-to-left book turns forward with ←. */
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
