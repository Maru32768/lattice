//! The operations the CLI and the app's MCP server share. `Op` is parsed from command-line arguments
//! (clap) and from MCP tool calls (serde, `{"name": ..., "arguments": {...}}`) alike, and every
//! operation answers with JSON plus a plain-text rendering of the same result.

use std::sync::Arc;

use clap::Subcommand;
use lattice_core::article_ref::{ArticleRef, scope_ref};
use lattice_core::chain::LlmChain;
use lattice_core::chat::{self, Scope};
use lattice_core::embed::LocalE5;
use lattice_core::ir::BlockKind;
use lattice_core::jobs::{self, LOCAL_JOBS, NET_JOBS, Providers};
use lattice_core::mcp::Role;
use lattice_core::mobile::Effects;
use lattice_core::msg;
use lattice_core::search::{KnowledgeSearchHit, SearchKind};
use lattice_core::store::ArticleKind;
use lattice_core::store::{ArticleFilter, ArticleRow, ArticleSort, Store, StoredBlock};
use lattice_core::study_sites::{StudySiteProfile, StudySiteUpdate};
use lattice_core::url_norm::normalize;
use lattice_core::user_docs::{UserDoc, UserDocKind};
use lattice_core::{concepts, feed_folders, feeds, ingest, job_status, relevance, search, stickies, study_sites, summarize, translate, workbenches};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

const SEARCH_LIMIT: usize = 20;
const LIST_LIMIT: usize = 50;
/// Chat answers with mode "none" carry the app's coded message; this is its English text.
const NO_SOURCES: &str = "Nothing in the saved articles in this scope relates to the question. Try a wider scope, or ask it another way.";

fn search_limit() -> usize {
    SEARCH_LIMIT
}

fn list_limit() -> usize {
    LIST_LIMIT
}

#[derive(Debug, Subcommand, Deserialize)]
#[serde(tag = "name", content = "arguments", rename_all = "snake_case", deny_unknown_fields)]
pub enum Op {
    /// Hybrid search (full text and meaning) over the saved articles and the user's own writing: stickies, article notes,
    /// workbench pads and concepts
    Search {
        query: String,
        /// all (articles and the user's writing, theirs first among equals), notes (stickies, article notes, workbench pads),
        /// concepts or articles
        #[arg(long, default_value = "all")]
        #[serde(default)]
        kind: SearchKind,
        /// all, unread, favorites, inbox, library, archived, site_page, tag:NAME, feed:ID, feed:none, folder:ID, workbench:ID, site:ID, important[:MIN], article:ID[,ID...], lattice:workbench/ID, lattice:feed/ID, lattice:folder/ID or lattice:site/ID
        #[arg(long)]
        #[serde(default)]
        scope: Option<String>,
        #[arg(long, default_value_t = SEARCH_LIMIT)]
        #[serde(default = "search_limit")]
        limit: usize,
    },
    /// One article: metadata, summary and text
    Get {
        /// Article id, or a reference copied in Lattice: lattice:article/ID, lattice:article/ID#bBLOCK or lattice:article/ID#bFROM-bTO
        /// (only those blocks, with ids)
        id: ArticleRef,
        /// The blocks with their ids instead of the joined text
        #[arg(long)]
        #[serde(default)]
        blocks: bool,
        /// Include the stored translation
        #[arg(long)]
        #[serde(default)]
        translation: bool,
        /// Include the stickies: passages the user asked about, with the questions and answers
        #[arg(long)]
        #[serde(default)]
        stickies: bool,
    },
    /// Saved articles, newest first
    List {
        /// all, unread, favorites, inbox, library, archived, site_page, tag:NAME, feed:ID, feed:none, folder:ID, workbench:ID, site:ID, important[:MIN], article:ID[,ID...], lattice:workbench/ID, lattice:feed/ID, lattice:folder/ID or lattice:site/ID
        #[arg(long)]
        #[serde(default)]
        scope: Option<String>,
        #[arg(long, default_value_t = LIST_LIMIT)]
        #[serde(default = "list_limit")]
        limit: usize,
    },
    /// An article's stored summary
    Summary { id: i64 },
    /// Tags with their article counts
    Tags {},
    /// Subscribed feeds
    Feeds {},
    /// Workbenches (the scratch desk and the named ones) with their ids, article counts and descriptions (for --scope workbench:ID)
    Workbenches {},
    /// One workbench: its description, its pad of notes and its articles
    GetWorkbench { id: i64 },
    /// The user's concepts, by name; with --query only those that mention it
    Concepts {
        #[arg(long)]
        #[serde(default)]
        query: Option<String>,
    },
    /// One concept in full, by --id or --name (or an alias)
    GetConcept {
        #[arg(long)]
        #[serde(default)]
        id: Option<i64>,
        #[arg(long)]
        #[serde(default)]
        name: Option<String>,
    },
    /// Study sites: sites read like a book, with where to continue and how many pages were kept (for --scope site:ID)
    StudySites {},
    /// Queued, running and failed background jobs
    Jobs {},
    /// What the user has open in the app: not a command, since only the app knows
    #[command(skip)]
    Current {},
    /// Ask a question answered from saved articles, with citations (uses the app's LLM chain)
    Ask {
        question: String,
        /// all, unread, favorites, inbox, library, archived, site_page, tag:NAME, feed:ID, feed:none, folder:ID, workbench:ID, site:ID, important[:MIN], article:ID[,ID...], lattice:workbench/ID, lattice:feed/ID, lattice:folder/ID or lattice:site/ID
        #[arg(long)]
        #[serde(default)]
        scope: Option<String>,
    },
    /// Save a URL: queues its fetch for the app (needs --allow-write)
    Save {
        url: String,
        /// Fetch and index it here now instead of waiting for the app
        #[arg(long)]
        #[serde(default)]
        run: bool,
    },
    /// Add a tag to an article (needs --allow-write)
    Tag { id: i64, name: String },
    /// Mark an article as read (needs --allow-write)
    Read { id: i64 },
    /// Mark an article as a favorite (needs --allow-write)
    Favorite { id: i64 },
    /// Remove a tag from an article (needs --allow-write)
    Untag { id: i64, name: String },
    /// Mark an article as unread (needs --allow-write)
    Unread { id: i64 },
    /// Take an article out of the favorites (needs --allow-write)
    Unfavorite { id: i64 },
    /// Give an article your own title; an empty one goes back to the title Lattice found (needs --allow-write)
    RenameArticle { id: i64, title: String },
    /// Create a workbench (needs --allow-write)
    CreateWorkbench { name: String },
    /// Rename a workbench; the scratch desk keeps its name (needs --allow-write)
    RenameWorkbench { id: i64, name: String },
    /// Say what a workbench is for; an empty description removes it (needs --allow-write)
    SetWorkbenchDescription { id: i64, description: String },
    /// Replace a workbench's pad written from --revision (get-workbench shows it), unless it was saved since; emptying a
    /// pad that has notes needs --allow-delete (needs --allow-write)
    SetWorkbenchPad {
        id: i64,
        body: String,
        #[arg(long)]
        revision: i64,
    },
    /// Add text to the end of a workbench's pad (needs --allow-write)
    AppendWorkbenchPad { id: i64, text: String },
    /// Put an article on a workbench (needs --allow-write)
    AddToWorkbench { workbench: i64, article: i64 },
    /// Take an article off a workbench; it stays in the library (needs --allow-write)
    RemoveFromWorkbench { workbench: i64, article: i64 },
    /// Create a concept (needs --allow-write)
    CreateConcept {
        name: String,
        /// Other names it goes by (repeat --aliases for each)
        #[arg(long)]
        #[serde(default)]
        aliases: Vec<String>,
        #[arg(long, default_value = "")]
        #[serde(default)]
        definition: String,
        #[arg(long, default_value = "")]
        #[serde(default)]
        edge_cases: String,
    },
    /// Change a concept; what is left out stays, and emptying its definition or edge cases needs --allow-delete (needs --allow-write)
    UpdateConcept {
        id: i64,
        #[arg(long)]
        #[serde(default)]
        name: Option<String>,
        /// Replaces the aliases (repeat --aliases for each)
        #[arg(long)]
        #[serde(default)]
        aliases: Option<Vec<String>>,
        #[arg(long)]
        #[serde(default)]
        definition: Option<String>,
        #[arg(long)]
        #[serde(default)]
        edge_cases: Option<String>,
    },
    /// Add text to the end of a concept's definition (needs --allow-write)
    AppendConceptNote { id: i64, text: String },
    /// Register a study site by its URL prefix (needs --allow-write)
    CreateStudySite { name: String, url_prefix: String },
    /// Change a study site; what is left out stays (needs --allow-write)
    UpdateStudySite {
        id: i64,
        #[arg(long)]
        #[serde(default)]
        name: Option<String>,
        #[arg(long)]
        #[serde(default)]
        url_prefix: Option<String>,
        /// Single keys go to the page (a web IDE)
        #[arg(long)]
        #[serde(default)]
        passthrough_keys: Option<bool>,
        /// Never translated
        #[arg(long)]
        #[serde(default)]
        skip_translate: Option<bool>,
        #[arg(long)]
        #[serde(default)]
        requires_login: Option<bool>,
    },
    /// Set where to continue reading a study site; without --url, forget it (needs --allow-write)
    SetStudySiteResume {
        id: i64,
        #[arg(long)]
        #[serde(default)]
        url: Option<String>,
    },
    /// Subscribe to an RSS or Atom feed, fetching it once to check it (needs --allow-write)
    AddFeed {
        url: String,
        /// Put it in the folder with this name, created if missing
        #[arg(long)]
        #[serde(default)]
        folder: Option<String>,
    },
    /// Give a feed your own name; without one it goes back to the feed's own title (needs --allow-write)
    RenameFeed {
        id: i64,
        #[serde(default)]
        name: Option<String>,
    },
    /// Move a feed into the folder with this name, created if missing; without one, out of any folder (needs --allow-write)
    MoveFeed {
        id: i64,
        #[serde(default)]
        folder: Option<String>,
    },
    /// Rename a feed folder (needs --allow-write)
    RenameFolder { id: i64, name: String },
    /// Delete an article with its summary, translation, note and stickies (needs --allow-delete)
    DeleteArticle { id: i64 },
    /// Delete a workbench; its articles stay (needs --allow-delete)
    DeleteWorkbench { id: i64 },
    /// Delete a concept (needs --allow-delete)
    DeleteConcept { id: i64 },
    /// Delete a study site; the pages kept under it stay (needs --allow-delete)
    DeleteStudySite { id: i64 },
    /// Unsubscribe from a feed; its articles stay (needs --allow-delete)
    RemoveFeed { id: i64 },
    /// Delete a feed folder; its feeds stay, in no folder (needs --allow-delete)
    DeleteFolder { id: i64 },
}

impl Op {
    /// The least role that may run this operation.
    pub fn role(&self) -> Role {
        match self {
            Op::Search { .. }
            | Op::Get { .. }
            | Op::List { .. }
            | Op::Summary { .. }
            | Op::Tags {}
            | Op::Feeds {}
            | Op::Workbenches {}
            | Op::GetWorkbench { .. }
            | Op::Concepts { .. }
            | Op::GetConcept { .. }
            | Op::StudySites {}
            | Op::Jobs {}
            | Op::Current {}
            | Op::Ask { .. } => Role::Read,
            Op::Save { .. }
            | Op::Tag { .. }
            | Op::Read { .. }
            | Op::Favorite { .. }
            | Op::Untag { .. }
            | Op::Unread { .. }
            | Op::Unfavorite { .. }
            | Op::RenameArticle { .. }
            | Op::CreateWorkbench { .. }
            | Op::RenameWorkbench { .. }
            | Op::SetWorkbenchDescription { .. }
            | Op::SetWorkbenchPad { .. }
            | Op::AppendWorkbenchPad { .. }
            | Op::AddToWorkbench { .. }
            | Op::RemoveFromWorkbench { .. }
            | Op::CreateConcept { .. }
            | Op::UpdateConcept { .. }
            | Op::AppendConceptNote { .. }
            | Op::CreateStudySite { .. }
            | Op::UpdateStudySite { .. }
            | Op::SetStudySiteResume { .. }
            | Op::AddFeed { .. }
            | Op::RenameFeed { .. }
            | Op::MoveFeed { .. }
            | Op::RenameFolder { .. } => Role::Edit,
            Op::DeleteArticle { .. }
            | Op::DeleteWorkbench { .. }
            | Op::DeleteConcept { .. }
            | Op::DeleteStudySite { .. }
            | Op::RemoveFeed { .. }
            | Op::DeleteFolder { .. } => Role::Delete,
        }
    }

