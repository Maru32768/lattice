/**
 * Pure overlay logic (no live page state): snippet preparation, line-break splitting,
 * sanitizing translated HTML, and deterministic display assignment.
 *
 * Adapted from Mazelingo's content-logic (MIT License, Copyright (c) 2026 Yeq6X).
 */
import { actionFor, isModified, isSpace, passesOn, type Bindings, type KeySeq, type KeyStep } from "../lib/keymap.ts";
import {
  assignTranslated,
  endsSpaced,
  hashString,
  isCjkDominant,
  isWrittenIn,
  pageTarget,
  sentenceDifficulty,
  translatedShare,
  type Target,
} from "../lib/mixedBase.ts";
import { isAtom, isIgnored } from "./dom.ts";

export { assignTranslated, endsSpaced, hashString, isCjkDominant, isWrittenIn, pageTarget, sentenceDifficulty, translatedShare, type Target };

const HTML_TAGS = /<[^>]*>/gu;
const UNIT_END = /[。．.!！?？…」』）)]$/u;
const BREAKS = /(?:\r\n|\n|<br\b[^>]*>)(?:[ \t]*(?:\r\n|\n|<br\b[^>]*>))*/giu;
const ONE_BREAK = /\r\n|\n|<br\b[^>]*>/giu;

export const ALLOWED_TAGS = new Set(["a", "b", "i", "em", "strong", "span", "img", "br", "code", "s", "u", "mark", "sub", "sup", "kbd"]);

/** Split at blank lines always, and at single newlines/<br> after sentence-ending punctuation. */
export function splitByLineBreaks(html: string): { parts: string[]; separators: string[] } {
  const raw: string[] = [],
    rawSep: string[] = [];
  let last = 0;
  for (const m of html.matchAll(BREAKS)) {
    const count = (m[0].match(ONE_BREAK) ?? []).length;
    const prev = html.slice(last, m.index).replace(HTML_TAGS, "").trimEnd();
    if (count >= 2 || UNIT_END.test(prev)) {
      raw.push(html.slice(last, m.index));
      rawSep.push(m[0]);
      last = m.index + m[0].length;
    }
  }
  raw.push(html.slice(last));
  const parts: string[] = [],
    separators: string[] = [];
  let pending = "";
  raw.forEach((p, i) => {
    if (p.trim()) {
      if (parts.length > 0) {
        separators.push(pending);
      }
      parts.push(p);
      pending = "";
    }
    if (i < rawSep.length) {
      pending += rawSep[i];
    }
  });
  return { parts, separators };
}

