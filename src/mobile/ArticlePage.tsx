import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ArticleDoc, ArticleRow, ConceptRow, MobileAnswer, MobileVocab, StickyKind, VocabCapture } from "../bindings";
import { type PlainKey, useT } from "../i18n";
import { translatedShare } from "../lib/mixedBase";
import { BlockView, ImageFallback, OpenLink, Sentences, listMarkers, shownText } from "../reader/BlockView";
import { type LanguageMode, type Piece, TRANSLATABLE, blockPieces, nothingToTranslate, translatedSentences, translationProgress } from "../reader/mixed";
import { captureIn, isWord } from "../vocab/vocab";
import { Crashed } from "./ErrorBoundary";
import {
  type Chat,
  FormatMismatch,
  type LocalAsk,
  type LocalOp,
  Unauthorized,
  answeredIn,
  discardAsks,
  loadArticle,
  loadImage,
  localAsks,
  retryAsk,
  savedLanguage,
  saveLanguage,
  savedPaged,
  savePaged,
  savedSmart,
  saveSmart,
  submit,
  submitAsk,
  subscribeAnswers,
  subscribeOps,
  watchAsks,
  withOps,
} from "./client";
import { blockOf, heightBefore, heightOf, keepOnRest, pageAt, pageShowing, placeIn, placeOnPage, scrollFor, shareBefore } from "../lib/places";
import { readingPlaces } from "../reader/useReadingPlace";
import { Menu } from "./Menu";
import { Sheet } from "./Sheet";
import { Icon } from "../ui/Icon";
import { contextOf } from "../reader/passage";
import { MAX_QUOTE, STICKY_KINDS, cardsOf } from "../reader/stickies";
import { type Picked, StickySheet, cardsAt, markStickies, unmarkStickies, type Mark } from "./Stickies";
import { LearnSheet } from "./LearnSheet";
import { metIn, textMatches, withEncounters } from "./learn";

type StoredBlock = ArticleDoc["blocks"][number];

/** How long the word's button outlives its selection: on a phone, tapping the button may collapse the selection first. */
const KEEP_WORD_MS = 500;
const NOTICE_MS = 3000;

/**
 * A block as a reading place on this phone knows it: one without text (a picture without alt text) by its source, else its
 * id, so that a view or page it begins is kept as it. The PC never reads the phone's places, which would not find these.
 */
const placeable = (b: StoredBlock) => ({ id: b.id, text: b.text || b.attrs.src || `#${b.id}` });

const placeableAt = (blocks: StoredBlock[], el: HTMLElement) => {
  const b = blocks.find((b) => String(b.id) === el.dataset.block);
  return b && placeable(b);
};

/** `navigator.clipboard` is missing on a page that is plain http, as the phone's page is on the home network. */
function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, text.length);
  // oxlint-disable-next-line typescript/no-deprecated -- the only copy there is on a page that is not a secure context
  const done = document.execCommand("copy");
  area.remove();
  return Promise.resolve(done);
}

const isTooLong = (p: Picked | null) => !!p && Array.from(p.quote).length > MAX_QUOTE;

const openLink = (href: string) => {
  if (/^https?:/i.test(href)) {
    window.open(href, "_blank", "noopener,noreferrer");
  }
};

/** One block: tapping a translated sentence shows its other language. `shownKey` has a "1" per piece that shows its translation. */
const MobileBlock = memo(function MobileBlock({
  block,
  pieces,
  shownKey,
  marker,
  bilingual,
  onFlip,
}: {
  block: StoredBlock;
  pieces: Piece[];
  shownKey: string;
  marker?: string;
  /** 対訳: a translated block shows its translation under its original, as the PC's Reader does on a narrow window. */
  bilingual: boolean;
  onFlip: (block: number, piece: number) => void;
}) {
  if (bilingual && block.translation != null) {
    return (
      <div className={`blk ${block.kind} bi`} data-block={block.id}>
        <BlockView block={block} marker={marker} image={null} body={<Sentences block={block} pieces={pieces} shown={() => false} sentence={() => ({})} />} />
        <div className="bi-tr">
          <BlockView block={block} marker={marker} image={null} body={<Sentences block={block} pieces={pieces} shown={() => true} sentence={() => ({})} />} />
        </div>
      </div>
    );
  }
  return (
    <div className={`blk ${block.kind}`} data-block={block.id}>
      <BlockView
        block={block}
        marker={marker}
        image={<StoredImage block={block} />}
        body={
          <Sentences
            block={block}
            pieces={pieces}
            shown={(i) => shownKey[i] === "1"}
            sentence={(i) => ({ onClick: () => flipUnlessSelecting(() => onFlip(block.id, i)) })}
          />
        }
      />
    </div>
  );
});

