import type { Sticky } from "../bindings";
import { useT } from "../i18n";
import { passageIn } from "../reader/passage";
import type { Card } from "../reader/stickies";
import { Sheet } from "./Sheet";

/** A sticky's passage in the text shown, by the key of its card. */
export type Mark = { root: string; range: Range };

const highlights = typeof CSS !== "undefined" && "highlights" in CSS;

/**
 * Underlines the passage of each card on the article's text, as the PC does. One that the text shown no longer has, as in
 * the other language, has none; the menu still lists it.
 */
export function markStickies(text: HTMLElement, cards: Card[]): Mark[] {
  const marks = cards.flatMap((c): Mark[] => {
    if (c.depth > 0 || !("sticky" in c) || c.sticky.origin !== "text") {
      return [];
    }
    const block = text.querySelector(`[data-block="${c.sticky.block_id}"]`);
    const range = block && passageIn(block, text, c.sticky.quote, { prefix: c.sticky.quote_prefix, suffix: c.sticky.quote_suffix });
    return range ? [{ root: c.key, range }] : [];
  });
  if (highlights) {
    CSS.highlights.set("sticky", new Highlight(...marks.map((m) => m.range)));
  }
  return marks;
}

export function unmarkStickies() {
  if (highlights) {
    CSS.highlights.delete("sticky");
  }
}

/** The cards whose passages are at a point on the screen, each with those on its answers. */
export function cardsAt(marks: Mark[], cards: Card[], x: number, y: number): Card[] {
  const roots = new Set(
    marks.filter(({ range }) => [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)).map((m) => m.root),
  );
  return cards.filter((c) => roots.has(c.root));
}

function label(t: ReturnType<typeof useT>, { kind, origin }: Sticky) {
  const name = t(`stickies.${kind}`);
  return origin === "text" ? name : t("stickies.ofAnswer", { kind: name });
}

/** The stickies of `cards`, each set in under the one whose answer it was asked on. */
export function StickySheet({ cards, onClose }: { cards: Card[] | null; onClose: () => void }) {
  const t = useT();
  return (
    <Sheet open={cards != null} onClose={onClose} title={t("stickies.title")} className="m-stickies">
      {cards?.map(
        (c) =>
          "sticky" in c && (
            <section key={c.key} className="m-sticky" style={{ marginInlineStart: Math.min(c.depth, 3) * 16 }}>
              <span className="m-sticky-kind">{label(t, c.sticky)}</span>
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
