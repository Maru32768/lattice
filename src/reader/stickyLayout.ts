import { passageIn } from "./passage";
import { GAP, ROOM, roomOf, stack } from "./stickies";

/** A pane narrower than this has no room for a column beside the text. */
const COLUMN_FROM = 720;
/** Under the last card of a column that goes on below the article. */
const END = 40;
/** How far a child is set in from its parent, down to a depth. */
export const INDENT = 12;
export const DEEPEST = 3;

/**
 * The text at the view's top: how much of a block, or of a part of the header, is above it, and the px from its end down to
 * it, where a block makes `room`. Among the cards above the first block it is `.blocks` itself, from its top, and above the
 * header `.reader`.
 */
export interface Line {
  block: HTMLElement;
  share: number;
  past: number;
  room: number;
}

/** The last of `els`, one below the other, that starts above `y`. */
function lastFrom(els: HTMLCollection, y: number) {
  let [from, to] = [0, els.length];
  while (from < to) {
    const mid = (from + to) >> 1;
    if (els[mid]!.getBoundingClientRect().top <= y) {
      from = mid + 1;
    } else {
      to = mid;
    }
  }
  return els[from - 1] as HTMLElement | undefined;
}

export function lineAt(scroller: HTMLElement): Line {
  const top = scroller.getBoundingClientRect().top;
  const reader = scroller.querySelector<HTMLElement>(".reader")!;
  const article = reader.querySelector<HTMLElement>(".blocks")!;
  const block = lastFrom(article.children, top) ?? lastFrom(reader.children, top) ?? reader;
  const r = block.getBoundingClientRect();
  const room = roomOf(block);
  if (block === article || block === reader) {
    return { block, share: 0, past: top - r.top, room };
  }
  // None in the block itself: the least of it, as by rounding, would be past cards that come there.
  return { block, share: r.height ? Math.min(1, (top - r.top) / r.height) : 0, past: Math.max(0, top - r.bottom), room };
}

/** Where the line is in the pane. */
export function offsetOf({ block, share, past, room }: Line, scroller: HTMLElement): number {
  const r = block.getBoundingClientRect();
  const now = roomOf(block);
  // Among the cards a card stays, if it can. Else it is the text below, up into the block if the cards have folded under
  // the view's top.
  const down = past <= Math.min(room, now) ? past : past + now - room;
  return r.top + share * r.height + down - scroller.getBoundingClientRect().top;
}

/** `clientWidth` is in whole pixels, and half a pixel can take a line. */
export const widthOf = (scroller: HTMLElement) => scroller.getBoundingClientRect().width;

/**
 * The line in the pane as `place` or the reader's last scroll left it: at the view's top but for a part of a pixel, or below
 * it at the end of the text.
 */
export interface Kept {
  width: number;
  top: number;
  line: Line;
  /** Of the line's block. */
  height: number;
  offset: number;
}

export const keep = (scroller: HTMLElement, line = lineAt(scroller)): Kept => ({
  width: widthOf(scroller),
  top: scroller.scrollTop,
  line,
  height: line.block.getBoundingClientRect().height,
  offset: offsetOf(line, scroller),
});

/** How far the view has been scrolled since. At the end of text that got shorter it comes up with it, which is no scroll. */
function scrolled(k: Kept, { scrollTop, clientHeight, scrollHeight }: HTMLElement) {
  const by = scrollTop - k.top;
  return Math.abs(by) < 1 || (by < 0 && scrollTop + clientHeight > scrollHeight - 1) ? 0 : by;
}

export const still = ({ line, offset }: Kept, scroller: HTMLElement) => Math.abs(offsetOf(line, scroller) - offset) < 1;

/**
 * The line from before and where in the pane it is to be, unless the reader has gone on. Read again, it would go on by what
 * each scroll is rounded by.
 */
export function lineOf(k: Kept | null, scroller: HTMLElement): Pick<Kept, "line" | "offset"> | undefined {
  if (!k?.line.block.isConnected) {
    return undefined;
  }
  const { line, offset } = k;
  const by = scrolled(k, scroller);
  if (k.width !== widthOf(scroller)) {
    // The browser has held no text (stickies.css), so this is all the reader's: a scroll that goes on, as a key's or a
    // wheel's does over some frames. More than a view of it is a jump to a place of this width.
    return Math.abs(by) < scroller.clientHeight ? { line, offset: -by } : undefined;
  }
  // The text has moved and the reader has not: the browser held none, as where no text is in view.
  const whole = Math.abs(line.block.getBoundingClientRect().height - k.height) < 1;
  return still(k, scroller) || (by === 0 && whole) ? { line, offset } : undefined;
}

