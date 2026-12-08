import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ContextMenu as CM, DropdownMenu as DM, Popover as PV } from "radix-ui";
import { listStep } from "../lib/keys";
import { Icon } from "./Icon";

/**
 * The Page view's native webview is drawn above all app DOM, so every app overlay reports its
 * rectangle here; the Page view hides the webview while one of them intersects it. Kept outside
 * React state so opening a menu re-renders only the Page views, not the whole app (H8).
 */
let rects: DOMRect[] = [];
/** Covers that leave the keys to the shell (the list drawer opened over the documents): not what `openOverlays` counts. */
const keyless = new Set<DOMRect>();
/** The page webviews drawn now, by tab key (their placeholders' rectangles); one hidden behind its still is not here. */
const pages = new Map<string, () => DOMRect | undefined>();
const watchers = new Set<() => void>();
const notify = () => watchers.forEach((w) => w());
const watch = (w: () => void) => {
  watchers.add(w);
  return () => void watchers.delete(w);
};
/** Reports an overlay's rectangle; returns the function that withdraws it. `keys`: it owns the keyboard while open. */
export function coverRect(r: DOMRect, keys = true) {
  rects = [...rects, r];
  if (!keys) {
    keyless.add(r);
  }
  notify();
  return () => {
    rects = rects.filter((x) => x !== r);
    keyless.delete(r);
    notify();
  };
}
export const CoverContext = createContext<(r: DOMRect, keys?: boolean) => () => void>(coverRect);
/** How many overlays that own the keys are open now. */
export const openOverlays = () => rects.length - keyless.size;
/** Whether an open overlay overlaps `ref`'s element. */
export function useCovered(ref: React.RefObject<HTMLElement | null>) {
  return useSyncExternalStore(watch, () => {
    const b = ref.current?.getBoundingClientRect();
    return !!b && rects.some((r) => intersects(r, b));
  });
}
/** The Page view reports its webview as drawn (`rect`) or as hidden behind its still (null). */
export function pageDrawn(key: string, rect: (() => DOMRect | undefined) | null) {
  if (rect) {
    pages.set(key, rect);
  } else {
    pages.delete(key);
  }
  notify();
}

/**
 * Reports `ref`'s rectangle while `open`. Returns whether no page webview is drawn under it any more: a backdrop
 * shown before that dims the app at once and the page only when its still replaces it (H22, as for surfaces).
 */
export function useCover(ref: React.RefObject<HTMLElement | null>, open: boolean, keys = true) {
  const cover = useContext(CoverContext);
  const rect = useRef<DOMRect | null>(null);
  useLayoutEffect(() => {
    if (!open || !ref.current) {
      return;
    }
    const r = ref.current.getBoundingClientRect();
    rect.current = r;
    const withdraw = cover(r, keys);
    return () => {
      rect.current = null;
      withdraw();
    };
  }, [open, cover, ref, keys]);
  return useSyncExternalStore(watch, () => !rect.current || !underPage(rect.current));
}

/** The style of a backdrop `useCover` says is not clear yet: invisible, but focus can already move into it. */
export const coverStyle = (clear: boolean) => (clear ? undefined : WAITING);

const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
/** Page `key` is drawn and no overlay covers it, so a focus it reports came from a click on it. */
export function pageClickable(key: string) {
  const b = pages.get(key)?.();
  return !!b && !rects.some((r) => intersects(r, b));
}
const underPage = (r: DOMRect) =>
  [...pages.values()].some((p) => {
    const b = p();
    return !!b && intersects(b, r);
  });

/** Invisible but focusable: Radix moves focus into the surface while it waits. */
const WAITING: React.CSSProperties = { opacity: 0, pointerEvents: "none" };

/**
 * Reports the surface's rectangle once Radix has placed it, and keeps it invisible while a page
 * webview is drawn under it. The webview hides only after its still is painted; a surface shown
 * before that is drawn in pieces, the part over the page later than the rest (H22).
 */
