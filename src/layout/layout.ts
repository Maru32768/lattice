// The document area as a tree: split nodes (direction, children, size fractions) over panes, each
// with an ordered tab list and an active tab. One pane is focused: that is where documents open.
// Every operation is a pure function (Workspace, …) => Workspace.
import type { Focus } from "../reader/Reader";
import type { LanguageMode } from "../reader/mixed";
import { isPdfPage } from "../api.ts";
import type { ImportTab } from "../import/ImportView";
import type { SettingsBlock, SettingsSection } from "../settings/sections";

export type Id = number;
export type Dir = "row" | "column";
/** Where a tab dropped on a pane's body goes: into the pane, or into a new pane split off on that side. */
export type Zone = "center" | "left" | "right" | "top" | "bottom";
export type Side = "left" | "right" | "up" | "down";

/** The tabs of the right companion beside a document. */
export type CompanionTab = "note" | "summary" | "learn" | "info" | "stickies";

/** The Reader's 原文 / 混在 NN% / 訳文. */
export interface ReaderLang {
  mode: LanguageMode;
  percent: number;
}

/** Companion panel state transferred with a Reader or Page tab across windows. */
export interface CompanionState {
  open: boolean;
  tab: CompanionTab;
}

/** In-flight chat question transferred with a conversation tab across windows. */
export interface PendingChat {
  id: string;
  question: string;
}

export interface ReaderTab {
  kind: "reader";
  id: Id;
  articleId: number;
  focus?: Focus;
  /** This tab's Reader language; none follows the last one picked. */
  readerLang?: ReaderLang;
  /** Initial companion panel state seeded when a tab arrives from another window. */
  companion?: CompanionState;
  /** The webview of the Page this Reader replaced, hidden meanwhile: the tab's Page comes back in it without being created and loaded again. */
  page?: Pick<PageTab, "key" | "seq" | "url" | "saved">;
  /** The tab this one was opened behind (`openBehind`): its later ones go after this, in click order. */
  opener?: Id;
}

export interface PageTab {
  kind: "page";
  id: Id;
  /** Names the tab's native webview (`browser-<key>`); unlike `id`, unique across windows and kept when the tab moves to another. */
  key: string;
  /** Where the page is now: follows the page's own navigations. */
  url: string;
  title: string;
  /** Explicit navigations: bumped so the webview moves even to the URL it already shows. */
  seq: number;
  /** The page its Reader kept, shown again in its webview: when it is not loaded again, it goes to where the Reader was. */
  fromReader?: boolean;
  /** Text of a block to scroll to after load (search-result jumps). */
  focus?: string;
  /** A new tab (the + button): its URL bar starts in edit, the URL selected, so a pasted one replaces it. */
  edit?: boolean;
  loading: boolean;
  /** Unknown (undefined) leaves the toolbar button enabled. */
  canGoBack?: boolean;
  canGoForward?: boolean;
  /** The library article of this URL, when it is in the Index. */
  saved: number | null;
  /** The page overlay's translation while it runs: blocks done of those sent so far. */
  translating?: { done: number; total: number };
  /** The tab this one was opened behind (`openBehind`): its later ones go after this, in click order. */
  opener?: Id;
  /** The Reader language of the tab, kept while it shows a page. */
  readerLang?: ReaderLang;
  /** Initial companion panel state seeded when a tab arrives from another window. */
  companion?: CompanionState;
}

export type KnowledgeTab = "concepts" | "vocab";

/** The tabs that are no document: the app's own views, opened as tabs like any other (design-review §43). */
export type ToolDoc =
  /** A conversation over the library; `quote` goes into its input. `draft` and `pending`: unsent or in-flight input of a tab moved from another window. */
  | { kind: "research"; threadId?: number | null; scopeKey?: string; quote?: string; draft?: string; pending?: PendingChat }
  /** `concept`: the name the concepts are filtered by as it opens. */
  | { kind: "knowledge"; tab?: KnowledgeTab; concept?: string }
  /** `block`: the setting within the section to scroll to. */
  | { kind: "settings"; section?: SettingsSection; block?: SettingsBlock }
  | { kind: "feeds"; initialUrl?: string }
  | { kind: "import"; tab?: ImportTab }
  /** `describing`: the group whose description takes focus. */
  | { kind: "organize"; describing?: number | null }
  | { kind: "jobs" }
  /** A workbench's pad; a window holds one per workbench. */
  | { kind: "pad"; workbenchId: number };
export type ToolKind = ToolDoc["kind"];
/** `ask` grows each time the tab is opened again with something to do (a quote, a setting to show). */
export type ToolTab = ToolDoc & { id: Id; opener?: Id; ask?: number };
/** The tool tabs a window holds one of: opening another shows that one. A conversation can be opened many times. */
export const SINGLETONS: ReadonlySet<ToolKind> = new Set(["knowledge", "settings", "feeds", "import", "organize", "jobs"]);

export type Tab = ReaderTab | PageTab | ToolTab;

export function savedArticleOf(t: Tab | undefined): number | null {
  return t?.kind === "reader" ? t.articleId : t?.kind === "page" ? t.saved : null;
}

/** In the active tab, a new tab brought to the front, or a new tab behind the active one (a middle or Ctrl click). */
export type Where = "active" | "new" | "behind";

/** What to open: a Reader of an article, or a Page of a URL (`key`: the webview of a tab moved from another window). */
export type Doc =
  | { kind: "reader"; articleId: number; focus?: Omit<Focus, "seq">; readerLang?: ReaderLang; companion?: CompanionState }
  | {
      kind: "page";
      url: string;
      focus?: string;
      title?: string;
      saved?: number | null;
      key?: string;
      edit?: boolean;
      readerLang?: ReaderLang;
      companion?: CompanionState;
    }
  | ToolDoc;

