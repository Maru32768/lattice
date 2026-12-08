// Library query keys and queryOptions: articles, per-article detail views, tags, groups, workbenches,
// study sites, and relevance status (design-review §44 D2, slice 1c).
import { queryOptions } from "@tanstack/react-query";
import { api, type ArticleRow, type ArticleSort, type GroupRow, type StudySiteRow, type TagCount, type WorkbenchRow } from "../api.ts";
import { waitForDataSync } from "./gate.ts";

export const EMPTY_ARTICLES: ArticleRow[] = [];
export const EMPTY_TAGS: TagCount[] = [];
export const EMPTY_GROUPS: GroupRow[] = [];
export const EMPTY_WORKBENCHES: WorkbenchRow[] = [];
export const EMPTY_STUDY_SITES: StudySiteRow[] = [];

const ARTICLE_VIEW_GC_MS = 5 * 60_000;

export const libraryKeys = {
  all: ["library"] as const,
  articlesAll: () => [...libraryKeys.all, "articles"] as const,
  articles: (sort: ArticleSort) => [...libraryKeys.articlesAll(), sort] as const,
  articleAll: () => [...libraryKeys.all, "article"] as const,
  article: (id: number) => [...libraryKeys.articleAll(), id] as const,
  tags: () => [...libraryKeys.all, "tags"] as const,
  groups: () => [...libraryKeys.all, "groups"] as const,
  workbenches: () => [...libraryKeys.all, "workbenches"] as const,
  studySites: () => [...libraryKeys.all, "studySites"] as const,
  relevance: () => [...libraryKeys.all, "relevance"] as const,
};

export const articleListQueryOptions = (sort: ArticleSort) =>
  queryOptions({
    queryKey: libraryKeys.articles(sort),
    queryFn: async () => {
      await waitForDataSync();
      return api.listArticles({ kind: "everything" }, sort);
    },
  });

export const articleViewQueryOptions = (id: number) =>
  queryOptions({
    queryKey: libraryKeys.article(id),
    gcTime: ARTICLE_VIEW_GC_MS,
    queryFn: async () => {
      await waitForDataSync();
      return api.getArticle(id);
    },
  });

export const tagListQueryOptions = () =>
  queryOptions({
    queryKey: libraryKeys.tags(),
    queryFn: async () => {
      await waitForDataSync();
      return api.listTags();
    },
  });

export const groupListQueryOptions = () =>
  queryOptions({
    queryKey: libraryKeys.groups(),
    queryFn: async () => {
      await waitForDataSync();
      return api.listGroups();
    },
  });

export const workbenchListQueryOptions = () =>
  queryOptions({
    queryKey: libraryKeys.workbenches(),
    queryFn: async () => {
      await waitForDataSync();
      return api.listWorkbenches();
    },
  });

export const studySiteListQueryOptions = () =>
  queryOptions({
    queryKey: libraryKeys.studySites(),
    queryFn: async () => {
      await waitForDataSync();
      return api.listStudySites();
    },
  });

export const relevanceStatusQueryOptions = () =>
  queryOptions({
    queryKey: libraryKeys.relevance(),
    queryFn: async () => {
      await waitForDataSync();
      return api.relevanceStatus();
    },
  });
