// The mock backend: one handler per command in src/api.ts, over an in-memory copy of the
// fixtures. `commands.test.ts` fails when api.ts calls a command this table does not answer.
import { emit as tauriEmit, listen as tauriListen } from "@tauri-apps/api/event";
import { findTerm } from "../src/reader/encounterMarks.ts";
import type {
  api,
  ArticleEncounters,
  ComprehensionFeedback,
  ComprehensionPrompt,
  ExerciseHint,
  ArticleFilter,
  ArticleKind,
  ArticleRow,
  ArticleSort,
  ArticleView,
  AutoSummarize,
  ChainEntry,
  ChatBudget,
  ChatMessage,
  ChatScope,
  ConceptInput,
  ConceptRow,
  CustomInstructions,
  CustomInstructionsPatch,
  EngineKind,
  Form,
  EngineSettings,
  FeedCandidate,
  FeedFilter,
  FeedRow,
  FolderRow,
  GroupRow,
  ImageSettings,
  ImportSummary,
  NetworkSettings,
  OpmlFeed,
  Reevaluated,
  RejectedEntry,
  LlmSettings,
  DetectedCli,
  ProviderHealth,
  McpApproval,
  McpEdit,
  McpEdited,
  McpRegistration,
  McpStatus,
  McpTarget,
  Note,
  Pad,
  PadSave,
  SaveSitePageInput,
  StudySiteProfile,
  StudySiteRow,
  StudySiteUpdate,
  MobileSettings,
  MobileStatus,
  TailscaleStatus,
  R2Settings,
  SnapshotSettings,
  Sticky,
  StickyMessage,
  R2Status,
  RelevanceStatus,
  SearchHit,
  SearchResult,
  KnowledgeSearchResult,
  SearchKind,
  UserDocHit,
  Settings,
  TagCount,
  UpdateInfo,
  ChangeEnvelope,
  DataChange,
  Mutated,
  SyncToken,
  VocabAdded,
  VocabCapture,
  VocabEntry,
  WorkbenchRow,
} from "../src/api.ts";
import {
  ARTICLES,
  CHAT_MESSAGES,
  CHAT_THREADS,
  FEEDS,
  FEED_FILTERS,
  FOLDERS,
  GROUPS,
  JOBS,
  NOW,
  REJECTED,
  SUMMARIES,
  VOCAB,
  blocksOf,
  jobsOf,
} from "./fixtures.ts";
import { folderTree, placeFeeds } from "../src/feeds/feedFolders.ts";

export interface MockGlobals {
  __moreUnused?: number;
  __uiPrefs?: Record<string, string>;
  __modelUp?: boolean;
  __diskFreed?: boolean;
  __e2eCaptured?: string[];
  __e2eLlmUnset?: boolean;
  __e2eLocalClis?: DetectedCli[];
  __e2eNoWebview?: string[];
  __e2eShowing?: string[];
}

export interface MockEnv {
  emit?: (event: string, payload?: unknown) => void;
  listen?: (event: string, cb: (event: { payload: unknown }) => void) => void;
  readStickies?: () => Sticky[];
  writeStickies?: (items: Sticky[]) => void;
  globals?: MockGlobals;
}

