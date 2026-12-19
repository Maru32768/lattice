import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MIN_SIZE,
  activate,
  activeTab,
  allTabs,
  applyTransferHandoff,
  askTab,
  close,
  closePane,
  closeWhere,
  cycle,
  docFromTransfer,
  docOf,
  dropOn,
  even,
  focus,
  focusedPane,
  grow,
  keyedOpen,
  move,
  navigated,
  open,
  openBehind,
  openTool,
  pageByKey,
  panes,
  parse,
  parseDesk,
  parseTransfer,
  pickReaderLang,
  resize,
  savedArticleOf,
  serialize,
  single,
  split,
  stripTab,
  swap,
  tabById,
  toggleZoom,
  transferOf,
  unzoom,
  webviewKeys,
  type PageTab,
  type Workspace,
} from "./layout.ts";

const reader = (articleId: number) => ({ kind: "reader" as const, articleId });
const page = (url: string) => ({ kind: "page" as const, url });
/** Article ids (or URLs) of the panes' tabs, with the active one starred, in reading order. */
const picture = (l: Workspace) =>
  panes(l.root).map((p) =>
    p.tabs.map((t) => `${t.kind === "reader" ? t.articleId : t.kind === "page" ? t.url : t.kind}${t.id === p.active ? "*" : ""}`).join(" "),
  );

test("savedArticleOf resolves Readers and saved Pages only", () => {
  let l = open(single(), reader(7));
  l = open(l, { ...page("a"), saved: 8 }, "new");
  l = open(l, page("b"), "new");
  l = open(l, { kind: "settings" }, "new");
  assert.deepEqual(allTabs(l).map(savedArticleOf), [7, 8, null, null]);
  assert.equal(savedArticleOf(undefined), null);
});

test("keyedOpen replays with one key, respects insertion slots and preserves transferred webviews", () => {
  const l = open(single(), reader(1));
  const step = keyedOpen(page("a"), "new", l.focused, 0);
  const next = step(l);
  assert.deepEqual(step(l), next);
  assert.deepEqual(picture(next), ["a* 1"]);
  const transferred = keyedOpen({ ...page("b"), key: "from-window" }, "behind")(next);
  assert.deepEqual(webviewKeys(transferred), [...webviewKeys(next), "from-window"]);
  assert.deepEqual(picture(transferred), ["a* b 1"]);
  assert.deepEqual(webviewKeys(keyedOpen(page("c"), "active")(next)), webviewKeys(next));
});

test("openBehind: links opened from a page line up after it in click order, and the page stays in front", () => {
  let l = open(open(single(), page("https://a.test/")), reader(9), "new");
  const source = activeTab(focusedPane(l))!.id;
  l = activate(l, focusedPane(l).tabs[0].id);
  const a = focusedPane(l).tabs[0].id;
  l = openBehind(l, page("https://b.test/1"), a);
  l = openBehind(l, page("https://b.test/2"), a);
  assert.deepEqual(picture(l), ["https://a.test/* https://b.test/1 https://b.test/2 9"]);
  l = openBehind(l, reader(7), source);
  assert.deepEqual(picture(l), ["https://a.test/* https://b.test/1 https://b.test/2 9 7"], "after the tab that opened it");
  assert.equal(openBehind(l, page("https://x.test/"), 999), l, "a closed source opens nothing");
  assert.deepEqual(picture(open(l, reader(8), "behind")), ["https://a.test/* https://b.test/1 https://b.test/2 8 9 7"], "behind the active tab");
  assert.deepEqual(picture(open(single(), reader(8), "behind")), ["8*"], "an empty pane shows it");
});

test("open: fills the empty pane, then replaces the active tab; a new tab goes right after it", () => {
  let l = open(single(), reader(1));
  assert.deepEqual(picture(l), ["1*"]);
  l = open(l, reader(2));
  assert.deepEqual(picture(l), ["2*"], "the active tab is replaced, not added");
  assert.equal(panes(l.root)[0].tabs[0].id, 2, "the tab keeps its id across the replacement");
  l = open(l, reader(3), "new");
  l = activate(l, 2);
  l = open(l, reader(4), "new");
  assert.deepEqual(picture(l), ["2 4* 3"]);
  const same = open(l, reader(4));
  assert.equal(same, l, "already showing it: unchanged");
  l = open(l, reader(5), "new", undefined, 0);
  assert.deepEqual(picture(l), ["5* 2 4 3"], "a tab dropped from another window takes its slot");
  l = open(l, reader(6), "new", undefined, 99);
  assert.deepEqual(picture(l), ["5 2 4 3 6*"], "a slot past the end appends");
});

test("pickReaderLang: one tab's pick leaves the other tabs' Readers as they were, and its page keeps it for the tab's next Reader", () => {
  let l = open(single(), reader(1));
  l = split(l, 1, "row");
  l = open(l, reader(2), "active", l.focused);
  const [a, b] = allTabs(l).map((t) => t.id);
  const was = { mode: "mixed" as const, percent: 70 };
  l = pickReaderLang(l, a, { mode: "original", percent: 70 }, was);
  const langOf = (id: number) => {
    const t = tabById(l, id)?.tab;
    return t?.kind === "reader" || t?.kind === "page" ? t.readerLang : undefined;
  };
  assert.deepEqual(langOf(a), { mode: "original", percent: 70 });
  assert.deepEqual(langOf(b), was, "the other pane keeps what it showed");
  l = open(l, page("https://example.com/"), "active", tabById(l, a)!.pane.id);
  l = open(l, reader(3), "active", tabById(l, a)!.pane.id);
  assert.deepEqual(langOf(a), { mode: "original", percent: 70 }, "kept through the page the tab showed");
  l = open(l, reader(4), "new", tabById(l, b)!.pane.id);
  assert.equal(langOf(allTabs(l).find((t) => t.kind === "reader" && t.articleId === 4)!.id), undefined, "a new tab follows the last pick");
});

