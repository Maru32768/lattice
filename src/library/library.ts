// The library's article set is one query: scope ∧ facets (∧ search). All of it is derived
// client-side from the full article list, which the backend returns without a limit.
import type { ArticleFilter, ArticleKind, ArticleRow, FeedRow, FolderRow, GroupRow } from "../api.ts";
import { feedName } from "./groups.ts";
import type { PlainKey, T } from "../i18n/index.ts";
import type { PickOption, PickSection } from "../ui/pickRows.ts";

/** NAVIGATION layer: exactly one, chosen in the sidebar; replaces the previous one. */
export type Scope =
  | { kind: "recent" } // saved within the last 7 days
  | { kind: "unread" }
  | { kind: "favorites" }
  | { kind: "all" }
  | { kind: "feed"; id: number | null } // null = 手動追加
  | { kind: "group"; id: number }
  | { kind: "folder"; id: number } // a feed folder's feeds
  | { kind: "important"; min: number } // importance at least min (Settings › 重要度)
  | { kind: "kind"; article_kind: ArticleKind } // 届いたもの, Library, アーカイブ
  | { kind: "study_site"; id: number };

export type ArticleState = "unread" | "read" | "favorite" | "issue";

/** FACETS layer: AND across dimensions, OR within one (tags: tagMode). Empty array = dimension off. */
export interface Facets {
  tags: string[];
  tagMode: "all" | "any";
  feeds: (number | null)[];
  groups: number[];
  relevance: (number | null)[]; // importance 1-5; null = 未判定
  state: ArticleState[]; // issue = fetch/extraction failed or thin
}

export type Dim = "tags" | "groups" | "feeds" | "relevance" | "state";
export type DimValue<D extends Dim> = Facets[D][number];

export const DIMS: Dim[] = ["tags", "groups", "feeds", "relevance", "state"];
export const DIM_LABELS: Record<Dim, PlainKey> = {
  tags: "common.tag",
  groups: "common.group",
  feeds: "common.source",
  relevance: "common.relevance",
  state: "library.state",
};
export const NO_FACETS: Facets = { tags: [], tagMode: "all", feeds: [], groups: [], relevance: [], state: [] };

/** Facets read back from storage: each dimension a list, and a tag mode. */
export const isFacets = (v: unknown): v is Facets => {
  const f = v as Record<string, unknown> | null | undefined;
  return DIMS.every((d) => Array.isArray(f?.[d])) && (f?.tagMode === "all" || f?.tagMode === "any");
};

/** The importances the list's 重要 chip shows: `min` and up. */
export const importantRange = (min: number) => [1, 2, 3, 4, 5].filter((v) => v >= min);

/** A 重要 chip picked under another threshold narrows by the current one (a range up to 5 is the chip's). */
export function followThreshold(f: Facets, min: number | null): Facets {
  const r = f.relevance;
  const chip = r.length > 0 && r.every((v, i) => v != null && v === (r[0] as number) + i) && r.at(-1) === 5;
  return min == null || !chip || r[0] === min ? f : { ...f, relevance: importantRange(min) };
}

/** What the facets used in a scope are kept under: 重要 is one list whatever its minimum. */
export const scopeKey = (s: Scope) => JSON.stringify(s.kind === "important" ? { kind: s.kind } : s);

/** Ids of groups, feeds and folders that were deleted. */
export type Gone = Record<"group" | "feed" | "folder", ReadonlySet<number>>;

export function goneSince(before: Gone, now: Gone): Gone | null {
  const missing = (key: keyof Gone) => new Set([...before[key]].filter((id) => !now[key].has(id)));
  const gone = { group: missing("group"), feed: missing("feed"), folder: missing("folder") };
  return gone.group.size + gone.feed.size + gone.folder.size === 0 ? null : gone;
}

/** The facets without the deleted groups and feeds; the same object when they name none. */
export function withoutGone(f: Facets, gone: Gone): Facets {
  const groups = f.groups.filter((g) => !gone.group.has(g));
  const feeds = f.feeds.filter((x) => x == null || !gone.feed.has(x));
  return groups.length === f.groups.length && feeds.length === f.feeds.length ? f : { ...f, groups, feeds };
}

/** The keys of the deleted lists among the scopes. */
export const goneKeys = (gone: Gone) =>
  new Set([
    ...[...gone.group].map((id) => scopeKey({ kind: "group", id })),
    ...[...gone.feed].map((id) => scopeKey({ kind: "feed", id })),
    ...[...gone.folder].map((id) => scopeKey({ kind: "folder", id })),
  ]);