/** Cross-window transfer payload: serializable tab state only (no DOM nodes, callbacks, or window-local ids). */
export type TabTransfer =
  | { kind: "reader"; articleId: number; readerLang?: ReaderLang; companion?: CompanionState }
  | { kind: "page"; url: string; title: string; saved: number | null; key?: string; readerLang?: ReaderLang; companion?: CompanionState }
  | { kind: "research"; threadId?: number | null; scopeKey?: string; draft?: string; pending?: PendingChat }
  | { kind: "knowledge"; tab?: KnowledgeTab; concept?: string }
  | { kind: "settings"; section?: SettingsSection }
  | { kind: "feeds" }
  | { kind: "import"; tab?: ImportTab }
  | { kind: "organize" }
  | { kind: "jobs" }
  | { kind: "pad"; workbenchId: number };

/** Persisted tab schema stored in localStorage and workbench layouts (transient requests and in-flight state dropped). */
export type PersistedTab =
  | { kind: "reader"; id: Id; articleId: number; readerLang?: ReaderLang }
  | { kind: "page"; id: Id; key: string; url: string; title: string; saved: number | null; readerLang?: ReaderLang }
  | { kind: "research"; id: Id; threadId: number | null; scopeKey?: string; draft?: string }
  | { kind: "knowledge"; id: Id; tab?: KnowledgeTab }
  | { kind: "import"; id: Id; tab?: ImportTab }
  | { kind: "settings"; id: Id; section?: SettingsSection }
  | { kind: "pad"; id: Id; workbenchId: number }
  | { kind: "feeds" | "organize" | "jobs"; id: Id };

export interface PersistedPane {
  kind: "pane";
  id: Id;
  active: Id | null;
  tabs: PersistedTab[];
}

export interface PersistedSplit {
  kind: "split";
  id: Id;
  dir: Dir;
  children: PersistedNode[];
  sizes: number[];
}

export type PersistedNode = PersistedPane | PersistedSplit;

export interface PersistedWorkspace {
  root: PersistedNode;
  focused: Id;
}

/** A fresh webview key: time plus a random tail, in the characters a webview label allows. */
export const newKey = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/** The tab as a `Doc` to open elsewhere (another pane or window); a page keeps its webview. */
export function docOf(t: Tab): Doc {
  if (t.kind === "reader") {
    return { kind: "reader", articleId: t.articleId, ...(t.readerLang && { readerLang: t.readerLang }) };
  }
  if (t.kind === "page") {
    return { kind: "page", url: t.url, title: t.title, saved: t.saved, key: t.key, ...(t.readerLang && { readerLang: t.readerLang }) };
  }
  const { id: _id, opener: _opener, ask: _ask, ...doc } = t;
  if (doc.kind === "research") {
    // What it was asked went into its input here.
    const { quote: _quote, pending: _pending, ...rest } = doc;
    return rest;
  }
  return doc;
}

/** Builds the cross-window transfer payload for `t`, merging window-local draft, pending chat, and companion panel state. */
export function transferOf(t: Tab, extras?: { draft?: string; pending?: PendingChat; companion?: CompanionState }): TabTransfer {
  if (t.kind === "reader") {
    const companion = extras && "companion" in extras ? extras.companion : t.companion;
    return {
      kind: "reader",
      articleId: t.articleId,
      ...(t.readerLang && { readerLang: { mode: t.readerLang.mode, percent: t.readerLang.percent } }),
      ...(companion && { companion: { open: companion.open, tab: companion.tab } }),
    };
  }
  if (t.kind === "page") {
    const companion = extras && "companion" in extras ? extras.companion : t.companion;
    return {
      kind: "page",
      url: t.url,
      title: t.title,
      saved: t.saved,
      key: t.key,
      ...(t.readerLang && { readerLang: { mode: t.readerLang.mode, percent: t.readerLang.percent } }),
      ...(companion && { companion: { open: companion.open, tab: companion.tab } }),
    };
  }
  if (t.kind === "research") {
    const draft = extras?.draft || t.draft;
    const pending = extras?.pending ?? t.pending;
    return {
      kind: "research",
      ...(t.threadId !== undefined && { threadId: t.threadId }),
      ...(t.scopeKey !== undefined && { scopeKey: t.scopeKey }),
      ...(draft ? { draft } : {}),
      ...(pending ? { pending: { id: pending.id, question: pending.question } } : {}),
    };
  }
  if (t.kind === "knowledge") {
    return { kind: "knowledge", ...(t.tab && { tab: t.tab }), ...(t.concept && { concept: t.concept }) };
  }
  if (t.kind === "settings") {
    return { kind: "settings", ...(t.section && { section: t.section }) };
  }
  if (t.kind === "import") {
    return { kind: "import", ...(t.tab && { tab: t.tab }) };
  }
  if (t.kind === "pad") {
    return { kind: "pad", workbenchId: t.workbenchId };
  }
  return { kind: t.kind };
}

/** Converts a validated cross-window transfer payload into a `Doc` that `open()` can materialize. */
export function docFromTransfer(t: TabTransfer): Doc {
  return t;
}

export interface Pane {
  kind: "pane";
  id: Id;
  tabs: Tab[];
  active: Id | null;
}

export interface Split {
  kind: "split";
  id: Id;
  dir: Dir;
  children: Node[];
  /** Fractions of the split's length, one per child, summing to 1. */
  sizes: number[];
}

export type Node = Pane | Split;

/**
 * Everything that belongs to one workspace lives here: the pane tree, the focused pane, the one
 * before it and the zoom. One per window today; several named workspaces would become a list of these.
 */
export interface Workspace {
  root: Node;
  focused: Id;
  /** Next pane or tab id. */
  next: Id;
  /** Monotonic request counter for Reader focus jumps and tool tab asks. Not saved. */
  askSeq: number;
  /** The pane alone on screen (tmux's zoom), always the focused one. Not saved. */
  zoomed?: Id;
  /** The pane focused before this one. Not saved. */
  previous?: Id;
}

/** A child of a split is never thinner than this fraction of it. */
export const MIN_SIZE = 0.15;

export const single = (): Workspace => ({ root: { kind: "pane", id: 1, tabs: [], active: null }, focused: 1, next: 2, askSeq: 0 });

// ---- queries ------------------------------------------------------------------------------------

/** The panes, in reading order (left to right, top to bottom). */
export function panes(n: Node): Pane[] {
  return n.kind === "pane" ? [n] : n.children.flatMap(panes);
}