test("open: a page in its own tab keeps the webview (same id) and bumps seq; the same URL is a no-op", () => {
  let l = open(single(), page("https://a.example/"));
  const t = activeTab(focusedPane(l))!;
  assert.equal(t.kind, "page");
  assert.equal(t.kind === "page" && t.seq, 1);
  l = open(l, { ...page("https://b.example/"), title: "B", saved: 7 });
  const t2 = activeTab(focusedPane(l))!;
  assert.equal(t2.id, t.id);
  assert.deepEqual(t2.kind === "page" && [t2.seq, t2.title, t2.saved, t2.loading], [2, "B", 7, true]);
  assert.equal(open(l, page("https://b.example/")), l, "the same URL");
  assert.equal(open(l, { ...page("https://b.example/x"), saved: 7 }), l, "redirected: the saved article is the one already shown");
  assert.notEqual(open(l, { ...page("https://b.example/"), focus: "jump" }), l, "a jump inside the page navigates again");
});

test("open: a Reader in place of a page keeps its webview, and the tab's next page opens in it", () => {
  let l = open(single(), page("https://a.example/"));
  const p = activeTab(focusedPane(l))!;
  assert.ok(p.kind === "page");
  l = open(open(l, reader(1)), reader(2));
  assert.deepEqual(webviewKeys(l), [p.key], "kept while the Reader moves to another article");
  l = open(l, { ...page("https://a.example/"), saved: 1 });
  const back = activeTab(focusedPane(l))!;
  assert.deepEqual(
    back.kind === "page" && [back.id, back.key, back.seq, back.fromReader],
    [p.id, p.key, p.seq + 1, true],
    "the same webview, told to open again as the Reader's page",
  );
  assert.equal(p.fromReader, false, "a page that replaced no Reader");
  const restored = activeTab(focusedPane(parse(serialize(l))!))!;
  assert.ok(restored.kind === "page" && !restored.fromReader, "not stored: after a reload of the UI the page keeps its scroll");
  const next = activeTab(focusedPane(open(l, page("https://b.example/"))))!;
  assert.equal(next.kind === "page" && next.fromReader, false, "a page replacing that page");
  assert.deepEqual(webviewKeys(close(open(l, reader(1)), p.id)), [], "the tab closing takes it");
  const arrived = open(open(open(single(), page("https://a.example/")), reader(1)), { ...page("https://b.example/"), key: "theirs" });
  assert.deepEqual(webviewKeys(arrived), ["theirs"], "a page from another window brings its own, and the hidden one goes");
  const theirs = activeTab(focusedPane(arrived))!;
  assert.equal(theirs.kind === "page" && theirs.fromReader, false, "and it is not the Reader's page");
});

test("open: a jump in a Reader that was a page is a new request, not the one the tab's Reader had before", () => {
  const jump = (articleId: number, block: number) => ({ ...reader(articleId), focus: { block, label: "", terms: [], tone: "cite" as const } });
  const seqOf = (l: Workspace) => {
    const t = activeTab(focusedPane(l))!;
    return t.kind === "reader" ? t.focus?.seq : undefined;
  };
  let l = open(single(), jump(1, 106));
  const first = seqOf(l);
  l = open(l, { ...page("https://a.example/"), saved: 1 });
  l = open(l, jump(1, 103));
  // The tab's Reader keeps its place under the request's seq, and would go back there for an equal one.
  assert.notEqual(seqOf(l), first);
  assert.notEqual(seqOf(open(l, jump(1, 102))), seqOf(l), "and a jump in the same Reader");
});

test("open: the page a Reader kept comes back at the URL it moved on to; another article loads in its webview", () => {
  let l = open(single(), { ...page("http://a.example/"), saved: 1 });
  const p = activeTab(focusedPane(l))!;
  assert.ok(p.kind === "page");
  // Redirected, then a link to a section of the page.
  l = navigated(l, p.id, { url: "https://a.example/#part", loading: false, canGoBack: false, canGoForward: false });
  const atPage = l;
  l = open(l, reader(1));
  const back = open(l, { ...page("http://a.example/"), title: "Article A", saved: 1 });
  const again = activeTab(focusedPane(back))!;
  assert.deepEqual(
    again.kind === "page" && [again.key, again.fromReader, again.url],
    [p.key, true, "https://a.example/#part"],
    "the same article, at the URL the webview shows",
  );
  // Not loaded, so no title comes: the webview's report of its URL keeps the article's.
  const shown = tabById(navigated(back, again.id, { url: "https://a.example/#part", loading: false, canGoBack: false, canGoForward: false }), again.id)!.tab;
  assert.equal(shown.kind === "page" && shown.title, "Article A");
  const other = activeTab(focusedPane(open(open(l, reader(2)), { ...page("https://b.example/"), saved: 2 })))!;
  assert.deepEqual(other.kind === "page" && [other.key, other.fromReader, other.url], [p.key, false, "https://b.example/"], "another article");

  // A link clicked just before the Reader: the article is the one the page was leaving.
  const leaving = navigated(atPage, p.id, { url: "https://c.example/", loading: true, canGoBack: true, canGoForward: false });
  const left = activeTab(focusedPane(open(open(leaving, reader(1)), { ...page("http://a.example/"), saved: 1 })))!;
  assert.deepEqual(left.kind === "page" && [left.fromReader, left.url], [false, "http://a.example/"], "the article's page loads again");

  // A PDF article shown at its own URL comes back as its saved original.
  let pdf = open(single(), { ...page("https://x.example/paper.pdf"), saved: 3 });
  pdf = open(pdf, reader(3));
  const original = activeTab(focusedPane(open(pdf, { ...page("http://lattice-pdf.localhost/3"), saved: 3 })))!;
  assert.deepEqual(original.kind === "page" && [original.fromReader, original.url], [false, "http://lattice-pdf.localhost/3"]);

  // Pages not in the library (the app passes `saved: null`) are told apart by URL alone.
  const x = open(single(), { ...page("https://x.example/"), saved: null });
  assert.notEqual(open(x, { ...page("https://y.example/"), saved: null }), x, "another such page opens");
  const y = activeTab(focusedPane(open(open(x, reader(1)), { ...page("https://y.example/"), saved: null })))!;
  assert.deepEqual(y.kind === "page" && [y.fromReader, y.url], [false, "https://y.example/"], "and is not the Reader's page");
});

