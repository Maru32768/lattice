import { useState } from "react";
import type { FeedRow, FolderRow, GroupRow } from "../api";
import { sameScope, type Scope } from "./library";
import { Icon, type IconName } from "../ui/Icon";
import { useBindings } from "../lib/keys";
import { keyLabel } from "../lib/keymap";
import { NavGroups } from "./NavGroups";
import { NavFolders } from "./NavFolders";
import type { FeedOrder } from "../feeds/feedFolders";
import { Menu, type MenuItem } from "../ui/Popover";
import { useT, type PlainKey } from "../i18n";
import type { ToolKind } from "../layout/layout";

export interface NavCounts {
  recent: number;
  important: number;
  unread: number;
  favorites: number;
  all: number;
  manual: number;
  feedUnread: Map<number | null, number>;
}

/** The last entry, when present, is a tooltip saying what the list holds that its name does not. */
const LIBRARY: [Scope, PlainKey, IconName, keyof NavCounts, PlainKey?][] = [
  [{ kind: "recent" }, "library.recent", "recent", "recent", "library.recentHint"],
  [{ kind: "unread" }, "common.unread", "unread", "unread"],
  [{ kind: "favorites" }, "common.favorites", "star", "favorites"],
  [{ kind: "all" }, "common.allArticles", "all", "all"],
];

const n = (v: number) => v.toLocaleString();

const FEEDS_OPEN_KEY = "lattice.nav.feedsOpen";
/** Whether the sidebar's feed tree is open: a per-device choice, open by default. */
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

/** What the 追加 menu starts: the empty library's entries, kept in reach once it has articles. */
export interface AddActions {
  paste: () => void;
  feeds: () => void;
  bulk: () => void;
  markdown: () => void;
  pdf: () => void;
}

function AddMenu({ add }: { add: AddActions }) {
  const t = useT();
  const paletteKey = useBindings().palette[0];
  return (
    <Menu
      className="ib add"
      label={t("nav.add")}
      inPane={false}
      trigger={<Icon name="plus" />}
      items={[
        { label: t("app.pasteUrl"), hint: `${paletteKey ? keyLabel(paletteKey) : ""}${t("app.pasteHint")}`, onSelect: add.paste },
        { label: t("common.addFeed"), hint: t("app.feedHint"), onSelect: add.feeds },
        { label: t("common.bulkImport"), hint: t("app.bulkHint"), onSelect: add.bulk },
        { label: t("common.importMarkdown"), hint: t("app.markdownHint"), onSelect: add.markdown },
        { label: t("palette.importPdf"), hint: t("nav.pdfHint"), onSelect: add.pdf },
      ]}
    />
  );
}

