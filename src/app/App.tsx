import { Suspense, lazy, memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  api,
  browser,
  isLocal,
  isPdfPage,
  pageUrl,
  windows,
  type ArticleKind,
  type ArticleRow,
  type ArticleSort,
  type ArticleView,
  type Citation,
  type FeedRow,
  type FolderRow,
  type GroupRow,
  type Mutated,
  type PadSave,
  type SearchHit,
  type StudySiteRow,
  type UserDocHit,
  type VocabContext,
  type WorkbenchRow,
} from "../api";
import { EMPTY_FEEDS, EMPTY_FOLDERS, feedFoldersQueryOptions, feedKeys, feedListQueryOptions } from "../queries/feeds";
import {
  EMPTY_ARTICLES,
  EMPTY_GROUPS,
  EMPTY_STUDY_SITES,
  EMPTY_TAGS,
  EMPTY_WORKBENCHES,
  articleListQueryOptions,
  groupListQueryOptions,
  relevanceStatusQueryOptions,
  studySiteListQueryOptions,
  tagListQueryOptions,
  workbenchListQueryOptions,
} from "../queries/library";
import { useCommitMutation, useRegisterBannerError } from "../queries/provider";
import { fireAndForget } from "../lib/fireAndForget";
import { BrowserView, type PageLang } from "../browser/BrowserView";
import type { IconName } from "../ui/Icon";
import { autoTranslates, translateOnSwitch, type LanguageMode } from "../reader/mixed";
import { useTypography } from "../reader/typography";

import { ChatPane } from "../chat/ChatPane";
import { openDocs, openKey, type OpenDoc } from "../chat/chat";
import { filterGroups, filterKey, type FilterGroup } from "../library/scopes";
import {
  NO_FACETS,
  NO_KEPT,
  activeDims,
  followThreshold,
  goneKeys,
  groupName,
  keep,
  placeGone,
  placeReady,
  scopeLabel,
  toFilter,
  viewKey,
  withoutGone,
  type Gone,
  type Kept,
  type Scope,
} from "../library/library";
import { feedName } from "../library/groups";
import { terms } from "../search/search";
import { runReextract } from "../lib/pdfProgress";
import { MATCH_LABEL, SearchPane } from "../search/SearchPane";
import { Reader, type DocActions, type Focus } from "../reader/Reader";
import { IconRail, type AddActions, type RailEntry } from "../library/IconRail";
import { DrawerRoot, ListDrawer, StudySites } from "../library/ListDrawer";
import { ListPane } from "../library/ListPane";
import { PathView, type PathOf } from "../library/PathView";
import { NEW_SITE_PROFILE, studySiteOf } from "../library/studySites";
import { getEngine, homeOf } from "../browser/engines";
import { ContextMenu, CoverContext, coverRect, type MenuItem } from "../ui/Popover";
import { articleMenu, type ArticleActions } from "../library/articleMenu";
import { GroupPicker, TagPicker } from "../library/GroupPicker";
import { TitleEditor } from "../library/TitleEditor";
import { UpdateNotice } from "./Update";
import { McpApprovals } from "./McpApprovals";
import { placeFeeds, type FeedOrder } from "../feeds/feedFolders";
import { focusPane, paneOf, stepNav } from "../layout/panes";
import { scrollerIn } from "../docnav/scroll";
import { Palette, type PaletteActions } from "./Palette";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { TitleBar, toggleFullscreen } from "./TitleBar";
import { Splitter, clampWidth, setPaneWidth, usePaneWidths } from "../layout/Splitter";
import { DocArea } from "../layout/DocArea";
import { hostOf as siteOf } from "../ui/Favicon";
import {
  activate,
  activeTab,
  allTabs,
  askTab,
  close,
  closePane,
  closeWhere,
  cycle,
  docFromTransfer,
  dropOn,
  even,
  focus as focusLayout,
  focusedPane,
  grow,
  isManageTab,
  newKey,
  open,
  openTool,
  panes,
  parseTransfer,
  pickReaderLang,
  replaceTab,
  split,
  swap,
  tabById,
  toggleZoom,
  unzoom,
  update,
  type Dir,
  type Doc,
  type Id,
  type Pane,
  type PageTab,
  type ReaderLang,
  type Side,
  type Tab,
  type TabTransfer,
  type ToolDoc,
  type ToolKind,
  type ToolTab,
  type Workspace,
} from "../layout/layout";
import type { DropTarget, TabLabel } from "../layout/TabStrip";
import { MAIN_REQUEST, ackTransfer, consumeWindowHandoff, createTransferDedup, openWindows, storageKeys, toMain, type MainRequest } from "./windows";
import { displayLang, isLang, setDisplayLang, useT, type PlainKey } from "../i18n";
import { placeDoc, type Place } from "./history";
import { DEFAULT_PREFIX, type DocActionId } from "../lib/keymap";
import { articleRef } from "../lib/articleRef";
import { getPrefix } from "../lib/keys";
import { syncPrefs } from "../lib/prefs";
import { useLatest } from "../lib/useLatest";
import { isTabDirty, TabIdContext } from "../lib/dirty";

// Screens opened now and then are split out: the reading path (and every pop-out) parses less at start.
const chunkImport = () => import("../import/ImportView");
const chunkSettings = () => import("../settings/SettingsView");
const chunkFeeds = () => import("../feeds/FeedsView");
const chunkOrganize = () => import("../library/OrganizeView");
const chunkJobs = () => import("../jobs/JobsView");
const chunkKnowledge = () => import("../knowledge/KnowledgeView");
const ImportView = lazy(() => chunkImport().then((m) => ({ default: m.ImportView })));
const SettingsView = lazy(() => chunkSettings().then((m) => ({ default: m.SettingsView })));
const FeedsView = lazy(() => chunkFeeds().then((m) => ({ default: m.FeedsView })));
const OrganizeView = lazy(() => chunkOrganize().then((m) => ({ default: m.OrganizeView })));
const JobsView = lazy(() => chunkJobs().then((m) => ({ default: m.JobsView })));
const KnowledgeView = lazy(() => chunkKnowledge().then((m) => ({ default: m.KnowledgeView })));
// Loaded on demand, the settings tab stayed blank for a moment the first time it opened; fetch them once the
// main window has finished its initial render and is idle so the first open is instant without slowing startup.
setTimeout(() => {
  requestIdleCallback(() => {
    if (IS_MAIN) {
      for (const chunk of [chunkSettings, chunkFeeds, chunkOrganize, chunkImport, chunkJobs, chunkKnowledge]) {
        fireAndForget(chunk());
      }
    }
  });
}, 1500);
import { HOST, IS_MAIN, type Where } from "./host";
import { FirstRun, PrefixHint } from "./FirstRun";
import { KeyHelp } from "./KeyHelp";
import { PaneNumbers } from "./PaneNumbers";
import { importantMinOf, useLibraryView } from "./useLibraryView";
import { useActivity, useTranslations, useUnreadBadge } from "./useActivity";
import { useSearch } from "./useSearch";
import { useDocuments } from "./useDocuments";
import { useScreen } from "./useScreen";
import { usePageLang } from "./usePageLang";
import { useChatBridge } from "./useChatBridge";
import { useWindows } from "./useWindows";
import { useHistory } from "./useHistory";
import { MENU_TARGETS, focusApp, useKeySeq, usePaneFocus, useShortcuts, type ActionHandlers } from "./useKeyboard";
import { useDocNav } from "./useDocNav";
import { useWorkbench } from "../workbench/useWorkbench";
import { PadView } from "../workbench/PadView";
import { attachDrawerPersistence, facetsOfScope, persistScopeFacets, scopeFacets } from "./drawerStore";
import { drawerStore, workspaceStore } from "./workspace";
import { companionStore } from "../reader/sidePanel";
import { commands } from "../shell/commands";
import { tabHandles } from "../shell/handles";
import "./App.css";

/** What a tab of the app's own views is called, and its icon. */
const VIEW_LABEL = {
  research: "common.chat",
  knowledge: "knowledgeView.title",
  settings: "common.settings",
  feeds: "nav.manageFeeds",
  import: "common.bulkImport",
  organize: "organizeView.title",
  jobs: "common.jobs",
  pad: "deskHeader.pad",
} as const satisfies Record<ToolKind, PlainKey>;
const VIEW_ICON = {
  research: "chat",
  knowledge: "vocab",
  settings: "gear",
  feeds: "rss",
  import: "import",
  organize: "folder",
  jobs: "jobs",
  pad: "note",
} as const satisfies Record<ToolKind, IconName>;

/** How many titles the confirmation lists when deleting several articles. */
const DELETE_LISTED = 5;
const EMPTY_IDS: number[] = [];
const EMPTY_OPEN_DOCS: OpenDoc[] = [];
const EMPTY_FILTER_GROUPS: FilterGroup[] = [];

interface DocAreaActions {
  tabMenu: (e: React.MouseEvent) => void;
  adds: AddActions;
  openView: (doc: ToolDoc, beside?: Dir) => void;
  openCitation: (c: Citation, newTab?: boolean, pane?: Id) => void;
  openPage: (url: string, focus?: string, article?: ArticleRow, where?: Where, pane?: Id, edit?: boolean) => void;
  openReader: (id: number, focus?: Omit<Focus, "seq">, where?: Where, pane?: Id) => void;
  openDoc: (doc: UserDocHit) => void;
  openContext: (c: VocabContext) => void;
  setScope: (next: Scope) => void;
  createGroup: (name: string) => Promise<number>;
  deleteGroup: (id: number) => Promise<void>;
  groupMembers: (groupId: number, ids: number[], add: boolean) => Promise<void>;
  loadJobs: () => void;
  savePad: (desk: WorkbenchRow, body: string, revision: number) => Promise<PadSave>;
  savePage: (tab: PageTab, groupId: number | null) => Promise<void>;
  setPageLang: (l: PageLang) => void;
  setReaderLang: (tab: Id, lang: ReaderLang) => void;
  translateOnPick: (v: ArticleView | undefined, m: LanguageMode) => void;
  act: (task: () => Promise<unknown>) => Promise<boolean>;
  commitMutation: <T>(task: Promise<Mutated<T>>) => Promise<T>;
  fail: (e: unknown) => void;
  stepReaderMatch: (d: 1 | -1) => void;
  passTab: (tab: Id, label: string, at?: DropTarget) => Promise<void>;
  popOutTab: (tab: Id, drag?: boolean) => Promise<void>;
}

/** What both toolbars do with the article `a` (H14). */
function useDocActions(a: ArticleRow | null, paneId: Id, focusMode: boolean, actionsRef: RefObject<DocAreaActions>): DocActions | null {
  const t = useT();
  if (!a) {
    return null;
  }
  const id = a.id;
  const vAct = (task: (articleId: number) => Promise<Mutated<unknown>>) => () => void actionsRef.current.act(() => actionsRef.current.commitMutation(task(id)));
  return {
    focusMode,
    onReextract: () => void runReextract(id, () => actionsRef.current.act(() => actionsRef.current.commitMutation(api.reextractArticle(id)))),
    onRender: vAct(api.renderArticle),
    onClassify: vAct(api.classifyArticle),
    onRetranslate: vAct(api.retranslateArticle),
    onTranslateManual: (on) => vAct((articleId) => api.setTranslateManual(articleId, on))(),
    onSummarize: vAct(api.summarizeArticle),
    onFocusBlock: (block, from) =>
      actionsRef.current.openReader(id, { block, label: t(`reader.${from}Source`), terms: [], tone: "cite", summary: from === "summary" }, "active", paneId),
    onDoc: (doc) => actionsRef.current.openDoc(doc),
    onConcept: (name) => actionsRef.current.openView({ kind: "knowledge", tab: "concepts", concept: name }),
  };
}

/** Per-tab Reader container: isolates an open article from unrelated layout, tab, and other-article updates. */
const ReaderTabView = memo(function ReaderTabView({
  tab,
  paneId,
  view,
  focusMode,
  readerMatchIndex,
  readerMatchCount,
  lastLang,
  groupRows,
  site,
  actionsRef,
}: {
  tab: Extract<Tab, { kind: "reader" }>;
  paneId: Id;
  view: ArticleView;
  focusMode: boolean;
  readerMatchIndex: number;
  readerMatchCount: number;
  lastLang: ReaderLang;
  groupRows: GroupRow[];
  site: StudySiteRow | null;
  actionsRef: RefObject<DocAreaActions>;
}) {
  const a = view.article;
  const act = useDocActions(a, paneId, focusMode, actionsRef)!;
  const lang = tab.readerLang ?? lastLang;
  const matches = readerMatchCount > 0 ? { i: readerMatchIndex, n: readerMatchCount, onStep: (d: 1 | -1) => actionsRef.current.stepReaderMatch(d) } : undefined;
  const vAct = (task: (id: number) => Promise<Mutated<unknown>>) => () => actionsRef.current.act(() => actionsRef.current.commitMutation(task(a.id)));
  return (
    <Reader
      key={a.id}
      tabId={tab.id}
      view={view}
      act={act}
      focus={tab.focus}
      matches={matches}
      mode={lang.mode}
      percent={lang.percent}
      onLang={(m, p) => {
        actionsRef.current.setReaderLang(tab.id, { mode: m, percent: p });
        actionsRef.current.translateOnPick(view, m);
      }}
      onPage={() => actionsRef.current.openPage(pageUrl(a), undefined, a, "active", paneId)}
      onLink={(href, nt) => actionsRef.current.openPage(href, undefined, undefined, nt ? "behind" : "active", paneId)}
      onRetry={vAct(() => api.saveUrl(a.original_url))}
      onTranslate={vAct(api.translateArticle)}
      onTag={(name, add) => actionsRef.current.act(() => actionsRef.current.commitMutation(add ? api.addTag(a.id, name) : api.removeTag(a.id, name)))}
      onRelevance={(score) => actionsRef.current.act(() => actionsRef.current.commitMutation(api.setRelevance(a.id, score)))}
      initialCompanion={tab.companion}
      groups={groupRows}
      onGroup={(id, add) => actionsRef.current.groupMembers(id, [a.id], add)}
      onCreateGroup={(name) => actionsRef.current.createGroup(name)}
      site={site}
    />
  );
});