/** The stored copy from the PC, fetched when scrolled near as the PC's Reader does; the link while there is none. */
function StoredImage({ block }: { block: StoredBlock }) {
  const ref = useRef<HTMLElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) {
      return;
    }
    let mounted = true;
    let made: string | null = null;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) {
          return;
        }
        io.disconnect();
        void loadImage(block.id).then((u) => {
          if (mounted) {
            made = u;
            setUrl(u);
          } else if (u) {
            URL.revokeObjectURL(u);
          }
        });
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => {
      mounted = false;
      io.disconnect();
      if (made) {
        URL.revokeObjectURL(made);
      }
    };
  }, [block.id]);
  return (
    <figure className="image" ref={ref}>
      {/* One that does not render (a Worker deployed before blob: was in its CSP) goes back to the link. */}
      {url ? <img src={url} alt={block.text} onError={() => setUrl(null)} /> : <ImageFallback block={block} />}
    </figure>
  );
}

/** Long-pressing to select text ends in a click: that must leave the sentence as it is. */
function flipUnlessSelecting(flip: () => void) {
  if (window.getSelection()?.isCollapsed !== false) {
    flip();
  }
}

type Loaded = { doc: ArticleDoc | null; saved: boolean } | "failed" | "no-token" | "format";

async function fetchDoc(id: number): Promise<Loaded> {
  try {
    return await loadArticle(id);
  } catch (e) {
    return e instanceof Unauthorized ? "no-token" : e instanceof FormatMismatch ? "format" : "failed";
  }
}

