import { type ReactNode, useRef, useState } from "react";
import type { ArticleKind, ArticleRow, ConceptRow, GroupRow, StudySiteRow } from "../bindings";
import { type PlainKey, useT } from "../i18n";
import { NO_KEPT, activeDims, facetLabel, scopeLabel } from "../library/library";
import { relTime } from "../lib/time";
import { Icon } from "../ui/Icon";
import { Importance, badge, mmdd } from "../library/rowMeta";
import { samePage } from "../library/studySites";
import { type Chat, discardUnsent, submit } from "./client";
import { listChat } from "./chatScope";
import { FilterSheet } from "./FilterSheet";
import { savableUrl } from "./urls";
import { PAGE, TABS, type ListView, type Tab, importantUnread, isOldList, visibleArticles } from "./list";
import { Menu } from "./Menu";
import { ConceptsSheet } from "./LearnSheet";

/** How far a row is pulled across before letting go acts on it. */
const SWIPE = 80;

type RowAction = { label: string; run: () => void };

const TAB_LABELS: Record<Tab, PlainKey> = { inbox: "drawer.inbox", library: "drawer.library", sites: "drawer.studySites" };

/**
 * A row pulled right or left acts on its article, as mail apps triage. Only a pull mostly across counts: one up or down
 * scrolls the list, which `touch-action: pan-y` leaves to the browser. The menu at its end does the same without a pull.
 */
