// In-app back / forward (H4): where the user was in the shell (scope, the focused tab's document or view),
// as a bounded stack with a cursor, like a browser's history.
import type { Scope } from "../library/library";
import { docOf, type Doc, type Id, type Tab } from "../layout/layout.ts";

/** The focused tab and what it showed. `key` tells documents apart: a page by its explicit navigations (`seq`), not the page's own. */
export interface PlaceDoc {
  tab: Id;
  key: string;
  doc: Doc;
}

export interface Place {
  scope: Scope;
  doc?: PlaceDoc;
}

export interface History {
  stack: Place[];
  /** The current place in `stack`; -1 while empty. */
  at: number;
}

export const NO_HISTORY: History = { stack: [], at: -1 };
export const HISTORY_LIMIT = 50;

export function placeDoc(t: Tab): PlaceDoc {
  switch (t.kind) {
    case "reader":
      return { tab: t.id, key: `r${t.articleId}`, doc: { kind: "reader", articleId: t.articleId } };
    case "page":
      return { tab: t.id, key: `p${t.id}.${t.seq}`, doc: { kind: "page", url: t.url, title: t.title, saved: t.saved } };
    case "settings":
      return { tab: t.id, key: `settings.${t.section ?? ""}`, doc: { kind: "settings", section: t.section } };
    case "knowledge":
    case "import":
      return { tab: t.id, key: `${t.kind}.${t.tab ?? ""}`, doc: { kind: t.kind, tab: t.tab } as Doc };
    case "research":
      return { tab: t.id, key: `research${t.id}`, doc: { kind: "research", threadId: t.threadId } };
    default:
      return { tab: t.id, key: t.kind, doc: docOf(t) };
  }
}

/** Two places are the same visit when this is equal. */
export const placeKey = (p: Place) => JSON.stringify([p.scope, p.doc?.key ?? null]);

/** A new place: the forward entries go, the oldest beyond the limit too; the same place again is no new entry. */
export function visit(h: History, p: Place): History {
  const cur = h.stack[h.at];
  if (cur && placeKey(cur) === placeKey(p)) {
    return h;
  }
  const stack = [...h.stack.slice(0, h.at + 1), p].slice(-HISTORY_LIMIT);
  return { stack, at: stack.length - 1 };
}

/** Where a back / forward step actually arrived (a document may reopen under a new key): it takes the current entry's place. */
export function arrived(h: History, p: Place): History {
  if (h.at < 0) {
    return visit(h, p);
  }
  return { ...h, stack: h.stack.map((x, i) => (i === h.at ? p : x)) };
}

/** One step back (-1) or forward (1); null at either end. */
export function go(h: History, d: 1 | -1): History | null {
  const at = h.at + d;
  return at >= 0 && at < h.stack.length ? { ...h, at } : null;
}

export const canGo = (h: History, d: 1 | -1) => go(h, d) != null;
