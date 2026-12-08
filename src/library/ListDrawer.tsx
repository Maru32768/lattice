import { useEffect, useRef, useState, type ReactNode } from "react";
import type { FeedRow, FolderRow, GroupRow, SiteTranslate, StudySiteRow, StudySiteUpdate, WorkbenchRow } from "../api";
import { sameScope, type Scope } from "./library";
import { Icon, type IconName } from "../ui/Icon";
import { NavGroups } from "./NavGroups";
import { NavFolders } from "./NavFolders";
import type { FeedOrder } from "../feeds/feedFolders";
import { coverStyle, useCover, type MenuItem } from "../ui/Popover";
import { useT, type PlainKey } from "../i18n";
import { useLatest } from "../lib/useLatest";
import { tabHandles } from "../shell/handles";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { resumeOf } from "./studySites";

export interface NavCounts {
  recent: number;
  important: number;
  unread: number;
  favorites: number;
  /** Without the study sites' pages. */
  all: number;
  manual: number;
  inbox: number;
  /** 届いたもの at the importance threshold: the rail's badge. */
  inboxBadge: number;
  library: number;
  archived: number;
  feedUnread: Map<number | null, number>;
}

/** The drawer's upper level (lists to pick), a list of articles, or the study sites. */
export type DrawerLevel = "root" | "items" | "sites";
/** What the study sites level shows: one site, every site with the form to register another, or every site. */
export type SiteFocus = number | "new" | null;

const n = (v: number) => v.toLocaleString();

const PINNED_KEY = "lattice.drawer.pinned";
/** Whether the drawer stays docked beside the documents: a per-window choice, docked by default. */
export function loadPinned() {
  try {
    return localStorage.getItem(PINNED_KEY) !== "0";
  } catch {
    return true;
  }
}
export function savePinned(on: boolean) {
  try {
    localStorage.setItem(PINNED_KEY, on ? "1" : "0");
  } catch {
    /* the choice lasts until the window closes */
  }
}

