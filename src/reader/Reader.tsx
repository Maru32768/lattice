import { Fragment, memo, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  isLocal,
  siteOf,
  type ArticleView,
  type Block,
  type GroupRow,
  type JobRow,
  type ScreenPassage,
  type Sticky,
  type StickyKind,
  type SummaryItem,
  type VocabCapture,
} from "../api";
import { citeNumbers, gapAfter, markNumbers, unverifiedNumbers } from "./summary";
import { translatedShare } from "../overlay/logic";
import { type LanguageMode, type Piece, TRANSLATABLE, blockPieces, nothingToTranslate, translatedSentences, translationProgress } from "./mixed";
import { DIFFICULTY_LABELS, RELEVANCE_LABELS, genreSwatch } from "../library/library";
import { Menu, type MenuItem } from "../ui/Popover";
import { ActionKey, Dif, Icon, Kbd, useKeyTitle } from "../ui/Icon";
import { Favicon } from "../ui/Favicon";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { QuizPanel, useSidePanel, type SidePanel } from "../quiz/QuizPanel";
import { NotePanel, addToNote, useHasNote } from "./NotePanel";
import { StickyColumn, type Opened } from "./StickyColumn";
import { contextOf } from "./passage";
import { MAX_QUOTE, STICKY_KINDS, explanationOf, type Passage } from "./stickies";
import { openAsk } from "./useStickies";
import { useReadingPlace } from "./useReadingPlace";
import { GroupChips } from "../library/GroupPicker";
import { articleRef } from "../lib/articleRef";
import { selectPassage } from "../app/useScreen";
import { useLatest } from "../lib/useLatest";
import { formatPdfProgress, pdfProgressPercent, useReextractProgress } from "../lib/pdfProgress";
import { captureIn, isWord, wordIn } from "../vocab/vocab";
import { locale, useT } from "../i18n";
import "../vocab/vocab.css";
import { BlockView, ImageFallback, OpenLink, Sentences, listMarkers, shownText } from "./BlockView";

export { WordMarksContext } from "./BlockView";

/** A block to scroll to and mark: a search hit or a chat citation. `seq` re-triggers the scroll. */
export interface Focus {
  block: number;
  label: string;
  terms: string[];
  tone: "hit" | "cite";
  /** The block is a summary's source: the Reader opens its summary, to show both together. */
  summary?: boolean;
  seq: number;
}

const busy = (j?: JobRow) => j?.status === "running" || (j?.status === "pending" && !j.last_error);

/** Stored copy only (as a data: URL, loaded when scrolled near); the app never loads remote images.
 * `imagesJob` changes when the download job progresses, so a block still showing the link retries. */
function ImageBlock({ block, imagesJob }: { block: Block; imagesJob?: string }) {
  const ref = useRef<HTMLElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || url) {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) {
          return;
        }
        io.disconnect();
        api.articleImage(block.id).then(setUrl, () => {});
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new imagesJob is the retry trigger
  }, [block.id, imagesJob, url]);
  return (
    <figure className="image" ref={ref}>
      {url ? <img src={url} alt={block.text} title={block.text || undefined} /> : <ImageFallback block={block} />}
    </figure>
  );
}

/**
 * One block of the Reader, memoized: hovering a sentence or flipping one changes only its own block's
 * props (`shownKey`, `popPiece`), so a long article does not re-render every block per mouse move.
 */
const ReaderBlock = memo(function ReaderBlock({
  b,
  pieces: ps,
  shownKey,
  popPiece,
  pending,
  focused,
  marker,
  imagesJob,
  onFlip,
  onHover,
  onLeave,
  onKeepPop,
}: {
  b: Block;
  pieces: Piece[];
  /** Per piece, "1" when it shows its translation. */
  shownKey: string;
  popPiece: number | null;
  pending: boolean;
  focused?: Focus;
  marker?: string;
  imagesJob?: string;
  onFlip: (b: Block, piece?: number) => void;
  onHover: (block: number, piece: number) => void;
  onLeave: () => void;
  onKeepPop: () => void;
}) {
  const t = useT();
  const shown = (j: number) => shownKey[j] === "1";
  const has = b.translation != null;
  const translated = ps.some((p, j) => p.translation != null && shown(j));
  const popped = popPiece == null ? undefined : ps[popPiece];
  const popShown = popPiece != null && shown(popPiece);
  const label = translated ? t("reader.flipToOriginal") : t("reader.flipToTranslation");
  return (
    <div
      id={`b-${b.id}`}
      className={`blk ${b.kind}${focused ? ` is-${focused.tone}` : ""}${has ? " flip" : ""}`}
      tabIndex={has ? 0 : undefined}
      aria-description={has ? t("reader.flipHint") : undefined}
      onKeyDown={
        has
          ? (e) => {
              if (e.key === "Enter" && e.target === e.currentTarget) {
                e.preventDefault();
                onFlip(b);
              }
            }
          : undefined
      }
    >
      {has ? (
        <button className={`mk ${translated ? "ja" : "en"}`} onClick={() => onFlip(b)} aria-label={label} title={label}>
          <i />
        </button>
      ) : (
        pending && (
          <span className="mk pend" aria-hidden="true" title={t("reader.waiting")}>
            <i />
          </span>
        )
      )}
      {focused && <div className="blk-label">{focused.label}</div>}
      <BlockView
        block={b}
        marker={marker}
        image={<ImageBlock block={b} imagesJob={imagesJob} />}
        body={
          <Sentences
            block={b}
            pieces={ps}
            shown={shown}
            ts={focused?.terms}
            sentence={(j) => ({ onMouseEnter: () => onHover(b.id, j), onMouseLeave: onLeave })}
          />
        }
      />
      {popped?.translation != null && (
        <div
          className="pop"
          role="tooltip"
          onClick={() => {
            // Letting go after selecting in the tooltip is a click on it too, and flipping would take the selection away.
            if (window.getSelection()?.isCollapsed !== false) {
              onFlip(b, popPiece!);
            }
          }}
          onMouseEnter={onKeepPop}
          onMouseLeave={onLeave}
        >
          <div className="pop-h">
            <span>{popShown ? t("reader.original") : t("reader.translated")}</span>
            <span className="r">{t.rich("reader.flipPop", { kbd: <Kbd>Enter</Kbd> })}</span>
          </div>
          {popShown ? b.text.slice(popped.start, popped.end) : popped.translation}
        </div>
      )}
    </div>
  );
});