export function ArticlePage({
  id,
  row,
  ops,
  unsent,
  writable,
  ai,
  concepts,
  vocab,
  onGone,
  onBack,
  onChat,
}: {
  id: number;
  /** The article in the list, which is newer than the page's copy once the list has loaded. */
  row?: ArticleRow;
  ops: LocalOp[];
  unsent: number;
  writable: boolean;
  /** The PC takes questions now. */
  ai: boolean;
  /** The reader's notes and the words being learnt, as the list has them. */
  concepts: ConceptRow[];
  vocab: MobileVocab[];
  /** The server no longer has it: the list should know. */
  onGone: () => void;
  onBack: (e: React.MouseEvent) => void;
  /** Opens a chat, where `ai` allows. */
  onChat: (chat: Chat) => void;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded | "loading">("loading");
  const doc = typeof loaded === "object" ? loaded.doc : loaded;
  const [{ mode, percent }, setLanguage] = useState(savedLanguage);
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const [smart, setSmart] = useState(savedSmart);
  const [learning, setLearning] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  /** When the page opened: what is due is shown once, and one answered is no longer due after it. */
  const [openedAt] = useState(() => Math.floor(Date.now() / 1000));
  const [paged, setPaged] = useState(savedPaged);
  /** Paged, the bar is hidden until a tap that is no turn and on no sentence, or a flick down, shows it; a flick up hides it. */
  const [bar, setBar] = useState(false);
  /** Scrolled, the bar hides while scrolling down and comes back on scrolling up or at the top. */
  const [scrollBar, setScrollBar] = useState(true);
  /** Suppresses auto-hide for the scroll event produced by restoring the reading place. */
  const ignoreScrollUntil = useRef(0);
  /** Paged, the page shown and how many there are, from 0. */
  const [folio, setFolio] = useState<{ at: number; of: number } | null>(null);
  /** The page the slider goes to: the bar stays there for the next move. */
  const seeking = useRef<number | null>(null);
  const flick = useRef<{ x: number; y: number } | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const marksRef = useRef<HTMLDivElement>(null);
  /**
   * Paged, what is at the top of the page shown while the article stays open, how far down it (px, and as a share of its
   * height), its leading visible character (when not inside a horizontally scrollable table), and what its lines were laid
   * out by then (the page's width, the text size, the language): a layout change goes back to the page that holds that
   * point of it. When the same text node and content survive reflow (another width or text size), the leading character's
   * page is exact, avoiding height-share drift across fonts. When the text changes (another language or a flipped sentence),
   * it falls back to share (layout changed) or px (same layout, where a flipped sentence running on from the page before
   * keeps its earlier height). Kept here, as the effect below runs again for each sentence shown in its other language.
   */
  const anchorRef = useRef<{
    el: Element;
    px: number;
    share: number;
    laidOut: string;
    point: { node: Text; offset: number; end: number; data: string } | null;
  } | null>(null);
  /** The stickies' passages on the text shown, and the stickies the sheet shows. */
  const stickyMarks = useRef<Mark[]>([]);
  /**
   * What the sheet shows: every sticky and question of the article, or the stickies by their root cards' keys and the
   * questions by their ids, and the passage a question is being written on.
   */
  const [sheet, setSheet] = useState<{ all: boolean; roots: string[]; asks: string[]; writing: Picked | null } | null>(null);
  /** The passage selected in the text, to ask about. */
  const [picked, setPicked] = useState<Picked | null>(null);
  const allAsks = useSyncExternalStore(subscribeOps, localAsks);
  const asks = allAsks.filter((a) => a.article === id);
  /** The word selected in one prose block, ready to send. */
  const [word, setWord] = useState<VocabCapture | null>(null);
  /** What just happened, said for a moment at the bottom. An object, so that saying it again keeps it longer. */
  const [notice, setNotice] = useState<{ key: PlainKey } | null>(null);
  const say = (key: PlainKey) => setNotice({ key });
  useEffect(() => {
    if (!notice) {
      return;
    }
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const timers = useRef({ word: 0 });

  const load = async () => {
    setLoaded("loading");
    const result = await fetchDoc(id);
    setLoaded(result);
    if (typeof result === "object" && result.doc == null) {
      onGone();
      discardAsks((a) => a.article === id);
    }
  };
  // A question the PC no longer knows (it restarted) may have been answered before: with the sticky here, it failed
  // nothing. In an effect: the PC says so only after the article is read.
  const fresh = typeof loaded === "object" && loaded.doc && !loaded.saved ? loaded.doc.stickies : null;
  useEffect(() => {
    const answered = (a: LocalAsk) => a.article === id && fresh != null && answeredIn(fresh, a);
    if (allAsks.some(answered)) {
      discardAsks(answered);
    }
  }, [fresh, allAsks, id]);
  // App remounts this page per article.
  const firstLoad = useEffectEvent(() => void load());
  // oxlint-disable-next-line react/set-state-in-effect -- fetching the article is why the effect exists
  useEffect(() => firstLoad(), []);

  // An answer brings its sticky, which the document read before does not have.
  const onAnswer = useEffectEvent((ask: LocalAsk, answer: MobileAnswer) => {
    if (ask.article !== id || !("sticky" in answer)) {
      return;
    }
    const sticky = answer.sticky;
    setLoaded((old) =>
      typeof old === "object" && old.doc ? { ...old, doc: { ...old.doc, stickies: [...old.doc.stickies.filter((s) => s.id !== sticky.id), sticky] } } : old,
    );
    // The sheet that showed the question goes on with its sticky.
    setSheet((old) => (old?.asks.includes(ask.id) ? { ...old, roots: [...old.roots, `s${sticky.id}`] } : old));
  });
  useEffect(() => {
    // Those asked before this page was closed.
    void watchAsks();
    return subscribeAnswers((ask, answer) => onAnswer(ask, answer));
  }, []);
  const ask = (kind: StickyKind, passage: Picked, question: string) => {
    const sent = submitAsk(id, {
      type: "passage",
      article_id: id,
      block_id: passage.blockId,
      kind,
      quote: passage.quote,
      quote_prefix: passage.quotePrefix,
      quote_suffix: passage.quoteSuffix,
      question,
    });
    setSheet({ all: false, roots: [], asks: [sent], writing: null });
  };

  const choose = (m: LanguageMode, p: number) => {
    setLanguage({ mode: m, percent: p });
    setFlipped(new Set());
    saveLanguage({ mode: m, percent: p });
  };
  const shownDoc = typeof doc === "object" && doc != null ? doc : null;
  // The word book is about English: an English article translated into Japanese.
  const mixOpts = { smart, keepWords: shownDoc?.target_language === "ja" ? vocab.flatMap((v) => v.forms) : [] };
  // Not again for each operation: a long chapter takes a while to search.
  const matches = useMemo(
    () =>
      shownDoc &&
      textMatches(
        shownDoc.blocks
          .filter((b) => TRANSLATABLE.has(b.kind))
          .map((b) => b.text)
          .join("\n"),
        concepts,
        vocab,
      ),
    [shownDoc, concepts, vocab],
  );
  const answered = withEncounters(concepts, vocab, ops);
  const met = matches ? metIn(matches, answered.concepts, answered.vocab, openedAt) : { concepts: [], vocab: [] };
  const due = met.concepts.filter((c) => c.due).length + met.vocab.length;
  const cards = useMemo(() => (shownDoc ? cardsOf(shownDoc.stickies, [], shownDoc.blocks) : []), [shownDoc]);
  const known = doc === null ? undefined : (row ?? (typeof doc === "object" ? doc.article : undefined));
  const article = known && withOps(known, ops);
  const progress = writable && typeof doc === "object" && doc != null ? translationProgress(doc.blocks, doc.target_language) : null;
  const translate =
    progress && progress.done < progress.total
      ? {
          label: progress.done > 0 ? t("reader.translateRest") : t("reader.translate"),
          onSelect: () => {
            submit({ kind: "translate", article_id: id });
            say("mobile.translateQueued");
          },
        }
      : null;
  const menu = [
    ...(article
      ? [
          ...(writable
            ? [
                {
                  label: article.favorite ? t("mobile.unfavorite") : t("mobile.favorite"),
                  onSelect: () => submit({ kind: "set_favorite", article_id: article.id, favorite: !article.favorite }),
                },
                {
                  label: article.read_status === "read" ? t("mobile.markUnread") : t("mobile.markRead"),
                  onSelect: () => submit({ kind: "set_read", article_id: article.id, read: article.read_status !== "read" }),
                },
              ]
            : []),
          ...(translate ? [translate] : []),
          ...(/^https?:/i.test(article.original_url)
            ? [
                {
                  label: t("mobile.copyUrl"),
                  onSelect: () => void copyText(article.original_url).then((ok) => say(ok ? "mobile.urlCopied" : "mobile.copyFailed")),
                },
              ]
            : []),
        ]
      : []),
    ...(ai ? [{ label: t("common.chat"), onSelect: () => onChat({ thread: null, scope: { kind: "article", id } }) }] : []),
    ...(cards.length > 0 || asks.length > 0
      ? [{ label: t("mobile.stickies"), onSelect: () => setSheet({ all: true, roots: [], asks: [], writing: null }) }]
      : []),
    {
      label: paged ? t("mobile.readScrolled") : t("mobile.readPaged"),
      onSelect: () => {
        setPaged(!paged);
        savePaged(!paged);
        setBar(false);
        setScrollBar(true);
      },
    },
  ];
  const reading = paged && typeof doc === "object" && doc != null;
  const dialogOpen = summaryOpen || learning || sheet != null;
  const modalOpen = dialogOpen || menuOpen;
  const dialogOpenRef = useRef(dialogOpen);
  const menuOpenRef = useRef(menuOpen);
  useLayoutEffect(() => {
    dialogOpenRef.current = dialogOpen;
    menuOpenRef.current = menuOpen;
  }, [dialogOpen, menuOpen]);
  const scrollHidden = !reading && !scrollBar && !modalOpen;
  useEffect(() => {
    if (paged) {
      return;
    }
    let lastY = window.scrollY;
    let anchorY = lastY;
    let dir = 0;
    const isMenuOpen = () => ("showPopover" in HTMLElement.prototype ? document.querySelector(".m-menu:popover-open") != null : menuOpenRef.current);
    const onScroll = () => {
      const y = window.scrollY;
      if (performance.now() < ignoreScrollUntil.current) {
        lastY = y;
        anchorY = y;
        dir = 0;
        return;
      }
      if (y <= 8) {
        setScrollBar(true);
        anchorY = y;
        lastY = y;
        dir = 0;
        return;
      }
      if (dialogOpenRef.current || isMenuOpen()) {
        lastY = y;
        anchorY = y;
        dir = 0;
        return;
      }
      const nextDir = y > lastY ? 1 : y < lastY ? -1 : dir;
      if (nextDir !== dir) {
        dir = nextDir;
        anchorY = lastY;
      }
      if (dir > 0 && y > 48 && y - anchorY > 16) {
        setScrollBar(false);
        anchorY = y;
      } else if (dir < 0 && anchorY - y > 12) {
        setScrollBar(true);
        anchorY = y;
      }
      lastY = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [paged]);
  const toolbar = (
    <header
      className={reading ? "m-bar m-over" : scrollHidden ? "m-bar m-bar-hidden" : "m-bar"}
      hidden={reading && !bar}
      onFocus={() => {
        if (!paged) {
          setScrollBar(true);
        }
      }}
      onClick={(e) => {
        // Paged, the bar covers the top of the screen that showed it: a tap there that is no button hides it again.
        if (reading && e.target === e.currentTarget) {
          setBar(false);
        }
      }}
    >
      <a className="m-icon m-back" href="#/" onClick={onBack} aria-label={t("mobile.back")}>
        <Icon name="left" />
      </a>
      <div className="seg" role="group" aria-label={t("reader.language")}>
        <button aria-pressed={mode === "original"} onClick={() => choose("original", percent)}>
          {t("reader.original")}
        </button>
        <button aria-pressed={mode === "mixed"} onClick={() => choose("mixed", percent)}>
          {t("reader.mixed")}
        </button>
        <button aria-pressed={mode === "bilingual"} onClick={() => choose("bilingual", percent)}>
          {t("reader.bilingual")}
        </button>
        <button aria-pressed={mode === "translated"} onClick={() => choose("translated", percent)}>
          {t("reader.translated")}
        </button>
      </div>
      {mode === "mixed" && (
        <div className="m-share">
          <button className="btn" aria-label={t("reader.less")} onClick={() => choose("mixed", Math.max(0, percent - 10))}>
            −
          </button>
          <span className="mono">{percent}%</span>
          <button className="btn" aria-label={t("reader.more")} onClick={() => choose("mixed", Math.min(100, percent + 10))}>
            +
          </button>
          <button
            className="btn"
            aria-pressed={smart}
            title={t("reader.smartMixHint")}
            onClick={() => {
              setSmart(!smart);
              saveSmart(!smart);
            }}
          >
            {t("reader.smartMix")}
          </button>
        </div>
      )}
      {shownDoc?.summary && (
        <button className="btn m-summary-btn" aria-haspopup="dialog" onClick={() => setSummaryOpen(true)}>
          {t("mobile.summary")}
        </button>
      )}
      {shownDoc && (
        <button
          className="btn m-learn"
          aria-haspopup="dialog"
          aria-label={due > 0 ? t("mobile.learnDue", { n: due }) : t("mobile.learn")}
          onClick={() => setLearning(true)}
        >
          {t("mobile.learn")}
          {due > 0 && (
            <span className="m-badge" aria-hidden="true">
              {due}
            </span>
          )}
        </button>
      )}
      <Menu items={menu} onOpenChange={setMenuOpen} />
    </header>
  );

  const onSelectionChange = useEffectEvent(() => {
    clearTimeout(timers.current.word);
    if (typeof doc === "string" || doc == null || !(writable || ai)) {
      return;
    }
    const sel = window.getSelection();
    const selected = sel?.toString() ?? "";
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      timers.current.word = window.setTimeout(() => {
        setWord(null);
        setPicked(null);
      }, KEEP_WORD_MS);
      return;
    }
    const range = sel.getRangeAt(0);
    // The passage is of the block it starts in, as on the PC. Text of the sheet is none of the article's.
    const from = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const start = from?.closest<HTMLElement>("[data-block]");
    const quote = selected.trim();
    setPicked(ai && start && quote && textRef.current?.contains(start) ? { blockId: Number(start.dataset.block), quote, ...contextOf(range, start) } : null);
    if (!writable || !isWord(selected)) {
      setWord(null);
      return;
    }
    const node = range.commonAncestorContainer;
    const el = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-block]");
    const block = el && doc.blocks.find((b) => String(b.id) === el.dataset.block);
    if (!el || !block || !TRANSLATABLE.has(block.kind)) {
      setWord(null);
      return;
    }
    const ps = blockPieces(block);
    const language = translatedSentences(
      [{ id: block.id, text: block.text, pieces: ps }],
      mode,
      translatedShare(percent, doc.target_language, t.lang),
      doc.article.original_url,
      mixOpts,
    );
    const shown = (i: number) => language.has(`${block.id}:${i}`) !== flipped.has(`${block.id}:${i}`);
    const before = document.createRange();
    before.setStart(el, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const capture = captureIn(shownText(block.text, ps, shown), selected, before.toString().length);
    setWord(
      capture && {
        ...capture,
        article_id: doc.article.id,
        block_id: block.id,
        url: /^https?:/i.test(doc.article.original_url) ? doc.article.original_url : null,
      },
    );
  });
  useEffect(() => {
    document.addEventListener("selectionchange", onSelectionChange);
    const running = timers.current;
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      clearTimeout(running.word);
    };
  }, []);

  // The article opens where it was left on this phone, and keeps its place as it is read and when it goes away.
  const shownBlocks = typeof doc === "object" && doc != null ? doc.blocks : null;
  useLayoutEffect(() => {
    const blocks = shownBlocks;
    const main = mainRef.current;
    if (!blocks || paged) {
      return;
    }
    const place = readingPlaces.get(String(id));
    const b = place && blockOf(blocks.map(placeable), place);
    const el = b && document.querySelector(`[data-block='${b.id}']`);
    if (place && el) {
      const delta = scrollFor(el, place, 0);
      if (Math.abs(delta) >= 1) {
        ignoreScrollUntil.current = performance.now() + 200;
        window.scrollBy(0, delta);
      }
    }
    const keep = () => {
      const els = [...document.querySelectorAll<HTMLElement>("[data-block]")];
      // No text on screen to measure (not drawn, or gone already), or the page turned paged as this effect ends: the place kept stays.
      if (els.length > 0 && !main?.classList.contains("m-paged")) {
        readingPlaces.set(
          String(id),
          placeIn(els, 0, (el) => placeableAt(blocks, el)),
        );
      }
    };
    const stop = keepOnRest(window, keep);
    return () => {
      stop();
      keep();
    };
  }, [id, shownBlocks, paged]);

  // Paged, the text runs in columns a screen wide, side by side. The place is taken where a turn comes to rest; when the
  // layout changes, the view goes back to the page where what was at its top now is, else to the page that shows the place.
  useLayoutEffect(() => {
    const blocks = shownBlocks;
    const main = mainRef.current;
    const text = textRef.current;
    const marks = marksRef.current;
    if (!blocks || !paged || !main || !text || !marks) {
      return;
    }
    const els = () => [...main.querySelectorAll<HTMLElement>("[data-block]")];
    // Asked of every block on each layout change: looking each up in the list took a book seconds.
    const byId = new Map(blocks.map((b) => [String(b.id), placeable(b)]));
    const blockAt = (el: HTMLElement) => byId.get(el.dataset.block ?? "");
    // Not `clientWidth`, a whole number: a phone's screen can be 392.727px wide, and the difference adds up page by page.
    const width = () => main.getBoundingClientRect().width;
    const laidOut = () => `${width()} ${getComputedStyle(text).fontSize} ${mode} ${percent}`;
    const pageOfRect = (r: DOMRect, start: number, pageWidth: number) => Math.floor((r.left - start) / pageWidth);
    const charRect = (node: Text, offset: number, end: number) => {
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, end);
      return range.getClientRects()[0];
    };
    const codePointAt = (data: string, i: number): [number, number] => {
      const code = data.charCodeAt(i);
      if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
        return [i - 1, i + 1];
      }
      const cp = data.codePointAt(i);
      return [i, Math.min(data.length, i + (cp != null && cp > 0xffff ? 2 : 1))];
    };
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
    const pageOfPoint = (anchor: NonNullable<typeof anchorRef.current>, parts: { page: number }[], pages: number) => {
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
      const place = readingPlaces.get(String(id));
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
        if (flipped.size === 0 && (showing?.page ?? 0) !== shown) {
          readingPlaces.set(String(id), placeOnPage(els(), shown, blockAt, partsOf));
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
      readingPlaces.set(String(id), placeOnPage(els(), page, blockAt, partsOf));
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
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another language or a flipped sentence reflows the columns
  }, [id, shownBlocks, paged, mode, percent, flipped]);

  // Re-mark only when the rendered article text or its stickies can change, not on selection-driven re-renders.
  useEffect(() => {
    const text = textRef.current;
    stickyMarks.current = text ? markStickies(text, cards) : [];
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- language, mix, and flipped sentences redraw the text nodes
  }, [shownDoc, cards, mode, percent, smart, flipped, vocab, t.lang]);
  useEffect(() => unmarkStickies, []);

  /**
   * Paged, a tap on the left or right quarter turns back or on, and one at the top in between shows or hides the bar, as
   * one between does where no sentence can show its other language. With the bar out, one between only hides it.
   */
  // Before a sentence's own tap: one on a sticky's passage opens the sticky. Paged, one at an edge turns the page and one at
  // the top shows or hides the bar whatever is there: on a page full of passages they could not be reached otherwise.
  const onTap = (e: React.MouseEvent<HTMLElement>) => {
    const main = e.currentTarget;
    const x = e.clientX / window.innerWidth;
    const edge = paged ? (x < 0.25 ? -1 : x > 0.75 ? 1 : 0) : 0;
    const top = paged && e.clientY < window.innerHeight / 8;
    if (
      (e.target instanceof Element && e.target.closest("a, button, summary")) ||
      // As a tap on a sentence, one that ends a selection does no more.
      window.getSelection()?.isCollapsed === false
    ) {
      return;
    }
    if (paged && bar && edge === 0 && !top) {
      e.stopPropagation();
      setBar(false);
      return;
    }
    const tapped = edge === 0 && !top ? cardsAt(stickyMarks.current, cards, e.clientX, e.clientY) : [];
    if (tapped.length > 0) {
      e.stopPropagation();
      setSheet({ all: false, roots: tapped.map((c) => c.root), asks: [], writing: null });
      return;
    }
    const block = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-block]") : null;
    const flips =
      e.target instanceof Element &&
      e.target.closest(".sent") != null &&
      shownDoc?.blocks.find((b) => String(b.id) === block?.dataset.block)?.translation != null;
    if (!paged) {
      if (!scrollBar && e.clientY < window.innerHeight / 8) {
        e.stopPropagation();
        setScrollBar(true);
      }
      return;
    }
    if (edge === 0 && !top && flips) {
      return;
    }
    e.stopPropagation();
    if (edge === 0) {
      setBar(!bar);
    } else {
      main.scrollBy({ left: edge * main.getBoundingClientRect().width, behavior: "smooth" });
    }
  };

  const seek = (page: number) => {
    const main = mainRef.current;
    const left = main ? page * main.getBoundingClientRect().width : 0;
    // Against the scroller, not `folio`: the slider's input and change can both come before a render.
    if (!main || !folio || Math.abs(main.scrollLeft - left) < 1) {
      return;
    }
    seeking.current = page;
    // Ahead of the turn, or the slider would spring back to the page shown until the turn arrives.
    setFolio((f) => f && { ...f, at: page });
    main.scrollLeft = left;
  };

  if (doc === "format") {
    return <Crashed />;
  }
  if (typeof doc === "string" || doc == null) {
    return (
      <>
        {toolbar}
        <main className="m-empty">
          {doc === "loading" && <p>{t("mobile.loading")}</p>}
          {doc === "no-token" && <p>{t("mobile.noToken")}</p>}
          {doc == null && <p>{t("mobile.gone")}</p>}
          {doc === "failed" && (
            <>
              <p role="alert">{t("mobile.loadFailed")}</p>
              <button className="btn" onClick={() => void load()}>
                {t("mobile.retry")}
              </button>
            </>
          )}
        </main>
      </>
    );
  }

  const { blocks } = doc;
  const a = withOps(row ?? doc.article, ops);
  const markers = listMarkers(blocks);
  const pieces = new Map(blocks.map((b) => [b.id, blockPieces(b)]));
  const selected = translatedSentences(
    blocks.map((b) => ({ id: b.id, text: b.text, pieces: pieces.get(b.id)! })),
    mode,
    translatedShare(percent, doc.target_language, t.lang),
    a.original_url,
    mixOpts,
  );
  const shownKey = (b: StoredBlock) =>
    pieces
      .get(b.id)!
      .map((_, i) => (selected.has(`${b.id}:${i}`) !== flipped.has(`${b.id}:${i}`) ? "1" : "0"))
      .join("");
  const flip = (block: number, piece: number) =>
    setFlipped((old) => {
      const next = new Set(old);
      const key = `${block}:${piece}`;
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });
  const nothing = nothingToTranslate(blocks, doc.target_language);
  const untranslated = mode !== "original" && !nothing && blocks.length > 0 && !blocks.some((b) => b.translation != null);

  return (
    <>
      {toolbar}
      <main
        ref={mainRef}
        className={paged ? "m-article m-paged" : "m-article"}
        onClickCapture={onTap}
        onTouchStart={(e) => {
          const target = e.target instanceof Element ? e.target : null;
          const touch = e.touches.length === 1 ? e.touches[0] : undefined;
          // A table scrolls up and down in itself.
          flick.current = paged && touch && !target?.closest(".table-wrap") ? { x: touch.clientX, y: touch.clientY } : null;
        }}
        onTouchEnd={(e) => {
          const from = flick.current;
          const to = e.changedTouches[0];
          flick.current = null;
          const down = from && to ? to.clientY - from.y : 0;
          // Down shows the bars and up hides them, matching scrolled reading. Not a selection's handle dragged.
          if (from && to && Math.abs(down) > 48 && Math.abs(to.clientX - from.x) * 2 < Math.abs(down) && window.getSelection()?.isCollapsed !== false) {
            setBar(down > 0);
          }
        }}
      >
        <div ref={textRef}>
          {typeof loaded === "object" && loaded.saved && (
            <p role="alert" className="m-note">
              {t("mobile.savedCopy")}
            </p>
          )}
          <h1>{a.title ?? a.original_url}</h1>
          <p className="m-meta">
            {/^https?:/i.test(a.original_url) && (
              <a href={a.original_url} target="_blank" rel="noopener noreferrer">
                {a.site_name || a.domain}
              </a>
            )}
          </p>
          {unsent > 0 && <p className="m-note">{t("mobile.pending", { n: unsent })}</p>}
          {untranslated && (
            <p className="m-note">
              {t("mobile.notTranslated")}
              {translate && (
                <>
                  {" "}
                  <button className="btn" onClick={translate.onSelect}>
                    {translate.label}
                  </button>
                </>
              )}
            </p>
          )}
          {mode !== "original" && nothing && <p className="m-note">{t(nothing)}</p>}
          {blocks.length === 0 && <p className="m-note">{t("mobile.noText")}</p>}
          <OpenLink.Provider value={openLink}>
            {blocks.map((b, i) => (
              <MobileBlock
                key={b.id}
                block={b}
                pieces={pieces.get(b.id)!}
                shownKey={shownKey(b)}
                marker={markers[i]}
                bilingual={mode === "bilingual"}
                onFlip={flip}
              />
            ))}
          </OpenLink.Provider>
        </div>
        <div ref={marksRef} className="m-pages" aria-hidden="true" />
      </main>
      {paged &&
        folio &&
        (bar ? (
          <div className="m-seek">
            <input
              type="range"
              min={1}
              max={folio.of}
              value={folio.at + 1}
              aria-label={t("mobile.page")}
              onChange={(e) => seek(Number(e.currentTarget.value) - 1)}
            />
            <span className="mono">
              {folio.at + 1} / {folio.of}
            </span>
          </div>
        ) : (
          <button className="m-folio mono" aria-label={`${folio.at + 1} / ${folio.of}, ${t("mobile.showBar")}`} onClick={() => setBar(true)}>
            {folio.at + 1} / {folio.of}
          </button>
        ))}
      {summaryOpen && shownDoc?.summary && (
        <Sheet open onClose={() => setSummaryOpen(false)} title={t("mobile.summary")} className="m-summary-sheet">
          {shownDoc.summary.stale && <p className="m-note">{t("reader.summaryStale")}</p>}
          <p className="m-summary-text">{shownDoc.summary.text}</p>
        </Sheet>
      )}
      {learning && (
        <LearnSheet
          open
          onClose={() => setLearning(false)}
          concepts={met.concepts}
          words={met.vocab}
          writable={writable}
          onConcept={(concept_id, recalled) => submit({ kind: "concept_encounter", concept_id, recalled, at: Math.floor(Date.now() / 1000) })}
          onWord={(entry_id, recalled) => submit({ kind: "vocab_encounter", entry_id, recalled, at: Math.floor(Date.now() / 1000) })}
        />
      )}
      {sheet && (
        <StickySheet
          cards={sheet.all ? cards : cards.filter((c) => sheet.roots.includes(c.root))}
          // A follow-up shows in its sticky's card: of a sheet without that card it is no part.
          asks={asks.filter((a) => {
            const { ask } = a;
            const inSheet =
              ask.type === "follow_up"
                ? cards.some((c) => sheet.roots.includes(c.root) && "sticky" in c && c.sticky.id === ask.sticky)
                : sheet.asks.includes(a.id);
            return sheet.all || inSheet;
          })}
          writing={sheet.writing}
          ai={ai}
          onAsk={(question) => sheet.writing && ask("question", sheet.writing, question)}
          onFollowUp={(sticky, question) => void submitAsk(id, { type: "follow_up", sticky, question })}
          onRetry={(old) => {
            const sent = retryAsk(old);
            setSheet((s) => (s && sent ? { ...s, asks: s.asks.map((a) => (a === old ? sent : a)) } : s));
          }}
          onDiscard={(gone) => discardAsks((a) => a.id === gone)}
          onClose={() => setSheet(null)}
        />
      )}
      {(word || picked) && (
        <div className="m-word">
          {picked && isTooLong(picked) && <span className="m-word-taken">{t("be.stickies.badQuote", { max: MAX_QUOTE })}</span>}
          {picked &&
            !isTooLong(picked) &&
            STICKY_KINDS.map((kind) => (
              <button
                key={kind}
                className="btn"
                onPointerDown={() => clearTimeout(timers.current.word)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (kind === "question") {
                    setSheet({ all: false, roots: [], asks: [], writing: picked });
                  } else {
                    ask(kind, picked, "");
                  }
                  setPicked(null);
                  setWord(null);
                  // Or the selection would offer the same passage again.
                  window.getSelection()?.removeAllRanges();
                }}
              >
                {t(`stickies.${kind}`)}
              </button>
            ))}
          {word && (
            <button
              className="btn pri"
              onPointerDown={() => clearTimeout(timers.current.word)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                submit({ kind: "vocab_add", capture: word });
                setWord(null);
                setPicked(null);
                // Or the selection would offer the same word again.
                window.getSelection()?.removeAllRanges();
                say("mobile.wordTaken");
              }}
            >
              {t("vocab.save")}: {word.surface}
            </button>
          )}
        </div>
      )}
      {notice && !word && !picked && (
        <div className="m-word" role="status">
          <span className="m-word-taken">{t(notice.key)}</span>
        </div>
      )}
    </>
  );
}