const FEEDS_OPEN_KEY = "lattice.nav.feedsOpen";
/** Whether the drawer's feed tree is open: a per-device choice, open by default. */
function feedsShown() {
  try {
    return localStorage.getItem(FEEDS_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}
function showFeeds(open: boolean) {
  try {
    localStorage.setItem(FEEDS_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* the choice lasts until the window closes */
  }
  return open;
}

/** The lower level's way back up: the header's ←. */
export function UpButton({ onUp }: { onUp: () => void }) {
  const t = useT();
  return (
    <button className="ib drawer-up" onClick={onUp} aria-label={t("drawer.up")} title={t("drawer.upHint")}>
      <Icon name="left" />
    </button>
  );
}

/**
 * The list drawer (design-review §43): one search box above two levels, the lists to pick and the list picked. Pinned it
 * sits beside the documents; unpinned it opens over them, as an overlay the page webview hides under, and closes on Esc
 * (the shell's), a click outside it or an article opened.
 */
export function ListDrawer({
  overlay,
  pinned,
  onPin,
  level,
  onUp,
  onClose,
  searching,
  query,
  onSearch,
  onExitSearch,
  onStep,
  onOpenCursor,
  path,
  onPath,
  children,
}: {
  overlay: boolean;
  pinned: boolean;
  onPin: () => void;
  level: DrawerLevel;
  onUp: () => void;
  onClose: () => void;
  searching: boolean;
  /** The query searched, which the box shows again when another window or the palette asks. */
  query: string;
  onSearch: (q: string) => void;
  onExitSearch: () => void;
  /** Moves the hit cursor while searching. */
  onStep: (d: number) => void;
  /** Opens the hit under the cursor; `page`: in the Page view. */
  onOpenCursor: (page: boolean) => void;
  /** The path of the document open shows instead of the lists (`PathView`). */
  path: boolean;
  onPath: (on: boolean) => void;
  children: ReactNode;
}) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // Over the documents it hides the page as a menu does, but its lists keep the shell's keys (j / k, h / l, Esc).
  const clear = useCover(ref, overlay, false);
  const [q, setQ] = useState(query);
  const [prevQuery, setPrevQuery] = useState(query);
  if (prevQuery !== query) {
    setPrevQuery(query);
    setQ(query);
  }
  useEffect(
    () =>
      tabHandles.registerDrawerSearch({
        focusAndSelect: () => {
          const el = input.current;
          if (!el) {
            return false;
          }
          el.focus();
          if (document.activeElement !== el) {
            return false;
          }
          el.select();
          return true;
        },
      }),
    [],
  );

  // The mouse's back button over the drawer (or with the keyboard in it) goes up a level before it goes back in the app's history.
  const up = useLatest(level === "root" ? null : onUp);
  useEffect(() => {
    const back = (e: MouseEvent) => {
      const el = ref.current;
      if (e.button !== 3 || !up.current || !el || !(el.contains(e.target as Node) || el.contains(document.activeElement))) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      up.current();
    };
    window.addEventListener("mouseup", back, true);
    return () => window.removeEventListener("mouseup", back, true);
  }, [up]);

  // Over the documents, a click anywhere else closes it; its own menus and dialogs are drawn outside it.
  const close = useLatest(onClose);
  useEffect(() => {
    if (!overlay) {
      return;
    }
    const down = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!t.closest?.(".drawer, .rail, [data-radix-popper-content-wrapper], [role='dialog'], [role='menu'], [role='alertdialog']")) {
        close.current();
      }
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [overlay, close]);

  function keys(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) {
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setQ("");
      onExitSearch();
      input.current?.blur();
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && searching) {
      e.preventDefault();
      onStep(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const v = q.trim();
      if (!v) {
        onExitSearch();
      } else if (v !== query || !searching) {
        onSearch(v);
      } else {
        onOpenCursor(e.shiftKey);
      }
    }
  }

  return (
    <aside ref={ref} className={`drawer${overlay ? " overlay" : ""}`} aria-label={t("drawer.label")} style={overlay ? coverStyle(clear) : undefined}>
      <div className="drawer-top">
        <label className="vh" htmlFor="search-q">
          {t("searchPane.terms")}
        </label>
        <span className="drawer-q">
          <Icon name="search" size="sm" />
          <input
            id="search-q"
            ref={input}
            className="input"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              if (!e.target.value && searching) {
                onExitSearch();
              }
            }}
            onKeyDown={keys}
            placeholder={t("searchPane.searchSaved")}
          />
        </span>
        <button
          className={`ib${pinned ? " on" : ""}`}
          onClick={onPin}
          aria-pressed={pinned}
          aria-label={t("drawer.pin")}
          title={pinned ? t("drawer.unpinHint") : t("drawer.pinHint")}
        >
          <Icon name="pin" />
        </button>
      </div>
      <div className="drawer-views">
        <div className="seg sm" role="group" aria-label={t("drawer.views")}>
          <button className={path ? "" : "on"} aria-pressed={!path} onClick={() => onPath(false)}>
            {t("drawer.list")}
          </button>
          <button className={path ? "on" : ""} aria-pressed={path} onClick={() => onPath(true)}>
            {t("drawer.path")}
          </button>
        </div>
      </div>
      {children}
    </aside>
  );
}

