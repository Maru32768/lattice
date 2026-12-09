import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { useCover } from "../ui/Popover";
import { useT, type PlainKey } from "../i18n";

export type Resizable = "drawer" | "companion";
export type PaneWidths = Record<Resizable, number>;

const LIMITS: Record<Resizable, { min: number; max: number; label: PlainKey }> = {
  drawer: { min: 240, max: 640, label: "splitter.drawer" },
  companion: { min: 240, max: 720, label: "splitter.companion" },
};
export const DEFAULT_WIDTHS: PaneWidths = { drawer: 288, companion: 380 };

const KEY = "lattice.paneWidths";

/**
 * true: the page webview stays up and follows its pane during a drag. Chromium captures the mouse
 * on the press (the pressed webview's window holds capture until release), so moves over the page
 * still reach this document. false: a still of the page covers it for the drag instead.
 */
const LIVE_RESIZE = true;

export const clampWidth = (p: Resizable, w: number) => Math.round(Math.max(LIMITS[p].min, Math.min(LIMITS[p].max, w)));

export function loadWidths(): PaneWidths {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<PaneWidths>;
    const out = { ...DEFAULT_WIDTHS };
    for (const p of Object.keys(out) as Resizable[]) {
      if (typeof saved[p] === "number") {
        out[p] = clampWidth(p, saved[p]);
      }
    }
    return out;
  } catch {
    return { ...DEFAULT_WIDTHS };
  }
}

export function saveWidths(w: PaneWidths) {
  try {
    localStorage.setItem(KEY, JSON.stringify(w));
  } catch {
    // Blocked storage: widths last for this session only.
  }
}

let currentWidths: PaneWidths | null = null;
const widthListeners = new Set<() => void>();

function getWidths(): PaneWidths {
  currentWidths ??= loadWidths();
  return currentWidths;
}

function onStorageWidths(e: StorageEvent) {
  if (e.key === KEY || e.key === null) {
    currentWidths = loadWidths();
    widthListeners.forEach((l) => l());
  }
}

function subscribeWidths(listener: () => void) {
  if (widthListeners.size === 0 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorageWidths);
  }
  widthListeners.add(listener);
  return () => {
    widthListeners.delete(listener);
    if (widthListeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorageWidths);
    }
  };
}

export function usePaneWidths(): PaneWidths {
  return useSyncExternalStore(subscribeWidths, getWidths, getWidths);
}

export function setPaneWidth(pane: Resizable, w: number) {
  const clamped = clampWidth(pane, w);
  const cur = getWidths();
  if (cur[pane] === clamped) {
    return;
  }
  const next = { ...cur, [pane]: clamped };
  currentWidths = next;
  saveWidths(next);
  widthListeners.forEach((l) => l());
}

/**
 * Drag handle on one edge of a pane (Conversation board's dock divider). `side` is where the pane
 * sits: "left" grows the pane as the handle moves right, "right" (the chat dock) as it moves left.
 */
export function Splitter({ pane, side, width, onWidth }: { pane: Resizable; side: "left" | "right"; width: number; onWidth: (w: number) => void }) {
  const t = useT();
  const [drag, setDrag] = useState<{ x: number; w: number } | null>(null);
  const shield = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  /** The width the drag reached, committed on release. */
  const dragged = useRef<number | null>(null);
  const dir = side === "left" ? 1 : -1;
  useCover(shield, !!drag && !LIVE_RESIZE);
  // While dragging, only the shell's width variable moves: committing per mousemove re-rendered the whole app
  // and wrote localStorage per pixel.
  const onMove = useEffectEvent((d: { x: number; w: number }, e: MouseEvent) => {
    const w = clampWidth(pane, d.w + dir * (e.clientX - d.x));
    const app = handle.current?.closest<HTMLElement>(".app");
    if (app) {
      dragged.current = w;
      app.style.setProperty(`--${pane}-w`, `${w}px`);
    } else {
      onWidth(w);
    }
  });
  const onUp = useEffectEvent(() => {
    setDrag(null);
    if (dragged.current != null) {
      onWidth(dragged.current);
      dragged.current = null;
    }
  });
  useEffect(() => {
    if (!drag) {
      return;
    }
    const move = (e: MouseEvent) => onMove(drag, e);
    const up = () => onUp();
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", up);
    };
  }, [drag]);

  function down(e: React.MouseEvent) {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    // Counted on mousedown: the drag shield takes the second click, so dblclick never reaches the handle.
    if (e.detail === 2) {
      onWidth(DEFAULT_WIDTHS[pane]);
    } else {
      // If a narrow pane clamped the companion below its stored width, start from what is drawn so dragging does not jump.
      const sibling = side === "right" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
      const drawn = sibling ? Math.round(sibling.getBoundingClientRect().width) : 0;
      const startWidth = drawn > 0 && drawn < width ? drawn : width;
      setDrag({ x: e.clientX, w: startWidth });
    }
  }

  function keys(e: React.KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    onWidth(clampWidth(pane, width + dir * (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 64 : 16)));
  }

  const { min, max } = LIMITS[pane];
  const label = t(LIMITS[pane].label);
  return (
    <>
      <div
        ref={handle}
        className={`splitter at-${pane}`}
        data-dragging={drag ? "true" : undefined}
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuenow={width}
        aria-valuemin={min}
        aria-valuemax={max}
        tabIndex={0}
        title={t("splitter.handle", { label })}
        onMouseDown={down}
        onKeyDown={keys}
      >
        <span />
      </div>
      {drag && <div ref={shield} className="drag-shield" />}
    </>
  );
}
