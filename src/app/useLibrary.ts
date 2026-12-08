import { useEffect, useEffectEvent, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  api,
  type ArticleRow,
  type ArticleSort,
  type FeedRow,
  type FolderRow,
  type GroupRow,
  type RelevanceStatus,
  type StudySiteRow,
  type WorkbenchRow,
} from "../api";

type Count = { name: string; count: number };

/**
 * The library as the backend has it: articles, feeds and their folders, tags, groups, relevance.
 */
export function useLibrary(fail: (e: unknown) => void) {
  const [articles, setArticles] = useState<ArticleRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  /** Every read of a refresh has settled: the chat's scopes wait for the tags, groups, feeds and folders. */
  const [settled, setSettled] = useState(false);
  /** Which list reads have succeeded at least once: a failed read must not look like an empty list. */
  const [ready, setReady] = useState({ feeds: false, folders: false, groups: false, desks: false, sites: false });
  const [feeds, setFeeds] = useState<FeedRow[]>([]);
  /** Feed folders (H25), in the user's order. */
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [tags, setTags] = useState<Count[]>([]);
  /** The user's groups (G53). */
  const [groupRows, setGroupRows] = useState<GroupRow[]>([]);
  /** Every workbench, the scratch desk first: their descriptions and pads. */
  const [desks, setDesks] = useState<WorkbenchRow[]>([]);
  const [sites, setSites] = useState<StudySiteRow[]>([]);
  const [relevance, setRelevance] = useState<RelevanceStatus | null>(null);
  const [sort, setSortState] = useState<ArticleSort>("saved_desc");
  /** For a throttled refresh that fires after the sort changed. */
  const sortRef = useRef(sort);
  const [now, setNow] = useState(() => Date.now());

  /** Grows with each list request: a slower one sent under the previous sort must not land last. */
  const listSeq = useRef(0);
  const refresh = () => {
    const seq = ++listSeq.current;
    const list = api.listArticles({ kind: "everything" }, sortRef.current);
    const reads = [
      list.then((a) => {
        if (seq !== listSeq.current) {
          return;
        }
        setNow(Date.now());
        setArticles(a);
        setLoaded(true);
      }),
      api.listFeeds().then((v) => {
        setFeeds(v);
        setReady((r) => (r.feeds ? r : { ...r, feeds: true }));
      }),
      api.listFeedFolders().then((v) => {
        setFolders(v);
        setReady((r) => (r.folders ? r : { ...r, folders: true }));
      }),
      api.listTags().then(setTags),
      api.listGroups().then((v) => {
        setGroupRows(v);
        setReady((r) => (r.groups ? r : { ...r, groups: true }));
      }),
      api.listWorkbenches().then((v) => {
        setDesks(v);
        setReady((r) => (r.desks ? r : { ...r, desks: true }));
      }),
      api.listStudySites().then((v) => {
        setSites(v);
        setReady((r) => (r.sites ? r : { ...r, sites: true }));
      }),
      api.relevanceStatus().then(setRelevance),
    ];
    // Promise.all gives up at the first failure, with the other reads still out.
    void Promise.allSettled(reads).then(() => setSettled(true));
    return Promise.all(reads).catch(fail);
  };
  const setSort = (s: ArticleSort) => {
    sortRef.current = s;
    setSortState(s);
    void refresh();
  };
  // Background jobs (bulk import fetches) report every article; throttle list reloads to one
  // per 500 ms (a debounce would starve under a steady event stream). The pending call covers later events.
  const refreshTimer = useRef(0);
  const refreshSoon = () => {
    if (refreshTimer.current) {
      return;
    }
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = 0;
      void refresh();
    }, 500);
  };

  const onStart = useEffectEvent(() => void refresh());
  const onArticleChanged = useEffectEvent(refreshSoon);
  useEffect(() => {
    onStart();
    const sub = listen<number>("article-changed", () => onArticleChanged());
    return () => void sub.then((f) => f());
  }, []);

  return {
    articles,
    loaded,
    settled,
    ready,
    feeds,
    setFeeds,
    folders,
    setFolders,
    tags,
    groupRows,
    desks,
    sites,
    relevance,
    sort,
    setSort,
    now,
    refresh,
    refreshSoon,
  };
}