/** Per-tab Page container: isolates an open BrowserView from unrelated layout and other-article updates. */
const PageTabView = memo(function PageTabView({
  tab,
  paneId,
  hidden,
  focusMode,
  saved,
  view,
  saving,
  pageLang,
  site,
  saveGroup,
  groupRows,
  setLayout,
  actionsRef,
}: {
  tab: PageTab;
  paneId: Id;
  hidden: boolean;
  focusMode: boolean;
  saved: ArticleRow | null;
  view: ArticleView | null;
  saving: boolean;
  pageLang: PageLang;
  site: StudySiteRow | null;
  saveGroup: number | null;
  groupRows: GroupRow[];
  setLayout: (f: (l: Workspace) => Workspace) => void;
  actionsRef: RefObject<DocAreaActions>;
}) {
  const t = useT();
  const act = useDocActions(saved, paneId, focusMode, actionsRef);
  const saveGroupLabel = saved || saveGroup == null ? null : groupName(saveGroup, groupRows, t);
  return (
    <BrowserView
      key={tab.id}
      tab={tab}
      hidden={hidden}
      saved={saved}
      view={view}
      act={act}
      saving={saving}
      lang={pageLang}
      site={site}
      onNavigate={(url) => actionsRef.current.openPage(url, undefined, undefined, "active", paneId)}
      onLang={(l) => actionsRef.current.setPageLang(l)}
      onSave={() => actionsRef.current.savePage(tab, saved ? null : saveGroup)}
      saveGroup={saveGroupLabel}
      onReader={() => saved && actionsRef.current.openReader(saved.id, undefined, "active", paneId)}
      onError={(e) => actionsRef.current.fail(e)}
      // A tab restored, popped out or evicted while hidden says it is loaded: its new webview's load, redirects included, is still its first.
      onLoading={(loading) => setLayout((l) => update(l, tab.id, { loading }))}
    />
  );
});

/** Per-tab Tool container: keeps tool panes isolated from unrelated workspace and library updates. */
const ToolTabView = memo(function ToolTabView({
  tab,
  paneId,
  setLayout,
  articles,
  groupRows,
  desks,
  desksLoaded,
  chatArticle,
  chatDocs,
  chatGroups,
  chatCurrentKey,
  chatCurrentLabel,
  importInitialGroupId,
  allSettled,
  actionsRef,
}: {
  tab: ToolTab;
  paneId: Id;
  setLayout: (f: (l: Workspace) => Workspace) => void;
  articles: ArticleRow[];
  groupRows: GroupRow[];
  desks: WorkbenchRow[];
  desksLoaded: boolean;
  chatArticle: { id: number; title: string } | null;
  chatDocs: OpenDoc[];
  chatGroups: FilterGroup[];
  chatCurrentKey: string | null;
  chatCurrentLabel: string | null;
  importInitialGroupId: number | null;
  allSettled: boolean;
  actionsRef: RefObject<DocAreaActions>;
}) {
  const change = (patch: Partial<ToolTab>) => setLayout((l) => replaceTab(l, { ...tab, ...patch } as Tab));
  const chatCurrent = chatCurrentKey != null && chatCurrentLabel != null ? { key: chatCurrentKey, label: chatCurrentLabel } : null;
  const importInitialGroups = importInitialGroupId != null ? [importInitialGroupId] : EMPTY_IDS;

  let body: React.ReactNode;
  switch (tab.kind) {
    case "research":
      body = (
        <ChatPane
          tab={tab.id}
          saved={{ threadId: tab.threadId ?? null, scopeKey: tab.scopeKey, draft: tab.draft, pending: tab.pending }}
          onSaved={(saved) =>
            setLayout((l) => {
              const now = tabById(l, tab.id)?.tab;
              // The pane has taken what it was asked by now: neither it nor the tab moved to another window takes it again.
              return now?.kind === "research" ? replaceTab(l, { ...now, ...saved, quote: undefined, ask: undefined, draft: undefined, pending: undefined }) : l;
            })
          }
          article={chatArticle}
          open={chatDocs}
          groups={chatGroups}
          loading={!allSettled}
          request={tab.ask != null && tab.scopeKey ? { key: tab.scopeKey, seq: tab.ask, quote: tab.quote } : null}
          onCite={(c, newTab) => {
            // Beside the conversation, so it stays in view: in the other pane's document, else in a pane split off.
            const other = panes(workspaceStore.getState().layout.root).find((p) => p.id !== paneId);
            if (!other && !newTab) {
              setLayout((l) => split(l, paneId, "row"));
            }
            actionsRef.current.openCitation(c, newTab, other?.id);
          }}
          current={chatCurrent}
        />
      );
      break;
    case "settings":
      body = (
        <SettingsView
          section={tab.section ?? "general"}
          onSection={(section, block) => setLayout((l) => askTab(l, tab.id, { section, block }))}
          block={tab.block}
          ask={tab.ask}
          onFeeds={() => actionsRef.current.openView({ kind: "feeds" })}
          onOpenUrl={(url) => actionsRef.current.openPage(url, undefined, undefined, "new")}
        />
      );
      break;
    case "import":
      body = (
        <ImportView
          tab={tab.tab ?? "urls"}
          onTab={(next) => change({ tab: next })}
          onOpen={(id) => actionsRef.current.openReader(id, undefined, "new")}
          groups={groupRows}
          initialGroups={importInitialGroups}
          onCreateGroup={(name) => actionsRef.current.createGroup(name)}
        />
      );
      break;
    case "feeds":
      body = <FeedsView key={tab.ask} articles={articles} initialUrl={tab.initialUrl} onShowFeed={(id) => actionsRef.current.setScope({ kind: "feed", id })} />;
      break;
    case "organize":
      body = (
        <OrganizeView
          groups={groupRows}
          onCreateGroup={(name) => actionsRef.current.createGroup(name)}
          onRenameGroup={(id, name) => actionsRef.current.commitMutation(api.renameGroup(id, name)).then(() => {})}
          onDescribeGroup={(id, description) => actionsRef.current.commitMutation(api.setGroupDescription(id, description)).then(() => {})}
          describing={tab.describing ?? null}
          onDescribed={() => change({ describing: null })}
          onDeleteGroup={(id) => actionsRef.current.deleteGroup(id)}
        />
      );
      break;
    case "jobs":
      body = <JobsView onChanged={() => actionsRef.current.loadJobs()} />;
      break;
    case "pad":
      body = (
        <PadView
          desk={desks.find((d) => d.id === tab.workbenchId)}
          loaded={desksLoaded}
          onSavePad={(desk, bodyText, revision) => actionsRef.current.savePad(desk, bodyText, revision)}
          onClose={() => setLayout((l) => close(l, tab.id))}
        />
      );
      break;
    case "knowledge":
      body = (
        <KnowledgeView
          concept={tab.concept}
          tab={tab.tab ?? "concepts"}
          onTab={(next) => change({ tab: next })}
          vocab={{ onSource: (c) => actionsRef.current.openContext(c) }}
        />
      );
      break;
  }

  return (
    <TabIdContext.Provider value={tab.id}>
      <div className="tool">
        <Suspense fallback={null}>{body}</Suspense>
      </div>
    </TabIdContext.Provider>
  );
});

/**
 * Isolates `<DocArea>` and all open document panes (`<Reader>`, `<BrowserView>`, `<ChatPane>`, etc.) from
 * sidebar/drawer/overlay state in `App`, so toggling the drawer never re-renders open articles.
 */
const DocAreaSection = memo(function DocAreaSection({
  layout,
  setLayout,
  labelOf,
  views,
  articles,
  articleById,
  loaded,
  saving,
  pageLang,
  lastLang,
  sites,
  saveGroup,
  groupRows,
  desks,
  desksLoaded,
  cur,
  readerMatchIndex,
  readerMatchCount,
  chatArticle,
  chatDocs,
  chatGroups,
  chatCurrentKey,
  chatCurrentLabel,
  importInitialGroupId,
  allSettled,
  actionsRef,
}: {
  layout: Workspace;
  setLayout: (f: (l: Workspace) => Workspace) => void;
  labelOf: (tab: Tab) => TabLabel;
  views: Map<number, ArticleView>;
  articles: ArticleRow[];
  articleById: Map<number, ArticleRow>;
  loaded: boolean;
  saving: Id | null;
  pageLang: PageLang;
  lastLang: ReaderLang;
  sites: StudySiteRow[];
  saveGroup: number | null;
  groupRows: GroupRow[];
  desks: WorkbenchRow[];
  desksLoaded: boolean;
  cur: Tab | undefined;
  readerMatchIndex: number;
  readerMatchCount: number;
  chatArticle: { id: number; title: string } | null;
  chatDocs: OpenDoc[];
  chatGroups: FilterGroup[];
  chatCurrentKey: string | null;
  chatCurrentLabel: string | null;
  importInitialGroupId: number | null;
  allSettled: boolean;
  actionsRef: RefObject<DocAreaActions>;
}) {
  const t = useT();
  const savedOf = (tab: PageTab) => (tab.saved == null ? null : (views.get(tab.saved)?.article ?? articleById.get(tab.saved) ?? null));

  const renderPane = (pane: Pane) => {
    const tab = activeTab(pane);
    if (!tab) {
      if (!IS_MAIN) {
        return <p className="doc-empty muted">{t("app.pickArticle")}</p>;
      }
      if (!loaded) {
        return null;
      }
      if (articles.length || layout.root.kind === "split") {
        return <p className="doc-empty muted">{t("app.pickArticle")}</p>;
      }
      return (
        <FirstRun
          onPaste={() => actionsRef.current.adds.paste()}
          onFeeds={() => actionsRef.current.adds.feeds()}
          onImport={() => actionsRef.current.adds.bulk()}
          onMarkdown={() => actionsRef.current.adds.markdown()}
          onSettings={() => actionsRef.current.openView({ kind: "settings", section: "ai", block: "provider" })}
        />
      );
    }
    if (tab.kind !== "reader" && tab.kind !== "page") {
      return (
        <ToolTabView
          key={tab.id}
          tab={tab}
          paneId={pane.id}
          setLayout={setLayout}
          articles={tab.kind === "feeds" ? articles : EMPTY_ARTICLES}
          groupRows={tab.kind === "import" || tab.kind === "organize" ? groupRows : EMPTY_GROUPS}
          desks={tab.kind === "pad" ? desks : EMPTY_WORKBENCHES}
          desksLoaded={tab.kind === "pad" ? desksLoaded : false}
          chatArticle={tab.kind === "research" ? chatArticle : null}
          chatDocs={tab.kind === "research" ? chatDocs : EMPTY_OPEN_DOCS}
          chatGroups={tab.kind === "research" ? chatGroups : EMPTY_FILTER_GROUPS}
          chatCurrentKey={tab.kind === "research" ? chatCurrentKey : null}
          chatCurrentLabel={tab.kind === "research" ? chatCurrentLabel : null}
          importInitialGroupId={tab.kind === "import" ? importInitialGroupId : null}
          allSettled={tab.kind === "research" ? allSettled : true}
          actionsRef={actionsRef}
        />
      );
    }
    if (tab.kind === "page") {
      const saved = savedOf(tab);
      return (
        <PageTabView
          key={tab.id}
          tab={tab}
          paneId={pane.id}
          hidden={layout.zoomed != null && layout.zoomed !== pane.id}
          focusMode={layout.zoomed === pane.id}
          saved={saved}
          view={saved ? (views.get(saved.id) ?? null) : null}
          saving={saving === tab.id}
          pageLang={pageLang}
          site={studySiteOf(sites, tab.url)}
          saveGroup={saveGroup}
          groupRows={groupRows}
          setLayout={setLayout}
          actionsRef={actionsRef}
        />
      );
    }
    const v = views.get(tab.articleId);
    if (!v) {
      return null;
    }
    return (
      <ReaderTabView
        key={v.article.id}
        tab={tab}
        paneId={pane.id}
        view={v}
        focusMode={layout.zoomed === pane.id}
        readerMatchIndex={tab === cur ? readerMatchIndex : -1}
        readerMatchCount={tab === cur ? readerMatchCount : 0}
        lastLang={lastLang}
        groupRows={groupRows}
        site={studySiteOf(sites, v.article.original_url)}
        actionsRef={actionsRef}
      />
    );
  };

  return (
    <div className="doc-area-wrap" onContextMenu={(e) => actionsRef.current.tabMenu(e)}>
      <DocArea
        layout={layout}
        onLayout={setLayout}
        labelOf={labelOf}
        renderPane={renderPane}
        onNew={(pane) => actionsRef.current.openPage(homeOf(getEngine()), undefined, undefined, "new", pane, true)}
        movable={HOST.kind === "doc"}
        onSend={(tab, label, at) => void actionsRef.current.passTab(tab, label, at)}
        onTear={(tab) => void actionsRef.current.popOutTab(tab, true)}
      />
    </div>
  );
});

