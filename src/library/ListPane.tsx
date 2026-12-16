import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { siteOf, type ArticleKind, type ArticleRow, type ArticleSort, type GroupRow, type PadSave, type WorkbenchRow } from "../api";
import {
  DIMS,
  DIM_LABELS,
  NO_FACETS,
  activeDims,
  facetBase,
  facetLabel,
  importantRange,
  toggle,
  without,
  type ArticleState,
  type Dim,
  type Facets,
} from "./library";
import { flatten, type Group } from "./groups";
import { pick } from "./selection";
import { FacetPopover } from "./FacetPopover";
import { GroupPicker } from "./GroupPicker";
import { Menu, openOverlays, type MenuItem } from "../ui/Popover";
import { getBindings } from "../lib/keys";
import { actionFor, keyOf } from "../lib/keymap";
import { ActionKey, Icon, Kbd } from "../ui/Icon";
import { Favicon } from "../ui/Favicon";
import { onMiddle } from "../lib/middle";
import { paneOf } from "../layout/panes";
import { useT, type PlainKey } from "../i18n";
import { Importance, badge, mmdd } from "./rowMeta";
import { placeStore } from "../lib/places";
import { UpButton } from "./ListDrawer";
import { DeskHeader } from "./DeskHeader";

export type Grouping = "none" | "feed";

/** Minimal read-only store slice so list rows subscribe to cursor moves without importing `app/`. */
export interface CursorStore {
  getState: () => { cursor: number | null };
  subscribe: (listener: (state: { cursor: number | null }) => void) => () => void;
}

export const SORTS: [ArticleSort, PlainKey][] = [
  ["saved_desc", "listPane.savedDesc"],
  ["saved_asc", "listPane.savedAsc"],
  ["published_desc", "listPane.publishedDesc"],
  ["relevance_desc", "listPane.relevanceDesc"],
  ["title_asc", "listPane.titleAsc"],
];
const GROUPINGS: [Grouping, PlainKey][] = [
  ["none", "common.none"],
  ["feed", "common.source"],
];

/** A list line: a group heading or an article row; the virtualized list draws only those in view. */
type Item = { kind: "head"; g: Group<ArticleRow>; depth: number; key: string } | { kind: "row"; a: ArticleRow };

/**
 * The heights of `.row` and `.grp-h` in App.css, given to Virtuoso as `heightEstimates`. It takes an item not yet drawn
 * to be as tall as its estimate and corrects it once drawn: with estimates off, the scrollbar drifted from the mouse
 * while dragged (Chrome does not move the thumb as the content grows) and scrolling up shifted the rows. No
 * `defaultItemHeight` beside them: it seeds the sizes first, and Virtuoso then ignores the estimates.
 */
const ROW_H = 104;
const HEAD_H = 27;

/** A heading's key is its path. */
function itemsOf(groups: Group<ArticleRow>[], depth = 0, path = "", out: Item[] = []): Item[] {
  for (const g of groups) {
    const key = `${path}/${g.key}`;
    if (g.label) {
      out.push({ kind: "head", g, depth, key });
    }
    if (g.children) {
      itemsOf(g.children, depth + 1, key, out);
    } else {
      for (const a of g.articles) {
        out.push({ kind: "row", a });
      }
    }
  }
  return out;
}

/**
 * `sel`: the open article; `cur`: the keyboard cursor (j / k), opened with Enter. `picked` is set
 * while rows are picked for a bulk action: a click then picks instead of opening (Shift+click
 * starts picking).
 */
