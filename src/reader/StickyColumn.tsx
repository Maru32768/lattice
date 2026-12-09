import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Block, Sticky, StickyMessage, VocabAdded, VocabCapture } from "../api";
import { splitCitations } from "../lib/citations";
import { sendsOn, useSendKey } from "../chat/sendKey";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Icon } from "../ui/Icon";
import { useT } from "../i18n";
import { cardsOf, isFollowUp, labelOf, isSame, type Ask, type FollowUp, type PassageAsk } from "./stickies";
import {
  DEEPEST,
  INDENT,
  cardsIn,
  clearColumnMarks,
  holdRootCard,
  keep,
  lineOf,
  mark,
  offsetOf,
  place,
  still,
  widthOf,
  type Kept,
  type Line,
} from "./stickyLayout";
import { deleteSticky, changeAsk, changeDraft, draftNote, dropAsk, dropDraft, foldSticky, openAsk, sendAsk, useStickies, type Draft } from "./useStickies";
import "./stickies.css";

/** Asks opened in a Reader: the same article may be open in another pane. */
export interface Opened {
  /** The last on the article's text, to keep at its block's height, its answer too. */
  pinned: number | null;
  /** Those on stickies since, in order. The last of all comes into view. */
  on: number[];
}

/** The article's stickies: a column beside its text, inside its scroller, or each under its block in a narrow pane. */
export function StickyColumn({
  article,
  blocks,
  opened: { pinned, on },
  onOpen,
  onSource,
  onNote,
  wordOf,
  onWord,
}: {
  article: number;
  blocks: Block[];
  opened: Opened;
  onOpen: (ask: number) => void;
  /** Shows a block that an answer cites. */
  onSource: (block: number) => void;
  /** Adds text to the article's memo; resolves to the error of saving it, or null. */
  onNote: (text: string) => Promise<string | null>;
  /** The word of a 用語 sticky to save, in its sentence; null where it has none. */
  wordOf: (sticky: Sticky) => VocabCapture | null;
  onWord: (word: VocabCapture) => Promise<VocabAdded>;
}) {
  const t = useT();
  const opened = on.at(-1) ?? pinned;
  const root = useRef<HTMLElement>(null);
  const kept = useRef<Kept | null>(null);
  /** The line before the last card opened, and with it. */
  const moved = useRef<{ from: Kept | null; to: Line | undefined }>(null);
  const { saved, asks, answers, folded, drafts, error } = useStickies(article);
  const cards = cardsOf(saved, asks, blocks);
  const followUps = new Map(asks.filter(isFollowUp).map((f) => [f.sticky, f]));
  /** The card that the ask, or the answer to it, is on. */
  const cardOf = (ask: number) =>
    cards.find((c) => ("ask" in c ? c.ask.key === ask : answers.get(ask) === c.sticky.id || followUps.get(c.sticky.id)?.key === ask));
  const pinnedCard = pinned == null ? undefined : cardOf(pinned)?.key;
  const held = new Set(on.map((ask) => cardOf(ask)?.root));
  // On each render, as any may add a card or move a block.
  useLayoutEffect(() => {
    const column = root.current!;
    place(column, kept);
    if (column.children.length === 0) {
      return;
    }
    const scroller = column.parentElement!;
    // Text that makes room in answer to its own size, or to a card's inside it, would be reported again in the same round
    // of the observers, which is an error: a card waits for the next frame, and the pane around them does not.
    const around = new ResizeObserver((sizes) =>
      place(
        column,
        kept,
        sizes.some((s) => s.target === scroller),
      ),
    );
    around.observe(scroller);
    around.observe(column.previousElementSibling!);
    let frame = 0;
    const own = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => place(column, kept));
    });
    for (const card of column.children) {
      own.observe(card);
    }
    // Text put in place of other text of the same size, as a sentence shown in translation and back, leaves a mark's range
    // empty and moves nothing that would place the cards again.
    const text = new MutationObserver(() => {
      const article = scroller.querySelector<HTMLElement>(".blocks")!;
      mark(column, cardsIn(column, article), column.hasAttribute("data-beside"), article);
    });
    text.observe(column.previousElementSibling!, { childList: true, characterData: true, subtree: true });
    return () => {
      around.disconnect();
      own.disconnect();
      text.disconnect();
      cancelAnimationFrame(frame);
    };
  });
  useLayoutEffect(() => {
    const column = root.current!;
    return () => clearColumnMarks(column);
  }, []);
  useLayoutEffect(() => {
    const scroller = root.current!.parentElement!;
    const read = () => {
      const k = kept.current;
      // In a pane of another width `place` is yet to come, to tell by the scrollTop.
      if (k?.width === widthOf(scroller)) {
        if (!lineOf(k, scroller)) {
          kept.current = keep(scroller);
        } else if (still(k, scroller)) {
          // Not with a line that has moved: a slow scroll, by parts of a pixel, would never add up to one.
          kept.current = { ...k, top: scroller.scrollTop };
        }
      }
    };
    scroller.addEventListener("scroll", read, { passive: true });
    return () => scroller.removeEventListener("scroll", read);
  }, []);
  useLayoutEffect(() => {
    const scroller = root.current!.parentElement!;
    const from = kept.current;
    const card = opened == null ? null : root.current!.querySelector("[data-opened]");
    // Focus by itself would scroll the card to the middle of the view.
    card?.querySelector("textarea")?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "nearest" });
    if (from && scroller.scrollTop !== from.top) {
      kept.current = keep(scroller);
    }
    moved.current = { from, to: kept.current?.line };
  }, [opened]);
  /** Drops an ask. The view goes back from the one opened last, unless the reader has scrolled on. */
  const cancel = (ask: number) => {
    const scroller = root.current!.parentElement!;
    const { from, to } = moved.current ?? {};
    // The column keeps the same line through other widths, and another as the reader goes on.
    const goneOn = kept.current?.line !== to;
    flushSync(() => dropAsk(article, ask));
    if (ask === opened && from?.line.block.isConnected && !goneOn) {
      scroller.scrollTop += offsetOf(from.line, scroller) - from.offset;
    }
  };
  const fold = (sticky: Sticky, folds: boolean, card: HTMLElement) => {
    // From what the reader sees, as a scroll does: the line kept from before a card folded under the view's top would
    // take the view back into it. As with the folding, an ask closed unsent does not give the view back then.
    kept.current = keep(root.current!.parentElement!);
    // Held, as one asked on is: one that gave way to the pinned card would grow up and out of the view.
    holdRootCard(root.current!, card);
    foldSticky(article, sticky, folds);
  };
  return (
    // In the DOM without cards too: the text gets back what the last one took by the same way, which keeps the reader's place.
    <>
      <aside className="stickies" ref={root} hidden={cards.length === 0 && !error} aria-label={t("stickies.title")} data-pin={pinned ?? undefined}>
        {error && (
          <p className="sticky error-text" role="alert">
            {t("stickies.loadFailed", { error: t.msg(error) })}
          </p>
        )}
        {cards.map((c) => {
          const passage = "sticky" in c ? c.sticky : c.ask;
          const spot: Spot = {
            "data-block": c.blockId ?? undefined,
            "data-quote": passage.quote,
            "data-code": (passage.origin === "text" && blocks.some((b) => b.id === c.blockId && b.kind === "code")) || undefined,
            "data-child": c.parent ? (passage.parent ?? undefined) : undefined,
            "data-of-answer": passage.origin === "answer" || undefined,
            "data-prefix": ("sticky" in c ? c.sticky.quote_prefix : c.ask.quotePrefix) ?? undefined,
            "data-suffix": ("sticky" in c ? c.sticky.quote_suffix : c.ask.quoteSuffix) ?? undefined,
            "data-pinned": c.key === pinnedCard || undefined,
            "data-held": held.has(c.key) || undefined,
            style: { left: INDENT * Math.min(c.depth, DEEPEST) },
          };
          return "sticky" in c ? (
            <SavedCard
              key={c.key}
              spot={spot}
              article={article}
              sticky={c.sticky}
              hasChildren={cards.some((child) => child.parent === c.key)}
              folded={folded.some((s) => isSame(s, c.sticky))}
              followUp={followUps.get(c.sticky.id)}
              draft={drafts.get(c.sticky.id)}
              word={wordOf(c.sticky)}
              opened={opened}
              blocks={blocks}
              onOpen={onOpen}
              onCancel={cancel}
              onFold={fold}
              onSource={onSource}
              onNote={onNote}
              onWord={onWord}
            />
          ) : (
            <AskCard key={c.key} spot={spot} article={article} ask={c.ask} opened={c.ask.key === opened} onCancel={cancel} />
          );
        })}
      </aside>
      <svg className="sticky-lines" aria-hidden="true">
        <path />
      </svg>
    </>
  );
}

