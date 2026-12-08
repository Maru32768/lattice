import { memo, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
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
  type StudySiteRow,
  type UserDocHit,
  type VocabCapture,
} from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import { translatedShare } from "../overlay/logic";
import {
  type LanguageMode,
  type Piece,
  TRANSLATABLE,
  blockPieces,
  flipCandidate,
  nothingToTranslate,
  translatedSentences,
  translationProgress,
  useSmartMix,
} from "./mixed";
import { Menu, type MenuItem } from "../ui/Popover";
import { ActionKey, Icon, Kbd, useKeyTitle } from "../ui/Icon";
import { Favicon } from "../ui/Favicon";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { useCompanion, type CompanionSnapshot, type CompanionTab } from "./sidePanel";
import { CompanionPanel, InfoPane, SummaryPane, TldrCard, busy } from "./CompanionPanel";
import { TypographyButton } from "./TypographyPopover";
import { NotePanel, addToNote, useHasNote } from "./NotePanel";
import { StickyColumn, type Opened } from "./StickyColumn";
import { contextOf } from "./passage";
import { MAX_QUOTE, STICKY_KINDS, explanationOf, type Passage } from "./stickies";
import { openAsk } from "./useStickies";
import { useReadingPlace } from "./useReadingPlace";
import { EncounterCard, LearnPane, useLearning } from "./LearnPane";
import { firstRange, rangeAt, setMarks, type EncounterGroup } from "./encounterMarks";
import { articleRef } from "../lib/articleRef";
import { selectPassage } from "../app/useScreen";
import { useLatest } from "../lib/useLatest";
import { formatPdfProgress, pdfProgressPercent, useReextractProgress } from "../lib/pdfProgress";
import { anyForm, captureIn, formsOf, isWord, wordIn, wordMarks } from "../vocab/vocab";
import { useVocabMarks } from "../vocab/useVocabMarks";
import { useCommitMutation } from "../queries/provider";
import { EMPTY_VOCAB, vocabListQueryOptions } from "../queries/vocab";
import { locale, useT } from "../i18n";
import "../vocab/vocab.css";
import { BlockView, ImageFallback, OpenLink, Sentences, WordMarksContext, listMarkers, shownText } from "./BlockView";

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
  bilingual,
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
  /** 対訳: a translated block shows its original and its translation together, and does not flip. */
  bilingual: boolean;
  onFlip: (b: Block, piece?: number) => void;
  onHover: (block: number, piece: number) => void;
  onLeave: () => void;
  onKeepPop: () => void;
}) {
  const t = useT();
  const shown = (j: number) => shownKey[j] === "1";
  const pair = bilingual && b.translation != null;
  const has = b.translation != null && !pair;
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
      {pair ? (
        <div className="bi">
          <BlockView
            block={b}
            marker={marker}
            image={null}
            body={<Sentences block={b} pieces={ps} shown={() => false} ts={focused?.terms} sentence={() => ({})} />}
          />
          <div className="bi-tr">
            <BlockView
              block={b}
              marker={marker}
              image={null}
              body={<Sentences block={b} pieces={ps} shown={() => true} ts={focused?.terms} sentence={() => ({})} />}
            />
          </div>
        </div>
      ) : (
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
      )}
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

/** 原文 / 混在 NN% / − / + / (対訳) / 訳文, shared by Reader and Page; 混在 adds its ratio slider and Smart Mix. */
export function LangSeg({
  mode,
  percent,
  onChange,
  label,
  bilingual,
}: {
  mode: LanguageMode;
  percent: number;
  onChange: (m: LanguageMode, p: number) => void;
  label?: string;
  /** Offers 対訳 (the Reader; a page is translated in place). */
  bilingual?: boolean;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const [smart, setSmart] = useSmartMix();
  const step = (d: number) => onChange("mixed", Math.max(0, Math.min(100, percent + d)));
  return (
    <>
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
        {bilingual && (
          <button className={mode === "bilingual" ? "on" : ""} aria-pressed={mode === "bilingual"} onClick={() => onChange("bilingual", percent)}>
            {t("reader.bilingual")}
          </button>
        )}
        <button className={mode === "translated" ? "on" : ""} aria-pressed={mode === "translated"} onClick={() => onChange("translated", percent)}>
          {t("reader.translated")}
        </button>
      </div>
      {mode === "mixed" && (
        <span className="mixbar">
          <input
            type="range"
            min={0}
            max={100}
            value={percent}
            aria-label={t("reader.mixRatio")}
            onChange={(e) => onChange("mixed", Number(e.currentTarget.value))}
          />
          <label title={t("reader.smartMixHint")}>
            <input type="checkbox" checked={smart} onChange={(e) => setSmart(e.currentTarget.checked)} />
            {t("reader.smartMix")}
          </label>
        </span>
      )}
    </>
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
  /** Shows a block in the Reader, marked as the source of a summary item or a sticky's. */
  onFocusBlock: (block: number, from: "summary" | "sticky") => void;
  /** Opens the user's earlier writing: its article, desk or concept. */
  onDoc: (d: UserDocHit) => void;
  /** Opens a concept in 知識. */
  onConcept: (name: string) => void;
}

/**
 * The right end of both toolbars: ☆ 既読 対話 (the view's own toggles) サイドパネル フォーカス ⋯.
 * `rerender` is ⋯'s re-import from a rendered page: the Reader renders it in the background, the
 * Page view takes the page as shown.
 */
export function ArticleTools({
  view,
  act,
  companion,
  onCompanion,
  stickies,
  rerender,
}: {
  view: ArticleView;
  act: DocActions;
  /** Whether the companion is open beside the article. */
  companion: boolean;
  onCompanion: () => void;
  /** The article has stickies the companion's deck shows. */
  stickies?: boolean;
  rerender?: MenuItem;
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
      <button
        className={`tb qz-btn${companion ? " qz-open" : ""}${noted || stickies ? " on" : ""}`}
        onClick={onCompanion}
        aria-pressed={companion}
        aria-label={t("companion.title")}
        title={t("companion.hint")}
      >
        <Icon name="panel" />
      </button>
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

const READER_TABS: readonly CompanionTab[] = ["note", "summary", "learn", "info"];

/** Articles whose clean reads this app session has sent: a Reader built again (a tab switch, opening it again) is no new read. */
const cleanReadsSent = new Set<number>();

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
  onRelevance,
  saveWordSeq,
  groups,
  onGroup,
  onCreateGroup,
  groupRequest,
  summaryRequest,
  site,
  initialCompanion,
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
  onRelevance: (score: number | null) => void;
  /** Bumped by the 単語を登録 shortcut: saves the word selected in this article, if any. */
  saveWordSeq: number;
  /** Every group, for the article's group chips and picker. */
  groups: GroupRow[];
  onGroup: (id: number, add: boolean) => void;
  onCreateGroup: (name: string) => Promise<number>;
  /** Opens the group picker, in the companion's 情報, when it grows (palette). */
  groupRequest: number;
  /** Grows when the summary shortcut asks this tab to open or close the companion's summary. */
  summaryRequest: number;
  /** The study site the article was kept from, if any. */
  site: StudySiteRow | null;
  /** Companion panel state seeded when this tab arrives from another window. */
  initialCompanion?: CompanionSnapshot;
}) {
  const t = useT();
  const vocabQuery = useQuery(vocabListQueryOptions());
  const vocabLoaded = vocabQuery.data !== undefined;
  const vocab = vocabQuery.data ?? EMPTY_VOCAB;
  const [marksOn] = useVocabMarks();
  const wordMarkMap = marksOn ? wordMarks(vocab) : null;
  const commitMutation = useCommitMutation();
  const { article: a, blocks } = view;
  // Per-sentence click overrides on top of the mode (`${block id}:${piece}`); App remounts Reader per article.
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  /** The sentence whose other language is shown under its block. */
  const [pop, setPop] = useState<{ block: number; piece: number } | null>(null);
  const companion = useCompanion(tabId, READER_TABS, initialCompanion);
  const learnPane = useLearning(view);
  /** Read near the end: a place to stop and check what was understood. */
  const [atEnd, setAtEnd] = useState(false);
  /** The marked term whose recall card is open. */
  const [encPop, setEncPop] = useState<{ term: string; x: number; y: number } | null>(null);
  /** The palette asked for the group picker, which the companion's 情報 opens. */
  const [pickGroups, setPickGroups] = useState(false);
  const seenGroup = useRef(groupRequest);
  const seenSummary = useRef(summaryRequest);
  const onRequests = useEffectEvent(() => {
    // Only a request made while mounted: the Reader remounts per article, and other tabs see it drop to 0.
    if (groupRequest > seenGroup.current) {
      companion.show("info");
      setPickGroups(true);
    }
    if (summaryRequest > seenSummary.current) {
      companion.toggleTab("summary");
    }
    seenGroup.current = groupRequest;
    seenSummary.current = summaryRequest;
  });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a grown request is the trigger
  useEffect(() => onRequests(), [groupRequest, summaryRequest]);
  // A summary's source shown: the summary beside it, to read both together.
  const summarySeq = focus?.summary ? focus.seq : 0;
  const onSummaryFocus = useEffectEvent(() => companion.showFor(summarySeq, "summary"));
  useEffect(() => {
    if (summarySeq) {
      onSummaryFocus();
    }
  }, [summarySeq]);
  const timers = useRef({ show: 0, hide: 0, cap: 0, pick: 0 });
  const blocksEl = useRef<HTMLDivElement>(null);
  // Due concepts and words are underlined by a highlight, never by changing the text, at their first place only.
  const marked = useRef<{ range: Range; group: EncounterGroup }[]>([]);
  const markOwner = useRef({});
  const dueTerms = learnPane.groups.map((g) => g.term).join("\n");
  const remark = useEffectEvent(() => {
    const root = blocksEl.current;
    marked.current = root ? learnPane.groups.flatMap((group) => [firstRange(root, group.term)].flatMap((range) => (range ? [{ range, group }] : []))) : [];
    setMarks(
      markOwner.current,
      marked.current.map((m) => m.range),
    );
  });
  useEffect(() => {
    const owner = markOwner.current;
    return () => setMarks(owner, []);
  }, []);
  function onEncounterClick(e: React.MouseEvent) {
    // A click with a modifier selects or opens; it is not an answer.
    const hit = !(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) && rangeAt(marked.current, e.clientX, e.clientY);
    if (!hit || window.getSelection()?.isCollapsed === false) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const r = [...hit.range.getClientRects()].find((x) => x.width > 0) ?? hit.range.getBoundingClientRect();
    setEncPop({ term: hit.group.term, x: r.left, y: r.bottom + 4 });
  }
  const popGroup = encPop && learnPane.groups.find((g) => g.term.toLowerCase() === encPop.term.toLowerCase());
  useEffect(() => {
    if (!encPop) {
      return;
    }
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !(e.target as Element).closest?.(".enc-pop")) {
        setEncPop(null);
      }
    };
    window.addEventListener("keydown", close);
    window.addEventListener("pointerdown", close);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("pointerdown", close);
    };
  }, [encPop]);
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
  const [smart] = useSmartMix();
  // The word book is about English: an English article translated into Japanese.
  const english = view.target_language === "ja";
  const learning = english ? vocab.filter((e) => !e.suspended && !e.graduated) : [];
  const selected = translatedSentences(
    blocks.map((b) => ({ id: b.id, text: b.text, pieces: pieces.get(b.id)! })),
    mode,
    translatedShare(percent, view.target_language, t.lang),
    a.original_url,
    { smart, keepWords: learning.flatMap(formsOf) },
  );
  // Smart Mix and the words being learnt choose the sentences shown too.
  const selectedKey = [...selected].join();
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- what changes the text shown, or the terms due, marks it again
  useEffect(() => remark(), [dueTerms, mode, selectedKey, flipped, view]);
  const { done, total } = translationProgress(blocks, view.target_language);
  const nothing = nothingToTranslate(blocks, view.target_language);
  const job = view.jobs.find((j) => j.type === "translate");
  const translating = busy(job);
  const images = view.jobs.find((j) => j.type === "images");
  const imagesJob = images && `${images.status}:${images.attempt_count}`;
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
    await commitMutation(api.vocabAdd(c.capture))
      .then((r) => {
        setCap({ ...c, status: t(r.new ? "vocab.saved" : "vocab.added", { word: c.capture.surface }) });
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

  /** This session's flips to the translation: the sentences already signalled, and the words in them (no clean read). */
  const flips = useRef({ sentences: new Set<string>(), words: new Set<number>() });
  /**
   * Sentences `is` of `b` turned from English to their translation: a sign their words were not read (`record_flip_signal`).
   * Every saved word in them is signalled; a word not saved yet only when none is, and one for the whole block turned at
   * once, as a paragraph would otherwise add a word per sentence to the book and to the model's queue.
   */
  function signalFlips(b: Block, is: number[], whole: boolean) {
    if (!vocabLoaded) {
      return;
    }
    const fresh = english ? is.filter((i) => !flips.current.sentences.has(`${b.id}:${i}`)) : [];
    fresh.forEach((i) => flips.current.sentences.add(`${b.id}:${i}`));
    const known = (text: string) =>
      vocab.flatMap((e) => {
        const hit = anyForm(formsOf(e))?.exec(text);
        return hit ? [{ id: e.id, surface: hit[0] }] : [];
      });
    const turned = fresh.map((i) => {
      const p = pieces.get(b.id)![i]!;
      const sentence = b.text.slice(p.start, p.end);
      return { sentence, known: known(sentence) };
    });
    turned.forEach((s) => s.known.forEach((k) => flips.current.words.add(k.id)));
    const signals = turned.flatMap((s) => s.known.map((k) => ({ surface: k.surface, sentence: s.sentence })));
    if (!signals.length && !(whole && known(b.text).length)) {
      const best = turned
        .flatMap((s) => [flipCandidate(s.sentence)].flatMap((surface) => (surface == null ? [] : [{ surface, sentence: s.sentence }])))
        .reduce<{ surface: string; sentence: string } | null>((x, y) => (x == null || y.surface.length > x.surface.length ? y : x), null);
      signals.push(...(best ? [best] : []));
    }
    for (const { surface, sentence } of signals) {
      fireAndForget(
        commitMutation(api.vocabRecordFlipSignal({ surface, sentence, article_id: a.id, block_id: b.id })).then((r) => {
          flips.current.words.add(r.entry_id);
        }),
      );
    }
  }

  /** The highest place read from since the text turned English: arriving at a kept place, or switching language at the end, is no reading. */
  const readFrom = useRef(0);
  /** The view moved or showed: at the end, or with the whole text in view, a place to check, and in English a clean read. */
  function read(el: HTMLElement) {
    readFrom.current = Math.min(readFrom.current, el.scrollTop);
    if (el.clientHeight === 0 || blocks.length === 0) {
      return;
    }
    const fits = el.scrollHeight <= el.clientHeight + 2;
    if (!atEnd && (fits || el.scrollTop + el.clientHeight >= el.scrollHeight * 0.9)) {
      setAtEnd(true);
    }
    // Half the text scrolled through in English at least.
    const readThrough = el.scrollTop + el.clientHeight >= el.scrollHeight * 0.85 && el.scrollTop - readFrom.current >= (el.scrollHeight - el.clientHeight) / 2;
    if (fits || readThrough) {
      finishReading();
    }
  }

  /** Read to the end in English (原文 / 混在): the words being learnt that showed in English and were never flipped. */
  function finishReading() {
    if (!english || !vocabLoaded || cleanReadsSent.has(a.id) || (mode !== "original" && mode !== "mixed")) {
      return;
    }
    const shownEnglish = blocks
      .filter((b) => TRANSLATABLE.has(b.kind))
      .flatMap((b) =>
        pieces
          .get(b.id)!
          .filter((p, i) => p.translation == null || !shows(b.id, i))
          .map((p) => b.text.slice(p.start, p.end)),
      )
      .join("\n");
    const ids = learning.filter((e) => !flips.current.words.has(e.id) && anyForm(formsOf(e))?.test(shownEnglish)).map((e) => e.id);
    if (ids.length) {
      cleanReadsSent.add(a.id);
      fireAndForget(commitMutation(api.vocabRecordCleanReads(ids)));
    }
  }

  const onShown = useEffectEvent((el: HTMLElement) => {
    readFrom.current = el.scrollTop;
    read(el);
  });
  // After the place restored above, which scrolls with no reading.
  useLayoutEffect(() => {
    if (scrollEl.current) {
      onShown(scrollEl.current);
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new language starts the reading again
  }, [mode, scrollEl]);
  const onVocabReady = useEffectEvent((el: HTMLElement) => read(el));
  useEffect(() => {
    if (vocabLoaded && scrollEl.current) {
      onVocabReady(scrollEl.current);
    }
  }, [vocabLoaded, scrollEl]);
  // A text that fits never scrolls: it is read once it shows (blocks arriving, a hidden tab shown).
  const onResize = useEffectEvent(() => {
    const el = scrollEl.current;
    if (el && el.scrollHeight <= el.clientHeight + 2) {
      read(el);
    }
  });
  useEffect(() => {
    const ro = new ResizeObserver(() => onResize());
    [scrollEl.current, blocksEl.current].forEach((el) => el && ro.observe(el));
    return () => ro.disconnect();
  }, [scrollEl]);

  /** Flips sentences of a block: one (its tooltip), or all of them to the other language (the marker, Enter). */
  function flip(b: Block, piece?: number) {
    setPop(null);
    const to = !blockShows(b);
    const keys = pieces
      .get(b.id)!
      .flatMap((p, i) => (p.translation != null && (piece === undefined ? shows(b.id, i) !== to : i === piece) ? [`${b.id}:${i}`] : []));
    signalFlips(
      b,
      keys.map((k) => Number(k.split(":")[1])).filter((i) => !shows(b.id, i)),
      piece === undefined,
    );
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
        {!failed && <LangSeg mode={mode} percent={percent} onChange={setLang} bilingual />}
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
        <TypographyButton />
        <ArticleTools view={view} act={act} companion={companion.open} onCompanion={companion.toggle} />
      </div>

      <div className="doc-body">
        <div
          className="doc-scroll"
          ref={scrollEl}
          tabIndex={-1}
          data-pane-target
          onScroll={(e) => {
            if (cap && !cap.status) {
              setCap(null);
            }
            read(e.currentTarget);
          }}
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
          <article className={`reader${mode === "bilingual" ? " bilingual" : ""}`}>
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
            {!failed && <TldrCard view={view} onSummarize={act.onSummarize} onSource={(b) => act.onFocusBlock(b, "summary")} />}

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

            <WordMarksContext.Provider value={wordMarkMap}>
              <OpenLink.Provider value={onLink}>
                <div className="prose blocks" ref={blocksEl} onClickCapture={onEncounterClick}>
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
                      bilingual={mode === "bilingual"}
                      onFlip={onFlip}
                      onHover={hover}
                      onLeave={leave}
                      onKeepPop={keepPop}
                    />
                  ))}
                </div>
              </OpenLink.Provider>
            </WordMarksContext.Provider>
          </article>
          <StickyColumn
            article={a.id}
            blocks={blocks}
            opened={opened}
            onOpen={onAsk}
            onSource={(b) => act.onFocusBlock(b, "sticky")}
            onNote={(text) => addToNote(view, text)}
            wordOf={stickyWord}
            onWord={(word) => commitMutation(api.vocabAdd(word))}
          />
        </div>
        {companion.open && (
          <CompanionPanel tabs={READER_TABS} tab={companion.tab} onTab={companion.show} onClose={companion.close} counts={{ learn: learnPane.count }}>
            {companion.tab === "note" ? (
              <NotePanel key={a.id} view={view} onClose={companion.close} />
            ) : companion.tab === "learn" ? (
              <LearnPane
                view={view}
                learning={learnPane}
                suggestCheck={atEnd || site != null}
                exercise={site?.profile.passthrough_keys === true}
                onDoc={act.onDoc}
                onConcept={act.onConcept}
              />
            ) : companion.tab === "summary" ? (
              <SummaryPane
                view={view}
                onSummarize={act.onSummarize}
                onSource={(b) => act.onFocusBlock(b, "summary")}
                onHeading={(b) => blocksEl.current?.querySelector(`#b-${b}`)?.scrollIntoView({ block: "start" })}
              />
            ) : (
              <InfoPane
                view={view}
                onTag={onTag}
                onRelevance={onRelevance}
                groups={groups}
                onGroup={onGroup}
                onCreateGroup={onCreateGroup}
                pickGroups={pickGroups}
                onPickedGroups={() => setPickGroups(false)}
              />
            )}
          </CompanionPanel>
        )}
      </div>
      {popGroup &&
        createPortal(
          <div className="enc-pop card" role="dialog" aria-label={t("learn.popup")} style={{ left: encPop.x, top: encPop.y }}>
            <EncounterCard group={popGroup} onRecord={learnPane.record} />
          </div>,
          document.body,
        )}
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
