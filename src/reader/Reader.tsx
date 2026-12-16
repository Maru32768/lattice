import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  api,
  isLocal,
  siteOf,
  type ArticleView,
  type Block,
  type GroupRow,
  type ScreenPassage,
  type Sticky,
  type StickyKind,
  type StudySiteRow,
  type VocabCapture,
  type VocabEntry,
} from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import { translatedShare } from "../lib/mixedBase";
import { hasReachedReadingEnd, hasReadThrough, planFlipSignals, selectCleanReadWordIds } from "../lib/readingSignals";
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
import { Icon } from "../ui/Icon";
import { Favicon } from "../ui/Favicon";
import { useCompanion, type CompanionSnapshot, type CompanionTab } from "./sidePanel";
import { tabHandles } from "../shell/handles";
import { CompanionPanel, InfoPane, SummaryPane, TldrCard, busy } from "./CompanionPanel";
import { TypographyButton } from "./TypographyPopover";
import { NotePanel, addToNote } from "./NotePanel";
import { StickyColumn, type Opened } from "./StickyColumn";
import { explanationOf, type Passage } from "./stickies";
import { openAsk } from "./useStickies";
import { useReadingPlace } from "./useReadingPlace";
import { EncounterCard, LearnPane, useLearning } from "./LearnPane";
import { firstRange, rangeAt, setMarks, type EncounterGroup } from "./encounterMarks";
import { selectPassage } from "../app/useScreen";
import { useLatest } from "../lib/useLatest";
import { formatPdfProgress, useReextractProgress } from "../lib/pdfProgress";
import { anyForm, formsOf, isWord, wordIn, wordMarks } from "../vocab/vocab";
import { useVocabMarks } from "../vocab/useVocabMarks";
import { useCommitMutation } from "../queries/provider";
import { EMPTY_VOCAB, vocabListQueryOptions } from "../queries/vocab";
import { useT } from "../i18n";
import { FloatingSurface } from "../ui/Floating";
import "../vocab/vocab.css";
import { OpenLink, WordMarksContext, listMarkers, shownText } from "./BlockView";
import { ReaderBlock, type Focus } from "./ReaderBlock";
import { ArticleTools, LangSeg, TranslationStatus, ViewSeg, savedAs, useRetranslate, type DocActions } from "./ReaderToolbar";
import { SelectionBar } from "./SelectionBar";
import { findAnswerPassage, findSelectionCapture, findSelectionPassage, sameRange, selectedRange, type SelectionBarState } from "./selection";

export { ArticleTools, LangSeg, ViewSeg, type DocActions, type Focus };

const READER_TABS: readonly CompanionTab[] = ["note", "summary", "learn", "info"];

/** Articles whose clean reads this app session has sent: a Reader built again (a tab switch, opening it again) is no new read. */
const cleanReadsSent = new Set<number>();

function buildBlockPieces(blocks: Block[]): Map<number, Piece[]> {
  return new Map(blocks.map((b) => [b.id, blockPieces(b)]));
}