export function createMockBackend(env: MockEnv = {}) {
  const emit = env.emit ?? ((event: string, payload?: unknown) => void tauriEmit(event, payload));
  const listen = env.listen ?? ((event: string, cb: (event: { payload: unknown }) => void) => void tauriListen(event, cb));
  const globals = env.globals ?? (globalThis as unknown as MockGlobals);
  const readStickies =
    env.readStickies ?? (() => (typeof sessionStorage !== "undefined" ? (JSON.parse(sessionStorage.getItem("e2e.stickies") ?? "[]") as Sticky[]) : []));
  const writeStickies =
    env.writeStickies ??
    ((items: Sticky[]) => {
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.setItem("e2e.stickies", JSON.stringify(items));
      }
    });

  const articles = structuredClone(ARTICLES);
  const feedIcons = new Map<number, string>();
  let dataVersion = 1;
  let changeSeq = 0;
  const currentSyncToken = (): SyncToken => ({ data_version: dataVersion, seq: changeSeq });
  const emitDataChange = (changes: DataChange[]): ChangeEnvelope => {
    changeSeq += 1;
    const envelope: ChangeEnvelope = { token: { data_version: dataVersion, seq: changeSeq }, changes };
    emit("data-changed", envelope);
    return envelope;
  };
  const mutated = <T>(value: T, changes: DataChange[]): Mutated<T> => ({ value, change: emitDataChange(changes) });
  const unchanged = <T>(value: T): Mutated<T> => ({ value, change: { token: currentSyncToken(), changes: [] } });
  const mutatedVocab = <T>(value: T): Mutated<T> => mutated(value, [{ kind: "vocab" }]);
  const addVocabEntry = (c: VocabCapture): VocabAdded => {
    if (!/[A-Za-z]/.test(c.surface)) {
      reject("vocab.notEnglish");
    }
    if (!c.sentence.includes(c.surface)) {
      reject("vocab.notInSentence");
    }
    const a = c.article_id == null ? null : article(c.article_id);
    const context = {
      surface: c.surface,
      sentence: c.sentence,
      article_id: c.article_id ?? null,
      block_id: c.block_id ?? null,
      url: c.url ?? null,
      title: a?.title ?? null,
      explanation: c.explanation?.trim() || null,
    };
    const known = vocab.find((e) => [e.headword, ...e.contexts.map((x) => x.surface)].some((f) => f.toLowerCase() === c.surface.toLowerCase()));
    if (known) {
      const same = known.contexts.find((x) => x.sentence === c.sentence);
      if (!same) {
        known.contexts.push(context);
      } else if (context.explanation) {
        same.explanation = context.explanation;
      }
      return { entry_id: known.id, new: false };
    }
    const id = Math.max(0, ...vocab.map((e) => e.id)) + 1;
    vocab.push({
      id,
      headword: c.surface.toLowerCase(),
      pos: "noun",
      meaning: `${c.surface}の意味`,
      definition: `${c.surface} is a word the mock explains.`,
      ipa: "",
      example: `An example sentence with ${c.surface}.`,
      state: "ready",
      suspended: false,
      created_at: new Date(NOW).toISOString(),
      contexts: [context],
      last_seen_at: null,
      interval_days: 1,
      encounters: 0,
      clean_reads: 0,
      auto_candidate: false,
      graduated: false,
    });
    return { entry_id: id, new: true };
  };
  const feeds = structuredClone(FEEDS);
  const groups = structuredClone(GROUPS);
  const folders = structuredClone(FOLDERS);
  /** A feed's folder, on the feed and on its articles, as the backend joins it. */
  function syncFolders() {
    for (const f of feeds) {
      f.folder = folders.find((x) => x.id === f.folder_id)?.name ?? null;
    }
    for (const a of articles) {
      a.folder_id = feeds.find((f) => f.id === a.feed_id)?.folder_id ?? null;
    }
  }
  /** Feeds last in `into`, as the backend moves them; ones already there stay put. */
  function toEnd(ids: number[], into: number | null) {
    for (const id of ids) {
      const i = feeds.findIndex((f) => f.id === id && f.folder_id !== into);
      if (i >= 0) {
        feeds.push({ ...feeds.splice(i, 1)[0], folder_id: into });
      }
    }
    syncFolders();
  }
  const folder = (id: number) => folders.find((x) => x.id === id) ?? reject("feedFolders.notFound");
  function folderName(name: string, id: number | null): string {
    const n = name.trim();
    if (!n) {
      reject("feedFolders.emptyName");
    }
    if (folders.some((x) => x.id !== id && x.name.toLowerCase() === n.toLowerCase())) {
      reject("feedFolders.exists", { name: n });
    }
    return n;
  }
  function createFolder(name: string): number {
    const id = Math.max(0, ...folders.map((x) => x.id)) + 1;
    folders.push({ id, name: folderName(name, null), feeds: 0 });
    return id;
  }
  const filters = new Map<number, FeedFilter>(Object.entries(structuredClone(FEED_FILTERS)).map(([k, v]) => [Number(k), v]));
  const rejected = new Map<number, RejectedEntry[]>(Object.entries(structuredClone(REJECTED)).map(([k, v]) => [Number(k), v]));
  const NO_FILTER: FeedFilter = { rules: [], min_chars: null, llm: false, instruction: "", min_relevance: null };
  const threads = structuredClone(CHAT_THREADS);
  const messages = structuredClone(CHAT_MESSAGES);
  const jobs = structuredClone(JOBS);
  /** A retried or cancelled job leaves the issues and its state's count; a retried one is not counted again. */
  function settleJob({ id }: { id: number }): boolean {
    const i = jobs.issues.findIndex((j) => j.id === id);
    if (i < 0) {
      return false;
    }
    const [j] = jobs.issues.splice(i, 1);
    const state = j.status === "failed" ? "failed" : "backoff";
    jobs.counts = jobs.counts.map((c) => (c.job_type === j.job_type && c.state === state ? { ...c, count: c.count - 1 } : c)).filter((c) => c.count > 0);
    return true;
  }
  /** The vocabulary: a saved word stands in for the enrichment job with its meaning at once. */
  const vocab = structuredClone(VOCAB);
  const entry = (id: number) => vocab.find((e) => e.id === id) ?? reject("vocab.gone");
  let network: NetworkSettings = { mode: "public", allow: [], deny: [] };
  let unusedTranslations = 12;
  /** What a Page view translated since: a test sets `window.__moreUnused`. */
  const moreUnused = () => globals.__moreUnused ?? 0;
  const chatRequests = new Map<string, import("../src/api.ts").ChatAskStatus>();
  let holdChatResolve: (() => void) | null = null;
  let holdChatPromise: Promise<void> | null = null;
  const reservedDocLabels = new Map<string, number>();
  let nextDocReserveToken = 0;
  const openDocLabels = new Set<string>();
  let snapshotPublishReady = false;
  const store = {
    autoRender: true,
    autoClassify: true,
    autoRelevance: true,
    relevanceThreshold: 4,
    taskbarBadge: true,
    autostart: false,
    closeToTray: false,
    uiLanguage: null as string | null,
    /** The library's UI preferences by key; a spec puts rows here before the app starts with `window.__uiPrefs`. */
    uiPrefs: { ...globals.__uiPrefs } as Record<string, string>,
    keepTerms: true,
    translateForm: null as Form | null,
    translateEngine: "llm" as EngineKind,
    translateLocalUrl: "http://127.0.0.1:8077",
    autoTranslate: false,
    translateParallel: 3,
    autoTranslateOwnLanguage: false,
    pageSkipSites: "www.google.*\nduckduckgo.com",
    translateInstructions: "",
    custom: { profile: "", summary: "", chat: "" },
    chatBudget: "standard" as ChatBudget,
    autoSummarize: "off" as AutoSummarize,
    images: { save: true, max_mb: 5 } as ImageSettings,
    backupKeep: 5,
    llm: {
      chain: [
        { kind: "claude_cli", model: null, effort: null },
        { kind: "openai", model: "gpt-5-mini", effort: "low" },
      ],
      openai_key: "env",
      gemini_key: null,
      anthropic_key: "stored",
      configured: false,
    } as LlmSettings,
    mobile: {
      settings: { mode: "off", port: 8787, public_url: "", ai: false },
      running: false,
      error: null,
      url: null,
      qr: null,
      snapshot: {
        enabled: false,
        account_id: "",
        bucket: "",
        access_key_id: "",
        worker_url: "",
        has_secret: false,
        running: false,
        last_publish: null,
        last_error: null,
        last_rejected: null,
      },
      snapshot_url: null,
      snapshot_qr: null,
      fell_back: false,
    } as MobileStatus,
    mobileToken: "token",
    mcp: { enabled: false, error: null, fell_back: false, registrations: [] } as McpStatus,
    /** Counts tokens made, so that each one differs. */
    mcpTokens: 0,
    /** Why the agents' settings cannot be changed, as the backend's coded message; null while they can. */
    mcpAgentError: null as string | null,
    mcpApprovals: [] as McpApproval[],
    tailscale: { address: "https://desktop.example.ts.net/", serves_port: false } as TailscaleStatus,
    r2: {
      enabled: false,
      account_id: "",
      bucket: "",
      access_key_id: "",
      interval_hours: 24,
      keep_generations: 7,
      has_secret: false,
      last_success: null,
      last_key: null,
      last_error: null,
      last_prune_error: null,
      running: false,
    } as R2Status,
  };

  const claudeCommand = (scope: string) => (token: string) =>
    `claude mcp add --transport http --scope ${scope} lattice http://127.0.0.1:8788/mcp --header "Authorization: Bearer ${token}"`;
  /** As lattice-core's mcp_agents has them. */
  const MCP_TARGETS: Record<McpTarget, { agent: string | null; copy: (token: string) => string; remove: string | null }> = {
    claude_code: { agent: "Claude Code", copy: claudeCommand("user"), remove: "claude mcp remove lattice -s user" },
    claude_code_project: { agent: null, copy: claudeCommand("local"), remove: "claude mcp remove lattice -s local" },
    codex: { agent: "Codex", copy: (token) => `[mcp_servers.lattice]\nAuthorization = "Bearer ${token}"\n`, remove: "codex mcp remove lattice" },
    other: { agent: null, copy: (token) => `{"mcpServers":{"lattice":{"headers":{"Authorization":"Bearer ${token}"}}}}`, remove: null },
  };

  /** Rejects like the backend: with its coded message (lattice-core msg.rs), which the UI translates. */
  function reject(code: string, params: Record<string, unknown> = {}): never {
    throw JSON.stringify({ code, params });
  }

  const article = (id: number) => {
    const a = articles.find((x) => x.id === id);
    if (!a) {
      throw new Error(`no article ${id}`);
    }
    return a;
  };

  function matches(a: ArticleRow, f: ArticleFilter | null): boolean {
    if (!f) {
      return true;
    }
    // The general lists leave out the study sites' pages, as the backend's `filter_cond` does.
    const general = a.kind !== "site_page";
    switch (f.kind) {
      case "everything":
        return true;
      case "all":
        return general;
      case "unread":
        return general && a.read_status === "unread";
      case "favorites":
        return a.favorite;
      case "tag":
        return a.tags.includes(f.name);
      case "feed":
        return a.feed_id === f.id && (f.id != null || general);
      case "group":
        return a.groups.includes(f.id);
      case "important":
        return general && (a.relevance ?? 0) >= f.min;
      case "folder":
        return feeds.find((x) => x.id === a.feed_id)?.folder_id === f.id;
      case "kind":
        return a.kind === f.article_kind;
      case "study_site":
        return a.study_site_id === f.id;
    }
  }

  const SORTERS: Record<ArticleSort, (a: ArticleRow, b: ArticleRow) => number> = {
    saved_desc: (a, b) => b.saved_at.localeCompare(a.saved_at) || b.id - a.id,
    saved_asc: (a, b) => a.saved_at.localeCompare(b.saved_at) || a.id - b.id,
    published_desc: (a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? "") || b.id - a.id,
    relevance_desc: (a, b) => (b.relevance ?? 0) - (a.relevance ?? 0) || b.saved_at.localeCompare(a.saved_at) || b.id - a.id,
    title_asc: (a, b) => (a.title ?? a.original_url).toLowerCase().localeCompare((b.title ?? b.original_url).toLowerCase()) || a.id - b.id,
  };

  const counts = (values: (string | null)[]): TagCount[] => {
    const m = new Map<string, number>();
    for (const v of values) {
      if (v != null) {
        m.set(v, (m.get(v) ?? 0) + 1);
      }
    }
    return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };

  /** Lexical: the query is in the original text; semantic: only in the translation. */
  function search(query: string, filter: ArticleFilter | null, ids: number[] | null): SearchResult {
    const q = query.trim().toLowerCase();
    const hits: SearchHit[] = [];
    for (const a of articles.filter((x) => (ids === null ? matches(x, filter) : ids.includes(x.id)))) {
      const blocks = blocksOf(a);
      for (const b of blocks) {
        const lexical = b.text.toLowerCase().includes(q);
        const semantic = !!b.translation?.toLowerCase().includes(q);
        if (!q || (!lexical && !semantic)) {
          continue;
        }
        const heading = blocks.find((h) => h.id === b.heading_id)?.text ?? null;
        hits.push({
          block_id: b.id,
          article_id: a.id,
          article_title: a.title ?? a.original_url,
          heading,
          text: b.text,
          translation: b.translation,
          ordinal: b.ordinal,
          source: lexical && semantic ? "both" : lexical ? "lexical" : "semantic",
          score: lexical ? 1 : 0.82,
        });
      }
    }
    return { hits: hits.slice(0, 30), semantic_error: null };
  }

  /** Memos by article id, as stored: a blank one keeps its revision. */
  /** Study sites, workbench state beyond the groups, and concepts (design-review §43): empty until a spec makes them. */
  const studySites: StudySiteRow[] = [];
  /** The URL each Page tab (by key) shows, as the real webview's own URL: where it was opened, then where it went. */
  const pageUrls = new Map<string, string>();
  let followingPages = false;
  /** From the first page opened on: the event plugin is not mocked yet while this module loads. */
  function followPages() {
    if (!followingPages) {
      followingPages = true;
      listen("browser-page", (e) => {
        const p = e.payload as { tab: string; url: string };
        pageUrls.set(p.tab, p.url);
      });
    }
  }
  const studySite = (id: number) => studySites.find((s) => s.id === id) ?? reject("studySites.notFound");
  function siteName(name: string): string {
    const n = name.trim();
    return n || reject("studySites.emptyName");
  }
  function sitePrefix(url: string): string {
    try {
      const u = new URL(url.trim());
      if (u.protocol !== "https:" && u.protocol !== "http:") {
        throw new Error(u.protocol);
      }
      return `${u.protocol === "http:" && !u.port ? "https:" : u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}/`;
    } catch {
      return reject("studySites.badUrl");
    }
  }
  /** The scratch desk, which the groups list never shows. */
  const SCRATCH = 1000;
  let scratchDescription: string | null = null;
  const scratchArticles = new Set<number>();
  const desks = new Map<number, { layout_json: string | null; pad_body: string; pad_revision: number }>();
  function deskState(id: number) {
    if (id !== SCRATCH && !groups.some((g) => g.id === id)) {
      reject("workbenches.notFound");
    }
    if (!desks.has(id)) {
      desks.set(id, { layout_json: null, pad_body: "", pad_revision: 1 });
    }
    return desks.get(id)!;
  }
  function desk(id: number): WorkbenchRow {
    const d = deskState(id);
    const g = groups.find((g) => g.id === id);
    return {
      id,
      name: g?.name ?? "Scratch",
      color: null,
      description: g ? g.description : scratchDescription,
      is_scratch: !g,
      ...d,
      position: g ? groups.indexOf(g) : -1,
      created_at: g?.created_at ?? new Date(NOW).toISOString(),
      updated_at: g?.created_at ?? new Date(NOW).toISOString(),
      count: g ? articles.filter((a) => a.groups.includes(id)).length : scratchArticles.size,
    };
  }
  const concepts: ConceptRow[] = [];
  const concept = (id: number) => concepts.find((c) => c.id === id) ?? reject("concepts.notFound");
  function conceptFields(input: ConceptInput, id: number | null) {
    const name = input.name.trim() || reject("concepts.emptyName");
    if (concepts.some((c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase())) {
      reject("concepts.exists", { name });
    }
    const aliases = [...new Set(input.aliases.map((a) => a.trim()).filter((a) => a && a.toLowerCase() !== name.toLowerCase()))];
    return { name, aliases, definition: input.definition.trim(), edge_cases: input.edge_cases.trim(), source_refs: input.source_refs };
  }
  const LADDER = [1, 3, 7, 14, 30, 60, 120, 365];
  const nextInterval = (current: number, recalled: boolean) => (recalled ? (LADDER.find((d) => d > current) ?? 365) : 1);
  const notes = new Map<number, Note>();
  const noteOf = (id: number): Note => notes.get(id) ?? { article_id: id, body: "", revision: 0 };
  function writeNote(id: number, body: string) {
    const note = { article_id: id, body: body.trim() ? body : "", revision: noteOf(id).revision + 1 };
    notes.set(id, note);
    emit("note-changed", note);
    return note;
  }
  /** Through a reload of the page too. */
  const stickies = readStickies();
  function stickiesChanged(article: number) {
    writeStickies(stickies);
    emit("stickies-changed", article);
  }
  /** As SQLite gives it: the last one's again once that is gone. */
  const idAfter = (rows: { id: number }[]) => Math.max(0, ...rows.map((r) => r.id)) + 1;
  function stickyMessage(articleId: number, blockId: number | null, question: string): StickyMessage {
    if (question.includes("the model is down") && !globals.__modelUp) {
      reject("stickies.malformed");
    }
    const block = blocksOf(article(articleId)).find((b) => b.id === blockId);
    const citation = (n: number, block_id: number, text: string) => ({ n, block_id, article_id: articleId, url: "", title: "", heading: null, text });
    return {
      id: idAfter(stickies.flatMap((s) => s.messages)),
      question,
      answer:
        "選んだ箇所の説明です [1]。記事には書かれていませんが、一般にも使います(snapshot)。出典のない番号 [7] と消えた出典 [2]、書き換わった出典 [3] はそのままです。",
      citations: [...(block ? [citation(1, block.id, block.text), citation(3, block.id, "what it said then")] : []), citation(2, 999_999, "gone")],
    };
  }
  /** Articles whose translation was queued: their view shows the job waiting. */
  const translating = new Set<number>();

  function view(id: number): ArticleView | null {
    const a = articles.find((x) => x.id === id);
    if (!a) {
      return null;
    }
    const summary = SUMMARIES[id];
    return {
      article: a,
      target_language: a.language === "ja" ? "en" : "ja",
      blocks: blocksOf(a),
      jobs: translating.has(id)
        ? [
            ...jobsOf(a).filter((j) => j.type !== "translate"),
            { id: 2000 + id, type: "translate", article_id: id, params: null, status: "pending", attempt_count: 0, last_error: null, next_run_at: null },
          ]
        : jobsOf(a),
      summary: summary ? { ...summary, created_at: new Date(NOW).toISOString(), stale: false } : null,
      note: noteOf(id),
    };
  }

  let nextId = 1000;
  /** PDF or EPUB content → its article: like pdf::import and epub::import, the same bytes again give the article already made. */
  const fileArticles = new Map<string, number>();
  function addArticle(url: string, title: string | null, extra: Partial<ArticleRow> = {}): number {
    const id = nextId++;
    articles.push({
      id,
      original_url: url,
      canonical_url: null,
      domain: URL.parse(url)?.hostname ?? "",
      title,
      author: null,
      site_name: null,
      published_at: null,
      language: "en",
      saved_at: new Date(NOW).toISOString(),
      fetch_status: "pending",
      extraction_status: "pending",
      last_error: null,
      read_status: "unread",
      favorite: false,
      tags: [],
      groups: [],
      feed_id: null,
      feed_title: null,
      folder_id: null,
      thin: false,
      from_feed: false,
      pdf: false,
      relevance: null,
      relevance_reason: null,
      relevance_stale: false,
      relevance_manual: false,
      relevance_ai: null,
      translate_manual: false,
      auto_title: null,
      kind: "library",
      study_site_id: null,
      ...extra,
    });
    return id;
  }

  const none = () => null;
  const doCreateGroup = (name: string): number => {
    const n = name.trim();
    if (!n) {
      reject("groups.emptyName");
    }
    if (groups.some((g) => g.name.toLowerCase() === n.toLowerCase())) {
      reject("groups.exists", { name: n });
    }
    const id = Math.max(0, ...groups.map((g) => g.id)) + 1;
    groups.push({ id, name: n, created_at: new Date().toISOString(), count: 0, description: null });
    return id;
  };
  const doRenameGroup = (id: number, name: string) => {
    const n = name.trim();
    if (groups.some((g) => g.id !== id && g.name.toLowerCase() === n.toLowerCase())) {
      reject("groups.exists", { name: n });
    }
    groups.find((g) => g.id === id)!.name = n;
  };
  const doSetGroupDescription = (id: number, description: string) => {
    const g = groups.find((g) => g.id === id);
    if (!g) {
      reject("groups.notFound");
    }
    g.description = description.trim() || null;
  };
  const doDeleteGroup = (id: number) => {
    groups.splice(
      groups.findIndex((g) => g.id === id),
      1,
    );
    for (const a of articles) {
      a.groups = a.groups.filter((g) => g !== id);
    }
  };
  const doGroupAdd = (id: number, ids: number[]) => {
    for (const a of articles) {
      if (ids.includes(a.id) && !a.groups.includes(id)) {
        a.groups = [...a.groups, id].sort((x, y) => x - y);
      }
    }
  };
  const doGroupRemove = (id: number, ids: number[]) => {
    for (const a of articles) {
      if (ids.includes(a.id)) {
        a.groups = a.groups.filter((g) => g !== id);
      }
    }
  };
  const doSaveSitePage = (input: SaveSitePageInput): number => {
    studySite(input.study_site_id);
    const known = articles.find((a) => a.original_url === input.url);
    if (known) {
      known.study_site_id = input.study_site_id;
      return known.id;
    }
    return addArticle(input.url, input.url, { extraction_status: "ok", fetch_status: "ok", kind: "site_page", study_site_id: input.study_site_id });
  };
  const doRecordStudySiteVisit = (id: number, url: string) => {
    Object.assign(studySite(id), { last_visited_url: url, last_visited_at: new Date(NOW).toISOString() });
  };

  const handlers = {
    save_url: ({ url }: { url: string }): Mutated<number> => {
      const id = articles.find((a) => a.original_url === url)?.id ?? addArticle(url, null);
      return mutated(id, [{ kind: "article", id }, { kind: "relevance" }]);
    },
    save_page: (): Mutated<number> => {
      const id = addArticle("https://example.com/page", "Saved page");
      return mutated(id, [{ kind: "article", id }, { kind: "relevance" }]);
    },
    reextract_article: ({ id }: { id: number }): Mutated<number> => mutated(id, [{ kind: "article", id }, { kind: "relevance" }]),
    render_article: ({ id }: { id: number }): Mutated<null> => mutated(null, [{ kind: "article", id }]),
    get_auto_render: (): boolean => store.autoRender,
    set_auto_render: ({ on }: { on: boolean }): Mutated<null> => {
      store.autoRender = on;
      return mutated(null, [{ kind: "settings" }]);
    },
    log_ui_error: () => {},
    article_image: none,
    favicon: none,
    get_image_settings: (): ImageSettings => store.images,
    set_image_settings: ({ settings }: { settings: ImageSettings }): Mutated<null> => {
      store.images = settings;
      return mutated(null, [{ kind: "settings" }]);
    },
    get_network_settings: (): NetworkSettings => network,
    set_network_settings: ({ settings }: { settings: NetworkSettings }): Mutated<null> => {
      if ([...settings.allow, ...settings.deny].some((rule) => rule.includes("://"))) {
        reject("network.invalidRule", { rule: [...settings.allow, ...settings.deny].find((rule) => rule.includes("://")) });
      }
      network = settings;
      return mutated(null, [{ kind: "settings" }]);
    },
    list_articles: ({ filter, sort }: { filter: ArticleFilter; sort: ArticleSort | null }): ArticleRow[] => {
      syncFolders();
      return articles.filter((a) => matches(a, filter)).sort(SORTERS[sort ?? "saved_desc"]);
    },
    list_tags: (): TagCount[] => counts(articles.flatMap((a) => a.tags)),
    set_favorite: ({ id, favorite }: { id: number; favorite: boolean }): Mutated<null> => {
      article(id).favorite = favorite;
      return mutated(null, [{ kind: "article", id }]);
    },
    set_article_title: ({ id, title }: { id: number; title: string }): Mutated<null> => {
      const a = article(id);
      const name = title.trim();
      if (a.auto_title != null && (!name || name === a.auto_title)) {
        a.title = a.auto_title === a.original_url ? null : a.auto_title;
        a.auto_title = null;
      } else if (name && name !== a.title) {
        a.auto_title ??= a.title ?? a.original_url;
        a.title = name;
      }
      return mutated(null, [{ kind: "article", id }]);
    },
    add_tag: ({ id, name }: { id: number; name: string }): Mutated<null> => {
      const a = article(id);
      if (!a.tags.includes(name)) {
        a.tags = [...a.tags, name];
      }
      return mutated(null, [{ kind: "article", id }, { kind: "tags" }]);
    },
    remove_tag: ({ id, name }: { id: number; name: string }): Mutated<null> => {
      const a = article(id);
      a.tags = a.tags.filter((t) => t !== name);
      return mutated(null, [{ kind: "article", id }, { kind: "tags" }]);
    },
    list_groups: (): GroupRow[] =>
      groups.map((g) => ({ ...g, count: articles.filter((a) => a.groups.includes(g.id)).length })).sort((a, b) => a.name.localeCompare(b.name)),
    create_group: ({ name }: { name: string }): Mutated<number> => mutated(doCreateGroup(name), [{ kind: "groups" }, { kind: "workbenches" }]),
    rename_group: ({ id, name }: { id: number; name: string }): Mutated<null> => {
      doRenameGroup(id, name);
      return mutated(null, [{ kind: "groups" }, { kind: "workbenches" }]);
    },
    set_group_description: ({ id, description }: { id: number; description: string }): Mutated<null> => {
      doSetGroupDescription(id, description);
      return mutated(null, [{ kind: "groups" }, { kind: "workbenches" }]);
    },
    delete_group: ({ id }: { id: number }): Mutated<null> => {
      doDeleteGroup(id);
      return mutated(null, [{ kind: "groups" }, { kind: "workbenches" }, { kind: "articles" }]);
    },
    group_add: ({ id, articles: ids }: { id: number; articles: number[] }): Mutated<null> => {
      doGroupAdd(id, ids);
      return mutated(null, [{ kind: "groups" }, { kind: "workbenches" }, { kind: "articles" }]);
    },
    group_remove: ({ id, articles: ids }: { id: number; articles: number[] }): Mutated<null> => {
      doGroupRemove(id, ids);
      return mutated(null, [{ kind: "groups" }, { kind: "workbenches" }, { kind: "articles" }]);
    },
    set_article_kind: ({ id, kind }: { id: number; kind: ArticleKind }): Mutated<null> => {
      article(id).kind = kind;
      return mutated(null, [{ kind: "article", id }]);
    },
    archive_stale_inbox: (): Mutated<number> => unchanged(0),
    list_study_sites: (): StudySiteRow[] =>
      [...studySites].map((s) => ({ ...s, pages: articles.filter((a) => a.study_site_id === s.id).length })).sort((a, b) => a.name.localeCompare(b.name)),
    get_study_site: ({ id }: { id: number }): StudySiteRow => studySite(id),
    create_study_site: ({ name, urlPrefix, profile }: { name: string; urlPrefix: string; profile: StudySiteProfile }): Mutated<number> => {
      const url_prefix = sitePrefix(urlPrefix);
      if (studySites.some((s) => s.url_prefix === url_prefix)) {
        reject("studySites.exists", { prefix: url_prefix });
      }
      const id = Math.max(0, ...studySites.map((s) => s.id)) + 1;
      const now = new Date(NOW).toISOString();
      studySites.push({
        id,
        name: siteName(name),
        url_prefix,
        resume_url: null,
        last_visited_url: null,
        last_visited_at: null,
        profile,
        created_at: now,
        updated_at: now,
        pages: 0,
      });
      return mutated(id, [{ kind: "study_sites" }, { kind: "articles" }]);
    },
    update_study_site: ({ id, update }: { id: number; update: StudySiteUpdate }): Mutated<null> => {
      const s = studySite(id);
      Object.assign(s, {
        name: update.name == null ? s.name : siteName(update.name),
        url_prefix: update.url_prefix == null ? s.url_prefix : sitePrefix(update.url_prefix),
        profile: update.profile ?? s.profile,
      });
      return mutated(null, [{ kind: "study_sites" }, { kind: "articles" }]);
    },
    delete_study_site: ({ id }: { id: number }): Mutated<null> => {
      studySites.splice(
        studySites.findIndex((s) => s.id === id),
        1,
      );
      for (const a of articles.filter((a) => a.study_site_id === id)) {
        a.study_site_id = null;
      }
      return mutated(null, [{ kind: "study_sites" }, { kind: "articles" }]);
    },
    set_study_site_resume: ({ id, url }: { id: number; url: string | null }): Mutated<null> => {
      studySite(id).resume_url = url;
      return mutated(null, [{ kind: "study_sites" }]);
    },
    record_study_site_visit: ({ id, url }: { id: number; url: string }): Mutated<null> => {
      doRecordStudySiteVisit(id, url);
      return mutated(null, [{ kind: "study_sites" }]);
    },
    save_site_page: ({ input }: { input: SaveSitePageInput }): Mutated<number> => {
      const id = doSaveSitePage(input);
      return mutated(id, [{ kind: "article", id }, { kind: "study_sites" }, { kind: "relevance" }]);
    },
    capture_site_page: ({ tab, studySiteId }: { tab: string; studySiteId: number }): Mutated<number> => {
      const url = pageUrls.get(tab);
      if (!url) {
        throw new Error(`no page in ${tab}`);
      }
      const id = doSaveSitePage({ study_site_id: studySiteId, url, html: "" });
      article(id).read_status = "read";
      doRecordStudySiteVisit(studySiteId, url);
      globals.__e2eCaptured = [...(globals.__e2eCaptured ?? []), url];
      return mutated(id, [{ kind: "article", id }, { kind: "study_sites" }, { kind: "relevance" }]);
    },
    list_workbenches: (): WorkbenchRow[] => [desk(SCRATCH), ...groups.map((g) => desk(g.id))],
    get_workbench: ({ id }: { id: number }): WorkbenchRow => desk(id),
    create_workbench: ({ name }: { name: string }): Mutated<number> => mutated(doCreateGroup(name), [{ kind: "workbenches" }, { kind: "groups" }]),
    rename_workbench: ({ id, name }: { id: number; name: string }): Mutated<null> => {
      if (id === SCRATCH) {
        reject("workbenches.scratchFixed");
      }
      doRenameGroup(id, name);
      return mutated(null, [{ kind: "workbenches" }, { kind: "groups" }]);
    },
    set_workbench_description: ({ id, description }: { id: number; description: string }): Mutated<null> => {
      desk(id);
      if (id === SCRATCH) {
        scratchDescription = description.trim() || null;
      } else {
        doSetGroupDescription(id, description);
      }
      return mutated(null, [{ kind: "workbenches" }, { kind: "groups" }]);
    },
    set_workbench_layout: ({ id, layout }: { id: number; layout: string | null }): Mutated<null> => {
      deskState(id).layout_json = layout;
      return mutated(null, [{ kind: "workbenches" }]);
    },
    set_workbench_pad: ({ id, body, revision }: { id: number; body: string; revision: number }): Mutated<PadSave> => {
      const d = deskState(id);
      const pad = (): Pad => ({ workbench_id: id, body: d.pad_body, revision: d.pad_revision });
      if (d.pad_revision !== revision) {
        return unchanged({ kind: "newer", ...pad() });
      }
      Object.assign(d, { pad_body: body.trim() ? body : "", pad_revision: revision + 1 });
      return mutated({ kind: "saved", ...pad() }, [{ kind: "workbenches" }]);
    },
    append_workbench_pad: ({ id, text }: { id: number; text: string }): Mutated<Pad> => {
      const d = deskState(id);
      const was = d.pad_body.trimEnd();
      Object.assign(d, { pad_body: was ? `${was}\n\n${text}` : text, pad_revision: d.pad_revision + 1 });
      return mutated({ workbench_id: id, body: d.pad_body, revision: d.pad_revision }, [{ kind: "workbenches" }]);
    },
    delete_workbench: ({ id }: { id: number }): Mutated<null> => {
      desk(id);
      if (id === SCRATCH) {
        reject("workbenches.scratchFixed");
      }
      doDeleteGroup(id);
      return mutated(null, [{ kind: "workbenches" }, { kind: "groups" }, { kind: "articles" }]);
    },
    workbench_add_articles: ({ id, articles: ids }: { id: number; articles: number[] }): Mutated<null> => {
      desk(id);
      if (id === SCRATCH) {
        ids.forEach((a) => scratchArticles.add(a));
      } else {
        doGroupAdd(id, ids);
      }
      return mutated(null, [{ kind: "workbenches" }, { kind: "groups" }, { kind: "articles" }]);
    },
    workbench_remove_articles: ({ id, articles: ids }: { id: number; articles: number[] }): Mutated<null> => {
      desk(id);
      if (id === SCRATCH) {
        ids.forEach((a) => scratchArticles.delete(a));
      } else {
        doGroupRemove(id, ids);
      }
      return mutated(null, [{ kind: "workbenches" }, { kind: "groups" }, { kind: "articles" }]);
    },
    list_concepts: (): ConceptRow[] => [...concepts].sort((a, b) => a.name.localeCompare(b.name)),
    get_concept: ({ id }: { id: number }): ConceptRow => concept(id),
    create_concept: ({ input }: { input: ConceptInput }): number => {
      const id = Math.max(0, ...concepts.map((c) => c.id)) + 1;
      const now = new Date(NOW).toISOString();
      concepts.push({ id, ...conceptFields(input, null), last_seen_at: null, interval_days: 1, encounters: 0, created_at: now, updated_at: now });
      return id;
    },
    update_concept: ({ id, input }: { id: number; input: ConceptInput }) => void Object.assign(concept(id), conceptFields(input, id)),
    append_concept_note: ({ id, text }: { id: number; text: string }): ConceptRow => {
      const c = concept(id);
      const was = c.definition.trimEnd();
      if (text.trim()) {
        c.definition = was ? `${was}\n\n${text.trim()}` : text.trim();
      }
      return c;
    },
    delete_concept: ({ id }: { id: number }) => {
      const i = concepts.findIndex((c) => c.id === id);
      if (i >= 0) {
        concepts.splice(i, 1);
      }
    },
    record_concept_encounter: ({ id, recalled }: { id: number; recalled: boolean }): ConceptRow => {
      const c = concept(id);
      Object.assign(c, { last_seen_at: Math.floor(NOW / 1000), interval_days: nextInterval(c.interval_days, recalled), encounters: c.encounters + 1 });
      return c;
    },
    get_article: ({ id }: { id: number }): ArticleView | null => view(id),
    delete_articles: ({ ids }: { ids: number[] }): Mutated<number> => {
      const deletedIds: number[] = [];
      let touchedFeeds = false;
      for (const id of ids) {
        const i = articles.findIndex((a) => a.id === id);
        if (i >= 0) {
          if (articles[i].feed_id !== null) {
            touchedFeeds = true;
          }
          articles.splice(i, 1);
          notes.delete(id);
          deletedIds.push(id);
        }
      }
      if (deletedIds.length === 0) {
        return unchanged(0);
      }
      const deletedSet = new Set(deletedIds);
      let touchedVocab = false;
      for (const entry of vocab) {
        for (const ctx of entry.contexts) {
          if (ctx.article_id !== null && deletedSet.has(ctx.article_id)) {
            ctx.article_id = null;
            ctx.block_id = null;
            touchedVocab = true;
          }
        }
      }
      const changes: DataChange[] = [
        { kind: "articles_deleted", ids: deletedIds },
        { kind: "tags" },
        { kind: "groups" },
        { kind: "workbenches" },
        { kind: "study_sites" },
        { kind: "relevance" },
      ];
      if (touchedVocab) {
        changes.push({ kind: "vocab" });
      }
      if (touchedFeeds) {
        changes.push({ kind: "feeds" });
      }
      return mutated(deletedIds.length, changes);
    },
    translate_article: ({ id }: { id: number }): Mutated<null> => {
      translating.add(id);
      return mutated(null, [{ kind: "article", id }]);
    },
    set_translate_manual: ({ id, on }: { id: number; on: boolean }): Mutated<null> => {
      article(id).translate_manual = on;
      return mutated(null, [{ kind: "article", id }]);
    },
    translation_status: () =>
      [...translating].map((id) => ({ article_id: id, running: false, done: 0, total: blocksOf(articles.find((a) => a.id === id)!).length })),
    summarize_article: ({ id }: { id: number }): Mutated<null> => mutated(null, [{ kind: "article", id }]),
    sync_token: (): SyncToken => currentSyncToken(),
    vocab_add: ({ capture: c }: { capture: VocabCapture }): Mutated<VocabAdded> => mutatedVocab(addVocabEntry(c)),
    vocab_list: (): VocabEntry[] => [...vocab].sort((a, b) => b.id - a.id),
    vocab_set_meaning: ({ id, meaning }: { id: number; meaning: string }): Mutated<null> => {
      if (!meaning.trim()) {
        reject("vocab.meaningLength", { max: 300 });
      }
      Object.assign(entry(id), { meaning: meaning.trim(), state: "ready" });
      return mutatedVocab(null);
    },
    vocab_suspend: ({ id, suspended }: { id: number; suspended: boolean }): Mutated<null> => {
      entry(id).suspended = suspended;
      return mutatedVocab(null);
    },
    vocab_delete: ({ id }: { id: number }): Mutated<null> => {
      vocab.splice(vocab.indexOf(entry(id)), 1);
      return mutatedVocab(null);
    },
    vocab_record_encounter: ({ id, recalled }: { id: number; recalled: boolean }): Mutated<null> => {
      const e = entry(id);
      Object.assign(e, { last_seen_at: Math.floor(NOW / 1000), interval_days: nextInterval(e.interval_days, recalled), encounters: e.encounters + 1 });
      if (!recalled) {
        Object.assign(e, { clean_reads: 0, graduated: false });
      }
      return mutatedVocab(null);
    },
    vocab_record_clean_reads: ({ ids }: { ids: number[] }): Mutated<number[]> => {
      const graduated: number[] = [];
      for (const e of vocab.filter((e) => ids.includes(e.id) && !e.suspended && !e.graduated)) {
        Object.assign(e, { clean_reads: e.clean_reads + 1, last_seen_at: Math.floor(NOW / 1000) });
        if (e.clean_reads >= 3) {
          e.graduated = true;
          graduated.push(e.id);
        }
      }
      return mutatedVocab(graduated.sort((a, b) => a - b));
    },
    vocab_record_flip_signal: ({ capture }: { capture: VocabCapture }): Mutated<VocabAdded> => {
      const added = addVocabEntry(capture);
      Object.assign(entry(added.entry_id), { clean_reads: 0, graduated: false }, added.new ? { auto_candidate: true } : {});
      return mutatedVocab(added);
    },
    vocab_retry: ({ id }: { id: number }): Mutated<null> => {
      entry(id).state = "pending";
      return mutatedVocab(null);
    },
    export_vocab_csv: (): string => "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\exports\\lattice-vocab-20261020T030000Z.csv",
    search_blocks: ({ query, filter, articles }: { query: string; filter: ArticleFilter | null; articles?: number[] | null }): SearchResult =>
      search(query, filter, articles ?? null),
    search_knowledge: ({ query, kind, articles }: { query: string; kind: SearchKind; articles: number[] | null }): KnowledgeSearchResult => {
      if (kind === "notes" || kind === "concepts") {
        return { hits: [], semantic_error: null };
      }
      const r = search(query, null, articles);
      return { hits: r.hits.map((h) => ({ type: "block", ...h })), semantic_error: r.semantic_error };
    },
    // Every other article's memo, as the embeddings would find them close.
    related_knowledge: ({ articleId }: { articleId: number }): UserDocHit[] =>
      [...notes.values()]
        .filter((n) => n.article_id !== articleId && n.body.trim())
        .map((n) => ({
          doc_id: 500 + n.article_id,
          kind: "article_note",
          entity_id: n.article_id,
          article_id: n.article_id,
          article_title: articles.find((a) => a.id === n.article_id)?.title ?? null,
          workbench_id: null,
          title: "",
          text: n.body.slice(0, 200),
          updated_at: new Date(NOW).toISOString(),
          source: "semantic",
          score: 0.9,
        })),
    article_encounters: ({ articleId }: { articleId: number }): ArticleEncounters => {
      const text = blocksOf(article(articleId))
        .filter((b) => b.kind !== "code")
        .map((b) => b.text)
        .join("\n");
      const now = Math.floor(NOW / 1000);
      const due = (last: number | null, days: number) => last == null || now - last >= days * 86_400;
      const first = (terms: string[]) =>
        terms
          .map((term) => ({ term, at: findTerm(text, term) }))
          .filter((x) => x.at >= 0)
          .sort((x, y) => x.at - y.at)[0];
      const found = concepts.flatMap((c) => {
        const f = first([c.name, ...c.aliases]);
        const { id, name, definition, edge_cases, interval_days } = c;
        return f ? [{ at: f.at, c: { id, name, term: f.term, definition, edge_cases, interval_days, due: due(c.last_seen_at, c.interval_days) } }] : [];
      });
      const words = vocab
        .filter((e) => e.state === "ready" && !e.suspended && !e.graduated && due(e.last_seen_at, e.interval_days))
        .flatMap((e) => {
          const f = first([e.headword, ...e.contexts.map((x) => x.surface)]);
          const { id, headword, meaning, definition, ipa, interval_days } = e;
          return f ? [{ at: f.at, v: { id, headword, term: f.term, meaning, definition, ipa, interval_days } }] : [];
        })
        .sort((x, y) => x.at - y.at)
        .filter((x, i, all) => all.findIndex((y) => y.v.headword.toLowerCase() === x.v.headword.toLowerCase()) === i);
      return { concepts: found.sort((x, y) => x.at - y.at).map((x) => x.c), vocab: words.map((x) => x.v) };
    },
    comprehension_question: ({ includeEdgeCase }: { articleId: number; includeEdgeCase: boolean }): ComprehensionPrompt => ({
      question: "MVCCでは読み手がなぜ書き手を待たずに済むのか、自分の言葉で説明してください。",
      edge_case_prompt: includeEdgeCase ? "長いトランザクションが古い版を持ち続けたら、何が起きますか。" : null,
      external_knowledge_note: null,
    }),
    comprehension_evaluate: ({ answer }: { articleId: number; question: string; answer: string; edgeCasePrompt: string | null }): ComprehensionFeedback => {
      if (!answer.trim()) {
        reject("learning.badAnswer", { max: 4000 });
      }
      return {
        feedback: "スナップショットの考え方は合っています。",
        gaps: ["古い版を消すタイミング(vacuum)に触れていません"],
        external_knowledge_note: "vacuumは記事には書かれていない一般知識です",
        concept_note_draft: "読み手はスナップショットを読む。古い版はvacuumで消える。",
        suggested_concept_name: "MVCC",
      };
    },
    exercise_hint: ({ level }: { articleId: number; level: number; stuckNote: string | null }): ExerciseHint => {
      if (level < 1 || level > 3) {
        reject("learning.badLevel", {});
      }
      return { level, hint: ["まず不変条件を書き出す", "CASで先頭を差し替える", "loop: read head; CAS(head, new)"][level - 1] };
    },
    chat_ask: ({
      threadId,
      question,
      scope,
      llm,
      requestId,
    }: {
      threadId: number | null;
      question: string;
      scope: ChatScope;
      llm: ChainEntry | null;
      requestId?: string;
    }): ChatMessage | Promise<ChatMessage> => {
      const complete = (): ChatMessage => {
        const thread = threadId ?? Math.max(0, ...threads.map((t) => t.id)) + 1;
        if (threadId == null) {
          threads.unshift({ id: thread, title: question, updated_at: new Date(NOW).toISOString(), llm });
        } else {
          threads.find((t) => t.id === thread)!.llm = llm;
        }
        const m: ChatMessage = {
          id: messages.length + 1,
          thread_id: thread,
          question,
          answer: "保存した記事には、この質問に答える記述が見つかりませんでした。",
          citations: [],
          scope,
          mode: "retrieval",
          provider: llm?.kind ?? "claude_cli",
          model: llm?.model ?? null,
          created_at: new Date(NOW).toISOString(),
        };
        messages.push(m);
        if (requestId) {
          chatRequests.set(requestId, { state: "done", threadId: m.thread_id, message: m });
          emit("chat-settled", { sendId: requestId, threadId: m.thread_id, message: m });
        }
        return m;
      };
      if (holdChatPromise) {
        if (requestId) {
          chatRequests.set(requestId, { state: "pending" });
        }
        const wait = holdChatPromise;
        return wait.then(() => complete());
      }
      return complete();
    },
    chat_ask_status: ({ requestId }: { requestId: string }) => chatRequests.get(requestId) ?? null,
    chat_threads: () => threads,
    sticky_ask: ({ articleId, blockId, parent, origin, kind, quote, quotePrefix, quoteSuffix, question }: Parameters<typeof api.stickyAsk>[0]): Sticky => {
      const of = stickies.find((s) => s.article_id === articleId && s.messages.some((m) => m.id === parent));
      if (parent != null && !of) {
        reject("stickies.gone");
      }
      const block = of ? of.block_id : (blocksOf(article(articleId)).find((b) => b.id === blockId)?.id ?? null);
      const sticky: Sticky = {
        id: idAfter(stickies),
        article_id: articleId,
        block_id: block,
        parent,
        origin: parent == null ? origin : "answer",
        kind,
        quote,
        quote_prefix: quotePrefix,
        quote_suffix: quoteSuffix,
        messages: [stickyMessage(articleId, block, question)],
      };
      stickies.push(sticky);
      stickiesChanged(articleId);
      return sticky;
    },
    sticky_follow_up: ({ id, question }: Parameters<typeof api.stickyFollowUp>[0]): Sticky => {
      const sticky = stickies.find((s) => s.id === id) ?? reject("stickies.gone");
      sticky.messages = [...sticky.messages, stickyMessage(sticky.article_id, sticky.block_id, question)];
      stickiesChanged(sticky.article_id);
      return { ...sticky };
    },
    sticky_note_draft: ({ id }: { id: number }): string => {
      const sticky = stickies.find((s) => s.id === id) ?? reject("stickies.gone");
      return `「${sticky.quote}」の下書き。答え${sticky.messages.length}件から。`;
    },
    list_stickies: ({ articleId }: { articleId: number }): Sticky[] => stickies.filter((s) => s.article_id === articleId).map((s) => ({ ...s })),
    delete_sticky: ({ id }: { id: number }) => {
      const [gone] = stickies.splice(
        stickies.findIndex((s) => s.id === id),
        1,
      );
      for (const s of stickies.filter((s) => gone.messages.some((m) => m.id === s.parent))) {
        s.parent = null;
      }
      stickiesChanged(gone.article_id);
    },
    get_chat_budget: (): ChatBudget => store.chatBudget,
    set_chat_budget: ({ budget }: { budget: ChatBudget }): Mutated<null> => {
      store.chatBudget = budget;
      return mutated(null, [{ kind: "settings" }]);
    },
    get_auto_summarize: (): AutoSummarize => store.autoSummarize,
    set_auto_summarize: ({ mode }: { mode: AutoSummarize }): Mutated<null> => {
      store.autoSummarize = mode;
      return mutated(null, [{ kind: "settings" }]);
    },
    chat_messages: ({ threadId }: { threadId: number }): ChatMessage[] => messages.filter((m) => m.thread_id === threadId),
    chat_delete_thread: ({ threadId }: { threadId: number }) => {
      threads.splice(
        threads.findIndex((t) => t.id === threadId),
        1,
      );
    },
    set_read: ({ id, read }: { id: number; read: boolean }): Mutated<null> => {
      article(id).read_status = read ? "read" : "unread";
      return mutated(null, [{ kind: "article", id }]);
    },
    mark_read: ({ ids }: { ids: number[] }): Mutated<number> => {
      const n = ids.filter((id) => article(id).read_status === "unread" && (article(id).read_status = "read")).length;
      return n > 0 ? mutated(n, [{ kind: "articles" }]) : unchanged(0);
    },
    db_path: (): string => "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\lattice.db",
    get_settings: (): Settings => ({
      db_path: "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\lattice.db",
      data_dir: "C:\\Users\\e2e\\AppData\\Roaming\\Lattice",
      location: "default",
      location_warning: null,
      log_dir: "C:\\Users\\e2e\\AppData\\Local\\Lattice\\logs",
      backup_dir: "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\backups",
      backup_keep: store.backupKeep,
    }),
    // A Codex CLI step behaves as if the CLI were not installed; every other step answers.
    llm_health: (): ProviderHealth[] =>
      store.llm.chain.map((c) =>
        c.kind === "codex_cli"
          ? { provider: "codex-cli", model: c.model, error: "provider unavailable: codex: not found", failed_secs_ago: 30, cooling: true }
          : { provider: c.kind, model: c.model, error: null, failed_secs_ago: null, cooling: false },
      ),
    // Saved unless a test starts from a fresh install (`__e2eLlmUnset`).
    get_llm_settings: (): LlmSettings => ({ ...store.llm, configured: store.llm.configured || !globals.__e2eLlmUnset }),
    set_llm_chain: ({ chain }: { chain: ChainEntry[] }): Mutated<null> => {
      store.llm = { ...store.llm, chain, configured: true };
      return mutated(null, [{ kind: "llm_settings" }]);
    },
    detect_local_clis: (): DetectedCli[] => globals.__e2eLocalClis ?? [],
    set_api_key: ({ kind, key }: { kind: "openai" | "gemini" | "anthropic"; key: string | null }): Mutated<null> => {
      store.llm = { ...store.llm, [`${kind}_key`]: key ? "stored" : null };
      return mutated(null, [{ kind: "llm_settings" }]);
    },
    backup_db: () => ({ path: "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\backups\\lattice-20261020.db", warning: null }),
    set_backup_keep: ({ keep }: { keep: number }): Mutated<null> => {
      store.backupKeep = keep;
      return mutated(null, [{ kind: "settings" }]);
    },
    import_urls: ({ text }: { text: string }): Mutated<ImportSummary> => {
      const urls = text.match(/https?:\/\/\S+/g) ?? [];
      const existing = urls.filter((u) => articles.some((a) => a.original_url === u)).length;
      const ids = urls.map((u) => articles.find((a) => a.original_url === u)?.id ?? addArticle(u, null));
      const summary: ImportSummary = { found: urls.length, queued: urls.length - existing, existing, invalid: 0, ids };
      return summary.queued > 0 ? mutated(summary, [{ kind: "articles" }, { kind: "relevance" }]) : unchanged(summary);
    },
    import_markdown: ({ text }: { text: string }): Mutated<number> => {
      const id = addArticle(`local:md/${text.length}`, /^#\s+(.+)$/m.exec(text)?.[1] ?? null, { domain: "", fetch_status: "ok", extraction_status: "ok" });
      return mutated(id, [{ kind: "article", id }, { kind: "relevance" }]);
    },
    import_markdown_file: (): Mutated<number | null> => unchanged(null),
    // Like the backend, a body that is not raw bytes fails; one starting with %no-text stands for a scan without text.
    import_pdf_bytes: (body: unknown): Mutated<number> => {
      if (!(body instanceof Uint8Array)) {
        return reject("pdf.parseFailed");
      }
      const text = new TextDecoder().decode(body);
      if (text.startsWith("%no-text")) {
        return reject("pdf.noText");
      }
      const id =
        fileArticles.get(text) ?? addArticle("local:pdf/e2e-bytes", "Dropped Paper", { domain: "", fetch_status: "ok", extraction_status: "ok", pdf: true });
      fileArticles.set(text, id);
      return mutated(id, [{ kind: "article", id }, { kind: "relevance" }]);
    },
    // A body starting with drm stands for a book under DRM.
    import_epub_bytes: (body: unknown): Mutated<number> => {
      if (!(body instanceof Uint8Array)) {
        return reject("epub.unreadable");
      }
      const text = new TextDecoder().decode(body);
      if (text.startsWith("drm")) {
        return reject("epub.drm");
      }
      const id = fileArticles.get(text) ?? addArticle("local:epub/e2e-bytes", "Dropped Book", { domain: "", fetch_status: "ok", extraction_status: "ok" });
      fileArticles.set(text, id);
      return mutated(id, [{ kind: "article", id }, { kind: "relevance" }]);
    },
    set_unread_badge: none,
    get_taskbar_badge: (): boolean => store.taskbarBadge,
    set_taskbar_badge: ({ on }: { on: boolean }): Mutated<null> => {
      store.taskbarBadge = on;
      return mutated(null, [{ kind: "settings" }]);
    },
    get_autostart: (): boolean => store.autostart,
    set_autostart: ({ on }: { on: boolean }): Mutated<null> => {
      store.autostart = on;
      return mutated(null, [{ kind: "settings" }]);
    },
    get_close_to_tray: (): boolean => store.closeToTray,
    set_close_to_tray: ({ on }: { on: boolean }): Mutated<null> => {
      store.closeToTray = on;
      return mutated(null, [{ kind: "settings" }]);
    },
    get_ui_language: (): string | null => store.uiLanguage,
    set_ui_language: ({ lang }: { lang: string }) => void (store.uiLanguage = lang),
    get_ui_prefs: ({ keys }: { keys: string[] }): Record<string, string> =>
      Object.fromEntries(keys.filter((k) => k in store.uiPrefs).map((k) => [k, store.uiPrefs[k]])),
    set_ui_prefs: ({ prefs }: { prefs: Record<string, string> }) => void Object.assign(store.uiPrefs, prefs),
    article_for_url: ({ url }: { url: string }): ArticleRow | null => {
      const pdf = /^http:\/\/lattice-pdf\.localhost\/(\d+)$/.exec(url);
      // The backend looks the URL up without its fragment.
      return articles.find((a) => (pdf ? a.id === Number(pdf[1]) : a.original_url === url.split("#")[0])) ?? null;
    },
    set_articles_on_screen: none,
    set_article_note: ({ id, body, revision }: { id: number; body: string; revision: number }) => {
      if (body.includes("the disk is full") && !globals.__diskFreed) {
        reject("file.tooLarge", { max: 1 });
      }
      if (!articles.some((a) => a.id === id)) {
        reject("note.articleGone");
      }
      const stored = noteOf(id);
      return stored.revision === revision ? { kind: "saved", ...writeNote(id, body) } : { kind: "newer", ...stored };
    },
    append_article_note: ({ id, text }: { id: number; text: string }) => {
      if (!articles.some((a) => a.id === id)) {
        reject("note.articleGone");
      }
      const was = noteOf(id).body.trimEnd();
      return writeNote(id, was ? `${was}\n\n${text}` : text);
    },
    set_relevance: ({ id, score }: { id: number; score: number | null }): Mutated<null> => {
      const a = article(id);
      a.relevance = score ?? a.relevance_ai;
      a.relevance_manual = score != null;
      a.relevance_stale = false;
      return mutated(null, [{ kind: "article", id }, { kind: "relevance" }]);
    },
    get_translate_engine: (): EngineSettings => ({ engine: store.translateEngine, local_url: store.translateLocalUrl }),
    set_translate_engine: ({ engine, localUrl }: { engine: EngineKind; localUrl: string }): Mutated<string> => {
      const url = localUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
      if (!/^https?:\/\/[^/]/.test(url)) {
        reject("translate.localUrlInvalid");
      }
      store.translateEngine = engine;
      store.translateLocalUrl = url;
      return mutated(url, [{ kind: "translation_settings" }]);
    },
    /** A server runs at the default URL only. */
    check_translate_local: ({ url }: { url: string }): string =>
      url === "http://127.0.0.1:8077" ? "plamo-3-translate" : reject("translate.localUnavailable", { url, detail: "connection refused" }),
    get_translate_keep_terms: (): boolean => store.keepTerms,
    set_translate_keep_terms: ({ on }: { on: boolean }): Mutated<null> => {
      store.keepTerms = on;
      return mutated(null, [{ kind: "translation_settings" }]);
    },
    get_translate_form: (): Form | null => store.translateForm,
    set_translate_form: ({ form }: { form: Form | null }): Mutated<null> => {
      store.translateForm = form;
      return mutated(null, [{ kind: "translation_settings" }]);
    },
    get_auto_translate: (): boolean => store.autoTranslate,
    set_auto_translate: ({ on }: { on: boolean }): Mutated<null> => {
      store.autoTranslate = on;
      return mutated(null, [{ kind: "translation_settings" }]);
    },
    get_auto_translate_own_language: (): boolean => store.autoTranslateOwnLanguage,
    set_auto_translate_own_language: ({ on }: { on: boolean }): Mutated<null> => {
      store.autoTranslateOwnLanguage = on;
      return mutated(null, [{ kind: "translation_settings" }]);
    },
    get_page_translate_skip_sites: (): string => store.pageSkipSites,
    set_page_translate_skip_sites: ({ text }: { text: string }): Mutated<string> => {
      store.pageSkipSites = [...new Set(text.split("\n").map((l) => l.trim().toLowerCase()))].filter(Boolean).join("\n");
      return mutated(store.pageSkipSites, [{ kind: "translation_settings" }]);
    },
    get_translate_parallel: (): number => store.translateParallel,
    set_translate_parallel: ({ n }: { n: number }): Mutated<null> => {
      store.translateParallel = n;
      return mutated(null, [{ kind: "translation_settings" }]);
    },
    get_translate_instructions: (): string => store.translateInstructions,
    set_translate_instructions: ({ text }: { text: string }): Mutated<null> => {
      store.translateInstructions = text;
      return mutated(null, [{ kind: "translation_settings" }]);
    },
    get_translation_prompt: (): string =>
      "You translate English technical writing into natural Japanese. Keep code, identifiers and product names as they are.",
    get_custom_instructions: (): CustomInstructions => store.custom,
    set_custom_instructions: ({ settings }: { settings: CustomInstructionsPatch }): Mutated<CustomInstructions> => {
      store.custom = {
        profile: settings.profile !== undefined ? settings.profile.trim() : store.custom.profile,
        summary: settings.summary !== undefined ? settings.summary.trim() : store.custom.summary,
        chat: settings.chat !== undefined ? settings.chat.trim() : store.custom.chat,
      };
      const changes: DataChange[] =
        settings.profile !== undefined ? [{ kind: "settings" }, { kind: "relevance" }, { kind: "articles" }] : [{ kind: "settings" }];
      return mutated(store.custom, changes);
    },
    classify_article: ({ id }: { id: number }): Mutated<null> => mutated(null, [{ kind: "article", id }]),
    classify_unclassified: (): Mutated<number> => {
      const n = articles.filter((a) => a.tags.length === 0).length;
      return n > 0 ? mutated(n, [{ kind: "articles" }]) : unchanged(0);
    },
    get_auto_classify: (): boolean => store.autoClassify,
    set_auto_classify: ({ on }: { on: boolean }): Mutated<null> => {
      store.autoClassify = on;
      return mutated(null, [{ kind: "settings" }]);
    },
    relevance_status: (): RelevanceStatus => {
      const done = articles.filter((a) => a.extraction_status === "ok");
      return {
        has_profile: store.custom.profile.trim() !== "",
        auto: store.autoRelevance,
        threshold: store.relevanceThreshold,
        scored: done.filter((a) => a.relevance != null).length,
        stale: done.filter((a) => a.relevance_stale).length,
        unscored: done.filter((a) => a.relevance == null).length,
      };
    },
    set_auto_relevance: ({ on }: { on: boolean }): Mutated<null> => {
      store.autoRelevance = on;
      return mutated(null, [{ kind: "relevance" }]);
    },
    set_relevance_threshold: ({ min }: { min: number }): Mutated<null> => {
      store.relevanceThreshold = min;
      return mutated(null, [{ kind: "relevance" }]);
    },
    rescore_relevance: ({ ids }: { ids: number[] | null }): Mutated<number> => {
      if (!store.custom.profile.trim()) {
        reject("relevance.noProfile");
      }
      const n = ids?.length ?? articles.filter((a) => a.extraction_status === "ok" && (a.relevance == null || a.relevance_stale)).length;
      return mutated(n, [{ kind: "relevance" }, { kind: "articles" }]);
    },
    // The backend's order: each folder's feeds in their order, then the feeds in none.
    list_feeds: () => {
      const tree = folderTree(feeds, folders, new Map());
      return [...tree.folders.flatMap((n) => n.feeds), ...tree.loose];
    },
    add_feed: ({ url, folder: into }: { url: string; folder: number | null }): Mutated<number> => {
      if (into != null) {
        folder(into);
      }
      const known = feeds.find((f) => f.url === url);
      if (known) {
        if (into != null) {
          toEnd([known.id], into);
        }
        return mutated(known.id, [{ kind: "feeds" }, { kind: "feed_folders" }, { kind: "articles" }]);
      }
      const id = Math.max(0, ...feeds.map((f) => f.id)) + 1;
      feeds.push({
        id,
        url,
        title: null,
        custom_title: null,
        has_icon: false,
        site_url: null,
        last_fetched_at: null,
        last_error: null,
        article_count: 0,
        rejected: 0,
        filtered: false,
        filter_note: null,
        folder_id: into,
        folder: null,
      });
      syncFolders();
      return mutated(id, [{ kind: "feeds" }, { kind: "feed_folders" }, { kind: "articles" }]);
    },
    list_feed_folders: (): FolderRow[] => folders.map((x) => ({ ...x, feeds: feeds.filter((f) => f.folder_id === x.id).length })),
    create_feed_folder: ({ name }: { name: string }): Mutated<number> => mutated(createFolder(name), [{ kind: "feed_folders" }]),
    rename_feed_folder: ({ id, name }: { id: number; name: string }): Mutated<null> => {
      folder(id).name = folderName(name, id);
      syncFolders();
      return mutated(null, [{ kind: "feed_folders" }, { kind: "feeds" }]);
    },
    delete_feed_folder: ({ id }: { id: number }): Mutated<null> => {
      folders.splice(
        folders.findIndex((x) => x.id === id),
        1,
      );
      for (const f of feeds) {
        if (f.folder_id === id) {
          f.folder_id = null;
        }
      }
      syncFolders();
      return mutated(null, [{ kind: "feed_folders" }, { kind: "feeds" }, { kind: "articles" }]);
    },
    reorder_feed_folders: ({ ids }: { ids: number[] }): Mutated<null> => {
      folders.sort((a, b) => (ids.indexOf(a.id) + 1 || Infinity) - (ids.indexOf(b.id) + 1 || Infinity));
      return mutated(null, [{ kind: "feed_folders" }, { kind: "feeds" }]);
    },
    move_feeds_to_folder: ({ feeds: ids, folder: into }: { feeds: number[]; folder: number | null }): Mutated<null> => {
      if (into != null) {
        folder(into);
      }
      toEnd(ids, into);
      return mutated(null, [{ kind: "feeds" }, { kind: "feed_folders" }, { kind: "articles" }]);
    },
    reorder_feeds: ({ folder: into, ids }: { folder: number | null; ids: number[] }): Mutated<null> => {
      if (into != null) {
        folder(into);
      }
      feeds.splice(0, feeds.length, ...placeFeeds(feeds, { folder: into, ids }));
      syncFolders();
      return mutated(null, [{ kind: "feeds" }, { kind: "feed_folders" }, { kind: "articles" }]);
    },
    // Outlines with xmlUrl are feeds; their innermost enclosing outline without one is the folder.
    import_opml: ({ xml }: { xml: string }): Mutated<OpmlFeed[]> => {
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      if (doc.querySelector("parsererror")) {
        reject("feeds.badOpml", { error: "parse error" });
      }
      const out: OpmlFeed[] = [];
      for (const o of doc.querySelectorAll("outline[xmlUrl]")) {
        const url = o.getAttribute("xmlUrl")!;
        if (out.some((x) => x.url === url)) {
          continue;
        }
        let p = o.parentElement;
        while (p && p.tagName === "outline" && p.hasAttribute("xmlUrl")) {
          p = p.parentElement;
        }
        const name = p?.tagName === "outline" ? (p.getAttribute("text") ?? p.getAttribute("title")) : null;
        const known = name ? folders.find((x) => x.name.toLowerCase() === name.trim().toLowerCase()) : undefined;
        out.push({ url, folder: name ? (known?.id ?? createFolder(name)) : null });
      }
      return mutated(out, [{ kind: "feed_folders" }, { kind: "feeds" }]);
    },
    export_opml: (): string => "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\exports\\lattice-feeds-20261020T030000Z.opml",
    discover_feeds: ({ url }: { url: string }): FeedCandidate[] => [{ url: new URL("/feed.xml", url).href, title: "Discovered feed" }],
    remove_feed: ({ id }: { id: number }): Mutated<null> => {
      feeds.splice(
        feeds.findIndex((f) => f.id === id),
        1,
      );
      return mutated(null, [{ kind: "feeds" }, { kind: "feed_folders" }, { kind: "articles" }]);
    },
    refresh_feeds: (): Mutated<number> => mutated(feeds.length, [{ kind: "feeds" }, { kind: "articles" }]),
    rename_feed: ({ id, name }: { id: number; name: string | null }): Mutated<null> => {
      const f = feeds.find((x) => x.id === id);
      if (f) {
        f.custom_title = name?.trim() || null;
      }
      return mutated(null, [{ kind: "feeds" }, { kind: "articles" }]);
    },
    set_feed_icon: ({ id, bytes }: { id: number; bytes: number[] | null }): Mutated<null> => {
      const f = feeds.find((x) => x.id === id);
      if (bytes) {
        feedIcons.set(id, `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`);
        if (f) {
          f.has_icon = true;
        }
      } else {
        feedIcons.delete(id);
        if (f) {
          f.has_icon = false;
        }
      }
      return mutated(null, [{ kind: "feeds" }, { kind: "feed_icon", id }]);
    },
    get_feed_filter: ({ feedId }: { feedId: number | null }): FeedFilter => filters.get(feedId ?? 0) ?? NO_FILTER,
    set_feed_filter: ({ feedId, filter }: { feedId: number | null; filter: FeedFilter }): Mutated<null> => {
      for (const r of filter.rules.filter((x) => x.regex)) {
        try {
          RegExp(r.pattern);
        } catch (e) {
          reject("feedFilter.badRegex", { pattern: r.pattern, error: String(e) });
        }
      }
      filters.set(feedId ?? 0, { ...filter, rules: filter.rules.filter((r) => r.pattern.trim()), instruction: filter.instruction.trim() });
      const f = feeds.find((x) => x.id === feedId);
      if (f) {
        f.filtered = true;
      }
      return mutated(null, [{ kind: "feeds" }]);
    },
    feed_rejected: ({ feedId }: { feedId: number }): RejectedEntry[] => rejected.get(feedId) ?? [],
    import_rejected: ({ feedId, url }: { feedId: number; url: string }): Mutated<number> => {
      const list = rejected.get(feedId) ?? [];
      const r = list.find((x) => x.url === url);
      if (!r) {
        reject("feedFilter.notRejected");
      }
      rejected.set(
        feedId,
        list.filter((x) => x !== r),
      );
      feeds.find((x) => x.id === feedId)!.rejected -= 1;
      addArticle(url, r.title, { feed_id: feedId });
      return mutated(1, [{ kind: "feeds" }, { kind: "articles" }]);
    },
    // An exclusion whose rule is gone imports; everything else stays rejected.
    reevaluate_rejected: ({ feedId }: { feedId: number | null }): Mutated<Reevaluated> => {
      const out = { imported: 0, asked: 0, rejected: 0 };
      for (const [id, list] of rejected) {
        if (feedId != null && id !== feedId) {
          continue;
        }
        const keep = list.filter((r) => {
          if (r.reason?.kind !== "excluded") {
            return true;
          }
          const rule = r.reason.rule;
          return (filters.get(r.reason.scope === "global" ? 0 : id)?.rules ?? []).some((x) => JSON.stringify(x) === JSON.stringify(rule));
        });
        for (const r of list.filter((x) => !keep.includes(x))) {
          addArticle(r.url, r.title, { feed_id: id });
        }
        out.imported += list.length - keep.length;
        out.rejected += keep.length;
        rejected.set(id, keep);
        feeds.find((x) => x.id === id)!.rejected = keep.length;
      }
      return mutated(out, [{ kind: "feeds" }, { kind: "articles" }]);
    },
    feed_icon: ({ id }: { id: number }): string | null => feedIcons.get(id) ?? null,
    job_overview: () => jobs,
    retry_job: settleJob,
    retry_failed_jobs: (): number => jobs.issues.filter((j) => j.status === "failed").length,
    cancel_job: settleJob,
    export_json: (): string => "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\exports\\lattice-20261020.jsonl.gz",
    export_shortcuts: (): string => "C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\exports\\lattice-shortcuts-20261020T030000Z.json",
    browser_open: ({ tab, url }: { tab: string; url: string }): boolean => {
      pageUrls.set(tab, url);
      followPages();
      globals.__e2eNoWebview = globals.__e2eNoWebview?.filter((k) => k !== tab);
      return !globals.__e2eShowing?.includes(tab);
    },
    browser_set_bounds: ({ tab }: { tab: string }): boolean => !globals.__e2eNoWebview?.includes(tab),
    browser_hide: none,
    browser_close: none,
    browser_retain: none,
    // A 1×1 PNG: the still that stands in for the page under an overlay.
    browser_capture: (): string => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    browser_go: none,
    browser_set_translation: none,
    browser_set_keys: none,
    browser_focus: none,
    browser_run_doc: none,
    browser_repeat_keys: none,
    reserve_doc_label: ({ avoid = [] }: { avoid?: string[] } = {}): { label: string; token: number } => {
      const blocked = new Set<string>(avoid);
      if (typeof localStorage !== "undefined") {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k?.startsWith("lattice.window.")) {
            blocked.add(k.slice("lattice.window.".length));
          }
        }
      }
      for (let n = 1; ; n++) {
        const label = `doc-${n}`;
        if (!reservedDocLabels.has(label) && !openDocLabels.has(label) && !blocked.has(label)) {
          const token = ++nextDocReserveToken;
          reservedDocLabels.set(label, token);
          return { label, token };
        }
      }
    },
    release_doc_label: ({ label, token }: { label: string; token?: number }): null => {
      if (token === undefined || reservedDocLabels.get(label) === token) {
        reservedDocLabels.delete(label);
      }
      return null;
    },
    open_window: ({ label }: { label: string }): null => {
      reservedDocLabels.delete(label);
      openDocLabels.add(label);
      return null;
    },
    close_window: none,
    window_ready: none,
    window_adopted: none,
    tab_drag_start: none,
    tab_drag_strips: none,
    tab_drag_float: ({ label }: { label: string }): null => {
      reservedDocLabels.delete(label);
      openDocLabels.add(label);
      return null;
    },
    tab_drag_held: none,
    tab_drag_release: none,
    r2_status: (): R2Status => store.r2,
    r2_save: ({ settings }: { settings: R2Settings }): Mutated<null> => {
      const { secret_access_key: secret, ...rest } = settings;
      store.r2 = { ...store.r2, ...rest, has_secret: store.r2.has_secret || !!secret };
      return mutated(null, [{ kind: "r2" }]);
    },
    r2_clear_secret: (): Mutated<null> => {
      store.r2 = { ...store.r2, has_secret: false };
      return mutated(null, [{ kind: "r2" }]);
    },
    r2_backup_now: (): Mutated<string> => mutated("lattice/2026-10-20T03-00-00Z.db.gz", [{ kind: "r2" }]),
    mobile_tailscale: (): TailscaleStatus => store.tailscale,
    mobile_tailscale_serve: ({ on }: { on: boolean }): Mutated<TailscaleStatus> => {
      store.tailscale = { ...store.tailscale, serves_port: on };
      return mutated(store.tailscale, [{ kind: "mobile" }]);
    },
    mobile_status: (): MobileStatus => {
      // The backend's pass starts after the command returns and ends later: only a later poll (not an immediate refetch) shows it.
      if (store.mobile.snapshot.enabled && store.mobile.snapshot.last_publish == null && snapshotPublishReady) {
        const url = store.mobile.snapshot.worker_url;
        store.mobile = {
          ...store.mobile,
          snapshot: { ...store.mobile.snapshot, last_publish: 1_790_000_000 },
          snapshot_url: `${url}/#t=${store.mobileToken}&l=library`,
          snapshot_qr: { width: 21, path: "M0 0h1v1h-1z" },
        };
      }
      return store.mobile;
    },
    mobile_save: ({ settings }: { settings: MobileSettings }): Mutated<MobileStatus> => {
      const on = settings.mode !== "off";
      const url = on ? `http://192.168.0.2:${settings.port}/#t=${store.mobileToken}` : null;
      store.mobile = { ...store.mobile, settings, running: on, url, qr: on ? { width: 21, path: "M0 0h1v1h-1z" } : null };
      return mutated(store.mobile, [{ kind: "mobile" }]);
    },
    mobile_snapshot_save: ({ settings, abandon }: { settings: SnapshotSettings; abandon: boolean }): Mutated<MobileStatus> => {
      // A bucket nothing reaches any more (named so in the tests): leaving it fails unless the reader gives it up.
      if (store.mobile.snapshot.bucket === "unreachable" && store.mobile.snapshot.enabled && !settings.enabled && !abandon) {
        throw '{"code":"mobile.leaveFailed","params":{"error":"R2 HTTP 403 Forbidden"}}';
      }
      const { secret_access_key: secret, ...rest } = settings;
      const has_secret = store.mobile.snapshot.has_secret || !!secret;
      if (settings.enabled && !(settings.account_id && settings.bucket && settings.access_key_id && has_secret && settings.worker_url)) {
        throw '{"code":"mobile.snapshotIncomplete","params":{}}';
      }
      snapshotPublishReady = false;
      setTimeout(() => {
        snapshotPublishReady = true;
      }, 200);
      store.mobile = {
        ...store.mobile,
        snapshot: { ...store.mobile.snapshot, ...rest, has_secret, last_publish: null },
        snapshot_url: null,
        snapshot_qr: null,
      };
      return mutated(store.mobile, [{ kind: "mobile" }]);
    },
    mobile_publish_now: (): Mutated<MobileStatus> => mutated(store.mobile, [{ kind: "mobile" }]),
    mobile_regenerate_token: (): Mutated<MobileStatus> => {
      store.mobileToken = `${store.mobileToken}x`;
      const url = store.mobile.url && `http://192.168.0.2:${store.mobile.settings.port}/#t=${store.mobileToken}`;
      store.mobile = { ...store.mobile, url };
      return mutated(store.mobile, [{ kind: "mobile" }]);
    },
    mcp_status: (): McpStatus => store.mcp,
    mcp_approvals: (): McpApproval[] => store.mcpApprovals,
    mcp_screen: () => {},
    mcp_answer: ({ id }: { id: number; allow: boolean }) => {
      store.mcpApprovals = store.mcpApprovals.filter((a) => a.id !== id);
    },
    mcp_edit: ({ edit }: { edit: McpEdit }): Mutated<McpEdited> => {
      const regs = store.mcp.registrations;
      const target = edit.kind === "create" ? edit.target : regs.find((r) => "id" in edit && r.id === edit.id)?.target;
      const { agent, copy, remove } = MCP_TARGETS[target ?? "other"];
      switch (edit.kind) {
        case "enable":
          store.mcp = { ...store.mcp, enabled: edit.on };
          break;
        case "create": {
          const name = edit.name.trim() || (agent ?? "");
          if (regs.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
            reject("mcp.nameTaken", { name });
          }
          const other = agent && regs.find((r) => r.target === edit.target);
          if (other) {
            reject("mcp.targetTaken", { agent, name: other.name });
          }
          const token = `t${++store.mcpTokens}`;
          const reg = { id: `r${store.mcpTokens}`, name, role: edit.role, target: edit.target, copy: copy(token), remove, sessions: [], calls: [] };
          store.mcp = { ...store.mcp, enabled: true, registrations: [...regs, reg] };
          break;
        }
        case "connect":
          store.mcp = { ...store.mcp, enabled: store.mcp.enabled || !!target };
          break;
        case "regenerate":
          store.mcp = { ...store.mcp, registrations: regs.map((r) => (r.id === edit.id ? { ...r, copy: copy(`t${++store.mcpTokens}`) } : r)) };
          break;
        case "set_role":
          store.mcp = { ...store.mcp, registrations: regs.map((r) => (r.id === edit.id ? { ...r, role: edit.role } : r)) };
          break;
        case "delete":
          store.mcp = { ...store.mcp, registrations: regs.filter((r) => r.id !== edit.id) };
          break;
      }
      const edited: McpEdited =
        !agent || edit.kind === "set_role"
          ? { status: store.mcp, agent: null }
          : { status: store.mcp, agent: store.mcpAgentError ? { kind: "failed", error: store.mcpAgentError } : { kind: "written" } };
      return mutated(edited, [{ kind: "mcp" }]);
    },
    pick_data_dir: () => null,
    open_data_dir: none,
    open_log_dir: none,
    unused_translations: (): number => unusedTranslations + moreUnused(),
    delete_unused_translations: (): number => {
      const n = unusedTranslations + moreUnused();
      unusedTranslations = 0;
      globals.__moreUnused = 0;
      return n;
    },
    set_data_dir: (): string => "C:\\Users\\e2e\\LatticeData",
    restart_app: none,
    update_info: (): UpdateInfo => ({ current: "0.1.0", configured: false, portable: false }),
    update_check: () => null,
    update_install: none,
  };

  /** Tauri's window and webview plugins, as the title bar and the page shortcuts use them. */
  const pluginHandlers: Record<string, () => unknown> = {
    "plugin:window|is_maximized": () => false,
    "plugin:window|is_fullscreen": () => false,
    "plugin:window|set_fullscreen": none,
    "plugin:window|minimize": none,
    "plugin:window|toggle_maximize": none,
    "plugin:window|close": none,
    "plugin:window|start_dragging": none,
    "plugin:window|set_focus": none,
    "plugin:window|set_title": none,
    "plugin:window|inner_position": () => ({ x: 0, y: 0 }),
    "plugin:webview|set_webview_focus": none,
  };

  /** What an agent's requests leave on the MCP server for registration `id`, as the app would then report it. */
  function mcpActivity(id: string, activity: Pick<McpRegistration, "sessions" | "calls">) {
    store.mcp = { ...store.mcp, registrations: store.mcp.registrations.map((r) => (r.id === id ? { ...r, ...activity } : r)) };
  }

  /** From now on, why the agents' settings cannot be changed (a coded message), or null: they can. */
  function mcpAgentError(error: string | null) {
    store.mcpAgentError = error;
  }

  /** The deletions agents wait on the user for, as the MCP server would then hold them. */
  function mcpApprovals(waiting: McpApproval[]) {
    store.mcpApprovals = waiting;
  }

  function handle(cmd: string, args: unknown): unknown {
    const h = (handlers as Record<string, (a: unknown) => unknown>)[cmd] ?? pluginHandlers[cmd];
    if (!h) {
      throw new Error(`unmocked command: ${cmd}`);
    }
    // Results cross the IPC boundary as JSON: callers never share the mock's objects.
    const out = h(args);
    if (out instanceof Promise) {
      return out.then((v: unknown): unknown => structuredClone(v ?? null));
    }
    return structuredClone(out ?? null);
  }

  /** Simulates a background enrichment job or external CLI process updating a vocab entry and emitting `data-changed`. */
  function completeVocabJob(id: number, patch: Partial<VocabEntry>, options: { externalProcess?: boolean; silent?: boolean } = {}): ChangeEnvelope {
    Object.assign(entry(id), patch);
    if (options.externalProcess) {
      dataVersion += 1;
      const envelope: ChangeEnvelope = { token: currentSyncToken(), changes: [{ kind: "vocab" }] };
      if (!options.silent) {
        emit("data-changed", envelope);
      }
      return envelope;
    }
    if (options.silent) {
      changeSeq += 1;
      return { token: currentSyncToken(), changes: [{ kind: "vocab" }] };
    }
    return emitDataChange([{ kind: "vocab" }]);
  }

  /** Simulates `overlay_vocab` capturing a word from an in-app browser page (returns `VocabAdded`, broadcasts `data-changed`). */
  function overlayVocabCapture(capture: VocabCapture): VocabAdded {
    const added = addVocabEntry(capture);
    emitDataChange([{ kind: "vocab" }]);
    return added;
  }

  /** Simulates a background feed poll or feed_filter job updating a feed row and broadcasting `data-changed`. */
  function completeFeedPoll(id: number, patch: Partial<FeedRow>, options: { externalProcess?: boolean; silent?: boolean } = {}): ChangeEnvelope {
    const f = feeds.find((x) => x.id === id);
    if (!f) {
      throw new Error(`no feed ${id}`);
    }
    Object.assign(f, patch);
    if (options.externalProcess) {
      dataVersion += 1;
      const envelope: ChangeEnvelope = { token: currentSyncToken(), changes: [{ kind: "feeds" }] };
      if (!options.silent) {
        emit("data-changed", envelope);
      }
      return envelope;
    }
    if (options.silent) {
      changeSeq += 1;
      return { token: currentSyncToken(), changes: [{ kind: "feeds" }] };
    }
    return emitDataChange([{ kind: "feeds" }]);
  }

  function setWindowOpen(label: string, open: boolean) {
    if (!/^doc-\d+$/.test(label)) {
      return;
    }
    reservedDocLabels.delete(label);
    if (open) {
      openDocLabels.add(label);
    } else {
      openDocLabels.delete(label);
    }
  }

  function holdChatAsk() {
    holdChatPromise = new Promise<void>((resolve) => {
      holdChatResolve = resolve;
    });
  }

  function releaseChatAsk() {
    const go = holdChatResolve;
    holdChatResolve = null;
    holdChatPromise = null;
    go?.();
  }

  return {
    handlers,
    pluginHandlers,
    mcpActivity,
    mcpAgentError,
    mcpApprovals,
    handle,
    emitDataChange,
    completeVocabJob,
    overlayVocabCapture,
    completeFeedPoll,
    setWindowOpen,
    holdChatAsk,
    releaseChatAsk,
  };
}

export type MockBackend = ReturnType<typeof createMockBackend>;

const defaultBackend = createMockBackend();
export const handlers = defaultBackend.handlers;
export type Command = keyof typeof handlers;
export const pluginHandlers = defaultBackend.pluginHandlers;
export const mcpActivity = defaultBackend.mcpActivity;
export const mcpAgentError = defaultBackend.mcpAgentError;
export const mcpApprovals = defaultBackend.mcpApprovals;
export const handle = defaultBackend.handle;
export const emitDataChange = defaultBackend.emitDataChange;