/** Where a card is to be, for `place`. */
interface Spot {
  "data-block": number | undefined;
  /** Its passage, which a folded 質問 card does not show. */
  "data-quote": string;
  /** Its passage is of a code block. */
  "data-code": true | undefined;
  /** The message whose answer its passage is of. */
  "data-child": number | undefined;
  /** Its passage is of an answer, which may be gone by now. */
  "data-of-answer": true | undefined;
  /** The text right before and after its passage where it was selected. */
  "data-prefix": string | undefined;
  "data-suffix": string | undefined;
  "data-pinned": true | undefined;
  "data-held": true | undefined;
  style: { left?: number; marginLeft?: number };
}

/**
 * The article's stickies as a deck in the companion, for a view with no margin beside its text (Page, PDF). Asked on in
 * the Reader, which keeps the column; each card shows its passage there.
 */
export function StickyDeck({
  article,
  blocks,
  onSource,
  onNote,
  onWord,
}: {
  article: number;
  blocks: Block[];
  /** Shows a block in the Reader: a card's passage, or a block an answer cites. */
  onSource: (block: number) => void;
  onNote: (text: string) => Promise<string | null>;
  onWord: (word: VocabCapture) => Promise<VocabAdded>;
}) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<number | null>(null);
  const { saved, asks, folded, drafts, error } = useStickies(article);
  const cards = cardsOf(saved, [], blocks);
  const followUps = new Map(asks.filter(isFollowUp).map((f) => [f.sticky, f]));
  useEffect(() => {
    root.current?.querySelector<HTMLElement>("[data-opened] textarea")?.focus();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the follow-up just opened takes the keyboard
  }, [opened]);
  return (
    <div className="sticky-deck" ref={root} aria-label={t("stickies.title")}>
      {error && (
        <p className="error-text" role="alert">
          {t("stickies.loadFailed", { error: t.msg(error) })}
        </p>
      )}
      {cards.length === 0 && !error && <p className="muted">{t("companion.noStickies")}</p>}
      {cards.map(
        (c) =>
          "sticky" in c && (
            <SavedCard
              key={c.key}
              spot={{
                "data-block": c.blockId ?? undefined,
                "data-quote": c.sticky.quote,
                "data-code": undefined,
                "data-child": undefined,
                "data-of-answer": undefined,
                "data-prefix": undefined,
                "data-suffix": undefined,
                "data-pinned": undefined,
                "data-held": undefined,
                style: { marginLeft: INDENT * Math.min(c.depth, DEEPEST) },
              }}
              article={article}
              sticky={c.sticky}
              hasChildren={cards.some((child) => child.parent === c.key)}
              folded={folded.some((s) => isSame(s, c.sticky))}
              followUp={followUps.get(c.sticky.id)}
              draft={drafts.get(c.sticky.id)}
              word={null}
              opened={opened}
              blocks={blocks}
              onOpen={setOpened}
              onCancel={(ask) => dropAsk(article, ask)}
              onFold={(sticky, folds) => foldSticky(article, sticky, folds)}
              onSource={onSource}
              onNote={onNote}
              onWord={onWord}
              onShow={c.blockId == null ? undefined : () => onSource(c.blockId!)}
            />
          ),
      )}
    </div>
  );
}

