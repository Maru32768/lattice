import type { ArticleEncounters, EncounterConcept, EncounterVocab } from "../api";

/** The due concepts and words met under one spelling, answered together in one popup. */
export interface EncounterGroup {
  /** As the first of them spells it. */
  term: string;
  concepts: EncounterConcept[];
  vocab: EncounterVocab[];
}

export const conceptKey = (c: EncounterConcept) => `c${c.id}`;
export const vocabKey = (v: EncounterVocab) => `v${v.id}`;

/** The due ones not answered yet (`done` by key), grouped by their term ignoring case, in the order they come. */
export function groupDue(e: ArticleEncounters, done: ReadonlySet<string>): EncounterGroup[] {
  const groups = new Map<string, EncounterGroup>();
  const group = (term: string) => {
    const key = term.toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { term, concepts: [], vocab: [] };
      groups.set(key, g);
    }
    return g;
  };
  e.concepts.filter((c) => c.due && !done.has(conceptKey(c))).forEach((c) => group(c.term).concepts.push(c));
  e.vocab.filter((v) => !done.has(vocabKey(v))).forEach((v) => group(v.term).vocab.push(v));
  return [...groups.values()];
}

const word = (c: string | undefined) => c != null && /[A-Za-z0-9_]/.test(c);

/** Where `term` stands alone in `text`, ignoring case, as the backend finds it: an ASCII term not inside a longer word. */
export function findTerm(text: string, term: string): number {
  if (!term) {
    return -1;
  }
  // Compared piece by piece, not on the whole text lowered: lowering can lengthen it (İ), and the offset is into `text`.
  const t = term.toLowerCase();
  const ascii = [...t].every((c) => c.charCodeAt(0) < 128);
  for (let i = 0; i + term.length <= text.length; i++) {
    if (text.slice(i, i + term.length).toLowerCase() === t && (!ascii || (!word(text[i - 1]) && !word(text[i + term.length])))) {
      return i;
    }
  }
  return -1;
}

/**
 * The first place of `term` in `root`'s text, as a range. shortcut: a term split across elements (part of it a link or
 * code) is not found there; upgrade to matching over joined text nodes if that misses real terms.
 */
export function firstRange(root: Node, term: string): Range | null {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    // The pop-ups and marks the Reader adds over the text are not the article's. A mark on a link would take its click.
    acceptNode: (n) => (n.parentElement?.closest("button, .pop, code, pre, a") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const at = findTerm(n.textContent ?? "", term);
    if (at >= 0) {
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + term.length);
      return r;
    }
  }
  return null;
}

/** Each Reader's marks; one highlight holds all of them, as with the stickies'. */
const marks = new Map<object, Range[]>();

function paint() {
  if (typeof CSS === "undefined" || !CSS.highlights) {
    return;
  }
  CSS.highlights.set("encounter", new Highlight(...[...marks.values()].flat()));
}

/** Marks `ranges` as `owner`'s; none clears them. */
export function setMarks(owner: object, ranges: Range[]) {
  if (ranges.length) {
    marks.set(owner, ranges);
  } else {
    marks.delete(owner);
  }
  paint();
}

/** The range among `ranges` drawn under point (x, y). */
export function rangeAt<T extends { range: Range }>(items: T[], x: number, y: number): T | undefined {
  return items.find(({ range }) => [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom));
}
