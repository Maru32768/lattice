// Subscribes the taskbar unread badge directly to the TanStack Query articles cache (design-review §44 D3).
import type { QueryClient } from "@tanstack/react-query";
import type { ArticleRow } from "../api.ts";
import { libraryKeys } from "../queries/library.ts";

/** Picks the active article-list query's rows, falling back to the freshest cached list if none is active. */
function latestArticles(queryClient: QueryClient): ArticleRow[] | undefined {
  const candidates = queryClient
    .getQueryCache()
    .findAll({ queryKey: libraryKeys.articlesAll() })
    .filter((q) => Array.isArray(q.state.data));
  if (candidates.length === 0) {
    return undefined;
  }
  const active = candidates.filter((q) => q.isActive());
  const pool = active.length > 0 ? active : candidates;
  const newest = pool.reduce((best, q) => (q.state.dataUpdatedAt > best.state.dataUpdatedAt ? q : best));
  return newest.state.data as ArticleRow[];
}

export function attachUnreadBadgeSubscription(queryClient: QueryClient, send: (unread: number) => void, debounceMs = 500): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastUnread: number | null = null;
  const sync = () => {
    const articles = latestArticles(queryClient);
    if (articles === undefined) {
      return;
    }
    let unread = 0;
    for (const a of articles) {
      if (a.kind !== "site_page" && a.read_status === "unread") {
        unread += 1;
      }
    }
    if (unread === lastUnread) {
      return;
    }
    lastUnread = unread;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      send(unread);
    }, debounceMs);
  };
  sync();
  const unsub = queryClient.getQueryCache().subscribe(() => sync());
  return () => {
    unsub();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
