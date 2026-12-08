import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import releaseLogo from "./logo.svg";
import devLogo from "./logo-dev.svg";
import { useT } from "../i18n";
import { fireAndForget } from "../lib/fireAndForget";
import { ActionKey, Icon, useKeyTitle } from "../ui/Icon";
import { Menu, Popover } from "../ui/Popover";

// A debug build has the blue taskbar icon (src-tauri/build.rs). The Tauri CLI sets TAURI_ENV_DEBUG for `tauri dev` and `tauri build --debug`.
const logo = import.meta.env.TAURI_ENV_DEBUG === "true" ? devLogo : releaseLogo;

// Windows 11 caption glyphs, 10×10.
const GLYPHS = {
  min: <path d="M0 5.5h10" />,
  max: <rect x=".5" y=".5" width="9" height="9" rx="1" />,
  restore: (
    <>
      <rect x=".5" y="2.5" width="7" height="7" rx="1" />
      <path d="M2.5 2.5v-1a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
    </>
  ),
  close: <path d="M.5.5l9 9M9.5.5l-9 9" />,
};

// Chromium counts a press as a repeat click when it lands on the same spot of the window. A drag
// moves the window along with the cursor, so a click right after it would read as the drag's
// second click; Tauri's data-tauri-drag-region then maximizes. The screen position tells them apart.
let lastPress: { x: number; y: number } | null = null;

/**
 * A press on the window's title surface (the title bar, or a pop-out's top tab strips, H19): drags
 * the window, and a double-click maximizes or restores. Presses on buttons and tabs are theirs.
 */
export function dragWindow(e: React.MouseEvent) {
  if (e.button !== 0 || (e.target as Element).closest("button, [role=tab]")) {
    return;
  }
  e.preventDefault();
  const at = { x: e.screenX, y: e.screenY },
    prev = lastPress;
  const w = getCurrentWindow();
  if (e.detail >= 2 && prev && Math.abs(at.x - prev.x) <= 2 && Math.abs(at.y - prev.y) <= 2) {
    lastPress = null;
    fireAndForget(w.toggleMaximize());
  } else {
    lastPress = at;
    fireAndForget(w.startDragging());
  }
}

/** Told when F11 switches: a maximized window can take the whole screen with no change of size to report. */
const FULLSCREEN_CHANGED = "lattice-fullscreen";

/** Whether the window was maximized when it went full screen, to be again when it comes back. */
let maximizedBefore = false;

/**
 * The window over the whole screen with no title bar, as a browser's F11; again to come back. A maximized window leaves
 * that first: tao keeps a maximized frameless window's page off the taskbar, full screen too, which leaves a black band.
 */
export async function toggleFullscreen() {
  const w = getCurrentWindow();
  if (await w.isFullscreen()) {
    await w.setFullscreen(false);
    if (maximizedBefore && !(await w.isMaximized())) {
      await w.toggleMaximize();
    }
  } else {
    maximizedBefore = await w.isMaximized();
    if (maximizedBefore) {
      await w.toggleMaximize();
    }
    await w.setFullscreen(true);
  }
  dispatchEvent(new Event(FULLSCREEN_CHANGED));
}

function useFullscreen() {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const w = getCurrentWindow();
    const sync = () => void w.isFullscreen().then(setFull, () => {});
    sync();
    const off = w.onResized(sync);
    addEventListener(FULLSCREEN_CHANGED, sync);
    return () => {
      void off.then((f) => f());
      removeEventListener(FULLSCREEN_CHANGED, sync);
    };
  }, []);
  return full;
}

/** Minimize, maximize / restore, close; none in full screen. */
export function WindowControls() {
  const t = useT();
  const full = useFullscreen();
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const w = getCurrentWindow();
    const sync = () => w.isMaximized().then(setMaximized, () => {});
    void sync();
    const off = w.onResized(() => void sync());
    return () => {
      void off.then((f) => f());
    };
  }, []);
  const caption = (glyph: keyof typeof GLYPHS, label: string, run: () => Promise<void>, extra = "") => (
    <button className={`cap${extra}`} onClick={() => fireAndForget(run())} aria-label={label} title={label} tabIndex={-1}>
      <svg viewBox="0 0 10 10" aria-hidden="true">
        {GLYPHS[glyph]}
      </svg>
    </button>
  );
  if (full) {
    return null;
  }
  return (
    <span className="caps">
      {caption("min", t("titleBar.minimize"), () => getCurrentWindow().minimize())}
      {caption(maximized ? "restore" : "max", maximized ? t("titleBar.restore") : t("titleBar.maximize"), () => getCurrentWindow().toggleMaximize())}
      {caption("close", t("common.close"), () => getCurrentWindow().close(), " close")}
    </span>
  );
}