/** The drawer's upper level: the lists to pick, each opening the lower level. */
export function DrawerRoot({
  scope,
  counts,
  feeds,
  folders,
  groups,
  desks,
  sites,
  onScope,
  onSite,
  onManageFeeds,
  onOrganize,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onRenameFolder,
  onDeleteFolder,
  onRenameFeed,
  onRemoveFeed,
  onMarkFeedRead,
  onReorderFeeds,
  onReorderFolders,
  onMenu,
  onCopy,
}: {
  scope: Scope | null;
  counts: NavCounts;
  feeds: FeedRow[];
  folders: FolderRow[];
  groups: GroupRow[];
  desks: WorkbenchRow[];
  sites: StudySiteRow[];
  onScope: (s: Scope) => void;
  /** Opens a study site's page in the drawer, or the form to register one. */
  onSite: (focus: SiteFocus) => void;
  onManageFeeds: () => void;
  /** Opens the workbench management tab; `group`: the one whose description to edit. */
  onOrganize: (group?: number) => void;
  onCreateGroup: (name: string) => void;
  onRenameGroup: (id: number, name: string) => void;
  onDeleteGroup: (id: number) => void;
  onRenameFolder: (id: number, name: string) => void;
  onDeleteFolder: (id: number) => void;
  /** null goes back to the feed's own title. */
  onRenameFeed: (id: number, name: string | null) => void;
  onRemoveFeed: (id: number) => void;
  onMarkFeedRead: (f: FeedRow) => void;
  onReorderFeeds: (order: FeedOrder) => void;
  onReorderFolders: (ids: number[]) => void;
  onMenu: (items: MenuItem[]) => void;
  onCopy: (text: string) => void;
}) {
  const t = useT();
  const [feedsOpen, setFeedsOpen] = useState(feedsShown);
  const on = (s: Scope) => (scope && sameScope(scope, s) ? " on" : "");
  const item = (s: Scope, label: PlainKey, icon: IconName, count: number) => (
    <button key={JSON.stringify(s)} className={`ni${on(s)}`} onClick={() => onScope(s)} aria-current={on(s) ? "page" : undefined}>
      <Icon name={icon} />
      <span className="label">{t(label)}</span>
      <span className="n">{n(count)}</span>
    </button>
  );
  const scratch = desks.find((d) => d.is_scratch);
  return (
    <nav className="nav" aria-label={t("nav.nav")} data-pane="nav">
      <div className="sec">{t("drawer.collected")}</div>
      {item({ kind: "kind", article_kind: "feed_inbox" }, "drawer.inbox", "inbox", counts.inboxBadge)}
      {item({ kind: "kind", article_kind: "library" }, "drawer.library", "library", counts.library)}
      {item({ kind: "favorites" }, "common.favorites", "star", counts.favorites)}
      {item({ kind: "all" }, "common.allArticles", "all", counts.all)}
      {item({ kind: "kind", article_kind: "archived" }, "drawer.archive", "archive", counts.archived)}

      <div className="sec">
        {t("drawer.studySites")}
        <button className="ib sm" onClick={() => onSite("new")} aria-label={t("drawer.addSite")} title={t("drawer.addSite")}>
          <Icon name="plus" size="sm" />
        </button>
      </div>
      {sites.map((s) => (
        <button key={s.id} className={`ni${on({ kind: "study_site", id: s.id })}`} onClick={() => onSite(s.id)} data-site={s.id} title={s.url_prefix}>
          <Icon name="site" />
          <span className="label">{s.name}</span>
          <span className="n">{n(s.pages)}</span>
        </button>
      ))}
      {sites.length === 0 && (
        <button className="ni dim" onClick={() => onSite("new")}>
          <Icon name="plus" />
          <span className="label">{t("drawer.addSite")}</span>
        </button>
      )}

      <NavGroups
        groups={groups}
        scratch={scratch}
        scope={scope}
        onScope={onScope}
        onCreate={onCreateGroup}
        onRename={onRenameGroup}
        onDelete={onDeleteGroup}
        onManage={() => onOrganize()}
        onMenu={onMenu}
        onCopy={onCopy}
        onDescribe={(id) => onOrganize(id)}
      />

      <div className="sec">
        {t("common.source")}
        <button className="link" onClick={onManageFeeds} aria-label={t("nav.manageSources")} title={t("nav.manageSources")}>
          {t("nav.manage")}
        </button>
      </div>
      <button className="ni" onClick={() => setFeedsOpen((v) => showFeeds(!v))} aria-expanded={feedsOpen}>
        <Icon name={feedsOpen ? "down" : "right"} />
        <span className="label">{t("nav.feeds")}</span>
        <span className="n">{n(feeds.length)}</span>
      </button>
      {feedsOpen && (
        <div className="nav-sub">
          <NavFolders
            feeds={feeds}
            folders={folders}
            unread={counts.feedUnread}
            scope={scope}
            onScope={onScope}
            onRename={onRenameFolder}
            onDelete={onDeleteFolder}
            onRenameFeed={onRenameFeed}
            onRemoveFeed={onRemoveFeed}
            onMarkFeedRead={onMarkFeedRead}
            onMenu={onMenu}
            onCopy={onCopy}
            onReorderFeeds={onReorderFeeds}
            onReorderFolders={onReorderFolders}
          />
        </div>
      )}
      {item({ kind: "feed", id: null }, "common.manual", "manual", counts.manual)}
    </nav>
  );
}