/** Reader | Page, shared by both toolbars. */
export function ViewSeg({
  page,
  onReader,
  onPage,
  readerDisabled,
  pageDisabled,
}: {
  page: boolean;
  onReader: () => void;
  onPage: () => void;
  readerDisabled?: boolean;
  pageDisabled?: boolean;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  return (
    <>
      <div className="seg" role="group" aria-label={t("reader.view")}>
        <button
          className={page ? "" : "on"}
          aria-pressed={!page}
          onClick={onReader}
          disabled={readerDisabled}
          aria-label="Reader"
          title={readerDisabled ? t("reader.readerDisabled") : keyTitle("view", "Reader")}
        >
          <Icon name="reader" size="md" />
          <span className="lbl">Reader</span>
        </button>
        <button
          className={page ? "on" : ""}
          aria-pressed={page}
          onClick={onPage}
          disabled={pageDisabled}
          aria-label="Page"
          title={pageDisabled ? t("reader.pageDisabled") : keyTitle("view", "Page")}
        >
          <Icon name="page" size="md" />
          <span className="lbl">Page</span>
        </button>
      </div>
      <ActionKey id="view" />
    </>
  );
}

/** 原文 / 混在 NN% / − / + / 訳文, shared by Reader and Page. */
export function LangSeg({
  mode,
  percent,
  onChange,
  label,
}: {
  mode: LanguageMode;
  percent: number;
  onChange: (m: LanguageMode, p: number) => void;
  label?: string;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const step = (d: number) => onChange("mixed", Math.max(0, Math.min(100, percent + d)));
  return (
    <div className="seg" role="group" aria-label={label ?? t("reader.language")}>
      <button className={mode === "original" ? "on" : ""} aria-pressed={mode === "original"} onClick={() => onChange("original", percent)}>
        {t("reader.original")}
      </button>
      <button className={mode === "mixed" ? "on" : ""} aria-pressed={mode === "mixed"} onClick={() => onChange("mixed", percent)}>
        {t("reader.mixed")}
        <span className="mono">{percent}%</span>
      </button>
      <button className="step" onClick={() => step(-10)} aria-label={keyTitle("less", t("reader.less"))} title={keyTitle("less", t("reader.less"))}>
        −
      </button>
      <button className="step" onClick={() => step(10)} aria-label={keyTitle("more", t("reader.more"))} title={keyTitle("more", t("reader.more"))}>
        +
      </button>
      <button className={mode === "translated" ? "on" : ""} aria-pressed={mode === "translated"} onClick={() => onChange("translated", percent)}>
        {t("reader.translated")}
      </button>
    </div>
  );
}

/** What re-extraction reads an article from, as the Reader names it. */
const savedAs = (a: { pdf: boolean; original_url: string }) =>
  a.pdf ? "PDF" : a.original_url.startsWith("local:epub/") ? "EPUB" : isLocal(a.original_url) ? "Markdown" : "HTML";

/** What the bar over a selection takes below its end. */
const BAR_HEIGHT = 44;
/** Half the bar's width: its middle stays that far from the view's edges, as in a split a page pane beside it would cover it. */
const BAR_HALF = 190;
const midIn = (r: DOMRect, view: DOMRect | undefined) =>
  view ? Math.max(Math.min(r.left + r.width / 2, view.right - BAR_HALF), view.left + BAR_HALF) : r.left + r.width / 2;
/** Where it goes in the view. */
function barAt(range: Range, view: HTMLElement) {
  const r = range.getBoundingClientRect();
  const v = view.getBoundingClientRect();
  return { x: midIn(r, v), y: Math.min(r.bottom, v.bottom - BAR_HEIGHT) };
}

function selectedRange() {
  const sel = window.getSelection();
  return sel && !sel.isCollapsed ? sel.getRangeAt(0) : null;
}
const sameRange = (a: Range, b: Range) =>
  a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset;

/** The range's text without that of controls: the numbers of an answer's citations, and what is below it to ask on. */
function textIn(range: Range) {
  const text = range.cloneContents();
  text.querySelectorAll("button, textarea").forEach((c) => c.remove());
  return text.textContent.trim();
}

/** Re-translating more blocks than this asks first. */
const RETRANSLATE_CONFIRM_BLOCKS = 50;

/** Redoing `done` translated blocks: the action, asking first when there are many, and its dialog. */
function useRetranslate(done: number, onRetranslate: () => void): [() => void, React.ReactNode] {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const dialog = asking && (
    <ConfirmDialog
      title={t("reader.confirmRetranslate")}
      confirm={t("reader.retranslate")}
      onConfirm={() => {
        setAsking(false);
        onRetranslate();
      }}
      onCancel={() => setAsking(false)}
    >
      <p>{t("reader.confirmRetranslateDesc", { done })}</p>
    </ConfirmDialog>
  );
  return [() => (done > RETRANSLATE_CONFIRM_BLOCKS ? setAsking(true) : onRetranslate()), dialog];
}

/** What a saved article's toolbar does, the same from the Reader and the Page view (H14). */
export interface DocActions {
  focusMode: boolean;
  onFavorite: () => void;
  onToggleRead: () => void;
  onAsk: () => void;
  onFocusMode: () => void;
  /** Re-runs extraction on the stored HTML (no network). */
  onReextract: () => void;
  onRender: () => void;
  onClassify: () => void;
  /** Drops this article's translations and translates it again. */
  onRetranslate: () => void;
  /** `on`: this article stops translating by itself. */
  onTranslateManual: (on: boolean) => void;
  onSummarize: () => void;
  onCopyUrl: () => void;
  onCopyRef: () => void;
  /** Asks for confirmation, then removes the article from the Index. */
  onDelete: () => void;
  /** Shows a block in the Reader, marked as the source of a summary item, a quiz answer or a sticky's. */
  onFocusBlock: (block: number, from: "summary" | "quiz" | "sticky") => void;
  /** Quiz cards were added to or removed from review. */
  onReviewChanged: () => void;
}

/**
 * The right end of both toolbars: ☆ 既読 対話 理解度チェック (the view's own toggles) フォーカス ⋯.
 * `rerender` is ⋯'s re-import from a rendered page: the Reader renders it in the background, the
 * Page view takes the page as shown.
 */
export function ArticleTools({
  view,
  act,
  panel,
  onPanel,
  rerender,
  children,
}: {
  view: ArticleView;
  act: DocActions;
  /** The panel open beside the article. */
  panel: SidePanel | null;
  onPanel: (p: SidePanel) => void;
  rerender?: MenuItem;
  children?: React.ReactNode;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const a = view.article;
  const failed = a.fetch_status === "failed" || a.extraction_status === "failed";
  const local = isLocal(a.original_url);
  const noted = useHasNote(view);
  const done = view.blocks.filter((b) => b.translation != null).length;
  const [retranslate, dialog] = useRetranslate(done, act.onRetranslate);
  const job = (type: string) => busy(view.jobs.find((j) => j.type === type));
  const readLabel = a.read_status === "read" ? t("reader.markUnread") : t("reader.markRead");
  const rendering = job("render");
  const reextract = useReextractProgress(a.id);
  const reextractPct = pdfProgressPercent(reextract.progress);
  return (
    <div className="docbar-r">
      {reextract.active && (
        <span className="tr-prog" role="status">
          <span>{formatPdfProgress(reextract.progress, t, "reader.reextracting")}</span>
          <span className={`prog${reextractPct === null ? " ind" : ""}`}>
            <b style={reextractPct === null ? undefined : { width: `${reextractPct}%` }} />
          </span>
        </span>
      )}
      <button
        className={`tb${a.favorite ? " on" : ""}`}
        onClick={act.onFavorite}
        aria-pressed={a.favorite}
        aria-label={keyTitle("favorite", t("browserView.favorite"))}
        title={keyTitle("favorite", t("browserView.favorite"))}
      >
        <Icon name="star" />
      </button>
      <button className="tb" onClick={act.onToggleRead} title={keyTitle("read", readLabel)} aria-label={keyTitle("read", readLabel)}>
        <Icon name="check" />
        <span className="lbl">{readLabel}</span>
      </button>
      <button className="tb" onClick={act.onAsk} title={t("reader.chatAbout")} aria-label={t("reader.ask")}>
        <Icon name="chat" />
        <span className="lbl">{t("reader.ask")}</span>
      </button>
      {!failed && (
        <button
          className={`tb qz-btn${panel === "quiz" ? " qz-open" : ""}`}
          onClick={() => onPanel("quiz")}
          aria-pressed={panel === "quiz"}
          aria-label={t("quizPanel.title")}
          title={t("reader.quizHint")}
        >
          <Icon name="quiz" />
          <span className="lbl">{t("quizPanel.title")}</span>
        </button>
      )}
      <button
        className={`tb qz-btn${panel === "note" ? " qz-open" : noted ? " on" : ""}`}
        onClick={() => onPanel("note")}
        aria-pressed={panel === "note"}
        aria-label={t("notePanel.title")}
        title={t("reader.noteHint")}
      >
        <Icon name="note" />
        <span className="lbl">{t("notePanel.title")}</span>
      </button>
      {children}
      <button
        className="tb"
        onClick={act.onFocusMode}
        aria-pressed={act.focusMode}
        aria-label={keyTitle("focus", t("reader.focus"))}
        title={keyTitle("focus", t("reader.focus"))}
      >
        <Icon name="focus" />
      </button>
      <Menu
        className="tb"
        label={t("reader.more2")}
        align="right"
        trigger={<Icon name="more" />}
        items={[
          {
            label: reextract.active ? t("reader.reextracting") : t("reader.reextractFrom", { x: savedAs(a) }),
            onSelect: act.onReextract,
            disabled: a.fetch_status !== "ok" || reextract.active,
          },
          ...(rerender
            ? [rerender]
            : local || a.pdf
              ? []
              : [{ label: rendering ? t("reader.rendering") : t("reader.render"), onSelect: act.onRender, disabled: rendering }]),
          { label: job("classify") ? t("reader.classifying") : t("reader.autoClassify"), onSelect: act.onClassify, disabled: job("classify") || failed },
          // Shown whenever there is a translation to redo, not only once the whole article is translated (G29).
          ...(done > 0
            ? [
                {
                  label: job("translate") ? t("reader.translatingEllipsis") : t("reader.retranslate"),
                  hint: t("reader.retranslateHint"),
                  onSelect: retranslate,
                  disabled: failed || job("translate"),
                },
              ]
            : []),
          {
            label: a.translate_manual ? t("reader.autoTranslateOn") : t("reader.autoTranslateOff"),
            hint: t("reader.autoTranslateHint"),
            onSelect: () => act.onTranslateManual(!a.translate_manual),
          },
          { label: view.summary ? t("reader.resummarize") : t("reader.summarize"), onSelect: act.onSummarize, disabled: failed || job("summarize") },
          "-",
          { label: t("articleMenu.copyUrl"), onSelect: act.onCopyUrl, disabled: local },
          { label: t("articleMenu.copyRef"), onSelect: act.onCopyRef },
          "-",
          { label: t("browserView.remove"), onSelect: act.onDelete, danger: true },
        ]}
      />
      {dialog}
    </div>
  );
}

function TranslationStatus({
  job,
  done,
  total,
  nothing,
  target,
  onTranslate,
  onRetranslate,
}: {
  job?: JobRow;
  done: number;
  total: number;
  nothing: ReturnType<typeof nothingToTranslate>;
  target: ArticleView["target_language"];
  onTranslate: () => void;
  onRetranslate: () => void;
}) {
  const t = useT();
  const keys = (
    <span className="keys">
      <ActionKey id="less" />
      <ActionKey id="more" />
      {t("reader.ratioHint")}
    </span>
  );
  const hint = <span className="hint-keys">{keys}</span>;
  if (job && busy(job)) {
    return (
      <span className="tr-prog" role="status">
        <span>
          {job.status === "running" ? t("reader.translating") : t("reader.waiting")} {t("reader.blockProgress", { done, total })}
        </span>
        <span className="prog">
          <b style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} />
        </span>
      </span>
    );
  }
  // No job yet, or it finished: some blocks may be translated already (a finished job, the Page view's cache).
  if (!job?.last_error) {
    if (done >= total) {
      if (nothing) {
        return (
          <span className="muted" role="status">
            {t(nothing)}
          </span>
        );
      }
      return done === 0 ? (
        hint
      ) : (
        <>
          <span className="hint-keys">
            {keys}
            <span className="keys"> · </span>
            {t("reader.translatedCount", { done, total })}
          </span>
          <button className="btn sm" onClick={onRetranslate} title={t("reader.retranslateHint")}>
            {t("reader.retranslate")}
          </button>
        </>
      );
    }
    return (
      <>
        <span className="hint-keys">
          {keys}
          {done > 0 && (
            <>
              <span className="keys"> · </span>
              {t("reader.translatedCount", { done, total })}
            </>
          )}
        </span>
        <button className="tb" onClick={onTranslate} title={t(target === "en" ? "reader.translateIntoEn" : "reader.translateIntoJa")}>
          <Icon name="translate" />
          {done > 0 ? t("reader.translateRest") : t("reader.translate")}
        </button>
      </>
    );
  }
  const retryAt =
    job.status === "pending" && job.next_run_at ? new Date(job.next_run_at).toLocaleTimeString(locale(t.lang), { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <>
      <span className="error-text" title={t.msg(job.last_error)}>
        {done} / {total}
        {t("reader.failedSuffix")}
      </span>
      {retryAt && <span className="muted">{t("reader.autoRetry", { retryAt })}</span>}
      <button className="btn sm" onClick={onTranslate}>
        {t("common.retry")}
      </button>
    </>
  );
}

/** Genre chip that edits in place: pick or type one (pinned against auto runs), or let the LLM choose. */
function GenreChip({
  genre,
  classifying,
  onGenre,
  onClassify,
}: {
  genre: string | null;
  classifying: boolean;
  onGenre: (name: string) => void;
  onClassify: () => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(genre ?? "");
  const [genres, setGenres] = useState<string[]>([]);
  const [prevGenre, setPrevGenre] = useState(genre);
  if (prevGenre !== genre) {
    setPrevGenre(genre);
    setValue(genre ?? "");
  }
  const edit = () => {
    setEditing(true);
    api
      .listGenres()
      .then((g) => setGenres(g.map((x) => x.name)))
      .catch(() => {});
  };
  const commit = () => {
    setEditing(false);
    if (value.trim() !== (genre ?? "")) {
      onGenre(value.trim());
    }
  };
  if (!editing) {
    return (
      <button className="chip" onClick={edit} title={t("reader.changeGenre")}>
        <span className="sw" style={{ background: genreSwatch(genre) }} />
        {genre ?? t("common.unclassified")}
      </button>
    );
  }
  return (
    <form
      className="chip-edit"
      onSubmit={(e) => {
        e.preventDefault();
        commit();
      }}
    >
      <input
        className="input sm"
        list="genre-options"
        value={value}
        autoFocus
        aria-label={t("common.genre")}
        placeholder={t("common.unclassified")}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setValue(genre ?? "");
            setEditing(false);
          }
        }}
      />
      <datalist id="genre-options">
        {genres.map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>
      <button
        type="button"
        className="btn sm"
        disabled={classifying}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setEditing(false);
          onClassify();
        }}
      >
        {t("reader.autoClassify")}
      </button>
    </form>
  );
}