/** Mirrors relevance.rs SCORES (1-5), judged against the 「自分について」 profile. */
export const RELEVANCE_LABELS: PlainKey[] = ["library.relevance1", "library.relevance2", "library.relevance3", "library.relevance4", "library.relevance5"];
export const STATE_LABELS: Record<ArticleState, PlainKey> = {
  unread: "common.unread",
  read: "library.read",
  favorite: "common.favorites",
  issue: "library.issue",
};

const RECENT_MS = 7 * 24 * 3600 * 1000;

export const hasIssue = (a: ArticleRow) => a.fetch_status === "failed" || a.extraction_status === "failed" || a.thin;

/** Pages kept under a study site are its own: the general lists leave them out (design-review §43). */
const GENERAL = new Set<Scope["kind"]>(["all", "recent", "unread", "favorites", "important"]);

export function inScope(a: ArticleRow, s: Scope, now: number): boolean {
  if (a.kind === "site_page" && GENERAL.has(s.kind)) {
    return false;
  }
  switch (s.kind) {
    case "all":
      return true;
    case "recent":
      return now - Date.parse(a.saved_at) <= RECENT_MS;
    case "unread":
      return a.read_status === "unread";
    case "favorites":
      return a.favorite;
    case "feed":
      return a.feed_id === s.id;
    case "group":
      return a.groups.includes(s.id);
    case "folder":
      return a.folder_id === s.id;
    case "important":
      return (a.relevance ?? 0) >= s.min;
    case "kind":
      return a.kind === s.article_kind;
    case "study_site":
      return a.study_site_id === s.id;
  }
}

/** The values an article has in one dimension (several for tags and state). */
export function valuesOf<D extends Dim>(a: ArticleRow, dim: D): DimValue<D>[] {
  const v = ((): unknown[] => {
    switch (dim) {
      case "tags":
        return a.tags;
      case "groups":
        return a.groups;
      case "feeds":
        return [a.feed_id];
      case "relevance":
        return [a.relevance];
      case "state":
        return [a.read_status, ...(a.favorite ? ["favorite"] : []), ...(hasIssue(a) ? ["issue"] : [])];
    }
  })();
  return v as DimValue<D>[];
}

function matchesDim(a: ArticleRow, f: Facets, dim: Dim): boolean {
  const want = f[dim] as unknown[];
  if (want.length === 0) {
    return true;
  }
  const have = valuesOf(a, dim) as unknown[];
  // The list's state chips (未読, お気に入り, 要対応) narrow together: unread favorites, not unread or favorite.
  if ((dim === "tags" && f.tagMode === "all") || dim === "state") {
    return want.every((t) => have.includes(t));
  }
  return have.some((v) => want.includes(v));
}

export function matches(a: ArticleRow, f: Facets): boolean {
  return DIMS.every((d) => matchesDim(a, f, d));
}

/**
 * Articles opened (and so marked read) while a list view was showing them stay in that view, so
 * 未読 does not lose the row under the reader. `view` is the scope ∧ facets they were kept for;
 * the shell starts over whenever the view or the screen changes.
 */
export interface Kept {
  view: string;
  ids: ReadonlySet<number>;
}

export const NO_KEPT: Kept = { view: "", ids: new Set() };
export const viewKey = (s: Scope, f: Facets) => JSON.stringify([s, f]);
export const keep = (k: Kept, view: string, id: number): Kept => ({ view, ids: new Set(k.view === view ? [...k.ids, id] : [id]) });

/** The list's rows: scope ∧ facets, plus the articles kept for this view. */
export function listed(all: ArticleRow[], s: Scope, f: Facets, now: number, k: Kept): { scoped: ArticleRow[]; shown: ArticleRow[] } {
  const kept = k.view === viewKey(s, f) ? k.ids : NO_KEPT.ids;
  const scoped = all.filter((a) => kept.has(a.id) || inScope(a, s, now));
  return { scoped, shown: scoped.filter((a) => kept.has(a.id) || matches(a, f)) };
}

export const isActive = (f: Facets, dim: Dim) => f[dim].length > 0;
export const activeDims = (f: Facets) => DIMS.filter((d) => isActive(f, d));
export const without = (f: Facets, dim: Dim): Facets => ({ ...f, [dim]: [] });

