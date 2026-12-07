import { useEffect, useLayoutEffect, useRef } from "react";
import { keyOf } from "../lib/keymap";
import { Favicon } from "../ui/Favicon";
import { Icon, useKeyTitle, type IconName } from "../ui/Icon";
import type { Dir, Id, Pane, Tab } from "./layout";
import { useT } from "../i18n";

export interface TabLabel {
  title: string;
  domain: string;
  feed?: number | null;
}

/** The strip's window button: 別ウィンドウで開く in the main window, メインウィンドウに戻す in a pop-out (G52). */
export interface WindowAction {
  label: string;
  hint: string;
  icon: IconName;
  onSelect: (tab: Id) => void;
}

/** Where a dragged tab would land: before the `index`-th tab of pane `pane`. */
export interface DropTarget {
  pane: Id;
  index: number;
}

/** A drag in flight: the tab, where the pointer is (CSS px of this window), the grab offset inside the tab, and its width. */
export interface TabDrag {
  tab: Id;
  x: number;
  y: number;
  dx: number;
  dy: number;
  w: number;
}

/** Moves of less than this many pixels are a click. */
const DRAG_PX = 4;

/**
 * One pane's tabs: title and favicon, × (middle-click closes too), drag to reorder, to another
 * pane's strip, to another window or out of every window (the backend runs the drag across
 * windows; see DocArea), + for a new tab, and the pane's split and close buttons.
 */
