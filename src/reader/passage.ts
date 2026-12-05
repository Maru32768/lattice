import { findPassage, type Passage } from "./stickies";
import { CONTEXT_CHARS, collapse, type QuoteContext } from "../vocab/vocab";

/** What is not the text that a passage was selected from. */
export const NOT_SELECTED = "button, textarea, .blk-label, .pop";

/** The text of `within` right before `range` and right after it, the text there being the same as `passageIn` reads. */
export function contextOf(range: Range, within: Element): Pick<Passage, "quotePrefix" | "quoteSuffix"> {
  const side = (before: boolean) => {
    const [node, offset] = before ? [range.startContainer, range.startOffset] : [range.endContainer, range.endOffset];
    if (!within.contains(node)) {
      return "";
    }
    const r = document.createRange();
    r.selectNodeContents(within);
    if (before) {
      r.setEnd(node, offset);
    } else {
      r.setStart(node, offset);
    }
    const text = r.cloneContents();
    // A list item's marker is not in the text 単語を登録 reads the sentence from: a prefix with it would fit no place there.
    text.querySelectorAll(`${NOT_SELECTED}, .marker`).forEach((e) => e.remove());
    // By code points: a cut between the two halves of one would leave one the backend cannot read.
    const chars = [...collapse(text.textContent)];
    return (before ? chars.slice(-CONTEXT_CHARS) : chars.slice(0, CONTEXT_CHARS)).join("");
  };
  return { quotePrefix: side(true), quoteSuffix: side(false) };
}

/** The passage in `within`'s text that starts in `from`'s, as the reader selected it with `context` around it. */
export function passageIn(from: Element, within: Element, quote: string, context: QuoteContext) {
  const want = quote.replace(/\s+/g, "").length;
  const nodes: Text[] = [];
  let own = 0;
  let after = 0;
  const walk = document.createTreeWalker(within, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n instanceof Element ? (n.matches(NOT_SELECTED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT),
  });
  walk.currentNode = from;
  for (let n = walk.nextNode() as Text | null; n && after < want; n = walk.nextNode() as Text | null) {
    if (from.contains(n)) {
      own++;
    } else {
      after += n.data.replace(/\s+/g, "").length;
    }
    nodes.push(n);
  }
  const boxes = nodes.map(boxOf);
  const found = findPassage(
    nodes.map((n) => n.data),
    own,
    quote,
    boxes.map((box, i) => i > 0 && box !== boxes[i - 1]),
    context,
  );
  if (!found) {
    return null;
  }
  const [[start, startAt], [end, endAt]] = found;
  const range = document.createRange();
  range.setStart(nodes[start]!, startAt);
  range.setEnd(nodes[end]!, endAt);
  return range;
}

/** The nearest element of `node`'s that is not laid out in a line with the text around it. */
function boxOf(node: Node) {
  let el = node.parentElement!;
  while (el.parentElement && getComputedStyle(el).display.startsWith("inline")) {
    el = el.parentElement;
  }
  return el;
}