/** Toggles one value in a dimension. */
export function toggle<D extends Dim>(f: Facets, dim: D, v: DimValue<D>): Facets {
  const cur = f[dim] as DimValue<D>[];
  return { ...f, [dim]: cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v] };
}

/** Count of articles in `rows` per value of one dimension. */
export function countBy<D extends Dim>(rows: ArticleRow[], dim: D): Map<DimValue<D>, number> {
  const m = new Map<DimValue<D>, number>();
  for (const a of rows) {
    for (const v of valuesOf(a, dim)) {
      m.set(v, (m.get(v) ?? 0) + 1);
    }
  }
  return m;
}

const STATE_ORDER = ["unread", "read", "favorite", "issue"] as const;

/** Every value a dimension can take in the library (tags/feeds from the articles themselves). */
export function universe(dim: Dim, all: ArticleRow[]): DimValue<Dim>[] {
  if (dim === "state") {
    return [...STATE_ORDER];
  }
  if (dim === "relevance") {
    return [...RELEVANCE_LABELS.map((_, i) => 5 - i), null];
  }
  return [...countBy(all, dim).keys()];
}

/**
 * The rows a dimension's popover counts against ("件数は現在の集合内"): the set with that
 * dimension's own filter removed, so OR choices still show their counts. Tags in "all" mode
 * narrow the set, so each count is what picking that tag would leave.
 */
export function facetBase(scoped: ArticleRow[], f: Facets, dim: Dim): ArticleRow[] {
  const base = dim === "tags" && f.tagMode === "all" ? f : without(f, dim);
  return scoped.filter((a) => matches(a, base));
}

/**
 * The tag filter's sections for `q`, with `counts` the set's articles per tag (`facetBase`). With no query, every tag
 * in the set, by count. With a query, the matching tags in the set and then those outside it, each with the tags that
 * start with it first.
 */
export function tagSections(tags: readonly string[], counts: ReadonlyMap<string, number>, q: string, t: T): PickSection[] {
  const n = (tag: string) => counts.get(tag) ?? 0;
  const opt = (tag: string): PickOption => ({ key: tag, label: tag });
  const ql = q.trim().toLowerCase();
  if (!ql) {
    const inSet = tags.filter((x) => n(x) > 0).sort((a, b) => n(b) - n(a));
    return [{ label: t("facetPopover.inSet"), note: t("facetPopover.count"), options: inSet.map(opt) }];
  }
  const rank = (x: string) => (x.toLowerCase().startsWith(ql) ? 0 : 1);
  const hit = tags.filter((x) => x.toLowerCase().includes(ql));
  const inSet = hit.filter((x) => n(x) > 0).sort((a, b) => rank(a) - rank(b) || n(b) - n(a));
  const outSet = hit.filter((x) => n(x) === 0).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return [
    { label: t("facetPopover.inSet"), note: t("facetPopover.matchOrder"), options: inSet.map(opt) },
    { label: t("facetPopover.outSet"), note: String(outSet.length), options: outSet.map(opt) },
  ];
}

export const groupName = (id: number, groups: GroupRow[], t: T) => groups.find((g) => g.id === id)?.name ?? t("common.group");

/** `feeds` names a feed none of `all` comes from yet. */
export function scopeLabel(s: Scope, all: ArticleRow[], groups: GroupRow[], t: T, folders: FolderRow[] = [], feeds: FeedRow[] = []): string {
  switch (s.kind) {
    case "recent":
      return t("library.recent");
    case "unread":
      return t("common.unread");
    case "favorites":
      return t("common.favorites");
    case "all":
      return t("common.allArticles");
    case "feed": {
      const f = s.id == null ? undefined : feeds.find((x) => x.id === s.id);
      return f ? feedName(f) : valueLabel("feeds", s.id, all, groups, t);
    }
    case "group":
      return groupName(s.id, groups, t);
    case "folder":
      return folders.find((f) => f.id === s.id)?.name ?? t("common.folder");
    case "important":
      return t("library.important");
    case "kind":
      return t(KIND_LABELS[s.article_kind]);
    case "study_site":
      return t("drawer.studySites");
  }
}

export const KIND_LABELS: Record<ArticleKind, PlainKey> = {
  feed_inbox: "drawer.inbox",
  library: "drawer.library",
  archived: "drawer.archive",
  site_page: "drawer.studySites",
};

