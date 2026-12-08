import { invoke } from "@tauri-apps/api/core";
import type { DocActionId, PageKeys } from "./lib/keymap";
import type { DragStart, WindowGeom } from "./layout/tabDrag";
import type { Lang, T } from "./i18n/index.ts";

import type {
  ArticleFilter,
  ArticleKind,
  ArticleRow,
  ArticleSort,
  ArticleView,
  AutoSummarize,
  Bounds,
  ChainEntry,
  ChatBudget,
  ChatMessage,
  ChatScope,
  ChatThread,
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
  JobCount,
  JobOverview,
  LlmSettings,
  DetectedCli,
  ProviderHealth,
  LocalBackup,
  Mutated,
  NetworkSettings,
  OpmlFeed,
  OverlayLabels,
  PickedDir,
  Progress,
  R2Settings,
  McpApproval,
  Screen,
  McpEdit,
  McpEdited,
  McpStatus,
  MobileSettings,
  Note,
  NoteSave,
  Pad,
  PadSave,
  SaveSitePageInput,
  StudySiteProfile,
  StudySiteRow,
  StudySiteUpdate,
  MobileStatus,
  TailscaleStatus,
  R2Status,
  SnapshotSettings,
  Sticky,
  StickyKind,
  StickyOrigin,
  Reevaluated,
  RejectedEntry,
  RelevanceStatus,
  SearchResult,
  SearchKind,
  KnowledgeSearchResult,
  UserDocHit,
  ArticleEncounters,
  ComprehensionPrompt,
  ComprehensionFeedback,
  ExerciseHint,
  Settings,
  SyncToken,
  TagCount,
  UpdateInfo,
  VocabAdded,
  VocabCapture,
  VocabEntry,
  WorkbenchRow,
} from "./bindings";
export type * from "./bindings";

/** Where an API key comes from; the key itself never reaches the UI. */
export type KeySource = LlmSettings["openai_key"];
export type JobState = JobCount["state"];

/** An imported file (Markdown or PDF): no page to open, refetch or render. */
export const isLocal = (url: string) => url.startsWith("local:");

const PDF_PAGE = "http://lattice-pdf.localhost/";
/** The saved original of a PDF, which the Page view shows (`saved_pdf` in lib.rs). */
export const isPdfPage = (url: string) => url.startsWith(PDF_PAGE);
/** What the Page view opens: a PDF's saved original, whether it came from a file or a URL that may be gone; else the article's URL. */
export const pageUrl = (a: Pick<ArticleRow, "id" | "pdf" | "original_url">) => (a.pdf ? `${PDF_PAGE}${a.id}` : a.original_url);

/** The site shown for an article: its domain, or "local" for an imported file. */
export const siteOf = (a: Pick<ArticleRow, "domain">, t: T) => a.domain || t("common.local");

export type ChatAskStatus = { state: "pending" } | { state: "done"; threadId: number; message: ChatMessage } | { state: "failed"; error: string };