/** The first pane in reading order. */
function firstPane(n: Node): Pane {
  for (let at: Node = n; ;) {
    if (at.kind === "pane") {
      return at;
    }
    const [child] = at.children;
    // `without` collapses a split left with fewer than two children, and parsing refuses one.
    if (!child) {
      throw new Error(`split ${at.id} has no children`);
    }
    at = child;
  }
}

export const paneById = (l: Workspace, id: Id) => panes(l.root).find((p) => p.id === id);
export const focusedPane = (l: Workspace) => paneById(l, l.focused) ?? firstPane(l.root);
export const activeTab = (p: Pane | undefined) => p?.tabs.find((t) => t.id === p.active);
/** The pane holding tab `id`, and the tab. */
export function tabById(l: Workspace, id: Id): { pane: Pane; tab: Tab } | undefined {
  for (const pane of panes(l.root)) {
    const tab = pane.tabs.find((t) => t.id === id);
    if (tab) {
      return { pane, tab };
    }
  }
  return undefined;
}
export const allTabs = (l: Workspace) => panes(l.root).flatMap((p) => p.tabs);
/** The tab of a kind the window holds one of (`SINGLETONS`), when it is open: opening that kind again shows this one. */
export const singletonOf = (l: Workspace, kind: Doc["kind"]) => (SINGLETONS.has(kind as ToolKind) ? allTabs(l).find((t) => t.kind === kind) : undefined);
/** The tab that opening `doc` shows rather than adding another: a singleton's, or the same workbench's pad. */
export const openOf = (l: Workspace, doc: Doc) =>
  doc.kind === "pad" ? allTabs(l).find((t) => t.kind === "pad" && t.workbenchId === doc.workbenchId) : singletonOf(l, doc.kind);
/** The page tab whose webview is `key` (how the backend's events name a tab). */
export const pageByKey = (l: Workspace, key: string) => allTabs(l).find((t): t is PageTab => t.kind === "page" && t.key === key);
/** The webviews the tabs hold: each Page tab's, and the hidden one of a Reader that replaced a Page. */
export const webviewKeys = (l: Workspace) => allTabs(l).flatMap((t) => (t.kind === "page" ? [t.key] : t.kind === "reader" && t.page ? [t.page.key] : []));

// ---- tree edits ---------------------------------------------------------------------------------

function mapPanes(n: Node, f: (p: Pane) => Pane): Node {
  return n.kind === "pane" ? f(n) : { ...n, children: n.children.map((c) => mapPanes(c, f)) };
}

const replacePane = (l: Workspace, p: Pane): Workspace => ({ ...l, root: mapPanes(l.root, (x) => (x.id === p.id ? p : x)) });

/** Without pane `id`; a split left with one child becomes that child. The root pane only empties. */
function without(n: Node, id: Id): Node | null {
  if (n.kind === "pane") {
    return n.id === id ? null : n;
  }
  const kept = n.children.map((c, i) => [without(c, id), n.sizes[i]] as const).filter((x): x is [Node, number] => x[0] != null);
  if (kept.length === n.children.length) {
    return kept.every(([c], i) => c === n.children[i]) ? n : { ...n, children: kept.map(([c]) => c) };
  }
  const [first, second] = kept;
  if (first && !second) {
    return first[0];
  }
  const total = kept.reduce((s, [, w]) => s + w, 0);
  return { ...n, children: kept.map(([c]) => c), sizes: kept.map(([, w]) => w / total) };
}

function removePane(l: Workspace, id: Id): Workspace {
  const before = panes(l.root);
  const i = before.findIndex((p) => p.id === id);
  const root = without(l.root, id) ?? { kind: "pane" as const, id, tabs: [], active: null };
  const after = panes(root);
  const focused = l.focused === id ? (after[Math.min(i, after.length - 1)] ?? firstPane(root)).id : l.focused;
  return { ...l, root, focused, zoomed: undefined };
}

// ---- operations ---------------------------------------------------------------------------------

/** Another pane takes the focus; the zoom ends, as it did not show that pane. */
export const focus = (l: Workspace, pane: Id): Workspace =>
  paneById(l, pane) && l.focused !== pane ? { ...l, focused: pane, previous: l.focused, zoomed: undefined } : l;

/** The focused pane alone on screen, or everything back. */
export const toggleZoom = (l: Workspace): Workspace => ({ ...l, zoomed: l.zoomed == null ? l.focused : undefined });

export const unzoom = (l: Workspace): Workspace => (l.zoomed == null ? l : { ...l, zoomed: undefined });

type ToolPatch = ToolTab extends infer T ? (T extends ToolTab ? Partial<Omit<T, "kind" | "id">> : never) : never;

/** Updates tool tab `tab` with `patch` and bumps the workspace's monotonic `ask` sequence. */
export function askTab(l: Workspace, tab: Id, patch: ToolPatch): Workspace {
  const hit = tabById(l, tab);
  if (!hit || hit.tab.kind === "reader" || hit.tab.kind === "page") {
    return l;
  }
  const askSeq = l.askSeq + 1;
  return { ...replaceTab(l, { ...hit.tab, ...patch, ask: askSeq } as Tab), askSeq };
}