function buildSelectedSentences(
  blocks: Block[],
  pieces: Map<number, Piece[]>,
  vocab: VocabEntry[],
  targetLanguage: ArticleView["target_language"],
  mode: LanguageMode,
  percent: number,
  displayLanguage: string,
  originalUrl: string,
  smart: boolean,
): { english: boolean; learning: VocabEntry[]; selected: Set<string>; selectedKey: string } {
  // The word book is about English: an English article translated into Japanese.
  const english = targetLanguage === "ja";
  const learning = english ? vocab.filter((e) => !e.suspended && !e.graduated) : [];
  const selected = translatedSentences(
    blocks.map((b) => ({ id: b.id, text: b.text, pieces: pieces.get(b.id)! })),
    mode,
    translatedShare(percent, targetLanguage, displayLanguage),
    originalUrl,
    { smart, keepWords: learning.flatMap(formsOf) },
  );
  return { english, learning, selected, selectedKey: [...selected].join() };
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
  onRelevance,
  groups,
  onGroup,
  onCreateGroup,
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
  /** Every group, for the article's group chips and picker. */
  groups: GroupRow[];
  onGroup: (id: number, add: boolean) => void;
  onCreateGroup: (name: string) => Promise<number>;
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
  const [smart] = useSmartMix();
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
  const [cap, setCap] = useState<SelectionBarState | null>(null);
  /** Where the selection was on screen when its bar was offered. */
  const capTop = useRef<number | null>(null);
  /** The passage an agent's `current` gets: the bar closes on a scroll or after a copy while the text stays selected. */
  const [picked, setPicked] = useState<ScreenPassage | null>(null);
  const [opened, setOpened] = useState<Opened>({ pinned: null, on: [] });
  const reextract = useReextractProgress(a.id);
  const onAsk = (ask: number) => setOpened((o) => ({ ...o, on: [...o.on, ask] }));
  const failed = a.fetch_status === "failed" || a.extraction_status === "failed";
  const markers = listMarkers(blocks);
  const pieces = buildBlockPieces(blocks);
  // Smart Mix and the words being learnt choose the sentences shown too.
  const { english, learning, selected, selectedKey } = buildSelectedSentences(
    blocks,
    pieces,
    vocab,
    view.target_language,
    mode,
    percent,
    t.lang,
    a.original_url,
    smart,
  );
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- what changes the text shown, or the terms due, marks it again
  useEffect(() => remark(), [dueTerms, mode, selectedKey, flipped, view]);
  const { done, total } = translationProgress(blocks, view.target_language);
  const nothing = nothingToTranslate(blocks, view.target_language);
  const job = view.jobs.find((j) => j.type === "translate");
  const translating = busy(job);
  const images = view.jobs.find((j) => j.type === "images");
  const imagesJob = images && `${images.status}:${images.attempt_count}`;
  const rendering = busy(view.jobs.find((j) => j.type === "render"));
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

  const selectionCapture = () =>
    findSelectionCapture({
      articleId: a.id,
      originalUrl: a.original_url,
      blocks,
      pieces,
      shows,
      blocksRoot: blocksEl.current,
      scrollView: scrollEl.current,
    });

  const selectionPassage = () =>
    findSelectionPassage({
      articleId: a.id,
      blocks,
      blocksRoot: blocksEl.current,
      scrollView: scrollEl.current,
    });

  const answerPassage = () => findAnswerPassage(scrollEl.current);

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

  const selectedTop = () => selectedRange()?.getBoundingClientRect().top ?? null;
  const offerBar = () => {
    clearTimeout(timers.current.cap);
    const word = selectionCapture();
    const selected = selectionPassage() ?? answerPassage();
    // A word of a tooltip is no passage, but one to save.
    setCap(selected ? { ...selected, capture: word?.capture } : word);
    capTop.current = selectedTop();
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
  const onOpenGroupPicker = useEffectEvent(() => {
    companion.show("info");
    setPickGroups(true);
  });
  useEffect(
    () =>
      tabHandles.registerReader(tabId, {
        saveWord: () => onSaveWordKey(),
        openGroupPicker: () => onOpenGroupPicker(),
      }),
    [tabId],
  );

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
    const sentences = fresh.map((i) => {
      const p = pieces.get(b.id)![i]!;
      return b.text.slice(p.start, p.end);
    });
    const { signals, knownWordIds } = planFlipSignals({
      sentences,
      blockText: b.text,
      whole,
      findKnown: (text) =>
        vocab.flatMap((e) => {
          const hit = anyForm(formsOf(e))?.exec(text);
          return hit ? [{ id: e.id, surface: hit[0] }] : [];
        }),
      pickCandidate: flipCandidate,
    });
    knownWordIds.forEach((id) => flips.current.words.add(id));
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
    if (!atEnd && hasReachedReadingEnd(el.scrollTop, el.clientHeight, el.scrollHeight)) {
      setAtEnd(true);
    }
    if (hasReadThrough(el.scrollTop, readFrom.current, el.clientHeight, el.scrollHeight)) {
      finishReading();
    }
  }

  /** Read to the end in English (原文 / 混在): the words being learnt that showed in English and were never flipped. */
  function finishReading() {
    if (!vocabLoaded || !english || (mode !== "original" && mode !== "mixed") || learning.length === 0 || cleanReadsSent.has(a.id)) {
      return;
    }
    const shownEnglishText = blocks
      .filter((b) => TRANSLATABLE.has(b.kind))
      .flatMap((b) =>
        pieces
          .get(b.id)!
          .filter((p, i) => p.translation == null || !shows(b.id, i))
          .map((p) => b.text.slice(p.start, p.end)),
      )
      .join("\n");
    const ids = selectCleanReadWordIds({
      english,
      mode,
      shownEnglishText,
      learningVocab: learning,
      flippedWordIds: flips.current.words,
      appearsIn: (e, text) => anyForm(formsOf(e))?.test(text) ?? false,
    });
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
  useEffect(() => {
    selectPassage(tabId, picked);
    return () => selectPassage(tabId, null);
  }, [tabId, picked]);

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
        <ArticleTools tabId={tabId} view={view} act={act} companion={companion.open} onCompanion={companion.toggle} />
      </div>

      <div className="doc-body">
        <div
          className="doc-scroll"
          ref={scrollEl}
          tabIndex={-1}
          data-pane-target
          onScroll={(e) => {
            // The browser scrolls too, to hold the text in place as what is above it changes height (a font or an image arriving).
            if (cap && !cap.status) {
              const top = selectedTop();
              if (top === null || capTop.current === null || Math.abs(top - capTop.current) >= 1) {
                setCap(null);
              }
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
      {popGroup && (
        <FloatingSurface
          className="enc-pop card"
          role="dialog"
          aria-label={t("learn.popup")}
          measureKey={`${encPop.x},${encPop.y}`}
          style={{ left: encPop.x, top: encPop.y }}
        >
          <EncounterCard group={popGroup} onRecord={learnPane.record} />
        </FloatingSurface>
      )}
      {cap && <SelectionBar cap={cap} onAsk={ask} onCopyRef={(c, ref) => void copyRef(c, ref)} onSaveWord={(c) => void saveWord(c)} />}
      {retranslateDialog}
    </div>
  );
}