export function ArticleRowView({
  a,
  sel,
  cursorStore,
  fallbackCursorId,
  sort,
  translating,
  picked,
  onOpen,
  onPick,
  onCursor,
  onMenu,
}: {
  a: ArticleRow;
  sel: boolean;
  cursorStore: CursorStore;
  fallbackCursorId: number | null;
  sort: ArticleSort;
  translating: string | null;
  picked?: boolean;
  onOpen: (newTab: boolean) => void;
  onPick?: (range: boolean) => void;
  onCursor: () => void;
  onMenu?: (e: React.MouseEvent<HTMLElement>) => void;
}) {
  const t = useT();
  const cur = useSyncExternalStore(cursorStore.subscribe, () => (cursorStore.getState().cursor ?? fallbackCursorId) === a.id);
  const b = badge(a, translating, t);
  const unread = a.read_status === "unread";
  return (
    <button
      className={`row${sel ? " sel" : ""}${cur ? " cur" : ""}${unread ? "" : " read"}${picked !== undefined ? " picking" : ""}`}
      onClick={(e) => (onPick && (picked !== undefined || e.shiftKey) ? onPick(e.shiftKey) : onOpen(e.ctrlKey || e.metaKey))}
      {...onMiddle(() => onOpen(true))}
      onFocus={onCursor}
      onContextMenu={onMenu}
      aria-current={sel || undefined}
      aria-pressed={picked}
      data-id={a.id}
    >
      {picked !== undefined && (
        <span className="cb" data-checked={picked ? "true" : undefined} aria-hidden="true">
          {picked && "✓"}
        </span>
      )}
      {unread && <span className="dot" role="img" aria-label={t("common.unread")} />}
      <span className="t" title={a.title ?? a.original_url}>
        {a.title ?? a.original_url}
      </span>
      <span className="meta">
        <span className="with-ico">
          <Favicon domain={a.domain} feed={a.feed_id} />
          {a.feed_title ?? a.site_name ?? siteOf(a, t)}
        </span>
        <span>{mmdd((sort === "published_desc" && a.published_at) || a.saved_at)}</span>
        <Importance a={a} />
        {a.favorite && (
          <span className="fav" role="img" aria-label={t("common.favorites")}>
            <Icon name="star" size="sm" />
          </span>
        )}
        {b && <span className={`bd ${b[0]}`}>{b[1]}</span>}
      </span>
      {a.tags.length > 0 && <span className="tags">{a.tags.join(" · ")}</span>}
    </button>
  );
}