function tabFor(doc: Doc, id: Id, askSeq: number, prev?: Tab, createKey: () => string = newKey): { tab: Tab; askSeq: number } {
  if (doc.kind !== "reader" && doc.kind !== "page") {
    const nextSeq = askSeq + 1;
    return { tab: { ...doc, id, ask: nextSeq }, askSeq: nextSeq };
  }
  // A page still loading may yet turn out to be another page (a redirect, a link followed before its first load ended).
  const kept =
    prev?.kind === "page"
      ? { key: prev.key, seq: prev.seq, url: prev.url, saved: prev.loading ? null : prev.saved }
      : prev?.kind === "reader"
        ? prev.page
        : undefined;
  const readerLang = doc.readerLang ?? (prev?.kind === "reader" || prev?.kind === "page" ? prev.readerLang : undefined);
  const companion = doc.companion;
  if (doc.kind === "reader") {
    const nextSeq = doc.focus ? askSeq + 1 : askSeq;
    return {
      tab: {
        kind: "reader",
        id,
        articleId: doc.articleId,
        focus: doc.focus && { ...doc.focus, seq: nextSeq },
        page: kept,
        readerLang,
        ...(companion && { companion }),
      },
      askSeq: nextSeq,
    };
  }
  // A page replacing a page, or a Reader that replaced one, keeps the webview; one arriving from another window brings its own.
  const docKey = doc.key && isWebviewKey(doc.key) ? doc.key : undefined;
  const own = docKey && prev?.kind !== "page" ? undefined : kept;
  const key = own?.key ?? docKey ?? createKey();
  const seq = (own?.seq ?? 0) + 1;
  // That page comes back at the URL it had moved on to (a redirect, an anchor), which the webview shows unless the page moved
  // again while hidden. Another article loads in its webview, as does a PDF's saved original in place of the PDF's own URL.
  const fromReader = prev?.kind === "reader" && own !== undefined && samePage(own, doc) && isPdfPage(own.url) === isPdfPage(doc.url);
  return {
    tab: {
      kind: "page",
      id,
      key,
      url: fromReader ? own.url : doc.url,
      title: doc.title ?? "",
      seq,
      fromReader,
      focus: doc.focus,
      edit: doc.edit,
      loading: true,
      saved: doc.saved ?? null,
      readerLang,
      ...(companion && { companion }),
    },
    askSeq,
  };
}

/** True when `t` already shows `doc` and nothing asks to jump inside it. */
function shows(t: Tab, doc: Doc): boolean {
  if ("focus" in doc && doc.focus) {
    return false;
  }
  if (t.kind === "reader") {
    return doc.kind === "reader" && t.articleId === doc.articleId;
  }
  if (t.kind === "page") {
    return doc.kind === "page" && samePage(t, doc);
  }
  return false;
}

/** `p` shows the page of `doc`: also after a redirect, by the saved article the page turned out to be. */
const samePage = (p: Pick<PageTab, "url" | "saved">, doc: Extract<Doc, { kind: "page" }>) => p.url === doc.url || (doc.saved != null && p.saved === doc.saved);

const isTool = (t: Tab | undefined) => t != null && t.kind !== "reader" && t.kind !== "page";
const isWorkTab = (t: Tab | undefined) => t != null && (t.kind === "research" || t.kind === "pad");
/** Singleton management views (settings, feeds, knowledge, …), which a document replaces in place when clean. */
export const isManageTab = (t: Tab | undefined): t is ToolTab => t != null && SINGLETONS.has(t.kind as ToolKind);

export function keyedOpen(doc: Doc, where: Where, pane?: Id, index?: number): (l: Workspace) => Workspace {
  const key = doc.kind === "page" && !isWebviewKey(doc.key) ? newKey() : undefined;
  return (l) => open(l, doc, where, pane, index, key ? () => key : undefined);
}

/**
 * Opens `doc` in the focused pane: in its active tab (or a new one when `where` is "new" or the
 * pane is empty). In another pane when `pane` is given. A new tab goes right after the active one,
 * or at `index` (a tab dropped from another window); "behind" leaves the active tab in front (`openBehind`).
 * A work view (conversation, workbench pad) is not replaced by a document: that goes to another pane's
 * document, else to the pane's tab already showing it, else to a new tab after the view.
 */
export function open(l: Workspace, doc: Doc, where: Where = "active", pane = l.focused, index?: number, createKey: () => string = newKey): Workspace {
  const have = openOf(l, doc);
  if (have) {
    // Feeds with no URL to find has nothing to ask: the tab comes as it is, what is typed in it kept.
    if (doc.kind === "feeds" && !doc.initialUrl) {
      return activate(replaceTab(l, { ...have, ...doc, id: have.id, initialUrl: undefined }), have.id);
    }
    const askSeq = l.askSeq + 1;
    return activate({ ...replaceTab(l, { ...have, ...doc, id: have.id, ask: askSeq } as Tab), askSeq }, have.id);
  }
  const p = paneById(l, pane) ?? focusedPane(l);
  const cur = activeTab(p);
  if (where === "active" && isWorkTab(cur) && (doc.kind === "reader" || doc.kind === "page")) {
    const other = panes(l.root).find((x) => x.id !== p.id && !isTool(activeTab(x)));
    if (other) {
      return open(l, doc, "active", other.id, undefined, createKey);
    }
    const there = p.tabs.find((t) => shows(t, doc));
    return there ? focus(activate(l, there.id), p.id) : open(l, doc, "new", p.id, undefined, createKey);
  }
  if (cur && where === "behind") {
    return openBehind(l, doc, cur.id, createKey);
  }
  if (cur && where === "active") {
    if (shows(cur, doc)) {
      return focus(l, p.id);
    }
    const { tab, askSeq } = tabFor(doc, cur.id, l.askSeq, cur, createKey);
    return focus({ ...replacePane(l, { ...p, tabs: p.tabs.map((t) => (t.id === cur.id ? tab : t)) }), askSeq }, p.id);
  }
  const { tab, askSeq } = tabFor(doc, l.next, l.askSeq, undefined, createKey);
  const at = index ?? (cur ? p.tabs.indexOf(cur) + 1 : p.tabs.length);
  return focus({ ...replacePane(l, { ...p, tabs: p.tabs.toSpliced(at, 0, tab), active: tab.id }), next: l.next + 1, askSeq }, p.id);
}

/**
 * A document opened from tab `source` without leaving it (a middle-clicked link or row): after `source` and the tabs
 * opened behind it before, so several line up in the order they were clicked. Neither the active tab nor focus moves.
 */
export function openBehind(l: Workspace, doc: Doc, source: Id, createKey: () => string = newKey): Workspace {
  const hit = tabById(l, source);
  if (!hit) {
    return l;
  }
  const { pane } = hit;
  let at = pane.tabs.findIndex((t) => t.id === source) + 1;
  while (at < pane.tabs.length && pane.tabs[at]?.opener === source) {
    at++;
  }
  const { tab: created, askSeq } = tabFor(doc, l.next, l.askSeq, undefined, createKey);
  const tab: Tab = { ...created, opener: source };
  return { ...replacePane(l, { ...pane, tabs: pane.tabs.toSpliced(at, 0, tab) }), next: l.next + 1, askSeq };
}

