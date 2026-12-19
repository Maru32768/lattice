import { heightBefore, heightOf, keepOnRest, pageAt, pageShowing, placeOnPage, shareBefore, type ReadingPlace } from "../lib/places.ts";

export interface PageAnchor {
  el: Element;
  px: number;
  share: number;
  laidOut: string;
  point: { node: Text; offset: number; end: number; data: string } | null;
}

interface PagedReading {
  main: HTMLElement;
  text: HTMLElement;
  marks: HTMLElement;
  id: number;
  blocks: { id: number; text: string }[];
  mode: string;
  percent: number;
  hasFlips: boolean;
  places: {
    get: (key: string) => ReadingPlace | undefined;
    set: (key: string, place: ReadingPlace | null) => void;
  };
  anchorRef: { current: PageAnchor | null };
  seeking: { current: number | null };
  setFolio: (folio: { at: number; of: number }) => void;
  setBar: (visible: boolean) => void;
}

export const pageOfRect = (r: Pick<DOMRect, "left">, start: number, pageWidth: number) => Math.floor((r.left - start) / pageWidth);

export const codePointAt = (data: string, i: number): [number, number] => {
  const code = data.charCodeAt(i);
  if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
    return [i - 1, i + 1];
  }
  const cp = data.codePointAt(i);
  return [i, Math.min(data.length, i + (cp != null && cp > 0xffff ? 2 : 1))];
};

const charRect = (node: Text, offset: number, end: number) => {
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, end);
  return range.getClientRects()[0];
};

