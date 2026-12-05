import { useT } from "../i18n";
import { passageIn } from "../reader/passage";
import { labelOf, type Card } from "../reader/stickies";
import { Sheet } from "./Sheet";

/** A sticky's passage in the text shown, by the key of its card. */
export type Mark = { root: string; range: Range };

const highlights = typeof CSS !== "undefined" && "highlights" in CSS;

/**
 * Underlines the passage of each card on the article's text, as the PC does. One that the text shown no longer has, as in
 * the other language, has none; the menu still lists it. Without highlights (iOS before 17.2) none has: a passage that
 * shows nothing would still take the tap that shows its sentence in the other language.
 */
export function markStickies(text: HTMLElement, cards: Card[]): Mark[] {
  if (!highlights) {
    return [];
  }
  const marks = cards.flatMap((c): Mark[] => {
    if (!("sticky" in c) || c.sticky.origin !== "text") {
      return [];
    }
    const block = text.querySelector(`[data-block="${c.sticky.block_id}"]`);
    const range = block && passageIn(block, text, c.sticky.quote, { prefix: c.sticky.quote_prefix, suffix: c.sticky.quote_suffix });
    return range ? [{ root: c.key, range }] : [];
  });
  CSS.highlights.set("sticky", new Highlight(...marks.map((m) => m.range)));
  return marks;
}

export function unmarkStickies() {
  if (highlights) {
    CSS.highlights.delete("sticky");
  }
}

/** Where in the text a point is, as the browser hits it: cut to the boxes that scroll. */
function caretAt(x: number, y: number): [Node, number] | null {
  const p = document.caretPositionFromPoint?.(x, y);
  if (p) {
    return [p.offsetNode, p.offset];
  }
  // oxlint-disable-next-line typescript/no-deprecated -- Safari before 18.2 has only this
  const r = document.caretRangeFromPoint?.(x, y);
  return r ? [r.startContainer, r.startOffset] : null;
}

/** Whether a point of the text is in `range`. WebKit gives the start of a text node as the end of the one before it. */
function inside(range: Range, node: Node, offset: number) {
  if (range.isPointInRange(node, offset)) {
    return true;
  }
  if (range.comparePoint(node, offset) > 0) {
    return false;
  }
  const gap = document.createRange();
  gap.setStart(node, offset);
  gap.setEnd(range.startContainer, range.startOffset);
  return gap.toString().trim() === "";
}

/**
 * The cards whose passages are at a point on the screen, each with those on its answers. A passage's rects are not cut to
 * a box that scrolls, and of a wide table on the page before they can lie over this page's text: the text at the point
 * must be the passage's too.
 */
export function cardsAt(marks: Mark[], cards: Card[], x: number, y: number): Card[] {
  const caret = caretAt(x, y);
  const roots = new Set(
    marks
      .filter(({ range }) => [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom))
      .filter(({ range }) => !caret || inside(range, ...caret))
      .map((m) => m.root),
  );
  return cards.filter((c) => roots.has(c.root));
}

/** The stickies of `cards`, each set in under the one whose answer it was asked on. */
export function StickySheet({ cards, onClose }: { cards: Card[]; onClose: () => void }) {
  const t = useT();
  return (
    <Sheet open onClose={onClose} title={t("stickies.title")} className="m-stickies">
      {cards.map(
        (c) =>
          "sticky" in c && (
            <section key={c.key} className="m-sticky" style={{ marginInlineStart: Math.min(c.depth, 3) * 16 }}>
              <span className="m-sticky-kind">{labelOf(t, c.sticky)}</span>
              <blockquote>{c.sticky.quote}</blockquote>
              {c.sticky.messages.map((m) => (
                <div key={m.id}>
                  {m.question && <p className="m-sticky-q">{m.question}</p>}
                  {/* Model output over an untrusted page: text only. */}
                  <p className="m-sticky-a">{m.answer}</p>
                </div>
              ))}
            </section>
          ),
      )}
    </Sheet>
  );
}