/** The keyboard goes back to the article from a card that loses what had it, or goes. */
const leave = (from: HTMLElement | null) => from?.closest<HTMLElement>(".doc-scroll")?.focus({ preventScroll: true });

function useLabel(of: { kind: Sticky["kind"]; origin: Sticky["origin"] }) {
  return labelOf(useT(), of);
}

function Quote({ text }: { text: string }) {
  return (
    <blockquote className="sticky-quote" title={text}>
      {text}
    </blockquote>
  );
}

// The answer is model output over an untrusted page: rendered as text nodes only, never as HTML.
function Answer({ m, blocks, onSource }: { m: StickyMessage; blocks: Block[]; onSource: (block: number) => void }) {
  const t = useT();
  // By its text too: the id of a block that is gone can be another block's by now.
  const byN = new Map(m.citations.filter((c) => blocks.some((b) => b.id === c.block_id && b.text === c.text)).map((c) => [c.n, c]));
  return (
    <div className="answer" data-message={m.id}>
      <p>
        {splitCitations(m.answer, new Set(byN.keys())).map((p, i) => {
          if (typeof p === "string") {
            return p;
          }
          const c = byN.get(p.n)!;
          return (
            <button
              key={i}
              className="cite"
              onClick={() => onSource(c.block_id)}
              title={c.text.slice(0, 200)}
              aria-label={t("chatPane.cite", { n: c.n, where: c.heading ?? c.title })}
            >
              {c.n}
            </button>
          );
        })}
      </p>
    </div>
  );
}