test("close: the neighbour becomes active; the last tab removes the pane, except the root", () => {
  let l = open(open(open(single(), reader(1)), reader(2), "new"), reader(3), "new");
  l = activate(l, 3);
  l = close(l, 3);
  assert.deepEqual(picture(l), ["1 3*"], "closing the active tab shows the one after it");
  l = close(l, 4);
  assert.deepEqual(picture(l), ["1*"], "... or the one before");
  l = close(l, 2);
  assert.deepEqual(picture(l), [""], "the root pane stays, empty");
  assert.equal(focusedPane(l).id, 1);
});

test("split and merge: the new pane is empty and focused; same-direction splits become siblings", () => {
  let l = open(single(), reader(1));
  l = split(l, 1, "row");
  const [a, b] = panes(l.root);
  assert.deepEqual(picture(l), ["1*", ""]);
  assert.equal(l.focused, b.id);
  l = open(l, reader(2));
  assert.deepEqual(picture(l), ["1*", "2*"]);
  l = split(l, a.id, "row");
  assert.equal(l.root.kind === "split" && l.root.children.length, 3, "a sibling, not a nested split");
  assert.deepEqual(l.root.kind === "split" && l.root.sizes, [0.25, 0.25, 0.5]);
  l = split(l, b.id, "column");
  const nested = l.root.kind === "split" && l.root.children[2];
  assert.equal(nested && nested.kind === "split" && nested.dir, "column", "a different direction nests");
  assert.equal(panes(l.root).length, 4);

  l = closePane(l, l.focused);
  assert.equal(panes(l.root).length, 3);
  assert.equal(l.root.kind === "split" && l.root.children[2].kind, "pane", "a split left with one child collapses into it");
  assert.equal(l.focused, b.id, "focus moves to the pane that took the place");
  l = closePane(l, a.id);
  l = closePane(l, panes(l.root).find((p) => !p.tabs.length)!.id);
  assert.equal(l.root.kind, "pane");
  assert.deepEqual(picture(l), ["2*"]);
  assert.equal(closePane(l, l.focused), l, "the only pane stays");
  assert.equal(closePane(l, 99), l);
});

test("close of the last tab in a split pane merges the pane away and refocuses", () => {
  let l = open(single(), reader(1));
  l = split(l, 1, "column");
  l = open(l, reader(2));
  l = close(l, tabById(l, 5)!.tab.id);
  assert.equal(l.root.kind, "pane");
  assert.deepEqual(picture(l), ["1*"]);
  assert.equal(l.focused, 1);
});

test("move: within a pane reorders around the gap; across panes shows it there and drops an emptied pane", () => {
  let l = open(open(open(single(), reader(1)), reader(2), "new"), reader(3), "new");
  l = move(l, 3, 1, 3);
  assert.deepEqual(picture(l), ["1 3 2*"]);
  l = move(l, 3, 1, 0);
  assert.deepEqual(picture(l), ["2* 1 3"]);
  l = split(l, 1, "row");
  const right = l.focused;
  l = move(l, 2, right, 0);
  assert.deepEqual(picture(l), ["2* 3", "1*"]);
  assert.equal(l.focused, right);
  l = move(l, 4, right, 1);
  l = move(l, 3, right, 0);
  assert.deepEqual(picture(l), ["2* 1 3"], "the emptied left pane is gone");
  assert.equal(l.root.kind, "pane");
});

test("dropOn: a body's center takes the tab at the end, an edge splits that pane on its side and puts the tab there", () => {
  let l = open(open(open(single(), reader(1)), reader(2), "new"), reader(3), "new");
  const id = (a: number) => allTabs(l).find((t) => t.kind === "reader" && t.articleId === a)!.id;
  const first = panes(l.root)[0].id;
  assert.equal(dropOn(l, id(3), first, "center"), l, "its own pane's center: nothing");
  l = dropOn(l, id(3), first, "right");
  assert.deepEqual(picture(l), ["1* 2", "3*"]);
  assert.equal(l.root.kind === "split" && l.root.dir, "row");
  l = dropOn(l, id(1), l.focused, "center");
  assert.deepEqual(picture(l), ["2*", "3 1*"]);
  l = dropOn(l, id(2), l.focused, "top");
  assert.deepEqual(picture(l), ["2*", "3 1*"], "the emptied pane is gone, the new one above");
  assert.equal(l.root.kind === "split" && l.root.dir, "column");
  l = dropOn(l, id(3), panes(l.root)[1].id, "left");
  assert.deepEqual(picture(l), ["2*", "3*", "1*"]);
  const bottom = l.root.kind === "split" && l.root.children[1];
  assert.equal(bottom && bottom.kind === "split" && bottom.dir, "row", "split off on the left, in its own row");
  assert.equal(focusedPane(l).tabs[0].id, id(3));
  assert.equal(dropOn(l, 99, first, "left"), l, "an unknown tab");

  let m = open(open(open(single(), reader(1)), reader(2), "new"), reader(3), "new");
  m = dropOn(m, 4, 1, "right");
  m = dropOn(m, 3, m.focused, "left");
  assert.deepEqual(picture(m), ["1*", "2*", "3*"]);
  assert.deepEqual(m.root.kind === "split" && m.root.sizes, [0.5, 0.25, 0.25], "split off on the left of a pane in a row: a sibling before it");
});

