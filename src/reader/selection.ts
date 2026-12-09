import { isLocal, type Block, type VocabCapture } from "../api";
import { articleRef } from "../lib/articleRef";
import { captureIn, isWord } from "../vocab/vocab";
import { shownText } from "./BlockView";
import { TRANSLATABLE, type Piece } from "./mixed";
import { contextOf } from "./passage";
import type { Passage } from "./stickies";

/** What the bar over a selection takes below its end. */
const BAR_HEIGHT = 44;
/** Half the bar's width: its middle stays that far from the view's edges, as in a split a page pane beside it would cover it. */
const BAR_HALF = 190;

export const midIn = (r: DOMRect, view: DOMRect | undefined) =>
  view ? Math.max(Math.min(r.left + r.width / 2, view.right - BAR_HALF), view.left + BAR_HALF) : r.left + r.width / 2;

/** Where the selection bar goes inside `view`. */
export function barAt(range: Range, view: HTMLElement) {
  const r = range.getBoundingClientRect();
  const v = view.getBoundingClientRect();
  return { x: midIn(r, v), y: Math.min(r.bottom, v.bottom - BAR_HEIGHT) };
}

export function selectedRange(): Range | null {
  const sel = window.getSelection();
  return sel && !sel.isCollapsed ? sel.getRangeAt(0) : null;
}

export const sameRange = (a: Range, b: Range) =>
  a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset;

/** The range's text without that of controls: the numbers of an answer's citations, and what is below it to ask on. */
export function textIn(range: Range): string {
  const text = range.cloneContents();
  text.querySelectorAll("button, textarea").forEach((c) => c.remove());
  return text.textContent.trim();
}

export interface SelectionBarState {
  passage?: Passage;
  /** What エージェント用にコピー copies: only for a passage of the article's blocks. */
  agentRef?: string;
  capture?: VocabCapture;
  x: number;
  y: number;
  status?: string;
  error?: string;
}

/** The word selected in one prose block of this article, as shown (original or translation), and where to put the button. */
export function findSelectionCapture({
  articleId,
  originalUrl,
  blocks,
  pieces,
  shows,
  blocksRoot,
  scrollView,
}: {
  articleId: number;
  originalUrl: string;
  blocks: Block[];
  pieces: Map<number, Piece[]>;
  shows: (blockId: number, pieceIndex: number) => boolean;
  blocksRoot: HTMLElement | null;
  scrollView: HTMLElement | null;
}): { capture: VocabCapture; x: number; y: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !isWord(sel.toString())) {
    return null;
  }
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(".blk");
  const block = el && blocksRoot?.contains(el) ? blocks.find((b) => el.id === `b-${b.id}`) : undefined;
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
    capture: { ...c, article_id: articleId, block_id: block.id, url: isLocal(originalUrl) ? null : originalUrl },
    x: midIn(r, scrollView?.getBoundingClientRect()),
    y: r.bottom,
  };
}

/** The passage selected in this article's blocks, by the block it starts in, and where to put the bar. */
export function findSelectionPassage({
  articleId,
  blocks,
  blocksRoot,
  scrollView,
}: {
  articleId: number;
  blocks: Block[];
  blocksRoot: HTMLElement | null;
  scrollView: HTMLElement | null;
}): { passage: Passage; agentRef: string; x: number; y: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !blocksRoot || !scrollView) {
    return null;
  }
  blocksRoot.toggleAttribute("data-quoting", true);
  const quote = sel.toString().trim();
  blocksRoot.toggleAttribute("data-quoting", false);
  if (!quote) {
    return null;
  }
  const range = sel.getRangeAt(0);
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const blk = start?.closest(".blk");
  // A block's tooltip is its last child: from there on the passage is the next block's.
  const el = start?.closest(".pop") ? blk?.nextElementSibling : blk;
  const block = el && blocksRoot.contains(el) ? blocks.find((b) => el.id === `b-${b.id}`) : undefined;
  // Text after the article in the selection (Ctrl+Shift+End) is none of the passage. A triple click on the
  // last paragraph ends there too, before any text.
  const beyond = document.createRange();
  beyond.setStartAfter(blocksRoot);
  beyond.setEnd(range.endContainer, range.endOffset);
  if (!el || !block || beyond.toString().trim()) {
    return null;
  }
  // The blocks the selection takes text from: a drag from the blank after a line starts at that block's end, and a
  // triple click ends at the start of the next one.
  const taken: Block[] = [];
  for (const b of blocks.slice(blocks.indexOf(block))) {
    const bEl = blocksRoot.querySelector(`#b-${b.id}`);
    if (!bEl || !range.intersectsNode(bEl)) {
      break;
    }
    const part = document.createRange();
    part.selectNodeContents(bEl);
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
    agentRef: articleRef(articleId, [first.id, last.id]),
    ...barAt(range, scrollView),
  };
}

/** The passage selected in one answer of a sticky, and where to put the bar. */
export function findAnswerPassage(scrollView: HTMLElement | null): { passage: Passage; x: number; y: number } | null {
  const range = selectedRange();
  if (!range || !scrollView) {
    return null;
  }
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const answer = start?.closest<HTMLElement>(".sticky .answer");
  if (!answer || !scrollView.contains(answer)) {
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
    ...barAt(range, scrollView),
  };
}
