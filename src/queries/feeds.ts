// Feed, feed-folder, and feed-filter query keys and queryOptions (design-review §44 D2, slice 1b).
// Components call `useQuery(feed*QueryOptions())` directly; each query awaits `waitForDataSync()` so
// initial reads never outrun the window's `data-changed` subscription.
import { queryOptions } from "@tanstack/react-query";
import { api, type FeedRow, type FolderRow } from "../api.ts";
import { waitForDataSync } from "./gate.ts";

export const EMPTY_FEEDS: FeedRow[] = [];
export const EMPTY_FOLDERS: FolderRow[] = [];

export const feedKeys = {
  all: ["feeds"] as const,
  list: () => [...feedKeys.all, "list"] as const,
  folders: () => [...feedKeys.all, "folders"] as const,
  filters: () => [...feedKeys.all, "filter"] as const,
  filter: (feedId: number | null) => [...feedKeys.filters(), feedId] as const,
  rejectedAll: () => [...feedKeys.all, "rejected"] as const,
  rejected: (feedId: number) => [...feedKeys.rejectedAll(), feedId] as const,
};

export const feedListQueryOptions = () =>
  queryOptions({
    queryKey: feedKeys.list(),
    queryFn: async () => {
      await waitForDataSync();
      return api.listFeeds();
    },
  });

export const feedFoldersQueryOptions = () =>
  queryOptions({
    queryKey: feedKeys.folders(),
    queryFn: async () => {
      await waitForDataSync();
      return api.listFeedFolders();
    },
  });

export const feedFilterQueryOptions = (feedId: number | null) =>
  queryOptions({
    queryKey: feedKeys.filter(feedId),
    queryFn: async () => {
      await waitForDataSync();
      return api.feedFilter(feedId);
    },
  });

export const feedRejectedQueryOptions = (feedId: number) =>
  queryOptions({
    queryKey: feedKeys.rejected(feedId),
    queryFn: async () => {
      await waitForDataSync();
      return api.feedRejected(feedId);
    },
  });
