import { useState } from "react";
import { useT } from "../i18n";
import { passageIn } from "../reader/passage";
import { labelOf, type Card } from "../reader/stickies";
import { type LocalAsk, isLost } from "./client";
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
  if (marks.length === 0) {
    if (CSS.highlights.has("sticky")) {
      CSS.highlights.delete("sticky");
    }
    return [];
  }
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

/** A passage of the article's text as it was selected, to ask about. */
export type Picked = { blockId: number; quote: string; quotePrefix: string | null; quoteSuffix: string | null };

/** How far a question sent to the PC has come, and what to do with one that failed. `lost`: says what the PC forgot. */
export function AskStatus({ ask, lost, onRetry, onDiscard }: { ask: LocalAsk; lost?: string; onRetry: (id: string) => void; onDiscard: (id: string) => void }) {
  const t = useT();
  if (ask.error == null) {
    // The PC answers all the same: discarding only stops the waiting here, which has no end while the PC is out of reach.
    return (
      <>
        <p className="m-note" role="status">
          {t("mobile.askWaiting")}
        </p>
        <button className="btn" onClick={() => onDiscard(ask.id)}>
          {t("mobile.discard")}
        </button>
      </>
    );
  }
  return (
    <>
      <p className="m-note" role="alert">
        {lost && isLost(ask.error) ? lost : ask.error ? t.msg(ask.error) : t("mobile.askUnsent")}
      </p>
      <div className="m-ask-row">
        <button className="btn" onClick={() => onRetry(ask.id)}>
          {t("mobile.askAgain")}
        </button>
        <button className="btn" onClick={() => onDiscard(ask.id)}>
          {t("mobile.discard")}
        </button>
      </div>
    </>
  );
}

export function AskForm({ label, placeholder, onSend }: { label: string; placeholder: string; onSend: (question: string) => void }) {
  const t = useT();
  const [question, setQuestion] = useState("");
  return (
    <div className="m-ask-form">
      <textarea className="input" rows={3} aria-label={label} placeholder={placeholder} value={question} onChange={(e) => setQuestion(e.target.value)} />
      <button className="btn pri" disabled={!question.trim()} onClick={() => onSend(question)}>
        {t("chatPane.send")}
      </button>
    </div>
  );
}

/**
 * The stickies of `cards`, each set in under the one whose answer it was asked on, then the questions of `asks` on a
 * passage, which have no sticky yet, then the passage to write a question on. `ai`: the PC takes questions now.
 */
// shortcut: no sticky can be asked on an answer's text here, as the PC's Reader can: selecting in a sheet that scrolls
// fights the phone's own selection menu. Build it when readers ask for it.
export function StickySheet({
  cards,
  asks,
  writing,
  ai,
  onAsk,
  onFollowUp,
  onRetry,
  onDiscard,
  onClose,
}: {
  cards: Card[];
  asks: LocalAsk[];
  writing: Picked | null;
  ai: boolean;
  onAsk: (question: string) => void;
  onFollowUp: (sticky: number, question: string) => void;
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const shown = new Set(cards.flatMap((c) => ("sticky" in c ? [c.sticky.id] : [])));
  /** The sticky whose follow-up is being written. */
  const [following, setFollowing] = useState<number | null>(null);
  return (
    <Sheet open onClose={onClose} title={t("stickies.title")} className="m-stickies">
      {cards.map((c) => {
        if (!("sticky" in c)) {
          return null;
        }
        const { id } = c.sticky;
        // One at a time on a sticky, as on the PC.
        const asked = asks.find((a) => a.ask.type === "follow_up" && a.ask.sticky === id);
        return (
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
            {asked && (
              <>
                <p className="m-sticky-q">{asked.ask.question}</p>
                <AskStatus ask={asked} onRetry={onRetry} onDiscard={onDiscard} />
              </>
            )}
            {ai && !asked && following !== id && (
              <button className="btn" onClick={() => setFollowing(id)}>
                {t("stickies.followUp")}
              </button>
            )}
            {ai && !asked && following === id && (
              <AskForm
                label={t("stickies.followUpLabel")}
                placeholder={t("stickies.followUpPlaceholder")}
                onSend={(question) => {
                  setFollowing(null);
                  onFollowUp(id, question);
                }}
              />
            )}
          </section>
        );
      })}
      {asks.map(
        (a) =>
          // A follow-up whose sticky is gone has no card to show in, and must still be seen to be discarded.
          (a.ask.type === "passage" || (a.ask.type === "follow_up" && !shown.has(a.ask.sticky))) && (
            <section key={a.id} className="m-sticky">
              {a.ask.type === "passage" && <span className="m-sticky-kind">{t(`stickies.${a.ask.kind}`)}</span>}
              {a.ask.type === "passage" && <blockquote>{a.ask.quote}</blockquote>}
              {a.ask.question && <p className="m-sticky-q">{a.ask.question}</p>}
              <AskStatus ask={a} onRetry={onRetry} onDiscard={onDiscard} />
            </section>
          ),
      )}
      {writing && (
        <section className="m-sticky">
          <span className="m-sticky-kind">{t("stickies.question")}</span>
          <blockquote>{writing.quote}</blockquote>
          <AskForm label={t("stickies.questionLabel")} placeholder={t("stickies.placeholder")} onSend={onAsk} />
        </section>
      )}
    </Sheet>
  );
}