test("cycle wraps; focus ignores unknown panes", () => {
  let l = open(open(open(single(), reader(1)), reader(2), "new"), reader(3), "new");
  l = cycle(l, 1);
  assert.deepEqual(picture(l), ["1* 2 3"]);
  l = cycle(l, -1);
  assert.deepEqual(picture(l), ["1 2 3*"]);
  assert.equal(focus(l, 42), l);
  assert.equal(cycle(open(single(), reader(1)), 1).focused, 1);
});

test("resize sets a child's fraction, its neighbour takes the rest, and both stop at MIN_SIZE", () => {
  let l = split(open(single(), reader(1)), 1, "row");
  const id = l.root.kind === "split" ? l.root.id : -1;
  const pct = () => l.root.kind === "split" && l.root.sizes.map((s) => Math.round(s * 100));
  l = resize(l, id, 0, 0.7);
  assert.deepEqual(pct(), [70, 30]);
  l = resize(l, id, 0, 1);
  const [lo, hi] = [Math.round(MIN_SIZE * 100), Math.round(100 - MIN_SIZE * 100)];
  assert.deepEqual(pct(), [hi, lo]);
  l = resize(l, id, 0, -5);
  assert.deepEqual(pct(), [lo, hi]);
  assert.deepEqual(resize(l, id, 5, 0.5), l, "no such child");
});

/** Articles 1, 2, 3 side by side, the last pane focused. */
function threeAcross() {
  let l = open(single(), reader(1));
  l = open(split(l, l.focused, "row"), reader(2));
  return open(split(l, l.focused, "row"), reader(3));
}
const pct = (l: Workspace) => (l.root.kind === "split" ? l.root.sizes.map((s) => Math.round(s * 100)) : []);
const zoomedTwo = () => toggleZoom(open(split(open(single(), reader(1)), 1, "row"), reader(2)));

test("toggleZoom zooms the focused pane and ends it; neither is saved", () => {
  const on = zoomedTwo();
  assert.equal(on.zoomed, on.focused);
  assert.equal(toggleZoom(on).zoomed, undefined);
  assert.equal(parse(serialize(on))?.zoomed, undefined);
  assert.equal(serialize(on), serialize(toggleZoom(on)), "the saved layout does not change");
  assert.equal(unzoom(on).zoomed, undefined);
  const off = unzoom(on);
  assert.equal(unzoom(off), off, "nothing to end: unchanged");
});

test("a split, a pane closing, a tab leaving for another pane and moving to another pane all end the zoom", () => {
  const on = zoomedTwo();
  const [left, right] = panes(on.root);
  assert.equal(split(on, on.focused, "row").zoomed, undefined, "split");
  assert.equal(closePane(on, on.focused).zoomed, undefined, "close");
  assert.equal(close(on, activeTab(right)!.id).zoomed, undefined, "the pane's last tab closes it");
  assert.equal(focus(on, left.id).zoomed, undefined, "the focus moves");
  assert.equal(activate(on, activeTab(left)!.id).zoomed, undefined, "a tab in another pane is shown");
  assert.equal(open(on, reader(5), "active", left.id).zoomed, undefined, "a document opens in another pane");
  assert.equal(move(on, activeTab(right)!.id, left.id, 0).zoomed, undefined, "a tab moves out, closing its pane");
  assert.equal(swap(on, 1).zoomed, undefined, "swap");
});

test("what stays in the zoomed pane leaves the zoom alone", () => {
  const on = zoomedTwo();
  assert.equal(open(on, reader(7), "new").zoomed, on.focused, "a new tab in it");
  assert.equal(cycle(open(on, reader(7), "new"), 1).zoomed, on.focused, "another of its tabs");
  assert.equal(close(open(on, reader(7), "new"), activeTab(focusedPane(on))!.id).zoomed, on.focused, "one of its tabs closing");
  assert.equal(focus(on, on.focused), on, "the focus staying");
});

test("previous is the pane focused before, through a split too; an unknown one goes nowhere", () => {
  const one = open(single(), reader(1));
  assert.equal(one.previous, undefined);
  const two = split(one, 1, "row");
  assert.equal(two.previous, 1, "a split moves the focus to the new pane");
  const back = focus(two, 1);
  assert.equal(back.previous, two.focused);
  assert.equal(focus(back, back.previous).focused, two.focused);
  const closed = closePane(two, 1);
  assert.equal(focus(closed, closed.previous!), closed, "that pane is gone");
});

test("grow moves the border on that side; at the split's edge the other one, which shrinks the pane", () => {
  const l = even(threeAcross());
  const [first, middle] = panes(l.root);
  assert.deepEqual(pct(l), [33, 33, 33]);
  assert.deepEqual(pct(grow(l, "left", 0.1)), [33, 23, 43], "the last pane grows to its left");
  assert.deepEqual(pct(grow(l, "right", 0.1)), [33, 43, 23], "... and has only that border to move right: it shrinks");
  const second = focus(l, middle.id);
  assert.deepEqual(pct(grow(second, "left", 0.1)), [23, 43, 33], "a middle pane grows either way");
  assert.deepEqual(pct(grow(second, "right", 0.1)), [33, 43, 23]);
  const leftmost = focus(l, first.id);
  assert.deepEqual(pct(grow(leftmost, "right", 0.1)), [43, 23, 33]);
  assert.deepEqual(pct(grow(leftmost, "left", 0.1)), [23, 43, 33], "the first pane shrinks when moved left");
  assert.deepEqual(pct(grow(leftmost, "left", 0.9)), [15, 52, 33], "stops at MIN_SIZE");
});

