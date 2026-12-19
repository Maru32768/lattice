import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { ArticleSort } from "../api";
import { allTabs, type Workspace } from "../layout/layout";
import { EMPTY_FEEDS, EMPTY_FOLDERS, feedFoldersQueryOptions, feedListQueryOptions } from "../queries/feeds";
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
import { firstUndismissed, libraryNeeds, liveDismissals, type LibraryUsage, type QueryError } from "./libraryData";

export function useLibraryData(layout: Workspace, sort: ArticleSort, usage: LibraryUsage) {
  const needs = libraryNeeds(allTabs(layout), usage);
  const articlesQuery = useQuery({ ...articleListQueryOptions(sort), enabled: needs.articles, placeholderData: keepPreviousData });
  const feedsQuery = useQuery({ ...feedListQueryOptions(), enabled: needs.feeds });
  const foldersQuery = useQuery({ ...feedFoldersQueryOptions(), enabled: needs.folders });
  const tagsQuery = useQuery({ ...tagListQueryOptions(), enabled: needs.tags });
  const groupsQuery = useQuery({ ...groupListQueryOptions(), enabled: needs.groups });
  const desksQuery = useQuery({ ...workbenchListQueryOptions(), enabled: needs.desks });
  const sitesQuery = useQuery({ ...studySiteListQueryOptions(), enabled: needs.sites });
  const relevanceQuery = useQuery({ ...relevanceStatusQueryOptions(), enabled: needs.relevance });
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
    (!needs.articles || !articlesQuery.isPending) &&
    (!needs.feeds || !feedsQuery.isPending) &&
    (!needs.folders || !foldersQuery.isPending) &&
    (!needs.tags || !tagsQuery.isPending) &&
    (!needs.groups || !groupsQuery.isPending) &&
    (!needs.desks || !desksQuery.isPending) &&
    (!needs.sites || !sitesQuery.isPending) &&
    (!needs.relevance || !relevanceQuery.isPending);

  return {
    articles,
    feeds,
    folders,
    tags,
    groupRows,
    desks,
    sites,
    relevance,
    loaded,
    allSettled,
    now: Math.max(clockNow, articlesQuery.dataUpdatedAt),
    desksLoaded: desksQuery.data !== undefined,
    ready: {
      group: groupsQuery.data !== undefined && desksQuery.data !== undefined,
      feed: feedsQuery.data !== undefined,
      folder: foldersQuery.data !== undefined,
      site: sitesQuery.data !== undefined,
    },
    errors: {
      articles: articlesQuery.error,
      feeds: feedsQuery.error,
      folders: foldersQuery.error,
      tags: tagsQuery.error,
      groups: groupsQuery.error,
      desks: desksQuery.error,
      sites: sitesQuery.error,
      relevance: relevanceQuery.error,
    },
  };
}

export function useQueryErrorBanner(errors: Record<string, Error | null>) {
  const [dismissed, setDismissed] = useState<Record<string, string>>({});
  const active: QueryError[] = [];
  for (const [id, error] of Object.entries(errors)) {
    if (error != null) {
      active.push({ id, text: String(error) });
    }
  }
  const live = liveDismissals(dismissed, active);
  if (live !== dismissed) {
    setDismissed(live);
  }
  const first = firstUndismissed(active, live);
  const dismiss = () => {
    if (first !== null) {
      setDismissed((prev) => ({ ...prev, [first.id]: first.text }));
    }
  };
  return { text: first?.text ?? null, dismiss };
}