function SwipeRow({
  id,
  label,
  right,
  left,
  className,
  children,
}: {
  id: number;
  label: string;
  right?: RowAction;
  left?: RowAction;
  className?: string;
  children: ReactNode;
}) {
  const [dx, setDx] = useState(0);
  const drag = useRef<{ x: number; y: number; across: boolean | null } | null>(null);
  /** A pull ends in a click on the link, which must not open the article. */
  const pulled = useRef(false);
  const actions = [right, left].filter((a) => a != null);
  return (
    <li
      data-id={id}
      className={className ? `m-row ${className}` : "m-row"}
      onPointerDown={(e) => {
        pulled.current = false;
        drag.current = e.isPrimary && actions.length > 0 ? { x: e.clientX, y: e.clientY, across: null } : null;
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) {
          return;
        }
        const [across, down] = [e.clientX - d.x, e.clientY - d.y];
        if (d.across === null) {
          if (Math.abs(across) > 10 && Math.abs(across) > 1.5 * Math.abs(down)) {
            drag.current = { ...d, across: true };
            e.currentTarget.setPointerCapture(e.pointerId);
          } else if (Math.abs(down) > 10) {
            drag.current = null;
          }
          return;
        }
        setDx(across > 0 ? (right ? across : 0) : left ? across : 0);
      }}
      onPointerUp={() => {
        if (drag.current?.across) {
          pulled.current = true;
          (dx >= SWIPE ? right : dx <= -SWIPE ? left : undefined)?.run();
        }
        drag.current = null;
        setDx(0);
      }}
      onPointerCancel={() => {
        drag.current = null;
        setDx(0);
      }}
      onClickCapture={(e) => {
        if (pulled.current) {
          pulled.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      {dx > 0 && right && (
        <span className={`m-swipe r${dx >= SWIPE ? " go" : ""}`} aria-hidden="true">
          {right.label}
        </span>
      )}
      {dx < 0 && left && (
        <span className={`m-swipe l${dx <= -SWIPE ? " go" : ""}`} aria-hidden="true">
          {left.label}
        </span>
      )}
      <div className="m-row-body" style={dx ? { transform: `translateX(${dx}px)` } : undefined}>
        {children}
        {actions.length > 0 && <Menu label={label} items={actions.map((a) => ({ label: a.label, onSelect: a.run }))} />}
      </div>
    </li>
  );
}

export function ListPage({
  articles,
  groups,
  summaries,
  studySites,
  concepts,
  importantMin,
  icons,
  unsent,
  writable,
  onChat,
  view,
  generatedAt,
  refreshFailed,
  onDisconnect,
  onView,
  onOpen,
  onRefresh,
}: {
  /** The list as this phone's operations will leave it. */
  articles: ArticleRow[];
  groups: GroupRow[];
  /** The first line of each article's summary. */
  summaries: Partial<Record<number, string>>;
  studySites: StudySiteRow[];
  concepts: ConceptRow[];
  importantMin: number;
  /** The sites' icons by domain, as `data:` URLs. */
  icons: Record<string, string>;
  unsent: number;
  writable: boolean;
  /** Opens a chat; absent where the PC takes no questions now. */
  onChat?: (chat: Chat) => void;
  view: ListView;
  /** When the list was made, in Unix seconds. */
  generatedAt: number;
  refreshFailed: boolean;
  onDisconnect: () => void;
  onView: (v: ListView) => void;
  onOpen: (a: ArticleRow) => void;
  onRefresh: () => Promise<void>;
}) {
  const t = useT();
  const [refreshing, setRefreshing] = useState(false);
  const { base, rows } = visibleArticles(articles, view);
  const [filtering, setFiltering] = useState(false);
  const [notes, setNotes] = useState(false);
  const sites = view.tab === "sites";
  const site = sites ? studySites.find((s) => s.id === view.site) : undefined;
  /** Where the site's reader left off: its pinned resume page, else the last one visited. */
  const resume = site && (site.resume_url ?? site.last_visited_url);
  const isResume = (a: ArticleRow) => samePage(a.original_url, resume);
  const important = importantUnread(articles, importantMin);
  const dims = activeDims(view.facets);
  const badgeOf = (a: ArticleRow) => {
    const b = badge(a, null, t);
    return b && <span className={`bd ${b[0]}`}>{b[1]}</span>;
  };
  const summary = sites
    ? (site?.name ?? t("drawer.studySites"))
    : [scopeLabel(view.scope, articles, groups, t), ...dims.map((d) => facetLabel(view.facets, d, articles, groups, t))].join(" · ");
  const move = (a: ArticleRow, kind: ArticleKind, label: PlainKey): RowAction => ({
    label: t(label),
    run: () => submit({ kind: "set_kind", article_id: a.id, article_kind: kind }),
  });
  /** Right into the library, left into the archive; what is in the library only goes left. */
  const actionsOf = (a: ArticleRow): { right?: RowAction; left?: RowAction } =>
    !writable || sites
      ? {}
      : { right: a.kind === "feed_inbox" ? move(a, "library", "mobile.toLibrary") : undefined, left: move(a, "archived", "mobile.archive") };
  const [url, setUrl] = useState("");
  const [saved, setSaved] = useState(false);
  const typed = url.trim();
  const save = () => {
    if (savableUrl(typed)) {
      submit({ kind: "save_url", url: typed });
      setUrl("");
      setSaved(true);
    }
  };
  /** A different list starts at its top. */
  const change = (v: ListView) => {
    onView(v);
    window.scrollTo(0, 0);
  };
  const refresh = async () => {
    setRefreshing(true);
    await onRefresh();
    setRefreshing(false);
  };
  return (
    <>
      <header className="m-bar m-find">
        <div className="m-search" role="search">
          <Icon name="search" />
          <input
            type="search"
            value={view.query}
            onChange={(e) => change({ ...view, query: e.target.value, shown: PAGE })}
            placeholder={t("mobile.searchTitles")}
            aria-label={t("mobile.searchTitles")}
          />
          {view.query && (
            <button
              className="m-icon"
              // Keeps the keyboard up: the field keeps focus.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => change({ ...view, query: "", shown: PAGE })}
              aria-label={t("mobile.clearSearch")}
            >
              <Icon name="x" />
            </button>
          )}
          {!sites && (
            <button className="m-icon" onClick={() => setFiltering(true)} aria-label={t("mobile.filter")} aria-haspopup="dialog">
              <Icon name="filter" />
              {dims.length > 0 && (
                <span className="m-badge" aria-hidden="true">
                  {dims.length}
                </span>
              )}
            </button>
          )}
          <Menu
            items={[
              ...(onChat ? [{ label: t("common.chat"), onSelect: () => onChat({ thread: null, scope: listChat(view.scope) }) }] : []),
              {
                label: t("mobile.disconnect"),
                danger: true,
                onSelect: () => {
                  if (window.confirm(t("mobile.disconnectConfirm"))) {
                    onDisconnect();
                  }
                },
              },
            ]}
          />
        </div>
        <div className="m-view">
          <p className="m-view-what">
            {summary}
            {(!sites || site) && ` · ${t("mobile.count", { n: rows.length })}`}
          </p>
          {/* On the same line: the bar takes no more of the screen than it must. */}
          {isOldList(generatedAt) && <span className="m-bar-age">{t("mobile.asOf", { time: relTime(new Date(generatedAt * 1000).toISOString(), t) })}</span>}
          <button className="btn" onClick={() => void refresh()} disabled={refreshing}>
            {t("mobile.refresh")}
          </button>
        </div>
        {refreshFailed && (
          <p role="alert" className="m-bar-note">
            {t("mobile.savedCopy")}
          </p>
        )}
      </header>
      <FilterSheet
        open={filtering}
        onClose={() => setFiltering(false)}
        view={view}
        onFacets={(facets) => change({ ...view, facets, shown: PAGE, kept: NO_KEPT })}
        onScope={(scope) => change({ ...view, scope, shown: PAGE, kept: NO_KEPT })}
        base={base}
        all={articles}
        groups={groups}
        count={rows.length}
      />
      {notes && <ConceptsSheet open onClose={() => setNotes(false)} concepts={concepts} />}
      <main className="m-list">
        {sites && !site && (
          <>
            <button className="btn m-wide" onClick={() => setNotes(true)} aria-haspopup="dialog">
              {t("mobile.concepts")} ({concepts.length})
            </button>
            {studySites.length === 0 && <p className="m-none">{t("mobile.noSites")}</p>}
            <ul>
              {studySites.map((s) => (
                <li key={s.id}>
                  <button className="m-site-row" onClick={() => change({ ...view, site: s.id, shown: PAGE })}>
                    <span className="m-title">{s.name}</span>
                    <span className="m-meta">
                      <span>{s.url_prefix}</span>
                      <span>{t("mobile.sitePages", { n: s.pages })}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {site && (
          <button className="btn" onClick={() => change({ ...view, site: null, shown: PAGE })}>
            {t("mobile.allSites")}
          </button>
        )}
        {writable && !sites && (
          <div className="m-save">
            <input
              className="input"
              type="url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setSaved(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  save();
                }
              }}
              placeholder={t("mobile.urlPlaceholder")}
              aria-label={t("mobile.saveUrl")}
            />
            <button className="btn" onClick={save} disabled={!savableUrl(typed)}>
              {t("mobile.saveUrl")}
            </button>
          </div>
        )}
        {saved && (
          <p role="status" className="m-note">
            {t("mobile.urlTaken")}
          </p>
        )}
        {unsent > 0 && (
          <p className="m-note">
            {t("mobile.pending", { n: unsent })}{" "}
            <button
              className="btn"
              onClick={() => {
                if (window.confirm(t("mobile.discardConfirm"))) {
                  discardUnsent();
                }
              }}
            >
              {t("mobile.discard")}
            </button>
          </p>
        )}
        {rows.length === 0 && (!sites || site) && <p className="m-none">{t("mobile.noArticles")}</p>}
        <ul>
          {rows.slice(0, view.shown).map((a) => (
            <SwipeRow
              key={a.id}
              id={a.id}
              label={t("mobile.rowActions", { title: a.title ?? a.original_url })}
              className={isResume(a) ? "m-resume" : undefined}
              {...actionsOf(a)}
            >
              <a href={`#/a/${a.id}`} draggable={false} onClick={() => onOpen(a)} className={a.read_status === "unread" ? "unread" : ""}>
                {isResume(a) && <span className="m-resume-label">{t("mobile.resume")}</span>}
                <span className="m-title">{a.title ?? a.original_url}</span>
                {summaries[a.id] && <span className="m-sum">{summaries[a.id]}</span>}
                {/* As the PC's row has it (ListPane): site, date, importance, favorite, a badge, then the tags. */}
                <span className="m-meta">
                  <span className="m-site">
                    {icons[a.domain] && <img className="m-fav" src={icons[a.domain]} alt="" />}
                    {a.feed_title ?? a.site_name ?? (a.domain || t("common.local"))}
                  </span>
                  <span>{mmdd(a.saved_at)}</span>
                  <Importance a={a} />
                  {a.favorite && <span aria-label={t("mobile.favorites")}>★</span>}
                  {badgeOf(a)}
                </span>
                {a.tags.length > 0 && <span className="m-tags">{a.tags.join(" · ")}</span>}
              </a>
            </SwipeRow>
          ))}
        </ul>
        {rows.length > view.shown && (
          <button className="btn m-more" onClick={() => onView({ ...view, shown: view.shown + PAGE })}>
            {t("mobile.more", { n: rows.length - view.shown })}
          </button>
        )}
      </main>
      <nav className="m-tabs" aria-label={t("mobile.tabs")}>
        {TABS.map((tab) => (
          <button
            key={tab}
            aria-pressed={view.tab === tab}
            aria-label={tab === "inbox" && important > 0 ? `${t(TAB_LABELS[tab])} ${t("mobile.importantN", { n: important })}` : undefined}
            onClick={() => change({ ...view, tab, site: null, shown: PAGE, kept: NO_KEPT })}
          >
            {t(TAB_LABELS[tab])}
            {tab === "inbox" && important > 0 && (
              <span className="m-badge" aria-hidden="true">
                {important}
              </span>
            )}
          </button>
        ))}
      </nav>
    </>
  );
}