export function Nav({
  view,
  scope,
  counts,
  feeds,
  folders,
  groups,
  jobFailures,
  onScope,
  onView,
  onChat,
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
  onCollapse,
  importantMin,
  add,
}: {
  /** The app's view the focused tab shows, if it shows one. */
  view: ToolKind | null;
  scope: Scope | null;
  counts: NavCounts;
  feeds: FeedRow[];
  folders: FolderRow[];
  groups: GroupRow[];
  jobFailures: number;
  onScope: (s: Scope) => void;
  /** Shows the app's view in a tab. */
  onView: (v: ToolKind) => void;
  onChat: () => void;
  /** Opens the group management tab; `group`: the group whose description to edit. */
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
  /** Sets the app's context menu items (a group's, folder's or feed's menu). */
  onMenu: (items: MenuItem[]) => void;
  /** Puts a reference for an agent on the clipboard. */
  onCopy: (text: string) => void;
  onCollapse: () => void;
  /** The lowest score in 重要; null hides it (no 「自分について」 profile and nothing scored). */
  importantMin: number | null;
  add: AddActions;
}) {
  const t = useT();
  const [feedsOpen, setFeedsOpen] = useState(feedsShown);
  const on = (s: Scope) => (scope && sameScope(scope, s) ? " on" : "");
  const item = (s: Scope, label: React.ReactNode, count: number, lead: React.ReactNode, title?: string) => (
    <button key={JSON.stringify(s)} className={`ni${on(s)}`} onClick={() => onScope(s)} aria-current={on(s) ? "page" : undefined} title={title}>
      {lead}
      <span className="label">{label}</span>
      <span className="n">{n(count)}</span>
    </button>
  );
  const tool = (s: ToolKind, label: string, icon: IconName, badge?: React.ReactNode) => (
    <button className={`ni${view === s ? " on" : ""}`} onClick={() => onView(s)} aria-current={view === s ? "page" : undefined}>
      <Icon name={icon} />
      <span className="label">{label}</span>
      {badge}
    </button>
  );

  return (
    <nav className="nav" aria-label={t("nav.nav")} data-pane="nav">
      <div className="sec nav-head">
        {t("nav.library")}
        <AddMenu add={add} />
        <button className="ib" onClick={onCollapse} aria-label={t("nav.close")} title={t("nav.close")}>
          <Icon name="panel" />
        </button>
      </div>
      {/* Only the lists scroll: the ＋ above and the footer's badge (failed jobs) stay in view however many feeds there are. */}
      <div className="nav-scroll">
        {LIBRARY.map(([s, label, icon, key, hint]) => item(s, t(label), counts[key] as number, <Icon name={icon} />, hint && t(hint)))}
        {importantMin != null && item({ kind: "important", min: importantMin }, t("library.important"), counts.important, <Icon name="flag" />)}

        <NavGroups
          groups={groups}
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
          <button className="link" onClick={() => onView("feeds")} aria-label={t("nav.manageSources")} title={t("nav.manageSources")}>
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
        {item({ kind: "feed", id: null }, t("common.manual"), counts.manual, <Icon name="manual" />)}
        {view === "feeds" && tool("feeds", t("nav.manageFeeds"), "gear")}
      </div>

      <div className="nav-foot">
        <button className={`ni${view === "research" ? " on" : ""}`} onClick={onChat} aria-current={view === "research" ? "page" : undefined}>
          <Icon name="chat" />
          <span className="label">{t("common.chat")}</span>
        </button>
        <div className="sec">{t("nav.learn")}</div>
        {tool("knowledge", t("vocabView.title"), "vocab")}
        <div className="nav-sys">
          {tool("jobs", t("common.jobs"), "jobs", jobFailures > 0 && <span className="bd err push">{t("nav.failed", { n: n(jobFailures) })}</span>)}
          {tool("settings", t("common.settings"), "gear")}
        </div>
      </div>
    </nav>
  );
}

export function NavRail({
  view,
  scope,
  onOpen,
  onScope,
  onView,
  onChat,
  add,
}: {
  view: ToolKind | null;
  scope: Scope | null;
  onOpen: () => void;
  onScope: (s: Scope) => void;
  onView: (v: ToolKind) => void;
  onChat: () => void;
  add: AddActions;
}) {
  const t = useT();
  const btn = (s: Scope, label: string, icon: IconName) => (
    <button className={`ib${scope && sameScope(scope, s) ? " on" : ""}`} onClick={() => onScope(s)} aria-label={label} title={label}>
      <Icon name={icon} />
    </button>
  );
  return (
    <nav className="nav-rail" aria-label={t("nav.rail")} data-pane="nav">
      <button className="ib" onClick={onOpen} aria-label={t("nav.open")} title={t("nav.open")}>
        <Icon name="panel" />
      </button>
      <AddMenu add={add} />
      {btn({ kind: "all" }, t("common.allArticles"), "all")}
      {btn({ kind: "unread" }, t("common.unread"), "unread")}
      {btn({ kind: "favorites" }, t("common.favorites"), "star")}
      <button
        className={`ib${view === "research" ? " acc" : ""}`}
        onClick={onChat}
        aria-label={t("common.chat")}
        title={t("common.chat")}
        aria-current={view === "research" ? "page" : undefined}
      >
        <Icon name="chat" />
      </button>
      <button
        className={`ib${view === "settings" ? " on" : ""}`}
        onClick={() => onView("settings")}
        aria-label={t("common.settings")}
        title={t("common.settings")}
        aria-current={view === "settings" ? "page" : undefined}
      >
        <Icon name="gear" />
      </button>
    </nav>
  );
}