// Reattach after each language change or sentence flip so settle() restores the reader's page even when the columns reflow without a resize.
export function attachPagedReading({ main, text, marks, id, blocks, mode, percent, hasFlips, places, anchorRef, seeking, setFolio, setBar }: PagedReading) {
  const els = () => [...main.querySelectorAll<HTMLElement>("[data-block]")];
  // Asked of every block on each layout change: looking each up in the list took a book seconds.
  const byId = new Map(blocks.map((b) => [String(b.id), b]));
  const blockAt = (el: HTMLElement) => byId.get(el.dataset.block ?? "");
  // Not `clientWidth`, a whole number: a phone's screen can be 392.727px wide, and the difference adds up page by page.
  const width = () => main.getBoundingClientRect().width;
  const laidOut = () => `${width()} ${getComputedStyle(text).fontSize} ${mode} ${percent}`;
  /** First visible character of `el` on `page`, so reflowing unchanged text returns to the exact page. */
  const textPointOnPage = (el: Element, page: number) => {
    const box = main.getBoundingClientRect();
    const start = box.left - main.scrollLeft;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      const data = node.data;
      if (data.length === 0 || node.parentElement?.closest(".table-wrap")) {
        continue;
      }
      const whole = document.createRange();
      whole.selectNodeContents(node);
      const rects = whole.getClientRects();
      const tail = rects[rects.length - 1];
      if (!tail || pageOfRect(tail, start, box.width) < page) {
        continue;
      }
      let lo = 0;
      let hi = data.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const [s, e] = codePointAt(data, mid);
        const r = charRect(node, s, data.length);
        if (!r || pageOfRect(r, start, box.width) >= page) {
          hi = s;
        } else {
          lo = e;
        }
      }
      let pos = lo;
      while (pos < data.length) {
        const [s, e] = codePointAt(data, pos);
        const r = charRect(node, s, e);
        if (r) {
          const p = pageOfRect(r, start, box.width);
          if (p === page && !/\s/.test(data.slice(s, e))) {
            return { node, offset: s, end: e, data };
          }
          if (p > page) {
            break;
          }
        }
        pos = e;
      }
    }
    return null;
  };
  const pageOfPoint = (anchor: PageAnchor, parts: { page: number }[], pages: number) => {
    const point = anchor.point;
    if (!point || !anchor.el.contains(point.node) || point.node.data !== point.data) {
      return undefined;
    }
    const r = charRect(point.node, point.offset, point.end);
    if (!r) {
      return undefined;
    }
    const box = main.getBoundingClientRect();
    const page = pageOfRect(r, box.left - main.scrollLeft, box.width);
    return page >= 0 && page < pages && parts.some((p) => p.page === page) ? page : undefined;
  };
  const partsOf = (el: Element) => {
    const box = main.getBoundingClientRect();
    const start = box.left - main.scrollLeft;
    return [...el.getClientRects()].map((r) => ({ page: pageOfRect(r, start, box.width), height: r.height }));
  };
  /**
   * What is at the top of `page`, from the text's child `from` on: the first child with a part on it, or the first of that
   * child's sentences with one. A place is a share of a block's height, which a sentence shown in its other language
   * changes; a sentence's lines, and a block without sentences, change only with their own text.
   */
  const anchorAt = (page: number, from?: Element) => {
    const on = (el: Element) => partsOf(el).some((p) => p.page === page);
    const all = [...text.children];
    const block = all.slice(from ? all.indexOf(from) : 0).find(on);
    const el = block && ([...block.querySelectorAll(".sent")].find(on) ?? block);
    if (!el) {
      return null;
    }
    const parts = partsOf(el);
    return { el, px: heightBefore(parts, page), share: shareBefore(parts, page), laidOut: laidOut(), point: textPointOnPage(el, page) };
  };
  /** The page the place was taken on or brought back to. */
  let shown = -1;
  let count = 0;
  /** Where this effect last scrolled to: a scroll that ends elsewhere is the reader's. */
  let own = 0;
  let moving = false;
  /** The layout changed while the reader was turning. */
  let missed = false;
  const settle = () => {
    // Columns are no snap points: one marker per page is.
    marks.replaceChildren();
    const pages = Math.round(main.scrollWidth / width());
    count = pages;
    marks.replaceChildren(
      ...Array.from({ length: pages }, (_, k) => {
        const mark = document.createElement("i");
        mark.style.left = `${k * 100}%`;
        return mark;
      }),
    );
    missed = moving;
    if (moving) {
      setFolio({ at: Math.max(shown, 0), of: count });
      return;
    }
    let anchor = anchorRef.current;
    const parts = anchor && main.contains(anchor.el) ? partsOf(anchor.el) : undefined;
    const pointPage = anchor && parts ? pageOfPoint(anchor, parts, pages) : undefined;
    const now = laidOut();
    if (anchor && parts && now !== anchor.laidOut) {
      // The px is kept for the new layout, or a sentence flipped next, with no turn between, would take the share of the
      // flipped sentence's height. The share stays as taken, so that going back to the first layout returns to its page.
      const px = pointPage !== undefined ? heightBefore(parts, pointPage) : anchor.share * heightOf(parts);
      anchor = anchorRef.current = { ...anchor, px, laidOut: now };
    }
    const kept = pointPage ?? (anchor && parts ? pageAt(parts, anchor.px) : undefined);
    const place = places.get(String(id));
    const showing = place && pageShowing(els(), place, blockAt, partsOf);
    if (kept === undefined) {
      // From the place's block on: on a page where a picture has yet to load, what is at the top can come before the
      // place, and stay there when the picture loads and moves on to the next page.
      shown = showing?.page ?? 0;
      anchorRef.current = anchorAt(shown, showing?.el);
    } else {
      shown = kept;
      // Reopened, the article shows the page that holds the place, with no sentence flipped: a place taken with one
      // flipped would open elsewhere. Kept as it is while it holds this page, as when a picture before it cannot load.
      if (!hasFlips && (showing?.page ?? 0) !== shown) {
        places.set(String(id), placeOnPage(els(), shown, blockAt, partsOf));
      }
    }
    own = shown * width();
    main.scrollLeft = own;
    setFolio({ at: shown, of: count });
  };
  const take = (page: number) => {
    shown = page;
    // Or a turn back to the page last scrolled to would not count as one, and a layout change before it rests would undo it.
    own = page * width();
    // Taken at rest on the last page, which can end short of a whole page: a turn of the reader's can come first.
    if (seeking.current !== page) {
      setBar(false);
    }
    seeking.current = null;
    setFolio({ at: page, of: count });
    places.set(String(id), placeOnPage(els(), page, blockAt, partsOf));
    anchorRef.current = anchorAt(page);
  };
  const onScroll = () => {
    const page = Math.round(main.scrollLeft / width());
    // A turn is taken as it arrives at a page, not at rest: a sentence tapped before then runs this effect again, which
    // would go back to the page kept.
    if (page !== shown && Math.abs(main.scrollLeft - page * width()) < 1) {
      take(page);
    }
    moving = Math.abs(main.scrollLeft - own) >= 1;
  };
  const keep = () => {
    moving = false;
    const page = Math.round(main.scrollLeft / width());
    if (page !== shown) {
      take(page);
    } else if (missed) {
      settle();
    }
  };
  const ro = new ResizeObserver(settle);
  ro.observe(main);
  // Text that reflows (a picture that loads, a summary that opens, a bigger font, a note that comes or goes) need not
  // resize the scroller, but it resizes what holds it.
  ro.observe(text);
  main.addEventListener("scroll", onScroll, { passive: true });
  const stop = keepOnRest(main, keep);
  settle();
  return () => {
    ro.disconnect();
    main.removeEventListener("scroll", onScroll);
    stop();
    // Not `keep`: when another language ends this effect, its text is laid out already, and where that leaves the scroller
    // is no turn of the reader's.
    if (!main.classList.contains("m-paged")) {
      // Back to scrolling: these columns are gone.
      anchorRef.current = null;
    }
    marks.replaceChildren();
  };
}