function useSurface() {
  const cover = useContext(CoverContext);
  const ref = useRef<HTMLDivElement>(null);
  const [clear, setClear] = useState(false);
  const undo = useRef<(() => void)[]>([]);
  useEffect(
    () => () => {
      undo.current.forEach((f) => f());
      undo.current = [];
    },
    [],
  );
  const onPlaced = () => {
    if (undo.current.length || !ref.current) {
      return;
    }
    const r = ref.current.getBoundingClientRect();
    // Radix can report the placement before its position reaches the DOM: the surface is still
    // parked above the window (translate(0, -200%)), which overlaps no page. Measure where it lands.
    if (r.bottom <= 0) {
      return void requestAnimationFrame(onPlaced);
    }
    const check = () => !underPage(r) && setClear(true);
    undo.current.push(cover(r), watch(check));
    check();
  };
  // Radix leaves `onPlaced` out of the menu and popover prop types but passes it on to the Popper,
  // which calls it once placed; every e2e menu spec depends on it.
  return { ref, style: clear ? undefined : WAITING, ...({ onPlaced } as object) };
}

/** Radix puts focus back where it was when a surface closes; not when the close already moved it (a press on another control, a picked item that opened a dialog). */
function keepFocus(e: Event) {
  if (document.activeElement && document.activeElement !== document.body) {
    e.preventDefault();
  }
}

/** The nearest ancestor of `el` that scrolls its content, or null. */
function scroller(el: Element) {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (/auto|scroll|overlay/.test(s.overflowX + s.overflowY)) {
      return p;
    }
  }
  return null;
}

/**
 * Where `anchor` sits in the content it scrolls with: taken on opening, and again from the anchor of then when the
 * window or the pane changes size. What the popover picks can replace, move or rewrap its anchor (a chip shows the
 * picks), and a popover that followed it there would carry every row away from the pointer.
 */
function anchorPlace(anchor: HTMLElement, pane: Element | null) {
  let live = anchor;
  const sizes = () => `${innerWidth} ${innerHeight} ${pane?.clientWidth} ${pane?.clientHeight}`;
  const take = (el: HTMLElement) => {
    const box = scroller(el);
    const a = el.getBoundingClientRect();
    const b = box?.getBoundingClientRect();
    return {
      box,
      sizes: sizes(),
      x: a.left - (b?.left ?? 0) + (box?.scrollLeft ?? 0),
      y: a.top - (b?.top ?? 0) + (box?.scrollTop ?? 0),
      w: a.width,
      h: a.height,
      /** The scroller's content height and scroll when last read. */
      tall: box?.scrollHeight ?? 0,
      top: box?.scrollTop ?? 0,
    };
  };
  let at = take(anchor);
  return {
    // floating-ui follows the scrolling of this element's ancestors, read once on opening.
    contextElement: anchor,
    getBoundingClientRect: () => {
      if (at.sizes !== sizes() && live.isConnected) {
        at = take(live);
      }
      const box = at.box;
      if (box) {
        // A pick that shortens the content (a row leaves the list) pulls a scroll at its end back with it: the reader did
        // not scroll, so the popover stays.
        if (box.scrollHeight < at.tall && box.scrollTop < at.top && box.scrollTop >= box.scrollHeight - box.clientHeight - 1) {
          at.y += box.scrollTop - at.top;
        }
        at.tall = box.scrollHeight;
        at.top = box.scrollTop;
      }
      const b = box?.getBoundingClientRect();
      return new DOMRect((b?.left ?? 0) + at.x - (box?.scrollLeft ?? 0), (b?.top ?? 0) + at.y - (box?.scrollTop ?? 0), at.w, at.h);
    },
    /** The anchor now: a pick can replace it. */
    follow: (el: HTMLElement) => {
      live = el;
    },
  };
}

/**
 * A dialog anchored below `anchor`, kept inside the anchor's pane; focus returns to the anchor (or its first button) on
 * close, or with `refocus` false to where it was when the popover opened. It scrolls and resizes with the anchor, but
 * stays where it is when a pick moves the anchor (`anchorPlace`).
 */