/**
 * How far below its block's height a root was placed last, beside the text, and a held one as it came to be held. Below 0: it
 * gave way to the pinned one.
 */
const offs = new WeakMap<Element, number>();
/** The pin (the column's `data-pin`) that a card came to be held under: it stays held under it as what was asked on it closes. */
const holds = new WeakMap<Element, string>();
/** How tall a card was when it was last placed unfolded. */
const talls = new WeakMap<Element, number>();

/** Pins a card's root under the column's current `data-pin` so folding it does not pull it up out of view. */
export function holdRootCard(column: HTMLElement, card: HTMLElement): void {
  const { pin } = column.dataset;
  let rootCard = card;
  while (rootCard.hasAttribute("data-child")) {
    rootCard = rootCard.previousElementSibling as HTMLElement;
  }
  if (pin != null) {
    holds.set(rootCard, pin);
  }
}

export const cardsIn = (column: HTMLElement, article: HTMLElement) =>
  (Array.from(column.children) as HTMLElement[]).map((el) => ({ el, block: article.querySelector<HTMLElement>(`#b-${el.dataset.block}`) }));

/** The passages of each column's cards. Every Reader's are in the one highlight the page has. */
const marks = new Map<Element, Range[]>();
function paint() {
  CSS.highlights.set("sticky", new Highlight(...[...marks.values()].flat()));
}

/** Removes a column's ranges from the shared sticky highlight when it unmounts. */
export function clearColumnMarks(column: Element): void {
  marks.delete(column);
  paint();
}

/**
 * Marks each card's passage, in the text or in the answer it is of. Beside the text a line goes from the text's edge, at the
 * passage, to the card's: under its block the card is by it.
 */
export function mark(column: HTMLElement, cards: { el: HTMLElement; block: HTMLElement | null }[], beside: boolean, article: HTMLElement): void {
  const lines = column.nextElementSibling!;
  const origin = lines.getBoundingClientRect();
  const ranges: Range[] = [];
  const paths: string[] = [];
  const edge = article.getBoundingClientRect().right - origin.left;
  for (const { el, block } of cards) {
    const quote = el.dataset.quote ?? "";
    const message = el.dataset.child;
    const ofAnswer = el.hasAttribute("data-of-answer");
    const context = { prefix: el.dataset.prefix ?? null, suffix: el.dataset.suffix ?? null };
    // A child's is in its parent's answer only: folded, or gone, that has none.
    const answer = message ? column.querySelector(`.answer[data-message="${message}"]`) : null;
    const range = ofAnswer ? answer && passageIn(answer, answer, quote, context) : block && passageIn(block, article, quote, context);
    if (range) {
      ranges.push(range);
    }
    if (!beside || !block || ofAnswer) {
      continue;
    }
    // At its first line, as a card is at its block's first.
    const from = [...(range?.getClientRects() ?? [])].find((r) => r.width > 0) ?? block.getBoundingClientRect();
    const head = el.querySelector(".sticky-h")!.getBoundingClientRect();
    const y1 = from.top + Math.min(from.height, 24) / 2 - origin.top;
    const [x2, y2] = [el.getBoundingClientRect().left - origin.left, (head.top + head.bottom) / 2 - origin.top];
    const mid = (edge + x2) / 2;
    paths.push(`M${edge} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`);
  }
  marks.set(column, ranges);
  paint();
  lines.firstElementChild!.setAttribute("d", paths.join(""));
}

/**
 * The pinned card is at its block's height. Those before it that the reader has asked on since stay where they were then: the
 * pinned one gives way to them. With the pinned one gone they all stay. To hold a card where it is moves no other.
 */
function topsBeside(cards: { el: HTMLElement }[], spots: { at: number; height: number }[], isHeld: (el: HTMLElement) => boolean) {
  const pinned = cards.findIndex(({ el }) => el.hasAttribute("data-pinned"));
  const held = cards.flatMap(({ el }, i) => ((pinned < 0 || i < pinned) && isHeld(el) ? [i] : []));
  return stack(
    spots.map((s, i) => (held.includes(i) ? { ...s, at: s.at + offs.get(cards[i]!.el)! } : s)),
    ...held,
    pinned,
  );
}