const clampIndex = (i: number, n: number) => Math.max(0, Math.min(n - 1, i));
/** How far a key moves a border: between documents as a share of their split, beside them in pixels. */
const GROW_SHARE = 0.04;
const GROW_PX = 32;

const facetsOf = (s: Scope) => facetsOfScope(s, IS_MAIN);

export default function App() {
  // Also subscribes the whole tree to the display language: a switch re-renders everything below.
  const t = useT();
  useEffect(() => {
    // The backend's choice wins over the cached one; the first start stores the detected language.
    fireAndForget(api.uiLanguage().then((l) => (isLang(l) ? setDisplayLang(l) : api.setUiLanguage(displayLang()))));
    // Pop-outs follow the main window's localStorage.
    if (IS_MAIN) {
      fireAndForget(syncPrefs());
    }
  }, []);
  const [error, setError] = useState<string | null>(null);
  const fail = (e: unknown) => setError(String(e));
  useRegisterBannerError(fail);

  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const [sort, setSort] = useState<ArticleSort>("saved_desc");
  /** The open palette's initial query. */
  const [palette, setPalette] = useState<{ initial: string } | null>(null);
  const openPalette = () => setPalette({ initial: "" });
  /** グループに追加… / タグを編集… from a context menu: the picker under the row or tab. */
  const [groupPick, setGroupPick] = useState<{ el: HTMLElement; ids: number[] } | null>(null);
  const [tagPick, setTagPick] = useState<{ el: HTMLElement; ids: number[] } | null>(null);

  const { layout, setLayout, layoutRef, views, staleViews, viewError, refreshSaved, forgetPage } = useDocuments();
  useScreen();

  // Pop-outs only fetch library-wide collections when a view or picker in that window actually needs them.
  const openTabs = allTabs(layout);
  const hasTool = (kinds: readonly ToolKind[]) => openTabs.some((t) => kinds.includes(t.kind as ToolKind));
  const needArticles = IS_MAIN || palette != null || hasTool(["research", "feeds"]);
  const needFeeds = IS_MAIN || palette != null || hasTool(["research", "feeds"]);
  const needFolders = needFeeds;
  const needTags = IS_MAIN || tagPick != null || hasTool(["research"]);
  const needGroups =
    IS_MAIN || palette != null || groupPick != null || hasTool(["research", "import", "organize"]) || openTabs.some((t) => t.kind === "reader");
  const needWorkbenches = IS_MAIN || hasTool(["pad"]);
  const needStudySites = IS_MAIN || openTabs.some((t) => t.kind === "reader" || t.kind === "page");
  const needRelevance = IS_MAIN;

  const articlesQuery = useQuery({ ...articleListQueryOptions(sort), enabled: needArticles, placeholderData: keepPreviousData });
  const feedsQuery = useQuery({ ...feedListQueryOptions(), enabled: needFeeds });
  const foldersQuery = useQuery({ ...feedFoldersQueryOptions(), enabled: needFolders });
  const tagsQuery = useQuery({ ...tagListQueryOptions(), enabled: needTags });
  const groupsQuery = useQuery({ ...groupListQueryOptions(), enabled: needGroups });
  const desksQuery = useQuery({ ...workbenchListQueryOptions(), enabled: needWorkbenches });
  const sitesQuery = useQuery({ ...studySiteListQueryOptions(), enabled: needStudySites });
  const relevanceQuery = useQuery({ ...relevanceStatusQueryOptions(), enabled: needRelevance });

  const articles = articlesQuery.data ?? EMPTY_ARTICLES;
  const feeds = feedsQuery.data ?? EMPTY_FEEDS;
  const folders = foldersQuery.data ?? EMPTY_FOLDERS;
  const tags = tagsQuery.data ?? EMPTY_TAGS;
  const groupRows = groupsQuery.data ?? EMPTY_GROUPS;
  const desks = desksQuery.data ?? EMPTY_WORKBENCHES;
  const sites = sitesQuery.data ?? EMPTY_STUDY_SITES;
  const relevance = relevanceQuery.data ?? null;
  const loaded = articlesQuery.data !== undefined;
  const allSettled =
    (!needArticles || !articlesQuery.isPending) &&
    (!needFeeds || !feedsQuery.isPending) &&
    (!needFolders || !foldersQuery.isPending) &&
    (!needTags || !tagsQuery.isPending) &&
    (!needGroups || !groupsQuery.isPending) &&
    (!needWorkbenches || !desksQuery.isPending) &&
    (!needStudySites || !sitesQuery.isPending) &&
    (!needRelevance || !relevanceQuery.isPending);

  const [clockNow, setClockNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setClockNow(Date.now());
    const onVis = () => {
      if (!document.hidden) {
        tick();
      }
    };
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);
  const now = Math.max(clockNow, articlesQuery.dataUpdatedAt);

  const queryErrors: { id: string; text: string }[] = [];
  const pushQueryError = (id: string, err: Error | null) => {
    if (err != null) {
      queryErrors.push({ id, text: String(err) });
    }
  };
  pushQueryError("articles", articlesQuery.error);
  pushQueryError("feeds", feedsQuery.error);
  pushQueryError("folders", foldersQuery.error);
  pushQueryError("tags", tagsQuery.error);
  pushQueryError("groups", groupsQuery.error);
  pushQueryError("desks", desksQuery.error);
  pushQueryError("sites", sitesQuery.error);
  pushQueryError("relevance", relevanceQuery.error);
  pushQueryError("view", viewError);

  const [dismissedQueryErrors, setDismissedQueryErrors] = useState<Record<string, string>>({});
  const activeErrorMap = new Map(queryErrors.map((e) => [e.id, e.text]));
  if (Object.entries(dismissedQueryErrors).some(([id, text]) => activeErrorMap.get(id) !== text)) {
    setDismissedQueryErrors(Object.fromEntries(Object.entries(dismissedQueryErrors).filter(([id, text]) => activeErrorMap.get(id) === text)));
  }
  const activeQueryError = queryErrors.find((e) => dismissedQueryErrors[e.id] !== e.text) ?? null;
  const shownError = error ?? activeQueryError?.text ?? null;

  const articlesRef = useLatest(articles);
  const { jobFailures, loadJobs } = useActivity(IS_MAIN);
  const translations = useTranslations(IS_MAIN);
  const saveWord = () => void commands.execute("tab.saveWord");
  // Puts the saved theme and text settings on the document, and follows another window's change of them.
  useTypography();
  useEffect(() => attachDrawerPersistence(drawerStore), []);
  const activeWorkbench = useStore(drawerStore, (s) => s.activeWorkbench);
  const pinned = useStore(drawerStore, (s) => s.pinned);
  const drawerOpen = useStore(drawerStore, (s) => s.drawerOpen);
  const level = useStore(drawerStore, (s) => s.level);
  const siteFocus = useStore(drawerStore, (s) => s.siteFocus);
  const scopeState = useStore(drawerStore, (s) => s.scopeState);
  const facetsKept = useStore(drawerStore, (s) => s.facetsKept);
  const group = useStore(drawerStore, (s) => s.group);
  const pathShown = useStore(drawerStore, (s) => s.pathShown);
  const drawerActions = drawerStore.getState();
  const {
    setPinned,
    setDrawerOpen,
    showDrawer,
    showSite,
    leaveOverlay,
    setLevel,
    setScopeState,
    setFacets,
    setGroup,
    setPathShown,
    setCursor,
    setActiveWorkbench,
  } = drawerActions;

  const bench = useWorkbench({ on: IS_MAIN, chosen: activeWorkbench, setChosen: setActiveWorkbench, desks, layout, layoutRef, setLayout, fail });
  const deskName = (d: WorkbenchRow) => (d.is_scratch ? t("drawer.scratch") : d.name);
  const openPad = (id: number) => openView({ kind: "pad", workbenchId: id });
  const [pageLang, setPageLang] = usePageLang(t, fail);

  const importantMin = importantMinOf(relevance);
  // 重要 always uses the current threshold, also when it was picked under an earlier one.
  const scope: Scope = useMemo(
    () => (scopeState.kind === "important" && importantMin != null && scopeState.min !== importantMin ? { kind: "important", min: importantMin } : scopeState),
    [scopeState, importantMin],
  );
  const facets = useMemo(() => followThreshold(facetsKept, importantMin), [facetsKept, importantMin]);
  useEffect(() => {
    persistScopeFacets(scope, facets, IS_MAIN);
  }, [scope, facets]);
  // A deletion (from the sidebar or the feeds screen) shows as an id gone from the next lists. Its list and its
  // filter values leave what is kept: SQLite gives the highest id to the next group, feed or folder made.
  const listedIds = useRef<Gone | null>(null);
  useEffect(() => {
    const ids: Gone = { group: new Set(groupRows.map((g) => g.id)), feed: new Set(feeds.map((f) => f.id)), folder: new Set(folders.map((f) => f.id)) };
    const before = listedIds.current;
    listedIds.current = ids;
    if (!IS_MAIN || !before) {
      return;
    }
    const minus = (a: ReadonlySet<number>, b: ReadonlySet<number>) => new Set([...a].filter((id) => !b.has(id)));
    const gone: Gone = { group: minus(before.group, ids.group), feed: minus(before.feed, ids.feed), folder: minus(before.folder, ids.folder) };
    if (gone.group.size + gone.feed.size + gone.folder.size === 0) {
      return;
    }
    const lists = goneKeys(gone);
    scopeFacets.update((key, f) => {
      const next = withoutGone(f, gone);
      return lists.has(key) || activeDims(next).length === 0 ? null : next;
    });
    drawerStore.getState().setFacets((f) => withoutGone(f, gone));
  }, [groupRows, feeds, folders]);
  const [kept, setKept] = useState<Kept>(NO_KEPT);
  /** The app's own views are tabs (design-review §43): the one of a kind this window has, or a new one; `beside`: in a pane split off. */
  const openView = (doc: ToolDoc, beside?: Dir) => setLayout((l) => openTool(l, doc, beside));
  // The lists name what the place points at only once their read succeeds: a failed startup read leaves the saved place intact.
  const placeCheckedRef = useRef(!IS_MAIN);
  useEffect(() => {
    if (placeCheckedRef.current) {
      return;
    }
    const currentPlace = { scope: scopeState, level, site: typeof siteFocus === "number" ? siteFocus : null };
    if (
      !placeReady(currentPlace, {
        group: groupsQuery.data !== undefined && desksQuery.data !== undefined,
        feed: feedsQuery.data !== undefined,
        folder: foldersQuery.data !== undefined,
        site: sitesQuery.data !== undefined,
      })
    ) {
      return;
    }
    placeCheckedRef.current = true;
    const live = {
      group: new Set([...groupRows, ...desks].map((g) => g.id)),
      feed: new Set(feeds.map((f) => f.id)),
      folder: new Set(folders.map((f) => f.id)),
      site: new Set(sites.map((s) => s.id)),
    };
    if (placeGone(currentPlace, live)) {
      drawerStore.getState().resetPlace();
    }
  }, [
    scopeState,
    level,
    siteFocus,
    groupsQuery.data,
    desksQuery.data,
    feedsQuery.data,
    foldersQuery.data,
    sitesQuery.data,
    groupRows,
    desks,
    feeds,
    folders,
    sites,
  ]);
  const overlay = drawerOpen && !pinned;
  const widths = usePaneWidths();
  const setWidth = setPaneWidth;
  const [keyHelp, setKeyHelp] = useState(false);
  const [paneNumbers, setPaneNumbers] = useState(false);
  const [deskMenu, setDeskMenu] = useState(false);
  /** The articles waiting for delete confirmation, and whether a Page view asked. */
  const [deleting, setDeleting] = useState<{ articles: ArticleRow[]; page: boolean } | null>(null);
  const deletingMany = (deleting?.articles.length ?? 0) > 1;
  /** The unread articles of the shown list that 既読にする asks about. */
  /** Unread articles to mark read once confirmed, and what the dialog says they are. */
  const [marking, setMarking] = useState<{ ids: number[]; desc: string } | null>(null);
  /** The items of the right-click menu, set by the row or tab it opens on. */
  const [ctxItems, setCtxItems] = useState<(MenuItem | string)[]>([]);
  const [titleEdit, setTitleEdit] = useState<{ el: HTMLElement; article: ArticleRow } | null>(null);
  /** The page tab being added to the Index. */
  const [saving, setSaving] = useState<Id | null>(null);
  /** URLs from the palette currently being saved to the library: fetching can take a while and overlap. */
  const [indexing, setIndexing] = useState(0);
  /** The Reader language last picked, which a Reader tab follows until it picks its own (`pickReaderLang`). */
  const [lastLang, setLastLang] = useState<ReaderLang>({ mode: "mixed", percent: 70 });
  const readerLangOf = (tab: Tab | undefined) => (tab?.kind === "reader" || tab?.kind === "page" ? tab.readerLang : undefined) ?? lastLang;
  function setReaderLang(tab: Id, lang: ReaderLang) {
    setLayout((l) => pickReaderLang(l, tab, lang, lastLang));
    setLastLang(lang);
  }

  const { scoped, shown, groups, order, counts, articleById } = useLibraryView({
    articles,
    feeds,
    folders,
    scope,
    facets,
    kept,
    group,
    importantMin,
    now,
    t,
  });
  useUnreadBadge(IS_MAIN);
  const {
    search,
    exit: exitSearch,
    kind: searchKind,
    setKind: setSearchKind,
    docs: searchDocs,
    hitSel,
    setHitSel,
    recent,
    start: startSearch,
    enter,
    hitGroups,
    flatHits,
  } = useSearch(shown, fail);
  const chatGroups = useMemo(() => filterGroups(groupRows, feeds, tags, t, folders), [groupRows, feeds, tags, t, folders]);
  const searchGroups = useMemo(() => filterGroups(groupRows, feeds, [], t, folders), [groupRows, feeds, t, folders]);

  // The focused pane's active tab is what shortcuts, the chat and the list selection refer to.
  const cur = activeTab(focusedPane(layout));
  const curView = cur?.kind === "reader" ? views.get(cur.articleId) : undefined;
  const articleOf = (id: number) => views.get(id)?.article ?? articleById.get(id);
  const savedOf = (t: PageTab) => (t.saved == null ? null : (articleOf(t.saved) ?? null));
  const current: ArticleRow | null =
    cur?.kind === "reader" ? (curView?.article ?? articleById.get(cur.articleId) ?? null) : cur?.kind === "page" ? savedOf(cur) : null;
  const selectedId = current?.id ?? null;
  const ownOpen = useMemo(
    () =>
      openDocs(allTabs(layout), (id) => {
        const a = views.get(id)?.article ?? articleById.get(id);
        return a ? (a.title ?? a.original_url) : null;
      }),
    [layout, views, articleById],
  );
  const chat = useChatBridge(ownOpen);
  // A conversation tab's この記事: the article this window showed last, while a tab still shows it; else the one article open.
  const [lastArticle, setLastArticle] = useState<{ id: number; title: string } | null>(null);
  const shownArticle = current && { id: current.id, title: current.title ?? current.original_url };
  if (shownArticle && (shownArticle.id !== lastArticle?.id || shownArticle.title !== lastArticle.title)) {
    setLastArticle(shownArticle);
  }
  const chatArticle = lastArticle && ownOpen.some((d) => d.id === lastArticle.id) ? lastArticle : ownOpen.length === 1 ? (ownOpen[0] ?? null) : null;
  const win = useWindows({ layout, layoutRef, setLayout, forgetPage, fail });
  /** Moves a tab to another window: out of main, or back to it. */
  const windowAction = IS_MAIN
    ? { label: t("tabStrip.popOut"), onSelect: (tab: Id) => void win.popOutTab(tab) }
    : { label: t("tabStrip.popIn"), onSelect: win.returnTab };

  // Opening an article reads it; a row it had in the list stays there (kept) until the view changes.
  const listView = viewKey(scope, facets);
  const keptFor = listView;
  const [keptKey, setKeptKey] = useState(keptFor);
  if (keptKey !== keptFor) {
    setKeptKey(keptFor);
    setKept(NO_KEPT);
  }
  const [openedId, setOpenedId] = useState<number | null>(null);
  if (openedId !== selectedId) {
    setOpenedId(selectedId);
    const a = selectedId == null ? undefined : articleById.get(selectedId);
    if (a?.read_status === "unread" && shown.some((x) => x.id === a.id)) {
      setKept((k) => keep(k, listView, a.id));
    }
  }
  useEffect(() => {
    if (selectedId != null) {
      drawerStore.getState().setCursor(selectedId);
    }
  }, [selectedId]);

  // ---- navigation -------------------------------------------------------------------------
  function runSearch(q: string) {
    if (!IS_MAIN) {
      return void toMain({ kind: "search", query: q });
    }
    showDrawer();
    setLayout(unzoom);
    startSearch(q);
  }

  function enterSearch() {
    if (!IS_MAIN) {
      return void toMain({ kind: "search" });
    }
    showDrawer();
    setLayout(unzoom);
    enter();
    tabHandles.focusDrawerSearch();
  }

  function setScope(s: Scope) {
    if (!IS_MAIN) {
      return void toMain({ kind: "scope", scope: s });
    }
    setScopeState(s);
    setFacets(facetsOf(s));
    setLayout(unzoom);
    showDrawer("items");
    if (search?.query) {
      runSearch(search.query);
    }
  }

  function openHit(h: SearchHit, page = false, newTab = false) {
    leaveOverlay();
    const a = articleById.get(h.article_id);
    const where: Where = newTab ? "behind" : "active";
    if (page && a) {
      return openPage(pageUrl(a), h.text, a, where);
    }
    openReader(
      h.article_id,
      { block: h.block_id, label: t("app.searchHit", { label: t(MATCH_LABEL[h.source]) }), terms: terms(search?.query ?? ""), tone: "hit" },
      where,
    );
  }

  const [pendingOpen, setPendingOpen] = useState<{
    doc: Extract<Doc, { kind: "reader" | "page" }>;
    pane?: Id;
    tab: string;
  } | null>(null);

  function openDocument(doc: Extract<Doc, { kind: "reader" | "page" }>, where: Where = "active", pane?: Id) {
    setError(null);
    if (where === "active") {
      const l = layoutRef.current;
      const p = (pane != null ? panes(l.root).find((x) => x.id === pane) : undefined) ?? focusedPane(l);
      const active = activeTab(p);
      if (isManageTab(active) && isTabDirty(active.id)) {
        setPendingOpen({ doc, pane, tab: t(VIEW_LABEL[active.kind as Exclude<ToolKind, "pad">]) });
        return;
      }
    }
    const key = doc.kind === "page" && !doc.key ? newKey() : undefined;
    setLayout((l) => open(l, doc, where, pane, undefined, key ? () => key : undefined));
  }

  /** `article`: the saved article being opened, highlighted right away rather than after the page loads. `pane`: not the focused one. */
  function openPage(url: string, focus?: string, article?: ArticleRow, where: Where = "active", pane?: Id, edit?: boolean) {
    // An imported Markdown file or EPUB has no page: it stays in the Reader.
    if (isLocal(url)) {
      return article ? openReader(article.id, undefined, where, pane) : setError(t("reader.pageDisabled"));
    }
    openDocument({ kind: "page", url, focus, title: article?.title ?? "", saved: article?.id ?? null, edit }, where, pane);
  }

  function openReader(id: number, focus?: Omit<Focus, "seq">, where: Where = "active", pane?: Id) {
    openDocument({ kind: "reader", articleId: id, focus }, where, pane);
  }

  /** Opens in the view the focused document uses (Reader by default). */
  function openArticle(a: ArticleRow, where: Where = "active") {
    if (cur?.kind === "page") {
      openPage(pageUrl(a), undefined, a, where);
    } else {
      openReader(a.id, undefined, where);
    }
  }

  const openContext = (c: VocabContext) => {
    if (c.article_id != null) {
      openReader(c.article_id, c.block_id == null ? undefined : { block: c.block_id, label: t("vocabCard.sourceLabel"), terms: [], tone: "cite" });
    } else if (c.url) {
      openPage(c.url, c.sentence);
    }
  };

  // ---- cursor: j / k move it through the list (or the search hits) without opening; Enter opens it.
  /** After the cursor moves: keep it in view, and keep DOM focus on it while the list pane has focus. */
  function revealCursor() {
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(".row.cur, .hit.cur");
      el?.scrollIntoView({ block: "nearest" });
      if (el && paneOf(document.activeElement)?.dataset.pane === "list") {
        el.focus({ preventScroll: true });
      }
    });
  }

  /** `d` articles from `id` in the list's order, stopping at its ends; without `id` in the list, down starts above the first and up below the last. */
  function articleFrom(id: number | null, d: number) {
    const i = order.findIndex((a) => a.id === id);
    return order[clampIndex((i < 0 ? (d > 0 ? -1 : order.length) : i) + d, order.length)];
  }

  function moveCursor(d: number) {
    if (search) {
      if (flatHits.length) {
        setHitSel(clampIndex(hitSel + d, flatHits.length));
      }
    } else {
      const next = articleFrom(drawerStore.getState().cursor ?? selectedId, d);
      if (next) {
        setCursor(next.id);
      }
    }
    revealCursor();
  }

  /** How many rows `share` of the list's height holds: half for `d` and `u`, all of it for Ctrl+F and Ctrl+B. */
  function listRows(share: number) {
    const row = document.querySelector<HTMLElement>(".row, .hit");
    const pane = paneOf(row);
    return row && pane ? Math.max(1, Math.floor((pane.clientHeight / row.offsetHeight) * share)) : 1;
  }

  function openCursor(asPage: boolean) {
    leaveOverlay();
    if (search) {
      return flatHits[hitSel] && openHit(flatHits[hitSel], asPage);
    }
    const curCursor = drawerStore.getState().cursor;
    const a = curCursor == null ? undefined : articleById.get(curCursor);
    if (a && asPage) {
      openPage(pageUrl(a), undefined, a);
    } else if (a) {
      openArticle(a);
    }
  }

  /** Chat citation: the cited block in the Reader; the page when the article is no longer in the library. */
  function openCitation(c: Citation, newTab = false, pane?: Id) {
    const where: Where = newTab ? "behind" : "active";
    if (articleById.has(c.article_id)) {
      openReader(c.article_id, { block: c.block_id, label: t("app.citation", { n: c.n }), terms: [], tone: "cite" }, where, pane);
    } else if (c.url) {
      openPage(c.url, c.text, undefined, where, pane);
    } else {
      setError(t("app.citationDeleted"));
    }
  }

  // ---- article actions ----------------------------------------------------------------------
  /** False when the task failed; the banner then says why. */
  function act(task: () => Promise<unknown>): Promise<boolean> {
    return task().then(
      () => true,
      (e: unknown) => {
        fail(e);
        return false;
      },
    );
  }
  const refreshOpenPages = () =>
    Promise.all(
      allTabs(layoutRef.current)
        .filter((t): t is PageTab => t.kind === "page")
        .map((t) => refreshSaved(t.id, t.url)),
    );
  // Opening an article reads it; wait for fresh read_status rather than a stale cached view from a closed tab.
  const selectedFreshRow =
    selectedId == null ? null : (articleById.get(selectedId) ?? (!staleViews.has(selectedId) ? (views.get(selectedId)?.article ?? null) : null));
  const selectedFreshStatus = selectedFreshRow?.read_status ?? null;
  const markState = useRef<{ selected: number | null; checked: number | null }>({ selected: null, checked: null });
  const markRead = useEffectEvent((id: number, readStatus: string) => {
    if (readStatus === "unread") {
      void act(() => commitMutation(api.setRead(id, true)));
    }
  });
  useEffect(() => {
    if (markState.current.selected !== selectedId) {
      markState.current = { selected: selectedId, checked: null };
    }
    if (selectedId == null || selectedFreshStatus == null || markState.current.checked === selectedId) {
      return;
    }
    markState.current.checked = selectedId;
    markRead(selectedId, selectedFreshStatus);
  }, [selectedId, selectedFreshStatus]);
  const toggleFavorite = (a: ArticleRow) => act(() => commitMutation(api.setFavorite(a.id, !a.favorite)));
  const toggleRead = (a: ArticleRow) => act(() => commitMutation(api.setRead(a.id, a.read_status !== "read")));
  /** A bulk change from a context menu. */
  const actOn = (ids: number[], task: (id: number) => Promise<unknown>) => act(() => Promise.all(ids.map(task)));
  const copyUrl = (url: string) => void navigator.clipboard.writeText(url).catch(fail);
  /** 受信箱から整理: out of 届いたもの into the library or the archive (or back). */
  const moveKind = (ids: number[], kind: ArticleKind) => void actOn(ids, (id) => commitMutation(api.setArticleKind(id, kind)));
  /** A hit in the user's own writing: its article, else the desk or concept it belongs to. */
  function openDoc(d: UserDocHit) {
    leaveOverlay();
    if (d.article_id != null) {
      openReader(d.article_id);
    } else if (d.workbench_id != null) {
      exitSearch();
      setScope({ kind: "group", id: d.workbench_id });
    } else {
      openView({ kind: "knowledge", tab: "concepts", concept: d.title });
    }
  }
  /** A newer pad is not saved over: returning it brings it to the header, which asks which to keep. */
  async function savePad(desk: WorkbenchRow, body: string, revision: number) {
    return commitMutation(api.setWorkbenchPad(desk.id, body, revision));
  }

  /** What an article's context menu does; `from` is the row or tab it opened on. */
  const articleActions = (from: HTMLElement): ArticleActions => ({
    favorite: (ids, on) => void commands.execute("article.favorite", { kind: "articles", ids }, { on }),
    read: (ids, read) => void commands.execute("article.read", { kind: "articles", ids }, { read }),
    group: (ids) => void commands.execute("article.openGroupPicker", { kind: "articles", ids }, { from }),
    tags: (ids) => void commands.execute("article.openTagPicker", { kind: "articles", ids }, { from }),
    rename: (a) => void commands.execute("article.rename", { kind: "articles", ids: [a.id] }, { from }),
    relevance: (ids, score) => void commands.execute("article.setRelevance", { kind: "articles", ids }, { score }),
    openNew: (a) => void commands.execute("article.openNewTab", { kind: "articles", ids: [a.id] }),
    popOut: IS_MAIN ? (a) => void commands.execute("article.popOut", { kind: "articles", ids: [a.id] }) : undefined,
    page: (a) => void commands.execute("article.openPage", { kind: "articles", ids: [a.id] }),
    copyUrl: (a) => void commands.execute("article.copyUrl", { kind: "articles", ids: [a.id] }),
    copyRef: (a) => void commands.execute("article.copyRef", { kind: "articles", ids: [a.id] }),
    remove: (rows) => void commands.execute("article.delete", { kind: "articles", ids: rows.map((r) => r.id) }, { page: false }),
    kind: (ids, kind) => void commands.execute("article.setKind", { kind: "articles", ids }, { kind }),
  });
  const openRowMenu = (rows: ArticleRow[], from: HTMLElement) => setCtxItems(articleMenu(rows, articleActions(from), t));

  // ---- groups (G53) -------------------------------------------------------------------------
  async function createGroup(name: string) {
    return commitMutation(api.createGroup(name));
  }
  async function groupMembers(group: number, ids: number[], add: boolean) {
    await act(() => commitMutation(add ? api.groupAdd(group, ids) : api.groupRemove(group, ids)));
  }
  /** Rejects when the group stays, so Organize › Groups reports the failure rather than a deletion. */
  async function deleteGroup(id: number) {
    await commitMutation(api.deleteGroup(id));
    if (scope.kind === "group" && scope.id === id) {
      setScope({ kind: "all" });
    }
  }

  // ---- feed folders (H25) --------------------------------------------------------------------
  /** A feed or folder moved in the sidebar (H26): shown at once, then stored. */
  function reorderFeeds(order: FeedOrder) {
    queryClient.setQueryData<FeedRow[]>(feedKeys.list(), (cur) => (cur ? placeFeeds(cur, order) : cur));
    void act(() =>
      commitMutation(api.reorderFeeds(order.folder, order.ids)).catch((e: unknown) => {
        void queryClient.invalidateQueries({ queryKey: feedKeys.list() });
        throw e;
      }),
    );
  }
  function reorderFolders(ids: number[]) {
    queryClient.setQueryData<FolderRow[]>(feedKeys.folders(), (cur) => (cur ? ids.flatMap((id) => cur.filter((f) => f.id === id)) : cur));
    void act(() =>
      commitMutation(api.reorderFeedFolders(ids)).catch((e: unknown) => {
        void queryClient.invalidateQueries({ queryKey: feedKeys.folders() });
        throw e;
      }),
    );
  }
  async function removeFeed(id: number) {
    if ((await act(() => commitMutation(api.removeFeed(id)))) && scope.kind === "feed" && scope.id === id) {
      setScope({ kind: "all" });
    }
  }
  /** From the library in memory, as the nav counts the feed's unread: the dialog's count is the nav's.
   * The latest library, not this render's: the menu keeps the render it opened in. */
  function markFeedRead(f: FeedRow) {
    const ids = articlesRef.current.filter((a) => a.feed_id === f.id && a.read_status === "unread").map((a) => a.id);
    setMarking({ ids, desc: t("app.markFeedReadDesc", { title: feedName(f) }) });
  }
  async function deleteFolder(id: number) {
    if ((await act(() => commitMutation(api.deleteFeedFolder(id)))) && scope.kind === "folder" && scope.id === id) {
      setScope({ kind: "all" });
    }
  }

  async function deleteArticles(rows: ArticleRow[]) {
    setDeleting(null);
    const gone = new Set(rows.map((a) => a.id));
    await commitMutation(api.deleteArticles([...gone]))
      .then(() => {
        setLayout((l) => {
          const kept = closeWhere(l, (t) => t.kind === "reader" && gone.has(t.articleId));
          return allTabs(kept)
            .filter((t) => t.kind === "page" && t.saved != null && gone.has(t.saved))
            .reduce((acc, t) => update(acc, t.id, { saved: null }), kept);
        });
      })
      .catch(fail);
  }

  /** Saving a new page while a group's list is open puts it in that group too. */
  const saveGroup = IS_MAIN && scope.kind === "group" ? scope.id : null;
  async function savePage(t: PageTab, group: number | null) {
    setSaving(t.id);
    await commitMutation(api.savePage(t.key))
      .then((id) => (group == null ? undefined : commitMutation(api.groupAdd(group, [id]))))
      .then(() => {
        // The page may have moved within the document while it was being saved: look up where it is now.
        const now = tabById(layoutRef.current, t.id)?.tab;
        return now?.kind === "page" ? refreshSaved(now.id, now.url) : undefined;
      })
      .catch(fail);
    setSaving(null);
  }

  function nudgeRatio(delta: number) {
    if (cur?.kind === "page") {
      setPageLang({ mode: "mixed", percent: Math.max(0, Math.min(100, pageLang.percent + delta)) });
    } else if (cur?.kind === "reader") {
      setReaderLang(cur.id, { mode: "mixed", percent: Math.max(0, Math.min(100, readerLangOf(cur).percent + delta)) });
      translateOnPick(curView, "mixed");
    }
  }

  /** Picking 混在 / 訳文 on an article nobody has translated yet starts its translation (setting, default on). */
  function translateOnPick(v: ArticleView | undefined, m: LanguageMode) {
    if (
      v &&
      !v.article.translate_manual &&
      translateOnSwitch() &&
      autoTranslates(
        m,
        v.blocks,
        v.jobs.find((j) => j.type === "translate"),
      )
    ) {
      void act(() => commitMutation(api.translateArticle(v.article.id)));
    }
  }

  /**
   * Shows a conversation tab: this window's first, asked over `key` with `quote` in its input, or a new one, beside the
   * document open now so both stay in view. `fresh`: always a new conversation.
   */
  function openChat(key?: string, quote?: string, fresh = false) {
    setLayout((l) => {
      const have = fresh ? undefined : allTabs(l).find((t) => t.kind === "research");
      if (have) {
        const asked = key ? askTab(l, have.id, { scopeKey: key, quote }) : l;
        return activate(unzoom(asked), have.id);
      }
      return openTool(unzoom(l), { kind: "research", scopeKey: key, quote }, fresh ? undefined : "row");
    });
  }

  function setLang(m: LanguageMode, p?: number) {
    if (cur?.kind === "page") {
      setPageLang({ mode: m, percent: p ?? pageLang.percent });
    } else if (cur?.kind === "reader") {
      setReaderLang(cur.id, { mode: m, percent: p ?? readerLangOf(cur).percent });
      translateOnPick(curView, m);
    }
  }

  const importMarkdown = () => openView({ kind: "import", tab: "markdown" });
  const importPdf = () => openView({ kind: "import", tab: "pdf" });

  /** Right-click (or the menu key) on a tab: its article's menu, or for an unsaved page what applies to a URL. */
  function tabMenu(e: React.MouseEvent) {
    const el = (e.target as Element).closest<HTMLElement>("[role='tab'][data-tab]");
    const hit = el && tabById(layout, Number(el.dataset.tab));
    // Not a tab of this window's layout: no menu at all.
    if (!el || !hit) {
      return e.preventDefault();
    }
    const tab = hit.tab;
    const a = tab.kind === "reader" ? (views.get(tab.articleId)?.article ?? articleById.get(tab.articleId)) : tab.kind === "page" ? savedOf(tab) : null;
    const again =
      tab.kind === "page"
        ? () => openPage(tab.url, undefined, a ?? undefined, "new", hit.pane.id)
        : tab.kind === "reader"
          ? () => openReader(tab.articleId, undefined, "new", hit.pane.id)
          : tab.kind === "research"
            ? () => openChat(undefined, undefined, true)
            : undefined;
    /** The tab into a pane of its own on that side; a pane's only tab leaves an empty pane beside it instead. */
    const splitTo = (dir: Dir) => () =>
      setLayout((l) => (hit.pane.tabs.length > 1 ? dropOn(l, tab.id, hit.pane.id, dir === "row" ? "right" : "bottom") : split(l, hit.pane.id, dir)));
    const placing: (MenuItem | string)[] = [
      "-",
      { label: windowAction.label, onSelect: () => commands.execute("tab.popOut", { kind: "tab", tabId: tab.id }) },
      { label: t("tabStrip.splitRight"), onSelect: splitTo("row") },
      { label: t("tabStrip.splitDown"), onSelect: splitTo("column") },
      { label: t("common.close"), onSelect: () => commands.execute("tab.close", { kind: "tab", tabId: tab.id }) },
    ];
    const own: (MenuItem | string)[] = a
      ? articleMenu([a], { ...articleActions(el), openNew: again ?? articleActions(el).openNew, popOut: undefined }, t)
      : [
          ...(again ? [{ label: t("articleMenu.openNewTab"), onSelect: again }] : []),
          ...(tab.kind === "page" ? [{ label: t("articleMenu.copyUrl"), onSelect: () => copyUrl(tab.url) }] : []),
        ];
    const items = own.length ? [...own, ...placing] : placing.slice(1);
    setCtxItems(items);
  }

  // ---- windows (G52) ------------------------------------------------------------------------
  const transferDedup = useRef(createTransferDedup());
  const pendingTransferAcks = useRef<{ transferId: string; from: string }[]>([]);
  const [ackTick, setAckTick] = useState(0);
  useEffect(() => {
    if (ackTick === 0 || pendingTransferAcks.current.length === 0) {
      return;
    }
    const acks = pendingTransferAcks.current.splice(0);
    for (const ack of acks) {
      fireAndForget(ackTransfer(ack.from, { transferId: ack.transferId, ok: true }));
    }
  }, [ackTick]);

  /** What another window asked this one to do (only `open` reaches a document window); it comes to the front for it. */
  function onRequest(r: MainRequest) {
    if (!IS_MAIN && r.kind !== "open") {
      return;
    }
    switch (r.kind) {
      case "open": {
        const parsed: TabTransfer[] = [];
        for (const raw of r.docs) {
          const valid = parseTransfer(raw);
          if (!valid) {
            if (r.transferId && r.from) {
              fireAndForget(ackTransfer(r.from, { transferId: r.transferId, ok: false }));
            }
            return;
          }
          parsed.push(valid);
        }
        if (r.transferId && !transferDedup.current.accept(r.transferId)) {
          if (r.from) {
            fireAndForget(ackTransfer(r.from, { transferId: r.transferId, ok: true }));
          }
          return;
        }
        if (r.transferId && r.from) {
          pendingTransferAcks.current.push({ transferId: r.transferId, from: r.from });
          setAckTick((n) => n + 1);
        }
        const keys = parsed.map(() => newKey());
        setLayout((l) => parsed.reduce((acc, d, i) => open(acc, docFromTransfer(d), "new", r.at?.pane, r.at && r.at.index + i, () => keys[i]!), l));
        break;
      }
      case "docsWanted":
        chat.resend();
        return;
      case "openDocs":
        chat.docWindowOpen(r.label, r.docs);
        return;
      case "pageLang":
        void emit("page-lang", pageLang);
        return;
      case "scope":
        setScope(r.scope);
        break;
      case "facets":
        setFacets(r.facets);
        break;
      case "search":
        if (r.query) {
          runSearch(r.query);
        } else {
          enterSearch();
        }
        break;
    }
    fireAndForget(getCurrentWindow().setFocus());
  }
  const onMainRequest = useEffectEvent(onRequest);
  const onStartError = useEffectEvent(fail);
  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- `listen` resolves to the unlisten, which the cleanup calls
  useEffect(() => {
    const sub = getCurrentWindow().listen<MainRequest>(MAIN_REQUEST, (e) => onMainRequest(e.payload));
    // The pop-outs that were open last time come back.
    if (IS_MAIN) {
      for (const label of openWindows(storageKeys())) {
        windows.open(label).catch(onStartError);
      }
    } else {
      fireAndForget(windows.ready());
      if (HOST.kind === "doc") {
        const handoff = consumeWindowHandoff(HOST.label);
        if (handoff?.transferId && handoff.from) {
          fireAndForget(ackTransfer(handoff.from, { transferId: handoff.transferId, ok: true }));
        }
      }
    }
    return () => void sub.then((f) => f());
  }, []);

  const whereFromPalette = (newTab?: boolean): Where => (newTab ? "new" : "active");
  const paletteActions: PaletteActions = {
    scope: setScope,
    facets: (f) => {
      if (!IS_MAIN) {
        return void toMain({ kind: "facets", facets: f });
      }
      setFacets(f);
      setLayout(unzoom);
    },
    open: (a, t) => openReader(a.id, undefined, whereFromPalette(t)),
    page: (url, t) => openPage(url, undefined, undefined, whereFromPalette(t)),
    tab: (id) => setLayout((l) => activate(l, id)),
    index: (url, group) => {
      const where = whereFromPalette();
      setIndexing((n) => n + 1);
      void act(async () => {
        const id = await commitMutation(api.saveUrl(url));
        if (group != null) {
          await commitMutation(api.groupAdd(group, [id]));
        }
        void refreshOpenPages();
        openReader(id, undefined, where);
      }).then(() => setIndexing((n) => Math.max(0, n - 1)));
    },
    discover: (url) => openView({ kind: "feeds", initialUrl: url }),
    search: (q) => runSearch(q),
    view: (kind) => openView(kind === "knowledge" ? { kind, tab: "vocab" } : { kind }),
    desks: IS_MAIN ? desks.filter((d) => d.id !== bench.active).map((d) => ({ name: deskName(d), run: () => bench.switchTo(d.id) })) : [],
    settings: (section, block) => openView({ kind: "settings", section, block }),
    importMarkdown,
    importPdf,
    chat: openChat,
    lang: setLang,
    translate: current ? () => void commands.execute("article.translate") : null,
    addToGroup: cur?.kind === "reader" ? () => void commands.execute("article.openGroupPicker", undefined, { tabId: cur.id }) : null,
  };

  // ---- in-app history (H4) ------------------------------------------------------------------
  // Every change of scope or of the focused tab's document or view is a visit; back / forward restore one.
  const place: Place = { scope, doc: cur && placeDoc(cur) };
  const history = useHistory(
    place,
    (p) => {
      setScopeState(p.scope);
      setFacets(facetsOf(p.scope));
      const doc = p.doc;
      // Back to the tab that showed it if it still does, else the document opens in the focused tab.
      if (doc) {
        const d = doc.doc;
        const key = d.kind === "page" && !d.key ? newKey() : undefined;
        setLayout((l) => {
          const hit = tabById(l, doc.tab);
          if (hit && placeDoc(hit.tab).key === doc.key) {
            return activate(l, doc.tab);
          }
          return d.kind === "reader" || d.kind === "page" ? open(l, d, "active", l.focused, undefined, key ? () => key : undefined) : openTool(l, d);
        });
      }
    },
    true,
    bench.active,
  );

  // ---- keyboard -----------------------------------------------------------------------------
  const paneFocus = usePaneFocus(layout, setLayout);
  const keySeq = useKeySeq();

  const step = (d: number) => {
    const nav = paneOf(document.activeElement);
    if (nav?.dataset.pane === "nav") {
      stepNav(nav, d);
      paneFocus.setKbPane("nav");
    } else {
      moveCursor(d);
    }
  };

  /** The pane whose document the keys are in. */
  const docPane = () => document.querySelector(".dpane.focused");
  const askAbout = (quote: string) => openChat(current ? "article" : "all", quote);
  const docNav = useDocNav({
    root: () => {
      const pane = docPane();
      // The article alone: the stickies in the same scroller are not its text.
      return pane?.querySelector(".doc-scroll > .reader") ?? pane;
    },
    scroller: () => {
      const pane = docPane();
      return pane && (pane.querySelector(".doc-scroll") ?? scrollerIn(pane));
    },
    findLabel: () => t("keys.docFind"),
    saveWord,
    ask: askAbout,
    history: (d) => history.step(d),
    print: () => {
      // What the print styles leave of anything but the focused Reader is a blank sheet.
      if (cur?.kind === "reader") {
        window.print();
      }
    },
  });
  const onPageAsk = useEffectEvent((tab: string, quote: string) => {
    // A page on screen can call this by itself, and the quote takes the keyboard and writes in the draft: only the page the user is in may.
    if (document.hasFocus() || cur?.kind !== "page" || cur.key !== tab) {
      return;
    }
    void focusApp();
    askAbout(quote);
  });
  useEffect(() => {
    const sub = listen<{ tab: string; quote: string }>("browser-ask", (e) => onPageAsk(e.payload.tab, e.payload.quote));
    return () => void sub.then((f) => f());
  }, []);

  const pageOfKeys = () => (cur?.kind === "page" ? cur : null);
  /** Runs in the document the keys are in. A page runs it itself; the key reached the app only because the app held the keyboard, which goes back. */
  const docAction = (id: DocActionId) => (count: number) => {
    const page = pageOfKeys();
    if (page) {
      browser.runDoc(page.key, id, count).catch(fail);
      paneFocus.focusPage(page.key);
    } else {
      docNav.run(id, count);
    }
  };

  const stepArticle = (d: number, tabId?: Id) => {
    const hit = tabId != null ? tabById(workspaceStore.getState().layout, tabId) : null;
    const tab = hit ? hit.tab : cur;
    const fromId = tab?.kind === "reader" ? tab.articleId : tab?.kind === "page" ? tab.saved : tabId != null ? null : selectedId;
    // A page that is no article has no place in the list to step from.
    if (tab?.kind === "page" && fromId === null) {
      return;
    }
    const a = articleFrom(fromId, d);
    if (a && a.id !== fromId) {
      if (tab?.kind === "page") {
        openPage(pageUrl(a), undefined, a, "active", hit?.pane.id);
      } else {
        openReader(a.id, undefined, "active", hit?.pane.id);
      }
    }
  };

  const growPane = (side: Side) => () => {
    const pane = paneFocus.keyPane()?.dataset.pane;
    if (pane !== "nav" && pane !== "list") {
      return setLayout((l) => grow(l, side, GROW_SHARE));
    }
    // A side pane has only a width.
    if (side === "up" || side === "down") {
      return;
    }
    const wider = side === "right";
    setWidth("drawer", clampWidth("drawer", widths.drawer + (wider ? GROW_PX : -GROW_PX)));
  };

  const articleTargetFor = (tabId?: Id) => {
    if (tabId == null) {
      return undefined;
    }
    const tab = tabById(workspaceStore.getState().layout, tabId)?.tab;
    const id = tab?.kind === "reader" ? tab.articleId : tab?.kind === "page" ? tab.saved : null;
    return id != null ? ({ kind: "articles", ids: [id] } as const) : null;
  };

  const none = () => {};

  const actions: ActionHandlers = {
    palette: () => setPalette((p) => (p == null ? { initial: "" } : null)),
    command: () => setPalette((p) => p ?? { initial: ">" }),
    keyHelp: () => setKeyHelp(true),
    // The prefix twice reaches the app only from a page whose keyboard the hint took: the action does the key's default there.
    // shortcut: only Ctrl+A's default (select all) is one the app can do for a page, so another prefix is dropped there; upgrade when the backend can send a key to a page.
    sendPrefix: (n) => {
      if (getPrefix() === DEFAULT_PREFIX) {
        docAction("selectAll")(n);
      }
    },
    search: enterSearch,
    drawer: () => setDrawerOpen((o) => !o),
    drawerUp: () => {
      if (level !== "root") {
        drawerUp();
      }
    },
    drawerIn: () => {
      const el = document.activeElement;
      if (el instanceof HTMLElement && el.matches("[data-pane='nav'] .ni")) {
        el.click();
        requestAnimationFrame(() => {
          const list = document.querySelector<HTMLElement>(".drawer [data-pane='list']");
          if (list) {
            focusPane(list);
          }
        });
      }
    },
    next: (n) => step(n),
    prev: (n) => step(-n),
    listFirst: () => step(-Infinity),
    listLast: () => step(Infinity),
    listHalfDown: (n) => step(n * listRows(1 / 2)),
    listHalfUp: (n) => step(-n * listRows(1 / 2)),
    listPageDown: (n) => step(n * listRows(1)),
    listPageUp: (n) => step(-n * listRows(1)),
    open: () => openCursor(false),
    openPage: () => openCursor(true),
    scrollDown: docAction("scrollDown"),
    scrollUp: docAction("scrollUp"),
    scrollLeft: docAction("scrollLeft"),
    scrollRight: docAction("scrollRight"),
    halfDown: docAction("halfDown"),
    halfUp: docAction("halfUp"),
    pageDown: docAction("pageDown"),
    pageUp: docAction("pageUp"),
    docTop: docAction("docTop"),
    docBottom: docAction("docBottom"),
    nextArticle: (n, _seq, tabId) => stepArticle(n, tabId),
    prevArticle: (n, _seq, tabId) => stepArticle(-n, tabId),
    favorite: (_n, _seq, tabId) => {
      const target = articleTargetFor(tabId);
      if (target !== null) {
        commands.execute("article.favorite", target);
      }
    },
    read: (_n, _seq, tabId) => {
      const target = articleTargetFor(tabId);
      if (target !== null) {
        commands.execute("article.read", target);
      }
    },
    focus: (_n, _seq, tabId) => {
      if (commands.execute("tab.toggleFocusMode", tabId != null ? { kind: "tab", tabId } : undefined)) {
        // What the zoom hides cannot keep the keyboard.
        paneFocus.enterDoc(workspaceStore.getState().layout.focused);
        return;
      }
      // Keyboard zoom works on an empty focused pane too (e.g. right after splitting).
      if (tabId == null) {
        workspaceStore.getState().setLayout((l) => toggleZoom(l));
        paneFocus.enterDoc(workspaceStore.getState().layout.focused);
      }
    },
    view: (_n, _seq, tabId) => void commands.execute("tab.toggleView", tabId != null ? { kind: "tab", tabId } : undefined),
    summary: (_n, _seq, tabId) => void commands.execute("tab.toggleSummary", tabId != null ? { kind: "tab", tabId } : undefined),
    less: () => nudgeRatio(-10),
    more: () => nudgeRatio(10),
    escape: () => {
      const view = activeTab(focusedPane(layout));
      const list = document.querySelector<HTMLElement>("[data-pane='list']");
      // In a view other than a conversation (whose input takes Esc), as 「ライブラリに戻る」 did: the keyboard goes back to the list.
      if (overlay && !search) {
        setDrawerOpen(false);
      } else if (view && view.kind !== "reader" && view.kind !== "page" && view.kind !== "research" && level !== "items" && !search) {
        // From the drawer's upper level the same Esc goes back to the list it was showing, which no pick changed.
        setLevel("items");
      } else if (view && view.kind !== "reader" && view.kind !== "page" && view.kind !== "research" && list && paneFocus.keyPane() !== list) {
        // Not enterPane: that puts a cursor on a row and scrolls the list away from where it was left.
        (document.activeElement as HTMLElement | null)?.blur();
        paneFocus.setLastPane(list);
        paneFocus.setKbPane("list");
      } else if (search) {
        exitSearch();
      } else {
        setFacets((f) => (activeDims(f).length ? NO_FACETS : f));
      }
    },
    // As the tab strip's ＋, in the focused pane.
    newTab: () => openPage(homeOf(getEngine()), undefined, undefined, "new", undefined, true),
    closeTab: (_n, _seq, tabId) => void commands.execute("tab.close", tabId != null ? { kind: "tab", tabId } : undefined),
    nextTab: () => setLayout((l) => cycle(l, 1)),
    prevTab: () => setLayout((l) => cycle(l, -1)),
    tabByNumber: (_, sequence) =>
      setLayout((l) => {
        const t = focusedPane(l).tabs[(Number(sequence.slice(-1)) + 9) % 10];
        return t ? activate(l, t.id) : l;
      }),
    tabList: () => setPalette({ initial: "t:" }),
    switchWorkbench: () => setDeskMenu(IS_MAIN),
    splitRight: () => setLayout((l) => split(l, l.focused, "row")),
    splitDown: () => setLayout((l) => split(l, l.focused, "column")),
    closePane: () => setLayout((l) => closePane(l, l.focused)),
    paneLast: () => {
      if (layout.previous != null) {
        paneFocus.enterDoc(layout.previous);
      }
    },
    paneNumbers: () => setPaneNumbers(true),
    paneGrowLeft: growPane("left"),
    paneGrowRight: growPane("right"),
    paneGrowUp: growPane("up"),
    paneGrowDown: growPane("down"),
    paneSwapPrev: () => setLayout((l) => swap(l, -1)),
    paneSwapNext: () => setLayout((l) => swap(l, 1)),
    paneEven: () => setLayout(even),
    saveWord: (_n, _seq, tabId) => void commands.execute("tab.saveWord", tabId != null ? { kind: "tab", tabId } : undefined),
    popOut: (_n, _seq, tabId) => void commands.execute("tab.popOut", tabId != null ? { kind: "tab", tabId } : undefined),
    back: () => history.step(-1),
    forward: () => history.step(1),
    fullscreen: () => fireAndForget(toggleFullscreen()),
    // The focused sidebar row moves itself (NavFolders); nowhere else has rows to move.
    moveUp: none,
    moveDown: none,
    docFind: docAction("docFind"),
    findNext: docAction("findNext"),
    findPrev: docAction("findPrev"),
    hints: docAction("hints"),
    hintsNew: docAction("hintsNew"),
    wordHints: docAction("wordHints"),
    visual: docAction("visual"),
    nextHeading: docAction("nextHeading"),
    prevHeading: docAction("prevHeading"),
    focusInput: docAction("focusInput"),
    docBack: docAction("docBack"),
    docForward: docAction("docForward"),
    copyUrl: (_n, _seq, tabId) => {
      const tab = tabId != null ? tabById(workspaceStore.getState().layout, tabId)?.tab : activeTab(focusedPane(workspaceStore.getState().layout));
      if (tab?.kind === "page") {
        // The clipboard refuses a window without the keyboard, and a page has it: it comes here for a moment.
        const back = () => paneFocus.focusPage(tab.key);
        void focusApp().then(() => navigator.clipboard.writeText(tab.url).catch(fail).finally(back));
      } else {
        const target = articleTargetFor(tabId);
        if (target !== null) {
          commands.execute("article.copyUrl", target);
        }
      }
    },
    print: docAction("print"),
  };
  const shortcuts = useShortcuts({ actions, keySeq, layout, setLayout, focus: paneFocus, docKeys: docNav.onKey, drawer: drawerOpen, searching: !!search });

  // Register live command target resolver and execution handlers (design-review §44 D5).
  const cmdCtx = useLatest({
    articleOf,
    current,
    views,
    act,
    actOn,
    commitMutation,
    toggleFavorite,
    toggleRead,
    copyUrl,
    moveKind,
    openArticle,
    openPage,
    openReader,
    openChat,
    win,
    setDeleting,
    setGroupPick,
    setTagPick,
    setTitleEdit,
    setLastArticle,
  });
  useLayoutEffect(() => {
    const unsubResolver = commands.setResolver({
      resolveArticle: (id) => cmdCtx.current.articleOf(id),
      focusedArticle: () => {
        const tab = activeTab(focusedPane(workspaceStore.getState().layout));
        const id = tab?.kind === "reader" ? tab.articleId : tab?.kind === "page" ? tab.saved : null;
        return id != null ? (cmdCtx.current.articleOf(id) ?? null) : null;
      },
      resolveTab: (tabId) => {
        const hit = tabById(workspaceStore.getState().layout, tabId);
        return hit ? { tab: hit.tab, paneId: hit.pane.id } : null;
      },
      focusedTab: () => {
        const pane = focusedPane(workspaceStore.getState().layout);
        const tab = activeTab(pane);
        return tab ? { tab, paneId: pane.id } : null;
      },
    });
    const unsubHandlers = commands.register({
      "article.favorite": (rows, args) => {
        const c = cmdCtx.current;
        if (args?.on !== undefined) {
          const on = args.on;
          void c.actOn(
            rows.map((a) => a.id),
            (id) => c.commitMutation(api.setFavorite(id, on)),
          );
        } else {
          for (const a of rows) {
            void c.toggleFavorite(a);
          }
        }
      },
      "article.read": (rows, args) => {
        const c = cmdCtx.current;
        if (args?.read !== undefined) {
          const read = args.read;
          void c.actOn(
            rows.map((a) => a.id),
            (id) => c.commitMutation(api.setRead(id, read)),
          );
        } else {
          for (const a of rows) {
            void c.toggleRead(a);
          }
        }
      },
      "article.copyUrl": (rows) => {
        const first = rows[0];
        if (first) {
          cmdCtx.current.copyUrl(first.original_url);
        }
      },
      "article.copyRef": (rows) => {
        const first = rows[0];
        if (first) {
          cmdCtx.current.copyUrl(articleRef(first.id));
        }
      },
      "article.delete": (rows, args) => {
        cmdCtx.current.setDeleting({ articles: rows, page: !!args?.page });
      },
      "article.translate": (rows) => {
        const c = cmdCtx.current;
        void c.actOn(
          rows.map((a) => a.id),
          (id) => c.commitMutation(api.translateArticle(id)),
        );
      },
      "article.setKind": (rows, args) => {
        cmdCtx.current.moveKind(
          rows.map((a) => a.id),
          args.kind,
        );
      },
      "article.setRelevance": (rows, args) => {
        const c = cmdCtx.current;
        void c.actOn(
          rows.map((a) => a.id),
          (id) => c.commitMutation(api.setRelevance(id, args.score)),
        );
      },
      "article.openGroupPicker": (rows, args) => {
        if (args?.tabId != null) {
          tabHandles.reader(args.tabId)?.openGroupPicker();
        } else if (args?.from) {
          cmdCtx.current.setGroupPick({ el: args.from, ids: rows.map((a) => a.id) });
        }
      },
      "article.openTagPicker": (rows, args) => {
        cmdCtx.current.setTagPick({ el: args.from, ids: rows.map((a) => a.id) });
      },
      "article.rename": (rows, args) => {
        const first = rows[0];
        if (first) {
          cmdCtx.current.setTitleEdit({ el: args.from, article: first });
        }
      },
      "article.openPage": (rows, args) => {
        const first = rows[0];
        if (first) {
          cmdCtx.current.openPage(pageUrl(first), undefined, first, "active", args?.pane);
        }
      },
      "article.openNewTab": (rows) => {
        const first = rows[0];
        if (first) {
          cmdCtx.current.openArticle(first, "new");
        }
      },
      "article.popOut": (rows) => {
        const first = rows[0];
        if (IS_MAIN && first) {
          void cmdCtx.current.win.popOutDoc({ kind: "reader", articleId: first.id });
        }
      },
      "tab.toggleSummary": ({ tab }) => {
        if (tab.kind === "reader" || (tab.kind === "page" && tab.saved != null)) {
          companionStore.getState().toggleTab(tab.id, "summary", tab.companion);
        }
      },
      "tab.toggleFocusMode": ({ paneId }) => {
        workspaceStore.getState().setLayout((l) => toggleZoom(focusLayout(l, paneId)));
      },
      "tab.close": ({ tab }) => {
        workspaceStore.getState().setLayout((l) => close(l, tab.id));
      },
      "tab.popOut": ({ tab }) => {
        if (IS_MAIN) {
          void cmdCtx.current.win.popOutTab(tab.id);
        } else {
          cmdCtx.current.win.returnTab(tab.id);
        }
      },
      "tab.saveWord": ({ tab }) => {
        if (tab.kind === "reader") {
          tabHandles.reader(tab.id)?.saveWord();
        }
      },
      "tab.toggleView": ({ tab, paneId }) => {
        const c = cmdCtx.current;
        if (tab.kind === "reader") {
          const a = c.views.get(tab.articleId)?.article ?? c.articleOf(tab.articleId);
          if (a) {
            c.openPage(pageUrl(a), undefined, a, "active", paneId);
          }
        } else if (tab.kind === "page" && tab.saved != null) {
          c.openReader(tab.saved, undefined, "active", paneId);
        }
      },
      "tab.ask": ({ tab }, args) => {
        const c = cmdCtx.current;
        const targetId = tab.kind === "reader" ? tab.articleId : tab.kind === "page" ? tab.saved : null;
        const row = targetId != null ? c.articleOf(targetId) : undefined;
        if (!row) {
          c.openChat("all", args?.quote);
          return;
        }
        const focusedTab = activeTab(focusedPane(workspaceStore.getState().layout));
        const focusedId = focusedTab?.kind === "reader" ? focusedTab.articleId : focusedTab?.kind === "page" ? focusedTab.saved : null;
        if (focusedId === row.id) {
          c.openChat("article", args?.quote);
        } else {
          c.setLastArticle({ id: row.id, title: row.title ?? row.original_url });
          c.openChat(openKey(row.id), args?.quote);
        }
      },
    });
    return () => {
      unsubHandlers();
      unsubResolver();
    };
  }, [cmdCtx]);

  // The drawer closing takes the keyboard from the list it hid to the documents, so the next j or / reaches the article.
  const drawerWas = useRef(drawerOpen);
  const drawerClosed = useEffectEvent(() => {
    if (paneFocus.keyPane()?.dataset.pane !== "doc") {
      paneFocus.enterDoc(layout.focused);
    }
  });
  useEffect(() => {
    if (drawerWas.current && !drawerOpen) {
      drawerClosed();
    }
    drawerWas.current = drawerOpen;
  }, [drawerOpen]);
  useEffect(() => {
    if (layout.zoomed == null && drawerOpen) {
      tabHandles.flushDrawerSearchFocus();
    }
  }, [layout.zoomed, drawerOpen]);

  // What the focused pane comes to show takes the keyboard, so the keys go on working: a tab, a split, `J`, an overlay closing.
  const overlaid = palette != null || keyHelp || paneNumbers;
  const shownDoc = cur?.kind === "page" ? cur.key : curView?.article.id;
  const followDoc = useEffectEvent((pane: number, shown: typeof shownDoc) => paneFocus.followDoc(pane, shown));
  useEffect(() => {
    if (!overlaid) {
      followDoc(layout.focused, shownDoc);
    }
  }, [layout.focused, shownDoc, overlaid]);

  // ---- render ---------------------------------------------------------------------------------
  const title = scopeLabel(scope, articles, groupRows, t, folders, feeds);
  const translatingLabel = (id: number) => {
    const p = translations.get(id);
    return p && (p.running ? t("app.translating", { length: p.done, length2: p.total }) : t("reader.waiting"));
  };
  const docHits = search && cur?.kind === "reader" ? flatHits.filter((h) => h.article_id === cur.articleId) : [];
  const readerMatchCount = cur?.kind === "reader" ? docHits.length : 0;
  const readerMatchIndex = readerMatchCount > 0 && cur?.kind === "reader" ? docHits.findIndex((h) => h.block_id === cur.focus?.block) : -1;
  const stepReaderMatch = (d: 1 | -1) => {
    if (cur?.kind !== "reader" || docHits.length === 0) {
      return;
    }
    const at = docHits.findIndex((h) => h.block_id === cur.focus?.block);
    const h = docHits[Math.max(0, Math.min(docHits.length - 1, at + d))];
    if (!h) {
      return;
    }
    setHitSel(flatHits.indexOf(h));
    openHit(h);
  };
  /** The view the focused tab shows, for the rail to mark. */
  const shownView: ToolKind | null = cur && cur.kind !== "reader" && cur.kind !== "page" ? cur.kind : null;
  const adds: AddActions = {
    paste: openPalette,
    feeds: () => openView({ kind: "feeds" }),
    bulk: () => openView({ kind: "import", tab: "urls" }),
    markdown: importMarkdown,
    pdf: importPdf,
  };
  /** The workbench the list shows (the scratch desk too, which is no group). */
  const desk = scope.kind === "group" ? desks.find((d) => d.id === scope.id) : undefined;
  const listTitle = desk?.is_scratch ? t("drawer.scratch") : title;
  const railEntry: RailEntry | null = search
    ? null
    : level === "sites"
      ? "sites"
      : level === "root"
        ? "desks"
        : scope.kind === "kind" && scope.article_kind === "feed_inbox"
          ? "inbox"
          : scope.kind === "kind" && scope.article_kind === "library"
            ? "library"
            : null;
  function onRail(e: RailEntry) {
    if (drawerOpen && railEntry === e) {
      setDrawerOpen(false);
      return;
    }
    exitSearch();
    if (e === "sites") {
      return showSite(null);
    }
    if (e === "desks") {
      showDrawer("root");
      // The drawer's list alone: scrollIntoView would also scroll the app's overflow-hidden ancestors when the list cannot bring it to its top.
      return requestAnimationFrame(() => {
        const el = document.getElementById("drawer-desks");
        const nav = el?.closest(".nav");
        if (el && nav) {
          nav.scrollTop += el.getBoundingClientRect().top - nav.getBoundingClientRect().top;
        }
      });
    }
    setScope({ kind: "kind", article_kind: e === "inbox" ? "feed_inbox" : "library" });
  }
  /** Up to the lists to pick, with the keyboard on the one picked. */
  function drawerUp() {
    setLevel("root");
    requestAnimationFrame(() => {
      const nav = document.querySelector<HTMLElement>(".drawer [data-pane='nav']");
      if (nav && (paneOf(document.activeElement) || document.activeElement === document.body)) {
        focusPane(nav);
      }
    });
  }
  const pathSite = cur?.kind === "page" ? studySiteOf(sites, cur.url) : null;
  const pathView = cur?.kind === "reader" ? views.get(cur.articleId) : undefined;
  const pathOf: PathOf =
    cur?.kind === "page" && pathSite
      ? { kind: "site", site: pathSite, url: cur.url, pages: articles.filter((a) => a.study_site_id === pathSite.id) }
      : pathView
        ? { kind: "article", view: pathView }
        : null;
  const drawerBody = !drawerOpen ? null : search ? (
    <SearchPane
      initial={search.query}
      semanticError={search.result ? search.result.semantic_error : undefined}
      docs={searchDocs}
      onDoc={openDoc}
      busy={search.busy}
      kind={searchKind}
      onKind={setSearchKind}
      hits={hitGroups}
      sel={hitSel}
      onSel={setHitSel}
      open={cur?.kind === "reader" && cur.focus?.tone === "hit" ? { id: cur.articleId, block: cur.focus.block } : null}
      onSearch={(q) => runSearch(q)}
      onOpen={openHit}
      onExit={exitSearch}
      scope={scope}
      onScope={setScope}
      filters={searchGroups}
      importantMin={importantMin}
      facets={facets}
      onFacets={setFacets}
      scoped={scoped}
      all={articles}
      groups={groupRows}
      articleById={articleById}
      recent={recent}
    />
  ) : pathShown ? (
    <PathView
      path={pathOf}
      onOpenUrl={(url) => {
        leaveOverlay();
        openPage(url);
      }}
      onBlock={(article, block) => {
        leaveOverlay();
        openReader(article, { block, label: t("drawer.path"), terms: [], tone: "cite" });
      }}
    />
  ) : level === "root" ? (
    <DrawerRoot
      scope={scope}
      counts={counts}
      feeds={feeds}
      folders={folders}
      groups={groupRows}
      desks={desks}
      sites={sites}
      onScope={setScope}
      onSite={showSite}
      onManageFeeds={() => openView({ kind: "feeds" })}
      onOrganize={(group) => openView({ kind: "organize", describing: group ?? null })}
      onCreateGroup={(name) =>
        createGroup(name)
          .then((id) => setScope({ kind: "group", id }))
          .catch(fail)
      }
      onRenameGroup={(id, name) => act(() => commitMutation(api.renameGroup(id, name)))}
      onDeleteGroup={(id) => void deleteGroup(id).catch(fail)}
      onRenameFolder={(id, name) => act(() => commitMutation(api.renameFeedFolder(id, name)))}
      onDeleteFolder={deleteFolder}
      onRenameFeed={(id, name) => act(() => commitMutation(api.renameFeed(id, name)))}
      onRemoveFeed={removeFeed}
      onMarkFeedRead={markFeedRead}
      onReorderFeeds={reorderFeeds}
      onReorderFolders={reorderFolders}
      onMenu={setCtxItems}
      onCopy={copyUrl}
    />
  ) : level === "sites" ? (
    <StudySites
      key={String(siteFocus)}
      sites={sites}
      focus={siteFocus}
      onUp={drawerUp}
      onScope={setScope}
      onOpenUrl={(url) => {
        leaveOverlay();
        openPage(url);
      }}
      onCreate={(name, prefix) => commitMutation(api.createStudySite(name, prefix, NEW_SITE_PROFILE)).then(() => {})}
      onUpdate={(id, update) => commitMutation(api.updateStudySite(id, update)).then(() => {})}
      onDelete={(id) => {
        if (siteFocus === id) {
          drawerUp();
        }
        void commitMutation(api.deleteStudySite(id)).catch(fail);
      }}
    />
  ) : (
    <ListPane
      title={listTitle}
      listKey={listView}
      count={shown.length}
      total={scoped.length}
      facets={facets}
      onFacets={setFacets}
      scoped={scoped}
      all={articles}
      groups={groups}
      groupRows={groupRows}
      sort={sort}
      onSort={setSort}
      group={group}
      onGroup={setGroup}
      selectedId={selectedId}
      cursorStore={drawerStore}
      onCursor={setCursor}
      translating={translatingLabel}
      onOpen={(a, newTab) => {
        leaveOverlay();
        openArticle(a, newTab ? "behind" : "active");
      }}
      onGroupMembers={groupMembers}
      onCreateGroup={createGroup}
      onRowMenu={openRowMenu}
      onDelete={(rows) => setDeleting({ articles: rows, page: false })}
      onUp={drawerUp}
      onKind={moveKind}
      desk={desk}
      activeDesk={bench.active}
      onSwitchDesk={IS_MAIN ? bench.switchTo : undefined}
      onOpenPad={openPad}
      onDescribe={(id) => openView({ kind: "organize", describing: id })}
      onSavePad={savePad}
      importantMin={importantMin}
      onRescore={relevance?.has_profile ? (ids) => commitMutation(api.rescoreRelevance(ids)) : undefined}
      noProfile={relevance != null && !relevance.has_profile}
      loaded={loaded}
      onMarkRead={() =>
        setMarking({ ids: shown.filter((a) => a.read_status === "unread").map((a) => a.id), desc: t("app.markReadDesc", { title: listTitle }) })
      }
    />
  );
  const shell = IS_MAIN && (
    <>
      <IconRail
        drawerOpen={drawerOpen}
        pinned={pinned}
        entry={railEntry}
        view={shownView}
        inboxBadge={counts.inboxBadge}
        jobFailures={jobFailures}
        add={adds}
        onToggle={() => setDrawerOpen((o) => !o)}
        onEntry={onRail}
        onView={(kind) => openView({ kind })}
        onChat={() => openChat()}
        onRetryJobs={() => void api.retryFailedJobs(null).then(loadJobs).catch(fail)}
      />
      {drawerOpen && (
        <ListDrawer
          overlay={overlay}
          pinned={pinned}
          onPin={() => setPinned(!pinned)}
          level={level}
          onUp={drawerUp}
          onClose={() => setDrawerOpen(false)}
          searching={!!search}
          query={search?.query ?? ""}
          onSearch={runSearch}
          onExitSearch={exitSearch}
          onStep={moveCursor}
          onOpenCursor={openCursor}
          path={pathShown}
          onPath={setPathShown}
        >
          {drawerBody}
        </ListDrawer>
      )}
      {drawerOpen && pinned && <Splitter pane="drawer" side="left" width={widths.drawer} onWidth={(w) => setWidth("drawer", w)} />}
    </>
  );

  const labelOf = (tab: Tab): TabLabel => {
    if (tab.kind === "page") {
      // A saved PDF's address is not a site: its icon is the article's.
      const article = isPdfPage(tab.url) && tab.saved != null ? (views.get(tab.saved)?.article ?? articleById.get(tab.saved)) : undefined;
      const domain = isPdfPage(tab.url) ? (article?.domain ?? "") : siteOf(tab.url);
      return { title: article?.title || tab.title || domain || tab.url, domain };
    }
    if (tab.kind === "reader") {
      const a = views.get(tab.articleId)?.article ?? articleById.get(tab.articleId);
      return { title: a?.title ?? a?.original_url ?? "…", domain: a?.domain ?? "", feed: a?.feed_id };
    }
    if (tab.kind === "pad") {
      const d = desks.find((d) => d.id === tab.workbenchId);
      return { title: d ? t("padView.title", { name: deskName(d) }) : t("deskHeader.pad"), domain: "", icon: VIEW_ICON.pad };
    }
    return { title: t(VIEW_LABEL[tab.kind]), domain: "", icon: VIEW_ICON[tab.kind] };
  };
  // A document window is named after its tab on the taskbar and in Alt+Tab.
  const windowTitle = HOST.kind === "doc" && cur ? labelOf(cur).title : "";
  useEffect(() => {
    if (HOST.kind === "doc") {
      fireAndForget(getCurrentWindow().setTitle(windowTitle ? `${windowTitle} - Lattice` : "Lattice"));
    }
  }, [windowTitle]);

  const hasChatTab = allTabs(layout).some((tab) => tab.kind === "research");
  const hasImportTab = allTabs(layout).some((tab) => tab.kind === "import");
  const hasScopedChat = hasChatTab && scope.kind !== "all" && scope.kind !== "recent";
  const chatCurrentKey = hasScopedChat ? filterKey(toFilter(scope)) : null;
  const chatCurrentLabel = hasScopedChat ? title : null;
  const importInitialGroupId = hasImportTab && scope.kind === "group" ? scope.id : null;
  const docAreaActionsRef = useLatest<DocAreaActions>({
    tabMenu,
    adds,
    openView,
    openCitation,
    openPage,
    openReader,
    openDoc,
    openContext,
    setScope,
    createGroup,
    deleteGroup,
    groupMembers,
    loadJobs,
    savePad,
    savePage,
    setPageLang,
    setReaderLang,
    translateOnPick,
    act,
    commitMutation,
    fail,
    stepReaderMatch,
    passTab: win.passTab,
    popOutTab: win.popOutTab,
  });

  const banner = shownError && (
    <div className="banner" role="alert">
      <span className="grow">{t.msg(shownError)}</span>
      <button
        className="ib"
        onClick={() => {
          if (error !== null) {
            setError(null);
          } else if (activeQueryError !== null) {
            setDismissedQueryErrors((prev) => ({ ...prev, [activeQueryError.id]: activeQueryError.text }));
          }
        }}
        aria-label={t("common.close")}
      >
        ×
      </button>
    </div>
  );
  return (
    <CoverContext.Provider value={coverRect}>
      <div className="shell">
        {/* A pop-out's top tab strips are its title bar (H19, DocArea). */}
        {HOST.kind !== "doc" && (
          <TitleBar
            history={{ back: history.back, forward: history.forward, onGo: history.step }}
            onPalette={openPalette}
            workbench={
              IS_MAIN
                ? {
                    desks: desks.map((d) => ({ id: d.id, name: deskName(d) })),
                    active: bench.active,
                    onSwitch: bench.switchTo,
                    onCreate: (name) =>
                      void createGroup(name)
                        .then((id) => bench.switchTo(id))
                        .catch(fail),
                    menu: deskMenu,
                    onMenu: setDeskMenu,
                  }
                : undefined
            }
          />
        )}
        {IS_MAIN && <UpdateNotice onOpenUrl={(url) => openPage(url)} />}
        {banner}
        {indexing > 0 && (
          <div className="banner info" role="status">
            {t("app.indexing")}
          </div>
        )}
        {IS_MAIN && <McpApprovals />}
        <ContextMenu label={t("articleMenu.label")} items={ctxItems} targets={MENU_TARGETS}>
          <div
            className={layout.zoomed != null ? "app zoomed" : "app"}
            data-kb-pane={paneFocus.kbPane ?? undefined}
            style={{ "--drawer-w": `${widths.drawer}px`, "--companion-w": `${widths.companion}px` } as React.CSSProperties}
          >
            {shell}
            <DocAreaSection
              layout={layout}
              setLayout={setLayout}
              labelOf={labelOf}
              views={views}
              articles={articles}
              articleById={articleById}
              loaded={loaded}
              saving={saving}
              pageLang={pageLang}
              lastLang={lastLang}
              sites={sites}
              saveGroup={saveGroup}
              groupRows={groupRows}
              desks={desks}
              desksLoaded={desksQuery.data !== undefined}
              cur={cur}
              readerMatchIndex={readerMatchIndex}
              readerMatchCount={readerMatchCount}
              chatArticle={chatArticle}
              chatDocs={chat.docs}
              chatGroups={chatGroups}
              chatCurrentKey={chatCurrentKey}
              chatCurrentLabel={chatCurrentLabel}
              importInitialGroupId={importInitialGroupId}
              allSettled={allSettled}
              actionsRef={docAreaActionsRef}
            />
            {palette != null && (
              <Palette
                // Picked from the palette itself, the tab list opens the palette anew on its own query.
                key={palette.initial}
                initial={palette.initial}
                tabs={panes(layout.root).flatMap((p, i) => p.tabs.map((tab) => ({ tab, label: labelOf(tab), pane: i + 1 })))}
                all={articles}
                shown={shown}
                feeds={feeds}
                folders={folders}
                groups={groupRows}
                scope={scope}
                facets={facets}
                actions={paletteActions}
                // Once the palette has gone and given back the keyboard: a find bar takes it next.
                onAction={(id) => window.setTimeout(() => shortcuts.run(id, 1, ""))}
                onClose={() => setPalette(null)}
              />
            )}
            {keyHelp && <KeyHelp onClose={() => setKeyHelp(false)} />}
            {paneNumbers && (
              <PaneNumbers
                onPick={(pane) => {
                  setPaneNumbers(false);
                  paneFocus.enterPane(pane);
                }}
                onClose={() => setPaneNumbers(false)}
              />
            )}
            {deleting && (
              <ConfirmDialog
                title={
                  deleting.page ? t("app.confirmRemove") : deletingMany ? t("app.confirmDeleteMany", { n: deleting.articles.length }) : t("app.confirmDelete")
                }
                confirm={deletingMany ? t("app.deleteMany", { n: deleting.articles.length }) : t("common.delete")}
                onConfirm={() => deleteArticles(deleting.articles)}
                onCancel={() => setDeleting(null)}
              >
                {deletingMany ? (
                  <ul className="delete-list">
                    {deleting.articles.slice(0, DELETE_LISTED).map((a) => (
                      <li key={a.id}>{a.title ?? a.original_url}</li>
                    ))}
                    {deleting.articles.length > DELETE_LISTED && (
                      <li className="muted">{t("app.deleteManyMore", { n: deleting.articles.length - DELETE_LISTED })}</li>
                    )}
                  </ul>
                ) : (
                  deleting.articles.map((a) => <p key={a.id}>{t.rich("app.deleteWhat", { x: a.title ?? a.original_url })}</p>)
                )}
                <p>{deletingMany ? t("app.deleteManyDesc") : t("app.deleteDesc")}</p>
              </ConfirmDialog>
            )}
            {pendingOpen && (
              <ConfirmDialog
                title={t("app.unsavedTitle")}
                confirm={t("app.discardAndOpen")}
                secondary={{
                  label: t("app.openBehind"),
                  onClick: () => {
                    const next = pendingOpen;
                    const key = next.doc.kind === "page" && !next.doc.key ? newKey() : undefined;
                    setPendingOpen(null);
                    setLayout((l) => open(l, next.doc, "behind", next.pane, undefined, key ? () => key : undefined));
                  },
                }}
                onConfirm={() => {
                  const next = pendingOpen;
                  const key = next.doc.kind === "page" && !next.doc.key ? newKey() : undefined;
                  setPendingOpen(null);
                  setLayout((l) => open(l, next.doc, "active", next.pane, undefined, key ? () => key : undefined));
                }}
                onCancel={() => setPendingOpen(null)}
              >
                <p>{t("app.unsavedDesc", { tab: pendingOpen.tab })}</p>
              </ConfirmDialog>
            )}
            {marking && (
              <ConfirmDialog
                title={t("app.confirmMarkRead", { n: marking.ids.length })}
                confirm={t("listPane.markRead")}
                onConfirm={() => {
                  setMarking(null);
                  void act(() => commitMutation(api.markRead(marking.ids)));
                }}
                onCancel={() => setMarking(null)}
              >
                <p>{marking.desc}</p>
              </ConfirmDialog>
            )}
            {keySeq.hint && <PrefixHint first={keySeq.hint.first} scope={keySeq.hint.scope} />}
            {groupPick && (
              <GroupPicker
                groups={groupRows}
                anchor={groupPick.el}
                onCreate={createGroup}
                onClose={() => setGroupPick(null)}
                selected={groupRows.filter((g) => groupPick.ids.every((id) => articleOf(id)?.groups.includes(g.id))).map((g) => g.id)}
                onToggle={(g, on) => void groupMembers(g, groupPick.ids, on)}
              />
            )}
            {tagPick && (
              <TagPicker
                tags={tags}
                anchor={tagPick.el}
                onClose={() => setTagPick(null)}
                selected={tags.filter((g) => tagPick.ids.every((id) => articleOf(id)?.tags.includes(g.name))).map((g) => g.name)}
                onToggle={(name, on) => void actOn(tagPick.ids, (id) => commitMutation(on ? api.addTag(id, name) : api.removeTag(id, name)))}
              />
            )}
            {titleEdit && (
              <TitleEditor
                key={titleEdit.article.id}
                article={titleEdit.article}
                anchor={titleEdit.el}
                onClose={() => setTitleEdit(null)}
                onSave={(title) => void act(() => commitMutation(api.setArticleTitle(titleEdit.article.id, title)))}
              />
            )}
          </div>
        </ContextMenu>
      </div>
    </CoverContext.Provider>
  );
}
