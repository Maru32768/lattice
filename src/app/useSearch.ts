import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { useStore } from "zustand";
import { api, type ArticleRow, type KnowledgeSearchResult, type SearchHit, type UserDocHit } from "../api";
import { filterHits, groupHits } from "../search/search";
import type { SearchRequest } from "./drawerStore";
import { drawerStore } from "./workspace";

/**
 * The drawer's search: reads search mode, query, kind, selection, and recent queries from `drawerStore`,
 * and pairs them with the latest async IPC hits narrowed to `shown`.
 */
export function useSearch(shown: ArticleRow[], fail: (e: unknown) => void) {
  const request = useStore(drawerStore, (s) => s.searchRequest);
  const kind = useStore(drawerStore, (s) => s.searchKind);
  const hitSel = useStore(drawerStore, (s) => s.searchHitSel);
  const searchFocus = useStore(drawerStore, (s) => s.searchFocus);
  const recent = useStore(drawerStore, (s) => s.recentSearches);
  const [response, setResponse] = useState<{ request: SearchRequest; articleIds: string; result: KnowledgeSearchResult | null } | null>(null);

  const articleIds = shown
    .map((a) => a.id)
    .sort((a, b) => a - b)
    .join(",");
  const onError = useEffectEvent(fail);
  const submitted = request && request !== "idle" ? request : null;
  const answered = response?.request === submitted ? response : null;
  const settled = answered?.articleIds === articleIds ? answered : null;
  // While the shown articles change (an import, a row marked read), the query's last hits stay up, narrowed to
  // what is shown (hitGroups), instead of blanking until the new answer.
  const search = useMemo(
    () => (request === null ? null : { query: submitted?.query ?? "", result: answered?.result ?? null, busy: submitted !== null && settled === null }),
    [request, submitted, answered, settled],
  );

  useEffect(() => {
    if (!submitted) {
      return;
    }
    let active = true;
    const { query, kind: reqKind } = submitted;
    const articles = articleIds ? articleIds.split(",").map(Number) : [];
    void api.searchKnowledge(query, reqKind, articles).then(
      (result) => {
        if (active) {
          setResponse({ request: submitted, articleIds, result });
        }
      },
      (e: unknown) => {
        if (active) {
          onError(e);
          setResponse({ request: submitted, articleIds, result: null });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [submitted, articleIds]);

  const hitGroups = useMemo(() => {
    if (!search?.result) {
      return [];
    }
    const ids = new Set(shown.map((a) => a.id));
    const blocks = search.result.hits.flatMap((h): SearchHit[] => (h.type === "block" ? [h] : []));
    return groupHits(filterHits(blocks, "hybrid", ids));
  }, [search, shown]);
  const docs = useMemo(() => search?.result?.hits.flatMap((h): UserDocHit[] => (h.type === "doc" ? [h] : [])) ?? [], [search]);
  const flatHits = useMemo(() => hitGroups.flatMap((g) => g.hits), [hitGroups]);

  const state = drawerStore.getState();
  return {
    search,
    exit: state.exitSearch,
    kind,
    setKind: state.setSearchKind,
    docs,
    hitSel,
    setHitSel: state.setSearchHitSel,
    searchFocus,
    recent,
    start: state.startSearch,
    enter: state.enterSearch,
    hitGroups,
    flatHits,
  };
}