export function activate(l: Workspace, tab: Id): Workspace {
  const hit = tabById(l, tab);
  if (!hit) {
    return l;
  }
  return focus(replacePane(l, { ...hit.pane, active: tab }), hit.pane.id);
}

/** The focused pane's active tab moves `d` along the strip, wrapping. */
export function cycle(l: Workspace, d: 1 | -1): Workspace {
  const p = focusedPane(l);
  const n = p.tabs.length;
  if (n < 2) {
    return l;
  }
  const i = p.tabs.findIndex((t) => t.id === p.active);
  const next = p.tabs[(i + d + n) % n];
  return next ? activate(l, next.id) : l;
}

export function close(l: Workspace, tab: Id): Workspace {
  const hit = tabById(l, tab);
  if (!hit) {
    return l;
  }
  const { pane } = hit;
  const i = pane.tabs.findIndex((t) => t.id === tab);
  const tabs = pane.tabs.toSpliced(i, 1);
  if (tabs.length === 0) {
    return removePane(l, pane.id);
  }
  const active = pane.active === tab ? ((tabs[i] ?? tabs[i - 1])?.id ?? null) : pane.active;
  return replacePane(l, { ...pane, tabs, active });
}

/** Closes every tab `pred` accepts (an article that was deleted, …). */
export function closeWhere(l: Workspace, pred: (t: Tab) => boolean): Workspace {
  return allTabs(l)
    .filter(pred)
    .reduce((acc, t) => close(acc, t.id), l);
}

/** Moves a tab to position `index` of pane `to` (its own pane included) and shows it there. */
export function move(l: Workspace, tab: Id, to: Id, index: number): Workspace {
  const hit = tabById(l, tab);
  const target = paneById(l, to);
  if (!hit || !target) {
    return l;
  }
  const from = hit.pane;
  if (from.id === to) {
    const i = from.tabs.indexOf(hit.tab);
    const at = index > i ? index - 1 : index;
    return activate(replacePane(l, { ...from, tabs: from.tabs.toSpliced(i, 1).toSpliced(at, 0, hit.tab) }), tab);
  }
  let out = replacePane(l, { ...target, tabs: target.tabs.toSpliced(index, 0, hit.tab), active: tab });
  const rest = from.tabs.filter((t) => t.id !== tab);
  const [first] = rest;
  out = first ? replacePane(out, { ...from, tabs: rest, active: from.active === tab ? first.id : from.active }) : removePane(out, from.id);
  return focus(out, to);
}

/** Splits pane `id` along `dir`; the new, empty pane takes half (after it, or `before`) and the focus. */
export function split(l: Workspace, id: Id, dir: Dir, before = false): Workspace {
  const fresh: Pane = { kind: "pane", id: l.next, tabs: [], active: null };
  const rec = (n: Node): Node => {
    if (n.kind === "pane") {
      return n.id !== id ? n : { kind: "split", id: l.next + 1, dir, children: before ? [fresh, n] : [n, fresh], sizes: [0.5, 0.5] };
    }
    const i = n.children.findIndex((c) => c.kind === "pane" && c.id === id);
    // Same direction as the parent: a sibling, not a nested split.
    if (i >= 0 && n.dir === dir) {
      const half = (n.sizes[i] ?? 1 / n.children.length) / 2;
      return { ...n, children: n.children.toSpliced(before ? i : i + 1, 0, fresh), sizes: n.sizes.toSpliced(i, 1, half, half) };
    }
    return { ...n, children: n.children.map(rec) };
  };
  if (!paneById(l, id)) {
    return l;
  }
  return { ...l, root: rec(l.root), focused: fresh.id, previous: l.focused, next: l.next + 2, zoomed: undefined };
}

/** Tab `tab` dropped on pane `pane`'s body: its center moves the tab to the end of that pane (its own pane: nothing), an edge into a new pane split off on that side. */
export function dropOn(l: Workspace, tab: Id, pane: Id, zone: Zone): Workspace {
  const target = paneById(l, pane);
  if (!target || !tabById(l, tab)) {
    return l;
  }
  if (zone === "center") {
    return target.tabs.some((t) => t.id === tab) ? l : move(l, tab, pane, target.tabs.length);
  }
  const s = split(l, pane, zone === "left" || zone === "right" ? "row" : "column", zone === "left" || zone === "top");
  return move(s, tab, s.focused, 0);
}

/** The only pane stays: closing it would close every tab, which Ctrl+W does one at a time. */
export const closePane = (l: Workspace, id: Id): Workspace => (paneById(l, id) && l.root.kind === "split" ? removePane(l, id) : l);

/** Sets child `i` of a split to `size` (a fraction of the split); child `i + 1` takes the difference, both within MIN_SIZE. */
export function resize(l: Workspace, splitId: Id, i: number, size: number): Workspace {
  const rec = (n: Node): Node => {
    if (n.kind === "pane") {
      return n;
    }
    if (n.id !== splitId) {
      return { ...n, children: n.children.map(rec) };
    }
    const [a, b] = [n.sizes[i], n.sizes[i + 1]];
    if (a == null || b == null) {
      return n;
    }
    const next = Math.max(MIN_SIZE, Math.min(a + b - MIN_SIZE, size));
    return { ...n, sizes: n.sizes.toSpliced(i, 2, next, a + b - next) };
  };
  return { ...l, root: rec(l.root) };
}

/** The innermost split along `dir` that holds pane `id`, and which of its children does. */
function splitAlong(n: Node, id: Id, dir: Dir): { node: Split; child: number } | null {
  if (n.kind === "pane") {
    return null;
  }
  const child = n.children.findIndex((c) => panes(c).some((p) => p.id === id));
  const inner = n.children[child];
  if (!inner) {
    return null;
  }
  return splitAlong(inner, id, dir) ?? (n.dir === dir ? { node: n, child } : null);
}

/**
 * Moves the focused pane's border on `side` that way, by `step` of the innermost split along that axis: the pane grows.
 * At the split's edge there is no border on that side, so its other one moves and the pane shrinks, as tmux's resize-pane.
 */