/** Display name of a facet value; feed names come from the articles' feed_title (none left: the feed was deleted). */
const titlesByList = new WeakMap<ArticleRow[], Map<number, string | null>>();
/** Feed titles by feed id, read off the articles once per list: a label per feed scanned every article. */
function feedTitles(all: ArticleRow[]) {
  let m = titlesByList.get(all);
  if (!m) {
    m = new Map();
    for (const a of all) {
      if (a.feed_id != null && !m.has(a.feed_id)) {
        m.set(a.feed_id, a.feed_title);
      }
    }
    titlesByList.set(all, m);
  }
  return m;
}

export function valueLabel<D extends Dim>(dim: D, v: DimValue<D>, all: ArticleRow[], groups: GroupRow[], t: T): string {
  switch (dim) {
    case "tags":
      return v as string;
    case "groups":
      return groupName(v as number, groups, t);
    case "feeds": {
      if (v == null) {
        return t("common.manual");
      }
      return feedTitles(all).get(v as number) ?? t("library.feedDeleted");
    }
    case "relevance": {
      const label = v == null ? "library.relevanceNone" : RELEVANCE_LABELS[(v as number) - 1];
      return label ? t(label) : String(v);
    }
    default:
      return t(STATE_LABELS[v as ArticleState]);
  }
}

/** "postgres + mvcc" (all) / "postgres / mvcc" (any). */
export function facetLabel(f: Facets, dim: Dim, all: ArticleRow[], groups: GroupRow[], t: T): string {
  const sep = dim === "tags" && f.tagMode === "all" ? " + " : " / ";
  return (f[dim] as DimValue<Dim>[]).map((v) => valueLabel(dim, v, all, groups, t)).join(sep);
}

/** Scope → ArticleFilter for the backend (search / chat scope). "recent" → { kind: "all" }. */
export function toFilter(s: Scope): ArticleFilter {
  return s.kind === "recent" ? { kind: "all" } : s;
}

export const sameScope = (a: Scope, b: Scope) => JSON.stringify(a) === JSON.stringify(b);

/** Where the drawer was: the list picked, the level shown, and the study site it showed on its own. */
export interface DrawerPlace {
  scope: Scope;
  level: "root" | "items" | "sites";
  site: number | null;
}
export const DEFAULT_PLACE: DrawerPlace = { scope: { kind: "all" }, level: "items", site: null };
const PLACE_KEY = "lattice.drawer.place";
const LEVELS: readonly string[] = ["root", "items", "sites"];

/** The drawer's place at the last close, per device; null when none was kept or it does not read as one. */
export function loadDrawerPlace(): DrawerPlace | null {
  try {
    const p = JSON.parse(localStorage.getItem(PLACE_KEY) ?? "null") as Partial<DrawerPlace> | null;
    return p && typeof p.scope?.kind === "string" && LEVELS.includes(p.level ?? "") && (p.site === null || typeof p.site === "number")
      ? (p as DrawerPlace)
      : null;
  } catch {
    return null;
  }
}
export function saveDrawerPlace(p: DrawerPlace) {
  try {
    localStorage.setItem(PLACE_KEY, JSON.stringify(p));
  } catch {
    /* the next start shows the default */
  }
}

/** Whether every list a saved place names has been read at least once. */
export function placeReady(p: DrawerPlace, ready: { group: boolean; feed: boolean; folder: boolean; site: boolean }): boolean {
  const s = p.scope;
  const scopeOk =
    (s.kind !== "group" || ready.group) &&
    (s.kind !== "feed" || s.id === null || ready.feed) &&
    (s.kind !== "folder" || ready.folder) &&
    (s.kind !== "study_site" || ready.site);
  return scopeOk && (p.level !== "sites" || p.site === null || ready.site);
}

/** Whether the place names a group, feed, folder or study site no longer in the lists. */
export function placeGone(p: DrawerPlace, live: Gone & { site: ReadonlySet<number> }): boolean {
  const s = p.scope;
  const scopeGone =
    (s.kind === "group" && !live.group.has(s.id)) ||
    (s.kind === "feed" && s.id !== null && !live.feed.has(s.id)) ||
    (s.kind === "folder" && !live.folder.has(s.id)) ||
    (s.kind === "study_site" && !live.site.has(s.id));
  return scopeGone || (p.level === "sites" && p.site !== null && !live.site.has(p.site));
}
