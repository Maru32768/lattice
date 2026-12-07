import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { api, type ArticleRow, type KnowledgeSearchResult, type SearchHit, type SearchKind, type UserDocHit } from "../api";
import { filterHits, groupHits } from "../search/search";

const RECENT_KEY = "lattice.recentSearches";
type Request = { query: string; kind: SearchKind };
function loadRecent(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The drawer's search: the query and its hits among the `shown` articles (blocks, and the user's own writing about them),
 * the selected hit, recent queries.
 */
export function useSearch(shown: ArticleRow[], fail: (e: unknown) => void) {
  const [request, setRequest] = useState<Request | "idle" | null>(null);
  const [response, setResponse] = useState<{ request: Request; articleIds: string; result: KnowledgeSearchResult | null } | null>(null);
  const [kind, setKindState] = useState<SearchKind>("all");
  const [hitSel, setHitSel] = useState(0);
  const [searchFocus, setSearchFocus] = useState(0);
  const [recent, setRecent] = useState<string[]>(loadRecent);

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
    const { query, kind } = submitted;
    const articles = articleIds ? articleIds.split(",").map(Number) : [];
    void api.searchKnowledge(query, kind, articles).then(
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

  function start(q: string) {
    setHitSel(0);
    setRequest({ query: q, kind });
    const next = [q, ...recent.filter((x) => x !== q)].slice(0, 5);
    setRecent(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      // Blocked storage: recent searches are simply not kept.
    }
  }

  /** Into search mode, focusing its field. */
  function enter() {
    setRequest((current) => current ?? "idle");
    setSearchFocus((n) => n + 1);
  }

  function setKind(k: SearchKind) {
    setKindState(k);
    setHitSel(0);
    setRequest((r) => (r && r !== "idle" ? { ...r, kind: k } : r));
  }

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

  function exit() {
    setRequest(null);
  }

  return { search, exit, kind, setKind, docs, hitSel, setHitSel, searchFocus, recent, start, enter, hitGroups, flatHits };
}