export function grow(l: Workspace, side: Side, step: number): Workspace {
  const hit = splitAlong(l.root, l.focused, side === "left" || side === "right" ? "row" : "column");
  if (!hit) {
    return l;
  }
  const forward = side === "right" || side === "down";
  const at = forward ? Math.min(hit.child, hit.node.children.length - 2) : Math.max(hit.child - 1, 0);
  return { ...resize(l, hit.node.id, at, (hit.node.sizes[at] ?? 0) + (forward ? step : -step)), zoomed: undefined };
}

/** The focused pane's tabs change places with those of the next or previous pane in reading order, wrapping; the focus goes with them. */
export function swap(l: Workspace, d: 1 | -1): Workspace {
  const all = panes(l.root);
  const i = all.findIndex((p) => p.id === l.focused);
  const [a, b] = [all[i], all[(i + d + all.length) % all.length]];
  if (!a || !b || a === b) {
    return l;
  }
  const holding = (p: Pane, from: Pane): Pane => ({ ...p, tabs: from.tabs, active: from.active });
  return focus({ ...l, root: mapPanes(l.root, (p) => (p === a ? holding(a, b) : p === b ? holding(b, a) : p)) }, b.id);
}

/** Every split's children the same size. */
export function even(l: Workspace): Workspace {
  const rec = (n: Node): Node => (n.kind === "pane" ? n : { ...n, children: n.children.map(rec), sizes: n.children.map(() => 1 / n.children.length) });
  return { ...l, root: rec(l.root), zoomed: undefined };
}

/** Puts `tab` in place of the tab with its id. */
export function replaceTab(l: Workspace, tab: Tab): Workspace {
  const hit = tabById(l, tab.id);
  return hit ? replacePane(l, { ...hit.pane, tabs: hit.pane.tabs.map((t) => (t.id === tab.id ? tab : t)) }) : l;
}

/**
 * Shows the tab of `doc`'s kind, updated to `doc` and asked again, when this window has one and the kind is a singleton;
 * else opens `doc` in a new tab of the focused pane, or in a pane split off beside the document it shows (`beside`).
 */
export function openTool(l: Workspace, doc: ToolDoc, beside?: Dir, createKey: () => string = newKey): Workspace {
  const cur = activeTab(focusedPane(l));
  if (beside && cur && !isTool(cur) && !singletonOf(l, doc.kind)) {
    const s = split(l, l.focused, beside);
    return open(s, doc, "new", s.focused, undefined, createKey);
  }
  return open(l, doc, "new", l.focused, undefined, createKey);
}

/** Changes a page tab (a navigation, a title, the Index state); nothing when the tab is gone or a Reader now. */
export function update(l: Workspace, tab: Id, patch: Partial<Omit<PageTab, "kind" | "id">>): Workspace {
  const hit = tabById(l, tab);
  if (hit?.tab.kind !== "page") {
    return l;
  }
  return replacePane(l, { ...hit.pane, tabs: hit.pane.tabs.map((t) => (t.id === tab && t.kind === "page" ? { ...t, ...patch } : t)) });
}

/**
 * Tab `tab` picks `lang` for its Reader. The tabs that followed the last pick keep `was`: what one pane picks never
 * changes another's Reader, and a tab opened later starts from `lang`.
 */
export function pickReaderLang(l: Workspace, tab: Id, lang: ReaderLang, was: ReaderLang): Workspace {
  return {
    ...l,
    root: mapPanes(l.root, (p) => ({
      ...p,
      tabs: p.tabs.map((t) =>
        t.kind !== "reader" && t.kind !== "page" ? t : t.id === tab ? { ...t, readerLang: lang } : t.readerLang ? t : { ...t, readerLang: was },
      ),
    })),
  };
}

/** The page reported where it is: a new URL drops the old title until the page sets its own. */
export function navigated(l: Workspace, tab: Id, e: { url: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }): Workspace {
  const t = tabById(l, tab)?.tab;
  if (t?.kind !== "page") {
    return l;
  }
  const moved = t.url !== e.url;
  // A loaded page starting another document has left its article; an anchor or pushState reports `loading` false and keeps it
  // until its own lookup. A page still loading keeps it too: a redirect and a link followed meanwhile look the same.
  const left = moved && e.loading && !t.loading;
  return update(l, tab, { ...e, title: moved ? "" : t.title, translating: moved ? undefined : t.translating, ...(left && { saved: null }) });
}

// ---- persistence --------------------------------------------------------------------------------

/** The main window's layout; a pop-out's lives under its own key (`windows.ts`). */
export const LAYOUT_KEY = "lattice.layout";

function strip(n: Node): PersistedNode {
  if (n.kind === "split") {
    return { kind: "split", id: n.id, dir: n.dir, children: n.children.map(strip), sizes: n.sizes };
  }
  return {
    kind: "pane",
    id: n.id,
    active: n.active,
    tabs: n.tabs.map(stripTab),
  };
}

/** What of a tab lasts across restarts: what it shows and its Reader language, not transient requests or in-flight state. */
export function stripTab(t: Tab): PersistedTab {
  switch (t.kind) {
    case "reader":
      return { kind: "reader", id: t.id, articleId: t.articleId, ...(t.readerLang && { readerLang: t.readerLang }) };
    case "page":
      return {
        kind: "page",
        id: t.id,
        key: t.key,
        url: t.url,
        title: t.title,
        saved: t.saved,
        ...(t.readerLang && { readerLang: t.readerLang }),
      };
    case "research":
      return {
        kind: t.kind,
        id: t.id,
        threadId: t.threadId ?? null,
        ...(t.scopeKey !== undefined && { scopeKey: t.scopeKey }),
        ...(t.draft !== undefined && { draft: t.draft }),
      };
    case "knowledge":
      return { kind: "knowledge", id: t.id, ...(t.tab !== undefined && { tab: t.tab }) };
    case "import":
      return { kind: "import", id: t.id, ...(t.tab !== undefined && { tab: t.tab }) };
    case "settings":
      return { kind: t.kind, id: t.id, ...(t.section !== undefined && { section: t.section }) };
    case "pad":
      return { kind: t.kind, id: t.id, workbenchId: t.workbenchId };
    case "feeds":
    case "organize":
    case "jobs":
      return { kind: t.kind, id: t.id };
  }
}

