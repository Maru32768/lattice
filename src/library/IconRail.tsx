import { Icon, useKeyTitle, type IconName } from "../ui/Icon";
import { useBindings } from "../lib/keys";
import { keyLabel } from "../lib/keymap";
import { Menu } from "../ui/Popover";
import { useT } from "../i18n";
import type { ToolKind } from "../layout/layout";

/** What the 追加 menu starts: the empty library's entries, kept in reach once it has articles. */
export interface AddActions {
  paste: () => void;
  feeds: () => void;
  bulk: () => void;
  markdown: () => void;
  pdf: () => void;
}

/** The drawer's lists the rail opens straight into. */
export type RailEntry = "inbox" | "library" | "sites" | "desks";

const n = (v: number) => v.toLocaleString();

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

/**
 * The thin rail at the window's left edge (design-review §43): the drawer's toggle, the 追加 menu, the drawer's lists, the
 * app's own views as tabs and, quiet unless a job failed, the jobs.
 */
export function IconRail({
  drawerOpen,
  pinned,
  entry,
  view,
  inboxBadge,
  jobFailures,
  add,
  onToggle,
  onEntry,
  onView,
  onChat,
  onRetryJobs,
}: {
  drawerOpen: boolean;
  pinned: boolean;
  /** The drawer's list on screen, for the rail to mark. */
  entry: RailEntry | null;
  /** The app's view the focused tab shows, if it shows one. */
  view: ToolKind | null;
  inboxBadge: number;
  jobFailures: number;
  add: AddActions;
  onToggle: () => void;
  onEntry: (e: RailEntry) => void;
  onView: (v: Exclude<ToolKind, "pad">) => void;
  onChat: () => void;
  onRetryJobs: () => void;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const btn = (on: boolean, label: string, icon: IconName, onClick: () => void, badge?: React.ReactNode) => (
    <button className="ib" onClick={onClick} aria-label={label} title={label} aria-current={on ? "page" : undefined}>
      <Icon name={icon} />
      {badge}
    </button>
  );
  const shown = (e: RailEntry) => drawerOpen && entry === e;
  const toggleLabel = drawerOpen ? t("rail.closeDrawer") : t("rail.openDrawer");
  return (
    // Unpinned, the drawer opens over the page: a pointer on the rail is the cue for the page to take its still now (BrowserView's warmUp).
    <nav className="rail" aria-label={t("rail.label")} aria-haspopup={pinned ? undefined : "true"}>
      <button
        className="ib"
        data-active={drawerOpen ? "true" : undefined}
        onClick={onToggle}
        aria-label={toggleLabel}
        title={keyTitle("drawer", toggleLabel)}
        aria-expanded={drawerOpen}
      >
        <Icon name="panel" />
      </button>
      <AddMenu add={add} />
      <div className="rail-sep" />
      {btn(
        shown("inbox"),
        inboxBadge > 0 ? t("rail.inboxCount", { n: n(inboxBadge) }) : t("drawer.inbox"),
        "inbox",
        () => onEntry("inbox"),
        inboxBadge > 0 && <span className="rail-badge">{inboxBadge > 99 ? "99+" : inboxBadge}</span>,
      )}
      {btn(shown("library"), t("drawer.library"), "library", () => onEntry("library"))}
      {btn(shown("sites"), t("drawer.studySites"), "site", () => onEntry("sites"))}
      {btn(shown("desks"), t("drawer.workbenches"), "folder", () => onEntry("desks"))}
      <div className="rail-sep" />
      {btn(view === "research", t("common.chat"), "chat", onChat)}
      {btn(view === "knowledge", t("knowledgeView.title"), "vocab", () => onView("knowledge"))}
      <div className="rail-foot">
        {jobFailures > 0 ? (
          <Menu
            className="ib rail-jobs err"
            label={t("rail.jobsFailed", { n: n(jobFailures) })}
            inPane={false}
            trigger={
              <>
                <Icon name="jobs" />
                <span className="rail-dot" />
              </>
            }
            items={[
              t("rail.jobsFailed", { n: n(jobFailures) }),
              { label: t("rail.retryAll"), onSelect: onRetryJobs },
              { label: t("rail.openJobs"), onSelect: () => onView("jobs") },
            ]}
          />
        ) : (
          btn(view === "jobs", t("common.jobs"), "jobs", () => onView("jobs"))
        )}
        {btn(view === "settings", t("common.settings"), "gear", () => onView("settings"))}
      </div>
    </nav>
  );
}