export function Popover({
  anchor,
  label,
  width,
  refocus,
  onClose,
  children,
}: {
  anchor: HTMLElement;
  label: string;
  width: number;
  refocus?: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const s = useSurface();
  // Inside the pane, so a popover opened from the list stays off the page webview.
  const pane = anchor.closest("[data-pane]");
  const w = Math.min(width, (pane?.clientWidth ?? window.innerWidth) - 16);
  const [at] = useState(() => anchorPlace(anchor, pane));
  // Radix gives the focus back to a trigger, and this popover has none: an anchor is not always where it came from.
  const [before] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useLayoutEffect(() => at.follow(anchor), [at, anchor]);
  useLayoutEffect(() => {
    // Chromium scrolls the content to hold what is at the top of the view in place as a pick rewraps or adds what is
    // around it (scroll anchoring), and the popover would follow that as the reader's scroll.
    const box = scroller(at.contextElement);
    if (!box) {
      return;
    }
    const was = box.style.overflowAnchor;
    box.style.overflowAnchor = "none";
    return () => {
      box.style.overflowAnchor = was;
    };
  }, [at]);
  return (
    <PV.Root open onOpenChange={(o) => !o && onClose()}>
      <PV.Anchor virtualRef={{ current: at }} />
      <PV.Portal>
        <PV.Content
          {...s}
          className="pv"
          aria-label={label}
          align="start"
          sideOffset={4}
          collisionBoundary={pane}
          collisionPadding={8}
          style={{ ...s.style, width: w, maxHeight: "var(--radix-popover-content-available-height)" }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (s.ref.current?.querySelector<HTMLElement>("input, [data-autofocus]") ?? s.ref.current)?.focus();
          }}
          onCloseAutoFocus={(e) => {
            keepFocus(e);
            if (e.defaultPrevented) {
              return;
            }
            e.preventDefault();
            // Where the anchor is, not where the reader has scrolled to since.
            (refocus !== false ? (anchor.querySelector("button") ?? anchor) : before)?.focus({ preventScroll: true });
          }}
          // The anchor toggles the popover itself: a press on it is not a press outside.
          onInteractOutside={(e) => anchor.contains(e.target as Node) && e.preventDefault()}
        >
          {children}
        </PV.Content>
      </PV.Portal>
    </PV.Root>
  );
}

export interface MenuItem {
  label: React.ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  checked?: boolean;
  /** A line under the label saying what the item does. */
  hint?: string;
  /** Destructive (delete): drawn in the error color. */
  danger?: boolean;
  /** A submenu: the item opens these instead of running `onSelect`. */
  items?: (MenuItem | string)[];
}

/** j / k (the list bindings) step through a menu as the arrows do; Radix handles the arrows. */
function stepMenu(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    return;
  }
  const d = listStep(e, false);
  if (!d) {
    return;
  }
  e.preventDefault();
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[role^='menuitem']:not([data-disabled])")];
  const i = all.indexOf(document.activeElement as HTMLElement);
  all[(i + d + all.length) % all.length]?.focus();
}

type Parts = Pick<typeof DM, "Item" | "Label" | "Separator" | "Sub" | "SubTrigger" | "SubContent" | "Portal">;

/** The check column of an item that has a `checked` state. */
function Check({ checked }: { checked?: boolean }) {
  return (
    checked !== undefined && (
      <span className="check" aria-hidden="true">
        {checked ? "✓" : ""}
      </span>
    )
  );
}

/** A submenu, kept off a page webview like the menu it opens from. */
function SubMenu({ parts: P, item, height }: { parts: Parts; item: MenuItem; height: string }) {
  const s = useSurface();
  const { onCloseAutoFocus: _, ...props } = menuProps(typeof item.label === "string" ? item.label : "", s, height);
  return (
    <P.Sub>
      <P.SubTrigger asChild disabled={item.disabled}>
        <button role="menuitem" className="sub" disabled={item.disabled}>
          <Check checked={item.checked} />
          <span className="grow">{item.label}</span>
          <Icon name="right" size="sm" />
        </button>
      </P.SubTrigger>
      <P.Portal>
        <P.SubContent {...props} sideOffset={2}>
          <MenuItems parts={P} items={item.items ?? []} height={height} />
        </P.SubContent>
      </P.Portal>
    </P.Sub>
  );
}