const safeUrl = (v: string, allowData: boolean) => {
  const s = v.trim().replace(/[\p{C}\s]+/gu, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(s)?.[1]?.toLowerCase();
  if (allowData && /^data:image\//iu.test(s)) {
    return true;
  }
  return scheme === undefined || scheme === "http" || scheme === "https";
};

/** LLM output is untrusted HTML: keep a few inline tags, only http(s) links, no handlers. */
export function sanitize(html: string, doc: Document = document): string {
  const tpl = doc.createElement("template");
  tpl.innerHTML = html;
  const walk = (parent: ParentNode) => {
    for (const el of Array.from(parent.children)) {
      walk(el);
      const name = el.tagName.toLowerCase();
      if (!ALLOWED_TAGS.has(name)) {
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      for (const a of Array.from(el.attributes)) {
        const n = a.name.toLowerCase();
        const keep =
          (name === "a" && n === "href" && safeUrl(a.value, false)) ||
          (name === "img" && n === "src" && safeUrl(a.value, true)) ||
          (name === "img" && n === "alt");
        if (!keep) {
          el.removeAttribute(a.name);
        }
      }
    }
  };
  walk(tpl.content);
  const div = doc.createElement("div");
  div.append(tpl.content);
  return div.innerHTML;
}

const ATOM = /⟦(\d+)⟧/gu;

/** Whether a translation still has every atom of its source: one it lost would vanish from the page with it. */
export function keepsAtoms(source: string, translation: string): boolean {
  const have = new Set(Array.from(translation.matchAll(ATOM), (m) => m[1]));
  return Array.from(source.matchAll(ATOM)).every((m) => have.has(m[1]));
}

/** Text for reading as it is: each atom as what it stands for (a formula's text; an image has none). */
export function withAtoms(text: string, atomText: (n: number) => string): string {
  return text.replace(ATOM, (_, n: string) => atomText(Number(n)));
}

/**
 * Snippet HTML sent for translation: the block's inline markup with attributes stripped
 * (except a[href]) and atoms (images, icons) replaced by ⟦n⟧ in token order.
 */
export function snippetHtml(block: Element): string {
  const doc = block.ownerDocument;
  let atoms = 0;
  const clone = (n: Node): Node | null => {
    if (n instanceof Text) {
      return doc.createTextNode(n.data);
    }
    if (!(n instanceof Element) || isIgnored(n)) {
      return null;
    }
    if (isAtom(n)) {
      return doc.createTextNode(`⟦${++atoms}⟧`);
    }
    const el = doc.createElement(ALLOWED_TAGS.has(n.tagName.toLowerCase()) ? n.tagName.toLowerCase() : "span");
    const href = n.tagName.toLowerCase() === "a" ? n.getAttribute("href") : null;
    if (href && safeUrl(href, false)) {
      el.setAttribute("href", href);
    }
    n.childNodes.forEach((c) => {
      const k = clone(c);
      if (k) {
        el.append(k);
      }
    });
    return el;
  };
  const root = doc.createElement("div");
  block.childNodes.forEach((c) => {
    const k = clone(c);
    if (k) {
      root.append(k);
    }
  });
  return root.innerHTML;
}

export function plainText(html: string, doc: Document = document): string {
  const tpl = doc.createElement("template");
  tpl.innerHTML = html;
  return tpl.content.textContent ?? "";
}

/** Each block's units from the answers for all their parts, in order; null for a block with any part unanswered. */
export function unitsByBlock<U>(blocks: { parts: string[] }[], answers: (U[] | null)[]): (U[] | null)[] {
  let offset = 0;
  return blocks.map(({ parts }) => {
    const mine = answers.slice(offset, offset + parts.length);
    offset += parts.length;
    return mine.length === parts.length && mine.every((a) => a?.length) ? (mine.flat() as U[]) : null;
  });
}

/** The keys a browser prints on, by its own preview and by the system's dialog. */
export const opensBrowserPrint = (key: string) => key === "Ctrl+P" || key === "Ctrl+Shift+P";

/**
 * Whether the overlay takes a key before the page sees it: a second key, a repeat of one, or a Ctrl /
 * Alt key or Space, which have a browser default to suppress (Ctrl+S, paging). Any other key of ours
 * goes once the page has had it, if the page did not preventDefault (sites with their own "/" or "j" keep them).
 * A sequence that passes its last key on leaves that key to the page.
 */
export const takesBeforePage = (seq: KeySeq, key: string, step: KeyStep) =>
  !passesOn(step) && (seq.first != null || isModified(key) || isSpace(key) || (step.kind === "run" && !!step.action.repeat));

/** Exercise editors (Monaco, CodeMirror, xterm.js), whose keys are all the exercise's own. */
const EXERCISE_EDITORS = ".monaco-editor, .cm-editor, .xterm";
export const inExerciseEditor = (t: EventTarget | null | undefined) => t instanceof Element && !!t.closest(EXERCISE_EDITORS);

/** The prefix in the page's bindings, from `<prefix> <prefix>`, whose keys are fixed. */
export const prefixOf = (b: Bindings) => b.sendPrefix?.[0]?.split(" ")[0];

/**
 * With exercise keys protected, whether a key still goes to the app: the palette's Ctrl+P, the prefix, the key after
 * it, and a repeat of a repeating prefix action within its window. Every other key, Ctrl+W and Ctrl+J among them, is the exercise's.
 */
export function reachesAppInExercise(b: Bindings, seq: KeySeq, key: string, now: number) {
  const prefix = prefixOf(b);
  if (key === "Ctrl+P") {
    return true;
  }
  if (prefix == null) {
    return false;
  }
  if (seq.first === prefix || (seq.first == null && key === prefix)) {
    return true;
  }
  return seq.repeat?.first === prefix && now < seq.repeat.until && !!actionFor(b, `${prefix} ${key}`, "doc")?.repeat;
}