const SECTION_IDS: readonly string[] = ["general", "ai", "collect", "keyboard", "data"] satisfies SettingsSection[];
const IMPORT_TABS: readonly string[] = ["urls", "markdown", "pdf"] satisfies ImportTab[];
const LANG_MODES: readonly string[] = ["original", "mixed", "translated"] satisfies LanguageMode[];
const COMPANION_TABS: readonly string[] = ["note", "summary", "learn", "info", "stickies"] satisfies CompanionTab[];

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isId = (v: unknown): v is Id => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isStr = (v: unknown): v is string => typeof v === "string";
const isWebviewKey = (v: unknown): v is string => isStr(v) && /^[0-9A-Za-z_-]+$/.test(v);

function parseReaderLang(v: unknown): ReaderLang | null {
  if (typeof v !== "object" || v === null) {
    return null;
  }
  const o = v as Record<string, unknown>;
  if (!isStr(o.mode) || !LANG_MODES.includes(o.mode) || !isNum(o.percent)) {
    return null;
  }
  return { mode: o.mode as LanguageMode, percent: Math.max(0, Math.min(100, Math.round(o.percent))) };
}

function parseCompanion(v: unknown): CompanionState | null {
  if (typeof v !== "object" || v === null) {
    return null;
  }
  const o = v as Record<string, unknown>;
  if (typeof o.open !== "boolean" || !isStr(o.tab) || !COMPANION_TABS.includes(o.tab)) {
    return null;
  }
  return { open: o.open, tab: o.tab as CompanionTab };
}

function parsePendingChat(v: unknown): PendingChat | null {
  if (typeof v !== "object" || v === null) {
    return null;
  }
  const o = v as Record<string, unknown>;
  if (!isStr(o.id) || !o.id || !isStr(o.question) || !o.question) {
    return null;
  }
  return { id: o.id, question: o.question };
}

/** Validates an incoming cross-window tab transfer payload, dropping any unknown or non-serializable fields. */
export function parseTransfer(v: unknown): TabTransfer | null {
  if (typeof v !== "object" || v === null) {
    return null;
  }
  const o = v as Record<string, unknown>;
  switch (o.kind) {
    case "reader": {
      if (!isNum(o.articleId)) {
        return null;
      }
      const readerLang = o.readerLang === undefined ? undefined : parseReaderLang(o.readerLang);
      const companion = o.companion === undefined ? undefined : parseCompanion(o.companion);
      if (readerLang === null || companion === null) {
        return null;
      }
      return { kind: "reader", articleId: o.articleId, ...(readerLang && { readerLang }), ...(companion && { companion }) };
    }
    case "page": {
      if (!isStr(o.url)) {
        return null;
      }
      if (o.key !== undefined && !isWebviewKey(o.key)) {
        return null;
      }
      const readerLang = o.readerLang === undefined ? undefined : parseReaderLang(o.readerLang);
      const companion = o.companion === undefined ? undefined : parseCompanion(o.companion);
      if (readerLang === null || companion === null) {
        return null;
      }
      return {
        kind: "page",
        url: o.url,
        title: isStr(o.title) ? o.title : "",
        saved: isNum(o.saved) ? o.saved : null,
        ...(o.key !== undefined && { key: o.key }),
        ...(readerLang && { readerLang }),
        ...(companion && { companion }),
      };
    }
    case "research": {
      const pending = o.pending === undefined ? undefined : parsePendingChat(o.pending);
      if (pending === null) {
        return null;
      }
      return {
        kind: "research",
        ...(o.threadId === null || isNum(o.threadId) ? { threadId: o.threadId } : {}),
        ...(isStr(o.scopeKey) && { scopeKey: o.scopeKey }),
        ...(isStr(o.draft) && o.draft ? { draft: o.draft } : {}),
        ...(pending && { pending }),
      };
    }
    case "knowledge":
      return {
        kind: "knowledge",
        ...(o.tab === "concepts" || o.tab === "vocab" ? { tab: o.tab } : {}),
        ...(isStr(o.concept) && { concept: o.concept }),
      };
    case "settings":
      return { kind: "settings", ...(isStr(o.section) && SECTION_IDS.includes(o.section) ? { section: o.section as SettingsSection } : {}) };
    case "import":
      return { kind: "import", ...(isStr(o.tab) && IMPORT_TABS.includes(o.tab) ? { tab: o.tab as ImportTab } : {}) };
    case "pad":
      return isNum(o.workbenchId) ? { kind: "pad", workbenchId: o.workbenchId } : null;
    case "feeds":
    case "organize":
    case "jobs":
      return { kind: o.kind };
    default:
      return null;
  }
}

/** Merges one-shot transfer-only fields (`companion`, `pending`) onto the matching tab of a newly opened pop-out layout. */
export function applyTransferHandoff(l: Workspace, transfer: TabTransfer): Workspace {
  const first = allTabs(l)[0];
  if (!first || first.kind !== transfer.kind) {
    return l;
  }
  if (first.kind === "reader" && transfer.kind === "reader" && first.articleId === transfer.articleId && transfer.companion) {
    return replaceTab(l, { ...first, companion: transfer.companion });
  }
  if (first.kind === "page" && transfer.kind === "page" && first.url === transfer.url && transfer.companion) {
    return replaceTab(l, { ...first, companion: transfer.companion });
  }
  if (first.kind === "research" && transfer.kind === "research" && transfer.pending) {
    return replaceTab(l, { ...first, pending: transfer.pending });
  }
  return l;
}

/** A stored tab other than a Reader or Page; null when it is none this version writes. */
function parseTool(t: Record<string, unknown>, id: Id): ToolTab | null {
  switch (t.kind) {
    case "research":
      return {
        kind: "research",
        id,
        threadId: isNum(t.threadId) ? t.threadId : null,
        ...(isStr(t.scopeKey) && { scopeKey: t.scopeKey }),
        ...(isStr(t.draft) && { draft: t.draft }),
      };
    case "knowledge":
      return { kind: "knowledge", id, tab: t.tab === "vocab" ? "vocab" : "concepts" };
    case "settings":
      return { kind: "settings", id, ...(isStr(t.section) && SECTION_IDS.includes(t.section) && { section: t.section as SettingsSection }) };
    case "import":
      return { kind: "import", id, ...(isStr(t.tab) && IMPORT_TABS.includes(t.tab) && { tab: t.tab as ImportTab }) };
    case "pad":
      return isNum(t.workbenchId) ? { kind: "pad", id, workbenchId: t.workbenchId } : null;
    case "feeds":
    case "organize":
    case "jobs":
      return { kind: t.kind, id };
    default:
      return null;
  }
}