/** The study sites: where each goes on, the page last read there apart from it, their settings, and a form for another. */
export function StudySites({
  sites,
  focus,
  onUp,
  onScope,
  onOpenUrl,
  onCreate,
  onUpdate,
  onDelete,
}: {
  sites: StudySiteRow[];
  focus: SiteFocus;
  onUp: () => void;
  /** The pages kept under a site. */
  onScope: (s: Scope) => void;
  onOpenUrl: (url: string) => void;
  /** Rejects with the backend's message when the site is refused. */
  onCreate: (name: string, prefix: string) => Promise<unknown>;
  /** Rejects with the backend's message when the change is refused. */
  onUpdate: (id: number, update: StudySiteUpdate) => Promise<unknown>;
  onDelete: (id: number) => void;
}) {
  const t = useT();
  const [adding, setAdding] = useState(focus === "new");
  const one = typeof focus === "number" ? sites.find((s) => s.id === focus) : undefined;
  const shown = one ? [one] : sites;
  const [name, setName] = useState("");
  const [prefix, setPrefix] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const submit = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    onCreate(name, prefix).then(
      () => {
        setAdding(false);
        setName("");
        setPrefix("");
        setError(null);
      },
      (err: unknown) => setError(String(err)),
    );
  };
  return (
    <section className="list sites" aria-label={t("drawer.studySites")} data-pane="list">
      <header className="list-h">
        <div className="list-title">
          <UpButton onUp={onUp} />
          <h1>{one ? one.name : t("drawer.studySites")}</h1>
          {!one && <span className="mono count">{n(sites.length)}</span>}
          <button className="ib" onClick={() => setAdding((v) => !v)} aria-expanded={adding} aria-label={t("drawer.addSite")} title={t("drawer.addSite")}>
            <Icon name="plus" />
          </button>
        </div>
        {adding && (
          <form className="site-form" onSubmit={submit} aria-label={t("drawer.addSite")}>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label={t("drawer.siteName")}
              placeholder={t("drawer.siteName")}
            />
            <input
              className="input mono"
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              aria-label={t("drawer.sitePrefix")}
              placeholder="https://example.com/docs/"
            />
            {error && (
              <p className="err" role="alert">
                {t.msg(error)}
              </p>
            )}
            <button className="btn sm" disabled={!name.trim() || !prefix.trim()}>
              {t("drawer.registerSite")}
            </button>
          </form>
        )}
      </header>
      <div className="list-body">
        {sites.length === 0 && !adding && (
          <div className="empty">
            <div className="muted">{t("drawer.noSites")}</div>
          </div>
        )}
        {shown.map((s) => (
          <div key={s.id} className="site" data-site={s.id}>
            <span className="site-head">
              <button className="site-name" onClick={() => onScope({ kind: "study_site", id: s.id })}>
                <span className="t">{s.name}</span>
                <span className="n">{t("drawer.sitePages", { n: n(s.pages) })}</span>
              </button>
              <button
                className={`ib${editing === s.id ? " on" : ""}`}
                onClick={() => setEditing((v) => (v === s.id ? null : s.id))}
                aria-expanded={editing === s.id}
                aria-label={t("drawer.editSite")}
                title={t("drawer.editSite")}
              >
                <Icon name="gear" />
              </button>
            </span>
            <span className="site-prefix mono" title={s.url_prefix}>
              {s.url_prefix}
            </span>
            <span className="site-go">
              <button className="btn sm" onClick={() => onOpenUrl(resumeOf(s))} title={resumeOf(s)}>
                {t("drawer.resume")}
              </button>
              {s.last_visited_url && s.last_visited_url !== s.resume_url && (
                <button className="link site-last" onClick={() => onOpenUrl(s.last_visited_url!)} title={s.last_visited_url}>
                  {t("drawer.lastVisited")}
                </button>
              )}
            </span>
            {editing === s.id && <SiteSettings key={s.updated_at} site={s} onUpdate={onUpdate} onDelete={onDelete} onDone={() => setEditing(null)} />}
          </div>
        ))}
      </div>
    </section>
  );
}

