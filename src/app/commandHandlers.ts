import { api, pageUrl, type ArticleKind, type ArticleRow, type Mutated } from "../api.ts";
import { openKey } from "../chat/chat.ts";
import { activeTab, close, focus, focusedPane, savedArticleOf, tabById, toggleZoom, type Doc, type Id, type Workspace } from "../layout/layout.ts";
import { articleRef } from "../lib/articleRef.ts";
import { companionStore } from "../reader/sidePanel.ts";
import type { CommandHandlerMap, TargetResolver } from "../shell/commands.ts";
import { tabHandles } from "../shell/handles.ts";

type Picker = { el: HTMLElement; ids: number[] };

export interface CommandContext {
  articleOf: TargetResolver["resolveArticle"];
  actOn: (ids: number[], task: (id: number) => Promise<unknown>) => Promise<boolean>;
  commitMutation: <T>(task: Promise<Mutated<T>>) => Promise<T>;
  toggleFavorite: (a: ArticleRow) => Promise<boolean>;
  toggleRead: (a: ArticleRow) => Promise<boolean>;
  copyUrl: (url: string) => void;
  moveKind: (ids: number[], kind: ArticleKind) => void;
  openArticle: (a: ArticleRow, where: "new") => void;
  openPage: (url: string, focus: undefined, a: ArticleRow, where: "active", pane?: Id) => void;
  openReader: (id: number, focus: undefined, where: "active", pane: Id) => void;
  openChat: (key: string, quote?: string) => void;
  win: {
    popOutDoc: (doc: Doc) => Promise<boolean>;
    popOutTab: (tab: Id) => Promise<void>;
    returnTab: (tab: Id) => void;
  };
  setDeleting: (value: { articles: ArticleRow[]; page: boolean }) => void;
  setGroupPick: (value: Picker) => void;
  setTagPick: (value: Picker) => void;
  setTitleEdit: (value: { el: HTMLElement; article: ArticleRow }) => void;
  setLastArticle: (value: { id: number; title: string }) => void;
}

interface CommandHost {
  layout: () => Workspace;
  setLayout: (step: (l: Workspace) => Workspace) => void;
  isMain: boolean;
}

export function createTargetResolver(layout: () => Workspace, articleOf: CommandContext["articleOf"]): TargetResolver {
  return {
    resolveArticle: articleOf,
    focusedArticle: () => {
      const tab = activeTab(focusedPane(layout()));
      const id = savedArticleOf(tab);
      return id != null ? (articleOf(id) ?? null) : null;
    },
    resolveTab: (tabId) => {
      const hit = tabById(layout(), tabId);
      return hit ? { tab: hit.tab, paneId: hit.pane.id } : null;
    },
    focusedTab: () => {
      const pane = focusedPane(layout());
      const tab = activeTab(pane);
      return tab ? { tab, paneId: pane.id } : null;
    },
  };
}

export function createCommandHandlers(context: () => CommandContext, { layout, setLayout, isMain }: CommandHost): CommandHandlerMap {
  return {
    "article.favorite": (rows, args) => {
      const c = context();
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
      const c = context();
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
        context().copyUrl(first.original_url);
      }
    },
    "article.copyRef": (rows) => {
      const first = rows[0];
      if (first) {
        context().copyUrl(articleRef(first.id));
      }
    },
    "article.delete": (rows, args) => {
      context().setDeleting({ articles: rows, page: !!args?.page });
    },
    "article.translate": (rows) => {
      const c = context();
      void c.actOn(
        rows.map((a) => a.id),
        (id) => c.commitMutation(api.translateArticle(id)),
      );
    },
    "article.setKind": (rows, args) => {
      context().moveKind(
        rows.map((a) => a.id),
        args.kind,
      );
    },
    "article.setRelevance": (rows, args) => {
      const c = context();
      void c.actOn(
        rows.map((a) => a.id),
        (id) => c.commitMutation(api.setRelevance(id, args.score)),
      );
    },
    "article.openGroupPicker": (rows, args) => {
      if (args?.tabId != null) {
        tabHandles.reader(args.tabId)?.openGroupPicker();
      } else if (args?.from) {
        context().setGroupPick({ el: args.from, ids: rows.map((a) => a.id) });
      }
    },
    "article.openTagPicker": (rows, args) => {
      context().setTagPick({ el: args.from, ids: rows.map((a) => a.id) });
    },
    "article.rename": (rows, args) => {
      const first = rows[0];
      if (first) {
        context().setTitleEdit({ el: args.from, article: first });
      }
    },
    "article.openPage": (rows, args) => {
      const first = rows[0];
      if (first) {
        context().openPage(pageUrl(first), undefined, first, "active", args?.pane);
      }
    },
    "article.openNewTab": (rows) => {
      const first = rows[0];
      if (first) {
        context().openArticle(first, "new");
      }
    },
    "article.popOut": (rows) => {
      const first = rows[0];
      if (isMain && first) {
        void context().win.popOutDoc({ kind: "reader", articleId: first.id });
      }
    },
    "tab.toggleSummary": ({ tab }) => {
      if (savedArticleOf(tab) != null) {
        companionStore.getState().toggleTab(tab.id, "summary", "companion" in tab ? tab.companion : undefined);
      }
    },
    "tab.toggleFocusMode": ({ paneId }) => {
      setLayout((l) => toggleZoom(focus(l, paneId)));
    },
    "tab.close": ({ tab }) => {
      setLayout((l) => close(l, tab.id));
    },
    "tab.popOut": ({ tab }) => {
      if (isMain) {
        void context().win.popOutTab(tab.id);
      } else {
        context().win.returnTab(tab.id);
      }
    },
    "tab.saveWord": ({ tab }) => {
      if (tab.kind === "reader") {
        tabHandles.reader(tab.id)?.saveWord();
      }
    },
    "tab.toggleView": ({ tab, paneId }) => {
      const c = context();
      if (tab.kind === "reader") {
        const a = c.articleOf(tab.articleId);
        if (a) {
          c.openPage(pageUrl(a), undefined, a, "active", paneId);
        }
      } else if (tab.kind === "page" && tab.saved != null) {
        c.openReader(tab.saved, undefined, "active", paneId);
      }
    },
    "tab.ask": ({ tab }, args) => {
      const c = context();
      const targetId = savedArticleOf(tab);
      const row = targetId != null ? c.articleOf(targetId) : undefined;
      if (!row) {
        c.openChat("all", args?.quote);
        return;
      }
      const focusedTab = activeTab(focusedPane(layout()));
      const focusedId = savedArticleOf(focusedTab);
      if (focusedId === row.id) {
        c.openChat("article", args?.quote);
      } else {
        c.setLastArticle({ id: row.id, title: row.title ?? row.original_url });
        c.openChat(openKey(row.id), args?.quote);
      }
    },
  };
}