test("grow uses the innermost split on its axis, and nothing without one", () => {
  let l = open(single(), reader(1));
  l = open(split(l, l.focused, "row"), reader(2));
  const across = l.root.kind === "split" ? l.root.id : -1;
  l = open(split(l, l.focused, "column"), reader(3));
  const column = l.root.kind === "split" ? l.root.children[1] : undefined;
  const sizesOf = (w: Workspace, id: number) => {
    const walk = (n: Workspace["root"]): number[] | undefined => (n.kind === "pane" ? undefined : n.id === id ? n.sizes : n.children.map(walk).find((s) => s));
    return walk(w.root)?.map((s) => Math.round(s * 100));
  };
  const down = grow(l, "up", 0.1);
  assert.deepEqual(sizesOf(down, column!.id), [40, 60], "the stacked split");
  assert.deepEqual(sizesOf(down, across), [50, 50], "not the split around it");
  assert.deepEqual(sizesOf(grow(l, "left", 0.1), across), [40, 60], "the row around it, for the other axis");
  const alone = toggleZoom(open(single(), reader(1)));
  assert.equal(grow(alone, "left", 0.1), alone, "no split at all");
  assert.equal(grow(toggleZoom(l), "up", 0.1).zoomed, undefined, "a grow would not show under the zoom: it ends");
});

test("swap trades the focused pane's tabs with its neighbour's, wrapping; the focus goes with them", () => {
  const l = threeAcross();
  const [a, b, c] = panes(l.root).map((p) => p.id);
  const before = activeTab(focusedPane(l));
  const next = swap(l, 1);
  assert.deepEqual(picture(next), ["3*", "2*", "1*"], "after the last comes the first");
  assert.equal(next.focused, a);
  assert.equal(activeTab(focusedPane(next)), before);
  const prev = swap(l, -1);
  assert.deepEqual(picture(prev), ["1*", "3*", "2*"]);
  assert.equal(prev.focused, b);
  assert.equal(prev.previous, c);
  assert.deepEqual(pct(swap(even(l), 1)), pct(even(l)), "the places keep their sizes");
  const alone = open(single(), reader(1));
  assert.equal(swap(alone, 1), alone, "one pane: nothing to swap with");
});

test("even makes every split's children equal, nested ones too", () => {
  let l = open(single(), reader(1));
  l = split(split(l, l.focused, "row"), l.next, "column");
  const lopsided = resize(l, l.root.kind === "split" ? l.root.id : -1, 0, 0.8);
  const evened = even(lopsided);
  assert.deepEqual(pct(lopsided), [80, 20]);
  assert.deepEqual(pct(evened), [50, 50]);
  const nested = evened.root.kind === "split" ? evened.root.children[1] : undefined;
  assert.deepEqual(nested?.kind === "split" && nested.sizes, [0.5, 0.5]);
  assert.equal(even(toggleZoom(l)).zoomed, undefined);
});

test("navigated clears the title on another URL, and the saved article when a loaded page starts another document; a Reader tab ignores page events", () => {
  let l = open(single(), { ...page("https://a.example/"), title: "A", saved: 7 });
  const tab = () => activeTab(focusedPane(l)) as PageTab;
  // A redirect on the first load is still the article the tab was opened as.
  l = navigated(l, 2, { url: "https://a.example/", loading: true, canGoBack: false, canGoForward: false });
  l = navigated(l, 2, { url: "https://www.a.example/", loading: true, canGoBack: false, canGoForward: false });
  assert.equal(tab().saved, 7);
  l = navigated(l, 2, { url: "https://www.a.example/", loading: false, canGoBack: false, canGoForward: false });
  // An anchor or pushState is a new URL of the same article: clearing it here widened a chat scope picked on it.
  l = navigated(l, 2, { url: "https://www.a.example/#part", loading: false, canGoBack: true, canGoForward: false });
  assert.deepEqual([tab().title, tab().saved], ["", 7]);
  l = navigated(l, 2, { url: "https://www.a.example/#part", loading: true, canGoBack: true, canGoForward: false });
  assert.equal(tab().saved, 7, "a reload stays on the article");
  l = navigated(l, 2, { url: "https://www.a.example/#part", loading: false, canGoBack: true, canGoForward: false });
  l = navigated(l, 2, { url: "https://b.example/", loading: true, canGoBack: true, canGoForward: false });
  assert.deepEqual([tab().url, tab().loading, tab().canGoBack, tab().saved], ["https://b.example/", true, true, null], "another document left the article");
  const r = open(single(), reader(1));
  assert.equal(navigated(r, 2, { url: "x", loading: false, canGoBack: false, canGoForward: false }), r);
});

test("closeWhere drops every tab of a deleted article", () => {
  let l = open(open(single(), reader(1)), reader(2), "new");
  l = split(l, 1, "row");
  l = open(l, reader(1));
  l = closeWhere(l, (t) => t.kind === "reader" && t.articleId === 1);
  assert.deepEqual(picture(l), ["2*"]);
});

test("serialize round-trips the tree, drops runtime page state, and rejects other shapes", () => {
  let l = open(open(single(), reader(1)), { ...page("https://a.example/"), title: "A", saved: 7 }, "new");
  l = split(l, 1, "column");
  l = open(l, reader(3));
  l = navigated(l, 3, { url: "https://a.example/", loading: true, canGoBack: true, canGoForward: true });
  const back = parse(serialize(l))!;
  assert.deepEqual(picture(back), picture(l));
  assert.equal(back.focused, l.focused);
  assert.equal(back.next, l.next);
  const p = tabById(back, 3)!.tab;
  assert.deepEqual(p.kind === "page" && [p.title, p.seq, p.loading, p.saved, p.canGoBack], ["A", 0, false, 7, undefined], "its article, for its reading place");
  const before = tabById(l, 3)!.tab;
  assert.equal(p.kind === "page" && before.kind === "page" && p.key, before.kind === "page" && before.key, "the webview key survives a restart");
  const legacy = parse(
    JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "page", id: 2, url: "https://x.example/", title: "" }], active: 2 }, focused: 1 }),
  )!;
  assert.match(
    pageByKey(legacy, allTabs(legacy).map((t) => (t.kind === "page" ? t.key : ""))[0])!.key,
    /^[0-9a-z]{6,}$/,
    "a layout saved before keys gets a fresh one",
  );
  assert.equal(parse("nonsense"), null);
  assert.equal(parse(JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "video", id: 2 }], active: 2 }, focused: 1 })), null);
  assert.equal(
    parse(JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: 5 }], active: 99 }, focused: 1 })),
    null,
    "an unknown active tab is rejected",
  );
  assert.equal(
    parse(JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: 5 }], active: 2 }, focused: 42 })),
    null,
    "an unknown focused pane is rejected",
  );
});