const TRANSLATES: { value: SiteTranslate; label: PlainKey }[] = [
  { value: "inherit", label: "drawer.siteTranslateInherit" },
  { value: "original", label: "reader.original" },
  { value: "mixed", label: "reader.mixed" },
  { value: "translated", label: "reader.translated" },
];

/** A study site's name, prefix and profile, saved together. */
function SiteSettings({
  site,
  onUpdate,
  onDelete,
  onDone,
}: {
  site: StudySiteRow;
  onUpdate: (id: number, update: StudySiteUpdate) => Promise<unknown>;
  onDelete: (id: number) => void;
  onDone: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(site.name);
  const [prefix, setPrefix] = useState(site.url_prefix);
  const [profile, setProfile] = useState(site.profile);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const check = (key: "passthrough_keys" | "skip_translate" | "requires_login", label: PlainKey) => (
    <label className="site-check">
      <input type="checkbox" checked={profile[key]} onChange={(e) => setProfile({ ...profile, [key]: e.target.checked })} />
      {t(label)}
    </label>
  );
  return (
    <form
      className="site-form site-settings"
      aria-label={t("drawer.editSite")}
      onSubmit={(e) => {
        e.preventDefault();
        onUpdate(site.id, { name, url_prefix: prefix, profile }).then(onDone, (err: unknown) => setError(String(err)));
      }}
    >
      <input className="input" value={name} onChange={(e) => setName(e.target.value)} aria-label={t("drawer.siteName")} />
      <input className="input mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} aria-label={t("drawer.sitePrefix")} />
      {check("passthrough_keys", "drawer.sitePassthrough")}
      <label className="site-check">
        {t("drawer.siteTranslate")}
        <select
          className="input"
          value={profile.default_translate}
          onChange={(e) => setProfile({ ...profile, default_translate: e.target.value as SiteTranslate })}
          disabled={profile.skip_translate}
        >
          {TRANSLATES.map((o) => (
            <option key={o.value} value={o.value}>
              {t(o.label).trim()}
            </option>
          ))}
        </select>
      </label>
      {check("skip_translate", "drawer.siteSkipTranslate")}
      {check("requires_login", "drawer.siteRequiresLogin")}
      {error && (
        <p className="err" role="alert">
          {t.msg(error)}
        </p>
      )}
      <span className="site-go">
        <button className="btn sm" disabled={!name.trim() || !prefix.trim()}>
          {t("common.save")}
        </button>
        <button type="button" className="btn sm danger" onClick={() => setDeleting(true)}>
          {t("drawer.deleteSite")}
        </button>
      </span>
      {deleting && (
        <ConfirmDialog
          title={t("drawer.deleteSiteTitle", { name: site.name })}
          confirm={t("common.delete")}
          onConfirm={() => {
            setDeleting(false);
            onDelete(site.id);
          }}
          onCancel={() => setDeleting(false)}
        >
          {t("drawer.deleteSiteBody")}
        </ConfirmDialog>
      )}
    </form>
  );
}