export const api = {
  saveUrl: (url: string) => invoke<Mutated<number>>("save_url", { url }),
  /** Saves the page a browser tab (by its webview key) shows, as rendered. */
  savePage: (tab: string) => invoke<Mutated<number>>("save_page", { tab }),
  reextractArticle: (id: number) => invoke<Mutated<number>>("reextract_article", { id }),
  /** Re-saves the article from its page as rendered in a hidden webview (background job). */
  renderArticle: (id: number) => invoke<Mutated<null>>("render_article", { id }),
  autoRender: () => invoke<boolean>("get_auto_render"),
  setAutoRender: (on: boolean) => invoke<Mutated<null>>("set_auto_render", { on }),
  logUiError: (message: string) => invoke<void>("log_ui_error", { message }),
  /** The stored image of an image block as a data: URL; null while not downloaded or not stored. */
  articleImage: (blockId: number) => invoke<string | null>("article_image", { blockId }),
  /** A site's icon as a data: URL; null while not fetched (a fetch is queued; `favicon-changed` follows) or when it has none. */
  favicon: (domain: string) => invoke<string | null>("favicon", { domain }),
  imageSettings: () => invoke<ImageSettings>("get_image_settings"),
  setImageSettings: (settings: ImageSettings) => invoke<Mutated<null>>("set_image_settings", { settings }),
  networkSettings: () => invoke<NetworkSettings>("get_network_settings"),
  setNetworkSettings: (settings: NetworkSettings) => invoke<Mutated<null>>("set_network_settings", { settings }),
  listArticles: (filter: ArticleFilter, sort?: ArticleSort) => invoke<ArticleRow[]>("list_articles", { filter, sort: sort ?? null }),
  listTags: () => invoke<TagCount[]>("list_tags"),
  setFavorite: (id: number, favorite: boolean) => invoke<Mutated<null>>("set_favorite", { id, favorite }),
  /** A blank title goes back to the one the app found. */
  setArticleTitle: (id: number, title: string) => invoke<Mutated<null>>("set_article_title", { id, title }),
  addTag: (id: number, name: string) => invoke<Mutated<null>>("add_tag", { id, name }),
  removeTag: (id: number, name: string) => invoke<Mutated<null>>("remove_tag", { id, name }),
  listGroups: () => invoke<GroupRow[]>("list_groups"),
  createGroup: (name: string) => invoke<Mutated<number>>("create_group", { name }),
  renameGroup: (id: number, name: string) => invoke<Mutated<null>>("rename_group", { id, name }),
  /** A blank description removes it. */
  setGroupDescription: (id: number, description: string) => invoke<Mutated<null>>("set_group_description", { id, description }),
  /** The group's articles stay in the library. */
  deleteGroup: (id: number) => invoke<Mutated<null>>("delete_group", { id }),
  groupAdd: (id: number, articles: number[]) => invoke<Mutated<null>>("group_add", { id, articles }),
  groupRemove: (id: number, articles: number[]) => invoke<Mutated<null>>("group_remove", { id, articles }),
  setArticleKind: (id: number, kind: ArticleKind) => invoke<Mutated<null>>("set_article_kind", { id, kind }),
  /** Archives inbox entries left alone longer than the setting; returns how many moved. */
  archiveStaleInbox: () => invoke<Mutated<number>>("archive_stale_inbox"),
  listStudySites: () => invoke<StudySiteRow[]>("list_study_sites"),
  getStudySite: (id: number) => invoke<StudySiteRow>("get_study_site", { id }),
  createStudySite: (name: string, urlPrefix: string, profile: StudySiteProfile) => invoke<Mutated<number>>("create_study_site", { name, urlPrefix, profile }),
  /** Fields left out stay. */
  updateStudySite: (id: number, update: StudySiteUpdate) => invoke<Mutated<null>>("update_study_site", { id, update }),
  /** The site's pages stay, unlinked. */
  deleteStudySite: (id: number) => invoke<Mutated<null>>("delete_study_site", { id }),
  /** "Continue from here"; null clears it. */
  setStudySiteResume: (id: number, url: string | null) => invoke<Mutated<null>>("set_study_site_resume", { id, url }),
  /** The page last read; never moves the resume point. */
  recordStudySiteVisit: (id: number, url: string) => invoke<Mutated<null>>("record_study_site_visit", { id, url }),
  /** Keeps a page read on a study site from its DOM; returns the article id. */
  saveSitePage: (input: SaveSitePageInput) => invoke<Mutated<number>>("save_site_page", { input }),
  /** Keeps the study site's page open in the tab from the DOM it shows, and records the visit. */
  captureSitePage: (tab: string, studySiteId: number) => invoke<Mutated<number>>("capture_site_page", { tab, studySiteId }),
  listWorkbenches: () => invoke<WorkbenchRow[]>("list_workbenches"),
  getWorkbench: (id: number) => invoke<WorkbenchRow>("get_workbench", { id }),
  createWorkbench: (name: string) => invoke<Mutated<number>>("create_workbench", { name }),
  renameWorkbench: (id: number, name: string) => invoke<Mutated<null>>("rename_workbench", { id, name }),
  setWorkbenchDescription: (id: number, description: string) => invoke<Mutated<null>>("set_workbench_description", { id, description }),
  setWorkbenchLayout: (id: number, layout: string | null) => invoke<Mutated<null>>("set_workbench_layout", { id, layout }),
  /** Saves the pad written from `revision`, unless a newer save landed (`newer`). */
  setWorkbenchPad: (id: number, body: string, revision: number) => invoke<Mutated<PadSave>>("set_workbench_pad", { id, body, revision }),
  appendWorkbenchPad: (id: number, text: string) => invoke<Mutated<Pad>>("append_workbench_pad", { id, text }),
  /** The desk's articles stay in the library; the scratch desk is refused. */
  deleteWorkbench: (id: number) => invoke<Mutated<null>>("delete_workbench", { id }),
  workbenchAddArticles: (id: number, articles: number[]) => invoke<Mutated<null>>("workbench_add_articles", { id, articles }),
  workbenchRemoveArticles: (id: number, articles: number[]) => invoke<Mutated<null>>("workbench_remove_articles", { id, articles }),
  listConcepts: () => invoke<ConceptRow[]>("list_concepts"),
  getConcept: (id: number) => invoke<ConceptRow>("get_concept", { id }),
  createConcept: (input: ConceptInput) => invoke<number>("create_concept", { input }),
  updateConcept: (id: number, input: ConceptInput) => invoke<void>("update_concept", { id, input }),
  /** Adds `text` after the definition. */
  appendConceptNote: (id: number, text: string) => invoke<ConceptRow>("append_concept_note", { id, text }),
  deleteConcept: (id: number) => invoke<void>("delete_concept", { id }),
  recordConceptEncounter: (id: number, recalled: boolean) => invoke<ConceptRow>("record_concept_encounter", { id, recalled }),
  getArticle: (id: number) => invoke<ArticleView | null>("get_article", { id }),
  /** Removes the article with its HTML, blocks, translations only it uses, summaries, images and jobs. */
  deleteArticles: (ids: number[]) => invoke<Mutated<number>>("delete_articles", { ids }),
  translateArticle: (id: number) => invoke<Mutated<null>>("translate_article", { id }),
  /** Articles with a translate job queued or running, for the list's label. */
  translationStatus: () => invoke<Progress[]>("translation_status"),
  /** Drops the article's translations for its current target and translates every block again. */
  retranslateArticle: (id: number) => invoke<Mutated<null>>("translate_article", { id, fresh: true }),
  /** `on`: automatic translation of this article is off, and what it has queued or running is taken back. */
  setTranslateManual: (id: number, on: boolean) => invoke<Mutated<null>>("set_translate_manual", { id, on }),
  summarizeArticle: (id: number) => invoke<Mutated<null>>("summarize_article", { id }),
  syncToken: () => invoke<SyncToken>("sync_token"),
  vocabAdd: (capture: VocabCapture) => invoke<Mutated<VocabAdded>>("vocab_add", { capture }),
  vocabList: () => invoke<VocabEntry[]>("vocab_list"),
  vocabSetMeaning: (id: number, meaning: string) => invoke<Mutated<null>>("vocab_set_meaning", { id, meaning }),
  vocabSuspend: (id: number, suspended: boolean) => invoke<Mutated<null>>("vocab_suspend", { id, suspended }),
  vocabDelete: (id: number) => invoke<Mutated<null>>("vocab_delete", { id }),
  vocabRecordEncounter: (id: number, recalled: boolean) => invoke<Mutated<null>>("vocab_record_encounter", { id, recalled }),
  /** Words read without a flip to the translation; returns the ones that graduated. */
  vocabRecordCleanReads: (ids: number[]) => invoke<Mutated<number[]>>("vocab_record_clean_reads", { ids }),
  /** A sentence flipped to its translation: the word becomes a candidate. */
  vocabRecordFlipSignal: (capture: VocabCapture) => invoke<Mutated<VocabAdded>>("vocab_record_flip_signal", { capture }),
  /** Asks the LLM again about a failed word. */
  vocabRetry: (id: number) => invoke<Mutated<null>>("vocab_retry", { id }),
  /** Writes an Anki-importable CSV into the exports folder; returns its path. */
  exportVocabCsv: () => invoke<string>("export_vocab_csv"),
  search: (query: string, articles: number[]) => invoke<SearchResult>("search_blocks", { query, articles }),
  /** Articles and the user's own writing (stickies, notes, workbench pads, concepts); `articles` scopes both. */
  searchKnowledge: (query: string, kind: SearchKind, articles?: number[]) =>
    invoke<KnowledgeSearchResult>("search_knowledge", { query, kind, articles: articles ?? null }),
  /** What the user wrote before that is close to an article, by local embeddings only. */
  relatedKnowledge: (articleId: number) => invoke<UserDocHit[]>("related_knowledge", { articleId }),
  /** The concepts named in an article and the words due for review in it. */
  articleEncounters: (articleId: number) => invoke<ArticleEncounters>("article_encounters", { articleId }),
  /** One Feynman-style question on the article; nothing is stored. */
  comprehensionQuestion: (articleId: number, includeEdgeCase: boolean) => invoke<ComprehensionPrompt>("comprehension_question", { articleId, includeEdgeCase }),
  comprehensionEvaluate: (articleId: number, question: string, answer: string, edgeCasePrompt: string | null) =>
    invoke<ComprehensionFeedback>("comprehension_evaluate", { articleId, question, answer, edgeCasePrompt }),
  /** `level` 1 to 3: the direction, the concepts, pseudocode. */
  exerciseHint: (articleId: number, level: number, stuckNote: string | null) => invoke<ExerciseHint>("exercise_hint", { articleId, level, stuckNote }),
  chatAsk: (threadId: number | null, question: string, scope: ChatScope, llm: ChainEntry | null, requestId?: string) =>
    invoke<ChatMessage>("chat_ask", { threadId, question, scope, llm, ...(requestId && { requestId }) }),
  chatAskStatus: (requestId: string) => invoke<ChatAskStatus | null>("chat_ask_status", { requestId }),
  chatThreads: () => invoke<ChatThread[]>("chat_threads"),
  chatMessages: (threadId: number) => invoke<ChatMessage[]>("chat_messages", { threadId }),
  chatDeleteThread: (threadId: number) => invoke<void>("chat_delete_thread", { threadId }),
  /** Asks about a passage of an article, or of the answer of a sticky's message, and stores the answer as a sticky; `stickies-changed` with the article id follows. */
  stickyAsk: (ask: {
    articleId: number;
    blockId: number | null;
    parent: number | null;
    origin: StickyOrigin;
    kind: StickyKind;
    quote: string;
    /** The text right before and after the passage where it was selected. */
    quotePrefix: string | null;
    quoteSuffix: string | null;
    question: string;
  }) => invoke<Sticky>("sticky_ask", ask),
  /** Asks on in a sticky and stores the answer there; `stickies-changed` follows. */
  stickyFollowUp: (ask: { id: number; question: string }) => invoke<Sticky>("sticky_follow_up", ask),
  /** A draft for the article's memo of what the sticky says; nothing is stored. */
  stickyNoteDraft: (id: number) => invoke<string>("sticky_note_draft", { id }),
  listStickies: (articleId: number) => invoke<Sticky[]>("list_stickies", { articleId }),
  deleteSticky: (id: number) => invoke<void>("delete_sticky", { id }),
  chatBudget: () => invoke<ChatBudget>("get_chat_budget"),
  setChatBudget: (budget: ChatBudget) => invoke<Mutated<null>>("set_chat_budget", { budget }),
  autoSummarize: () => invoke<AutoSummarize>("get_auto_summarize"),
  setAutoSummarize: (mode: AutoSummarize) => invoke<Mutated<null>>("set_auto_summarize", { mode }),
  setRead: (id: number, read: boolean) => invoke<Mutated<null>>("set_read", { id, read }),
  markRead: (ids: number[]) => invoke<Mutated<number>>("mark_read", { ids }),
  dbPath: () => invoke<string>("db_path"),
  settings: () => invoke<Settings>("get_settings"),
  llmSettings: () => invoke<LlmSettings>("get_llm_settings"),
  llmHealth: () => invoke<ProviderHealth[]>("llm_health"),
  /** CLI providers whose programs are on PATH; only looks for the files. */
  detectLocalClis: () => invoke<DetectedCli[]>("detect_local_clis"),
  setLlmChain: (chain: ChainEntry[]) => invoke<Mutated<null>>("set_llm_chain", { chain }),
  setApiKey: (kind: "openai" | "gemini" | "anthropic", key: string | null) => invoke<Mutated<null>>("set_api_key", { kind, key }),
  backup: () => invoke<LocalBackup>("backup_db"),
  /** Native folder picker; null when cancelled. `has_data`: the folder already holds a Lattice database. */
  pickDataDir: () => invoke<PickedDir | null>("pick_data_dir"),
  openDataDir: () => invoke<void>("open_data_dir"),
  openLogDir: () => invoke<void>("open_log_dir"),
  unusedTranslations: () => invoke<number>("unused_translations"),
  deleteUnusedTranslations: () => invoke<number>("delete_unused_translations"),
  /** Uses the picked folder from the next start, copying the current data there or switching to the data in it. */
  setDataDir: (copy: boolean) => invoke<string>("set_data_dir", { copy }),
  restart: () => invoke<void>("restart_app"),
  setBackupKeep: (keep: number) => invoke<Mutated<null>>("set_backup_keep", { keep }),
  importUrls: (text: string) => invoke<Mutated<ImportSummary>>("import_urls", { text }),
  /** Imports Markdown as an article; the same text again returns the existing one. `name`: the file it came from, dropped or pasted. */
  importMarkdown: (text: string, name?: string, manual = false) => invoke<Mutated<number>>("import_markdown", { text, name, manual }),
  /** Opens a file dialog (in the backend); null when cancelled. */
  importMarkdownFile: (manual = false) => invoke<Mutated<number | null>>("import_markdown_file", { manual }),
  /** A PDF picked, dropped or pasted: the raw bytes as the body, the name in a header (headers are ASCII). */
  importPdfBytes: (bytes: Uint8Array, name: string, manual = false) =>
    invoke<Mutated<number>>("import_pdf_bytes", bytes, { headers: { "x-file-name": encodeURIComponent(name), "x-translate-manual": String(manual) } }),
  /** An EPUB, sent as a PDF is. */
  importEpubBytes: (bytes: Uint8Array, name: string, manual = false) =>
    invoke<Mutated<number>>("import_epub_bytes", bytes, { headers: { "x-file-name": encodeURIComponent(name), "x-translate-manual": String(manual) } }),
  /** The unread count for the taskbar badge (shown unless switched off). */
  setUnreadBadge: (count: number) => invoke<void>("set_unread_badge", { count }),
  taskbarBadge: () => invoke<boolean>("get_taskbar_badge"),
  setTaskbarBadge: (on: boolean) => invoke<Mutated<null>>("set_taskbar_badge", { on }),
  /** Whether Windows launches the app at sign-in (read from the OS, not the DB). */
  autostart: () => invoke<boolean>("get_autostart"),
  setAutostart: (on: boolean) => invoke<Mutated<null>>("set_autostart", { on }),
  /** Whether closing the main window leaves Lattice running in the tray. */
  closeToTray: () => invoke<boolean>("get_close_to_tray"),
  setCloseToTray: (on: boolean) => invoke<Mutated<null>>("set_close_to_tray", { on }),
  /** The display language; null until the UI first stores the one it detected. */
  uiLanguage: () => invoke<Lang | null>("get_ui_language"),
  setUiLanguage: (lang: Lang) => invoke<void>("set_ui_language", { lang }),
  /** The library's copies of the UI preferences in `src/lib/prefs.ts`: a key with no row is missing. */
  uiPrefs: (keys: readonly string[]) => invoke<Record<string, string>>("get_ui_prefs", { keys }),
  setUiPrefs: (prefs: Record<string, string>) => invoke<void>("set_ui_prefs", { prefs }),
  articleForUrl: (url: string) => invoke<ArticleRow | null>("article_for_url", { url }),
  /** The articles this window shows: the reserved job slot works on them first. */
  setArticlesOnScreen: (ids: number[]) => invoke<void>("set_articles_on_screen", { ids }),
  /** Refused, with the memo as stored, when another save landed since `revision`; `note-changed` follows a save that lands. */
  setArticleNote: (id: number, body: string, revision: number) => invoke<NoteSave>("set_article_note", { id, body, revision }),
  /** `text` after the memo as stored, a blank line between; `note-changed` follows. */
  appendArticleNote: (id: number, text: string) => invoke<Note>("append_article_note", { id, text }),
  setRelevance: (id: number, score: number | null) => invoke<Mutated<null>>("set_relevance", { id, score }),
  /** 翻訳エンジン and the local translation server's URL. */
  translateEngine: () => invoke<EngineSettings>("get_translate_engine"),
  /** Resolves to the URL as stored, without a trailing / or /v1. */
  setTranslateEngine: (engine: EngineKind, localUrl: string) => invoke<Mutated<string>>("set_translate_engine", { engine, localUrl }),
  /** The model the translation server at `url` has loaded; rejects with why it cannot be reached. */
  checkTranslateLocal: (url: string) => invoke<string>("check_translate_local", { url }),
  translateKeepTerms: () => invoke<boolean>("get_translate_keep_terms"),
  setTranslateKeepTerms: (on: boolean) => invoke<Mutated<null>>("set_translate_keep_terms", { on }),
  translateForm: () => invoke<Form | null>("get_translate_form"),
  setTranslateForm: (form: Form | null) => invoke<Mutated<null>>("set_translate_form", { form }),
  /** 保存した記事を自動で翻訳 (off by default). */
  autoTranslate: () => invoke<boolean>("get_auto_translate"),
  setAutoTranslate: (on: boolean) => invoke<Mutated<null>>("set_auto_translate", { on }),
  autoTranslateOwnLanguage: () => invoke<boolean>("get_auto_translate_own_language"),
  setAutoTranslateOwnLanguage: (on: boolean) => invoke<Mutated<null>>("set_auto_translate_own_language", { on }),
  /** 翻訳しないサイト: one host per line. */
  pageTranslateSkipSites: () => invoke<string>("get_page_translate_skip_sites"),
  setPageTranslateSkipSites: (text: string) => invoke<Mutated<string>>("set_page_translate_skip_sites", { text }),
  translateParallel: () => invoke<number>("get_translate_parallel"),
  setTranslateParallel: (n: number) => invoke<Mutated<null>>("set_translate_parallel", { n }),
  translateInstructions: () => invoke<string>("get_translate_instructions"),
  setTranslateInstructions: (text: string) => invoke<Mutated<null>>("set_translate_instructions", { text }),
  /** The built-in translation prompt (English to Japanese, current term mode) that the instructions extend. */
  translationPrompt: () => invoke<string>("get_translation_prompt"),
  customInstructions: () => invoke<CustomInstructions>("get_custom_instructions"),
  setCustomInstructions: (settings: CustomInstructionsPatch) => invoke<Mutated<CustomInstructions>>("set_custom_instructions", { settings }),
  classifyArticle: (id: number) => invoke<Mutated<null>>("classify_article", { id }),
  classifyUnclassified: () => invoke<Mutated<number>>("classify_unclassified"),
  autoClassify: () => invoke<boolean>("get_auto_classify"),
  setAutoClassify: (on: boolean) => invoke<Mutated<null>>("set_auto_classify", { on }),
  relevanceStatus: () => invoke<RelevanceStatus>("relevance_status"),
  setAutoRelevance: (on: boolean) => invoke<Mutated<null>>("set_auto_relevance", { on }),
  setRelevanceThreshold: (min: number) => invoke<Mutated<null>>("set_relevance_threshold", { min }),
  /** The given articles, or (null) every article whose score is missing or stale. Returns how many were queued. */
  rescoreRelevance: (ids: number[] | null) => invoke<Mutated<number>>("rescore_relevance", { ids }),
  listFeeds: () => invoke<FeedRow[]>("list_feeds"),
  /** `folder` puts the feed in it, new or already subscribed. */
  addFeed: (url: string, folder: number | null = null) => invoke<Mutated<number>>("add_feed", { url, folder }),
  listFeedFolders: () => invoke<FolderRow[]>("list_feed_folders"),
  createFeedFolder: (name: string) => invoke<Mutated<number>>("create_feed_folder", { name }),
  renameFeedFolder: (id: number, name: string) => invoke<Mutated<null>>("rename_feed_folder", { id, name }),
  /** Its feeds stay, without a folder. */
  deleteFeedFolder: (id: number) => invoke<Mutated<null>>("delete_feed_folder", { id }),
  reorderFeedFolders: (ids: number[]) => invoke<Mutated<null>>("reorder_feed_folders", { ids }),
  /** `ids` first in `folder` (null: the feeds in none), in this order, moved there from any other folder (H26). */
  reorderFeeds: (folder: number | null, ids: number[]) => invoke<Mutated<null>>("reorder_feeds", { folder, ids }),
  /** `folder` null takes the feeds out of their folders; moved ones go last there. */
  moveFeedsToFolder: (feeds: number[], folder: number | null) => invoke<Mutated<null>>("move_feeds_to_folder", { feeds, folder }),
  /** The feeds of an OPML file with their folders (created by name); subscribing is `addFeed`'s. */
  importOpml: (xml: string) => invoke<Mutated<OpmlFeed[]>>("import_opml", { xml }),
  /** Writes <data>/exports/lattice-feeds-<UTC>.opml and returns its path. */
  exportOpml: () => invoke<string>("export_opml"),
  discoverFeeds: (url: string) => invoke<FeedCandidate[]>("discover_feeds", { url }),
  removeFeed: (id: number) => invoke<Mutated<null>>("remove_feed", { id }),
  refreshFeeds: () => invoke<Mutated<number>>("refresh_feeds"),
  /** null or blank goes back to the feed's own title. */
  renameFeed: (id: number, name: string | null) => invoke<Mutated<null>>("rename_feed", { id, name }),
  /** Image bytes (PNG, JPEG, GIF, WebP, ICO or SVG, 1 MB at most), or null for the site's favicon. */
  setFeedIcon: (id: number, bytes: number[] | null) => invoke<Mutated<null>>("set_feed_icon", { id, bytes }),
  /** The user's icon for a feed as a data: URL; null when it has none. */
  feedIcon: (id: number) => invoke<string | null>("feed_icon", { id }),
  /** feedId null: the global defaults. */
  feedFilter: (feedId: number | null) => invoke<FeedFilter>("get_feed_filter", { feedId }),
  setFeedFilter: (feedId: number | null, filter: FeedFilter) => invoke<Mutated<null>>("set_feed_filter", { feedId, filter }),
  feedRejected: (feedId: number) => invoke<RejectedEntry[]>("feed_rejected", { feedId }),
  /** Returns how many articles were queued (0 when it was saved already). */
  importRejected: (feedId: number, url: string) => invoke<Mutated<number>>("import_rejected", { feedId, url }),
  /** One feed's rejected entries, or (null) every feed's, through the current filters. */
  reevaluateRejected: (feedId: number | null) => invoke<Mutated<Reevaluated>>("reevaluate_rejected", { feedId }),
  jobOverview: () => invoke<JobOverview>("job_overview"),
  retryJob: (id: number) => invoke<boolean>("retry_job", { id }),
  retryFailedJobs: (jobType: string | null) => invoke<number>("retry_failed_jobs", { jobType }),
  cancelJob: (id: number) => invoke<boolean>("cancel_job", { id }),
  /** Writes a JSON-lines export and returns its path. */
  /** `group`: only that group's articles. */
  exportJson: (group: number | null = null) => invoke<string>("export_json", { group }),
  /** Writes the shortcuts file the UI made and returns its path. */
  exportShortcuts: (json: string) => invoke<string>("export_shortcuts", { json }),
};