test("a page keeps its webview key when replaced in place, and docOf carries it to another pane or window", () => {
  let l = open(single(), page("https://a.example/"));
  const a = activeTab(focusedPane(l))!;
  l = open(l, page("https://b.example/"));
  const b = activeTab(focusedPane(l))!;
  assert.equal(b.kind === "page" && b.key, a.kind === "page" && a.key, "same tab, same webview");
  l = open(l, page("https://c.example/"), "new");
  const c = activeTab(focusedPane(l))!;
  assert.notEqual(c.kind === "page" && c.key, a.kind === "page" && a.key, "a new tab gets its own webview");
  const moved = open(single(), docOf(c), "new");
  const m = activeTab(focusedPane(moved))!;
  assert.equal(m.kind === "page" && m.key, c.kind === "page" && c.key, "the doc of a page names its webview");
  assert.equal(m.kind === "page" && m.fromReader, false, "not a Reader's page: the webview it brings keeps its scroll");
  assert.equal(pageByKey(moved, (c as { key: string }).key)?.id, m.id);
  assert.deepEqual(docOf(tabById(open(single(), reader(4)), 2)!.tab), { kind: "reader", articleId: 4 });
});

test("openTool: a view of a kind the window holds one of comes to the front, updated; a conversation opens anew, beside a document", () => {
  let l = open(single(), reader(1));
  l = openTool(l, { kind: "settings", section: "ai", block: "provider" });
  const settings = activeTab(focusedPane(l))!;
  assert.deepEqual(picture(l), ["1 settings*"]);
  l = activate(l, focusedPane(l).tabs[0].id);
  l = openTool(l, { kind: "settings", section: "data" });
  const again = activeTab(focusedPane(l))!;
  assert.equal(again.id, settings.id, "the same tab");
  assert.ok(again.kind === "settings" && settings.kind === "settings", "a settings tab");
  assert.ok(again.section === "data" && again.ask! > settings.ask!, "at the section asked, asked again");
  assert.deepEqual(picture(l), ["1 settings*"]);
  l = openTool(l, { kind: "research", scopeKey: "all" });
  l = openTool(l, { kind: "research" });
  assert.deepEqual(picture(l), ["1 settings research research*"], "conversations are not singletons");
  const beside = openTool(open(single(), reader(1)), { kind: "research" }, "row");
  assert.deepEqual(picture(beside), ["1*", "research*"], "split off beside the document");
  assert.deepEqual(picture(openTool(single(), { kind: "research" }, "row")), ["research*"], "an empty pane takes it");
});

test("open: a view of a kind the window holds one of, arriving from another window, shows the one already open", () => {
  let l = openTool(open(single(), reader(1)), { kind: "settings", section: "ai" });
  const settings = activeTab(focusedPane(l))!;
  l = activate(l, focusedPane(l).tabs[0].id);
  l = open(l, { kind: "settings", section: "data" }, "new", l.focused, 0);
  assert.deepEqual(picture(l), ["1 settings*"], "no second settings tab");
  const now = activeTab(focusedPane(l))!;
  assert.ok(now.id === settings.id && now.kind === "settings" && now.section === "data", "the same tab, at the section sent");
  l = open(l, { kind: "jobs" }, "new");
  l = open(l, { kind: "jobs" }, "new");
  assert.deepEqual(picture(l), ["1 settings jobs*"]);
  const beside = openTool(openTool(open(single(), reader(1)), { kind: "jobs" }), { kind: "jobs" }, "row");
  assert.deepEqual(picture(beside), ["1 jobs*"], "no pane split off for a view already open");
});

test("openTool: Feeds opened again with no URL keeps its tab as it is and forgets the URL it was last asked to find", () => {
  let l = openTool(single(), { kind: "feeds", initialUrl: "https://a.test/" });
  const asked = activeTab(focusedPane(l))!;
  assert.ok(asked.kind === "feeds");
  l = openTool(l, { kind: "jobs" });
  l = openTool(l, { kind: "feeds" });
  const again = activeTab(focusedPane(l))!;
  assert.ok(again.kind === "feeds" && again.id === asked.id, "the same tab, in front");
  assert.equal(again.ask, asked.ask, "not asked again: the view is not mounted anew");
  assert.equal(again.initialUrl, undefined, "a later move to another window does not find it again");
  l = openTool(l, { kind: "feeds", initialUrl: "https://b.test/" });
  const third = activeTab(focusedPane(l))!;
  assert.ok(third.kind === "feeds" && third.initialUrl === "https://b.test/" && third.ask! > asked.ask!, "a new URL is asked");
});

test("serialize keeps what the view tabs show, not what they were last asked, and parse refuses unknown sections", () => {
  let l = openTool(single(), { kind: "research", threadId: 4, scopeKey: "article", quote: "q" });
  l = openTool(l, { kind: "settings", section: "keyboard", block: "vim" });
  l = openTool(l, { kind: "knowledge", tab: "vocab" });
  l = openTool(l, { kind: "import", tab: "pdf" });
  l = openTool(l, { kind: "feeds", initialUrl: "https://a.test/" });
  l = openTool(l, { kind: "organize", describing: 3 });
  l = openTool(l, { kind: "jobs" });
  const back = parse(serialize(l))!;
  assert.deepEqual(
    allTabs(back).map((t) => docOf(t)),
    [
      { kind: "research", threadId: 4, scopeKey: "article" },
      { kind: "settings", section: "keyboard" },
      { kind: "knowledge", tab: "vocab" },
      { kind: "import", tab: "pdf" },
      { kind: "feeds" },
      { kind: "organize" },
      { kind: "jobs" },
    ],
  );
  const stored = (tab: object) => JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ id: 2, ...tab }], active: 2 }, focused: 1 });
  assert.deepEqual(docOf(allTabs(parse(stored({ kind: "settings", section: "provider" }))!)[0]), { kind: "settings" }, "an old section id");
  assert.deepEqual(
    docOf(allTabs(parse(serialize(openTool(single(), { kind: "research", threadId: 4, draft: "unsent" })))!)[0]),
    { kind: "research", threadId: 4, draft: "unsent" },
    "a conversation moved to a new window keeps its draft there",
  );
  assert.equal(parse(stored({ kind: "screen" })), null);
});