function SavedCard({
  spot,
  article,
  sticky,
  hasChildren,
  folded,
  followUp,
  draft,
  word,
  opened,
  blocks,
  onOpen,
  onCancel,
  onFold,
  onSource,
  onNote,
  onWord,
  onShow,
}: {
  spot: Spot;
  article: number;
  sticky: Sticky;
  hasChildren: boolean;
  /** To the first line of its quote, or of its question, beside its label. */
  folded: boolean;
  followUp: FollowUp | undefined;
  draft: Draft | undefined;
  word: VocabCapture | null;
  opened: number | null;
  blocks: Block[];
  onOpen: (ask: number) => void;
  onCancel: (ask: number) => void;
  onFold: (sticky: Sticky, folds: boolean, card: HTMLElement) => void;
  onSource: (block: number) => void;
  onNote: (text: string) => Promise<string | null>;
  onWord: (word: VocabCapture) => Promise<VocabAdded>;
  /** Shows its passage in the Reader (the deck). */
  onShow?: () => void;
}) {
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [said, setSaid] = useState<{ status: string } | { error: string } | null>(null);
  const remove = useRef<HTMLButtonElement>(null);
  const label = useLabel(sticky);
  // What tells the questions on one passage apart; another kind's is empty.
  const question = sticky.messages[0]?.question;
  // At once: the dialog holds the focus while it is there, and leaves it nowhere.
  const close = () => flushSync(() => setDeleting(false));
  const addToNote = async (text: string) => {
    // The text is in the memo whether or not it is saved: the memo panel that comes up next says so and saves it again as it is left.
    dropDraft(article, sticky.id);
    const failed = await onNote(text);
    setSaid(failed ? { error: failed } : { status: t("stickies.addedToNote") });
  };
  const saveWord = (word: VocabCapture) =>
    onWord(word).then(
      (r) => setSaid({ status: t(r.new ? "vocab.saved" : "vocab.added", { word: word.surface }) }),
      (e: unknown) => setSaid({ error: String(e) }),
    );
  return (
    <section className="sticky" aria-label={label} data-folded={folded || undefined} {...spot}>
      <div className="sticky-h">
        <span className="sticky-kind">{label}</span>
        {folded &&
          (question ? (
            <p className="sticky-q" title={question}>
              {question}
            </p>
          ) : (
            <Quote text={sticky.quote} />
          ))}
        <button
          className="ib fold"
          onClick={(e) => onFold(sticky, !folded, e.currentTarget.closest<HTMLElement>(".sticky")!)}
          aria-expanded={!folded}
          aria-label={t(folded ? "stickies.unfold" : "stickies.fold")}
          title={t(folded ? "stickies.unfold" : "stickies.fold")}
        >
          <Icon name={folded ? "down" : "up"} size="sm" />
        </button>
        {onShow && (
          <button className="ib" onClick={onShow} aria-label={t("stickies.showInReader")} title={t("stickies.showInReader")}>
            <Icon name="reader" size="sm" />
          </button>
        )}
        <button className="ib" ref={remove} onClick={() => setDeleting(true)} aria-label={t("stickies.delete")} title={t("stickies.delete")}>
          <Icon name="x" size="sm" />
        </button>
      </div>
      {!folded && (
        <>
          <Quote text={sticky.quote} />
          {sticky.messages.map((m) => (
            <div key={m.id}>
              {m.question && <p className="sticky-q">{m.question}</p>}
              <Answer m={m} blocks={blocks} onSource={onSource} />
            </div>
          ))}
          {followUp ? (
            <div className="sticky-ask" data-opened={followUp.key === opened || undefined}>
              <AskBody article={article} ask={followUp} onCancel={onCancel} />
            </div>
          ) : draft ? (
            <DraftBody article={article} sticky={sticky.id} draft={draft} onAdd={(text) => void addToNote(text)} />
          ) : (
            <div className="sticky-acts">
              {word && (
                <button className="btn sm" onClick={() => void saveWord(word)}>
                  {t("vocab.save")}
                </button>
              )}
              <button
                className="btn sm"
                onClick={(e) => {
                  leave(e.currentTarget);
                  setSaid(null);
                  void draftNote(article, sticky.id);
                }}
              >
                {t("stickies.draftNote")}
              </button>
              <button className="btn sm" onClick={() => onOpen(openAsk(article, { sticky: sticky.id }))}>
                {t("stickies.followUp")}
              </button>
            </div>
          )}
        </>
      )}
      {said && "status" in said && (
        <p className="sticky-status" role="status">
          {said.status}
        </p>
      )}
      {said && "error" in said && (
        <p className="error-text" role="alert">
          {t.msg(said.error)}
        </p>
      )}
      {deleting && (
        <ConfirmDialog
          title={t("stickies.confirmDelete")}
          confirm={t("common.delete")}
          onConfirm={() => {
            close();
            leave(remove.current);
            deleteSticky(sticky.article_id, sticky.id).catch((e: unknown) => setSaid({ error: String(e) }));
          }}
          onCancel={() => {
            close();
            remove.current?.focus();
          }}
        >
          <p>{t("stickies.deleteDesc")}</p>
          {hasChildren && <p>{t("stickies.deleteKeeps")}</p>}
        </ConfirmDialog>
      )}
    </section>
  );
}