/**
 * The in-app browser: one native child webview per visible Page tab, positioned over its placeholder
 * element in whichever window calls. `tab` is the tab's webview key (`PageTab.key`).
 */
export const browser = {
  /**
   * `focusText`: a passage to centre once loaded, which loads the page again; else `place`, where its article was left, once
   * loaded. `fromReader`: the page comes back in the webview its Reader kept, which goes to `place` (or its top) with no load.
   * True when the page loads; false when the webview already shows it.
   */
  open: (tab: string, url: string, bounds: Bounds, focusText?: string, place?: { text: string; at: number }, fromReader = false) =>
    invoke<boolean>("browser_open", { tab, url, bounds, focusText: focusText ?? null, place: place ?? null, fromReader }),
  /** Also shows the webview, in the calling window. False when the tab has none (evicted or restored): open it again. */
  setBounds: (tab: string, bounds: Bounds) => invoke<boolean>("browser_set_bounds", { tab, bounds }),
  /** Mutes the page too, unless `covered`: an app overlay lies over the tab, which shows a still of the page meanwhile. */
  hide: (tab: string, covered = false) => invoke<void>("browser_hide", { tab, covered }),
  close: (tab: string) => invoke<void>("browser_close", { tab }),
  /** The calling window's UI has started with these Page tabs: its webviews of any other tab close. */
  retain: (keep: string[]) => invoke<void>("browser_retain", { keep }),
  /** PNG data URL of the page as drawn (Windows); null elsewhere. */
  capture: (tab: string) => invoke<string | null>("browser_capture", { tab }),
  go: (tab: string, action: "back" | "forward" | "reload") => invoke<void>("browser_go", { tab, action }),
  setTranslation: (enabled: boolean, percent: number | null, labels: OverlayLabels, smartMix: boolean) =>
    invoke<void>("browser_set_translation", { enabled, percent, labels, smartMix }),
  setKeys: (keys: PageKeys) => invoke<void>("browser_set_keys", { keys }),
  /** Gives the page's webview the keyboard. */
  focus: (tab: string) => invoke<void>("browser_focus", { tab }),
  /** Runs one of the document's own actions (`local` in the key map) in the page. */
  runDoc: (key: string, action: DocActionId, count: number) => invoke<void>("browser_run_doc", { key, action, count }),
  repeatKeys: (key: string, first: string) => invoke<void>("browser_repeat_keys", { key, first }),
};