test("a document does not replace a view: it goes to another pane's document, else to a new tab after the view", () => {
  let l = openTool(single(), { kind: "research" });
  l = open(l, reader(1));
  assert.deepEqual(picture(l), ["research 1*"], "a tab after it, no pane split off");
  l = activate(l, focusedPane(l).tabs[0].id);
  l = open(l, reader(1));
  assert.deepEqual(picture(l), ["research 1*"], "the tab already showing it comes to the front");
  l = activate(l, focusedPane(l).tabs[0].id);
  l = open(l, reader(2));
  assert.deepEqual(picture(l), ["research 2* 1"], "another document: a new tab after the view, the view kept");
  l = openTool(open(single(), reader(1)), { kind: "research" }, "row");
  l = open(l, reader(2));
  assert.deepEqual(picture(l), ["2*", "research*"], "in the document beside it");
  assert.equal(focusedPane(l).tabs[0]?.kind, "reader", "which takes the focus");
});

test("a document replaces a management tab in place, while where='new' keeps it", () => {
  let l = openTool(single(), { kind: "settings" });
  l = open(l, reader(1));
  assert.deepEqual(picture(l), ["1*"], "settings replaced in place");
  l = openTool(single(), { kind: "feeds" });
  l = open(l, reader(2), "new");
  assert.deepEqual(picture(l), ["feeds 2*"], "explicit new tab keeps the management tab");
  l = open(single(), { kind: "pad", workbenchId: 3 }, "new");
  l = open(l, reader(4));
  assert.deepEqual(picture(l), ["pad 4*"], "a workbench pad stays beside the opened document");
});

test("pad: one tab per workbench, opened again it comes to the front; it round-trips, and a stored desk's pages get new webviews", () => {
  let l = open(single(), { kind: "pad", workbenchId: 7 }, "new");
  l = open(l, page("https://a.example/"), "new");
  l = open(l, { kind: "pad", workbenchId: 8 }, "new");
  l = open(l, { kind: "pad", workbenchId: 7 }, "new");
  assert.deepEqual(picture(l), ["pad* https://a.example/ pad"]);
  const back = parse(serialize(l))!;
  assert.deepEqual(
    allTabs(back).flatMap((t) => (t.kind === "pad" ? [t.workbenchId] : [])),
    [7, 8],
  );
  assert.equal(parse(JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "pad", id: 2 }] }, focused: 1 })), null);
  const key = webviewKeys(l)[0];
  const desk = parseDesk(serialize(l));
  assert.deepEqual(picture(desk), picture(back));
  assert.notEqual(webviewKeys(desk)[0], key);
  assert.deepEqual(picture(parseDesk(null)), [""]);
});

test("transitions are pure when given a deterministic key generator (no hidden module counters)", () => {
  let a = 0;
  let b = 0;
  const keyA = () => `k${++a}`;
  const keyB = () => `k${++b}`;
  const run = (createKey: () => string) => {
    let l = single();
    l = open(l, { kind: "reader", articleId: 1, focus: { block: 2, label: "cite", terms: ["x"], tone: "cite" } }, "active", undefined, undefined, createKey);
    l = open(l, page("https://a.example/"), "new", undefined, undefined, createKey);
    l = openBehind(l, page("https://b.example/"), 2, createKey);
    l = openTool(l, { kind: "settings", section: "ai" }, undefined, createKey);
    l = askTab(l, activeTab(focusedPane(l))!.id, { section: "data", block: "backup" });
    return l;
  };
  assert.deepEqual(run(keyA), run(keyB));
});