function TagAdder({ onAdd }: { onAdd: (name: string) => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  if (!editing) {
    return (
      <button className="chip dashed" onClick={() => setEditing(true)} aria-label={t("reader.addTag")}>
        {t("reader.addTagButton")}
      </button>
    );
  }
  const close = () => {
    setValue("");
    setEditing(false);
  };
  return (
    <form
      className="chip-edit"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) {
          onAdd(value.trim());
        }
        setValue("");
      }}
    >
      <input
        className="input sm mono"
        value={value}
        autoFocus
        aria-label={t("reader.tagToAdd")}
        placeholder={t("reader.tagPlaceholder")}
        onChange={(e) => setValue(e.target.value)}
        onBlur={close}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
    </form>
  );
}

/** A sentence or key point of a summary: the numbers the article lacks marked, then a button to each block it cites. */
function SummaryText({ item, cites, view, onSource }: { item: SummaryItem; cites: Map<number, number>; view: ArticleView; onSource: (block: number) => void }) {
  const t = useT();
  return (
    <>
      {markNumbers(item).map((p, i) =>
        p.mark ? (
          <mark key={i} className="unverified" title={t("reader.summaryUnverified")}>
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
      {item.block_ids
        .filter((id) => cites.has(id))
        .map((id) => (
          <button
            key={id}
            className="cite"
            onClick={() => onSource(id)}
            title={view.blocks.find((b) => b.id === id)?.text.slice(0, 200)}
            aria-label={t("reader.summaryCite", { n: cites.get(id)! })}
          >
            {cites.get(id)}
          </button>
        ))}
    </>
  );
}

/**
 * The summary row, opened to the full text on a click or the summary shortcut (`request` grows), closed at first
 * unless `initialOpen` (the Page view's strip shown by the shortcut, the Reader opened at a summary's source).
 * `onSource` shows a block the summary cites.
 */
export function Summary({
  view,
  onSummarize,
  onSource,
  request,
  initialOpen,
}: {
  view: ArticleView;
  onSummarize: () => void;
  onSource: (block: number) => void;
  request?: number;
  initialOpen?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(initialOpen === true);
  // Only a request made while mounted: the Reader remounts per article, and other tabs see it drop to 0.
  const seen = useRef(request ?? 0);
  useEffect(() => {
    if ((request ?? 0) > seen.current) {
      setOpen((o) => !o);
    }
    seen.current = request ?? 0;
  }, [request]);
  const job = view.jobs.find((j) => j.type === "summarize");
  const running = busy(job);
  const failed = job && job.last_error && !running && job.status !== "succeeded";
  const s = view.summary;
  const first =
    s?.text
      .split("\n")
      .map((l) => l.replace(/^\s*[-・*]\s*/, "").trim())
      .find(Boolean) ?? "";
  const items = s?.items;
  const cites = items ? citeNumbers(items, view.blocks) : new Map<number, number>();
  const unverified = items ? unverifiedNumbers(items) : [];
  return (
    <section className="summary" aria-label={t("reader.summary")}>
      {s ? (
        <button className="summary-row" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <span className="cap">{t("reader.summary")}</span>
          <span className="first">{open ? "" : first}</span>
          <Icon name={open ? "up" : "down"} />
        </button>
      ) : (
        <div className="summary-row">
          <span className="cap">{t("reader.summary")}</span>
          {running ? (
            <span className="muted">{t("reader.summarizing")}</span>
          ) : (
            <button className="tb" onClick={onSummarize}>
              {t("reader.summarize")}
            </button>
          )}
        </div>
      )}
      {s && open && (
        <div className="summary-body">
          {items ? (
            <>
              <p>
                {items.summary.map((item, i) => (
                  <Fragment key={i}>
                    {gapAfter(items.summary[i - 1]?.text)}
                    <SummaryText item={item} cites={cites} view={view} onSource={onSource} />
                  </Fragment>
                ))}
              </p>
              {items.key_points.length > 0 && (
                <ul className="summary-points">
                  {items.key_points.map((item, i) => (
                    <li key={i}>
                      <SummaryText item={item} cites={cites} view={view} onSource={onSource} />
                    </li>
                  ))}
                </ul>
              )}
              {unverified.length > 0 && (
                <p className="summary-unverified">{t("reader.summaryUnverifiedList", { numbers: unverified.join(t("reader.summaryNumberSeparator")) })}</p>
              )}
            </>
          ) : (
            <p>{s.text}</p>
          )}
          <div className="summary-meta">
            <span>{t("reader.generated", { date: new Date(s.created_at).toLocaleDateString(locale(t.lang), { month: "2-digit", day: "2-digit" }) })}</span>
            {running ? (
              <span>{t("quizPanel.regenerating")}</span>
            ) : (
              <button className="tb" onClick={onSummarize}>
                {t("quizPanel.regenerate")}
              </button>
            )}
          </div>
        </div>
      )}
      {s?.stale && <div className="summary-note muted">{t("reader.summaryStale")}</div>}
      {failed && (
        <div className="summary-note error-text" title={t.msg(job.last_error)}>
          {t("reader.summaryFailed", { last_error: t.msg(job.last_error) })}
        </div>
      )}
    </section>
  );
}

export function Reader({
  tabId,
  view,
  act,
  focus,
  matches,
  mode,
  percent,
  onLang,
  onPage,
  onLink,
  onRetry,
  onTranslate,
  onTag,
  onGenre,
  onDifficulty,
  onRelevance,
  saveWordSeq,
  onVocabChanged,
  groups,
  onGroup,
  onCreateGroup,
  groupRequest,
  summaryRequest,
}: {
  /** Whose place this Reader keeps across a remount. */
  tabId: number;
  view: ArticleView;
  act: DocActions;
  focus?: Focus;
  /** Search hits in this article: `i` of `n` is the focused one. */
  matches?: { i: number; n: number; onStep: (d: 1 | -1) => void };
  mode: LanguageMode;
  percent: number;
  onLang: (m: LanguageMode, p: number) => void;
  onPage: () => void;
  /** `newTab`: Ctrl / middle click. */
  onLink: (href: string, newTab: boolean) => void;
  onRetry: () => void;
  onTranslate: () => void;
  onTag: (name: string, add: boolean) => void;
  onGenre: (name: string) => void;
  onDifficulty: (level: number | null) => void;
  onRelevance: (score: number | null) => void;
  /** Bumped by the 単語を登録 shortcut: saves the word selected in this article, if any. */
  saveWordSeq: number;
  /** A word was saved. */
  onVocabChanged: () => void;
  /** Every group, for the article's group chips and picker. */
  groups: GroupRow[];
  onGroup: (id: number, add: boolean) => void;
  onCreateGroup: (name: string) => Promise<number>;
  /** Opens the group picker when it grows (palette). */
  groupRequest: number;
  /** Grows when the summary shortcut asks this tab to open or close its summary. */
  summaryRequest: number;
}) {
  const t = useT();
  const { article: a, blocks } = view;
  // Per-sentence click overrides on top of the mode (`${block id}:${piece}`); App remounts Reader per article.
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  /** The sentence whose other language is shown under its block. */
  const [pop, setPop] = useState<{ block: number; piece: number } | null>(null);
  const [panel, togglePanel, closePanel] = useSidePanel(a.id);
  const timers = useRef({ show: 0, hide: 0, cap: 0, pick: 0 });
  const blocksEl = useRef<HTMLDivElement>(null);
  /** What was selected as the press that is held began, and none where it may select the same again: on the text, or the answer, it is of. */
  const pressed = useRef<Range | null>(null);
  /** The bar over the selection: what to ask about the passage, 単語を登録 for a word, then what came of that. */
  const [cap, setCap] = useState<{
    passage?: Passage;
    /** What エージェント用にコピー copies: only for a passage of the article's blocks. */
    agentRef?: string;
    capture?: VocabCapture;
    x: number;
    y: number;
    status?: string;
    error?: string;
  } | null>(null);
  /** The passage an agent's `current` gets: the bar closes on a scroll or after a copy while the text stays selected. */
  const [picked, setPicked] = useState<ScreenPassage | null>(null);
  const [opened, setOpened] = useState<Opened>({ pinned: null, on: [] });
  const onAsk = (ask: number) => setOpened((o) => ({ ...o, on: [...o.on, ask] }));
  const failed = a.fetch_status === "failed" || a.extraction_status === "failed";
  const markers = listMarkers(blocks);
  const pieces = new Map(blocks.map((b) => [b.id, blockPieces(b)]));
  const selected = translatedSentences(
    blocks.map((b) => ({ id: b.id, text: b.text, pieces: pieces.get(b.id)! })),
    mode,
    translatedShare(percent, view.target_language, t.lang),
    a.original_url,
  );
  const { done, total } = translationProgress(blocks, view.target_language);
  const nothing = nothingToTranslate(blocks, view.target_language);
  const job = view.jobs.find((j) => j.type === "translate");
  const translating = busy(job);
  const images = view.jobs.find((j) => j.type === "images");
  const imagesJob = images && `${images.status}:${images.attempt_count}`;
  const classify = view.jobs.find((j) => j.type === "classify");
  const classifying = busy(classify);
  const rendering = busy(view.jobs.find((j) => j.type === "render"));
  const reextract = useReextractProgress(a.id);
  const chars = blocks.reduce((n, b) => n + b.text.length, 0);

  const focusBlock = focus?.block;
  useLayoutEffect(() => {
    if (focusBlock != null) {
      // Scoped to this Reader: the same article may be open in another pane.
      blocksEl.current?.querySelector(`#b-${focusBlock}`)?.scrollIntoView({ block: "center" });
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- scroll once per focus request (seq), and again when the blocks arrive
  }, [focusBlock, focus?.seq, blocks.length]);
  // After the effect above: a kept place wins over a request the reader has moved on from.
  const scrollEl = useReadingPlace(tabId, a.id, focus?.seq, blocks);
  const pin = useRef<HTMLDivElement>(null);

  const shows = (id: number, i: number) => selected.has(`${id}:${i}`) !== flipped.has(`${id}:${i}`);
  /** Whether any sentence of the block shows its translation (its marker, and what flipping the block does). */
  const blockShows = (b: Block) => pieces.get(b.id)!.some((p, i) => p.translation != null && shows(b.id, i));

  /** The word selected in one prose block of this article, as shown (original or translation), and where to put the button. */
  function selectionCapture(): { capture: VocabCapture; x: number; y: number } | null {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !isWord(sel.toString())) {
      return null;
    }
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(".blk");
    const block = el && blocksEl.current?.contains(el) ? blocks.find((b) => el.id === `b-${b.id}`) : undefined;
    if (!el || !block || !TRANSLATABLE.has(block.kind)) {
      return null;
    }
    const before = document.createRange();
    before.setStart(el, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const c = captureIn(
      shownText(block.text, pieces.get(block.id)!, (j) => shows(block.id, j)),
      sel.toString(),
      before.toString().length,
    );
    if (!c) {
      return null;
    }
    const r = range.getBoundingClientRect();
    return {
      capture: { ...c, article_id: a.id, block_id: block.id, url: isLocal(a.original_url) ? null : a.original_url },
      x: midIn(r, scrollEl.current?.getBoundingClientRect()),
      y: r.bottom,
    };
  }

  /** The passage selected in this article's blocks, by the block it starts in, and where to put the bar. */
  function selectionPassage() {
    const sel = window.getSelection();
    const root = blocksEl.current;
    const view = scrollEl.current;
    if (!sel || sel.isCollapsed || !root || !view) {
      return null;
    }
    root.toggleAttribute("data-quoting", true);
    const quote = sel.toString().trim();
    root.toggleAttribute("data-quoting", false);
    if (!quote) {
      return null;
    }
    const range = sel.getRangeAt(0);
    const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const blk = start?.closest(".blk");
    // A block's tooltip is its last child: from there on the passage is the next block's.
    const el = start?.closest(".pop") ? blk?.nextElementSibling : blk;
    const block = el && root.contains(el) ? blocks.find((b) => el.id === `b-${b.id}`) : undefined;
    // Text after the article in the selection (Ctrl+Shift+End) is none of the passage. A triple click on the
    // last paragraph ends there too, before any text.
    const beyond = document.createRange();
    beyond.setStartAfter(root);
    beyond.setEnd(range.endContainer, range.endOffset);
    if (!el || !block || beyond.toString().trim()) {
      return null;
    }
    // The blocks the selection takes text from: a drag from the blank after a line starts at that block's end, and a
    // triple click ends at the start of the next one.
    const taken: Block[] = [];
    for (const b of blocks.slice(blocks.indexOf(block))) {
      const el = root.querySelector(`#b-${b.id}`);
      if (!el || !range.intersectsNode(el)) {
        break;
      }
      const part = document.createRange();
      part.selectNodeContents(el);
      if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
        part.setStart(range.startContainer, range.startOffset);
      }
      if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
        part.setEnd(range.endContainer, range.endOffset);
      }
      // Not a tooltip's text, which the passage leaves out too: an open one hangs below the block's last line.
      const text = part.cloneContents();
      text.querySelectorAll(".pop").forEach((p) => p.remove());
      if (text.textContent.trim()) {
        taken.push(b);
      }
    }
    const [first, last] = [taken[0] ?? block, taken.at(-1) ?? block];
    return {
      passage: { blockId: block.id, parent: null, origin: "text" as const, quote, ...contextOf(range, el) },
      agentRef: articleRef(a.id, [first.id, last.id]),
      ...barAt(range, view),
    };
  }

  /** The passage selected in one answer of a sticky, and where to put the bar. */
  function answerPassage() {
    const range = selectedRange();
    const view = scrollEl.current;
    if (!range || !view) {
      return null;
    }
    const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const answer = start?.closest<HTMLElement>(".sticky .answer");
    if (!answer || !view.contains(answer)) {
      return null;
    }
    const quote = textIn(range);
    // A drag past the last line ends below the answer, where there may be no text.
    const beyond = document.createRange();
    beyond.setStartAfter(answer);
    beyond.setEnd(range.endContainer, range.endOffset);
    if (!quote || textIn(beyond)) {
      return null;
    }
    const block = answer.closest<HTMLElement>(".sticky")!.dataset.block;
    return {
      passage: {
        blockId: block ? Number(block) : null,
        parent: Number(answer.dataset.message),
        origin: "answer" as const,
        quote,
        ...contextOf(range, answer),
      },
      ...barAt(range, view),
    };
  }

  /** The word of a 用語 sticky on a prose block, in its sentence as shown, or else as written, with what the sticky says. */
  function stickyWord(s: Sticky): VocabCapture | null {
    const block = blocks.find((b) => b.id === s.block_id);
    if (s.kind !== "term" || s.origin === "answer" || !block || !TRANSLATABLE.has(block.kind) || !isWord(s.quote)) {
      return null;
    }
    const shown = shownText(block.text, pieces.get(block.id)!, (j) => shows(block.id, j));
    const find = (text: string) => wordIn(text, s.quote, { prefix: s.quote_prefix, suffix: s.quote_suffix });
    const c = find(shown) ?? find(block.text);
    return c && { ...c, article_id: a.id, block_id: block.id, url: isLocal(a.original_url) ? null : a.original_url, explanation: explanationOf(s) };
  }

  async function saveWord(c: { capture: VocabCapture; x: number; y: number }) {
    clearTimeout(timers.current.cap);
    await api
      .vocabAdd(c.capture)
      .then((r) => {
        setCap({ ...c, status: t(r.new ? "vocab.saved" : "vocab.added", { word: c.capture.surface }) });
        onVocabChanged();
      })
      .catch((e: unknown) => setCap({ ...c, error: String(e) }));
    timers.current.cap = window.setTimeout(() => setCap(null), 2000);
  }

  async function copyRef(c: NonNullable<typeof cap>, ref: string) {
    clearTimeout(timers.current.cap);
    await navigator.clipboard
      .writeText(ref)
      .then(() => setCap({ ...c, status: t("reader.refCopied") }))
      .catch((e: unknown) => setCap({ ...c, error: String(e) }));
    timers.current.cap = window.setTimeout(() => setCap(null), 2000);
  }

  const offerBar = () => {
    clearTimeout(timers.current.cap);
    const word = selectionCapture();
    const selected = selectionPassage() ?? answerPassage();
    // A word of a tooltip is no passage, but one to save.
    setCap(selected ? { ...selected, capture: word?.capture } : word);
  };
  /** On a sticky or its dialog, whose events come to the scroller too. */
  const onSticky = (e: React.SyntheticEvent) => {
    const at = e.target as Element;
    return !!at.closest(".stickies") || !e.currentTarget.contains(at);
  };
  const onText = (e: React.SyntheticEvent) => !!blocksEl.current?.contains(e.target as Element);
  const onAnswer = (e: React.SyntheticEvent) => !!(e.target as Element).closest(".sticky .answer") && !(e.target as Element).closest("button");
  function ask(kind: StickyKind, passage: Passage) {
    setCap(null);
    window.getSelection()?.removeAllRanges();
    const key = openAsk(a.id, { ...passage, kind });
    if (passage.origin === "text") {
      setOpened({ pinned: key, on: [] });
    } else {
      onAsk(key);
    }
  }
  const pick = useEffectEvent(() => {
    const p = selectionPassage();
    setPicked(p ? { ref: p.agentRef, text: p.passage.quote } : null);
  });
  useEffect(() => {
    const changed = () => {
      if (window.getSelection()?.isCollapsed) {
        setCap((c) => (c?.status || c?.error ? c : null));
      }
      // From the selection, not the bar: keys (visual mode, n) change it with no bar, and a drag changes it on every move.
      clearTimeout(timers.current.pick);
      timers.current.pick = window.setTimeout(pick, 150);
    };
    document.addEventListener("selectionchange", changed);
    const t = timers.current;
    return () => {
      document.removeEventListener("selectionchange", changed);
      clearTimeout(t.cap);
      clearTimeout(t.pick);
    };
  }, []);
  const onSaveWordKey = useEffectEvent(() => {
    const c = selectionCapture();
    if (c) {
      void saveWord(c);
    }
  });
  useEffect(() => {
    if (saveWordSeq) {
      onSaveWordKey();
    }
  }, [saveWordSeq]);

  function setLang(m: LanguageMode, p: number) {
    onLang(m, p);
    setFlipped(new Set());
  }

  /** Flips sentences of a block: one (its tooltip), or all of them to the other language (the marker, Enter). */
  function flip(b: Block, piece?: number) {
    setPop(null);
    const to = !blockShows(b);
    const keys = pieces
      .get(b.id)!
      .flatMap((p, i) => (p.translation != null && (piece === undefined ? shows(b.id, i) !== to : i === piece) ? [`${b.id}:${i}`] : []));
    setFlipped((s) => {
      const n = new Set(s);
      for (const k of keys) {
        if (!n.delete(k)) {
          n.add(k);
        }
      }
      return n;
    });
  }

  // Hovering a sentence shows its other language; clicking that flips the sentence.
  function hover(block: number, piece: number) {
    clearTimeout(timers.current.show);
    clearTimeout(timers.current.hide);
    timers.current.show = window.setTimeout(() => setPop({ block, piece }), 300);
  }
  function leave() {
    clearTimeout(timers.current.show);
    timers.current.hide = window.setTimeout(() => setPop(null), 150);
  }
  const keepPop = () => clearTimeout(timers.current.hide);
  // flip reads this render's flips; through a ref its identity stays put, so flipping one block re-renders only the blocks it changes.
  const flipRef = useLatest(flip);
  const onFlip = (b: Block, piece?: number) => flipRef.current(b, piece);

  const [retranslate, retranslateDialog] = useRetranslate(done, act.onRetranslate);

  const renderBtn = (pri: boolean) => (
    <button className={`btn${pri ? " pri" : ""}`} onClick={act.onRender} disabled={rendering} title={t("reader.renderHint")}>
      {rendering ? t("reader.rendering") : t("reader.render")}
    </button>
  );
  const fetched = a.fetch_status === "ok";
  const local = isLocal(a.original_url);
  const passage = cap?.passage;
  const capture = cap?.capture;
  const agentRef = cap?.agentRef;
  useEffect(() => {
    selectPassage(tabId, picked);
    return () => selectPassage(tabId, null);
  }, [tabId, picked]);
  // Characters as the backend counts them, not UTF-16 units.
  const passageTooLong = !!passage && Array.from(passage.quote).length > MAX_QUOTE;

  return (
    <div className="doc">
      <div className="docbar">
        <ViewSeg page={false} onReader={() => {}} onPage={onPage} pageDisabled={local && !a.pdf} />
        <div className="vsep" />
        {!failed && <LangSeg mode={mode} percent={percent} onChange={setLang} />}
        {!failed && (
          <TranslationStatus
            job={job}
            done={done}
            total={total}
            nothing={nothing}
            target={view.target_language}
            onTranslate={onTranslate}
            onRetranslate={retranslate}
          />
        )}
        {matches && (
          <span className="matches">
            {t("reader.match", { x: matches.i + 1, n: matches.n })}
            <button className="chip" onClick={() => matches.onStep(-1)} aria-label={t("reader.prevMatch")} disabled={matches.i <= 0}>
              ↑
            </button>
            <button className="chip" onClick={() => matches.onStep(1)} aria-label={t("reader.nextMatch")} disabled={matches.i >= matches.n - 1}>
              ↓
            </button>
          </span>
        )}
        <ArticleTools view={view} act={act} panel={panel} onPanel={togglePanel} />
      </div>
      <div ref={pin} />
      {/* Above the scroller, so a citation's block and the summary are in view together. */}
      {!failed && (
        <div className="summary-strip">
          <Summary
            view={view}
            onSummarize={act.onSummarize}
            onSource={(b) => act.onFocusBlock(b, "summary")}
            request={summaryRequest}
            initialOpen={focus?.summary}
          />
        </div>
      )}

      <div className="doc-body">
        <div
          className="doc-scroll"
          ref={scrollEl}
          tabIndex={-1}
          data-pane-target
          onScroll={cap && !cap.status ? () => setCap(null) : undefined}
          onPointerDown={(e) => {
            pressed.current = onText(e) || (onAnswer(e) && answerPassage()) ? null : selectedRange();
            if (onSticky(e)) {
              setCap(null);
            }
          }}
          // Not on the blocks alone: a drag over a passage often starts or ends in the margin. But a press on the scrollbar
          // or a sticky leaves the selection, and no bar.
          onMouseUp={() => {
            const now = selectedRange();
            if (!pressed.current || !now || !sameRange(pressed.current, now)) {
              offerBar();
            }
            pressed.current = now;
          }}
          // Nor here: the text of a block that cannot take the focus leaves it to the scroller. Visual mode, which takes no
          // Shift, goes on from a passage that has the bar.
          onKeyUp={(e) => (e.shiftKey || (passage && !cap.status && !cap.error)) && !onSticky(e) && offerBar()}
        >
          <article className="reader">
            <div className="art-meta">
              {a.feed_title && <span className="src">{a.feed_title}</span>}
              <span className="with-ico">
                <Favicon domain={a.domain} feed={a.feed_id} />
                {a.site_name && a.site_name !== a.feed_title ? `${a.site_name} · ` : ""}
                {siteOf(a, t)}
              </span>
              {a.author && (
                <>
                  <span>·</span>
                  <span>{a.author}</span>
                </>
              )}
              {a.published_at && (
                <>
                  <span>·</span>
                  <span>{a.published_at.slice(0, 10)}</span>
                </>
              )}
            </div>
            <h1 className="prose art-title">{a.title ?? a.original_url}</h1>
            <div className="art-chips">
              {!failed && <GenreChip genre={a.genre} classifying={classifying} onGenre={onGenre} onClassify={act.onClassify} />}
              {a.tags.map((tag) => (
                <span key={tag} className="chip mono">
                  {tag}
                  <button className="x" onClick={() => onTag(tag, false)} aria-label={t("reader.removeTag", { tag })}>
                    <Icon name="x" size="sm" />
                  </button>
                </span>
              ))}
              <TagAdder onAdd={(tag) => onTag(tag, true)} />
              <GroupChips groups={groups} ids={a.groups} onToggle={onGroup} onCreate={onCreateGroup} request={groupRequest} pin={pin} />
              {!failed && (
                <label className="chip sel-chip" title={t("reader.difficultyHint")}>
                  <Dif d={a.difficulty} />
                  {t(DIFFICULTY_LABELS[(a.difficulty ?? 0) - 1] ?? "common.difficulty")}
                  <select
                    value={a.difficulty ?? ""}
                    aria-label={t("common.difficulty")}
                    onChange={(e) => onDifficulty(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">{t("library.difficultyNone")}</option>
                    {DIFFICULTY_LABELS.map((l, i) => (
                      <option key={l} value={i + 1}>
                        {i + 1} {t(l)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!failed && (
                <label className="chip sel-chip" title={t("reader.relevanceHint")}>
                  {t("reader.relevance", { score: a.relevance ?? "–" })}
                  {a.relevance_manual && ` · ${t("reader.manual")}`}
                  <select
                    value={a.relevance_manual ? (a.relevance ?? "") : ""}
                    aria-label={t("common.relevance")}
                    onChange={(e) => onRelevance(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">{t("reader.relevanceAuto", { x: a.relevance_ai ?? t("library.relevanceNone") })}</option>
                    {RELEVANCE_LABELS.map((l, i) => (
                      <option key={l} value={i + 1}>
                        {i + 1} {t(l)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!failed && (
                <span className="chip-cap">
                  {classifying ? t("reader.classifying") : a.genre_manual || a.difficulty_manual ? t("reader.manual") : t("reader.auto")}
                  {classify?.last_error && !classifying && classify.status !== "succeeded" && (
                    <span className="error-text" title={t.msg(classify.last_error)}>
                      {t("reader.classifyFailed", { last_error: t.msg(classify.last_error) })}
                    </span>
                  )}
                </span>
              )}
            </div>

            {a.relevance_reason && (
              <p className="art-relevance">
                <span className="imp-score">{t("reader.relevanceAi", { score: a.relevance_ai ?? "–" })}</span>
                {a.relevance_reason}
                {a.relevance_stale && <span className="muted">{t("reader.relevanceStale")}</span>}
              </p>
            )}

            {failed && (
              <div className="promoted">
                <div className="note err col">
                  <span className="strong">{a.fetch_status === "failed" ? t("reader.fetchFailed") : t("reader.extractFailed")}</span>
                  <span>
                    {a.last_error && t.msg(a.last_error)}
                    {fetched && t("reader.fetchedOk", { x: savedAs(a) })}
                    {a.pdf && t("reader.imageOnlyPdf")}
                  </span>
                </div>
                <div className="btn-row">
                  {!local && !a.pdf && renderBtn(true)}
                  {fetched && (
                    <button className="btn" onClick={act.onReextract} disabled={reextract.active} title={t("reader.reextractHint", { x: savedAs(a) })}>
                      {reextract.active ? formatPdfProgress(reextract.progress, t, "reader.reextracting") : t("reader.reextractOffline")}
                    </button>
                  )}
                  {!local && (
                    <button className="btn" onClick={onRetry}>
                      {t("common.retry")}
                    </button>
                  )}
                  {!local && (
                    <button className="btn" onClick={onPage}>
                      {t("reader.openInPage")}
                    </button>
                  )}
                </div>
              </div>
            )}
            {a.fetch_status === "pending" && blocks.length === 0 && (
              <div className="note info thin" role="status">
                {t("reader.fetching")}
              </div>
            )}
            {a.from_feed && (
              <div className="note warn center thin">
                <span className="grow">
                  {t("reader.fromFeed")}
                  {a.last_error ? t("reader.fromFeedError", { last_error: t.msg(a.last_error) }) : t("reader.fromFeedEmpty")}
                </span>
                <button className="btn" onClick={onRetry} title={t("reader.refetchHint")}>
                  {t("common.retry")}
                </button>
                {renderBtn(false)}
              </div>
            )}
            {a.thin && (
              <div className="note warn center thin">
                <span className="grow">
                  {t("reader.thin", { n: chars })}
                  {a.last_error && t("reader.thinError", { last_error: t.msg(a.last_error) })}
                </span>
                {renderBtn(false)}
              </div>
            )}
            {!failed && job?.last_error && !translating && done < total && (
              <div className="note err">
                <Icon name="alert" />
                <span>{t("reader.translateFailed", { last_error: t.msg(job.last_error), done, x: total - done })}</span>
              </div>
            )}

            <OpenLink.Provider value={onLink}>
              <div className="prose blocks" ref={blocksEl}>
                {blocks.map((b, i) => (
                  <ReaderBlock
                    key={b.id}
                    b={b}
                    pieces={pieces.get(b.id)!}
                    shownKey={pieces
                      .get(b.id)!
                      .map((_, j) => (shows(b.id, j) ? "1" : "0"))
                      .join("")}
                    popPiece={pop?.block === b.id ? pop.piece : null}
                    pending={b.translation == null && translating && TRANSLATABLE.has(b.kind)}
                    focused={focus?.block === b.id ? focus : undefined}
                    marker={markers[i]}
                    imagesJob={imagesJob}
                    onFlip={onFlip}
                    onHover={hover}
                    onLeave={leave}
                    onKeepPop={keepPop}
                  />
                ))}
              </div>
            </OpenLink.Provider>
          </article>
          <StickyColumn
            article={a.id}
            blocks={blocks}
            opened={opened}
            onOpen={onAsk}
            onSource={(b) => act.onFocusBlock(b, "sticky")}
            onNote={(text) => addToNote(view, text)}
            wordOf={stickyWord}
            onWord={(word) =>
              api.vocabAdd(word).then((r) => {
                onVocabChanged();
                return r;
              })
            }
          />
        </div>
        {panel === "quiz" && <QuizPanel view={view} onSource={(b) => act.onFocusBlock(b, "quiz")} onReviewChanged={act.onReviewChanged} onClose={closePanel} />}
        {panel === "note" && <NotePanel key={a.id} view={view} onClose={closePanel} />}
      </div>
      {cap &&
        createPortal(
          <div className="vw-cap" style={{ left: cap.x, top: cap.y }} role={cap.status || cap.error ? "status" : undefined}>
            {cap.status ? (
              <span className="msg">{cap.status}</span>
            ) : cap.error ? (
              <span className="msg error-text">{t.msg(cap.error)}</span>
            ) : (
              <>
                {passage &&
                  STICKY_KINDS.map((kind) => (
                    <button
                      key={kind}
                      className="btn sm"
                      disabled={passageTooLong}
                      title={passageTooLong ? t("be.stickies.badQuote", { max: MAX_QUOTE }) : undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => ask(kind, passage)}
                    >
                      {t(`stickies.${kind}`)}
                    </button>
                  ))}
                {agentRef && (
                  // An icon, not a label: the bar is kept in the window for a width of 380px, which the asks and 単語を登録 fill.
                  <button
                    className="btn sm"
                    aria-label={t("articleMenu.copyRef")}
                    title={t("articleMenu.copyRef")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void copyRef(cap, agentRef)}
                  >
                    <Icon name="copy" size="sm" />
                  </button>
                )}
                {capture && (
                  <button className="btn sm pri" onMouseDown={(e) => e.preventDefault()} onClick={() => void saveWord({ ...cap, capture })}>
                    {t("vocab.save")}
                    <ActionKey id="saveWord" />
                  </button>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
      {retranslateDialog}
    </div>
  );
}