/**
 * Pop-out windows (G52): `open` also brings an open one to the front; `close` closes the calling
 * pop-out. A pop-out is created hidden and shown once it says `ready` (its UI has mounted).
 */
export const windows = {
  reserveLabel: (avoid: string[] = []) => invoke<{ label: string; token: number }>("reserve_doc_label", { avoid }),
  releaseLabel: (label: string, token: number) => invoke<void>("release_doc_label", { label, token }),
  open: (label: string) => invoke<void>("open_window", { label }),
  close: () => invoke<void>("close_window"),
  ready: () => invoke<void>("window_ready"),
  /** Resolves once this window may mount: at once, or for the spare kept ready hidden, when a tab or document is sent to it. */
  adopted: () => invoke<void>("window_adopted"),
};

/** Tab drags across windows, which the backend runs (design-review §26, `src/layout/tabDrag.ts`). */
export const tabDrag = {
  start: (start: DragStart) => invoke<void>("tab_drag_start", { start }),
  /** This window's strips, while a drag is on. */
  strips: (geom: WindowGeom) => invoke<void>("tab_drag_strips", { geom }),
  /** The dragged tab was torn off into new document window `label` (its layout stored): the backend creates and places it. */
  float: (label: string) => invoke<void>("tab_drag_float", { label }),
  /** A tab sent to this window during the drag is in its layout now: the drag goes on from here. */
  held: () => invoke<void>("tab_drag_held"),
  /** The button came up, or Escape (`cancel`: the tab goes back). */
  release: (cancel: boolean) => invoke<void>("tab_drag_release", { cancel }),
};