test("tab contracts: runtime, transfer, and persisted shapes round-trip their intended fields", () => {
  let l = single();
  const key = () => "pagekey1";
  l = open(l, reader(10), "active", undefined, undefined, key);
  l = open(l, { kind: "page", url: "https://example.com/p", title: "P", saved: 10 }, "new", undefined, undefined, key);
  l = pickReaderLang(l, 2, { mode: "translated", percent: 80 }, { mode: "mixed", percent: 70 });
  l = openTool(l, { kind: "research", threadId: 5, scopeKey: "all", quote: "ignored on transfer" }, undefined, key);

  const readerTab = tabById(l, 2)!.tab;
  const pageTab = tabById(l, 3)!.tab;
  const chatTab = tabById(l, 4)!.tab;

  // Transfer carries readerLang, open companion, draft, pending, and page webview key; strips runtime ids and quotes.
  const readerTransfer = transferOf(readerTab, { companion: { open: true, tab: "summary" } });
  assert.deepEqual(readerTransfer, {
    kind: "reader",
    articleId: 10,
    readerLang: { mode: "translated", percent: 80 },
    companion: { open: true, tab: "summary" },
  });
  const parsedReaderTransfer = parseTransfer({ ...readerTransfer, domNode: {}, onClick: () => {} })!;
  assert.deepEqual(parsedReaderTransfer, readerTransfer, "parseTransfer strips non-contract fields");
  const openedReader = activeTab(focusedPane(open(single(), docFromTransfer(parsedReaderTransfer), "new")))!;
  assert.equal(openedReader.kind, "reader");
  if (openedReader.kind === "reader") {
    assert.deepEqual(openedReader.readerLang, { mode: "translated", percent: 80 });
    assert.deepEqual(openedReader.companion, { open: true, tab: "summary" });
  }
  assert.deepEqual(
    transferOf(openedReader, { companion: undefined }),
    { kind: "reader", articleId: 10, readerLang: { mode: "translated", percent: 80 } },
    "explicit closed live companion overrides the stale arrival seed",
  );

  const pageTransfer = transferOf(pageTab, { companion: { open: true, tab: "note" } });
  assert.deepEqual(pageTransfer, {
    kind: "page",
    url: "https://example.com/p",
    title: "P",
    saved: 10,
    key: "pagekey1",
    readerLang: { mode: "mixed", percent: 70 },
    companion: { open: true, tab: "note" },
  });
  assert.deepEqual(parseTransfer(pageTransfer), pageTransfer);

  const chatTransfer = transferOf(chatTab, { draft: "unsent", pending: { id: "s1", question: "still running" } });
  assert.deepEqual(chatTransfer, {
    kind: "research",
    threadId: 5,
    scopeKey: "all",
    draft: "unsent",
    pending: { id: "s1", question: "still running" },
  });
  assert.deepEqual(parseTransfer(chatTransfer), chatTransfer);
  assert.equal(parseTransfer({ kind: "reader", articleId: "bad" }), null);
  assert.equal(parseTransfer({ kind: "reader", articleId: 1, readerLang: { mode: "invalid", percent: 50 } }), null);
  assert.equal(parseTransfer({ kind: "reader", articleId: 1, companion: { open: true, tab: "bogus" } }), null);
  assert.equal(parseTransfer({ kind: "page", url: "https://example.com/", key: "" }), null, "empty page key must be rejected");
  assert.equal(parseTransfer({ kind: "page", url: "https://example.com/", key: "bad/key" }), null, "non-label page key must be rejected");
  const withoutKey = parseTransfer({ kind: "page", url: "https://example.com/" })!;
  assert.deepEqual(withoutKey, { kind: "page", url: "https://example.com/", title: "", saved: null });
  const openedWithoutKey = activeTab(focusedPane(open(single(), docFromTransfer(withoutKey), "new", undefined, undefined, () => "genkey")))!;
  assert.equal(openedWithoutKey.kind === "page" && openedWithoutKey.key, "genkey");

  // Persisted shape keeps readerLang and drops transient companion/pending/quote/ask.
  const persistedReader = stripTab(openedReader);
  assert.deepEqual(persistedReader, { kind: "reader", id: 2, articleId: 10, readerLang: { mode: "translated", percent: 80 } });
  const roundTripped = parse(serialize(open(single(), docFromTransfer(parsedReaderTransfer), "new")))!;
  const restoredReader = allTabs(roundTripped)[0];
  assert.equal(restoredReader?.kind, "reader");
  if (restoredReader?.kind === "reader") {
    assert.deepEqual(restoredReader.readerLang, { mode: "translated", percent: 80 });
    assert.equal(restoredReader.companion, undefined, "companion panel is transfer-only, not persisted across restarts");
  }

  // One-shot handoff merges companion / pending onto a new document window's restored layout.
  const withHandoff = applyTransferHandoff(roundTripped, readerTransfer);
  const handoffTab = allTabs(withHandoff)[0];
  assert.equal(handoffTab?.kind === "reader" && handoffTab.companion?.tab, "summary");
  const desk = parseDesk(serialize(l), () => "freshkey", l.askSeq);
  assert.deepEqual(webviewKeys(desk), ["freshkey"]);
  assert.equal(desk.askSeq, l.askSeq, "desk switch keeps askSeq monotonic so reused tab ids do not drop later asks");
  const nextTool = activeTab(focusedPane(openTool(desk, { kind: "settings", section: "ai" })))!;
  assert.ok(nextTool.kind === "settings" && nextTool.ask! > l.askSeq);
});

test("parse rejects invalid split sizes, duplicate ids, and broken active or focused references", () => {
  const pane = (id: number, tabs: object[], active: number | null) => ({ kind: "pane", id, tabs, active });
  const splitNode = (id: number, sizes: unknown[], children: object[]) => ({ kind: "split", id, dir: "row", sizes, children });

  // Non-positive split sizes (including [0, 0] which previously normalized to NaN).
  for (const sizes of [
    [0, 0],
    [0, 1],
    [-0.2, 1.2],
    [Number.NaN, 1],
  ]) {
    const raw = JSON.stringify({ root: splitNode(1, sizes, [pane(2, [], null), pane(3, [], null)]), focused: 2 });
    assert.equal(parse(raw), null, `sizes ${JSON.stringify(sizes)} must be rejected`);
  }

  // Duplicate ids across panes, splits, or tabs.
  assert.equal(parse(JSON.stringify({ root: splitNode(1, [0.5, 0.5], [pane(2, [], null), pane(2, [], null)]), focused: 2 })), null, "duplicate pane id");
  assert.equal(
    parse(
      JSON.stringify({
        root: pane(
          1,
          [
            { kind: "reader", id: 2, articleId: 1 },
            { kind: "reader", id: 2, articleId: 2 },
          ],
          2,
        ),
        focused: 1,
      }),
    ),
    null,
    "duplicate tab id",
  );
  assert.equal(parse(JSON.stringify({ root: pane(1, [{ kind: "reader", id: 1, articleId: 1 }], 1), focused: 1 })), null, "tab id colliding with pane id");
  assert.equal(
    parse(JSON.stringify({ root: splitNode(1, [0.5, 0.5], [pane(2, [], null), pane(3, [], null)]), focused: 1 })),
    null,
    "focused pointing at a split instead of a pane",
  );
  assert.equal(parse(JSON.stringify({ root: pane(1, [], 2), focused: 1 })), null, "non-null active on an empty pane");
  assert.equal(parse(JSON.stringify({ root: pane(1, [{ kind: "reader", id: 2, articleId: 1 }], null), focused: 1 })), null, "null active on a non-empty pane");
  assert.equal(parse(JSON.stringify({ root: pane(0, [], null), focused: 0 })), null, "non-positive id");
});