export function TabStrip({
  pane,
  multi,
  labelOf,
  drop,
  held,
  slide,
  windowAction,
  onActivate,
  onClose,
  onNew,
  onSplit,
  onClosePane,
  onDrag,
  onDrop,
  onTitleDrag,
  end,
}: {
  pane: Pane;
  /** More than one pane: this one can be closed. */
  multi: boolean;
  labelOf: (t: Tab) => TabLabel;
  /** The slot in this strip a drag from another pane would go to: a marker. */
  drop: DropTarget | null;
  /** The dragged tab, when it is in this strip. */
  held: Id | null;
  /** Where the dragged tab is drawn along the strip, following the cursor: its left edge, CSS px from the strip's left. */
  slide: number | null;
  windowAction: WindowAction;
  onActivate: (tab: Id) => void;
  onClose: (tab: Id) => void;
  onNew: () => void;
  onSplit: (dir: Dir) => void;
  onClosePane: () => void;
  /** Every pointer move of a drag (the first one starts it). */
  onDrag: (d: TabDrag) => void;
  /** The pointer was released after a drag. */
  onDrop: () => void;
  /** In a pop-out the strip is the title bar (H19): a press on its empty space. */
  onTitleDrag?: (e: React.MouseEvent) => void;
  /** After the strip's buttons: the window controls, on the pop-out's top-right strip. */
  end?: React.ReactNode;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const press = useRef<(TabDrag & { moved: boolean }) | null>(null);
  const heldEl = useRef<HTMLDivElement | null>(null);
  const listEl = useRef<HTMLDivElement | null>(null);
  const middle = useRef<Id | null>(null);

  // Along the strip only: scrollIntoView would also scroll it down by the 1px the active tab hangs over its border.
  useEffect(() => {
    const el = listEl.current?.querySelector<HTMLElement>(`[data-tab="${pane.active}"]`);
    const strip = el?.closest<HTMLElement>(".tabs");
    if (!el || !strip) {
      return;
    }
    const caps = strip.querySelector<HTMLElement>(":scope > .caps")?.offsetWidth ?? 0;
    const visibleRight = Math.max(0, strip.clientWidth - caps);
    if (el.offsetLeft < strip.scrollLeft) {
      strip.scrollLeft = el.offsetLeft;
    } else if (el.offsetLeft + el.offsetWidth > strip.scrollLeft + visibleRight) {
      strip.scrollLeft = el.offsetLeft + el.offsetWidth - visibleRight;
    }
  }, [pane.active]);

  // The dragged tab stays in the strip and follows the cursor along it, kept within the tabs, as in Chrome.
  // It is shifted with `left`, not a transform: in WebView2 (Chromium 156) an inline transform takes
  // effect one rendering update late and, after the tabs are reordered, falls back to none for frames
  // at a time, so the tab jumped between its slot and the cursor. A relative offset is laid out at once.
  useLayoutEffect(() => {
    const el = heldEl.current;
    const strip = el?.closest<HTMLElement>(".tabs");
    if (!el || !strip || slide == null) {
      return;
    }
    const all = strip.querySelectorAll<HTMLElement>(".tab");
    const first = all[0]!;
    const last = all[all.length - 1]!;
    // The cleanup has reset `left`, so every offsetLeft here is a slot position.
    const x = Math.min(Math.max(slide + strip.scrollLeft, first.offsetLeft), last.offsetLeft + last.offsetWidth - el.offsetWidth);
    el.style.left = `${x - el.offsetLeft}px`;
    return () => void (el.style.left = "");
  });

  function down(e: React.PointerEvent, tab: Id) {
    // A middle press would start Chromium's autoscroll (and then no auxclick comes); see middle.ts.
    if (e.button === 1) {
      middle.current = tab;
      return e.preventDefault();
    }
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) {
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    press.current = { tab, x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function moveP(e: React.PointerEvent) {
    const p = press.current;
    if (!p) {
      return;
    }
    if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_PX) {
      return;
    }
    p.moved = true;
    p.x = e.clientX;
    p.y = e.clientY;
    onDrag({ ...p });
  }

  function up(e: React.PointerEvent, tab: Id) {
    if (e.button === 1) {
      // A middle press released over another tab (after a drag across the strip) closes neither.
      const from = middle.current;
      middle.current = null;
      return void (from === tab && onClose(tab));
    }
    const p = press.current;
    press.current = null;
    if (!p) {
      return;
    }
    if (!p.moved) {
      return onActivate(p.tab);
    }
    onDrop();
  }

  // Also after a pointercancel, or when a torn-off tab's new window takes the activation: the backend ends that drag.
  const lost = () => void (press.current = null);

  function onTabKey(e: React.KeyboardEvent<HTMLDivElement>, tab: Id) {
    const key = keyOf(e.nativeEvent);
    if (key === "Enter" || key === "Space") {
      e.preventDefault();
      return onActivate(tab);
    }
    const all = [...(listEl.current?.querySelectorAll<HTMLElement>("[role='tab']") ?? [])];
    const i = all.indexOf(e.currentTarget);
    if (key === "Delete") {
      e.preventDefault();
      (all[i + 1] ?? all[i - 1])?.focus();
      return onClose(tab);
    }
    const to = ({ ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: all.length - 1 } as Partial<Record<string, number>>)[key ?? ""];
    if (to === undefined) {
      return;
    }
    e.preventDefault();
    const el = all[(to + all.length) % all.length]!;
    el.focus();
    onActivate(Number(el.dataset.tab));
  }

  const here = drop?.pane === pane.id ? drop.index : -1;
  return (
    <div className="tabs" onMouseDown={onTitleDrag}>
      <div className="tab-list" role="tablist" aria-label={t("tabStrip.tabs")} ref={listEl}>
        {pane.tabs.flatMap((tab, i) => {
          const { title, domain, feed } = labelOf(tab);
          const on = tab.id === pane.active;
          return [
            <div
              key={tab.id}
              role="tab"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              title={title}
              data-tab={tab.id}
              ref={held === tab.id ? heldEl : undefined}
              className={`tab${on ? " on" : ""}${held === tab.id ? " held" : ""}${here === i ? " drop-before" : ""}${here === i + 1 && i === pane.tabs.length - 1 ? " drop-after" : ""}`}
              onPointerDown={(e) => down(e, tab.id)}
              onPointerMove={moveP}
              onPointerUp={(e) => up(e, tab.id)}
              onLostPointerCapture={lost}
              onKeyDown={(e) => onTabKey(e, tab.id)}
            >
              {tab.kind === "page" ? <Favicon domain={domain} /> : <Favicon domain={domain} feed={feed} />}
              <span className="tab-t">{title}</span>
              {tab.kind === "page" && tab.translating && (
                <span className="tab-tr" role="status">
                  {t("app.translating", { length: tab.translating.done, length2: tab.translating.total })}
                </span>
              )}
              <button
                className="x"
                onClick={() => onClose(tab.id)}
                aria-label={t("tabStrip.closeTitle", { title })}
                title={keyTitle("closeTab", t("common.close"))}
                tabIndex={-1}
              >
                <Icon name="x" size="sm" />
              </button>
            </div>,
          ];
        })}
        {/* An empty pane (a fresh split) has no tab to draw the marker on. */}
        {here >= pane.tabs.length && !pane.tabs.length && <span className="tab-mark" aria-hidden />}
      </div>
      <button className="ib" onClick={onNew} aria-label={t("tabStrip.newTab")} title={t("tabStrip.newTabHint")}>
        <Icon name="plus" />
      </button>
      <span className="grow" />
      <button className="ib" onClick={() => onSplit("row")} aria-label={t("tabStrip.splitRight")} title={keyTitle("splitRight", t("tabStrip.splitRight"))}>
        <Icon name="vsplit" />
      </button>
      <button className="ib" onClick={() => onSplit("column")} aria-label={t("tabStrip.splitDown")} title={keyTitle("splitDown", t("tabStrip.splitDown"))}>
        <Icon name="hsplit" />
      </button>
      {pane.active != null && (
        <button className="ib" onClick={() => windowAction.onSelect(pane.active!)} aria-label={windowAction.label} title={windowAction.hint}>
          <Icon name={windowAction.icon} />
        </button>
      )}
      {multi && (
        <button className="ib" onClick={onClosePane} aria-label={t("tabStrip.closePane")} title={t("tabStrip.closePane")}>
          <Icon name="x" />
        </button>
      )}
      {end}
    </div>
  );
}
