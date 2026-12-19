import { Suspense, lazy, memo, type RefObject } from "react";
import {
  api,
  pageUrl,
  type ArticleRow,
  type ArticleView,
  type Citation,
  type GroupRow,
  type Mutated,
  type PadSave,
  type StudySiteRow,
  type UserDocHit,
  type VocabContext,
  type WorkbenchRow,
} from "../api";
import { BrowserView, type PageLang } from "../browser/BrowserView";
import { getEngine, homeOf } from "../browser/engines";
import { ChatPane } from "../chat/ChatPane";
import type { OpenDoc } from "../chat/chat";
import { useT } from "../i18n";
import { DocArea } from "../layout/DocArea";
import type { DropTarget, TabLabel } from "../layout/TabStrip";
import {
  activeTab,
  askTab,
  close,
  panes,
  replaceTab,
  split,
  tabById,
  update,
  type Dir,
  type Id,
  type PageTab,
  type Pane,
  type ReaderLang,
  type Tab,
  type ToolDoc,
  type ToolTab,
  type Workspace,
} from "../layout/layout";
import { TabIdContext } from "../lib/dirty";
import { fireAndForget } from "../lib/fireAndForget";
import { runReextract } from "../lib/pdfProgress";
import type { AddActions } from "../library/IconRail";
import { groupName, type Scope } from "../library/library";
import type { FilterGroup } from "../library/scopes";
import { studySiteOf } from "../library/studySites";
import { EMPTY_ARTICLES, EMPTY_GROUPS, EMPTY_WORKBENCHES } from "../queries/library";
import { Reader, type DocActions, type Focus } from "../reader/Reader";
import type { LanguageMode } from "../reader/mixed";
import { PadView } from "../workbench/PadView";
import { FirstRun } from "./FirstRun";
import { HOST, IS_MAIN, type Where } from "./host";
import { workspaceStore } from "./workspace";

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

const EMPTY_IDS: number[] = [];
const EMPTY_OPEN_DOCS: OpenDoc[] = [];
const EMPTY_FILTER_GROUPS: FilterGroup[] = [];

export interface DocAreaActions {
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
export const DocAreaSection = memo(function DocAreaSection({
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
