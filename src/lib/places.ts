/**
 * Where the reader left lists and articles, kept on this device (localStorage). Each kind is one storage key holding its
 * most recent places, so a library of thousands does not grow it without end. Read again on every call: another window
 * of the app writes the same key.
 */
export function placeStore<T>(storageKey: string, cap: number, valid: (v: unknown) => v is T) {
  const read = (): [string, T][] => {
    try {
      const all: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      return Array.isArray(all) ? all.filter((e): e is [string, T] => Array.isArray(e) && typeof e[0] === "string" && valid(e[1])) : [];
    } catch {
      return []; // blocked storage, or a value an older version wrote
    }
  };
  const save = (kept: [string, T][]) => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(kept.slice(-cap)));
    } catch {
      // Blocked or full storage: the place lasts until the view goes away.
    }
  };
  return {
    get: (key: string): T | undefined => read().find(([k]) => k === key)?.[1],
    /** `null` forgets the place: the list or article opens at its top. */
    set(key: string, value: T | null) {
      const kept = read().filter(([k]) => k !== key);
      if (value) {
        kept.push([key, value]);
      }
      save(kept);
    },
    /** Rewrites every place in one write, keeping their order; `null` forgets one. */
    update(f: (key: string, value: T) => T | null) {
      save(
        read().flatMap(([k, v]): [string, T][] => {
          const next = f(k, v);
          return next ? [[k, next]] : [];
        }),
      );
    },
    clear() {
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // Blocked storage holds nothing.
      }
    },
  };
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * A place in an article, shared by the Reader, the Page view and the phone: the block at the top of the view, and how far
 * down it the top was (0 to 1; below 0 when the block starts lower). The Page view knows the block by its text only, so a
 * place is found by `block` when it still has that `text`, else by the text.
 */
export interface ReadingPlace {
  block?: number;
  text: string;
  at: number;
  /** When it was taken (ms): of two places, the newer one wins. */
  t: number;
  /**
   * For the Page view, when the block is not prose (a code block, a table): the first prose block from the top, which a
   * page has as a paragraph. The Reader keeps to `block`, which puts it back exactly.
   */
  page?: { text: string; at: number };
}

/** No half of a character: a lone surrogate fails the IPC's JSON (an older version cut text so). */
const wellFormed = (s: string) => {
  try {
    encodeURIComponent(s);
    return true;
  } catch {
    return false;
  }
};

const isText = (v: unknown): v is string => typeof v === "string" && v !== "" && wellFormed(v);

export const isReadingPlace = (v: unknown): v is ReadingPlace =>
  isObj(v) &&
  isText(v.text) &&
  isNum(v.at) &&
  isNum(v.t) &&
  (v.block === undefined || isNum(v.block)) &&
  (v.page === undefined || (isObj(v.page) && isText(v.page.text) && isNum(v.page.at)));

/** Text with its runs of white space made one space: how the Reader, the Page view and a place compare text. */
export const normalizeText = (s: string) => s.replace(/\s+/gu, " ").trim();

/** The start of a block's text: what a place knows the block by. 80 characters, not UTF-16 units, so as not to split one. */
export const needle = (s: string) => Array.from(normalizeText(s)).slice(0, 80).join("");

/** Shorter than this, a place's text is no sign of the block that holds it (a table cell's "No" is in many). */
export const FINDS_INSIDE = 20;

/**
 * The block a place names: the same id and text, else the first with that start, else the first that contains it (a
 * paragraph the Page view draws in parts), when the text is long enough to tell.
 */
export function blockOf<B extends { id: number; text: string }>(blocks: B[], place: ReadingPlace): B | undefined {
  return (
    blocks.find((b) => b.id === place.block && needle(b.text) === place.text) ??
    blocks.find((b) => needle(b.text) === place.text) ??
    (place.text.length >= FINDS_INSIDE ? blocks.find((b) => normalizeText(b.text).includes(place.text)) : undefined)
  );
}

/**
 * The place of a view whose top edge is at `top` (client px), among `els`, its blocks in document order: the first with
 * text that reaches below the edge. Null above the first block, where the view opens anyway. `boxOf` a block is in the
 * same px as `top`.
 */
