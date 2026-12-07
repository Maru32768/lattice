import { useMemo } from "react";
import type { ArticleRow, FeedRow, FolderRow, RelevanceStatus } from "../api";
import type { T } from "../i18n";
import { feedGroups, folderTree } from "../feeds/feedFolders";
import { flatten, groupArticles, type Group } from "../library/groups";
import { countBy, inScope, listed, type Facets, type Kept, type Scope } from "../library/library";
import type { NavCounts } from "../library/ListDrawer";
import type { Grouping } from "../library/ListPane";

/** 重要 shows once there is a profile to judge against (or scores from an earlier one): its threshold, else null. */
export const importantMinOf = (r: RelevanceStatus | null) => (r && (r.has_profile || r.scored > 0) ? r.threshold : null);

/** What the list and the sidebar show of the library for the current scope and facets. */
export function useLibraryView({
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
}: {
  articles: ArticleRow[];
  feeds: FeedRow[];
  folders: FolderRow[];
  scope: Scope;
  facets: Facets;
  kept: Kept;
  group: Grouping;
  importantMin: number | null;
  now: number;
  t: T;
}) {
  const { scoped, shown } = useMemo(() => listed(articles, scope, facets, now, kept), [articles, scope, facets, now, kept]);
  // The sidebar's order: each folder's feeds, then the loose ones.
  const feedOrder = useMemo(() => feedGroups(folderTree(feeds, folders, new Map())).flatMap((o) => o.ids), [feeds, folders]);
  const groups: Group<ArticleRow>[] = useMemo(
    () => (group === "none" ? [{ key: "all", label: "", articles: shown }] : groupArticles(shown, t, feedOrder)),
    [shown, group, t, feedOrder],
  );
  const order = useMemo(() => flatten(groups), [groups]);
  // One pass over the library: it reloads every 500 ms during an import.
  const counts: NavCounts = useMemo(() => {
    const unread: ArticleRow[] = [];
    let [recent, important, favorites, manual, all, inbox, inboxBadge, library, archived] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const a of articles) {
      inbox += Number(a.kind === "feed_inbox");
      // 届いたもの's badge counts what is worth reading: at the importance threshold once there is one.
      inboxBadge += Number(a.kind === "feed_inbox" && (importantMin == null || (a.relevance ?? 0) >= importantMin));
      library += Number(a.kind === "library");
      archived += Number(a.kind === "archived");
      if (a.kind === "site_page") {
        continue;
      }
      all += 1;
      if (a.read_status === "unread") {
        unread.push(a);
      }
      recent += Number(inScope(a, { kind: "recent" }, now));
      important += Number(importantMin != null && inScope(a, { kind: "important", min: importantMin }, now));
      favorites += Number(a.favorite);
      manual += Number(a.feed_id == null);
    }
    return {
      recent,
      important,
      unread: unread.length,
      favorites,
      all,
      manual,
      inbox,
      inboxBadge,
      library,
      archived,
      feedUnread: countBy(unread, "feeds"),
    };
  }, [articles, now, importantMin]);
  const articleById = useMemo(() => new Map(articles.map((a) => [a.id, a])), [articles]);
  return { scoped, shown, groups, order, counts, articleById };
}