    /// What this deletion would remove, as the library has it now.
    pub fn deletion(&self, store: &Store) -> Result<Deletion, String> {
        Ok(match self {
            Op::DeleteArticle { id } => {
                let a = article(store, *id)?;
                Deletion::Article { title: a.title, url: a.original_url }
            }
            Op::DeleteWorkbench { id } => {
                let w = workbenches::get(store, *id)?;
                Deletion::Workbench { name: w.name, articles: w.count }
            }
            Op::DeleteConcept { id } => Deletion::Concept { name: concepts::get(store, *id)?.name },
            Op::DeleteStudySite { id } => {
                let site = study_sites::get(store, *id)?;
                Deletion::StudySite { name: site.name, url: site.url_prefix, pages: site.pages }
            }
            Op::RemoveFeed { id } => {
                let f = feed(store, *id)?;
                Deletion::Feed { title: f.custom_title.or(f.title), url: f.url, articles: f.article_count }
            }
            Op::DeleteFolder { id } => {
                let f = folder(store, *id)?;
                Deletion::Folder { name: f.name, feeds: f.feeds }
            }
            other => return Err(format!("{other:?} deletes nothing")),
        })
    }

    /// What a running app has to show or start after this operation ran. Exhaustive like `role`: a new operation does
    /// not compile until it says.
    pub fn effects(&self) -> Effects {
        let article = |id: i64| Effects { article: Some(id), ..Effects::default() };
        // `article: Some(0)` maps to a full library invalidation on `data-changed`.
        let lists = Effects { article: Some(0), ..Effects::default() };
        let feeds = Effects { feeds: true, ..lists };
        match self {
            Op::Search { .. }
            | Op::Get { .. }
            | Op::List { .. }
            | Op::Summary { .. }
            | Op::Tags {}
            | Op::Feeds {}
            | Op::Workbenches {}
            | Op::GetWorkbench { .. }
            | Op::Concepts { .. }
            | Op::GetConcept { .. }
            | Op::StudySites {}
            | Op::Jobs {}
            | Op::Current {}
            | Op::Ask { .. }
            | Op::CreateConcept { .. }
            | Op::UpdateConcept { .. }
            | Op::AppendConceptNote { .. }
            | Op::DeleteConcept { .. } => Effects::default(),
            Op::Tag { id, .. }
            | Op::Untag { id, .. }
            | Op::Read { id }
            | Op::Unread { id }
            | Op::Favorite { id }
            | Op::Unfavorite { id }
            | Op::RenameArticle { id, .. }
            | Op::AddToWorkbench { article: id, .. }
            | Op::RemoveFromWorkbench { article: id, .. } => article(*id),
            // Deleting an article can decrement a feed's article_count and null out `vocab_contexts.article_id`.
            Op::DeleteArticle { id } => Effects { article: Some(*id), feeds: true, vocab: true, ..Effects::default() },
            Op::CreateWorkbench { .. }
            | Op::RenameWorkbench { .. }
            | Op::SetWorkbenchDescription { .. }
            | Op::SetWorkbenchPad { .. }
            | Op::AppendWorkbenchPad { .. }
            | Op::DeleteWorkbench { .. }
            | Op::CreateStudySite { .. }
            | Op::UpdateStudySite { .. }
            | Op::SetStudySiteResume { .. }
            | Op::DeleteStudySite { .. } => lists,
            Op::Save { .. } => Effects { fetch: true, ..lists },
            Op::AddFeed { .. } => Effects { fetch: true, ..feeds },
            Op::RenameFeed { .. } | Op::MoveFeed { .. } | Op::RenameFolder { .. } | Op::RemoveFeed { .. } | Op::DeleteFolder { .. } => feeds,
        }
    }
}

/// What a deletion removes, for the user to approve: read from the library, never the names an agent sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export, rename = "McpDeletion")]
pub enum Deletion {
    Article { title: Option<String>, url: String },
    Workbench { name: String, articles: i64 },
    Concept { name: String },
    StudySite { name: String, url: String, pages: i64 },
    Feed { title: Option<String>, url: String, articles: i64 },
    Folder { name: String, feeds: i64 },
}

impl Deletion {
    /// Whether both name the same thing. A title, a feed's name or a count can change while the user decides; an id
    /// can come back on something saved since, so the URL or the name tells.
    pub fn same_target(&self, other: &Deletion) -> bool {
        match (self, other) {
            (Deletion::Article { url: a, .. }, Deletion::Article { url: b, .. })
            | (Deletion::Feed { url: a, .. }, Deletion::Feed { url: b, .. })
            | (Deletion::StudySite { url: a, .. }, Deletion::StudySite { url: b, .. }) => a == b,
            (Deletion::Workbench { name: a, .. }, Deletion::Workbench { name: b, .. })
            | (Deletion::Concept { name: a }, Deletion::Concept { name: b })
            | (Deletion::Folder { name: a, .. }, Deletion::Folder { name: b, .. }) => a == b,
            _ => false,
        }
    }
}

pub struct Ctx {
    pub store: Arc<Store>,
    pub providers: Arc<Providers<LlmChain, LocalE5>>,
    pub role: Role,
    /// The app's windows, the one focused last first. `None` outside the app.
    pub on_screen: Option<OnScreen>,
}

pub type OnScreen = Arc<dyn Fn() -> Vec<Screen> + Send + Sync>;

/// What one window shows, as its frontend tells it.
#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export)]
pub struct Screen {
    /// The saved article in its focused pane's active tab.
    pub focused: Option<i64>,
    /// What its Reader has selected, which counts only while it is of `focused`: a tab given another article can hold the old one's for a moment.
    pub passage: Option<Passage>,
    /// The saved articles in all its tabs.
    pub open: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export, rename = "ScreenPassage")]
pub struct Passage {
    #[serde(rename = "ref")]
    #[ts(rename = "ref", type = "string")]
    pub reference: ArticleRef,
    pub text: String,
}