/** The parts both menus share; `items` entries of "-" are separators, other strings captions. */
function MenuItems({ parts: P, items, height }: { parts: Parts; items: (MenuItem | string)[]; height: string }) {
  return items.map((it, i) =>
    it === "-" ? (
      <P.Separator key={i} className="sep" />
    ) : typeof it === "string" ? (
      <P.Label key={i} className="cap">
        {it}
      </P.Label>
    ) : it.items ? (
      <SubMenu key={i} parts={P} item={it} height={height} />
    ) : (
      <P.Item key={i} asChild disabled={it.disabled} onSelect={it.onSelect}>
        <button
          role={it.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={it.checked}
          className={it.danger ? "danger" : undefined}
          disabled={it.disabled}
          title={it.hint}
        >
          <Check checked={it.checked} />
          {it.hint ? (
            <span className="mi">
              {it.label}
              <span className="mi-hint">{it.hint}</span>
            </span>
          ) : (
            it.label
          )}
        </button>
      </P.Item>
    ),
  );
}

/** The content's props both menus share. */
const menuProps = (label: string, s: ReturnType<typeof useSurface>, height: string) => ({
  ...s,
  className: "menu",
  "aria-label": label,
  loop: true,
  collisionPadding: 8,
  style: { ...s.style, maxHeight: `var(${height})`, overflowY: "auto" as const },
  onCloseAutoFocus: keepFocus,
  onKeyDown: stepMenu,
});

/**
 * A trigger button plus an anchored menu, kept inside the trigger's pane unless `inPane` is false
 * (the nav is narrower than a menu: its menus open beside their trigger, over the list).
 */
export function Menu({
  trigger,
  label,
  className,
  items,
  align,
  title,
  inPane,
  menuClass,
  open,
  onOpenChange,
}: {
  trigger: React.ReactNode;
  label: string;
  className: string;
  /** "-" is a separator; any other string, a caption. */
  items: (MenuItem | string)[];
  align?: "left" | "right";
  title?: string;
  inPane?: boolean;
  /** A class added to the open menu (it is drawn in a portal, outside the trigger's subtree). */
  menuClass?: string;
  /** Set to open the menu from elsewhere (a key); the trigger still toggles it. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [btn, setBtn] = useState<HTMLButtonElement | null>(null);
  return (
    <span style={{ display: "inline-flex" }}>
      <DM.Root modal={false} open={open} onOpenChange={onOpenChange}>
        <DM.Trigger ref={setBtn} className={className} aria-label={label} title={title ?? label}>
          {trigger}
        </DM.Trigger>
        <DM.Portal>
          <MenuContent
            label={label}
            items={items}
            align={align === "right" ? "end" : "start"}
            menuClass={menuClass}
            boundary={inPane === false ? null : (btn?.closest("[data-pane]") ?? null)}
          />
        </DM.Portal>
      </DM.Root>
    </span>
  );
}

function MenuContent({
  label,
  items,
  align,
  boundary,
  menuClass,
}: {
  label: string;
  items: (MenuItem | string)[];
  align: "start" | "end";
  boundary: Element | null;
  menuClass?: string;
}) {
  const p = menuProps(label, useSurface(), "--radix-dropdown-menu-content-available-height");
  return (
    <DM.Content {...p} className={menuClass ? `menu ${menuClass}` : "menu"} align={align} sideOffset={4} collisionBoundary={boundary}>
      <MenuItems parts={DM} items={items} height="--radix-dropdown-menu-content-available-height" />
    </DM.Content>
  );
}

/**
 * The right-click menu (H3) of whatever inside `children` matches `targets`: that element's own
 * contextmenu handler sets `items`. A press anywhere else gets the WebView's menu. The menu key and
 * Shift+F10 dispatch a contextmenu event at the focused target (App).
 */
export function ContextMenu({
  label,
  items,
  targets,
  children,
}: {
  label: string;
  items: (MenuItem | string)[];
  targets: string;
  children: React.ReactElement;
}) {
  return (
    <CM.Root modal={false}>
      <CM.Trigger
        asChild
        onContextMenuCapture={(e) => {
          if (!(e.target as Element).closest(targets)) {
            e.stopPropagation();
          }
        }}
      >
        {children}
      </CM.Trigger>
      <CM.Portal>
        <ContextContent label={label} items={items} />
      </CM.Portal>
    </CM.Root>
  );
}

function ContextContent({ label, items }: { label: string; items: (MenuItem | string)[] }) {
  return (
    <CM.Content {...menuProps(label, useSurface(), "--radix-context-menu-content-available-height")}>
      <MenuItems parts={CM} items={items} height="--radix-context-menu-content-available-height" />
    </CM.Content>
  );
}