/** Automatic backup to Cloudflare R2. */
export const r2 = {
  status: () => invoke<R2Status>("r2_status"),
  save: (settings: R2Settings) => invoke<Mutated<null>>("r2_save", { settings }),
  clearSecret: () => invoke<Mutated<null>>("r2_clear_secret"),
  backupNow: () => invoke<Mutated<string>>("r2_backup_now"),
};

/** AI agents reaching the library over MCP (design-review §23). */
export const mcp = {
  status: () => invoke<McpStatus>("mcp_status"),
  edit: (edit: McpEdit) => invoke<Mutated<McpEdited>>("mcp_edit", { edit }),
  /** Deletions an agent asks for, waiting for the user's answer, oldest first. */
  approvals: () => invoke<McpApproval[]>("mcp_approvals"),
  answer: (id: number, allow: boolean) => invoke<void>("mcp_answer", { id, allow }),
  /** What the calling window shows, for an agent's `current`. */
  screen: (screen: Screen) => invoke<void>("mcp_screen", { screen }),
};

/** Reading on a phone (G47). */
export const mobile = {
  status: () => invoke<MobileStatus>("mobile_status"),
  save: (settings: MobileSettings) => invoke<Mutated<MobileStatus>>("mobile_save", { settings }),
  regenerateToken: () => invoke<Mutated<MobileStatus>>("mobile_regenerate_token"),
  saveSnapshot: (settings: SnapshotSettings, abandon = false) => invoke<Mutated<MobileStatus>>("mobile_snapshot_save", { settings, abandon }),
  publishNow: () => invoke<Mutated<MobileStatus>>("mobile_publish_now"),
  tailscale: () => invoke<TailscaleStatus>("mobile_tailscale"),
  tailscaleServe: (on: boolean) => invoke<Mutated<TailscaleStatus>>("mobile_tailscale_serve", { on }),
};

/** In-place updates from the GitHub releases. */
export const updates = {
  info: () => invoke<UpdateInfo>("update_info"),
  /** The newer version, or null when this one is the latest. */
  check: () => invoke<string | null>("update_check"),
  /** Downloads and installs, then the app restarts; `update-progress` events report the download. */
  install: () => invoke<void>("update_install"),
};