export function placeIn(
  els: HTMLElement[],
  top: number,
  blockAt: (el: HTMLElement) => { id: number; text: string } | undefined,
  boxOf: (el: HTMLElement) => Pick<DOMRect, "top" | "bottom" | "height"> = (el) => el.getBoundingClientRect(),
): ReadingPlace | null {
  if (!els[0] || boxOf(els[0]).top > top) {
    return null;
  }
  for (const el of els) {
    const r = boxOf(el);
    const b = r.bottom > top ? blockAt(el) : undefined;
    const text = b && needle(b.text);
    if (b && text) {
      return { block: b.id, text, at: r.height > 0 ? (top - r.top) / r.height : 0, t: Date.now() };
    }
  }
  return null;
}

/** A part of a block in a paged view, where CSS columns split it: the page it is on, and its height. */
export interface Part {
  page: number;
  height: number;
}

/**
 * The place of page `page` of a paged view, among `els`, its blocks in document order: the first block with text that has a
 * part on that page or later, `at` being the share of its height on earlier pages. A page that begins with a block without
 * text (a picture) is the bottom of the block with text before it, `at` 1, so that the picture is not passed over. Null on
 * the first page, where the view opens anyway.
 */
export function placeOnPage(
  els: HTMLElement[],
  page: number,
  blockAt: (el: HTMLElement) => { id: number; text: string } | undefined,
  partsOf: (el: HTMLElement) => Part[],
): ReadingPlace | null {
  if (page <= 0) {
    return null;
  }
  let above: { block: number; text: string } | undefined;
  for (const el of els) {
    const parts = partsOf(el);
    const b = blockAt(el);
    const text = b && needle(b.text);
    if (parts.some((p) => p.page >= page)) {
      if (b && text) {
        const total = parts.reduce((sum, p) => sum + p.height, 0);
        const before = parts.reduce((sum, p) => sum + (p.page < page ? p.height : 0), 0);
        return { block: b.id, text, at: total > 0 ? before / total : 0, t: Date.now() };
      }
      if (above) {
        return { ...above, at: 1, t: Date.now() };
      }
    } else if (b && text) {
      above = { block: b.id, text };
    }
  }
  return null;
}

/**
 * Where a paged view shows `place`: the page of the part of its block where `at` of the block's height falls, and the block.
 * At 1, the block's bottom, it is the page where the next block begins, and that block.
 */
export function pageShowing(
  els: HTMLElement[],
  place: ReadingPlace,
  blockAt: (el: HTMLElement) => { id: number; text: string } | undefined,
  partsOf: (el: HTMLElement) => Part[],
): { page: number; el: HTMLElement } | undefined {
  const shown = els.flatMap((el) => {
    const b = blockAt(el);
    return b ? [{ id: b.id, text: b.text, el }] : [];
  });
  const el = blockOf(shown, place)?.el;
  if (!el) {
    return undefined;
  }
  const next = place.at >= 1 ? els[els.indexOf(el) + 1] : undefined;
  const begins = next && partsOf(next)[0]?.page;
  if (next && begins !== undefined) {
    return { page: begins, el: next };
  }
  const parts = partsOf(el);
  let y = place.at * parts.reduce((sum, p) => sum + p.height, 0);
  for (const p of parts) {
    // A place taken at a page's start lies on the boundary, where rounding must not tip it onto the page before.
    if (y < p.height - 0.5) {
      return { page: p.page, el };
    }
    y -= p.height;
  }
  const last = parts.at(-1);
  return last && { page: last.page, el };
}

/**
 * Calls `keep` once `target` has stopped scrolling for a moment, and as the page is hidden, which may be the last chance:
 * a phone drops pages in the background. Returns what stops it.
 */
export function keepOnRest(target: EventTarget, keep: () => void) {
  let timer = 0;
  const onScroll = () => {
    clearTimeout(timer);
    timer = window.setTimeout(keep, 300);
  };
  const onHide = () => {
    if (document.visibilityState === "hidden") {
      keep();
    }
  };
  target.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("visibilitychange", onHide);
  return () => {
    clearTimeout(timer);
    target.removeEventListener("scroll", onScroll);
    document.removeEventListener("visibilitychange", onHide);
  };
}

/** How far to scroll down so that `place` in `el`, its block, is at `top` again. */
export function scrollFor(el: Element, place: ReadingPlace, top: number) {
  const r = el.getBoundingClientRect();
  return r.top + place.at * r.height - top;
}