export interface DeskSwitch {
  desks: { id: number; name: string }[];
  /** Null while the desks load. */
  active: number | null;
  onSwitch: (id: number) => void;
  onCreate: (name: string) => void;
  /** The menu is open: the switchWorkbench key opens it too. */
  menu: boolean;
  onMenu: (open: boolean) => void;
}

/** The main window's workbench, and a menu to switch to another or make a new one. */
function DeskSwitcher({ desks, active, onSwitch, onCreate, menu, onMenu }: DeskSwitch) {
  const t = useT();
  const [naming, setNaming] = useState(false);
  const [box, setBox] = useState<HTMLSpanElement | null>(null);
  const current = desks.find((d) => d.id === active);
  return (
    <span ref={setBox}>
      <Menu
        className="tb tb-desk"
        label={t("workbench.switcher")}
        open={menu}
        onOpenChange={onMenu}
        trigger={
          <>
            <Icon name="folder" size="sm" />
            <span>{current?.name ?? "…"}</span>
            <Icon name="down" size="sm" />
          </>
        }
        items={[
          ...desks.map((d) => ({ label: d.name, checked: d.id === active, onSelect: () => onSwitch(d.id) })),
          "-",
          { label: t("workbench.create"), onSelect: () => setNaming(true) },
        ]}
      />
      {naming && box && (
        <Popover anchor={box} label={t("workbench.create")} width={240} onClose={() => setNaming(false)}>
          <form
            className="tb-desk-new"
            onSubmit={(e) => {
              e.preventDefault();
              const name = (new FormData(e.currentTarget).get("name") as string).trim();
              setNaming(false);
              if (name) {
                onCreate(name);
              }
            }}
          >
            <input name="name" className="input sm" aria-label={t("workbench.name")} placeholder={t("workbench.name")} />
          </form>
        </Popover>
      )}
    </span>
  );
}

/**
 * The undecorated window's title bar: press anywhere but the caption buttons to drag the window,
 * double-click to maximize. In the middle, like VS Code's command center, the palette opener (H9).
 */
export function TitleBar({
  history,
  onPalette,
  workbench,
}: {
  /** In-app back / forward (H4); absent in the chat window. */
  history?: { back: boolean; forward: boolean; onGo: (d: 1 | -1) => void };
  /** Opens the palette; absent in the chat window, which has none. */
  onPalette?: () => void;
  /** The main window's alone. */
  workbench?: DeskSwitch;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const full = useFullscreen();
  if (full) {
    return null;
  }
  return (
    <header className="titlebar" onMouseDown={dragWindow}>
      <img className="tb-icon" src={logo} alt="" width={16} height={16} draggable={false} />
      <span className="tb-name">Lattice</span>
      {history && (
        <>
          <button
            className="ib tb-hist"
            onClick={() => history.onGo(-1)}
            disabled={!history.back}
            aria-label={t("titleBar.back")}
            title={keyTitle("back", t("titleBar.back"))}
          >
            <Icon name="left" />
          </button>
          <button
            className="ib tb-hist"
            onClick={() => history.onGo(1)}
            disabled={!history.forward}
            aria-label={t("titleBar.forward")}
            title={keyTitle("forward", t("titleBar.forward"))}
          >
            <Icon name="right" />
          </button>
        </>
      )}
      {workbench && <DeskSwitcher {...workbench} />}
      <span className="grow" />
      {onPalette && (
        <button className="tb-cmd" onClick={onPalette} aria-haspopup="dialog">
          <Icon name="search" />
          <span className="lbl">{t("nav.searchPlaceholder")}</span>
          <ActionKey id="palette" />
        </button>
      )}
      <WindowControls />
    </header>
  );
}