/// One result in both output formats.
pub struct Out {
    pub json: Value,
    pub text: String,
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

/// `important` without a minimum uses the app's threshold (Settings › Importance).
fn parse_scope(store: &Store, scope: Option<&str>) -> Result<Scope, String> {
    let filter = match scope.map(|s| scope_ref(s).unwrap_or_else(|| s.split_once(':').unwrap_or((s, "")))) {
        None | Some(("all", "")) => ArticleFilter::All,
        Some(("unread", "")) => ArticleFilter::Unread,
        Some(("favorites", "")) => ArticleFilter::Favorites,
        Some(("inbox", "")) => ArticleFilter::Kind { article_kind: ArticleKind::FeedInbox },
        Some(("library", "")) => ArticleFilter::Kind { article_kind: ArticleKind::Library },
        Some(("archived", "")) => ArticleFilter::Kind { article_kind: ArticleKind::Archived },
        Some(("site_page", "")) => ArticleFilter::Kind { article_kind: ArticleKind::SitePage },
        Some(("tag", name)) if !name.is_empty() => ArticleFilter::Tag { name: name.into() },
        Some(("feed", "none")) => ArticleFilter::Feed { id: None },
        Some(("feed", id)) if id.parse::<i64>().is_ok() => ArticleFilter::Feed { id: id.parse().ok() },
        Some(("workbench", id)) if id.parse::<i64>().is_ok() => ArticleFilter::Group { id: id.parse().map_err(err)? },
        Some(("site", id)) if id.parse::<i64>().is_ok() => ArticleFilter::StudySite { id: id.parse().map_err(err)? },
        Some(("folder", id)) if id.parse::<i64>().is_ok() => ArticleFilter::Folder { id: id.parse().map_err(err)? },
        Some(("important", "")) => ArticleFilter::Important { min: relevance::threshold(store)? },
        Some(("important", min)) if matches!(min.parse::<i64>(), Ok(1..=5)) => ArticleFilter::Important { min: min.parse().map_err(err)? },
        Some(("article", ids)) => {
            if let Ok(mut ids) = ids.split(',').map(str::parse).collect::<Result<Vec<i64>, _>>() {
                return Ok(if ids.len() == 1 {
                    Scope::Article { id: ids.remove(0) }
                } else {
                    Scope::Articles { ids }
                });
            }
            return Err(format!("unknown scope {:?}: article takes ids separated by commas", scope.unwrap_or_default()));
        }
        _ => {
            return Err(format!(
                "unknown scope {:?}: use all, unread, favorites, inbox, library, archived, site_page, tag:NAME, feed:ID, feed:none, folder:ID, \
                 workbench:ID, site:ID, important[:MIN], article:ID[,ID...] or a reference copied in Lattice: lattice:workbench/ID, lattice:feed/ID, \
                 lattice:folder/ID, lattice:site/ID",
                scope.unwrap_or_default()
            ));
        }
    };
    Ok(Scope::Filter { filter })
}

fn article(store: &Store, id: i64) -> Result<ArticleRow, String> {
    store.article_row(id).map_err(err)?.ok_or_else(|| format!("no article {id}"))
}

fn row_line(a: &ArticleRow) -> String {
    let title = a.title.as_deref().unwrap_or(&a.original_url);
    let mark = if a.read_status == "read" {
        " "
    } else {
        "*"
    };
    format!("{mark} {:>6}  {title}  <{}>", a.id, a.original_url)
}

/// Blocks as Markdown-like text: what an agent or a terminal reads best.
fn joined(blocks: &[StoredBlock], text: fn(&StoredBlock) -> &str) -> String {
    let parts: Vec<String> = blocks
        .iter()
        .map(|b| {
            let t = text(b);
            match b.block.kind {
                BlockKind::Heading => format!("## {t}"),
                BlockKind::Code => format!("```\n{t}\n```"),
                BlockKind::ListItem => format!("- {t}"),
                BlockKind::Blockquote => format!("> {t}"),
                BlockKind::Image => format!("[image: {t}]"),
                _ => t.to_string(),
            }
        })
        .collect();
    parts.join("\n\n")
}

fn source(b: &StoredBlock) -> &str {
    &b.block.text
}

/// The translation where there is one (code and already-target-language blocks have none).
fn translated(b: &StoredBlock) -> &str {
    b.translation.as_deref().unwrap_or(&b.block.text)
}

fn lines<T>(items: &[T], f: impl Fn(&T) -> String) -> String {
    items.iter().map(f).collect::<Vec<_>>().join("\n")
}

/// `[sticky 2 term on block 11 from message 1] the passage`, then each message's question and answer. Their lines after the
/// first go in past those that start a sticky, a message or an answer: a line of the text is none of them.
fn sticky_lines(s: &stickies::Sticky) -> String {
    let text = |t: &str| t.replace('\n', "\n    ");
    let kind = json!(s.kind);
    let on = s.block_id.map(|b| format!(" on block {b}")).unwrap_or_default();
    let from = match (s.parent, s.origin) {
        (Some(m), _) => format!(" from message {m}"),
        (None, stickies::StickyOrigin::Answer) => " from an answer".into(),
        (None, stickies::StickyOrigin::Text) => String::new(),
    };
    let mut out = format!("[sticky {} {}{on}{from}] {}", s.id, kind.as_str().unwrap_or_default(), text(&s.quote));
    for m in &s.messages {
        out += &format!("\n  [message {}]", m.id);
        if !m.question.is_empty() {
            out += &format!(" Q: {}\n ", text(&m.question));
        }
        out += &format!(" A: {}", text(&m.answer));
    }
    out
}

fn tags_out(store: &Store, id: i64) -> Result<Out, String> {
    let a = article(store, id)?;
    Ok(Out { text: format!("{}\ntags: {}", row_line(&a), a.tags.join(", ")), json: json!({ "article_id": id, "tags": a.tags }) })
}

fn read_out(store: &Store, id: i64, read: bool) -> Result<Out, String> {
    store.set_read_status(id, read).map_err(err)?;
    let a = article(store, id)?;
    Ok(Out { text: row_line(&a), json: json!({ "article_id": id, "read_status": a.read_status }) })
}

fn favorite_out(store: &Store, id: i64, favorite: bool) -> Result<Out, String> {
    store.set_favorite(id, favorite).map_err(err)?;
    let a = article(store, id)?;
    let mark = if a.favorite {
        "favorite"
    } else {
        "not a favorite"
    };
    Ok(Out { text: format!("{}\n{mark}", row_line(&a)), json: json!({ "article_id": id, "favorite": a.favorite }) })
}

/// `text`'s lines after the first, indented under an item's line.
fn indented(text: &str) -> String {
    format!("\n      {}", text.replace('\n', "\n      "))
}

fn workbench_line(w: &workbenches::WorkbenchRow) -> String {
    let scratch = if w.is_scratch {
        "  (scratch desk)"
    } else {
        ""
    };
    let about = w.description.as_deref().map(indented).unwrap_or_default();
    format!("{:>4}  {}  {} articles{scratch}{about}", w.id, w.name, w.count)
}

fn workbenches_out(store: &Store) -> Result<Out, String> {
    let rows = workbenches::list(store)?;
    Ok(Out { text: lines(&rows, workbench_line), json: json!(rows) })
}

fn workbench_out(store: &Store, id: i64) -> Result<Out, String> {
    let w = workbenches::get(store, id)?;
    let articles = store.list_articles_sorted(&ArticleFilter::Group { id }, ArticleSort::SavedDesc).map_err(err)?;
    let pad = if w.pad_body.is_empty() {
        "(empty)"
    } else {
        &w.pad_body
    };
    let text = format!("{}\n\n## Pad (revision {})\n\n{pad}\n\n## Articles\n\n{}", workbench_line(&w), w.pad_revision, lines(&articles, row_line));
    Ok(Out { text, json: json!({ "workbench": w, "articles": articles }) })
}

fn concept_line(c: &concepts::ConceptRow) -> String {
    let aliases = if c.aliases.is_empty() {
        String::new()
    } else {
        format!("  ({})", c.aliases.join(", "))
    };
    format!("{:>4}  {}{aliases}", c.id, c.name)
}

fn concept_out(store: &Store, id: i64) -> Result<Out, String> {
    let c = concepts::get(store, id)?;
    let mut text = concept_line(&c);
    for (label, body) in [("Definition", &c.definition), ("Edge cases", &c.edge_cases)] {
        if !body.is_empty() {
            text += &format!("\n\n## {label}\n\n{body}");
        }
    }
    Ok(Out { text, json: json!(c) })
}

fn site_line(site: &study_sites::StudySiteRow) -> String {
    let resume = site.resume_url.as_deref().map(|u| format!("\n      continue: {u}")).unwrap_or_default();
    format!("{:>4}  {}  <{}>  {} pages{resume}", site.id, site.name, site.url_prefix, site.pages)
}

fn site_out(store: &Store, id: i64) -> Result<Out, String> {
    let site = study_sites::get(store, id)?;
    Ok(Out { text: site_line(&site), json: json!(site) })
}

/// `[concept 3] MVCC`, `[sticky 5 on article 2] Its title`, ..., then the text.
fn doc_line(d: &UserDoc) -> String {
    let on = d.article_id.map(|a| format!(" on article {a}")).unwrap_or_default();
    let head = match d.kind {
        UserDocKind::Sticky => format!("[sticky {}{on}]", d.entity_id),
        UserDocKind::ArticleNote => format!("[note{on}]"),
        UserDocKind::WorkbenchPad => format!("[pad of workbench {}]", d.entity_id),
        UserDocKind::Concept => format!("[concept {}]", d.entity_id),
    };
    let name = d.article_title.as_deref().unwrap_or(&d.title);
    format!("{head} {name}\n  {}", d.text.replace('\n', "\n  "))
}

fn feed_line(f: &feeds::FeedRow) -> String {
    let folder = f.folder.as_ref().map(|n| format!("  [{n}]")).unwrap_or_default();
    format!("{:>4}  {}  <{}>  {} articles{folder}", f.id, f.custom_title.as_ref().or(f.title.as_ref()).unwrap_or(&f.url), f.url, f.article_count)
}

fn feed(store: &Store, id: i64) -> Result<feeds::FeedRow, String> {
    feeds::list(store)?.into_iter().find(|f| f.id == id).ok_or_else(|| msg!("feeds.gone"))
}

fn feed_out(store: &Store, id: i64) -> Result<Out, String> {
    let f = feed(store, id)?;
    Ok(Out { text: feed_line(&f), json: json!(f) })
}

fn folders_out(store: &Store) -> Result<Out, String> {
    let folders = feed_folders::list(store)?;
    Ok(Out { text: lines(&folders, |f| format!("{:>4}  {}  {} feeds", f.id, f.name, f.feeds)), json: json!(folders) })
}

fn folder(store: &Store, id: i64) -> Result<feed_folders::FolderRow, String> {
    feed_folders::list(store)?.into_iter().find(|f| f.id == id).ok_or_else(|| msg!("feedFolders.notFound"))
}

/// Emptying what the user wrote is a deletion, though the operation that does it only edits.
const ERASES: &str = "this empties what the user wrote, which only a client allowed to delete may do: pass --allow-delete, or append instead";

pub async fn run(ctx: &Ctx, op: Op) -> Result<Out, String> {
    if op.role() > ctx.role {
        return Err(match op.role() {
            Role::Delete => "this command deletes from the library: pass --allow-delete",
            Role::Read | Role::Edit => "this command changes the library: pass --allow-write or set LATTICE_ALLOW_WRITE=1",
        }
        .into());
    }
    let store = &ctx.store;
    match op {
        Op::Search { query, kind, scope, limit } => {
            let scope = parse_scope(store, scope.as_deref())?;
            let ids = store.scope_articles(&scope).map_err(err)?;
            let workbench = match scope {
                Scope::Filter { filter: ArticleFilter::Group { id } } => Some(id),
                _ => None,
            };
            let target = translate::target(store)?;
            let r = search::search_knowledge(store, &ctx.providers.embedder, &query, kind, ids.as_deref(), workbench, &target, limit.max(1)).await?;
            let mode = if r.semantic_error.is_some() {
                "full_text"
            } else {
                "hybrid"
            };
            let mut text = r.semantic_error.as_ref().map(|e| format!("(full text only: {e})\n\n")).unwrap_or_default();
            text += &lines(&r.hits, |h| match h {
                KnowledgeSearchHit::Block(h) => {
                    let d = &h.detail;
                    let heading = d.heading.as_deref().map(|h| format!(" › {h}")).unwrap_or_default();
                    format!("[article {} block {}] {}{heading}\n  {}", d.article_id, d.block_id, d.article_title, d.text)
                }
                KnowledgeSearchHit::Doc(h) => doc_line(&h.doc),
            });
            Ok(Out { json: json!({ "mode": mode, "semantic_error": r.semantic_error, "hits": r.hits }), text })
        }
        Op::Get { id: reference, blocks, translation, stickies: with_stickies } => {
            let id = reference.id;
            article(store, id)?;
            let target = translate::article_target(store, id)?;
            let mut v = store.get_article(id, &target.key()).map_err(err)?.ok_or_else(|| format!("no article {id}"))?;
            summarize::mark_stale(store, &mut v)?;
            let a = &v.article;
            let mut text = format!("# {}\n<{}>\n", a.title.as_deref().unwrap_or(&a.original_url), a.original_url);
            if let Some(s) = &v.summary {
                text += &format!("\n{}\n", s.text);
            }
            let mut json = json!({ "article": a, "summary": v.summary });
            // Only when asked: `stickies` sorts before `summary` and `text`, and an article's stickies can fill the MCP result's
            // cap by themselves. For the same reason a citation keeps only its block's id, that of `blocks`, which sorts before
            // `stickies` in turn: the MCP tool asks for the two in separate calls.
            let notes = with_stickies.then(|| stickies::list(store, id)).transpose()?;
            if let Some(notes) = &notes {
                json["stickies"] = notes
                    .iter()
                    .map(|s| {
                        let messages: Vec<Value> = s
                            .messages
                            .iter()
                            .map(|m| {
                                // As in the Reader, by its text too: the id of a block that is gone can be another block's by now.
                                let citations: Vec<Value> = m
                                    .citations
                                    .iter()
                                    .filter(|c| v.blocks.iter().any(|b| b.id == c.block_id && b.block.text == c.text))
                                    .map(|c| json!({ "n": c.n, "block_id": c.block_id }))
                                    .collect();
                                json!({ "id": m.id, "question": m.question, "answer": m.answer, "citations": citations })
                            })
                            .collect();
                        json!({ "id": s.id, "block_id": s.block_id, "parent": s.parent, "origin": s.origin, "kind": s.kind, "quote": s.quote, "messages": messages })
                    })
                    .collect();
            }
            let shown = match reference.blocks {
                None => &v.blocks[..],
                Some((from, to)) => {
                    let at = |b: i64| v.blocks.iter().position(|x| x.id == b).ok_or_else(|| format!("no block {b} in article {id}"));
                    let (from, to) = (at(from)?, at(to)?);
                    &v.blocks[from.min(to)..=from.max(to)]
                }
            };
            let blocks = blocks || reference.blocks.is_some();
            if blocks {
                json["blocks"] = shown
                    .iter()
                    .map(|b| {
                        let mut o = json!({ "id": b.id, "kind": b.block.kind.as_str(), "text": b.block.text });
                        if translation {
                            o["translation"] = json!(b.translation);
                        }
                        o
                    })
                    .collect();
            } else {
                json["text"] = json!(joined(shown, source));
                if translation {
                    json["translation_language"] = json!(v.target_language);
                    json["translation"] = json!(joined(shown, translated));
                }
            }
            let pick = if translation {
                translated
            } else {
                source
            };
            text += &if blocks {
                format!("\n{}\n", lines(shown, |b| format!("[block {}] {}: {}", b.id, b.block.kind.as_str(), pick(b))))
            } else {
                format!("\n{}\n", joined(shown, pick))
            };
            if let Some(notes) = &notes {
                text += &format!(
                    "\n## Stickies\n\n{}\n",
                    if notes.is_empty() {
                        "(none)".into()
                    } else {
                        lines(notes, sticky_lines)
                    }
                );
            }
            Ok(Out { json, text })
        }
        Op::List { scope, limit } => {
            let rows = match parse_scope(store, scope.as_deref())? {
                Scope::Article { id } => vec![article(store, id)?],
                Scope::Articles { ids } => ids.into_iter().map(|id| article(store, id)).collect::<Result<_, _>>()?,
                Scope::Filter { filter } => store.list_articles_sorted(&filter, ArticleSort::SavedDesc).map_err(err)?,
            };
            let total = rows.len();
            let rows = &rows[..total.min(limit)];
            let text = format!("{}\n({} of {total}; * unread)", lines(rows, row_line), rows.len());
            Ok(Out { json: json!({ "total": total, "articles": rows }), text })
        }
        Op::Summary { id } => {
            let mut v = store.get_article(id, "ja").map_err(err)?.ok_or_else(|| format!("no article {id}"))?;
            summarize::mark_stale(store, &mut v)?;
            let text = v.summary.as_ref().map_or("(no summary yet)".to_string(), |s| s.text.clone());
            Ok(Out { json: json!({ "article_id": id, "title": v.article.title, "url": v.article.original_url, "summary": v.summary }), text })
        }
        Op::Tags {} => {
            let tags = store.list_tags().map_err(err)?;
            Ok(Out { text: lines(&tags, |t| format!("{}\t{}", t.name, t.count)), json: json!(tags) })
        }
        Op::Feeds {} => {
            let feeds = feeds::list(store)?;
            Ok(Out { text: lines(&feeds, feed_line), json: json!(feeds) })
        }
        Op::Workbenches {} => workbenches_out(store),
        Op::GetWorkbench { id } => workbench_out(store, id),
        Op::Concepts { query } => {
            let query = query.map(|q| q.trim().to_lowercase()).filter(|q| !q.is_empty());
            let rows: Vec<concepts::ConceptRow> = concepts::list(store)?
                .into_iter()
                .filter(|c| {
                    query
                        .as_ref()
                        .is_none_or(|q| [&c.name, &c.definition, &c.edge_cases].into_iter().chain(&c.aliases).any(|t| t.to_lowercase().contains(q.as_str())))
                })
                .collect();
            Ok(Out { text: lines(&rows, concept_line), json: json!(rows) })
        }
        Op::GetConcept { id, name } => {
            let id = match (id, name) {
                (Some(id), _) => id,
                (None, Some(name)) => {
                    let name = name.trim().to_lowercase();
                    let all = concepts::list(store)?;
                    let found =
                        all.iter().find(|c| c.name.to_lowercase() == name).or_else(|| all.iter().find(|c| c.aliases.iter().any(|a| a.to_lowercase() == name)));
                    found.ok_or_else(|| msg!("concepts.notFound"))?.id
                }
                (None, None) => return Err("give the concept's id or name".into()),
            };
            concept_out(store, id)
        }
        Op::StudySites {} => {
            let rows = study_sites::list(store)?;
            Ok(Out { text: lines(&rows, site_line), json: json!(rows) })
        }
        Op::Jobs {} => {
            let o = job_status::overview(store)?;
            let mut text = lines(&o.counts, |c| format!("{}\t{}\t{}", c.job_type, c.state, c.count));
            if text.is_empty() {
                text = "(no queued or failed jobs)".into();
            }
            text += &lines(&o.issues, |i| format!("\n{} #{} ({}): {}", i.job_type, i.id, i.status, i.last_error.as_deref().unwrap_or("")));
            Ok(Out { json: json!(o), text })
        }
        Op::Current {} => {
            let screens = ctx.on_screen.as_ref().ok_or("only the Lattice app knows what is open: use its MCP server")?();
            let doc = |id: i64| {
                let a = store.article_row(id).ok().flatten()?;
                Some(json!({ "ref": ArticleRef::from(id).to_string(), "id": id, "title": a.title, "url": a.original_url }))
            };
            let first = screens.first();
            let focused = first.and_then(|s| s.focused).and_then(doc);
            let passage = first.and_then(|s| s.passage.as_ref().filter(|p| focused.is_some() && Some(p.reference.id) == s.focused));
            let mut seen = std::collections::HashSet::new();
            let open: Vec<Value> = screens.iter().flat_map(|s| &s.open).filter(|id| seen.insert(**id)).filter_map(|id| doc(*id)).collect();
            let passage = passage.map(|p| json!({ "ref": p.reference.to_string(), "text": p.text }));
            // No text: lattice-cli has no current, and MCP replies are the JSON.
            Ok(Out { json: json!({ "focused": focused, "passage": passage, "open": open }), text: String::new() })
        }
        Op::Ask { question, scope } => {
            let mut m = chat::ask(store, &ctx.providers.llm, None, &ctx.providers.embedder, None, &question, parse_scope(store, scope.as_deref())?).await?;
            if m.mode == "none" {
                m.answer = NO_SOURCES.into();
            }
            let cites = lines(&m.citations, |c| format!("[{}] {} <{}>", c.n, c.title, c.url));
            Ok(Out { text: format!("{}\n\n{cites}", m.answer).trim_end().to_string(), json: json!(m) })
        }
        Op::Save { url, run } => {
            let url = url.trim().to_string();
            let norm = normalize(&url).map_err(|e| format!("not a URL to save: {e}"))?;
            let queued = ingest::enqueue_urls(store, std::slice::from_ref(&url))?.queued == 1;
            let id = store.find_article_by_url(norm.as_str()).map_err(err)?.ok_or("the article was not saved")?;
            let ran = if run {
                // Embedding runs here only if the app has already downloaded the model.
                let types: Vec<&str> = NET_JOBS
                    .iter()
                    .chain(if ctx.providers.embedder.is_downloaded() {
                        LOCAL_JOBS
                    } else {
                        &[]
                    })
                    .copied()
                    .collect();
                jobs::with_keep_alive(store, jobs::run_article(store, &ctx.providers, &types, id, &|_, _| {})).await?
            } else {
                0
            };
            let a = article(store, id)?;
            // --run finds nothing to run when the running app's runner claimed the job first.
            let state = match (queued, ran > 0) {
                (false, _) => "already saved",
                (true, true) => "fetched here",
                (true, false) if run => "queued: the running app took it first",
                (true, false) => "queued: the app fetches it within 30 seconds while it runs (or use --run)",
            };
            let text = format!("{}\n{state} ({})", row_line(&a), a.fetch_status);
            Ok(Out { json: json!({ "article_id": id, "queued": queued, "jobs_run": ran, "article": a }), text })
        }
        Op::Tag { id, name } => {
            article(store, id)?;
            store.add_tag(id, name.trim()).map_err(err)?;
            tags_out(store, id)
        }
        Op::Untag { id, name } => {
            store.remove_tag(id, &name).map_err(err)?;
            tags_out(store, id)
        }
        Op::Read { id } => read_out(store, id, true),
        Op::Unread { id } => read_out(store, id, false),
        Op::Favorite { id } => favorite_out(store, id, true),
        Op::Unfavorite { id } => favorite_out(store, id, false),
        Op::RenameArticle { id, title } => {
            store.set_title(id, &title).map_err(err)?;
            let a = article(store, id)?;
            Ok(Out { text: row_line(&a), json: json!({ "article_id": id, "title": a.title, "auto_title": a.auto_title }) })
        }
        Op::CreateWorkbench { name } => {
            let id = workbenches::create(store, &name)?;
            let w = workbenches::get(store, id)?;
            Ok(Out { text: workbench_line(&w), json: json!(w) })
        }
        Op::RenameWorkbench { id, name } => {
            workbenches::rename(store, id, &name)?;
            workbenches_out(store)
        }
        Op::SetWorkbenchDescription { id, description } => {
            workbenches::set_description(store, id, &description)?;
            workbenches_out(store)
        }
        Op::SetWorkbenchPad { id, body, revision } => {
            if body.trim().is_empty() && ctx.role < Role::Delete && !workbenches::get(store, id)?.pad_body.is_empty() {
                return Err(ERASES.into());
            }
            match workbenches::set_pad(store, id, &body, revision)? {
                workbenches::PadSave::Saved(_) => workbench_out(store, id),
                workbenches::PadSave::Newer(pad) => {
                    Err(format!("the pad was saved since revision {revision}: it is at revision {}; read it again with get_workbench", pad.revision))
                }
            }
        }
        Op::AppendWorkbenchPad { id, text } => {
            workbenches::append_pad(store, id, &text)?;
            workbench_out(store, id)
        }
        Op::AddToWorkbench { workbench, article: a } => {
            article(store, a)?;
            workbenches::add(store, workbench, &[a])?;
            workbenches_out(store)
        }
        Op::RemoveFromWorkbench { workbench, article: a } => {
            article(store, a)?;
            workbenches::remove(store, workbench, &[a])?;
            workbenches_out(store)
        }
        Op::CreateConcept { name, aliases, definition, edge_cases } => {
            let id = concepts::create(store, &concepts::ConceptInput { name, aliases, definition, edge_cases, source_refs: Vec::new() })?;
            concept_out(store, id)
        }
        Op::UpdateConcept { id, name, aliases, definition, edge_cases } => {
            let c = concepts::get(store, id)?;
            let erases = |new: &Option<String>, was: &str| new.as_deref().is_some_and(|n| n.trim().is_empty()) && !was.is_empty();
            if ctx.role < Role::Delete && (erases(&definition, &c.definition) || erases(&edge_cases, &c.edge_cases)) {
                return Err(ERASES.into());
            }
            let input = concepts::ConceptInput {
                name: name.unwrap_or(c.name),
                aliases: aliases.unwrap_or(c.aliases),
                definition: definition.unwrap_or(c.definition),
                edge_cases: edge_cases.unwrap_or(c.edge_cases),
                source_refs: c.source_refs,
            };
            concepts::update(store, id, &input)?;
            concept_out(store, id)
        }
        Op::AppendConceptNote { id, text } => {
            concepts::append_note(store, id, &text)?;
            concept_out(store, id)
        }
        Op::CreateStudySite { name, url_prefix } => {
            let id = study_sites::create(store, &name, &url_prefix, StudySiteProfile::default())?;
            site_out(store, id)
        }
        Op::UpdateStudySite { id, name, url_prefix, passthrough_keys, skip_translate, requires_login } => {
            let p = study_sites::get(store, id)?.profile;
            let profile = StudySiteProfile {
                passthrough_keys: passthrough_keys.unwrap_or(p.passthrough_keys),
                skip_translate: skip_translate.unwrap_or(p.skip_translate),
                requires_login: requires_login.unwrap_or(p.requires_login),
                ..p
            };
            study_sites::update(store, id, &StudySiteUpdate { name, url_prefix, profile: Some(profile) })?;
            site_out(store, id)
        }
        Op::SetStudySiteResume { id, url } => {
            study_sites::set_resume_url(store, id, url.as_deref())?;
            site_out(store, id)
        }
        Op::AddFeed { url, folder } => {
            // Checked first: refused after subscribing, the call would fail with the feed added.
            folder.as_deref().map(feed_folders::clean).transpose()?;
            let id = feeds::subscribe(store, &ctx.providers.http, &url, None).await?;
            if let Some(name) = folder {
                feed_folders::move_feeds(store, &[id], Some(feed_folders::find_or_create(store, &name)?))?;
            }
            feed_out(store, id)
        }
        Op::RenameFeed { id, name } => {
            feeds::rename(store, id, name.as_deref())?;
            feed_out(store, id)
        }
        Op::MoveFeed { id, folder } => {
            feed(store, id)?;
            let to = folder.map(|name| feed_folders::find_or_create(store, &name)).transpose()?;
            feed_folders::move_feeds(store, &[id], to)?;
            feed_out(store, id)
        }
        Op::RenameFolder { id, name } => {
            feed_folders::rename(store, id, &name)?;
            folders_out(store)
        }
        Op::DeleteArticle { id } => {
            let a = article(store, id)?;
            store.delete_article(id).map_err(err)?;
            Ok(Out { text: format!("deleted {}", row_line(&a)), json: json!({ "article_id": id, "deleted": true }) })
        }
        Op::DeleteWorkbench { id } => {
            workbenches::delete(store, id)?;
            workbenches_out(store)
        }
        Op::DeleteConcept { id } => {
            let c = concepts::get(store, id)?;
            concepts::delete(store, id)?;
            Ok(Out { text: format!("deleted {}", concept_line(&c)), json: json!({ "concept_id": id, "deleted": true }) })
        }
        Op::DeleteStudySite { id } => {
            let site = study_sites::get(store, id)?;
            study_sites::delete(store, id)?;
            Ok(Out { text: format!("deleted {}", site_line(&site)), json: json!({ "study_site_id": id, "deleted": true }) })
        }
        Op::RemoveFeed { id } => {
            let f = feed(store, id)?;
            feeds::remove(store, id)?;
            Ok(Out { text: format!("removed {}", feed_line(&f)), json: json!({ "feed_id": id, "removed": true }) })
        }
        Op::DeleteFolder { id } => {
            folder(store, id)?;
            feed_folders::delete(store, id)?;
            folders_out(store)
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use lattice_core::stickies::{Ask, StickyKind, StickyOrigin};

    use super::*;

    /// An empty in-memory library with no LLM or embedding model behind it.
    pub(crate) fn ctx() -> Ctx {
        let store = Store::open_in_memory().unwrap();
        let llm = LlmChain::new(lattice_core::chain::load(&store).unwrap());
        let embedder = LocalE5::offline(std::env::temp_dir().join("lattice-cli-test-models"));
        Ctx { store: Arc::new(store), providers: Arc::new(Providers { llm, embedder, http: lattice_core::fetch::client() }), role: Role::Edit, on_screen: None }
    }

    #[test]
    fn scopes_parse_into_the_apps_filters() {
        let s = Store::open_in_memory().unwrap();
        let f = |scope| match parse_scope(&s, Some(scope)).unwrap() {
            Scope::Filter { filter } => filter,
            other => panic!("{other:?}"),
        };
        assert_eq!(parse_scope(&s, None).unwrap(), Scope::Filter { filter: ArticleFilter::All });
        assert_eq!(f("unread"), ArticleFilter::Unread);
        assert_eq!(f("tag:db:mvcc"), ArticleFilter::Tag { name: "db:mvcc".into() }, "only the first colon splits");
        assert_eq!(f("feed:3"), ArticleFilter::Feed { id: Some(3) });
        assert_eq!(f("feed:none"), ArticleFilter::Feed { id: None });
        assert_eq!(f("workbench:4"), ArticleFilter::Group { id: 4 });
        assert_eq!(f("site:6"), ArticleFilter::StudySite { id: 6 });
        assert_eq!(f("lattice:site/6"), ArticleFilter::StudySite { id: 6 });
        assert_eq!(f("inbox"), ArticleFilter::Kind { article_kind: ArticleKind::FeedInbox });
        assert_eq!(f("library"), ArticleFilter::Kind { article_kind: ArticleKind::Library });
        assert_eq!(f("archived"), ArticleFilter::Kind { article_kind: ArticleKind::Archived });
        assert_eq!(f("site_page"), ArticleFilter::Kind { article_kind: ArticleKind::SitePage });
        assert_eq!(f("folder:5"), ArticleFilter::Folder { id: 5 });
        assert_eq!(f("lattice:workbench/4"), ArticleFilter::Group { id: 4 }, "a reference");
        assert_eq!(f(" lattice:feed/3\n"), ArticleFilter::Feed { id: Some(3) });
        assert_eq!(f("lattice:folder/5"), ArticleFilter::Folder { id: 5 });
        assert_eq!(f("important"), ArticleFilter::Important { min: 4 });
        relevance::set_threshold(&s, 3).unwrap();
        assert_eq!(f("important"), ArticleFilter::Important { min: 3 }, "the app's threshold");
        assert_eq!(f("important:5"), ArticleFilter::Important { min: 5 });
        assert_eq!(parse_scope(&s, Some("article:7")).unwrap(), Scope::Article { id: 7 });
        assert_eq!(parse_scope(&s, Some("article:7,3")).unwrap(), Scope::Articles { ids: vec![7, 3] });
        for bad in [
            "tag:",
            "feed:x",
            "folder:",
            "folder:x",
            "workbench:",
            "workbench:x",
            "site:x",
            "group:4",
            "inbox:1",
            "collection:4",
            "lattice:group/4",
            "lattice:workbench/0",
            "lattice:workbench/+4",
            "lattice:workbench/",
            "lattice:feed/x",
            "lattice:feed/none",
            "lattice:folder/5/6",
            "lattice:tag/3",
            "lattice:article/7",
            "lattice:collection/4",
            "important:9",
            "article:",
            "article:7,",
            "article:7,x",
            "starred",
            "unread:1",
        ] {
            assert!(parse_scope(&s, Some(bad)).is_err(), "{bad}");
        }
        let e = parse_scope(&s, Some("collection:4")).unwrap_err();
        assert!(e.contains("workbench:ID") && e.contains("lattice:workbench/ID, lattice:feed/ID, lattice:folder/ID, lattice:site/ID"), "{e}");
    }

    #[tokio::test]
    async fn lists_workbenches_and_prints_blocks_with_ids() {
        let ctx = ctx();
        let s = &ctx.store;
        let (id, _) = s.upsert_pending("https://example.com/a", "https://example.com/a", "example.com").unwrap();
        let html = "<html><head><title>A</title></head><body><article><h2>Why</h2><p>Snapshot isolation permits write skew, which serializable snapshot isolation prevents at commit time. This sentence pads the paragraph so readability keeps it.</p></article></body></html>";
        ingest::store_fetched(
            s,
            id,
            &lattice_core::fetch::Fetched { final_url: "https://example.com/a".into(), status: 200, content_type: None, html: html.into() },
        )
        .unwrap();
        let g = workbenches::create(s, "Reading").unwrap();
        workbenches::add(s, g, &[id]).unwrap();

        let out = run(&ctx, Op::Workbenches {}).await.unwrap();
        let scratch = workbenches::scratch(s).unwrap().id;
        assert_eq!(out.text, format!("{scratch:>4}  Scratch  0 articles  (scratch desk)\n{g:>4}  Reading  1 articles"));
        assert_eq!(out.json[1]["id"], g);
        let listed = run(&ctx, Op::List { scope: Some(format!("workbench:{g}")), limit: 10 }).await.unwrap();
        assert_eq!(listed.json["total"], 1);

        let out = run(&ctx, Op::Get { id: id.into(), blocks: true, translation: false, stickies: false }).await.unwrap();
        let first = out.json["blocks"][0]["id"].as_i64().unwrap();
        assert!(out.text.contains(&format!("[block {first}] heading: Why")), "{}", out.text);
        assert!(!run(&ctx, Op::Get { id: id.into(), blocks: false, translation: false, stickies: false }).await.unwrap().text.contains("[block "));
    }

    const SSI: &str = "Snapshot isolation permits write skew, which serializable snapshot isolation prevents at commit time. This sentence pads the paragraph so readability keeps it.";

    /// An article Lattice fetched, titled `title`.
    fn saved(s: &Store, url: &str, title: &str) -> i64 {
        let (id, _) = s.upsert_pending(url, url, "example.com").unwrap();
        fetched(s, id, title, &[SSI]);
        id
    }

    /// Article `id` as fetched again, now with these paragraphs.
    fn fetched(s: &Store, id: i64, title: &str, paragraphs: &[&str]) {
        let url = s.get_article(id, "ja").unwrap().unwrap().article.original_url;
        let paragraphs: String = paragraphs.iter().map(|p| format!("<p>{p}</p>")).collect();
        let html = format!("<html><head><title>{title}</title></head><body><article>{paragraphs}</article></body></html>");
        ingest::store_fetched(s, id, &lattice_core::fetch::Fetched { final_url: url, status: 200, content_type: None, html }).unwrap();
    }

    /// Answers "答え [n]", citing its `n`th source.
    struct Answers(usize);
    impl lattice_core::llm::LlmProvider for Answers {
        fn name(&self) -> &str {
            "fake"
        }
        async fn complete_json(&self, _: &str, _: &str, _: &Value) -> Result<lattice_core::llm::Completion, lattice_core::llm::LlmError> {
            let value = json!({ "answer": format!("答え [{}]", self.0), "citations": [self.0] });
            Ok(lattice_core::llm::Completion { value, model: None, provider: "fake".into() })
        }
    }

    #[tokio::test]
    async fn get_carries_the_stickies_of_its_article_alone_when_asked() {
        let ctx = ctx();
        let s = &ctx.store;
        let (a, none) = (saved(s, "https://example.com/a", "A"), saved(s, "https://example.com/c", "C"));
        let block = s.get_article(a, "ja").unwrap().unwrap().blocks[0].id;
        let turn = tokio::sync::Semaphore::new(1);
        let ask = |article_id, block_id, parent, kind, quote, question| {
            stickies::ask(
                s,
                &Answers(1),
                &turn,
                Ask { article_id, block_id, parent, origin: StickyOrigin::Text, kind, quote, quote_prefix: None, quote_suffix: None, question },
            )
        };
        ask(a, Some(block), None, StickyKind::Question, "write skew", "なぜ?").await.unwrap();
        // The follow-ups keep the ids of stickies and of messages apart, so that neither passes for the other.
        stickies::follow_up(s, &Answers(1), &turn, 1, "ほかには?").await.unwrap();
        let root = stickies::follow_up(s, &Answers(1), &turn, 1, "例は?").await.unwrap();
        let [m1, m2, m3] = [0, 1, 2].map(|i| root.messages[i].id);
        let child = ask(a, None, Some(m3), StickyKind::Term, "答え", "").await.unwrap();
        let blockless = ask(a, None, None, StickyKind::Detail, "SSI", "").await.unwrap();
        let (c1, b1) = (child.messages[0].id, blockless.messages[0].id);
        assert_eq!((root.id, child.id, blockless.id, [m1, m2, m3, c1, b1]), (1, 2, 3, [1, 2, 3, 4, 5]));

        let get = |id: i64, blocks, stickies| run(&ctx, Op::Get { id: id.into(), blocks, translation: false, stickies });
        let with = get(a, false, true).await.unwrap();
        let on_a = with.json["stickies"].clone();
        let message = |id, question| json!({ "id": id, "question": question, "answer": "答え [1]", "citations": [{ "n": 1, "block_id": block }] });
        assert_eq!(
            on_a,
            json!([
                { "id": 1, "block_id": block, "parent": null, "origin": "text", "kind": "question", "quote": "write skew",
                  "messages": [message(1, "なぜ?"), message(2, "ほかには?"), message(3, "例は?")] },
                { "id": 2, "block_id": block, "parent": 3, "origin": "answer", "kind": "term", "quote": "答え", "messages": [message(4, "")] },
                { "id": 3, "block_id": null, "parent": null, "origin": "text", "kind": "detail", "quote": "SSI", "messages": [message(5, "")] },
            ])
        );
        let with_blocks = get(a, true, true).await.unwrap();
        assert_eq!(with_blocks.json["stickies"], on_a, "with the blocks too");
        let listed = format!(
            "\n## Stickies\n\n[sticky 1 question on block {block}] write skew\n  [message 1] Q: なぜ?\n  A: 答え [1]\n  [message 2] Q: ほかには?\n  \
             A: 答え [1]\n  [message 3] Q: 例は?\n  A: 答え [1]\n[sticky 2 term on block {block} from message 3] 答え\n  [message 4] A: 答え [1]\n\
             [sticky 3 detail] SSI\n  [message 5] A: 答え [1]\n"
        );
        assert!(with.text.ends_with(&listed), "{}", with.text);
        assert!(with_blocks.text.ends_with(&listed), "{}", with_blocks.text);

        let without = get(a, false, false).await.unwrap();
        assert_eq!((without.json.get("stickies"), without.text.contains("[sticky")), (None, false), "only when asked");
        assert_eq!(format!("{}{listed}", without.text), with.text, "the rest is as it was");
        let empty = get(none, false, true).await.unwrap();
        assert_eq!((&empty.json["stickies"], empty.text.ends_with("\n## Stickies\n\n(none)\n")), (&json!([]), true));

        stickies::delete(s, root.id).unwrap();
        let orphan = get(a, false, true).await.unwrap();
        assert_eq!((&orphan.json["stickies"][0]["parent"], &orphan.json["stickies"][0]["origin"]), (&Value::Null, &json!("answer")));
        assert!(orphan.text.contains(&format!("\n[sticky 2 term on block {block} from an answer] 答え\n")), "{}", orphan.text);
    }

    #[test]
    fn a_stickys_text_of_more_than_one_line_goes_in_past_its_lines_of_its_own() {
        let message = |id, question: &str, answer: &str| stickies::StickyMessage { id, question: question.into(), answer: answer.into(), citations: vec![] };
        let sticky = stickies::Sticky {
            id: 1,
            article_id: 1,
            block_id: Some(7),
            parent: None,
            origin: StickyOrigin::Text,
            kind: StickyKind::Question,
            quote: "BEGIN;\n  SELECT 1;".into(),
            quote_prefix: None,
            quote_suffix: None,
            messages: vec![message(1, "なぜ?\nどこで?", "ここで。\n[sticky 99 term] 偽\n  [message 99] A: 偽")],
        };
        assert_eq!(
            sticky_lines(&sticky),
            "[sticky 1 question on block 7] BEGIN;\n      SELECT 1;\n  [message 1] Q: なぜ?\n    どこで?\n  A: ここで。\n    [sticky 99 term] 偽\n      \
             [message 99] A: 偽"
        );
    }

    #[tokio::test]
    async fn get_leaves_out_a_citation_whose_block_id_is_another_blocks_by_now() {
        let ctx = ctx();
        let s = &ctx.store;
        let a = saved(s, "https://example.com/a", "A");
        let [wal, mvcc] = [
            "The write-ahead log is flushed before the page it describes, so a crash never leaves a page newer than its log record.",
            "Multiversion concurrency control keeps old versions of a row, so readers see a snapshot and never wait for writers.",
        ];
        fetched(s, a, "A", &[SSI, wal]);
        let blocks = || s.get_article(a, "ja").unwrap().unwrap().blocks.into_iter().map(|b| (b.id, b.block.text)).collect::<Vec<_>>();
        let cited = blocks()[1].0;
        let on = Ask {
            article_id: a,
            block_id: Some(cited),
            parent: None,
            origin: StickyOrigin::Text,
            kind: StickyKind::Detail,
            quote: "log",
            quote_prefix: None,
            quote_suffix: None,
            question: "",
        };
        let sticky = stickies::ask(s, &Answers(2), &tokio::sync::Semaphore::new(1), on).await.unwrap();
        assert_eq!(sticky.messages[0].citations.iter().map(|c| (c.block_id, c.text.as_str())).collect::<Vec<_>>(), [(cited, wal)]);
        let citations = || async {
            let out = run(&ctx, Op::Get { id: a.into(), blocks: false, translation: false, stickies: true }).await.unwrap();
            out.json["stickies"][0]["messages"][0]["citations"].clone()
        };
        assert_eq!(citations().await, json!([{ "n": 2, "block_id": cited }]));

        // The cited block goes, and with it the highest id: the next block inserted gets that id, and the cited text
        // comes back under another, so that neither the id nor the text alone names the cited block.
        fetched(s, a, "A", &[SSI]);
        fetched(s, a, "A", &[SSI, mvcc, wal]);
        assert_eq!(blocks()[1..], [(cited, mvcc.to_string()), (cited + 1, wal.to_string())]);
        assert_eq!(citations().await, json!([]));
    }

    #[tokio::test]
    async fn current_is_the_last_focused_window_s_article_and_selection_with_every_window_s_articles() {
        let mut ctx = ctx();
        let s = ctx.store.clone();
        let [a, b, c, gone] = ["a", "b", "c", "d"].map(|n| saved(&s, &format!("https://example.com/{n}"), n));
        s.delete_article(gone).unwrap();
        let passage = |r: &str| Some(Passage { reference: r.parse().unwrap(), text: "the selected text".into() });
        let screens = vec![
            Screen { focused: Some(b), passage: passage(&format!("lattice:article/{b}#b3-b4")), open: vec![a, b, gone] },
            Screen { focused: Some(c), passage: passage(&format!("lattice:article/{c}#b9")), open: vec![c, a] },
        ];
        ctx.on_screen = Some(Arc::new(move || screens.clone()));
        let out = run(&ctx, Op::Current {}).await.unwrap().json;
        let doc = |id: i64, n: &str| json!({ "ref": format!("lattice:article/{id}"), "id": id, "title": n, "url": format!("https://example.com/{n}") });
        assert_eq!(out["focused"], doc(b, "b"));
        assert_eq!(out["passage"], json!({ "ref": format!("lattice:article/{b}#b3-b4"), "text": "the selected text" }), "the focused window's alone");
        assert_eq!(out["open"], json!([doc(a, "a"), doc(b, "b"), doc(c, "c")]), "each once, and not a deleted one");

        let left_behind = vec![Screen { focused: Some(a), passage: passage(&format!("lattice:article/{b}#b3")), open: vec![a, b] }];
        ctx.on_screen = Some(Arc::new(move || left_behind.clone()));
        assert_eq!(run(&ctx, Op::Current {}).await.unwrap().json["passage"], Value::Null, "a selection in a tab not in focus");

        let deleted = vec![Screen { focused: Some(gone), passage: passage(&format!("lattice:article/{gone}#b1")), open: vec![gone] }];
        ctx.on_screen = Some(Arc::new(move || deleted.clone()));
        assert_eq!(run(&ctx, Op::Current {}).await.unwrap().json, json!({ "focused": null, "passage": null, "open": [] }));

        ctx.on_screen = Some(Arc::new(Vec::new));
        assert_eq!(run(&ctx, Op::Current {}).await.unwrap().json, json!({ "focused": null, "passage": null, "open": [] }), "no window yet");
        ctx.on_screen = None;
        assert!(run(&ctx, Op::Current {}).await.is_err_and(|e| e.contains("only the Lattice app")));
    }

    #[tokio::test]
    async fn get_by_a_reference_returns_its_blocks_alone_in_the_articles_order() {
        let ctx = ctx();
        let s = &ctx.store;
        let [wal, mvcc] = [
            "The write-ahead log is flushed before the page it describes, so a crash never leaves a page newer than its log record.",
            "Multiversion concurrency control keeps old versions of a row, so readers see a snapshot and never wait for writers.",
        ];
        let (a, b) = (saved(s, "https://example.com/a", "A"), saved(s, "https://example.com/b", "B"));
        fetched(s, a, "A", &[SSI, wal, mvcc]);
        let ids: Vec<i64> = s.get_article(a, "ja").unwrap().unwrap().blocks.iter().map(|b| b.id).collect();
        let elsewhere = s.get_article(b, "ja").unwrap().unwrap().blocks[0].id;
        assert_eq!(ids.len(), 3);
        let key = translate::article_target(s, a).unwrap().key();
        let units = [lattice_core::segments::Unit { source: wal.into(), translation: "先行書き込みログ".into() }];
        let hash = lattice_core::store::sha256_hex(wal);
        s.insert_segments(&key, "v", None, &[(hash.as_str(), &units[..], "p", None)]).unwrap();

        let get = |id: &str, translation| run(&ctx, Op::Get { id: id.parse().unwrap(), blocks: false, translation, stickies: false });
        let by_id = get(&a.to_string(), false).await.unwrap();
        let by_ref = get(&format!("lattice:article/{a}"), false).await.unwrap();
        assert_eq!((&by_ref.json, &by_ref.text), (&by_id.json, &by_id.text), "a reference without blocks is the id");
        let all = run(&ctx, Op::Get { id: a.into(), blocks: true, translation: true, stickies: false }).await.unwrap();
        let listed: Vec<&str> = all.text.lines().filter(|l| l.starts_with("[block ")).collect();
        let head = "# A
<https://example.com/a>
";

        let one = get(&format!("lattice:article/{a}#b{}", ids[1]), true).await.unwrap();
        assert_eq!(one.json["blocks"], json!([all.json["blocks"][1]]), "with its id, as with blocks");
        assert_eq!(one.json["blocks"][0]["translation"], "先行書き込みログ");
        assert!(
            one.text.ends_with(&format!(
                "
[block {}] paragraph: 先行書き込みログ
",
                ids[1]
            )),
            "{}",
            one.text
        );
        assert_eq!((&one.json["article"], one.json.get("text")), (&by_id.json["article"], None));
        assert_eq!(
            one.text,
            format!(
                "{head}
{}
",
                listed[1]
            )
        );

        for run_of in [format!("#b{}-b{}", ids[1], ids[2]), format!("#b{}-b{}", ids[2], ids[1])] {
            let out = get(&format!("lattice:article/{a}{run_of}"), true).await.unwrap();
            assert_eq!(out.json["blocks"], json!([all.json["blocks"][1], all.json["blocks"][2]]), "{run_of}");
            assert_eq!(
                out.text,
                format!(
                    "{head}
{}
{}
",
                    listed[1], listed[2]
                ),
                "{run_of}"
            );
        }
        for missing in [format!("#b{elsewhere}"), format!("#b{}-b{elsewhere}", ids[0])] {
            let e = get(&format!("lattice:article/{a}{missing}"), false).await.err();
            assert_eq!(e, Some(format!("no block {elsewhere} in article {a}")), "{missing}");
        }

        // Fetched again with a paragraph inserted: the kept blocks keep their ids and the new one gets a larger id, so
        // the run between two kept blocks holds a block whose id is outside them.
        let inserted = "Two-phase locking holds every lock until the transaction ends, which serializes conflicting writers.";
        fetched(s, a, "A", &[SSI, inserted, wal, mvcc]);
        let now: Vec<i64> = s.get_article(a, "ja").unwrap().unwrap().blocks.iter().map(|b| b.id).collect();
        assert_eq!((now[0], now[2], now[3]), (ids[0], ids[1], ids[2]), "{now:?}");
        assert!(now[1] > ids[2], "{now:?}");
        for (from, to, want) in [(ids[0], ids[1], &now[..3]), (ids[1], ids[2], &now[2..])] {
            let out = get(&format!("lattice:article/{a}#b{from}-b{to}"), false).await.unwrap();
            let got: Vec<i64> = out.json["blocks"].as_array().unwrap().iter().map(|b| b["id"].as_i64().unwrap()).collect();
            assert_eq!(got, want, "#b{from}-b{to}: by the article's order, not by id");
        }
    }

    fn reads(id: i64) -> Vec<Op> {
        vec![
            Op::Search { query: "wal".into(), kind: SearchKind::All, scope: None, limit: 1 },
            Op::Get { id: id.into(), blocks: false, translation: false, stickies: false },
            Op::List { scope: None, limit: 10 },
            Op::Summary { id },
            Op::Tags {},
            Op::Feeds {},
            Op::Workbenches {},
            Op::GetWorkbench { id: 1 },
            Op::Concepts { query: None },
            Op::GetConcept { id: Some(1), name: None },
            Op::StudySites {},
            Op::Jobs {},
            Op::Ask { question: "What is MVCC?".into(), scope: Some("tag:nothing".into()) },
        ]
    }

    /// Every edit-role change, aimed at article `id` and at workbench, concept, study site, feed and folder 1.
    fn edits(id: i64) -> Vec<Op> {
        vec![
            Op::Save { url: "https://example.com/b".into(), run: false },
            Op::Tag { id, name: "later".into() },
            Op::Untag { id, name: "later".into() },
            Op::Read { id },
            Op::Unread { id },
            Op::Favorite { id },
            Op::Unfavorite { id },
            Op::RenameArticle { id, title: "Mine".into() },
            Op::CreateWorkbench { name: "Reading".into() },
            Op::RenameWorkbench { id: 2, name: "Later".into() },
            Op::SetWorkbenchDescription { id: 1, description: "Everyday".into() },
            Op::SetWorkbenchPad { id: 1, body: "Mine".into(), revision: 1 },
            Op::AppendWorkbenchPad { id: 1, text: "More".into() },
            Op::AddToWorkbench { workbench: 1, article: id },
            Op::RemoveFromWorkbench { workbench: 1, article: id },
            Op::CreateConcept { name: "MVCC".into(), aliases: Vec::new(), definition: String::new(), edge_cases: String::new() },
            Op::UpdateConcept { id: 1, name: None, aliases: None, definition: Some("Snapshots".into()), edge_cases: None },
            Op::AppendConceptNote { id: 1, text: "More".into() },
            Op::CreateStudySite { name: "Book".into(), url_prefix: "https://example.com/book/".into() },
            Op::UpdateStudySite {
                id: 1,
                name: Some("Mine".into()),
                url_prefix: None,
                passthrough_keys: Some(true),
                skip_translate: None,
                requires_login: None,
            },
            Op::SetStudySiteResume { id: 1, url: Some("https://example.com/book/1".into()) },
            Op::AddFeed { url: "http://127.0.0.1:9/feed.xml".into(), folder: None },
            Op::RenameFeed { id: 1, name: Some("Mine".into()) },
            Op::MoveFeed { id: 1, folder: Some("Tech".into()) },
            Op::RenameFolder { id: 1, name: "News".into() },
        ]
    }

    fn deletions(id: i64) -> Vec<Op> {
        vec![
            Op::DeleteArticle { id },
            Op::DeleteWorkbench { id: 2 },
            Op::DeleteConcept { id: 1 },
            Op::DeleteStudySite { id: 1 },
            Op::RemoveFeed { id: 1 },
            Op::DeleteFolder { id: 1 },
        ]
    }

    /// What the refused calls must leave as it was.
    fn library(s: &Store) -> Value {
        let articles: Vec<Value> = s
            .list_articles_sorted(&ArticleFilter::All, ArticleSort::SavedDesc)
            .unwrap()
            .iter()
            .map(|a| json!([a.id, a.title, a.read_status, a.favorite, a.tags]))
            .collect();
        json!({
            "articles": articles,
            "workbenches": workbenches::list(s).unwrap(),
            "concepts": concepts::list(s).unwrap(),
            "study_sites": study_sites::list(s).unwrap(),
            "feeds": feeds::list(s).unwrap(),
            "folders": feed_folders::list(s).unwrap(),
        })
    }

    #[test]
    fn every_op_is_a_read_an_edit_or_a_deletion_and_is_tried_below() {
        let ops = Op::augment_subcommands(clap::Command::new("lattice-cli")).get_subcommands().count();
        assert_eq!(reads(1).len() + edits(1).len() + deletions(1).len(), ops);
        assert!(reads(1).iter().all(|op| op.role() == Role::Read));
        assert!(edits(1).iter().all(|op| op.role() == Role::Edit));
        assert!(deletions(1).iter().all(|op| op.role() == Role::Delete));
    }

    #[tokio::test]
    async fn the_read_role_runs_every_read_and_refuses_every_change() {
        let ctx = Ctx { role: Role::Read, ..ctx() };
        let id = saved(&ctx.store, "https://example.com/a", "A");
        workbenches::create(&ctx.store, "Reading").unwrap();
        concepts::create(&ctx.store, &concepts::ConceptInput { name: "WAL".into(), ..Default::default() }).unwrap();
        study_sites::create(&ctx.store, "Book", "https://example.com/book/", StudySiteProfile::default()).unwrap();
        let before = library(&ctx.store);
        for op in edits(id).into_iter().chain(deletions(id)) {
            let name = format!("{op:?}");
            assert!(run(&ctx, op).await.is_err_and(|e| e.contains("pass --allow-")), "{name}");
        }
        assert_eq!(library(&ctx.store), before, "nothing changed");
        for op in reads(id) {
            let name = format!("{op:?}");
            run(&ctx, op).await.unwrap_or_else(|e| panic!("{name}: {e}"));
        }
    }

    #[tokio::test]
    async fn the_edit_role_refuses_every_deletion() {
        let ctx = ctx();
        let s = &ctx.store;
        let id = saved(s, "https://example.com/a", "A");
        workbenches::create(s, "Reading").unwrap();
        concepts::create(s, &concepts::ConceptInput { name: "WAL".into(), ..Default::default() }).unwrap();
        study_sites::create(s, "Book", "https://example.com/book/", StudySiteProfile::default()).unwrap();
        feeds::add(s, "https://example.com/feed.xml", Some(feed_folders::create(s, "Tech").unwrap())).unwrap();
        let before = library(s);
        for op in deletions(id) {
            let name = format!("{op:?}");
            assert!(run(&ctx, op).await.is_err_and(|e| e.contains("--allow-delete")), "{name}");
        }
        assert_eq!(library(s), before, "nothing deleted");
    }

    #[tokio::test]
    async fn an_article_change_can_be_undone() {
        let ctx = ctx();
        let id = saved(&ctx.store, "https://example.com/a", "Found title");
        let before = library(&ctx.store);
        run(&ctx, Op::Tag { id, name: "later".into() }).await.unwrap();
        run(&ctx, Op::Read { id }).await.unwrap();
        run(&ctx, Op::Favorite { id }).await.unwrap();
        run(&ctx, Op::RenameArticle { id, title: "Mine".into() }).await.unwrap();
        let changed = article(&ctx.store, id).unwrap();
        assert_eq!(
            (changed.tags.clone(), changed.read_status.as_str(), changed.favorite, changed.title.as_deref()),
            (vec!["later".to_string()], "read", true, Some("Mine"))
        );
        run(&ctx, Op::Untag { id, name: "later".into() }).await.unwrap();
        run(&ctx, Op::Unread { id }).await.unwrap();
        run(&ctx, Op::Unfavorite { id }).await.unwrap();
        run(&ctx, Op::RenameArticle { id, title: String::new() }).await.unwrap();
        assert_eq!(library(&ctx.store), before, "back as it was");
        assert!(run(&ctx, Op::Unread { id: id + 1 }).await.is_err(), "no such article");
    }

    #[tokio::test]
    async fn workbenches_are_managed_by_id() {
        let ctx = Ctx { role: Role::Delete, ..ctx() };
        let s = &ctx.store;
        // Saved first so that the article and workbench ids differ: a swap of the two would not show otherwise.
        saved(s, "https://example.com/first", "First");
        saved(s, "https://example.com/second", "Second");
        let id = saved(s, "https://example.com/a", "A");
        let g = run(&ctx, Op::CreateWorkbench { name: "Reading".into() }).await.unwrap().json["id"].as_i64().unwrap();
        run(&ctx, Op::RenameWorkbench { id: g, name: "Later".into() }).await.unwrap();
        run(&ctx, Op::AddToWorkbench { workbench: g, article: id }).await.unwrap();
        let row = workbenches::get(s, g).unwrap();
        assert_eq!((row.name.as_str(), row.count), ("Later", 1));
        run(&ctx, Op::SetWorkbenchDescription { id: g, description: "Read before the move.\nSkip the benchmarks.".into() }).await.unwrap();
        let out = run(&ctx, Op::Workbenches {}).await.unwrap();
        assert!(
            out.text.ends_with(&format!("{g:>4}  Later  1 articles\n      Read before the move.\n      Skip the benchmarks.")),
            "the description's lines go under the workbench: {}",
            out.text
        );
        assert_eq!(out.json[1]["description"], "Read before the move.\nSkip the benchmarks.");

        run(&ctx, Op::AppendWorkbenchPad { id: g, text: "First thought".into() }).await.unwrap();
        let got = run(&ctx, Op::GetWorkbench { id: g }).await.unwrap();
        assert_eq!((got.json["workbench"]["pad_body"].clone(), got.json["workbench"]["pad_revision"].clone()), (json!("First thought"), json!(2)));
        assert_eq!(got.json["articles"][0]["id"], id);
        assert!(got.text.contains("## Pad (revision 2)\n\nFirst thought"), "{}", got.text);
        let stale = run(&ctx, Op::SetWorkbenchPad { id: g, body: "Overwritten".into(), revision: 1 }).await.err().unwrap();
        assert!(stale.contains("revision 2"), "{stale}");
        run(&ctx, Op::SetWorkbenchPad { id: g, body: "Rewritten".into(), revision: 2 }).await.unwrap();
        assert_eq!(workbenches::get(s, g).unwrap().pad_body, "Rewritten");
        let edit = Ctx { store: ctx.store.clone(), providers: ctx.providers.clone(), role: Role::Edit, on_screen: None };
        let erased = run(&edit, Op::SetWorkbenchPad { id: g, body: " ".into(), revision: 3 }).await.err().unwrap();
        assert!(erased.contains("--allow-delete"), "{erased}");
        assert_eq!(workbenches::get(s, g).unwrap().pad_body, "Rewritten", "an editor cannot empty the pad");
        run(&ctx, Op::SetWorkbenchPad { id: g, body: String::new(), revision: 3 }).await.unwrap();
        run(&edit, Op::SetWorkbenchPad { id: g, body: String::new(), revision: 4 }).await.unwrap();
        run(&edit, Op::SetWorkbenchPad { id: g, body: "Again".into(), revision: 5 }).await.unwrap();
        assert_eq!(workbenches::get(s, g).unwrap().pad_body, "Again");

        assert!(run(&ctx, Op::AddToWorkbench { workbench: g, article: id + 1 }).await.is_err(), "no such article");
        assert!(run(&ctx, Op::AddToWorkbench { workbench: g + 1, article: id }).await.is_err(), "no such workbench");
        assert!(run(&ctx, Op::RemoveFromWorkbench { workbench: g + 1, article: id }).await.is_err(), "no such workbench");
        assert!(run(&ctx, Op::RemoveFromWorkbench { workbench: g, article: id + 1 }).await.is_err(), "no such article");
        run(&ctx, Op::RemoveFromWorkbench { workbench: g, article: id }).await.unwrap();
        assert_eq!(workbenches::get(s, g).unwrap().count, 0);
        run(&ctx, Op::AddToWorkbench { workbench: g, article: id }).await.unwrap();
        let scratch = workbenches::scratch(s).unwrap().id;
        assert!(run(&ctx, Op::DeleteWorkbench { id: scratch }).await.is_err(), "the scratch desk stays");
        run(&ctx, Op::DeleteWorkbench { id: g }).await.unwrap();
        assert_eq!(workbenches::list(s).unwrap().len(), 1);
        assert_eq!(s.list_articles_sorted(&ArticleFilter::All, ArticleSort::SavedDesc).unwrap().len(), 3, "every article stays, the one on the desk too");
        assert!(run(&ctx, Op::DeleteWorkbench { id: g }).await.is_err(), "already gone");
    }

    #[tokio::test]
    async fn concepts_are_found_by_id_name_or_alias_and_changed_in_part() {
        let ctx = Ctx { role: Role::Delete, ..ctx() };
        let create = |name: &str, aliases: &[&str], definition: &str| Op::CreateConcept {
            name: name.into(),
            aliases: aliases.iter().map(|a| a.to_string()).collect(),
            definition: definition.into(),
            edge_cases: String::new(),
        };
        let c = run(&ctx, create("MVCC", &["Multiversion concurrency control"], "Readers see a snapshot.")).await.unwrap().json["id"].as_i64().unwrap();
        run(&ctx, create("Raft", &[], "Consensus by an elected leader.")).await.unwrap();
        assert!(run(&ctx, create("mvcc", &[], "")).await.is_err(), "names are unique ignoring case");

        let names = |out: Out| out.json.as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(names(run(&ctx, Op::Concepts { query: None }).await.unwrap()), ["MVCC", "Raft"]);
        assert_eq!(names(run(&ctx, Op::Concepts { query: Some("SNAPSHOT".into()) }).await.unwrap()), ["MVCC"], "the definition, ignoring case");
        assert_eq!(names(run(&ctx, Op::Concepts { query: Some("multiversion".into()) }).await.unwrap()), ["MVCC"], "an alias");
        for (id, name) in [(Some(c), None), (None, Some("mvcc")), (None, Some("multiversion CONCURRENCY control"))] {
            let got = run(&ctx, Op::GetConcept { id, name: name.map(Into::into) }).await.unwrap();
            assert_eq!(got.json["id"], c, "{name:?}");
        }
        assert!(run(&ctx, Op::GetConcept { id: None, name: Some("Paxos".into()) }).await.is_err());
        assert!(run(&ctx, Op::GetConcept { id: None, name: None }).await.is_err());

        let out = run(&ctx, Op::UpdateConcept { id: c, name: None, aliases: None, definition: None, edge_cases: Some("Long transactions bloat.".into()) })
            .await
            .unwrap();
        assert_eq!(
            (out.json["name"].clone(), out.json["aliases"].clone(), out.json["definition"].clone(), out.json["edge_cases"].clone()),
            (json!("MVCC"), json!(["Multiversion concurrency control"]), json!("Readers see a snapshot."), json!("Long transactions bloat.")),
            "what was left out stays"
        );
        let edit = Ctx { store: ctx.store.clone(), providers: ctx.providers.clone(), role: Role::Edit, on_screen: None };
        let erase = |definition: &str, edge_cases: Option<&str>| Op::UpdateConcept {
            id: c,
            name: None,
            aliases: None,
            definition: Some(definition.into()),
            edge_cases: edge_cases.map(Into::into),
        };
        assert!(run(&edit, erase(" ", None)).await.err().unwrap().contains("--allow-delete"));
        assert!(run(&edit, erase("Readers see a snapshot.", Some(""))).await.is_err(), "nor its edge cases");
        assert_eq!(concepts::get(&ctx.store, c).unwrap().definition, "Readers see a snapshot.", "an editor cannot empty the definition");
        let out = run(&ctx, Op::AppendConceptNote { id: c, text: "Vacuum reclaims.".into() }).await.unwrap();
        assert_eq!(out.json["definition"], "Readers see a snapshot.\n\nVacuum reclaims.");
        assert!(out.text.contains("## Edge cases\n\nLong transactions bloat."), "{}", out.text);
        assert_eq!(Op::DeleteConcept { id: c }.deletion(&ctx.store), Ok(Deletion::Concept { name: "MVCC".into() }));
        run(&ctx, Op::DeleteConcept { id: c }).await.unwrap();
        assert!(run(&ctx, Op::DeleteConcept { id: c }).await.is_err(), "already gone");
    }

    #[tokio::test]
    async fn study_sites_are_registered_changed_and_scoped() {
        let ctx = Ctx { role: Role::Delete, ..ctx() };
        let s = &ctx.store;
        let out = run(&ctx, Op::CreateStudySite { name: "Kernel book".into(), url_prefix: "https://example.com/book".into() }).await.unwrap();
        let id = out.json["id"].as_i64().unwrap();
        assert_eq!(out.json["url_prefix"], "https://example.com/book/");
        let page = study_sites::save_site_page(
            s,
            &study_sites::SaveSitePageInput {
                study_site_id: id,
                url: "https://example.com/book/ch1".into(),
                html: format!("<html><head><title>Ch 1</title></head><body><article><p>{SSI}</p></article></body></html>"),
            },
            "none",
        )
        .unwrap();
        let out = run(&ctx, Op::UpdateStudySite { id, name: None, url_prefix: None, passthrough_keys: Some(true), skip_translate: None, requires_login: None })
            .await
            .unwrap();
        assert_eq!((out.json["name"].clone(), out.json["profile"]["passthrough_keys"].clone()), (json!("Kernel book"), json!(true)));
        run(&ctx, Op::SetStudySiteResume { id, url: Some("https://example.com/book/ch1".into()) }).await.unwrap();
        assert!(run(&ctx, Op::SetStudySiteResume { id, url: Some("https://example.com/other".into()) }).await.is_err(), "outside the site");
        let listed = run(&ctx, Op::StudySites {}).await.unwrap();
        assert_eq!((listed.json[0]["resume_url"].clone(), listed.json[0]["pages"].clone()), (json!("https://example.com/book/ch1"), json!(1)));
        assert!(listed.text.contains("continue: https://example.com/book/ch1"), "{}", listed.text);
        let scoped = run(&ctx, Op::List { scope: Some(format!("site:{id}")), limit: 10 }).await.unwrap();
        assert_eq!(scoped.json["articles"][0]["id"], page);
        assert_eq!(run(&ctx, Op::List { scope: Some("site_page".into()), limit: 10 }).await.unwrap().json["total"], 1);
        assert_eq!(
            Op::DeleteStudySite { id }.deletion(s),
            Ok(Deletion::StudySite { name: "Kernel book".into(), url: "https://example.com/book/".into(), pages: 1 })
        );
        run(&ctx, Op::DeleteStudySite { id }).await.unwrap();
        assert!(article(s, page).is_ok(), "its pages stay");
    }

    #[tokio::test]
    async fn search_reads_the_users_writing_by_kind() {
        let ctx = ctx();
        let s = &ctx.store;
        let id = saved(s, "https://example.com/a", "A");
        s.set_note(id, "write skew needs serializable", 0).unwrap();
        concepts::create(
            s,
            &concepts::ConceptInput { name: "Write skew".into(), definition: "Two snapshots each miss the other's write.".into(), ..Default::default() },
        )
        .unwrap();
        let search = |kind| run(&ctx, Op::Search { query: "skew".into(), kind, scope: None, limit: 10 });
        let types = |out: &Out| out.json["hits"].as_array().unwrap().iter().map(|h| h["type"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let all = search(SearchKind::All).await.unwrap();
        assert_eq!(all.json["mode"], "full_text");
        assert_eq!(types(&all), ["doc", "doc", "block"], "the user's own writing first");
        assert!(all.text.contains(&format!("[note on article {id}] A\n  write skew needs serializable")), "{}", all.text);
        assert!(all.text.contains("[concept "), "{}", all.text);
        assert_eq!(types(&search(SearchKind::Articles).await.unwrap()), ["block"]);
        let notes = search(SearchKind::Notes).await.unwrap();
        assert_eq!((types(&notes), notes.json["hits"][0]["kind"].clone()), (vec!["doc".to_string()], json!("article_note")));
        assert_eq!(search(SearchKind::Concepts).await.unwrap().json["hits"][0]["kind"], "concept");

        let desk = workbenches::create(s, "Isolation").unwrap();
        workbenches::append_pad(s, desk, "skew on this desk").unwrap();
        let other = workbenches::create(s, "Other").unwrap();
        workbenches::append_pad(s, other, "skew elsewhere").unwrap();
        let scoped =
            run(&ctx, Op::Search { query: "skew".into(), kind: SearchKind::Notes, scope: Some(format!("workbench:{desk}")), limit: 10 }).await.unwrap();
        let pads = scoped.json["hits"].as_array().unwrap().iter().map(|h| (h["kind"].clone(), h["entity_id"].clone())).collect::<Vec<_>>();
        assert_eq!(pads, [(json!("workbench_pad"), json!(desk))], "the desk's own pad, though it holds no articles");
    }

    /// Serves an RSS channel titled "Local" with these items, and a context allowed to load it from its URL.
    async fn local_feed(items: &'static str) -> (Ctx, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://localhost:{}/feed.xml", listener.local_addr().unwrap().port());
        let feed = format!(r#"<?xml version="1.0"?><rss version="2.0"><channel><title>Local</title><link>https://example.com/</link>{items}</channel></rss>"#);
        let app = axum::Router::new().route("/feed.xml", axum::routing::get(move || async move { ([("content-type", "application/rss+xml")], feed) }));
        tokio::spawn(async move { axum::serve(listener, app).await });
        let mut ctx = ctx();
        let local = lattice_core::network::NetworkSettings { allow: vec!["localhost".into()], ..Default::default() };
        Arc::get_mut(&mut ctx.providers).unwrap().http = lattice_core::fetch::HttpClient::configured(&local).unwrap();
        (ctx, url)
    }

    #[tokio::test]
    async fn a_feed_goes_into_a_folder_by_name_and_a_refused_name_adds_nothing() {
        let (ctx, url) = local_feed("").await;
        let s = &ctx.store;
        // Made first so that the feed and folder ids differ: a swap of the two would not show otherwise.
        feed_folders::create(s, "Other").unwrap();
        assert!(run(&ctx, Op::AddFeed { url: url.clone(), folder: Some(" ".into()) }).await.is_err(), "no folder has an empty name");
        assert!(feeds::list(s).unwrap().is_empty(), "the refused call subscribed to nothing");
        run(&ctx, Op::AddFeed { url, folder: Some("Tech".into()) }).await.unwrap();
        let row = feeds::list(s).unwrap().remove(0);
        assert_eq!((row.title.as_deref(), row.folder.as_deref()), (Some("Local"), Some("Tech")));
    }

    #[tokio::test]
    async fn feeds_and_folders_are_managed_by_id() {
        let ctx = Ctx { role: Role::Delete, ..ctx() };
        let s = &ctx.store;
        assert!(run(&ctx, Op::AddFeed { url: "http://127.0.0.1:9/feed.xml".into(), folder: Some("Tech".into()) }).await.is_err());
        assert!(feeds::list(s).unwrap().is_empty() && feed_folders::list(s).unwrap().is_empty(), "a feed that does not load is not kept");
        // Made first so that the feed and folder ids differ: a swap of the two would not show otherwise.
        feed_folders::create(s, "Other").unwrap();
        let (f, _) = feeds::add(s, "https://example.com/feed.xml", None).unwrap();
        let shown = || {
            let row = feeds::list(s).unwrap().remove(0);
            (row.custom_title, row.folder)
        };
        run(&ctx, Op::RenameFeed { id: f, name: Some("Mine".into()) }).await.unwrap();
        run(&ctx, Op::MoveFeed { id: f, folder: Some("Tech".into()) }).await.unwrap();
        assert_eq!(shown(), (Some("Mine".into()), Some("Tech".into())), "the folder was made");
        let folder = feed_folders::list(s).unwrap().into_iter().find(|d| d.name == "Tech").unwrap().id;
        run(&ctx, Op::RenameFolder { id: folder, name: "News".into() }).await.unwrap();
        run(&ctx, Op::RenameFeed { id: f, name: None }).await.unwrap();
        assert_eq!(shown(), (None, Some("News".into())));
        run(&ctx, Op::MoveFeed { id: f, folder: None }).await.unwrap();
        assert_eq!(shown(), (None, None));
        assert!(run(&ctx, Op::MoveFeed { id: f + 1, folder: Some("Ghost".into()) }).await.is_err(), "no such feed, and no folder made for it");
        run(&ctx, Op::MoveFeed { id: f, folder: Some("news".into()) }).await.unwrap();
        assert_eq!(feed_folders::list(s).unwrap().len(), 2, "an existing folder, found without regard to case");
        run(&ctx, Op::DeleteFolder { id: folder }).await.unwrap();
        assert_eq!(shown(), (None, None), "the feed stays, in no folder");
        run(&ctx, Op::RemoveFeed { id: f }).await.unwrap();
        assert!(feeds::list(s).unwrap().is_empty());
        assert!(run(&ctx, Op::RemoveFeed { id: f }).await.is_err(), "already gone");
        assert!(run(&ctx, Op::DeleteFolder { id: folder }).await.is_err(), "already gone");
    }

    #[tokio::test]
    async fn a_deletion_names_what_the_library_holds() {
        let ctx = Ctx { role: Role::Delete, ..ctx() };
        let s = &ctx.store;
        let id = saved(s, "https://example.com/a", "Found title");
        let g = run(&ctx, Op::CreateWorkbench { name: "Reading".into() }).await.unwrap().json["id"].as_i64().unwrap();
        run(&ctx, Op::AddToWorkbench { workbench: g, article: id }).await.unwrap();
        let (f, _) = feeds::add(s, "https://example.com/feed.xml", None).unwrap();
        run(&ctx, Op::MoveFeed { id: f, folder: Some("Tech".into()) }).await.unwrap();
        let folder = feed_folders::list(s).unwrap().remove(0).id;

        assert_eq!(Op::DeleteArticle { id }.deletion(s), Ok(Deletion::Article { title: Some("Found title".into()), url: "https://example.com/a".into() }));
        assert_eq!(Op::DeleteWorkbench { id: g }.deletion(s), Ok(Deletion::Workbench { name: "Reading".into(), articles: 1 }));
        let feed = |title: Option<&str>| Deletion::Feed { title: title.map(Into::into), url: "https://example.com/feed.xml".into(), articles: 0 };
        assert_eq!(Op::RemoveFeed { id: f }.deletion(s), Ok(feed(None)), "not loaded yet");
        run(&ctx, Op::RenameFeed { id: f, name: Some("Mine".into()) }).await.unwrap();
        assert_eq!(Op::RemoveFeed { id: f }.deletion(s), Ok(feed(Some("Mine"))), "the user's name for it");
        assert_eq!(Op::DeleteFolder { id: folder }.deletion(s), Ok(Deletion::Folder { name: "Tech".into(), feeds: 1 }));

        let missing = [Op::DeleteArticle { id: id + 100 }, Op::DeleteWorkbench { id: g + 100 }, Op::DeleteConcept { id: 100 }, Op::DeleteStudySite { id: 100 }];
        for op in missing {
            assert!(op.deletion(s).is_err(), "{op:?}");
        }
    }

    #[tokio::test]
    async fn a_loaded_feed_is_named_as_the_feed_list_names_it() {
        let (ctx, url) = local_feed("<item><title>A</title><link>https://example.com/a</link></item>").await;
        let s = &ctx.store;
        saved(s, "https://example.com/a", "A");
        let f = run(&ctx, Op::AddFeed { url: url.clone(), folder: None }).await.unwrap().json["id"].as_i64().unwrap();
        let feed = |title: &str| Ok(Deletion::Feed { title: Some(title.into()), url: url.clone(), articles: 1 });
        assert_eq!(Op::RemoveFeed { id: f }.deletion(s), feed("Local"), "its own title, and the article it brought");
        run(&ctx, Op::RenameFeed { id: f, name: Some("Mine".into()) }).await.unwrap();
        assert_eq!(Op::RemoveFeed { id: f }.deletion(s), feed("Mine"), "the user's name over its own");
    }

    #[test]
    fn a_target_stays_the_same_while_its_title_or_counts_change() {
        let article = |title: Option<&str>, url: &str| Deletion::Article { title: title.map(Into::into), url: url.into() };
        assert!(article(None, "https://a").same_target(&article(Some("Fetched since"), "https://a")));
        assert!(!article(Some("A"), "https://a").same_target(&article(Some("A"), "https://b")), "an id that came back on another article");
        let feed = |title: &str, url: &str, articles| Deletion::Feed { title: Some(title.into()), url: url.into(), articles };
        assert!(feed("A", "https://a/feed", 1).same_target(&feed("Renamed", "https://a/feed", 9)));
        assert!(!feed("A", "https://a/feed", 1).same_target(&feed("A", "https://b/feed", 1)));
        let group = |name: &str, articles| Deletion::Workbench { name: name.into(), articles };
        let site = |name: &str, url: &str, pages| Deletion::StudySite { name: name.into(), url: url.into(), pages };
        assert!(site("Book", "https://a/", 1).same_target(&site("Renamed", "https://a/", 3)));
        assert!(!site("Book", "https://a/", 1).same_target(&site("Book", "https://b/", 1)));
        let concept = |name: &str| Deletion::Concept { name: name.into() };
        assert!(concept("MVCC").same_target(&concept("MVCC")) && !concept("MVCC").same_target(&concept("Raft")));
        assert!(group("Reading", 1).same_target(&group("Reading", 2)));
        assert!(!group("Reading", 1).same_target(&group("Later", 1)));
        let folder = |name: &str, feeds| Deletion::Folder { name: name.into(), feeds };
        assert!(folder("Tech", 1).same_target(&folder("Tech", 0)));
        assert!(!folder("Tech", 1).same_target(&folder("News", 1)));
        assert!(!group("Tech", 1).same_target(&folder("Tech", 1)), "another kind");
    }

    #[tokio::test]
    async fn deleting_an_article_removes_it() {
        let ctx = Ctx { role: Role::Delete, ..ctx() };
        let id = saved(&ctx.store, "https://example.com/a", "A");
        let other = saved(&ctx.store, "https://example.com/b", "B");
        run(&ctx, Op::DeleteArticle { id }).await.unwrap();
        let left: Vec<i64> = ctx.store.list_articles_sorted(&ArticleFilter::All, ArticleSort::SavedDesc).unwrap().iter().map(|a| a.id).collect();
        assert_eq!(left, [other]);
        assert!(run(&ctx, Op::DeleteArticle { id }).await.is_err(), "already gone");
    }

    #[test]
    fn only_a_change_has_anything_to_show_the_app() {
        for op in reads(7) {
            assert_eq!(op.effects(), Effects::default(), "{op:?}");
        }
        // The article itself, every list (an id no article has), and whether fetchers, feeds or vocab must hear.
        let (one, lists, feeds) = ((7, false, false, false), (0, false, false, false), (0, false, true, false));
        let none = (-1, false, false, false);
        let expected = [
            (0, true, false, false),
            one,
            one,
            one,
            one,
            one,
            one,
            one,
            lists,
            lists,
            lists,
            lists,
            lists,
            one,
            one,
            none,
            none,
            none,
            lists,
            lists,
            lists,
            (0, true, true, false),
            feeds,
            feeds,
            feeds,
            (7, false, true, true),
            lists,
            none,
            lists,
            feeds,
            feeds,
        ];
        let ops: Vec<Op> = edits(7).into_iter().chain(deletions(7)).collect();
        assert_eq!(ops.len(), expected.len());
        for (op, (article, fetch, feeds, vocab)) in ops.iter().zip(expected) {
            let article = (article >= 0).then_some(article);
            assert_eq!(op.effects(), Effects { article, fetch, feeds, vocab, ..Effects::default() }, "{op:?}");
        }
    }

    #[test]
    fn mcp_calls_and_arguments_parse_into_the_same_ops() {
        let op: Op = serde_json::from_value(json!({ "name": "search", "arguments": { "query": "wal" } })).unwrap();
        assert!(matches!(op, Op::Search { ref query, kind: SearchKind::All, scope: None, limit: SEARCH_LIMIT } if query == "wal"));
        let op: Op = serde_json::from_value(json!({ "name": "search", "arguments": { "query": "wal", "kind": "concepts" } })).unwrap();
        assert!(matches!(op, Op::Search { kind: SearchKind::Concepts, .. }));
        assert!(serde_json::from_value::<Op>(json!({ "name": "search", "arguments": { "query": "wal", "kind": "groups" } })).is_err());
        let op: Op = serde_json::from_value(json!({ "name": "tags", "arguments": {} })).unwrap();
        assert!(matches!(op, Op::Tags {}) && op.role() == Role::Read);
        let op: Op = serde_json::from_value(json!({ "name": "save", "arguments": { "url": "https://example.com" } })).unwrap();
        assert_eq!(op.role(), Role::Edit);
        assert!(serde_json::from_value::<Op>(json!({ "name": "get", "arguments": {} })).is_err(), "id is required");
        let pad = |arguments| serde_json::from_value::<Op>(json!({ "name": "set_workbench_pad", "arguments": arguments }));
        assert!(pad(json!({ "id": 1, "body": "x" })).is_err(), "revision is required");
        assert!(matches!(pad(json!({ "id": 1, "body": "x", "revision": 3 })), Ok(Op::SetWorkbenchPad { revision: 3, .. })));
        assert!(serde_json::from_value::<Op>(json!({ "name": "delete", "arguments": { "id": 1 } })).is_err());
    }
}