/**
 * Puts the cards beside their blocks, or under them in a narrow pane, where the text makes room. The text at the view's top
 * stays there. `room` is false to leave the text's layout as it is.
 */
export function place(column: HTMLElement, kept: { current: Kept | null }, room = true): void {
  const scroller = column.parentElement!;
  // An article without stickies is left alone, once the last one's room is gone. Hidden (under a zoomed pane) there is
  // nothing to measure, and coming back is a resize.
  if ((column.children.length === 0 && !column.hasAttribute("data-placed")) || scroller.clientWidth === 0) {
    return;
  }
  const article = scroller.querySelector<HTMLElement>(".blocks")!;
  const cards = cardsIn(column, article);
  const beside = cards.length > 0 && scroller.clientWidth >= COLUMN_FROM;

  // The browser's scroll anchoring lets go of text whose own styles change, as they do here.
  const was = kept.current;
  const { line, offset } = lineOf(was, scroller) ?? { line: lineAt(scroller), offset: 0 };
  const scrolledOn = was?.width !== widthOf(scroller) && offset !== 0;

  if (room) {
    column.toggleAttribute("data-placed", cards.length > 0);
    column.toggleAttribute("data-beside", beside);
    const rooms = new Map<HTMLElement, number>();
    for (const { el, block } of beside ? [] : cards) {
      const host = block ?? article;
      rooms.set(host, (rooms.get(host) ?? (block ? 0 : GAP)) + el.offsetHeight + GAP);
    }
    for (const el of scroller.querySelectorAll<HTMLElement>(`[style*="${ROOM}"]`)) {
      if (!rooms.has(el)) {
        el.style.removeProperty(ROOM);
      }
    }
    rooms.forEach((px, el) => el.style.setProperty(ROOM, `${px}px`));
  }
  const top = column.getBoundingClientRect().top;
  const under = (block: HTMLElement | null) => (block ? block.getBoundingClientRect().bottom : article.getBoundingClientRect().top) + GAP;
  const spots = cards.map(({ el, block }) => ({
    // A child has no height of its own: right below the card before it.
    at: el.hasAttribute("data-child") ? 0 : (beside ? (block?.getBoundingClientRect().top ?? top) : under(block)) - top,
    height: el.offsetHeight,
  }));
  const endOf = (tops: number[], of = spots) => Math.max(0, ...tops.map((at, i) => at + of[i]!.height)) + END;
  const pin = column.dataset.pin ?? "";
  const held = (el: HTMLElement) => offs.has(el) && (el.hasAttribute("data-held") || holds.get(el) === pin);
  const tops = beside ? topsBeside(cards, spots, held) : stack(spots);
  // Cards that give way to the pinned one, or fold, do not take a view at the column's end up with them, where it will be.
  const viewEnd = scroller.getBoundingClientRect().top + scroller.clientHeight + offsetOf(line, scroller) - offset - top;
  const unfolded = spots.map((s, i) => {
    const { el } = cards[i]!;
    if (!el.hasAttribute("data-folded")) {
      talls.set(el, s.height);
      return s;
    }
    return { ...s, height: talls.get(el) ?? s.height };
  });
  // Under the blocks, what a card folds by comes off the text's end. Not that of one above the view: the view went up with the text.
  const viewTop = viewEnd - scroller.clientHeight;
  const folds = unfolded.reduce((px, u, i) => (tops[i]! + spots[i]!.height > viewTop ? px + u.height - spots[i]!.height : px), 0);
  const end = beside
    ? Math.max(endOf(tops), Math.min(endOf(stack(unfolded), unfolded), viewEnd))
    : Math.min(column.previousElementSibling!.getBoundingClientRect().bottom - top + folds, viewEnd);
  column.style.setProperty("--sticky-end", `${end}px`);
  cards.forEach(({ el }, i) => {
    el.style.top = `${tops[i]}px`;
    if (held(el)) {
      holds.set(el, pin);
      return;
    }
    if (beside && !el.hasAttribute("data-child")) {
      offs.set(el, tops[i]! - spots[i]!.at);
    } else {
      offs.delete(el);
    }
  });

  const moved = offsetOf(line, scroller) - offset;
  // A write of the same value too can end a scroll that is under way.
  if (Math.abs(moved) >= 0.5) {
    scroller.scrollTop += moved;
  }
  mark(column, cards, beside, article);
  kept.current = cards.length > 0 ? keep(scroller, scrolledOn ? lineAt(scroller) : line) : null;
}