export const serialize = (l: Workspace): string => JSON.stringify({ root: strip(l.root), focused: l.focused } satisfies PersistedWorkspace);

/** `seen` enforces unique positive integer ids across nodes and tabs. Null when any invariant is broken. */
function parseNode(v: unknown, seen: Set<number>, createKey: () => string): Node | null {
  if (typeof v !== "object" || v === null) {
    return null;
  }
  const o = v as Record<string, unknown>;
  if (!isId(o.id) || seen.has(o.id)) {
    return null;
  }
  seen.add(o.id);
  if (o.kind === "split") {
    if (!Array.isArray(o.children) || !Array.isArray(o.sizes) || o.children.length < 2 || o.sizes.length !== o.children.length) {
      return null;
    }
    const sizes: number[] = [];
    for (const raw of o.sizes) {
      if (!isNum(raw) || raw <= 0) {
        return null;
      }
      sizes.push(raw);
    }
    if (o.dir !== "row" && o.dir !== "column") {
      return null;
    }
    const children: Node[] = [];
    for (const raw of o.children) {
      const child = parseNode(raw, seen, createKey);
      if (!child) {
        return null;
      }
      children.push(child);
    }
    const total = sizes.reduce((s, x) => s + x, 0);
    if (!Number.isFinite(total) || total <= 0) {
      return null;
    }
    return { kind: "split", id: o.id, dir: o.dir, children, sizes: sizes.map((x) => x / total) };
  }
  if (o.kind !== "pane" || !Array.isArray(o.tabs)) {
    return null;
  }
  const tabs: Tab[] = [];
  for (const raw of o.tabs) {
    if (typeof raw !== "object" || raw === null) {
      return null;
    }
    const t = raw as Record<string, unknown>;
    if (!isId(t.id) || seen.has(t.id)) {
      return null;
    }
    seen.add(t.id);
    if (t.kind === "reader" && isNum(t.articleId)) {
      const readerLang = t.readerLang === undefined ? undefined : parseReaderLang(t.readerLang);
      if (readerLang === null) {
        return null;
      }
      tabs.push({ kind: "reader", id: t.id, articleId: t.articleId, ...(readerLang && { readerLang }) });
    }
    // Layouts written before G52 have no key: the tab gets a fresh webview, as a restored tab does anyway.
    else if (t.kind === "page" && isStr(t.url)) {
      const readerLang = t.readerLang === undefined ? undefined : parseReaderLang(t.readerLang);
      if (readerLang === null) {
        return null;
      }
      tabs.push({
        kind: "page",
        id: t.id,
        key: isStr(t.key) && t.key.length > 0 ? t.key : createKey(),
        url: t.url,
        title: isStr(t.title) ? t.title : "",
        seq: 0,
        loading: false,
        // Known before the page loads, so that it opens where its article was left; the load checks it again.
        saved: isNum(t.saved) ? t.saved : null,
        ...(readerLang && { readerLang }),
      });
    } else {
      const tool = parseTool(t, t.id);
      if (!tool) {
        return null;
      }
      tabs.push(tool);
    }
  }
  let active: Id | null;
  if (tabs.length === 0) {
    if (o.active !== null && o.active !== undefined) {
      return null;
    }
    active = null;
  } else {
    if (!isId(o.active) || !tabs.some((t) => t.id === o.active)) {
      return null;
    }
    active = o.active;
  }
  return { kind: "pane", id: o.id, tabs, active };
}

export function parse(json: string, createKey: () => string = newKey): Workspace | null {
  try {
    const raw: unknown = JSON.parse(json);
    if (typeof raw !== "object" || raw === null) {
      return null;
    }
    const s = raw as { root?: unknown; focused?: unknown };
    const seen = new Set<number>();
    const root = parseNode(s.root, seen, createKey);
    if (!root) {
      return null;
    }
    const all = panes(root);
    if (!isId(s.focused) || !all.some((p) => p.id === s.focused)) {
      return null;
    }
    let maxId = 0;
    for (const id of seen) {
      if (id > maxId) {
        maxId = id;
      }
    }
    return { root, focused: s.focused, next: maxId + 1, askSeq: 0 };
  } catch {
    return null;
  }
}

/**
 * A workbench's stored layout, to show in place of the window's: its pages get webviews of their own, as a key stored with
 * it may name one another window holds now (a tab dragged out since). `minAskSeq` keeps `askSeq` monotonic across desk
 * switches so per-tab seq caches in mounted/remembered panes never drop a newly issued jump or ask.
 */
export function parseDesk(json: string | null, createKey: () => string = newKey, minAskSeq = 0): Workspace {
  const base = (json && parse(json, createKey)) || single();
  const askSeq = Math.max(base.askSeq, minAskSeq);
  return {
    ...base,
    askSeq,
    root: mapPanes(base.root, (p) => ({ ...p, tabs: p.tabs.map((t) => (t.kind === "page" ? { ...t, key: createKey() } : t)) })),
  };
}

export function load(key = LAYOUT_KEY): Workspace {
  try {
    return parse(localStorage.getItem(key) ?? "") ?? single();
  } catch {
    return single();
  }
}

/** What each key last held: transient page state (loading, translating progress) changes the layout, not what is saved. */
const written = new Map<string, string>();

/** Clears the write-dedup cache for `key` when a window's storage entry is removed. */
export function forgetSaved(key = LAYOUT_KEY) {
  written.delete(key);
}

export function save(l: Workspace, key = LAYOUT_KEY) {
  const s = serialize(l);
  if (written.get(key) === s) {
    return;
  }
  written.set(key, s);
  try {
    localStorage.setItem(key, s);
  } catch {
    // Blocked storage: the layout lasts for this session only.
  }
}