/** メモに下書き: the wait, the draft to change and add to the memo, or what went wrong. */
function DraftBody({ article, sticky, draft, onAdd }: { article: number; sticky: number; draft: Draft; onAdd: (text: string) => void }) {
  const t = useT();
  if (draft.step === "pending") {
    return (
      <p className="pending" role="status">
        <span className="dot" />
        {t("stickies.drafting")}
      </p>
    );
  }
  const cancel = (from: HTMLElement) => {
    leave(from);
    dropDraft(article, sticky);
  };
  return (
    <div className="sticky-ask">
      {draft.step === "failed" ? (
        <p className="error-text" role="alert">
          {t.msg(draft.error)}
        </p>
      ) : (
        <textarea
          rows={5}
          value={draft.text}
          aria-label={t("stickies.draftLabel")}
          onChange={(e) => changeDraft(article, sticky, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              cancel(e.currentTarget);
            }
          }}
        />
      )}
      <div className="sticky-acts">
        <button className="btn sm" onClick={(e) => cancel(e.currentTarget)}>
          {t("common.cancel")}
        </button>
        {draft.step === "failed" ? (
          <button
            className="btn sm pri"
            onClick={(e) => {
              leave(e.currentTarget);
              void draftNote(article, sticky);
            }}
          >
            {t("common.retry")}
          </button>
        ) : (
          <button
            className="btn sm pri"
            disabled={!draft.text.trim()}
            onClick={(e) => {
              leave(e.currentTarget);
              onAdd(draft.text.trim());
            }}
          >
            {t("stickies.addToNote")}
          </button>
        )}
      </div>
    </div>
  );
}

interface AskProps<A extends Ask> {
  article: number;
  ask: A;
  onCancel: (ask: number) => void;
}

/** A card without an answer. */
function AskCard({ spot, opened, ...props }: AskProps<PassageAsk> & { spot: Spot; opened: boolean }) {
  const { ask } = props;
  const label = useLabel(ask);
  return (
    <section className="sticky" aria-label={label} data-opened={opened || undefined} {...spot}>
      <div className="sticky-h">
        <span className="sticky-kind">{label}</span>
      </div>
      <Quote text={ask.quote} />
      <AskBody {...props} />
    </section>
  );
}

/** The question being written, the wait, or what went wrong. */
function AskBody({ article, ask, onCancel }: AskProps<Ask>) {
  const t = useT();
  const sendKey = useSendKey();
  const failed = ask.step === "failed";
  const pending = ask.step === "pending";
  const typed = isFollowUp(ask) || ask.kind === "question";
  const blank = typed && !ask.question.trim();
  const send = (from: HTMLElement) => {
    if (!blank) {
      leave(from);
      void sendAsk(article, ask);
    }
  };
  const cancel = (from: HTMLElement) => {
    leave(from);
    onCancel(ask.key);
  };
  return (
    <>
      {typed && (
        // Here while it waits too: a card that got shorter would take a view at the article's end up with it.
        <textarea
          rows={3}
          value={ask.question}
          disabled={pending}
          aria-label={t(isFollowUp(ask) ? "stickies.followUpLabel" : "stickies.questionLabel")}
          placeholder={t(isFollowUp(ask) ? "stickies.followUpPlaceholder" : "stickies.placeholder")}
          onChange={(e) => changeAsk(article, ask.key, { question: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              cancel(e.currentTarget);
            } else if (sendsOn(sendKey, ask.question, e.nativeEvent)) {
              e.preventDefault();
              send(e.currentTarget);
            }
          }}
        />
      )}
      {pending ? (
        <p className="pending" role="status">
          <span className="dot" />
          {t("chatPane.answering")}
        </p>
      ) : (
        <>
          {failed && (
            <p className="error-text" role="alert">
              {t.msg(ask.error)}
            </p>
          )}
          <div className="sticky-acts">
            <button className="btn sm" onClick={(e) => cancel(e.currentTarget)}>
              {t("common.cancel")}
            </button>
            <button className="btn sm pri" disabled={blank} onClick={(e) => send(e.currentTarget)}>
              {failed ? t("common.retry") : t("chatPane.send")}
            </button>
          </div>
        </>
      )}
    </>
  );
}