/** Active facets as removable chips, inactive dimensions as popover openers. */
export function FacetBar({
  facets,
  onFacets,
  scoped,
  all,
  groups,
  dims: shownDims,
  hidden,
  children,
  trailing,
}: {
  facets: Facets;
  onFacets: (f: Facets) => void;
  scoped: ArticleRow[];
  all: ArticleRow[];
  groups: GroupRow[];
  dims?: Dim[];
  /** Dimensions the caller shows as its own chips. */
  hidden?: Dim[];
  children?: React.ReactNode;
  /** Controls placed after the dimension chips (e.g. a right-aligned clear button). */
  trailing?: React.ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState<{ dim: Dim; el: HTMLElement } | null>(null);
  // Without groups the dimension would only open an empty popover.
  const dims = (shownDims ?? DIMS).filter((d) => groups.length > 0 || d !== "groups");
  const active = activeDims(facets).filter((d) => !hidden?.includes(d));
  const toggleOpen = (dim: Dim) => (e: React.MouseEvent<HTMLElement>) => {
    const el = e.currentTarget.closest<HTMLElement>(".chip")!;
    setOpen((o) => (o?.dim === dim ? null : { dim, el }));
  };
  // Picking a dimension's first value replaces its chip (button → active chip). The open popover
  // follows the dimension to the new chip, so it still toggles from it and returns focus to it.
  const chipRef = (dim: Dim) => (el: HTMLElement | null) => {
    if (el && open?.dim === dim && open.el !== el) {
      setOpen({ dim, el });
    }
  };
  return (
    <div className="chips">
      {children}
      {active.map((d) => (
        <span key={d} ref={chipRef(d)} className={`chip${open?.dim === d ? " open" : ""}`} data-active="true">
          <button className="chip-body" onClick={toggleOpen(d)} aria-haspopup="dialog" aria-expanded={open?.dim === d}>
            <span className="k">{t(DIM_LABELS[d])}</span>
            {facetLabel(facets, d, all, groups, t)}
          </button>
          <button className="x" onClick={() => onFacets(without(facets, d))} aria-label={t("listPane.clearFacet", { label: t(DIM_LABELS[d]) })}>
            <Icon name="x" size="sm" />
          </button>
        </span>
      ))}
      {dims
        .filter((d) => !active.includes(d))
        .map((d) => (
          <button
            key={d}
            ref={chipRef(d)}
            className={`chip${d === "state" ? " dashed" : ""}${open?.dim === d ? " open" : ""}`}
            onClick={toggleOpen(d)}
            aria-haspopup="dialog"
            aria-expanded={open?.dim === d}
          >
            {t(DIM_LABELS[d])}
            {d !== "state" && <Icon name="down" size="sm" />}
          </button>
        ))}
      {trailing}
      {open && (
        // Each dimension's own popover: one opens where its chip is (`Popover` takes its place on opening).
        <FacetPopover
          key={open.dim}
          dim={open.dim}
          facets={facets}
          onFacets={onFacets}
          base={facetBase(scoped, facets, open.dim)}
          all={all}
          groups={groups}
          anchor={open.el}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/** The list's state chips, each a value of the state facet. */
const STATE_CHIPS: [ArticleState, PlainKey][] = [
  ["unread", "common.unread"],
  ["favorite", "common.favorites"],
  ["issue", "library.issue"],
];

/** Where a list was left: the line at its top, its index then, and how far past its top the list was scrolled (px). */
interface ListPlace {
  item: string;
  index: number;
  offset: number;
}
const isListPlace = (v: unknown): v is ListPlace => {
  const p = v as ListPlace | null;
  return typeof p?.item === "string" && Number.isInteger(p.index) && p.index >= 0 && Number.isFinite(p.offset);
};
/** Each list's place on this device, by scope, filters and grouping: kept across the settings, the closed list and restarts. */
const listPlaces = placeStore<ListPlace>("lattice.listPlaces", 100, isListPlace);

const itemKey = (it: Item) => (it.kind === "head" ? it.key : String(it.a.id));

/**
 * The place of the list in `scroller`; null at its top. Undefined while no line is drawn there: a list coming back stops
 * "scrolling" at 0 before it goes to its place, and at its place before the lines are there.
 */
function placeOf(scroller: HTMLElement, items: Item[]): ListPlace | null | undefined {
  const top = scroller.getBoundingClientRect().top;
  const line = [...scroller.querySelectorAll<HTMLElement>("[data-index]")].find((el) => el.getBoundingClientRect().bottom > top);
  const index = Number(line?.dataset.index);
  const it = items[index];
  if (!line || !it) {
    return undefined;
  }
  return scroller.scrollTop === 0 ? null : { item: itemKey(it), index, offset: top - line.getBoundingClientRect().top };
}

function keepPlace(place: string, scroller: HTMLElement | Window | null, items: Item[]) {
  // Hidden (a zoomed document covers the list): nothing to measure, and the place kept stays right.
  if (scroller instanceof HTMLElement && scroller.clientHeight > 0) {
    const now = placeOf(scroller, items);
    if (now !== undefined) {
      listPlaces.set(place, now);
    }
  }
}

/**
 * One list's lines (`place`: its key in `listPlaces`), drawn from where the list was left; the place is kept whenever the
 * list stops scrolling, which is all that moves it. Keyed by the list, so another list or grouping is a new one.
 */
function Rows({
  place,
  items,
  cursorStore,
  selectedId,
  renderItem,
}: {
  place: string;
  items: Item[];
  cursorStore: CursorStore;
  selectedId: number | null;
  renderItem: (i: number, it: Item) => ReactNode;
}) {
  const virtuoso = useRef<VirtuosoHandle>(null);
  const body = useRef<HTMLElement | Window | null>(null);
  const [start] = useState(() => {
    const p = listPlaces.get(place);
    const i = p ? items.findIndex((it) => itemKey(it) === p.item) : -1;
    // The top line has gone since (read and out of 未読, deleted): about as far down instead.
    return p ? { index: i >= 0 ? i : Math.min(p.index, items.length - 1), align: "start" as const, offset: i >= 0 ? p.offset : 0 } : 0;
  });
  // The cursor's row may be out of view and so not mounted: scroll to it, then focus it as the shell's revealCursor would.
  const revealCursor = useEffectEvent((cursorId: number | null) => {
    const index = items.findIndex((it) => it.kind === "row" && it.a.id === cursorId);
    // A click focused the row (onFocus moved the cursor): it is in view. Virtuoso, not yet caught up with the scroll that
    // brought it there, would scroll again and move another row under the mouse before mouseup, losing the click.
    const focused = document.activeElement;
    if (index < 0 || (focused instanceof HTMLElement && focused.matches(".row") && focused.dataset.id === String(cursorId))) {
      return;
    }
    // Keys held down move the cursor faster than the list settles. The row they left is unmounted by then, and focus still
    // on it would be lost to the body.
    if (body.current instanceof HTMLElement && paneOf(focused)?.dataset.pane === "list") {
      const row = body.current.querySelector<HTMLElement>(`.row[data-id="${cursorId}"]`);
      if (row) {
        row.focus({ preventScroll: true });
      } else {
        // Only until the row is drawn: a ring around the whole list would flash.
        body.current.focus({ preventScroll: true, focusVisible: false });
      }
    }
    virtuoso.current?.scrollIntoView({
      index,
      done: () =>
        requestAnimationFrame(() => {
          const el = body.current instanceof HTMLElement ? body.current.querySelector<HTMLElement>(".row.cur") : null;
          if (el && paneOf(document.activeElement)?.dataset.pane === "list" && document.activeElement !== el) {
            el.focus({ preventScroll: true });
          }
        }),
    });
  });
  // Once per cursor move, not per list reload; nor when the list comes back, which shows its own place (the open
  // article's row may be far from it, as when the app starts again).
  const revealed = useRef<number | null>(null);
  const seeded = useRef(false);
  const seedReveal = useEffectEvent((cursor: number | null) => {
    revealed.current = cursor ?? selectedId;
    seeded.current = true;
  });
  const revealIfChanged = useEffectEvent((next: number | null) => {
    if (seeded.current && revealed.current !== next) {
      revealed.current = next;
      revealCursor(next);
    }
  });
  const onStoreCursor = useEffectEvent((cursor: number | null) => {
    revealIfChanged(cursor ?? selectedId);
  });
  useEffect(() => {
    seedReveal(cursorStore.getState().cursor);
    return cursorStore.subscribe((state) => {
      onStoreCursor(state.cursor);
    });
  }, [cursorStore]);
  useEffect(() => {
    revealIfChanged(cursorStore.getState().cursor ?? selectedId);
  }, [cursorStore, selectedId]);
  return (
    <Virtuoso
      ref={virtuoso}
      scrollerRef={(el) => {
        body.current = el;
      }}
      className="list-body"
      data={items}
      computeItemKey={(_, it) => itemKey(it)}
      itemContent={renderItem}
      heightEstimates={items.map((it) => (it.kind === "head" ? HEAD_H : ROW_H))}
      increaseViewportBy={400}
      initialTopMostItemIndex={start}
      isScrolling={(scrolling) => {
        if (!scrolling) {
          keepPlace(place, body.current, items);
        }
      }}
    />
  );
}

export function ListPane({
  title,
  listKey,
  count,
  total,
  facets,
  onFacets,
  scoped,
  all,
  groups,
  groupRows,
  sort,
  onSort,
  group,
  onGroup,
  selectedId,
  cursorStore,
  onCursor,
  translating,
  onOpen,
  onGroupMembers,
  onCreateGroup,
  onRowMenu,
  onDelete,
  onUp,
  onKind,
  desk,
  activeDesk,
  onSwitchDesk,
  onOpenPad,
  onDescribe,
  onSavePad,
  importantMin,
  onRescore,
  onMarkRead,
  noProfile,
  loaded,
}: {
  title: string;
  /** Names the list (its scope and filters), for keeping its place. */
  listKey: string;
  count: number;
  total: number;
  facets: Facets;
  onFacets: (f: Facets) => void;
  scoped: ArticleRow[];
  all: ArticleRow[];
  /** Shown articles; one unnamed group when not grouping. */
  groups: Group<ArticleRow>[];
  /** The user's groups (G53): the facet and the bulk グループに追加. */
  groupRows: GroupRow[];
  sort: ArticleSort;
  onSort: (s: ArticleSort) => void;
  group: Grouping;
  onGroup: (g: Grouping) => void;
  selectedId: number | null;
  cursorStore: CursorStore;
  onCursor: (id: number) => void;
  /** The label of an article being translated or waiting to be; none once it is done. */
  translating: (id: number) => string | undefined;
  /** `newTab`: Ctrl / middle click. */
  onOpen: (a: ArticleRow, newTab: boolean) => void;
  onGroupMembers: (group: number, ids: number[], add: boolean) => void;
  onCreateGroup: (name: string) => Promise<number>;
  /** A row's context menu, for that row or, when it is one of the picked rows, for all of them. */
  onRowMenu: (rows: ArticleRow[], from: HTMLElement) => void;
  /** Asks to delete the picked articles. */
  onDelete: (rows: ArticleRow[]) => void;
  /** Back to the drawer's upper level. */
  onUp: () => void;
  /** Moves articles out of 届いたもの: into the library or the archive. */
  onKind: (ids: number[], kind: ArticleKind) => void;
  /** The workbench the list is, for its description and pad. */
  desk?: WorkbenchRow;
  /** The main window's workbench; null in a pop-out. */
  activeDesk: number | null;
  /** Absent outside the main window. */
  onSwitchDesk?: (id: number) => void;
  onOpenPad: (id: number) => void;
  onDescribe: (id: number) => void;
  onSavePad: (desk: WorkbenchRow, body: string, revision: number) => Promise<PadSave>;
  /** The lowest score of the 重要 chip; null hides it (nothing to judge against). */
  importantMin: number | null;
  /** 「重要度を付け直す」 for the picked articles, resolving to how many were queued; absent when there is no profile to rate against. */
  onRescore?: (ids: number[]) => Promise<number>;
  /** Asks to mark every unread article shown as read. */
  onMarkRead: () => void;
  /** No 「自分について」 profile: nothing is rated, which the list says when sorted by importance. */
  noProfile?: boolean;
  /** The library has been read once: before that, an empty list is not yet an empty library. */
  loaded: boolean;
}) {
  const t = useT();
  const [rescored, setRescored] = useState<string | null>(null);
  const hasFacets = activeDims(facets).length > 0;
  // Nothing in scope and no filter to clear: the filters, sort and Select would act on nothing.
  const idle = total === 0 && !hasFacets;
  /** Rows picked for a bulk action; null while not picking. */
  const [picked, setPicked] = useState<number[] | null>(null);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [picker, setPicker] = useState<HTMLElement | null>(null);
  // Another list (its title) ends picking.
  const [prevTitle, setPrevTitle] = useState(title);
  if (prevTitle !== title) {
    setPrevTitle(title);
    setPicked(null);
    setPicker(null);
  }
  // Esc ends picking before it clears the filters (the shell's Esc); an open popover closes first.
  const picking = picked != null;
  useEffect(() => {
    if (!picking) {
      return;
    }
    const esc = (e: KeyboardEvent) => {
      const key = keyOf(e);
      if (e.defaultPrevented || !key || actionFor(getBindings(), key)?.id !== "escape" || openOverlays()) {
        return;
      }
      if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable='true']")) {
        return;
      }
      e.preventDefault();
      setPicked(null);
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [picking]);
  const order = flatten(groups);
  const pickedSet = picked && new Set(picked);
  const pickedRows = order.filter((a) => pickedSet?.has(a.id));
  const ids = pickedRows.map((a) => a.id);
  const onPick = (id: number) => (range: boolean) => {
    if (!picked) {
      setRescored(null);
    }
    setPicked((p) =>
      p
        ? pick(
            order.map((a) => a.id),
            p,
            anchor,
            id,
            range,
          )
        : [id],
    );
    setAnchor(id);
  };
  const startPicking = () => {
    setPicked([]);
    setAnchor(null);
    setRescored(null);
  };
  const rescore = (run: (ids: number[]) => Promise<number>) =>
    run(ids).then(
      (n) => setRescored(t("listPane.rescoreQueued", { n })),
      (e: unknown) => setRescored(t.msg(String(e))),
    );
  // Libraries run to thousands of articles: only the rows in view are mounted, so j / k re-renders a screenful.
  const items = itemsOf(groups);
  const renderItem = (_: number, it: Item) =>
    it.kind === "head" ? (
      <div className={`grp-h d${it.depth}`}>
        <span className="label" title={it.g.label}>
          {it.g.label}
        </span>
        <span className="n">{it.g.articles.length}</span>
      </div>
    ) : (
      <div className="row-wrap">
        <ArticleRowView
          a={it.a}
          sel={it.a.id === selectedId}
          cursorStore={cursorStore}
          fallbackCursorId={selectedId}
          sort={sort}
          onOpen={(t) => onOpen(it.a, t)}
          onCursor={() => onCursor(it.a.id)}
          translating={translating(it.a.id) ?? null}
          picked={pickedSet ? pickedSet.has(it.a.id) : undefined}
          onPick={onPick(it.a.id)}
          onMenu={(e) => onRowMenu(pickedSet?.has(it.a.id) ? pickedRows : [it.a], e.currentTarget)}
        />
        {it.a.kind === "feed_inbox" && !pickedSet && (
          <span className="row-quick" role="group" aria-label={t("listPane.organizeRow", { title: it.a.title ?? it.a.original_url })}>
            <button className="ib sm" onClick={() => onKind([it.a.id], "library")} aria-label={t("listPane.toLibrary")} title={t("listPane.toLibrary")}>
              <Icon name="library" size="sm" />
            </button>
            <button className="ib sm" onClick={() => onKind([it.a.id], "archived")} aria-label={t("listPane.toArchive")} title={t("listPane.toArchive")}>
              <Icon name="archive" size="sm" />
            </button>
          </span>
        )}
      </div>
    );
  const unread = items.some((it) => it.kind === "row" && it.a.read_status === "unread");
  const menu: (MenuItem | string)[] = [
    { label: t("listPane.markRead"), onSelect: onMarkRead, disabled: !unread },
    { label: t("listPane.pick"), hint: t("listPane.pickKey"), onSelect: startPicking, disabled: idle },
    "-",
    t("listPane.sort"),
    ...SORTS.map(([s, l]) => ({ label: t(l), checked: s === sort, onSelect: () => onSort(s) })),
    "-",
    t("listPane.group"),
    ...GROUPINGS.map(([g, l]) => ({ label: t(l), checked: g === group, onSelect: () => onGroup(g) })),
  ];
  const important = facets.relevance.length > 0;
  const chip = (on: boolean, label: string, flip: () => void, title?: string) => (
    <button key={label} className={`chip tog${on ? " pressed" : ""}`} aria-pressed={on} onClick={flip} title={title}>
      {label}
    </button>
  );
  const inbox = order.filter((a) => a.kind === "feed_inbox").length > 0;
  return (
    <section className="list" aria-label={t("listPane.articles")} data-pane="list">
      <header className="list-h">
        <div className="list-title">
          <UpButton onUp={onUp} />
          <h1>{title}</h1>
          {loaded && (
            <span className="mono count">
              {count} / {total}
            </span>
          )}
          <Menu className="ib" label={t("listPane.actions")} align="right" trigger={<Icon name="more" />} items={menu} />
        </div>
        {desk && (
          <DeskHeader
            key={desk.id}
            desk={desk}
            active={activeDesk === desk.id}
            onDescribe={() => onDescribe(desk.id)}
            onSwitch={onSwitchDesk && (() => onSwitchDesk(desk.id))}
            onOpenPad={() => onOpenPad(desk.id)}
            onSavePad={(body, revision) => onSavePad(desk, body, revision)}
          />
        )}
        {!idle && (
          <FacetBar
            facets={facets}
            onFacets={onFacets}
            scoped={scoped}
            all={all}
            groups={groupRows}
            dims={["tags"]}
            hidden={["state", "relevance"]}
            trailing={
              hasFacets && (
                <button className="clear" onClick={() => onFacets({ ...NO_FACETS, tagMode: facets.tagMode })}>
                  {t("listPane.clear")}
                  <Kbd>Esc</Kbd>
                </button>
              )
            }
          >
            {importantMin != null &&
              chip(important, t("listPane.importantChip", { n: importantMin }), () =>
                onFacets({ ...facets, relevance: important ? [] : importantRange(importantMin) }),
              )}
            {STATE_CHIPS.map(([v, label]) =>
              chip(facets.state.includes(v), t(label), () => onFacets(toggle(facets, "state", v)), v === "issue" ? t("library.issueHint") : undefined),
            )}
          </FacetBar>
        )}
        {noProfile && sort === "relevance_desc" && (
          <span className="muted list-note" title={t("listPane.noProfile")}>
            {t("listPane.noProfile")}
          </span>
        )}
        {!idle && picked && (
          <div className="list-tools" role="toolbar" aria-label={t("listPane.picking")}>
            <span className="mono">{t("listPane.picked", { n: ids.length })}</span>
            <button
              className="btn sm ghost"
              disabled={order.length === 0}
              title={t("listPane.pickAllHint")}
              onClick={() => setPicked(ids.length === order.length ? [] : order.map((a) => a.id))}
            >
              {ids.length > 0 && ids.length === order.length ? t("listPane.unpickAll") : t("listPane.pickAll")}
            </button>
            <button
              className="btn sm"
              disabled={ids.length === 0}
              aria-haspopup="dialog"
              aria-expanded={!!picker}
              onClick={(e) => {
                const el = e.currentTarget;
                setPicker((p) => (p ? null : el));
              }}
            >
              <Icon name="folder" size="sm" />
              {t("listPane.addToGroup")}
            </button>
            {inbox && (
              <button className="btn sm" disabled={ids.length === 0} onClick={() => onKind(ids, "library")}>
                {t("listPane.toLibrary")}
              </button>
            )}
            <button className="btn sm" disabled={ids.length === 0} onClick={() => onKind(ids, "archived")}>
              {t("listPane.toArchive")}
            </button>
            {onRescore && (
              <button className="btn sm" disabled={ids.length === 0} onClick={() => rescore(onRescore)} title={t("listPane.rescoreHint")}>
                {t("listPane.rescore")}
              </button>
            )}
            <button className="btn sm danger" disabled={ids.length === 0} onClick={() => onDelete(pickedRows)}>
              {t("listPane.deletePicked")}
            </button>
            <button
              className="btn sm ghost push"
              onClick={() => {
                setPicked(null);
                setPicker(null);
              }}
            >
              {t("listPane.endPicking")}
              <ActionKey id="escape" />
            </button>
            {rescored && (
              <span className="muted list-note" role="status" title={rescored}>
                {rescored}
              </span>
            )}
          </div>
        )}
        {picker && picked && (
          <GroupPicker
            groups={groupRows}
            anchor={picker}
            onClose={() => setPicker(null)}
            onCreate={onCreateGroup}
            selected={groupRows.filter((g) => pickedRows.length > 0 && pickedRows.every((a) => a.groups.includes(g.id))).map((g) => g.id)}
            onToggle={(g, on) => onGroupMembers(g, ids, on)}
          />
        )}
      </header>
      {count > 0 ? (
        // The estimates apply only to a new list: another list or grouping starts afresh rather than keep headings' heights by index.
        <Rows
          key={`${listKey}|${group}`}
          place={`${listKey}|${group}`}
          items={items}
          cursorStore={cursorStore}
          selectedId={selectedId}
          renderItem={renderItem}
        />
      ) : (
        <div className="list-body">
          {!loaded ? null : total > 0 ? (
            <div className="empty">
              <div className="empty-h">{t("listPane.noMatch")}</div>
            </div>
          ) : (
            <div className="empty">
              <div className="muted">{all.length === 0 ? t("listPane.empty") : t("listPane.emptyList")}</div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
