//! SQLite store. Concrete on purpose: SQLite is the system of record, not a swappable detail.
//! Swappable parts (search index, vectors) get their own boundary when they arrive.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::changes::{ChangeEnvelope, DataChange, SyncToken};
use crate::extract::EXTRACTION_VERSION;
use crate::fetch::Fetched;
use crate::ingest::FEED_CONTENT_TYPE;
use crate::ir::{ArticleIr, Block, BlockKind, Inline, PROSE_KINDS};
use crate::jobs::ABANDONED_AFTER;
use crate::segments::{Target, Unit, plain_text};
use ts_rs::TS;

/// Append-only: each entry upgrades `PRAGMA user_version` by one.
pub(crate) const MIGRATIONS: &[&str] = &[
    include_str!("../db/migrations/00001_init_articles.sql"),
    include_str!("../db/migrations/00002_translations_jobs.sql"),
    include_str!("../db/migrations/00003_blocks_fts.sql"),
    include_str!("../db/migrations/00004_compress_snapshots.sql"),
    include_str!("../db/migrations/00005_segment_translations.sql"),
    include_str!("../db/migrations/00006_tags.sql"),
    include_str!("../db/migrations/00007_summaries.sql"),
    include_str!("../db/migrations/00008_settings.sql"),
    include_str!("../db/migrations/00009_chat.sql"),
    include_str!("../db/migrations/00010_genres.sql"),
    include_str!("../db/migrations/00011_feeds.sql"),
    include_str!("../db/migrations/00012_text_length.sql"),
    include_str!("../db/migrations/00013_jobs_status_index.sql"),
    include_str!("../db/migrations/00014_difficulty.sql"),
    include_str!("../db/migrations/00015_images.sql"),
    include_str!("../db/migrations/00016_feed_item_published_at.sql"),
    include_str!("../db/migrations/00017_favicons.sql"),
    include_str!("../db/migrations/00018_feed_item_content.sql"),
    include_str!("../db/migrations/00019_feed_custom_title_icon.sql"),
    include_str!("../db/migrations/00020_quizzes.sql"),
    include_str!("../db/migrations/00021_vocab.sql"),
    include_str!("../db/migrations/00022_groups.sql"),
    include_str!("../db/migrations/00023_relevance.sql"),
    include_str!("../db/migrations/00024_feed_filters.sql"),
    include_str!("../db/migrations/00025_drop_cloze_cards.sql"),
    include_str!("../db/migrations/00026_feed_folders.sql"),
    include_str!("../db/migrations/00027_feed_position.sql"),
    include_str!("../db/migrations/00028_renormalize_https.sql"),
    include_str!("../db/migrations/00029_article_notes.sql"),
    include_str!("../db/migrations/00030_relevance_axes.sql"),
    include_str!("../db/migrations/00031_job_heartbeat.sql"),
    include_str!("../db/migrations/00032_relevance_manual.sql"),
    include_str!("../db/migrations/00033_translate_manual.sql"),
    include_str!("../db/migrations/00034_job_ids_stay_unique.sql"),
    include_str!("../db/migrations/00035_job_requeue.sql"),
    include_str!("../db/migrations/00036_mobile_ops.sql"),
    include_str!("../db/migrations/00037_mobile_published.sql"),
    include_str!("../db/migrations/00038_content_hash_of_the_text.sql"),
    include_str!("../db/migrations/00039_content_hash_of_the_words.sql"),
    include_str!("../db/migrations/00040_translation_page_article.sql"),
    include_str!("../db/migrations/00041_article_auto_title.sql"),
    include_str!("../db/migrations/00042_chat_thread_llm.sql"),
    include_str!("../db/migrations/00043_content_hash_of_what_a_summary_reads.sql"),
    include_str!("../db/migrations/00044_summary_items.sql"),
    include_str!("../db/migrations/00045_blocks_heading_index.sql"),
    include_str!("../db/migrations/00046_stickies.sql"),
    include_str!("../db/migrations/00047_sticky_parent.sql"),
    include_str!("../db/migrations/00048_vocab_explanation.sql"),
    include_str!("../db/migrations/00049_sticky_origin.sql"),
    include_str!("../db/migrations/00050_note_revision.sql"),
    include_str!("../db/migrations/00051_article_ids.sql"),
    include_str!("../db/migrations/00052_sticky_context.sql"),
    include_str!("../db/migrations/00053_pdf_regions.sql"),
    include_str!("../db/migrations/00054_drop_legacy_classify_and_quiz.sql"),
    include_str!("../db/migrations/00055_redesign_core_models.sql"),
    include_str!("../db/migrations/00056_user_notes_index.sql"),
    include_str!("../db/migrations/00057_startup_indexes.sql"),
];
/// After this migration every article's `content_hash` is recomputed (`rehash_content`). Not after 38 or 39, whose
/// definitions 43 replaced: a library before 43 recomputes once. The files of 38 and 39 still say they recompute;
/// migrations are append-only, so this is where that is corrected.
const REHASH_AT: usize = 43;
/// Stored URLs are normalized again after these many migrations, so feed entries and pages keep
/// matching the articles and items saved before: `url_norm` started dropping `source=rss…` (18),
/// then folding http into https (28; a feed linking http:// showed its saved page as unsaved).
const RENORMALIZE_AT: [usize; 2] = [18, 28];

/// `UPDATE OR IGNORE`: a URL whose new form is already taken keeps its old one.
fn renormalize_urls(tx: &rusqlite::Transaction) -> Result<()> {
    for (table, col) in [("articles", "normalized_url"), ("articles", "canonical_url"), ("feed_items", "normalized_url")] {
        let urls: Vec<String> = tx
            .prepare(&format!("SELECT DISTINCT {col} FROM {table} WHERE {col} LIKE '%source=%' OR {col} LIKE 'http://%'"))?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_>>()?;
        for old in urls {
            if let Ok(new) = crate::url_norm::normalize(&old).map(String::from)
                && new != old
            {
                tx.execute(&format!("UPDATE OR IGNORE {table} SET {col} = ?2 WHERE {col} = ?1"), params![old, new])?;
            }
        }
    }
    Ok(())
}

pub(crate) fn deflate(body: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut e = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    e.write_all(body).expect("writing to a Vec cannot fail");
    e.finish().expect("writing to a Vec cannot fail")
}

pub(crate) fn inflate(encoding: &str, body: &[u8]) -> std::io::Result<String> {
    String::from_utf8(inflate_bytes(encoding, body)?).map_err(std::io::Error::other)
}

fn inflate_bytes(encoding: &str, body: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    match encoding {
        "deflate" => flate2::read::DeflateDecoder::new(body).read_to_end(&mut out).map(|_| out),
        _ => Ok(body.to_vec()),
    }
}

/// The newest stored source of an article (HTML, Markdown or a PDF's bytes), for re-extraction
/// without the network.
pub struct Snapshot {
    pub final_url: String,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

impl Snapshot {
    pub fn html(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// A source to store with its extraction: fetched HTML or Markdown text, or a PDF's bytes.
pub struct NewSnapshot<'a> {
    pub final_url: &'a str,
    pub status: u16,
    pub content_type: Option<&'a str>,
    pub body: &'a [u8],
}

/// Jobs that keep failing stop retrying automatically; the user can re-enqueue them.
const MAX_ATTEMPTS: i64 = 5;
/// Whether a page is still to fetch for an article: it has no text, its last fetch failed, or its text
/// is the feed's copy (so saving the URL again retries the page). `?2` `FEED_CONTENT_TYPE`.
const NEEDS_FETCH: &str = "(extraction_status != 'ok' OR fetch_status = 'failed'
    OR (SELECT content_type FROM snapshots WHERE article_id = articles.id ORDER BY id DESC LIMIT 1) IS ?2)";
/// What a failed try does to its job. `?2` the error, `?3` `MAX_ATTEMPTS`.
const AFTER_FAILURE: &str = "last_error = ?2,
    status = CASE WHEN attempt_count >= ?3 THEN 'failed' ELSE 'pending' END,
    next_run_at = strftime('%Y-%m-%dT%H:%M:%fZ','now', '+' || (1 << attempt_count) || ' minutes'),
    completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')";
/// Extractions shorter than this (characters) are flagged `thin`: likely rendered by JS.
pub const THIN_TEXT_CHARS: i64 = 300;
/// Settings keys holding credentials (API keys, R2 secret). Never leave the machine in backups.
pub const SECRET_PREFIX: &str = "secret.";

pub type Result<T> = rusqlite::Result<T>;

const READ_POOL_SIZE: usize = 3;

struct ReadPool {
    conns: Vec<Mutex<Connection>>,
    next: AtomicUsize,
}

impl ReadPool {
    fn open(path: &Path, size: usize) -> Result<Self> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut conns = Vec::with_capacity(size);
        for _ in 0..size {
            let conn = Connection::open_with_flags(path, flags)?;
            conn.execute_batch("PRAGMA busy_timeout=5000; PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY;")?;
            conn.create_scalar_function("sha256_hex", 1, FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC, |ctx| {
                Ok(sha256_hex(ctx.get::<String>(0)?))
            })?;
            conns.push(Mutex::new(conn));
        }
        Ok(Self { conns, next: AtomicUsize::new(0) })
    }

    fn acquire(&self) -> std::sync::MutexGuard<'_, Connection> {
        let start = self.next.fetch_add(1, Ordering::Relaxed) % self.conns.len();
        for offset in 0..self.conns.len() {
            let idx = (start + offset) % self.conns.len();
            match self.conns[idx].try_lock() {
                Ok(guard) => return guard,
                Err(std::sync::TryLockError::Poisoned(e)) => return e.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => {}
            }
        }
        self.conns[start].lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub struct Store {
    /// Read-only WAL connections for concurrent UI reads without blocking on background writers.
    /// Declared before `conn` so readers close first and SQLite can checkpoint cleanly on drop.
    readers: Option<ReadPool>,
    conn: Mutex<Connection>,
    /// Jobs claimed through this Store and not finished: the ones `heartbeat` keeps alive. Never
    /// locked while waiting for `conn`.
    running: Mutex<HashSet<i64>>,
    /// Held through `own_pdf_regions`, which can take minutes; never locked while holding `conn`.
    pdf_regions: Mutex<()>,
    /// Monotonic counter for in-process changes emitted through this Store.
    change_seq: AtomicI64,
    /// Last observed SQLite `PRAGMA data_version`, used as fallback so post-commit change stamping is infallible.
    last_data_version: AtomicI64,
}

/// Result of deleting an article, including cross-domain side effects (`vocab_contexts` `ON DELETE SET NULL`, `feeds.article_count`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeletedArticle {
    pub deleted: bool,
    pub touched_vocab: bool,
    pub touched_feeds: bool,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ArticleRow {
    pub id: i64,
    pub original_url: String,
    pub canonical_url: Option<String>,
    pub domain: String,
    pub title: Option<String>,
    pub author: Option<String>,
    pub site_name: Option<String>,
    pub published_at: Option<String>,
    pub language: Option<String>,
    pub saved_at: String,
    #[ts(type = "\"pending\" | \"ok\" | \"failed\"")]
    pub fetch_status: String,
    #[ts(type = "\"pending\" | \"ok\" | \"failed\"")]
    pub extraction_status: String,
    pub last_error: Option<String>,
    #[ts(type = "\"unread\" | \"read\"")]
    pub read_status: String,
    pub favorite: bool,
    pub tags: Vec<String>,
    /// Ids of the workbenches the article is in, the scratch desk aside (`workbenches.rs`).
    pub groups: Vec<i64>,
    pub kind: ArticleKind,
    /// The study site the page was saved under (`study_sites.rs`).
    pub study_site_id: Option<i64>,
    pub feed_id: Option<i64>,
    pub feed_title: Option<String>,
    /// The folder of the article's feed (feed_folders.rs).
    pub folder_id: Option<i64>,
    /// Extracted, but with almost no text: probably a JS-rendered page.
    pub thin: bool,
    /// The text is the feed entry's copy: the page could not be fetched or had no text.
    pub from_feed: bool,
    /// Extracted from a PDF (a URL's or an imported file's), kept as the snapshot.
    pub pdf: bool,
    /// Importance for the reader, 1-5 (relevance.rs): the user's pick, else the model's score. The reason is the model's.
    pub relevance: Option<i64>,
    pub relevance_reason: Option<String>,
    /// Judged against another profile than the current one (never for a pick).
    pub relevance_stale: bool,
    pub relevance_manual: bool,
    /// The model's score, also under a pick.
    pub relevance_ai: Option<i64>,
    /// Automatic translation is off for this article (`translate::set_manual`).
    pub translate_manual: bool,
    /// The title the app found, when `title` is the user's name for the article (`Store::set_title`).
    pub auto_title: Option<String>,
}

/// Where an article lives (design-review §43): feed entries arrive in the inbox, what the user saves goes to the
/// library, inbox entries left alone are archived (`Store::archive_stale_inbox`), and pages read on a study site are
/// kept under it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum ArticleKind {
    FeedInbox,
    Library,
    Archived,
    SitePage,
}

impl ArticleKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FeedInbox => "feed_inbox",
            Self::Library => "library",
            Self::Archived => "archived",
            Self::SitePage => "site_page",
        }
    }
}

impl rusqlite::types::ToSql for ArticleKind {
    fn to_sql(&self) -> Result<rusqlite::types::ToSqlOutput<'_>> {
        Ok(self.as_str().into())
    }
}

impl rusqlite::types::FromSql for ArticleKind {
    fn column_result(v: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
        match v.as_str()? {
            "feed_inbox" => Ok(Self::FeedInbox),
            "library" => Ok(Self::Library),
            "archived" => Ok(Self::Archived),
            "site_page" => Ok(Self::SitePage),
            other => Err(rusqlite::types::FromSqlError::Other(format!("unknown article kind {other}").into())),
        }
    }
}

/// Days an untouched inbox entry stays before `Store::archive_stale_inbox` archives it; 0 turns it off.
pub const INBOX_AUTO_ARCHIVE_DAYS: &str = "inbox_auto_archive_days";
pub const DEFAULT_INBOX_AUTO_ARCHIVE_DAYS: i64 = 14;

/// Inbox views (§12). "Recently added" is `All`, which is already newest first.
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArticleFilter {
    /// The general lists leave out the study sites' pages (`Kind`/`StudySite` list them).
    All,
    /// Every article, the study sites' pages too: the app loads this and scopes it itself.
    Everything,
    Unread,
    Favorites,
    Tag {
        name: String,
    },
    /// `None`: 手動追加 (not from a feed).
    Feed {
        id: Option<i64>,
    },
    Group {
        id: i64,
    },
    /// The articles of a feed folder's feeds (feed_folders.rs).
    Folder {
        id: i64,
    },
    /// 重要: importance at least `min`.
    Important {
        min: i64,
    },
    /// `kind` is the tag of this enum, hence the field's name.
    Kind {
        article_kind: ArticleKind,
    },
    StudySite {
        id: i64,
    },
}

/// SQL condition on `articles` for `filter`, with its one parameter (`?1`) if any.
fn filter_cond(filter: &ArticleFilter) -> (&'static str, Option<rusqlite::types::Value>) {
    match filter {
        ArticleFilter::Everything => ("1", None),
        ArticleFilter::All => ("kind != 'site_page'", None),
        ArticleFilter::Unread => ("read_status = 'unread' AND kind != 'site_page'", None),
        ArticleFilter::Favorites => ("favorite = 1 AND kind != 'site_page'", None),
        ArticleFilter::Tag { name } => {
            ("EXISTS (SELECT 1 FROM article_tags x JOIN tags t ON t.id = x.tag_id WHERE x.article_id = articles.id AND t.name = ?1)", Some(name.clone().into()))
        }
        ArticleFilter::Feed { id: Some(id) } => ("feed_id = ?1", Some((*id).into())),
        ArticleFilter::Feed { id: None } => ("feed_id IS NULL AND kind != 'site_page'", None),
        ArticleFilter::Group { id } => ("EXISTS (SELECT 1 FROM workbench_articles WHERE article_id = articles.id AND workbench_id = ?1)", Some((*id).into())),
        ArticleFilter::Kind { article_kind } => ("kind = ?1", Some(article_kind.as_str().to_string().into())),
        ArticleFilter::StudySite { id } => ("study_site_id = ?1", Some((*id).into())),
        ArticleFilter::Important { min } => (concat!("kind != 'site_page' AND ", crate::relevance::score_sql!(), " >= ?1"), Some((*min).into())),
        ArticleFilter::Folder { id } => ("feed_id IN (SELECT id FROM feeds WHERE folder_id = ?1)", Some((*id).into())),
    }
}

#[derive(Debug, Clone, Copy, Default, serde::Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum ArticleSort {
    #[default]
    SavedDesc,
    SavedAsc,
    /// Articles without a published date come last.
    PublishedDesc,
    /// Most important first; unscored articles come last.
    RelevanceDesc,
    /// By the title the list shows, ignoring ASCII case.
    TitleAsc,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct TagCount {
    pub name: String,
    pub count: i64,
}

#[derive(Debug, Serialize, TS)]
#[ts(export, rename = "Block")]
pub struct StoredBlock {
    pub id: i64,
    pub ordinal: i64,
    pub heading_id: Option<i64>,
    #[serde(flatten)]
    pub block: Block,
    /// Current translation in the requested language, if any.
    pub translation: Option<String>,
    /// That translation's sentences as plain text (source and translation), for mixing by sentence.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub units: Vec<Unit>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct JobRow {
    pub id: i64,
    #[serde(rename = "type")]
    pub job_type: String,
    pub article_id: Option<i64>,
    pub params: Option<String>,
    #[ts(type = "\"pending\" | \"running\" | \"succeeded\" | \"failed\"")]
    pub status: String,
    pub attempt_count: i64,
    pub last_error: Option<String>,
    pub next_run_at: Option<String>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct SummaryView {
    pub text: String,
    /// The sentences and key points with the blocks they cite; `None` for a summary made before them (`summary-v3`).
    pub items: Option<crate::summarize::Items>,
    pub created_at: String,
    /// The article was re-extracted with different content since this summary was made
    /// (`summarize::mark_stale` adds changed instructions and cited blocks the article no longer has).
    pub stale: bool,
    #[serde(skip)]
    pub prompt_version: String,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ArticleView {
    pub article: ArticleRow,
    /// Language of `blocks[].translation`: "en" for a Japanese article, else "ja".
    #[ts(type = "\"ja\" | \"en\"")]
    pub target_language: &'static str,
    pub blocks: Vec<StoredBlock>,
    pub jobs: Vec<JobRow>,
    pub summary: Option<SummaryView>,
    /// The user's memo (`set_note`).
    pub note: Note,
}

/// An article's memo as stored. `revision` grows with every save and is 0 for an article that never had one; blank is "".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Note {
    pub article_id: i64,
    pub body: String,
    pub revision: i64,
}

/// What [`Store::set_note`] did with a memo written from a revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum NoteSave {
    Saved(Note),
    /// Another save landed since that revision: the memo as it stands, left as it was.
    Newer(Note),
}

fn note_in(c: &Connection, article_id: i64) -> Result<Note> {
    let row = c.query_row("SELECT body, revision FROM article_notes WHERE article_id = ?1", [article_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let (body, revision) = row.unwrap_or_default();
    Ok(Note { article_id, body, revision })
}

fn has_article(c: &Connection, id: i64) -> Result<bool> {
    c.prepare_cached("SELECT 1 FROM articles WHERE id = ?1")?.exists([id])
}

fn write_note(c: &Connection, article_id: i64, body: &str, revision: i64) -> Result<Note> {
    let body = if body.trim().is_empty() {
        ""
    } else {
        body
    };
    c.execute(
        "INSERT INTO article_notes (article_id, body, revision) VALUES (?1, ?2, ?3)
         ON CONFLICT(article_id) DO UPDATE SET body = excluded.body, revision = excluded.revision, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        params![article_id, body, revision],
    )?;
    Ok(Note { article_id, body: body.into(), revision })
}

pub struct SummarySource {
    pub title: String,
    pub content_hash: String,
    /// (kind, text) of every block but images, in order; `summarize` picks what it sends.
    pub blocks: Vec<(String, String)>,
    /// The id of each of `blocks`.
    pub block_ids: Vec<i64>,
}

/// (source_hash, units, provider, model) of one cached translation.
pub type SegmentRow<'a> = (&'a str, &'a [Unit], &'a str, Option<&'a str>);

/// A `segment_translations` row no saved article uses. By text alone, whatever target: the cache is shared by text.
const UNUSED_TRANSLATION: &str =
    "segment_translations.article_id IS NULL AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.text_hash = segment_translations.source_hash)";

/// A block awaiting translation, as handed to the LLM.
#[derive(Debug, Clone)]
pub struct PendingBlock {
    pub id: i64,
    pub kind: String,
    pub text: String,
    pub text_hash: String,
    pub inlines: Vec<Inline>,
}

#[derive(Debug, Clone)]
pub struct EmbedSource {
    pub block_id: i64,
    pub text_hash: String,
    pub text: String,
    pub heading: Option<String>,
}

#[derive(Debug, Serialize, TS)]
pub struct HitDetail {
    pub block_id: i64,
    pub article_id: i64,
    pub article_title: String,
    pub heading: Option<String>,
    pub text: String,
    pub translation: Option<String>,
    pub ordinal: i64,
}

const JOB_COLS: &str = "id, type, article_id, params, status, attempt_count, last_error, next_run_at";

fn job_row(r: &rusqlite::Row) -> Result<JobRow> {
    Ok(JobRow {
        id: r.get(0)?,
        job_type: r.get(1)?,
        article_id: r.get(2)?,
        params: r.get(3)?,
        status: r.get(4)?,
        attempt_count: r.get(5)?,
        last_error: r.get(6)?,
        next_run_at: r.get(7)?,
    })
}

/// A not yet extracted article shows its feed entry's title.
const ARTICLE_COLS: &str = concat!(
    "id, original_url, canonical_url, domain,
    coalesce(title, (SELECT title FROM feed_items WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url)) AS shown_title, author, site_name, published_at, language, saved_at, fetch_status, extraction_status, last_error, read_status, favorite,
    (SELECT json_group_array(name) FROM (SELECT t.name FROM article_tags x JOIN tags t ON t.id = x.tag_id WHERE x.article_id = articles.id ORDER BY t.name)),
    feed_id, (SELECT coalesce(custom_title, title, url) FROM feeds WHERE id = articles.feed_id), text_length,
    (SELECT content_type FROM snapshots WHERE article_id = articles.id ORDER BY id DESC LIMIT 1),
    (SELECT json_group_array(workbench_id) FROM (SELECT workbench_id FROM workbench_articles WHERE article_id = articles.id
        AND workbench_id NOT IN (SELECT id FROM workbenches WHERE is_scratch) ORDER BY workbench_id)),
    ",
    crate::relevance::score_sql!(),
    ", (SELECT reason FROM relevance WHERE article_id = articles.id),
    relevance_manual IS NULL AND coalesce((SELECT NOT ",
    crate::relevance::current_sql!(),
    " FROM relevance WHERE article_id = articles.id), 0),
    (SELECT folder_id FROM feeds WHERE id = articles.feed_id), relevance_manual IS NOT NULL, (SELECT score FROM relevance WHERE article_id = articles.id), translate_manual, auto_title, kind, study_site_id"
);

fn article_row(r: &rusqlite::Row) -> Result<ArticleRow> {
    let snapshot_type: Option<String> = r.get(19)?;
    Ok(ArticleRow {
        id: r.get(0)?,
        original_url: r.get(1)?,
        canonical_url: r.get(2)?,
        domain: r.get(3)?,
        title: r.get(4)?,
        author: r.get(5)?,
        site_name: r.get(6)?,
        published_at: r.get(7)?,
        language: r.get(8)?,
        saved_at: r.get(9)?,
        fetch_status: r.get(10)?,
        extraction_status: r.get(11)?,
        last_error: r.get(12)?,
        read_status: r.get(13)?,
        favorite: r.get(14)?,
        tags: from_json_col(r, 15, str::to_string)?,
        groups: from_json_col(r, 20, str::to_string)?,
        feed_id: r.get(16)?,
        feed_title: r.get(17)?,
        folder_id: r.get(24)?,
        // A short imported file is complete, and so is a PDF; only a page can have more text than
        // was extracted.
        thin: r.get::<_, String>(11)? == "ok"
            && r.get::<_, Option<i64>>(18)?.unwrap_or(0) < THIN_TEXT_CHARS
            && !r.get::<_, String>(1)?.starts_with("local:")
            && snapshot_type.as_deref() != Some(crate::pdf::CONTENT_TYPE),
        from_feed: snapshot_type.as_deref() == Some(FEED_CONTENT_TYPE),
        pdf: snapshot_type.as_deref() == Some(crate::pdf::CONTENT_TYPE),
        relevance: r.get(21)?,
        relevance_reason: r.get(22)?,
        relevance_stale: r.get(23)?,
        relevance_manual: r.get(25)?,
        relevance_ai: r.get(26)?,
        translate_manual: r.get(27)?,
        auto_title: r.get(28)?,
        kind: r.get(29)?,
        study_site_id: r.get(30)?,
    })
}

/// `list_articles_sorted` avoids correlated subqueries per row by joining `feeds` and `relevance`,
/// fetching `tags` and `groups` in bulk, and sorting in Rust. `?2` is `settings['user_profile_hash']`.
const LIST_ARTICLE_COLS: &str = concat!(
    "articles.id, articles.original_url, articles.canonical_url, articles.domain,
    coalesce(articles.title, (SELECT title FROM feed_items WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url)),
    articles.author, articles.site_name, articles.published_at, articles.language, articles.saved_at, articles.fetch_status, articles.extraction_status,
    articles.last_error, articles.read_status, articles.favorite,
    articles.feed_id, coalesce(f.custom_title, f.title, f.url), articles.text_length,
    (SELECT content_type FROM snapshots WHERE article_id = articles.id ORDER BY id DESC LIMIT 1),
    coalesce(articles.relevance_manual, r.score), r.reason,
    articles.relevance_manual IS NULL AND r.article_id IS NOT NULL AND NOT (r.profile_hash IS ?2 AND r.prompt_version = '",
    crate::relevance::prompt_version!(),
    "'),
    f.folder_id, articles.relevance_manual IS NOT NULL, r.score, articles.translate_manual, articles.auto_title, articles.kind, articles.study_site_id"
);

fn list_article_row(r: &rusqlite::Row) -> Result<ArticleRow> {
    let snapshot_type: Option<String> = r.get(18)?;
    let original_url: String = r.get(1)?;
    let extraction_status: String = r.get(11)?;
    let text_length: Option<i64> = r.get(17)?;
    Ok(ArticleRow {
        id: r.get(0)?,
        thin: extraction_status == "ok"
            && text_length.unwrap_or(0) < THIN_TEXT_CHARS
            && !original_url.starts_with("local:")
            && snapshot_type.as_deref() != Some(crate::pdf::CONTENT_TYPE),
        original_url,
        canonical_url: r.get(2)?,
        domain: r.get(3)?,
        title: r.get(4)?,
        author: r.get(5)?,
        site_name: r.get(6)?,
        published_at: r.get(7)?,
        language: r.get(8)?,
        saved_at: r.get(9)?,
        fetch_status: r.get(10)?,
        extraction_status,
        last_error: r.get(12)?,
        read_status: r.get(13)?,
        favorite: r.get(14)?,
        tags: Vec::new(),
        groups: Vec::new(),
        feed_id: r.get(15)?,
        feed_title: r.get(16)?,
        folder_id: r.get(22)?,
        from_feed: snapshot_type.as_deref() == Some(FEED_CONTENT_TYPE),
        pdf: snapshot_type.as_deref() == Some(crate::pdf::CONTENT_TYPE),
        relevance: r.get(19)?,
        relevance_reason: r.get(20)?,
        relevance_stale: r.get(21)?,
        relevance_manual: r.get(23)?,
        relevance_ai: r.get(24)?,
        translate_manual: r.get(25)?,
        auto_title: r.get(26)?,
        kind: r.get(27)?,
        study_site_id: r.get(28)?,
    })
}

/// ASCII case-insensitive comparison matching SQLite's `COLLATE NOCASE`.
fn cmp_ascii_nocase(a: &str, b: &str) -> std::cmp::Ordering {
    for (x, y) in a.bytes().zip(b.bytes()) {
        let ord = x.to_ascii_lowercase().cmp(&y.to_ascii_lowercase());
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    a.len().cmp(&b.len())
}

fn sort_articles(rows: &mut [ArticleRow], sort: ArticleSort) {
    match sort {
        ArticleSort::SavedDesc => rows.sort_unstable_by(|a, b| b.saved_at.cmp(&a.saved_at).then_with(|| b.id.cmp(&a.id))),
        ArticleSort::SavedAsc => rows.sort_unstable_by(|a, b| a.saved_at.cmp(&b.saved_at).then_with(|| a.id.cmp(&b.id))),
        // shortcut: published_at is whatever the page declared (usually ISO 8601); normalize at extraction if odd formats show up.
        ArticleSort::PublishedDesc => {
            rows.sort_unstable_by(|a, b| b.published_at.cmp(&a.published_at).then_with(|| b.saved_at.cmp(&a.saved_at)).then_with(|| b.id.cmp(&a.id)))
        }
        ArticleSort::RelevanceDesc => {
            rows.sort_unstable_by(|a, b| b.relevance.cmp(&a.relevance).then_with(|| b.saved_at.cmp(&a.saved_at)).then_with(|| b.id.cmp(&a.id)))
        }
        ArticleSort::TitleAsc => rows.sort_unstable_by(|a, b| {
            let ta = a.title.as_deref().unwrap_or(&a.original_url);
            let tb = b.title.as_deref().unwrap_or(&b.original_url);
            cmp_ascii_nocase(ta, tb).then_with(|| a.id.cmp(&b.id))
        }),
    }
}

/// The text translations read (`PROSE_KINDS`): no images, code or tables.
fn prose(blocks: &[Block]) -> impl Iterator<Item = &str> {
    blocks.iter().filter(|b| PROSE_KINDS.contains(&b.kind.as_str())).map(|b| b.text.as_str())
}

/// The same, as stored, in order; `?2` is `json(PROSE_KINDS)`.
const STORED_PROSE: &str = "SELECT text FROM blocks WHERE article_id = ?1 AND kind IN (SELECT value FROM json_each(?2)) ORDER BY ordinal";

/// All of an article's text, code and tables included: what a re-extraction must not lose.
fn all_text(blocks: &[Block]) -> impl Iterator<Item = &str> {
    blocks.iter().filter(|b| b.kind != BlockKind::Image).map(|b| b.text.as_str())
}

/// The same, as stored.
const STORED_TEXT: &str = "SELECT text FROM blocks WHERE article_id = ?1 AND kind != 'image' ORDER BY ordinal";

/// What says a summary is out of date: the words of the text. Not the images in it, nor where its paragraphs
/// break, which a newer extractor may place otherwise around an image: joined with nothing between them, as Japanese
/// breaks where there is no space.
fn text_hash<'a>(texts: impl Iterator<Item = &'a str>) -> String {
    sha256_hex(texts.flat_map(str::split_whitespace).collect::<String>())
}

/// Of the text a summary reads, code and tables included (`summary_source`).
fn content_hash(blocks: &[Block]) -> String {
    text_hash(all_text(blocks))
}

/// `content_hash` was once of other text (`REHASH_AT`): recomputed from the stored blocks of every article that has
/// one, an extraction that failed since included (it keeps its blocks). The summaries and quizzes that recorded the old
/// hash move with it, as their text is the same.
fn rehash_content(tx: &rusqlite::Transaction) -> Result<()> {
    let articles: Vec<(i64, String)> = tx
        .prepare("SELECT id, content_hash FROM articles WHERE content_hash IS NOT NULL")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_>>()?;
    let mut text = tx.prepare(STORED_TEXT)?;
    for (id, old) in articles {
        let texts: Vec<String> = text.query_map([id], |r| r.get(0))?.collect::<Result<_>>()?;
        let hash = text_hash(texts.iter().map(String::as_str));
        tx.execute("UPDATE articles SET content_hash = ?2 WHERE id = ?1", params![id, hash])?;
        for table in ["summaries", "quizzes"] {
            tx.execute(&format!("UPDATE {table} SET source_hash = ?2 WHERE article_id = ?1 AND source_hash = ?3"), params![id, hash, old])?;
        }
    }
    Ok(())
}

/// Left by migration 40 in a library with saved PDFs and translations, until `Store::own_pdf_regions` has run.
const PDF_REGIONS_PENDING: &str = "translations.pdf_regions_pending";

/// What `Store::save_reextraction` did.
#[derive(Debug, PartialEq)]
pub enum Reextracted {
    /// Saved; `retranslate` when a paragraph is not what it was (broken otherwise) in an article that was translated: the
    /// new paragraphs' translation is to make. One never translated is not translated for this.
    Saved { retranslate: bool },
    /// Left as it was: a newer save has read it meanwhile, or the page now reads shorter.
    Kept,
}

/// A re-extraction that keeps less of the text than this, in percent, keeps the article as it was.
const SHORTER_KEEPS_PERCENT: usize = 95;

/// Writes an article's blocks, reusing the id of each old block whose text is unchanged so
/// embeddings and search hits keep pointing at it. Duplicate texts are matched in order.
// shortcut: a reused block whose section heading changed keeps its old embedding (the heading is
// part of the passage); key embeddings on heading + text if that shows up in search quality.
fn replace_blocks(tx: &rusqlite::Transaction, article_id: i64, blocks: &[Block]) -> Result<()> {
    let mut old: HashMap<String, std::collections::VecDeque<i64>> = HashMap::new();
    {
        let mut st = tx.prepare("SELECT id, text_hash FROM blocks WHERE article_id = ?1 ORDER BY ordinal")?;
        for row in st.query_map([article_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
            let (id, hash) = row?;
            old.entry(hash).or_default().push_back(id);
        }
    }
    // Park old rows on negative ordinals so moved rows never collide on UNIQUE(article_id, ordinal).
    tx.execute("UPDATE blocks SET ordinal = -1 - ordinal WHERE article_id = ?1", [article_id])?;
    let mut ins = tx.prepare(
        "INSERT INTO blocks (article_id, ordinal, kind, text, text_hash, inlines, attrs, heading_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    let mut upd = tx.prepare("UPDATE blocks SET ordinal = ?2, kind = ?3, inlines = ?4, attrs = ?5, heading_id = ?6 WHERE id = ?1")?;
    let mut heading: Option<i64> = None;
    for (i, b) in blocks.iter().enumerate() {
        let hash = sha256_hex(&b.text);
        let inlines = (!b.inlines.is_empty()).then(|| json(&b.inlines));
        let attrs = json(&b.attrs);
        let attrs = (attrs != "{}").then_some(attrs);
        let id = match old.get_mut(&hash).and_then(|ids| ids.pop_front()) {
            Some(id) => {
                upd.execute(params![id, i as i64, b.kind.as_str(), inlines, attrs, heading])?;
                id
            }
            None => {
                ins.execute(params![article_id, i as i64, b.kind.as_str(), b.text, hash, inlines, attrs, heading])?;
                tx.last_insert_rowid()
            }
        };
        if b.kind == crate::ir::BlockKind::Heading {
            heading = Some(id);
        }
    }
    tx.execute("DELETE FROM blocks WHERE article_id = ?1 AND ordinal < 0", [article_id])?;
    Ok(())
}

fn article_is_japanese(c: &Connection, id: i64) -> Result<bool> {
    let (declared, sample): (Option<String>, String) = c.query_row(
        "SELECT language, (SELECT coalesce(group_concat(text, ' '), '') FROM (SELECT text FROM blocks WHERE article_id = ?1
             AND kind IN (SELECT value FROM json_each(?2)) ORDER BY ordinal LIMIT 20))
         FROM articles WHERE id = ?1",
        params![id, json(&crate::ir::PROSE_KINDS)],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(crate::segments::is_japanese(declared.as_deref(), &sample))
}

/// A query as conditions on a trigram FTS table `{t}` with a `text` column: its args (`?1`, `?2`, ... in order), the
/// conditions, and the rank expression.
pub(crate) struct FtsTerms {
    pub args: Vec<String>,
    pub conds: Vec<String>,
    pub rank: &'static str,
}

/// Terms of 3+ characters use the trigram index; shorter ones (e.g. 「索引」) filter by LIKE. None for a blank query.
pub(crate) fn fts_terms(query: &str) -> Option<FtsTerms> {
    let (long, short): (Vec<&str>, Vec<&str>) = query.split_whitespace().partition(|t| t.chars().count() >= 3);
    if long.is_empty() && short.is_empty() {
        return None;
    }
    let mut args: Vec<String> = Vec::new();
    let mut conds = Vec::new();
    if !long.is_empty() {
        // Quote every term so FTS5 syntax characters in user input are literal.
        args.push(long.iter().map(|t| format!("\"{}\"", t.replace('"', "\"\""))).collect::<Vec<_>>().join(" "));
        conds.push(format!("{{t}} MATCH ?{}", args.len()));
    }
    for t in &short {
        args.push(format!("%{}%", t.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")));
        conds.push(format!("{{t}}.text LIKE ?{} ESCAPE '\\'", args.len()));
    }
    let rank = if long.is_empty() {
        "0"
    } else {
        "bm25({t})"
    };
    Some(FtsTerms { args, conds, rank })
}

pub fn sha256_hex(s: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(s.as_ref()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 32 random bytes as 64 hex characters: bearer tokens, MCP registration and session ids.
pub fn random_hex() -> std::result::Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(hex(&bytes))
}

/// `?1` article, `?2` target language, `?3` block kinds as a JSON array.
const UNTRANSLATED: &str = "b.article_id = ?1 AND b.kind IN (SELECT value FROM json_each(?3))
    AND NOT EXISTS (SELECT 1 FROM segment_translations st WHERE st.source_hash = b.text_hash AND st.target_language = ?2)";

fn json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).expect("IR types always serialize")
}

pub(crate) fn from_json_col<T: serde::de::DeserializeOwned>(r: &rusqlite::Row, i: usize, wrap: impl Fn(&str) -> String) -> Result<T> {
    let s: String = r.get(i)?;
    serde_json::from_str(&wrap(&s)).map_err(|e| rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e)))
}

/// NULL JSON columns decode to the type's default.
fn opt_json_col<T: serde::de::DeserializeOwned + Default>(r: &rusqlite::Row, i: usize) -> Result<T> {
    match r.get::<_, Option<String>>(i)? {
        None => Ok(T::default()),
        Some(_) => from_json_col(r, i, str::to_string),
    }
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    pub(crate) fn init(mut conn: Connection) -> Result<Self> {
        conn.execute_batch("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-16384; PRAGMA temp_store=MEMORY;")?;
        // The triggers that keep `user_docs` current hash its text with it, so every connection that writes needs it.
        conn.create_scalar_function("sha256_hex", 1, FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC, |ctx| {
            Ok(sha256_hex(ctx.get::<String>(0)?))
        })?;
        // The app and the CLI share the file. A deferred transaction that reads first fails
        // at once, whatever the busy timeout, if another process commits before its first write.
        conn.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
        let user_version = |c: &Connection| c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0));
        let version = user_version(&conn)?;
        // A migration can hold the lock for seconds (rehash_content: 15 s in a debug build for 7,500 articles), and the
        // app and a CLI command can start together: the one that waits must outwait it rather than fail to open the library.
        conn.busy_timeout(std::time::Duration::from_secs(120))?;
        if version as usize > MIGRATIONS.len() {
            return Err(rusqlite::Error::ToSqlConversionFailure(format!("database version {version} is newer than this build ({})", MIGRATIONS.len()).into()));
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
            let tx = conn.transaction()?;
            // Another process may have run it while this one waited for the lock.
            if user_version(&tx)? as usize > i {
                continue;
            }
            tx.execute_batch(sql)?;
            if RENORMALIZE_AT.contains(&(i + 1)) {
                renormalize_urls(&tx)?;
            }
            if i + 1 == REHASH_AT {
                rehash_content(&tx)?;
            }
            tx.pragma_update(None, "user_version", i as i64 + 1)?;
            tx.commit()?;
        }
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let data_version: i64 = conn.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        let readers = conn.path().filter(|p| !p.is_empty() && *p != ":memory:").and_then(|p| match ReadPool::open(Path::new(p), READ_POOL_SIZE) {
            Ok(pool) => Some(pool),
            Err(e) => {
                log::warn!("opening read-only SQLite pool for {p}: {e}");
                None
            }
        });
        Ok(Self {
            readers,
            conn: Mutex::new(conn),
            running: Mutex::default(),
            pdf_regions: Mutex::default(),
            change_seq: AtomicI64::new(0),
            last_data_version: AtomicI64::new(data_version),
        })
    }

    /// Current sync token (`PRAGMA data_version` paired with this process's monotonic change sequence).
    pub fn sync_token(&self) -> Result<SyncToken> {
        let conn = self.conn();
        let data_version: i64 = conn.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        self.last_data_version.store(data_version, Ordering::Release);
        let seq = self.change_seq.load(Ordering::Acquire);
        Ok(SyncToken { data_version, seq })
    }

    /// Records a semantic change on this Store and returns its stamped `ChangeEnvelope`.
    /// Acquires `conn` so `(data_version, seq)` stays strictly ordered with commits on this connection.
    /// Never fails so an already-committed mutation cannot be turned into an error after commit.
    pub fn record_change(&self, changes: Vec<DataChange>) -> ChangeEnvelope {
        let conn = self.conn();
        let data_version = match conn.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0)) {
            Ok(v) => {
                self.last_data_version.store(v, Ordering::Release);
                v
            }
            Err(e) => {
                log::warn!("reading PRAGMA data_version after commit: {e}");
                self.last_data_version.load(Ordering::Acquire)
            }
        };
        let seq = self.change_seq.fetch_add(1, Ordering::AcqRel) + 1;
        ChangeEnvelope { token: SyncToken { data_version, seq }, changes }
    }

    pub(crate) fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        // A panic mid-transaction rolls back via Drop, so the connection is still usable.
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn read_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        match &self.readers {
            Some(pool) => pool.acquire(),
            None => self.conn(),
        }
    }

    /// Runs `f` inside a `DEFERRED` read transaction on a pooled reader so multi-statement reads
    /// observe a single consistent WAL snapshot even while writers commit concurrently.
    pub(crate) fn read_tx<T>(&self, f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut c = self.read_conn();
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Deferred)?;
        f(&tx)
    }

    fn running(&self) -> std::sync::MutexGuard<'_, HashSet<i64>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn summary_source(&self, article_id: i64) -> Result<Option<SummarySource>> {
        self.read_tx(|c| {
            let Some((title, content_hash)) = c
                .query_row("SELECT coalesce(title, original_url), content_hash FROM articles WHERE id = ?1 AND extraction_status = 'ok'", [article_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?
            else {
                return Ok(None);
            };
            let mut st = c.prepare("SELECT id, kind, text FROM blocks WHERE article_id = ?1 AND kind != 'image' ORDER BY ordinal")?;
            let rows: Vec<(i64, String, String)> = st.query_map([article_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_>>()?;
            let (block_ids, blocks) = rows.into_iter().map(|(id, kind, text)| (id, (kind, text))).unzip();
            Ok(Some(SummarySource { title, content_hash, blocks, block_ids }))
        })
    }

    #[allow(clippy::too_many_arguments, reason = "the columns of one row")]
    pub fn insert_summary(
        &self,
        article_id: i64,
        kind: &str,
        text: &str,
        items: Option<&crate::summarize::Items>,
        source_hash: &str,
        provider: &str,
        model: Option<&str>,
        prompt_version: &str,
    ) -> Result<()> {
        self.conn().execute(
            "INSERT INTO summaries (article_id, type, text, items, source_hash, provider, model, prompt_version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![article_id, kind, text, items.map(json), source_hash, provider, model, prompt_version],
        )?;
        Ok(())
    }

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        self.read_conn().query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0)).optional()
    }

    pub fn set_setting(&self, key: &str, value: Option<&str>) -> Result<()> {
        let c = self.conn();
        match value {
            Some(v) => c.execute("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", [key, v])?,
            None => c.execute("DELETE FROM settings WHERE key = ?1", [key])?,
        };
        Ok(())
    }

    /// Consistent single-file copy of the whole database, secrets included (safe while the app
    /// is running). For moving the data folder; backups use `backup_to`.
    pub fn copy_to(&self, path: &Path) -> Result<()> {
        self.write_copy(path, |_| Ok(()))
    }

    /// `copy_to` with the settings under `SECRET_PREFIX` (API keys) removed from the copy.
    pub fn backup_to(&self, path: &Path) -> Result<()> {
        self.write_copy(path, |part| {
            let copy = Connection::open(part)?;
            copy.execute("DELETE FROM settings WHERE key LIKE ?1 || '%'", [SECRET_PREFIX])?;
            copy.execute_batch("VACUUM")
        })
    }

    /// Writes the copy as `<path>.part`, and names it `path` once `finish` has run on it and it is on
    /// disk. A folder's `lattice.db` says it holds Lattice data and a backup's name makes it a generation
    /// free of API keys, so neither may name a copy cut short (a full disk, the app closed).
    fn write_copy(&self, path: &Path, finish: impl FnOnce(&Path) -> Result<()>) -> Result<()> {
        let part = path.with_added_extension("part");
        let _ = std::fs::remove_file(&part); // VACUUM INTO refuses a file that is there
        let copied = self.conn().execute("VACUUM INTO ?1", [part.to_string_lossy()]).map(drop);
        let written = copied.and_then(|()| finish(&part)).and_then(|()| {
            let synced = std::fs::File::options().write(true).open(&part).and_then(|f| f.sync_all());
            synced.and_then(|()| std::fs::rename(&part, path)).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
        });
        if written.is_err() {
            let _ = std::fs::remove_file(&part);
            let _ = std::fs::remove_file(format!("{}-journal", part.display()));
        }
        written
    }

    pub fn article_row(&self, id: i64) -> Result<Option<ArticleRow>> {
        self.read_conn().query_row(&format!("SELECT {ARTICLE_COLS} FROM articles WHERE id = ?1"), [id], article_row).optional()
    }

    pub fn article_url(&self, id: i64) -> Result<Option<String>> {
        self.read_conn().query_row("SELECT original_url FROM articles WHERE id = ?1", [id], |r| r.get(0)).optional()
    }

    /// The saved article for a normalized URL (matching either its own or its canonical URL).
    pub fn find_article_by_url(&self, normalized_url: &str) -> Result<Option<i64>> {
        self.read_conn()
            // Its own URL first: another article's canonical can name this one's URL without being a copy of it.
            .query_row(
                "SELECT id FROM articles WHERE normalized_url = ?1 OR canonical_url = ?1 ORDER BY normalized_url = ?1 DESC, id LIMIT 1",
                [normalized_url],
                |r| r.get(0),
            )
            .optional()
    }

    /// Returns the article id and whether it still needs fetching/extraction (`NEEDS_FETCH`).
    pub fn upsert_pending(&self, original_url: &str, normalized_url: &str, domain: &str) -> Result<(i64, bool)> {
        self.upsert_pending_as(original_url, normalized_url, domain, ArticleKind::Library)
    }

    /// `upsert_pending` for a new article of `kind`; one already saved keeps its kind.
    pub fn upsert_pending_as(&self, original_url: &str, normalized_url: &str, domain: &str, kind: ArticleKind) -> Result<(i64, bool)> {
        let c = self.conn();
        c.execute(
            "INSERT INTO articles (id, original_url, normalized_url, domain, kind) VALUES ((SELECT last + 1 FROM article_ids), ?1, ?2, ?3, ?4)
             ON CONFLICT(normalized_url) DO NOTHING",
            params![original_url, normalized_url, domain, kind],
        )?;
        c.query_row(&format!("SELECT id, {NEEDS_FETCH} FROM articles WHERE normalized_url = ?1"), params![normalized_url, FEED_CONTENT_TYPE], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
    }

    /// Whether the article still needs fetching, for a job queued before it was saved another way.
    pub fn needs_fetch(&self, id: i64) -> Result<bool> {
        self.read_conn().query_row(&format!("SELECT {NEEDS_FETCH} FROM articles WHERE id = ?1"), params![id, FEED_CONTENT_TYPE], |r| r.get(0))
    }

    pub fn record_fetch_failure(&self, id: i64, error: &str) -> Result<()> {
        self.conn().execute("UPDATE articles SET fetch_status = 'failed', last_error = ?2 WHERE id = ?1", params![id, error])?;
        Ok(())
    }

    /// Persists the snapshot (`None` when re-extracting the stored one) and its extraction
    /// outcome atomically. Returns the surviving article id: if a new fetch's canonical URL
    /// reveals an existing article, this row is dropped in favour of it.
    pub fn save_fetched(
        &self,
        id: i64,
        snapshot: Option<&Fetched>,
        extracted: std::result::Result<ArticleIr, String>,
        canonical_normalized: Option<&str>,
    ) -> Result<i64> {
        let snapshot =
            snapshot.map(|f| NewSnapshot { final_url: &f.final_url, status: f.status, content_type: f.content_type.as_deref(), body: f.html.as_bytes() });
        self.save_snapshot(id, snapshot.as_ref(), extracted, canonical_normalized)
    }

    /// `save_fetched` for any source, a PDF's bytes included.
    pub fn save_snapshot(
        &self,
        id: i64,
        snapshot: Option<&NewSnapshot>,
        extracted: std::result::Result<ArticleIr, String>,
        canonical_normalized: Option<&str>,
    ) -> Result<i64> {
        // Before the lock: compressing up to 50 MB holds up every other command and job otherwise.
        let body = snapshot.map(|f| deflate(f.body));
        let mut c = self.conn();
        let tx = c.transaction()?;
        // Only a not-yet-extracted row merges: re-extraction and re-saves (rendered or refetched)
        // must not delete an article the user already has, with its tags, favorite and summaries.
        // And only into the same text: a site can name its home page as canonical on every page, and
        // short pages (a paywall, a JS app's stub) read alike on every URL. Those are kept apart.
        if let (Some(canon), Some(_), Ok(ir)) = (canonical_normalized, snapshot, &extracted)
            && let chars = ir.blocks.iter().map(|b| (sha256_hex(&b.text), b.text.chars().count())).collect::<HashMap<_, _>>()
            && let total = chars.values().sum::<usize>() as i64
            && total >= THIN_TEXT_CHARS
        {
            let existing: Option<i64> = tx
                .query_row(
                    "SELECT id FROM articles WHERE id != ?1 AND extraction_status = 'ok'
                     AND (canonical_url = ?2 OR normalized_url = ?2)
                     AND (SELECT extraction_status FROM articles WHERE id = ?1) IS NOT 'ok'
                     AND (SELECT coalesce(sum(value), 0) FROM json_each(?3)
                          WHERE key IN (SELECT text_hash FROM blocks WHERE article_id = articles.id)) * 2 >= ?4
                     ORDER BY id LIMIT 1",
                    params![id, canon, json(&chars), total],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(existing) = existing {
                // What the user gave the row goes with it: a failed fetch can be tagged, starred, noted and grouped before the retry that merges it.
                tx.execute(
                    "INSERT OR IGNORE INTO article_tags (article_id, tag_id) SELECT ?2, tag_id FROM article_tags WHERE article_id = ?1",
                    [id, existing],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO workbench_articles (workbench_id, article_id, added_at) SELECT workbench_id, ?2, added_at FROM workbench_articles WHERE article_id = ?1",
                    [id, existing],
                )?;
                tx.execute(
                    "INSERT INTO article_notes (article_id, body) SELECT ?2, body FROM article_notes WHERE article_id = ?1 AND body <> ''
                     ON CONFLICT(article_id) DO UPDATE SET body = iif(body = '', excluded.body, body || char(10, 10) || excluded.body), revision = revision + 1",
                    [id, existing],
                )?;
                tx.execute("UPDATE stickies SET article_id = ?2 WHERE article_id = ?1", [id, existing])?;
                crate::concepts::move_sources(&tx, id, existing)?;
                tx.execute("UPDATE articles SET favorite = 1 WHERE id = ?2 AND (SELECT favorite FROM articles WHERE id = ?1)", [id, existing])?;
                // A name the user gave the row, unless the article already has one of its own.
                tx.execute(
                    "UPDATE articles SET auto_title = coalesce(title, original_url), title = (SELECT title FROM articles WHERE id = ?1)
                     WHERE id = ?2 AND auto_title IS NULL AND (SELECT auto_title FROM articles WHERE id = ?1) IS NOT NULL",
                    [id, existing],
                )?;
                // Its Page view's translations too, or they would count as unused.
                tx.execute("UPDATE segment_translations SET article_id = ?2 WHERE article_id = ?1", [id, existing])?;
                tx.execute("DELETE FROM articles WHERE id = ?1", [id])?;
                tx.commit()?;
                return Ok(existing);
            }
        }
        if let Some(f) = snapshot {
            tx.execute(
                "INSERT INTO snapshots (article_id, final_url, http_status, content_type, encoding, body)
                 VALUES (?1, ?2, ?3, ?4, 'deflate', ?5)",
                params![id, f.final_url, f.status, f.content_type, body],
            )?;
            tx.execute("UPDATE articles SET fetch_status = 'ok', fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1", [id])?;
        }
        match extracted {
            Err(e) => {
                tx.execute("UPDATE articles SET extraction_status = 'failed', last_error = ?2 WHERE id = ?1", params![id, e])?;
            }
            Ok(ir) => {
                replace_blocks(&tx, id, &ir.blocks)?;
                let text_length: usize = ir.blocks.iter().map(|b| b.text.chars().count()).sum();
                let m = &ir.meta;
                tx.execute(
                    "UPDATE articles SET extraction_status = 'ok', last_error = NULL,
                     canonical_url = ?2, author = ?4, site_name = ?5,
                     -- The feed entry's title is clean; a page <title> often carries the site name. A renamed
                     -- article keeps the user's name and the found title goes to auto_title, which keeps the last one
                     -- found when this page has none.
                     title = iif(auto_title IS NULL, coalesce((SELECT title FROM feed_items
                                       WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url), ?3), title),
                     auto_title = iif(auto_title IS NULL, NULL, coalesce((SELECT title FROM feed_items
                                       WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url), ?3, auto_title)),
                     published_at = coalesce(?6, (SELECT published_at FROM feed_items
                                                  WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url)),
                     language = ?7, content_hash = ?8, extraction_version = ?9, text_length = ?10
                     WHERE id = ?1",
                    params![
                        id,
                        canonical_normalized,
                        m.title,
                        m.author,
                        m.site_name,
                        m.published_at,
                        m.language,
                        content_hash(&ir.blocks),
                        EXTRACTION_VERSION,
                        text_length as i64
                    ],
                )?;
            }
        }
        tx.commit()?;
        Ok(id)
    }

    /// A re-extraction of a page already stored (`ingest::REEXTRACT_JOB`), in one transaction: the blocks, the version and
    /// the length change; the title, dates, error and canonical URL stay, as the extractor's change is to the text. What
    /// the article holds is read here, under the same lock: a refetch saved since the page was read has the say.
    /// `translation_key` is the article's current translation target (`segments::Target::key`): what says it was translated.
    pub fn save_reextraction(&self, id: i64, ir: &ArticleIr, translation_key: &str) -> Result<Reextracted> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        let version: Option<i64> =
            tx.query_row("SELECT extraction_version FROM articles WHERE id = ?1 AND extraction_status = 'ok'", [id], |r| r.get(0)).optional()?.flatten();
        if version.is_none_or(|v| v >= EXTRACTION_VERSION) {
            return Ok(Reextracted::Kept);
        }
        let held: Vec<String> = tx.prepare(STORED_TEXT)?.query_map([id], |r| r.get(0))?.collect::<Result<_>>()?;
        let chars = |t: &str| t.chars().count();
        // A newer extractor that reads this page shorter would take paragraphs away, and their translations, notes and
        // citations with them: what the article has stays.
        if all_text(&ir.blocks).map(chars).sum::<usize>() * 100 < held.iter().map(|t| chars(t)).sum::<usize>() * SHORTER_KEEPS_PERCENT {
            tx.execute("UPDATE articles SET extraction_version = ?2 WHERE id = ?1", params![id, EXTRACTION_VERSION])?;
            tx.commit()?;
            return Ok(Reextracted::Kept);
        }
        let held_prose: Vec<String> = tx.prepare(STORED_PROSE)?.query_map(params![id, json(&PROSE_KINDS)], |r| r.get(0))?.collect::<Result<_>>()?;
        let retranslate = !prose(&ir.blocks).eq(held_prose.iter().map(String::as_str))
            // Translated: most of its own text has a translation into its current target. Translations are shared by text
            // across articles, so one heading another article had translated ("Introduction") does not make it so, nor
            // does a translation into a target since left.
            && tx.query_row(
                "SELECT count(*) > 0 AND 2 * sum(EXISTS (SELECT 1 FROM segment_translations t WHERE t.source_hash = b.text_hash AND t.target_language = ?3))
                        > count(*)
                 FROM blocks b WHERE b.article_id = ?1 AND b.kind IN (SELECT value FROM json_each(?2))",
                params![id, json(&PROSE_KINDS), translation_key],
                |r| r.get::<_, bool>(0),
            )?;
        replace_blocks(&tx, id, &ir.blocks)?;
        let text_length: usize = ir.blocks.iter().map(|b| chars(&b.text)).sum();
        tx.execute(
            "UPDATE articles SET content_hash = ?2, extraction_version = ?3, text_length = ?4 WHERE id = ?1",
            params![id, content_hash(&ir.blocks), EXTRACTION_VERSION, text_length as i64],
        )?;
        tx.commit()?;
        Ok(Reextracted::Saved { retranslate })
    }

    pub fn latest_snapshot(&self, article_id: i64) -> Result<Option<Snapshot>> {
        let row: Option<(String, Option<String>, String, Vec<u8>)> = self
            .read_conn()
            .query_row("SELECT final_url, content_type, encoding, body FROM snapshots WHERE article_id = ?1 ORDER BY id DESC LIMIT 1", [article_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()?;
        row.map(|(final_url, content_type, enc, body)| {
            let body = inflate_bytes(&enc, &body).map_err(|e| rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Blob, Box::new(e)))?;
            Ok(Snapshot { final_url, content_type, body })
        })
        .transpose()
    }

    /// Saves the Page view layout regions for a PDF snapshot, keyed by the snapshot bytes' SHA-256 hex.
    pub fn save_pdf_regions(&self, article_id: i64, snapshot_hash: &str, regions: &[crate::pdf::Region]) -> Result<()> {
        let regions_json = serde_json::to_string(regions).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
        self.conn().execute(
            "INSERT INTO pdf_regions (article_id, snapshot_hash, regions_json, updated_at)
             VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
             ON CONFLICT(article_id) DO UPDATE SET
                 snapshot_hash = excluded.snapshot_hash,
                 regions_json = excluded.regions_json,
                 updated_at = excluded.updated_at",
            params![article_id, snapshot_hash, regions_json],
        )?;
        Ok(())
    }

    /// Loads cached Page view regions when they match `snapshot_hash`. Returns `Ok(None)` on miss or corrupt JSON.
    pub fn load_pdf_regions(&self, article_id: i64, snapshot_hash: &str) -> Result<Option<Vec<crate::pdf::Region>>> {
        let raw: Option<String> = self
            .read_conn()
            .query_row("SELECT regions_json FROM pdf_regions WHERE article_id = ?1 AND snapshot_hash = ?2", params![article_id, snapshot_hash], |r| r.get(0))
            .optional()?;
        Ok(raw.and_then(|s| serde_json::from_str(&s).ok()))
    }

    pub fn list_articles(&self, filter: &ArticleFilter) -> Result<Vec<ArticleRow>> {
        self.list_articles_sorted(filter, ArticleSort::default())
    }

    pub fn list_articles_sorted(&self, filter: &ArticleFilter, sort: ArticleSort) -> Result<Vec<ArticleRow>> {
        let (cond, arg) = filter_cond(filter);
        let arg = arg.unwrap_or(rusqlite::types::Value::Null);
        let mut rows: Vec<ArticleRow> = self.read_tx(|c| {
            let profile_hash: Option<String> = c.query_row("SELECT value FROM settings WHERE key = 'user_profile_hash'", [], |r| r.get(0)).optional()?;
            let mut st = c.prepare(&format!(
                "SELECT {LIST_ARTICLE_COLS} FROM articles
                 LEFT JOIN feeds f ON f.id = articles.feed_id
                 LEFT JOIN relevance r ON r.article_id = articles.id
                 WHERE {cond}"
            ))?;
            let mut rows: Vec<ArticleRow> = st.query_map(params![arg, profile_hash], list_article_row)?.collect::<Result<_>>()?;
            if rows.is_empty() {
                return Ok(rows);
            }
            let by_id: HashMap<i64, usize> = rows.iter().enumerate().map(|(i, a)| (a.id, i)).collect();
            if rows.len() <= 64 {
                let ids_json = json(&rows.iter().map(|a| a.id).collect::<Vec<_>>());
                let mut st = c.prepare_cached(
                    "SELECT x.article_id, t.name FROM article_tags x JOIN tags t ON t.id = x.tag_id
                     WHERE x.article_id IN (SELECT value FROM json_each(?1)) ORDER BY t.name",
                )?;
                let mut tag_rows = st.query([&ids_json])?;
                while let Some(r) = tag_rows.next()? {
                    if let Some(&idx) = by_id.get(&r.get::<_, i64>(0)?) {
                        rows[idx].tags.push(r.get(1)?);
                    }
                }
                let mut st = c.prepare_cached(
                    "SELECT x.article_id, x.workbench_id FROM workbench_articles x
                     JOIN workbenches w ON w.id = x.workbench_id AND NOT w.is_scratch
                     WHERE x.article_id IN (SELECT value FROM json_each(?1)) ORDER BY x.workbench_id",
                )?;
                let mut wb_rows = st.query([&ids_json])?;
                while let Some(r) = wb_rows.next()? {
                    if let Some(&idx) = by_id.get(&r.get::<_, i64>(0)?) {
                        rows[idx].groups.push(r.get(1)?);
                    }
                }
            } else {
                let mut st = c.prepare_cached("SELECT x.article_id, t.name FROM article_tags x JOIN tags t ON t.id = x.tag_id ORDER BY t.name")?;
                let mut tag_rows = st.query([])?;
                while let Some(r) = tag_rows.next()? {
                    if let Some(&idx) = by_id.get(&r.get::<_, i64>(0)?) {
                        rows[idx].tags.push(r.get(1)?);
                    }
                }
                let mut st = c.prepare_cached(
                    "SELECT x.article_id, x.workbench_id FROM workbench_articles x
                     JOIN workbenches w ON w.id = x.workbench_id AND NOT w.is_scratch ORDER BY x.workbench_id",
                )?;
                let mut wb_rows = st.query([])?;
                while let Some(r) = wb_rows.next()? {
                    if let Some(&idx) = by_id.get(&r.get::<_, i64>(0)?) {
                        rows[idx].groups.push(r.get(1)?);
                    }
                }
            }
            Ok(rows)
        })?;
        sort_articles(&mut rows, sort);
        Ok(rows)
    }

    /// Ids of the articles in `filter`, as a search/chat restriction: `None` for `All`, so
    /// unfiltered search stays on its fast path and finds the study sites' pages too.
    pub fn article_ids(&self, filter: &ArticleFilter) -> Result<Option<Vec<i64>>> {
        if matches!(filter, ArticleFilter::All | ArticleFilter::Everything) {
            return Ok(None);
        }
        let (cond, arg) = filter_cond(filter);
        let c = self.read_conn();
        let mut st = c.prepare(&format!("SELECT id FROM articles WHERE {cond}"))?;
        let ids = st.query_map(rusqlite::params_from_iter(arg), |r| r.get(0))?.collect::<Result<_>>()?;
        Ok(Some(ids))
    }

    /// Deletes an article and everything hanging off it. Snapshots, blocks (with their FTS rows
    /// and embeddings), jobs, tag links, summaries and image mappings cascade;
    /// image bytes go by trigger; translations of its blocks and of its Page view that no other
    /// article's block has and no other article's Page view owns, and tags no other article uses,
    /// are deleted here. Feed items stay, so the feed does not import the article again, and chat
    /// answers keep their copied citations. Returns whether the article existed.
    // shortcut: a translation has one owner, so another saved page showing the same text (a site's footer) loses it with
    // this one and translates it again; record every page that shows a translation if that cost shows up.
    pub fn delete_article(&self, id: i64) -> Result<bool> {
        Ok(self.delete_article_with_impact(id)?.deleted)
    }

    /// Deletes an article and reports cross-domain impacts (`vocab_contexts` `ON DELETE SET NULL`, `feeds.article_count`).
    pub fn delete_article_with_impact(&self, id: i64) -> Result<DeletedArticle> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        let has_vocab_contexts: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM vocab_contexts WHERE article_id = ?1)", [id], |r| r.get(0))?;
        let has_feed: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM articles WHERE id = ?1 AND feed_id IS NOT NULL)", [id], |r| r.get(0))?;
        tx.execute(
            "DELETE FROM segment_translations
             WHERE (article_id = ?1 OR (article_id IS NULL AND source_hash IN (SELECT text_hash FROM blocks WHERE article_id = ?1)))
             AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.text_hash = segment_translations.source_hash AND b.article_id != ?1)",
            [id],
        )?;
        let n = tx.execute("DELETE FROM articles WHERE id = ?1", [id])?;
        tx.execute("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM article_tags)", [])?;
        tx.commit()?;
        Ok(DeletedArticle { deleted: n > 0, touched_vocab: n > 0 && has_vocab_contexts, touched_feeds: n > 0 && has_feed })
    }

    /// The user's name for the article; a blank one, or the title the app found, goes back to that title so refetches
    /// update it again. The first rename keeps that title in `auto_title` (the URL when there is none yet, so a renamed
    /// article always has one), and refetches update it there.
    pub fn set_title(&self, id: i64, title: &str) -> Result<()> {
        let title = title.trim();
        let c = self.conn();
        let reset = "UPDATE articles SET title = nullif(auto_title, original_url), auto_title = NULL WHERE id = ?1 AND auto_title IS NOT NULL";
        if title.is_empty() {
            c.execute(reset, [id])?;
        } else if c.execute(&format!("{reset} AND auto_title = ?2"), params![id, title])? == 0 {
            c.execute(
                "UPDATE articles SET title = ?2, auto_title = coalesce(auto_title, title,
                   (SELECT title FROM feed_items WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url), original_url)
                 WHERE id = ?1 AND coalesce(title, (SELECT title FROM feed_items
                   WHERE feed_id = articles.feed_id AND normalized_url = articles.normalized_url)) IS NOT ?2",
                params![id, title],
            )?;
        }
        Ok(())
    }

    pub fn set_favorite(&self, id: i64, favorite: bool) -> Result<()> {
        self.conn().execute("UPDATE articles SET favorite = ?2 WHERE id = ?1", params![id, favorite])?;
        Ok(())
    }

    /// Tag names are trimmed and matched case-insensitively; empty names are ignored.
    pub fn add_tag(&self, article_id: i64, name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty() {
            return Ok(());
        }
        let mut c = self.conn();
        let tx = c.transaction()?;
        tx.execute("INSERT INTO tags (name) VALUES (?1) ON CONFLICT(name) DO NOTHING", [name])?;
        tx.execute("INSERT OR IGNORE INTO article_tags (article_id, tag_id) SELECT ?1, id FROM tags WHERE name = ?2", params![article_id, name])?;
        tx.commit()
    }

    /// Unused tags are deleted so the tag list only shows tags in use.
    pub fn remove_tag(&self, article_id: i64, name: &str) -> Result<()> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        tx.execute("DELETE FROM article_tags WHERE article_id = ?1 AND tag_id = (SELECT id FROM tags WHERE name = ?2)", params![article_id, name.trim()])?;
        tx.execute("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM article_tags)", [])?;
        tx.commit()
    }

    pub fn list_tags(&self) -> Result<Vec<TagCount>> {
        let c = self.read_conn();
        let mut st = c.prepare("SELECT t.name, count(*) FROM tags t JOIN article_tags x ON x.tag_id = t.id GROUP BY t.id ORDER BY t.name COLLATE NOCASE")?;
        st.query_map([], |r| Ok(TagCount { name: r.get(0)?, count: r.get(1)? }))?.collect()
    }

    /// Whether the article is Japanese (`segments::is_japanese`), from its declared language or its opening prose.
    pub fn article_is_japanese(&self, id: i64) -> Result<bool> {
        article_is_japanese(&self.read_conn(), id)
    }

    /// `target_language` is a `Target::key`.
    pub fn get_article(&self, id: i64, target_language: &str) -> Result<Option<ArticleView>> {
        self.read_tx(|c| {
            let Some(article) = c.query_row(&format!("SELECT {ARTICLE_COLS} FROM articles WHERE id = ?1"), [id], article_row).optional()? else {
                return Ok(None);
            };
            let mut st = c.prepare(
                "SELECT b.id, b.ordinal, b.heading_id, b.kind, b.text, b.inlines, b.attrs,
                        st.text, st.units
                 FROM blocks b
                 LEFT JOIN segment_translations st ON st.id = (SELECT id FROM segment_translations
                     WHERE source_hash = b.text_hash AND target_language = ?2 ORDER BY id DESC LIMIT 1)
                 WHERE b.article_id = ?1 ORDER BY b.ordinal",
            )?;
            let blocks = st
                .query_map(params![id, target_language], |r| {
                    Ok(StoredBlock {
                        id: r.get(0)?,
                        ordinal: r.get(1)?,
                        heading_id: r.get(2)?,
                        block: Block {
                            kind: from_json_col(r, 3, |s| format!("\"{s}\""))?,
                            text: r.get(4)?,
                            inlines: opt_json_col(r, 5)?,
                            attrs: opt_json_col(r, 6)?,
                        },
                        translation: r.get(7)?,
                        units: opt_json_col::<Vec<Unit>>(r, 8)?
                            .into_iter()
                            .map(|u| Unit { source: plain_text(&u.source), translation: plain_text(&u.translation) })
                            .collect(),
                    })
                })?
                .collect::<Result<_>>()?;
            let mut st = c.prepare(&format!("SELECT {JOB_COLS} FROM processing_jobs WHERE article_id = ?1 ORDER BY id"))?;
            let jobs = st.query_map([id], job_row)?.collect::<Result<_>>()?;
            let summary = c
                .query_row(
                    "SELECT s.text, s.created_at, s.source_hash IS NOT a.content_hash, s.prompt_version, s.items FROM summaries s JOIN articles a ON a.id = s.article_id
                     WHERE s.article_id = ?1 AND s.type = 'normal' ORDER BY s.id DESC LIMIT 1",
                    [id],
                    |r| Ok(SummaryView { text: r.get(0)?, items: opt_json_col(r, 4)?, created_at: r.get(1)?, stale: r.get(2)?, prompt_version: r.get(3)? }),
                )
                .optional()?;
            let note = note_in(c, id)?;
            Ok(Some(ArticleView { article, target_language: Target::from_key(target_language, "").language, blocks, jobs, summary, note }))
        })
    }

    /// The user's memo on an article, written from the memo at `revision`: refused when another save landed since. None
    /// when the article is gone.
    pub fn set_note(&self, article_id: i64, body: &str, revision: i64) -> Result<Option<NoteSave>> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        if !has_article(&tx, article_id)? {
            return Ok(None);
        }
        let stored = note_in(&tx, article_id)?;
        if stored.revision != revision {
            return Ok(Some(NoteSave::Newer(stored)));
        }
        let saved = write_note(&tx, article_id, body, revision + 1)?;
        tx.commit()?;
        Ok(Some(NoteSave::Saved(saved)))
    }

    /// `text` after the memo as stored, a blank line between (a sticky's メモに足す). None when the article is gone.
    pub fn append_note(&self, article_id: i64, text: &str) -> Result<Option<Note>> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        if !has_article(&tx, article_id)? {
            return Ok(None);
        }
        let stored = note_in(&tx, article_id)?;
        let was = stored.body.trim_end();
        let body = if was.is_empty() {
            text.to_string()
        } else {
            format!("{was}\n\n{text}")
        };
        let note = write_note(&tx, article_id, &body, stored.revision + 1)?;
        tx.commit()?;
        Ok(Some(note))
    }

    /// Blocks of `kinds` of an article lacking a current translation in `target_language`.
    pub fn untranslated_blocks(&self, article_id: i64, target_language: &str, kinds: &[&str]) -> Result<Vec<PendingBlock>> {
        let c = self.read_conn();
        let mut st = c.prepare(&format!("SELECT b.id, b.kind, b.text, b.text_hash, b.inlines FROM blocks b WHERE {UNTRANSLATED} ORDER BY b.ordinal"))?;
        let rows = st.query_map(params![article_id, target_language, json(&kinds)], |r| {
            Ok(PendingBlock { id: r.get(0)?, kind: r.get(1)?, text: r.get(2)?, text_hash: r.get(3)?, inlines: opt_json_col(r, 4)? })
        })?;
        rows.collect()
    }

    /// The texts of [`untranslated_blocks`](Self::untranslated_blocks), for counting what is left.
    pub fn untranslated_texts(&self, article_id: i64, target_language: &str, kinds: &[&str]) -> Result<Vec<String>> {
        let c = self.read_conn();
        let mut st = c.prepare(&format!("SELECT b.text FROM blocks b WHERE {UNTRANSLATED}"))?;
        let rows = st.query_map(params![article_id, target_language, json(&kinds)], |r| r.get(0))?;
        rows.collect()
    }

    /// Jobs of `job_type` queued or running, not waiting to retry after an error, oldest first.
    pub fn active_jobs(&self, job_type: &str) -> Result<Vec<JobRow>> {
        let c = self.read_conn();
        let mut st = c.prepare(&format!(
            "SELECT {JOB_COLS} FROM processing_jobs
             WHERE type = ?1 AND (status = 'running' OR (status = 'pending' AND last_error IS NULL)) ORDER BY id"
        ))?;
        st.query_map([job_type], job_row)?.collect()
    }

    /// How many of the article's blocks of `kinds` have a translation into `target_language`.
    pub fn translated_count(&self, article_id: i64, target_language: &str, kinds: &[&str]) -> Result<usize> {
        self.read_conn()
            .query_row(
                "SELECT count(*) FROM blocks b WHERE b.article_id = ?1 AND b.kind IN (SELECT value FROM json_each(?3)) AND EXISTS (
                 SELECT 1 FROM segment_translations st WHERE st.source_hash = b.text_hash AND st.target_language = ?2)",
                params![article_id, target_language, json(&kinds)],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n as usize)
    }

    /// Deletes the cached translations into `target_language` of the article's blocks of `kinds`.
    /// The cache is keyed by text, so other articles with the same paragraph lose it too.
    pub fn drop_translations(&self, article_id: i64, target_language: &str, kinds: &[&str]) -> Result<usize> {
        self.conn().execute(
            "DELETE FROM segment_translations WHERE target_language = ?2 AND source_hash IN (
                 SELECT text_hash FROM blocks WHERE article_id = ?1 AND kind IN (SELECT value FROM json_each(?3)))",
            params![article_id, target_language, json(&kinds)],
        )
    }

    /// Deletes the cached translations into `target_language` saved under these hashes.
    pub fn drop_segments(&self, hashes: &[String], target_language: &str) -> Result<usize> {
        self.conn().execute(
            "DELETE FROM segment_translations WHERE target_language = ?2 AND source_hash IN (SELECT value FROM json_each(?1))",
            params![json(&hashes), target_language],
        )
    }

    /// Newest cached reading units per source hash.
    pub fn cached_segments(&self, hashes: &[String], target_language: &str) -> Result<HashMap<String, Vec<Unit>>> {
        let c = self.read_conn();
        let mut st = c.prepare(
            "SELECT source_hash, units FROM segment_translations
             WHERE source_hash IN (SELECT value FROM json_each(?1)) AND target_language = ?2 ORDER BY id",
        )?;
        let mut out = HashMap::new();
        for row in st.query_map(params![json(&hashes), target_language], |r| Ok((r.get::<_, String>(0)?, opt_json_col::<Vec<Unit>>(r, 1)?)))? {
            let (hash, units) = row?;
            out.insert(hash, units); // later rows win: newest translation
        }
        Ok(out)
    }

    /// The article's translated blocks: each one's text and its newest units.
    pub fn translated_blocks(&self, article_id: i64, target_language: &str) -> Result<Vec<(String, Vec<Unit>)>> {
        let c = self.read_conn();
        let mut st = c.prepare(
            "SELECT b.text, st.units FROM blocks b
             JOIN segment_translations st ON st.id = (SELECT id FROM segment_translations
                 WHERE source_hash = b.text_hash AND target_language = ?2 ORDER BY id DESC LIMIT 1)
             WHERE b.article_id = ?1 ORDER BY b.ordinal",
        )?;
        st.query_map(params![article_id, target_language], |r| Ok((r.get(0)?, opt_json_col::<Vec<Unit>>(r, 1)?)))?.collect()
    }

    /// `page_article`: the saved article whose Page view asks for them, which keeps them while it is saved even when
    /// none of its blocks has the text. None for the translate job's and for a page not in the library. One deleted
    /// while its page was being translated leaves them as a page not in the library's.
    pub fn insert_segments(&self, target_language: &str, prompt_version: &str, page_article: Option<i64>, items: &[SegmentRow]) -> Result<()> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        {
            let mut ins = tx.prepare(
                "INSERT INTO segment_translations (source_hash, target_language, units, text, provider, model, prompt_version, article_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, (SELECT id FROM articles WHERE id = ?8))",
            )?;
            for (hash, units, provider, model) in items {
                let text = plain_text(&crate::segments::joined_translation(units));
                ins.execute(params![hash, target_language, json(units), text, provider, model, prompt_version, page_article])?;
            }
        }
        tx.commit()
    }

    /// Gives the saved article `page_article` the translations under `hashes` that no article has: its Page view shows
    /// them, though they were made before it was saved (or before translations recorded their page). Into any target,
    /// as the page has the text.
    pub fn claim_segments(&self, page_article: i64, hashes: &[String]) -> Result<usize> {
        self.conn().execute(
            "UPDATE segment_translations SET article_id = ?1 WHERE article_id IS NULL
             AND source_hash IN (SELECT value FROM json_each(?2)) AND EXISTS (SELECT 1 FROM articles WHERE id = ?1)",
            params![page_article, json(&hashes)],
        )
    }

    /// A saved PDF's Page view keeps the translations of its regions under hashes none of its blocks has. Those made
    /// before migration 40 have no article: each PDF is given its own, once, before anything counts as unused. Not in
    /// the migration, which holds up the start: laying out a large paper takes seconds (a 6 MB one, 2.5 minutes in a
    /// debug build), and the store is not locked meanwhile. A PDF that cannot be read keeps its rows unowned, as
    /// retranslating it leaves them.
    fn own_pdf_regions(&self) -> Result<()> {
        // A second count meanwhile (Settings opened again, or in another window) waits for this one, then finds it done.
        let _pass = self.pdf_regions.lock().unwrap_or_else(|e| e.into_inner());
        if self.setting(PDF_REGIONS_PENDING)?.is_none() {
            return Ok(());
        }
        let pdfs: Vec<i64> = self
            .conn()
            .prepare("SELECT article_id FROM snapshots s WHERE content_type = ?1 AND id = (SELECT max(id) FROM snapshots WHERE article_id = s.article_id)")?
            .query_map([crate::pdf::CONTENT_TYPE], |r| r.get(0))?
            .collect::<Result<_>>()?;
        for id in pdfs {
            let hashes = crate::translate::pdf_piece_hashes(self, id);
            self.claim_segments(id, &hashes)?;
        }
        self.set_setting(PDF_REGIONS_PENDING, None)
    }

    /// How many saved translations no saved article uses: none of its blocks has the text, and its Page view did not make it.
    /// They are those of pages not in the library, and of paragraphs an article no longer has since it was extracted again.
    pub fn unused_translations(&self) -> Result<usize> {
        self.own_pdf_regions()?;
        self.conn().query_row(&format!("SELECT count(*) FROM segment_translations WHERE {UNUSED_TRANSLATION}"), [], |r| r.get::<_, i64>(0)).map(|n| n as usize)
    }

    /// Deletes the translations `unused_translations` counts. Returns how many.
    pub fn delete_unused_translations(&self) -> Result<usize> {
        self.own_pdf_regions()?;
        self.conn().execute(&format!("DELETE FROM segment_translations WHERE {UNUSED_TRANSLATION}"), [])
    }

    /// Idempotent: an existing job with the same key is reset to pending. A running one is left to
    /// finish, and runs again after that if its type is in `RUN_AGAIN_IF_ASKED`.
    pub fn enqueue_job(&self, job_type: &str, article_id: i64, params: &str, dedup_key: &str) -> Result<()> {
        self.conn().execute(
            "INSERT INTO processing_jobs (type, article_id, params, dedup_key) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(dedup_key) DO UPDATE SET
                 requeue = status = 'running' AND type IN (SELECT value FROM json_each(?5)),
                 attempt_count = CASE WHEN status = 'running' THEN attempt_count ELSE 0 END,
                 last_error = CASE WHEN status = 'running' THEN last_error END,
                 next_run_at = CASE WHEN status = 'running' THEN next_run_at END,
                 status = CASE WHEN status = 'running' THEN 'running' ELSE 'pending' END",
            params![job_type, article_id, params, dedup_key, json(&crate::jobs::RUN_AGAIN_IF_ASKED)],
        )?;
        Ok(())
    }

    pub fn job_exists(&self, id: i64) -> Result<bool> {
        self.read_conn().query_row("SELECT EXISTS (SELECT 1 FROM processing_jobs WHERE id = ?1)", [id], |r| r.get(0))
    }

    /// Marks the jobs this Store is running as alive, so other processes leave them running.
    pub fn heartbeat(&self) -> Result<()> {
        let mine: Vec<i64> = self.running().iter().copied().collect();
        // An idle process takes no write lock.
        if mine.is_empty() {
            return Ok(());
        }
        self.conn().execute(
            "UPDATE processing_jobs SET heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE status = 'running' AND id IN (SELECT value FROM json_each(?1))",
            [json(&mine)],
        )?;
        Ok(())
    }

    /// Puts back in the queue the jobs left `running` by a process that is gone, or by a finish that
    /// could not be written: not this Store's, and with no heartbeat for `ABANDONED_AFTER`. The app
    /// and the CLI share the queue, so a job another live process runs stays its own.
    /// Each counts as a failed try: one that takes its process down must not run again at once, at
    /// every start, with `finish_job` and so the attempt limit never reached.
    pub fn recover_abandoned_jobs(&self) -> Result<usize> {
        let mine = json(&*self.running());
        self.conn().execute(
            &format!(
                "UPDATE processing_jobs SET {AFTER_FAILURE}
                 WHERE status = 'running' AND id NOT IN (SELECT value FROM json_each(?1))
                   AND (heartbeat_at IS NULL OR heartbeat_at < strftime('%Y-%m-%dT%H:%M:%fZ','now', ?4))"
            ),
            params![mine, crate::msg!("jobs.interrupted"), MAX_ATTEMPTS, format!("-{} seconds", ABANDONED_AFTER.as_secs())],
        )
    }

    /// The app is closing: this Store's running jobs go back in the queue as they were. That is not a
    /// failed try, and the next start takes them at once instead of waiting out a heartbeat and a backoff.
    pub fn release_running_jobs(&self) -> Result<usize> {
        let mine = json(&std::mem::take(&mut *self.running()));
        self.conn().execute(
            "UPDATE processing_jobs SET status = 'pending', attempt_count = max(attempt_count - 1, 0)
             WHERE status = 'running' AND id IN (SELECT value FROM json_each(?1))",
            [mine],
        )
    }

    /// Returns one running job to `pending` without counting it as a failed attempt (e.g. while
    /// WebView2 is recovering and cannot render pages yet).
    pub fn release_job(&self, id: i64) -> Result<()> {
        self.running().remove(&id);
        self.conn().execute(
            "UPDATE processing_jobs SET status = 'pending', attempt_count = max(attempt_count - 1, 0)
             WHERE status = 'running' AND id = ?1",
            [id],
        )?;
        Ok(())
    }

    /// Claims the oldest ready job whose type is in `types`. Ingest and image jobs are skipped
    /// while another one for an article of the same host is running (one fetch per site at a time).
    pub fn claim_next_job(&self, types: &[&str]) -> Result<Option<JobRow>> {
        self.claim_job(types, None)
    }

    /// `claim_next_job` limited to one article's jobs (the CLI's `save --run`).
    pub fn claim_article_job(&self, types: &[&str], article_id: i64) -> Result<Option<JobRow>> {
        self.claim_job(types, Some(article_id))
    }

    fn claim_job(&self, types: &[&str], article_id: Option<i64>) -> Result<Option<JobRow>> {
        let job = self
            .conn()
            .query_row(
                &format!(
                    "UPDATE processing_jobs
                     SET status = 'running', attempt_count = attempt_count + 1, requeue = 0,
                         started_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                     WHERE id = (SELECT j.id FROM processing_jobs j
                                 WHERE j.status = 'pending'
                                   AND j.type IN (SELECT value FROM json_each(?1))
                                   AND (j.next_run_at IS NULL OR j.next_run_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
                                   AND (?4 IS NULL OR j.article_id = ?4)
                                   AND NOT (j.type IN (?2, ?3) AND EXISTS (
                                       SELECT 1 FROM processing_jobs r
                                       JOIN articles ra ON ra.id = r.article_id
                                       JOIN articles ja ON ja.id = j.article_id
                                       WHERE r.status = 'running' AND r.type IN (?2, ?3) AND ra.domain = ja.domain))
                                 ORDER BY j.id LIMIT 1)
                     RETURNING {JOB_COLS}"
                ),
                params![json(&types), crate::ingest::JOB_TYPE, crate::images::JOB_TYPE, article_id],
                job_row,
            )
            .optional()?;
        if let Some(j) = &job {
            self.running().insert(j.id);
        }
        Ok(job)
    }

    /// Failures retry with exponential backoff (2, 4, 8, ... minutes) until MAX_ATTEMPTS.
    pub fn finish_job(&self, id: i64, error: Option<&str>) -> Result<()> {
        // Before the write: a finish that cannot be written stops the heartbeat, so the job is recovered.
        self.running().remove(&id);
        let c = self.conn();
        match error {
            None => c.execute(
                "UPDATE processing_jobs SET status = 'succeeded', last_error = NULL, next_run_at = NULL,
                 completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1",
                [id],
            )?,
            Some(e) => c.execute(&format!("UPDATE processing_jobs SET {AFTER_FAILURE} WHERE id = ?1"), params![id, e, MAX_ATTEMPTS])?,
        };
        // Asked for again while it ran: as `enqueue_job` would have done had it come a moment later.
        c.execute(
            "UPDATE processing_jobs SET status = 'pending', attempt_count = 0, last_error = NULL, next_run_at = NULL, requeue = 0 WHERE id = ?1 AND requeue",
            [id],
        )?;
        Ok(())
    }

    /// Blocks of `kinds` lacking a current embedding for `model`, with their section heading.
    pub fn unembedded_blocks(&self, article_id: i64, model: &str, kinds: &[&str]) -> Result<Vec<EmbedSource>> {
        let c = self.read_conn();
        let mut st = c.prepare(
            "SELECT b.id, b.text_hash, b.text, h.text FROM blocks b LEFT JOIN blocks h ON h.id = b.heading_id
             WHERE b.article_id = ?1 AND b.kind IN (SELECT value FROM json_each(?3)) AND NOT EXISTS (
                 SELECT 1 FROM embeddings e WHERE e.block_id = b.id AND e.model = ?2 AND e.source_hash = b.text_hash)
             ORDER BY b.ordinal",
        )?;
        st.query_map(params![article_id, model, json(&kinds)], |r| {
            Ok(EmbedSource { block_id: r.get(0)?, text_hash: r.get(1)?, text: r.get(2)?, heading: r.get(3)? })
        })?
        .collect()
    }

    pub fn upsert_embeddings(&self, model: &str, items: &[(&EmbedSource, &[f32])]) -> Result<()> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        {
            let mut ins = tx.prepare("INSERT OR REPLACE INTO embeddings (block_id, model, vector, source_hash) VALUES (?1, ?2, ?3, ?4)")?;
            for (src, v) in items {
                let blob: Vec<u8> = v.iter().flat_map(|f| f.to_le_bytes()).collect();
                ins.execute(params![src.block_id, model, blob, src.text_hash])?;
            }
        }
        tx.commit()
    }

    /// Enqueues an embed job for every extracted article that has blocks missing a current
    /// embedding for `model`. Covers model switches and backfill.
    pub fn enqueue_missing_embeddings(&self, job_type: &str, model: &str, kinds: &[&str]) -> Result<usize> {
        self.conn().execute(
            "INSERT INTO processing_jobs (type, article_id, params, dedup_key)
             SELECT ?1, a.id, json_object('model', ?2), ?1 || ':' || a.id || ':' || ?2 FROM articles a
             WHERE a.extraction_status = 'ok' AND EXISTS (
                 SELECT 1 FROM blocks b WHERE b.article_id = a.id AND b.kind IN (SELECT value FROM json_each(?3))
                 AND NOT EXISTS (SELECT 1 FROM embeddings e
                                 WHERE e.block_id = b.id AND e.model = ?2 AND e.source_hash = b.text_hash))
             ON CONFLICT(dedup_key) DO UPDATE SET status = 'pending', attempt_count = 0, last_error = NULL, next_run_at = NULL
             WHERE status = 'succeeded'",
            params![job_type, model, json(&kinds)],
        )
    }

    /// Startup backfill of missing embeddings without rescanning every embedding vector on every
    /// launch: runs a resumable one-time chunked scan per `model`, then on subsequent starts checks
    /// only articles whose blocks changed (`embed_dirty`, populated by `blocks` triggers to catch
    /// rowid reuse and in-place `kind`/`text_hash` updates) and `ok` articles lacking an embed job
    /// row (e.g. cancelled failed jobs or crashes before enqueue).
    pub fn enqueue_missing_embeddings_incremental(&self, job_type: &str, model: &str, kinds: &[&str], should_stop: impl Fn() -> bool) -> Result<usize> {
        const MODEL_KEY: &str = "embed.backfilled_model";
        const BLOCK_KEY: &str = "embed.backfilled_block_id";
        const DONE: &str = "done";
        const BLOCK_CHUNK: i64 = 2000;
        const WRITE_CHUNK: usize = 500;

        let kinds_json = json(&kinds);
        let mut total_enqueued = 0usize;

        let enqueue_candidates = |ids: &[i64], clear_dirty: bool| -> Result<usize> {
            let mut queued = 0usize;
            for chunk in ids.chunks(WRITE_CHUNK) {
                if should_stop() {
                    break;
                }
                let ids_json = json(&chunk);
                let mut c = self.conn();
                let tx = c.transaction()?;
                queued += tx.execute(
                    "INSERT INTO processing_jobs (type, article_id, params, dedup_key)
                     SELECT ?1, a.id, json_object('model', ?2), ?1 || ':' || a.id || ':' || ?2
                     FROM articles a
                     WHERE a.id IN (SELECT value FROM json_each(?3))
                       AND a.extraction_status = 'ok'
                       AND EXISTS (
                           SELECT 1 FROM blocks b
                           WHERE b.article_id = a.id
                             AND b.kind IN (SELECT value FROM json_each(?4))
                             AND NOT EXISTS (
                                 SELECT 1 FROM embeddings e
                                 WHERE e.block_id = b.id AND e.model = ?2 AND e.source_hash = b.text_hash))
                     ON CONFLICT(dedup_key) DO UPDATE SET status = 'pending', attempt_count = 0, last_error = NULL, next_run_at = NULL
                     WHERE status = 'succeeded'",
                    params![job_type, model, &ids_json, &kinds_json],
                )?;
                if clear_dirty {
                    tx.execute("DELETE FROM embed_dirty WHERE article_id IN (SELECT value FROM json_each(?1))", [&ids_json])?;
                }
                tx.commit()?;
            }
            Ok(queued)
        };

        let save_state = |value: &str| -> Result<()> {
            let mut c = self.conn();
            let tx = c.transaction()?;
            tx.execute("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", params![MODEL_KEY, model])?;
            tx.execute("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", params![BLOCK_KEY, value])?;
            tx.commit()
        };

        let saved_model = self.setting(MODEL_KEY)?;
        let saved_block = self.setting(BLOCK_KEY)?;
        if saved_model.as_deref() != Some(model) || saved_block.as_deref() != Some(DONE) {
            let max_block_id: i64 = self.read_conn().query_row("SELECT coalesce(max(id), 0) FROM blocks", [], |r| r.get(0))?;
            let mut after: i64 = if saved_model.as_deref() == Some(model) {
                saved_block.as_deref().and_then(|v| v.parse().ok()).unwrap_or(0)
            } else {
                0
            };
            let mut chunks_since_checkpoint = 0usize;
            while after < max_block_id {
                if should_stop() {
                    if chunks_since_checkpoint > 0 {
                        save_state(&after.to_string())?;
                    }
                    return Ok(total_enqueued);
                }
                let (chunk_end, missing): (Option<i64>, Vec<i64>) = self.read_tx(|c| {
                    let end: Option<i64> = c
                        .prepare_cached("SELECT max(id) FROM (SELECT id FROM blocks WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT ?3)")?
                        .query_row(params![after, max_block_id, BLOCK_CHUNK], |r| r.get(0))?;
                    let Some(end) = end else {
                        return Ok((None, Vec::new()));
                    };
                    let mut st = c.prepare_cached(
                        "SELECT DISTINCT b.article_id FROM blocks b
                         JOIN articles a ON a.id = b.article_id
                         WHERE b.id > ?1 AND b.id <= ?2
                           AND a.extraction_status = 'ok'
                           AND b.kind IN (SELECT value FROM json_each(?4))
                           AND NOT EXISTS (
                               SELECT 1 FROM embeddings e
                               WHERE e.block_id = b.id AND e.model = ?3 AND e.source_hash = b.text_hash)",
                    )?;
                    let ids = st.query_map(params![after, end, model, &kinds_json], |r| r.get(0))?.collect::<Result<Vec<i64>>>()?;
                    Ok((Some(end), ids))
                })?;
                let Some(chunk_end) = chunk_end else {
                    break;
                };
                if !missing.is_empty() {
                    total_enqueued += enqueue_candidates(&missing, false)?;
                }
                after = chunk_end;
                chunks_since_checkpoint += 1;
                if chunks_since_checkpoint >= 10 {
                    save_state(&after.to_string())?;
                    chunks_since_checkpoint = 0;
                }
            }
            if should_stop() {
                return Ok(total_enqueued);
            }
            save_state(DONE)?;
        }

        if should_stop() {
            return Ok(total_enqueued);
        }
        let dirty: Vec<i64> =
            self.read_conn().prepare_cached("SELECT article_id FROM embed_dirty ORDER BY article_id")?.query_map([], |r| r.get(0))?.collect::<Result<_>>()?;
        if !dirty.is_empty() {
            total_enqueued += enqueue_candidates(&dirty, true)?;
        }

        if should_stop() {
            return Ok(total_enqueued);
        }
        // Two-step read so SQLite probes `processing_jobs(dedup_key)` per article first and only
        // inspects `blocks`/`embeddings` for the handful of articles missing a job row.
        let no_job: Vec<i64> = self.read_tx(|c| {
            let ids: Vec<i64> = c
                .prepare_cached(
                    "SELECT a.id FROM articles a
                     WHERE a.extraction_status = 'ok'
                       AND NOT EXISTS (SELECT 1 FROM processing_jobs j WHERE j.dedup_key = ?1 || ':' || a.id || ':' || ?2)",
                )?
                .query_map(params![job_type, model], |r| r.get(0))?
                .collect::<Result<_>>()?;
            if ids.is_empty() {
                return Ok(Vec::new());
            }
            c.prepare_cached(
                "SELECT DISTINCT b.article_id FROM blocks b
                 WHERE b.article_id IN (SELECT value FROM json_each(?1))
                   AND b.kind IN (SELECT value FROM json_each(?3))
                   AND NOT EXISTS (
                       SELECT 1 FROM embeddings e
                       WHERE e.block_id = b.id AND e.model = ?2 AND e.source_hash = b.text_hash)",
            )?
            .query_map(params![json(&ids), model, &kinds_json], |r| r.get(0))?
            .collect()
        })?;
        if !no_job.is_empty() {
            total_enqueued += enqueue_candidates(&no_job, false)?;
        }

        Ok(total_enqueued)
    }

    /// Calls `f` for every stored vector of `model`, only for blocks of `articles` when given.
    /// shortcut: brute-force scan, fine to ~10^5-10^6 blocks; move to sqlite-vec or an ANN index beyond that.
    pub fn scan_embeddings(&self, model: &str, articles: Option<&[i64]>, mut f: impl FnMut(i64, &[f32])) -> Result<()> {
        // Chunked by rowid and scored after the lock is released: a full scan must not stall
        // every other store user (list, reader, job runners) for its whole duration.
        const CHUNK: i64 = 2048;
        let ids = articles.map(|a| json(&a));
        let (mut after, mut buf) = (0i64, Vec::new());
        loop {
            let chunk: Vec<(i64, i64, Vec<u8>)> = {
                let c = self.read_conn();
                let row = |r: &rusqlite::Row| Ok((r.get(0)?, r.get(1)?, r.get(2)?));
                match &ids {
                    None => c
                        .prepare_cached("SELECT rowid, block_id, vector FROM embeddings WHERE model = ?1 AND rowid > ?2 ORDER BY rowid LIMIT ?3")?
                        .query_map(params![model, after, CHUNK], row)?
                        .collect::<rusqlite::Result<_>>()?,
                    Some(ids) => c
                        .prepare_cached(
                            "SELECT e.rowid, e.block_id, e.vector FROM blocks b JOIN embeddings e ON e.block_id = b.id AND e.model = ?1
                             WHERE b.article_id IN (SELECT value FROM json_each(?4)) AND e.rowid > ?2 ORDER BY e.rowid LIMIT ?3",
                        )?
                        .query_map(params![model, after, CHUNK, ids], row)?
                        .collect::<rusqlite::Result<_>>()?,
                }
            };
            for (_, block_id, blob) in &chunk {
                buf.clear();
                buf.extend(blob.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)));
                f(*block_id, &buf);
            }
            match chunk.last() {
                Some(&(rowid, ..)) if chunk.len() as i64 == CHUNK => after = rowid,
                _ => return Ok(()),
            }
        }
    }

    /// Block ids ranked by FTS (best first), searching original text and translations.
    /// Terms of 3+ characters use the trigram index; shorter ones (e.g. 「索引」) filter by LIKE.
    /// `articles` restricts hits to blocks of those articles (metadata filter).
    pub fn lexical_search(&self, query: &str, articles: Option<&[i64]>, limit: usize) -> Result<Vec<i64>> {
        let Some(FtsTerms { mut args, conds, rank }) = fts_terms(query) else {
            return Ok(Vec::new());
        };
        let scope = match articles {
            None => String::new(),
            Some(ids) => {
                args.push(json(&ids));
                format!("WHERE block_id IN (SELECT id FROM blocks WHERE article_id IN (SELECT value FROM json_each(?{})))", args.len())
            }
        };
        let branch = |t: &str| format!("WHERE {}", conds.join(" AND ")).replace("{t}", t);
        let sql = format!(
            "SELECT block_id FROM (
                 SELECT rowid AS block_id, {r1} AS r FROM blocks_fts {w1}
                 UNION ALL
                 SELECT b.id, {r2} AS r FROM translations_fts
                     JOIN segment_translations st ON st.id = translations_fts.rowid
                     JOIN blocks b ON b.text_hash = st.source_hash {w2}
             ) {scope} GROUP BY block_id ORDER BY min(r), block_id DESC LIMIT {limit}",
            r1 = rank.replace("{t}", "blocks_fts"),
            r2 = rank.replace("{t}", "translations_fts"),
            w1 = branch("blocks_fts"),
            w2 = branch("translations_fts"),
        );
        let c = self.read_conn();
        let mut st = c.prepare(&sql)?;
        st.query_map(rusqlite::params_from_iter(args), |r| r.get(0))?.collect()
    }

    /// Display data for search hits, in the order of `block_ids`. Each hit's translation is in its
    /// article's target language (`settings` adapted per article).
    pub fn hit_details(&self, block_ids: &[i64], settings: &Target) -> Result<Vec<HitDetail>> {
        self.read_tx(|c| {
            let mut st = c.prepare(
                "SELECT b.id, b.article_id, coalesce(a.title, a.original_url), h.text, b.text, b.text_hash, b.ordinal
                 FROM blocks b JOIN articles a ON a.id = b.article_id LEFT JOIN blocks h ON h.id = b.heading_id
                 WHERE b.id IN (SELECT value FROM json_each(?1))",
            )?;
            let rows: Vec<(HitDetail, String)> = st
                .query_map(params![json(&block_ids)], |r| {
                    let hit = HitDetail {
                        block_id: r.get(0)?,
                        article_id: r.get(1)?,
                        article_title: r.get(2)?,
                        heading: r.get(3)?,
                        text: r.get(4)?,
                        translation: None,
                        ordinal: r.get(6)?,
                    };
                    Ok((hit, r.get(5)?))
                })?
                .collect::<Result<_>>()?;
            let mut keys: HashMap<i64, String> = HashMap::new();
            let mut tr = c.prepare("SELECT text FROM segment_translations WHERE source_hash = ?1 AND target_language = ?2 ORDER BY id DESC LIMIT 1")?;
            let mut out = Vec::with_capacity(rows.len());
            for (mut hit, hash) in rows {
                let key = match keys.get(&hit.article_id) {
                    Some(k) => k.clone(),
                    None => {
                        let k = settings.for_source(article_is_japanese(c, hit.article_id)?).key();
                        keys.insert(hit.article_id, k.clone());
                        k
                    }
                };
                hit.translation = tr.query_row(params![hash, key], |r| r.get(0)).optional()?;
                out.push(hit);
            }
            out.sort_by_key(|h| block_ids.iter().position(|&id| id == h.block_id));
            Ok(out)
        })
    }

    #[cfg(test)]
    pub(crate) fn exec_for_test(&self, sql: &str) {
        self.conn().execute_batch(sql).unwrap();
    }

    /// Marks many articles at once (the list's 既読にする); one statement however long the list.
    pub fn mark_read(&self, ids: &[i64]) -> Result<usize> {
        self.conn().execute(
            "UPDATE articles SET read_status = 'read' WHERE read_status != 'read' AND id IN (SELECT value FROM json_each(?1))",
            [serde_json::to_string(ids).unwrap_or_default()],
        )
    }

    /// Returns whether the article exists.
    pub fn set_article_kind(&self, id: i64, kind: ArticleKind) -> Result<bool> {
        let n = self.conn().execute(
            "UPDATE articles SET kind = ?2, kind_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND kind IS NOT ?2",
            params![id, kind],
        )?;
        Ok(n > 0 || self.article_url(id)?.is_some())
    }

    /// Archives the inbox entries saved more than `days` days ago that nobody touched: unread, not starred, in no
    /// workbench. They stay searchable. `days` 0 archives nothing. Returns how many moved.
    pub fn archive_stale_inbox(&self, days: i64) -> Result<usize> {
        if days <= 0 {
            return Ok(0);
        }
        self.conn().execute(
            "UPDATE articles SET kind = 'archived', kind_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE kind = 'feed_inbox' AND read_status = 'unread' AND favorite = 0
               AND julianday(coalesce(kind_changed_at, saved_at)) < julianday('now') - ?1
               AND NOT EXISTS (SELECT 1 FROM workbench_articles WHERE article_id = articles.id)",
            [days],
        )
    }

    /// The `inbox_auto_archive_days` setting, or its default when unset or unreadable.
    pub fn inbox_auto_archive_days(&self) -> Result<i64> {
        Ok(self.setting(INBOX_AUTO_ARCHIVE_DAYS)?.and_then(|v| v.trim().parse().ok()).filter(|d: &i64| *d >= 0).unwrap_or(DEFAULT_INBOX_AUTO_ARCHIVE_DAYS))
    }

    pub fn set_read_status(&self, id: i64, read: bool) -> Result<()> {
        self.conn().execute(
            "UPDATE articles SET read_status = ?2 WHERE id = ?1",
            params![
                id,
                if read {
                    "read"
                } else {
                    "unread"
                }
            ],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `db/master.sql` is the schema all migrations build, for reading only (the app never runs it).
    /// `UPDATE_MASTER_SQL=1 cargo test -p lattice-core master_sql` rewrites it.
    #[test]
    fn master_sql_matches_migrations() {
        let s = Store::open_in_memory().unwrap();
        let c = s.conn();
        // FTS5 shadow tables are created by their virtual table, not by a statement of ours.
        let mut st = c
            .prepare(
                "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT IN (SELECT name FROM pragma_table_list WHERE type = 'shadow')
                 ORDER BY tbl_name, type <> 'table', type, name",
            )
            .unwrap();
        let ddl = st.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|r| r.unwrap() + ";\n").collect::<Vec<_>>();
        let master = format!(
            "-- Generated by store::tests::master_sql_matches_migrations; do not edit.\n-- PRAGMA user_version = {}\n\n{}",
            MIGRATIONS.len(),
            ddl.join("\n")
        );
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("db/master.sql");
        if std::env::var_os("UPDATE_MASTER_SQL").is_some() {
            std::fs::write(&path, &master).unwrap();
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap_or_default(), master, "db/master.sql is stale: rerun with UPDATE_MASTER_SQL=1");
    }

    #[test]
    fn deleting_a_block_finds_the_blocks_under_it_by_index() {
        let s = Store::open_in_memory().unwrap();
        let plan: String = s.conn().query_row("EXPLAIN QUERY PLAN SELECT 1 FROM blocks WHERE heading_id = 1", [], |r| r.get(3)).unwrap();
        assert!(plan.contains("blocks_heading"), "{plan}");
    }

    #[test]
    fn a_database_from_a_newer_build_is_refused_on_open() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", MIGRATIONS.len() as i64 + 1).unwrap();
        let e = Store::init(conn).err().expect("refused").to_string();
        assert!(e.contains("newer than this build"), "{e}");
    }

    #[test]
    fn a_deleted_jobs_id_does_not_come_back_and_old_jobs_survive_the_migration() {
        let conn = Connection::open_in_memory().unwrap();
        let before = MIGRATIONS.iter().position(|m| m.contains("processing_jobs_new")).unwrap();
        for sql in &MIGRATIONS[..before] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", before as i64).unwrap();
        conn.execute_batch("INSERT INTO processing_jobs (id, type, dedup_key, status, attempt_count) VALUES (7, 'x', 'a', 'running', 2)").unwrap();
        let s = Store::init(conn).unwrap();
        let c = s.conn();
        let old: (String, String, i64) =
            c.query_row("SELECT type, status, attempt_count FROM processing_jobs WHERE id = 7", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!(old, ("x".to_string(), "running".to_string(), 2));
        c.execute("DELETE FROM processing_jobs WHERE id = 7", []).unwrap();
        c.execute("INSERT INTO processing_jobs (type, dedup_key) VALUES ('y', 'b')", []).unwrap();
        assert_eq!(c.last_insert_rowid(), 8);
    }

    /// A window keeps a memo by article id: the next article must not take the deleted one's.
    #[test]
    fn a_deleted_articles_id_goes_to_no_later_article() {
        let s = Store::open_in_memory().unwrap();
        let save = |n: i64| s.upsert_pending(&format!("https://a.dev/{n}"), &format!("https://a.dev/{n}"), "a.dev").unwrap().0;
        let (a, b) = (save(1), save(2));
        assert!(s.delete_article(b).unwrap());
        let c = save(3);
        assert_eq!((a, b, c), (1, 2, 3));
        assert_eq!(save(3), c, "saving it again finds it");
        s.conn()
            .execute("INSERT INTO articles (id, original_url, normalized_url, domain) VALUES (9, 'https://a.dev/9', 'https://a.dev/9', 'a.dev')", [])
            .unwrap();
        assert!(s.delete_article(9).unwrap());
        assert_eq!(save(10), 10, "after an article put in another way");
    }

    #[test]
    fn the_article_id_migration_starts_after_the_articles_there() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE article_ids")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch("INSERT INTO articles (id, original_url, normalized_url, domain) VALUES (5, 'https://a.dev/5', 'https://a.dev/5', 'a.dev');")
            .unwrap();
        let s = Store::init(conn).unwrap();
        assert!(s.delete_article(5).unwrap());
        assert_eq!(s.upsert_pending("https://a.dev/6", "https://a.dev/6", "a.dev").unwrap().0, 6);
    }

    /// Migration 4 rewrites the snapshots table; pre-existing raw HTML must survive it.
    #[test]
    fn snapshot_migration_keeps_old_rows() {
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..3] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", 3).unwrap();
        conn.execute_batch(
            "INSERT INTO articles (original_url, normalized_url, domain) VALUES ('u', 'u', 'd');
             INSERT INTO snapshots (article_id, final_url, http_status, html) VALUES (1, 'https://x/', 200, '<p>日本語</p>');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let snap = s.latest_snapshot(1).unwrap().unwrap();
        assert_eq!((snap.final_url.as_str(), snap.html().as_str()), ("https://x/", "<p>日本語</p>"));
    }

    #[test]
    fn upgrades_a_database_from_the_last_release_schema() {
        // Version 8 is the schema shipped before the parallel feature branches were merged.
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..8] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", 8).unwrap();
        conn.execute_batch(
            "INSERT INTO articles (original_url, normalized_url, domain, extraction_status, fetch_status, title)
                 VALUES ('https://a.dev/1', 'https://a.dev/1', 'a.dev', 'ok', 'ok', 'WAL');
             INSERT INTO blocks (article_id, ordinal, kind, text, text_hash) VALUES (1, 0, 'paragraph', 'Write-ahead logging', 'h');
             INSERT INTO settings (key, value) VALUES ('claude_model', 'sonnet');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let rows = s.list_articles(&ArticleFilter::All).unwrap();
        assert_eq!((rows.len(), rows[0].thin), (1, true), "text_length backfilled");
        assert_eq!(s.get_article(1, "ja").unwrap().unwrap().blocks.len(), 1);
        assert_eq!(s.setting("claude_model").unwrap().as_deref(), Some("sonnet"));
    }

    #[test]
    fn sticky_origin_migration_says_a_child_of_an_existing_library_is_of_an_answer() {
        let at = MIGRATIONS.iter().position(|m| m.contains("ADD COLUMN origin")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO articles (id, original_url, normalized_url, domain) VALUES (1, 'u', 'u', 'd');
             INSERT INTO stickies (id, article_id, kind, quote) VALUES (1, 1, 'term', 'WAL');
             INSERT INTO sticky_messages (id, sticky_id, question, answer, citations, prompt_version) VALUES (5, 1, '', 'a', '[]', 'v');
             INSERT INTO stickies (id, article_id, parent_message_id, kind, quote) VALUES (2, 1, 5, 'term', 'a');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let origins = crate::stickies::list(&s, 1).unwrap().into_iter().map(|t| (t.id, t.parent, t.origin)).collect::<Vec<_>>();
        assert_eq!(origins, [(1, None, crate::stickies::StickyOrigin::Text), (2, Some(5), crate::stickies::StickyOrigin::Answer)]);
    }

    #[test]
    fn the_redesign_migration_sorts_articles_and_promotes_groups_to_workbenches() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE study_sites")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO feeds (id, url) VALUES (1, 'https://a.dev/feed');
             INSERT INTO articles (id, original_url, normalized_url, domain, feed_id, read_status) VALUES
                 (1, 'https://a.dev/1', 'https://a.dev/1', 'a.dev', 1, 'unread'),
                 (2, 'https://a.dev/2', 'https://a.dev/2', 'a.dev', 1, 'read'),
                 (3, 'https://a.dev/3', 'https://a.dev/3', 'a.dev', NULL, 'unread');
             INSERT INTO groups (id, name, color, description, created_at) VALUES (7, 'Scratch', 'red', 'old group', '2026-01-01T00:00:00.000Z'), (9, 'WAL', NULL, NULL, '2026-02-01T00:00:00.000Z');
             INSERT INTO group_articles (group_id, article_id, added_at) VALUES (7, 1, '2026-01-02T00:00:00.000Z'), (9, 1, '2026-02-02T00:00:00.000Z'), (9, 3, '2026-02-03T00:00:00.000Z');
             INSERT INTO vocab_entries (id, headword) VALUES (1, 'skew');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let kind = |id| s.article_row(id).unwrap().unwrap().kind;
        assert_eq!([kind(1), kind(2), kind(3)], [ArticleKind::FeedInbox, ArticleKind::Library, ArticleKind::Library], "unread feed entries are the inbox");
        assert_eq!(s.article_row(1).unwrap().unwrap().groups, [7, 9], "ids are kept");
        let desks = crate::workbenches::list(&s).unwrap();
        let named = desks.iter().map(|w| (w.id, w.name.as_str(), w.is_scratch, w.count)).collect::<Vec<_>>();
        assert_eq!(named, [(desks[0].id, "Scratch (desk)", true, 0), (7, "Scratch", false, 1), (9, "WAL", false, 2)]);
        assert_eq!(
            (desks[1].color.as_deref(), desks[1].description.as_deref(), desks[1].updated_at.as_str()),
            (Some("red"), Some("old group"), "2026-01-01T00:00:00.000Z")
        );
        let c = s.conn();
        let count = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM sqlite_schema WHERE name IN ('groups', 'group_articles')"), 0);
        assert_eq!(count("SELECT count(*) FROM workbench_articles WHERE added_at = '2026-02-03T00:00:00.000Z'"), 1);
        assert_eq!(count("SELECT count(*) FROM vocab_entries WHERE interval_days = 1 AND encounters = 0 AND NOT graduated AND last_seen_at IS NULL"), 1);
        assert!(c.execute("UPDATE articles SET kind = 'elsewhere' WHERE id = 1", []).is_err(), "kinds are checked");
    }

    #[test]
    fn the_redesign_migration_names_the_scratch_desk_around_groups_that_took_its_names() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE study_sites")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch("INSERT INTO groups (id, name) VALUES (1, 'Scratch'), (2, 'scratch (DESK)'), (3, 'Scratch (desk 3)');").unwrap();
        let s = Store::init(conn).unwrap();
        assert_eq!(crate::workbenches::scratch(&s).unwrap().name, "Scratch (desk 2)");
    }

    #[test]
    fn a_new_library_gets_the_scratch_desk_named_scratch() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(crate::workbenches::scratch(&s).unwrap().name, "Scratch");
    }

    #[test]
    fn feed_entries_arrive_in_the_inbox_and_saves_in_the_library() {
        let s = Store::open_in_memory().unwrap();
        let (manual, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        let (feed, _) = s.upsert_pending_as("https://a.dev/2", "https://a.dev/2", "a.dev", ArticleKind::FeedInbox).unwrap();
        let (again, _) = s.upsert_pending_as("https://a.dev/1", "https://a.dev/1", "a.dev", ArticleKind::FeedInbox).unwrap();
        assert_eq!(again, manual);
        let kind = |id| s.article_row(id).unwrap().unwrap().kind;
        assert_eq!((kind(manual), kind(feed)), (ArticleKind::Library, ArticleKind::FeedInbox), "a saved article keeps its kind");
        let ids = |k| s.list_articles(&ArticleFilter::Kind { article_kind: k }).unwrap().iter().map(|a| a.id).collect::<Vec<_>>();
        assert_eq!((ids(ArticleKind::FeedInbox), ids(ArticleKind::Library)), (vec![feed], vec![manual]));
        assert!(s.set_article_kind(feed, ArticleKind::Library).unwrap());
        assert!(s.set_article_kind(feed, ArticleKind::Library).unwrap(), "unchanged is still found");
        assert!(!s.set_article_kind(999, ArticleKind::Library).unwrap());
        assert_eq!(kind(feed), ArticleKind::Library);
        let changed: Option<String> = s.conn().query_row("SELECT kind_changed_at FROM articles WHERE id = ?1", [feed], |r| r.get(0)).unwrap();
        assert!(changed.is_some());
        let f: ArticleFilter = serde_json::from_str(r#"{"kind":"kind","article_kind":"feed_inbox"}"#).unwrap();
        assert_eq!(f, ArticleFilter::Kind { article_kind: ArticleKind::FeedInbox });
        assert_eq!(serde_json::to_string(&ArticleFilter::StudySite { id: 3 }).unwrap(), r#"{"kind":"study_site","id":3}"#);
    }

    #[test]
    fn the_general_lists_leave_out_study_site_pages() {
        let s = Store::open_in_memory().unwrap();
        let (saved, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        let (page, _) = s.upsert_pending_as("https://a.dev/book/1", "https://a.dev/book/1", "a.dev", ArticleKind::SitePage).unwrap();
        s.conn().execute("UPDATE articles SET relevance_manual = 5, favorite = 1 WHERE id IN (?1, ?2)", params![saved, page]).unwrap();
        let ids = |f: ArticleFilter| s.list_articles(&f).unwrap().iter().map(|a| a.id).collect::<Vec<_>>();
        for f in [ArticleFilter::All, ArticleFilter::Unread, ArticleFilter::Feed { id: None }, ArticleFilter::Important { min: 1 }, ArticleFilter::Favorites] {
            assert_eq!(ids(f.clone()), vec![saved], "{f:?}");
        }
        assert_eq!(ids(ArticleFilter::Everything), vec![page, saved]);
        assert_eq!(ids(ArticleFilter::Kind { article_kind: ArticleKind::SitePage }), vec![page]);
        assert_eq!(s.article_ids(&ArticleFilter::All).unwrap(), None, "search over everything still finds the pages");
        assert!(s.article_row(page).unwrap().is_some());
    }

    #[test]
    fn stale_untouched_inbox_entries_are_archived() {
        let s = Store::open_in_memory().unwrap();
        let add = |n: usize, days_ago: i64| {
            let u = format!("https://a.dev/{n}");
            let (id, _) = s.upsert_pending_as(&u, &u, "a.dev", ArticleKind::FeedInbox).unwrap();
            s.conn()
                .execute("UPDATE articles SET saved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?2) WHERE id = ?1", params![id, format!("-{days_ago} days")])
                .unwrap();
            id
        };
        let old = add(1, 20);
        let fresh = add(2, 3);
        let read = add(3, 20);
        let starred = add(4, 20);
        let on_desk = add(5, 20);
        let edge = add(6, 13);
        s.set_read_status(read, true).unwrap();
        s.set_favorite(starred, true).unwrap();
        crate::workbenches::add(&s, crate::workbenches::scratch(&s).unwrap().id, &[on_desk]).unwrap();
        let (library, _) = s.upsert_pending("https://a.dev/lib", "https://a.dev/lib", "a.dev").unwrap();
        s.conn().execute("UPDATE articles SET saved_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1", [library]).unwrap();

        assert_eq!(s.archive_stale_inbox(0).unwrap(), 0, "0 turns it off");
        assert_eq!(s.archive_stale_inbox(-1).unwrap(), 0);
        assert_eq!(s.archive_stale_inbox(14).unwrap(), 1);
        let kind = |id| s.article_row(id).unwrap().unwrap().kind;
        assert_eq!(kind(old), ArticleKind::Archived);
        for id in [fresh, read, starred, on_desk, edge, library] {
            assert_ne!(kind(id), ArticleKind::Archived, "{id}");
        }
        assert_eq!(s.article_ids(&ArticleFilter::Kind { article_kind: ArticleKind::Archived }).unwrap(), Some(vec![old]));

        assert_eq!(s.inbox_auto_archive_days().unwrap(), DEFAULT_INBOX_AUTO_ARCHIVE_DAYS);
        s.set_setting(INBOX_AUTO_ARCHIVE_DAYS, Some("0")).unwrap();
        assert_eq!(s.inbox_auto_archive_days().unwrap(), 0);
        s.set_setting(INBOX_AUTO_ARCHIVE_DAYS, Some("soon")).unwrap();
        assert_eq!(s.inbox_auto_archive_days().unwrap(), DEFAULT_INBOX_AUTO_ARCHIVE_DAYS);
    }

    #[test]
    fn genres_difficulty_and_quizzes_go_and_the_rest_of_an_article_stays() {
        let at = MIGRATIONS.iter().position(|m| m.contains("DROP TABLE IF EXISTS quizzes")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT OR IGNORE INTO genres (id, name) VALUES (1, 'Database');
             INSERT INTO articles (id, original_url, normalized_url, domain, genre_id, genre_source, difficulty, difficulty_source)
                 VALUES (1, 'https://a.dev/1', 'https://a.dev/1', 'a.dev', 1, 'manual', 3, 'auto');
             INSERT INTO tags (id, name) VALUES (1, 'sql');
             INSERT INTO article_tags (article_id, tag_id) VALUES (1, 1);
             INSERT INTO classifications (article_id, genre, tags, provider, prompt_version) VALUES (1, 'Database', '[]', 'p', 'v');
             INSERT INTO summaries (article_id, type, text, source_hash, provider, prompt_version) VALUES (1, 'summary', 'S', 'h', 't', 'v');
             INSERT INTO quizzes (id, article_id, source_hash, provider, prompt_version) VALUES (1, 1, 'h', 'fake', 'quiz-v1');
             INSERT INTO quiz_questions (id, quiz_id, ordinal, kind, question, options, answer, explanation, block_ids) VALUES (1, 1, 0, 'recall', 'q', '[]', 'a', '', '[]');
             INSERT INTO review_cards (question_id, ease, interval_minutes, reps, lapses, due_at) VALUES (1, 2500, 0, 0, 0, 0);
             INSERT INTO review_log (question_id, grade, prev_interval_minutes, interval_minutes, ease, reviewed_at) VALUES (1, 'good', 0, 1440, 2500, 0);
             INSERT INTO vocab_entries (id, headword, state, meaning) VALUES (1, 'skew', 'ready', '歪み');
             INSERT INTO vocab_contexts (entry_id, surface, sentence, article_id) VALUES (1, 'skew', 'Write skew.', 1);
             INSERT INTO vocab_cards (id, entry_id, kind, ease, interval_minutes, reps, lapses, due_at) VALUES (1, 1, 'meaning', 2500, 0, 0, 0, 0);
             INSERT INTO vocab_log (card_id, grade, prev_interval_minutes, interval_minutes, ease, reviewed_at) VALUES (1, 'good', 0, 1440, 2500, 0);
             INSERT INTO processing_jobs (type, article_id, params, dedup_key) VALUES ('quiz', 1, '{}', 'quiz:1'), ('summarize', 1, '{}', 'summarize:1');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let a = s.article_row(1).unwrap().unwrap();
        assert_eq!(a.tags, ["sql"]);
        let c = s.conn();
        let count = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM summaries"), 1);
        assert_eq!(count("SELECT count(*) FROM vocab_contexts WHERE article_id = 1"), 1, "words keep their article");
        assert_eq!(count("SELECT count(*) FROM processing_jobs WHERE type = 'quiz'"), 0);
        assert_eq!(count("SELECT count(*) FROM processing_jobs"), 1);
        assert_eq!(
            count(
                "SELECT count(*) FROM sqlite_schema WHERE name IN ('genres', 'classifications', 'quizzes', 'quiz_questions', 'review_cards', 'review_log', 'vocab_cards', 'vocab_log')"
            ),
            0
        );
        assert_eq!(count("SELECT count(*) FROM pragma_table_info('articles') WHERE name LIKE 'genre%' OR name LIKE 'difficulty%'"), 0);
        assert_eq!(count("SELECT count(*) FROM pragma_foreign_key_check"), 0);
        assert_eq!(c.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0)).unwrap(), "ok");
        drop(c);
        assert!(s.delete_article(1).unwrap());
        assert!(s.article_row(1).unwrap().is_none(), "articles can still be deleted with the foreign keys on");
    }

    #[test]
    fn vocab_migration_upgrades_an_existing_library() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE vocab_entries")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO articles (original_url, normalized_url, domain) VALUES ('https://a.dev/1', 'https://a.dev/1', 'a.dev');
             INSERT INTO quizzes (article_id, source_hash, provider, prompt_version) VALUES (1, 'h', 'fake', 'quiz-v1');
             INSERT INTO quiz_questions (quiz_id, ordinal, kind, question, options, answer, explanation, block_ids) VALUES (1, 0, 'recall', 'q', '[]', 'a', '', '[]');
             INSERT INTO review_cards (question_id, ease, interval_minutes, reps, lapses, due_at) VALUES (1, 2500, 0, 0, 0, 0);",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        assert!(crate::vocab::list(&s).unwrap().is_empty());
    }

    #[test]
    fn group_migration_upgrades_an_existing_library() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE groups")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch("INSERT INTO articles (original_url, normalized_url, domain) VALUES ('https://a.dev/1', 'https://a.dev/1', 'a.dev');").unwrap();
        let s = Store::init(conn).unwrap();
        assert_eq!(s.article_row(1).unwrap().unwrap().groups, Vec::<i64>::new());
        let g = crate::groups::create(&s, "Reading").unwrap();
        crate::groups::add(&s, g, &[1]).unwrap();
        assert_eq!(s.list_articles(&ArticleFilter::Group { id: g }).unwrap().len(), 1);
    }

    #[test]
    fn relevance_migration_upgrades_an_existing_library() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE relevance")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch("INSERT INTO articles (original_url, normalized_url, domain) VALUES ('https://a.dev/1', 'https://a.dev/1', 'a.dev');").unwrap();
        let s = Store::init(conn).unwrap();
        let rows = s.list_articles_sorted(&ArticleFilter::All, ArticleSort::RelevanceDesc).unwrap();
        assert_eq!((rows.len(), rows[0].relevance, rows[0].relevance_stale), (1, None, false));
        assert_eq!(s.article_ids(&ArticleFilter::Important { min: 4 }).unwrap(), Some(vec![]));
    }

    #[test]
    fn feed_folder_migration_upgrades_an_existing_library() {
        let at = MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE feed_folders")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO feeds (url) VALUES ('https://a.dev/feed');
             INSERT INTO articles (original_url, normalized_url, domain, feed_id) VALUES ('https://a.dev/1', 'https://a.dev/1', 'a.dev', 1);",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        assert_eq!((crate::feeds::list(&s).unwrap()[0].folder_id, s.article_row(1).unwrap().unwrap().folder_id), (None, None));
        let f = crate::feed_folders::create(&s, "TechFeed").unwrap();
        crate::feed_folders::move_feeds(&s, &[1], Some(f)).unwrap();
        assert_eq!(s.article_row(1).unwrap().unwrap().folder_id, Some(f));
        assert_eq!(s.list_articles(&ArticleFilter::Folder { id: f }).unwrap().len(), 1);
    }

    #[test]
    fn feed_order_migration_keeps_the_order_by_name() {
        let at = MIGRATIONS.iter().position(|m| m.contains("ALTER TABLE feeds ADD COLUMN position")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO feed_folders (name, position) VALUES ('Tech', 0);
             INSERT INTO feeds (url, title) VALUES ('https://c.dev/feed', 'charlie'), ('https://a.dev/feed', 'Alpha'), ('https://b.dev/feed', NULL);
             INSERT INTO feeds (url, title, custom_title, folder_id) VALUES ('https://y.dev/feed', 'y', 'Yankee', 1), ('https://x.dev/feed', 'X-ray', NULL, 1);",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let urls = crate::feeds::list(&s).unwrap().into_iter().map(|f| f.url).collect::<Vec<_>>();
        assert_eq!(urls, ["https://x.dev/feed", "https://y.dev/feed", "https://a.dev/feed", "https://c.dev/feed", "https://b.dev/feed"]);
        let (d, _) = crate::feeds::add(&s, "https://0.dev/feed", None).unwrap();
        assert_eq!(crate::feeds::list(&s).unwrap().last().unwrap().id, d, "a new feed goes last");
    }

    #[test]
    fn feed_filter_migration_upgrades_an_existing_library() {
        let at = MIGRATIONS.iter().position(|m| m.contains("ALTER TABLE feeds ADD COLUMN filter TEXT")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO feeds (url) VALUES ('https://a.dev/feed'); INSERT INTO feed_items (feed_id, normalized_url) VALUES (1, 'https://a.dev/1');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let feeds = crate::feeds::list(&s).unwrap();
        assert_eq!((feeds[0].rejected, feeds[0].filtered, feeds[0].filter_note.as_deref()), (0, false, None));
        assert_eq!(crate::feeds::import(&s, 1, &[crate::feeds::Entry { url: "https://a.dev/1".into(), ..Default::default() }]).unwrap(), 0, "seen before");
    }

    #[test]
    fn upgrading_recomputes_every_stored_content_hash_once_and_moves_its_summaries() {
        let conn = Connection::open_in_memory().unwrap();
        let before = MIGRATIONS.iter().position(|m| m.contains("covers code and tables too")).unwrap();
        assert_eq!(before + 1, REHASH_AT, "the recompute runs after the migration that says so");
        let start = MIGRATIONS.iter().position(|m| m.contains("now of the text alone")).unwrap() + 1;
        for sql in &MIGRATIONS[..start] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", start as i64).unwrap();
        // One article extracted, one whose later extraction failed: both keep blocks, a hash of then and a summary of it.
        // The two hashes of then are the same, as they were for every article without prose: each article moves its own.
        conn.execute_batch(
            "INSERT INTO articles (id, original_url, normalized_url, domain, extraction_status, content_hash) VALUES
                 (1, 'https://a.dev/1', 'https://a.dev/1', 'a.dev', 'ok', 'of then'),
                 (2, 'https://a.dev/2', 'https://a.dev/2', 'a.dev', 'failed', 'of then');
             INSERT INTO blocks (article_id, ordinal, kind, text, text_hash) VALUES
                 (1, 0, 'paragraph', '説明文', 'h1'), (1, 1, 'image', 'Fig', 'h2'), (1, 2, 'paragraph', '続き', 'h3'), (1, 3, 'code', 'let x = 1;', 'h5'),
                 (1, 4, 'table', 'p99\t12 ms', 'h6'), (2, 0, 'paragraph', 'Some words', 'h4');
             INSERT INTO summaries (article_id, type, text, source_hash, provider, prompt_version) VALUES
                 (1, 'summary', 'Current then.', 'of then', 't', 'v'), (1, 'summary', 'Stale then.', 'older', 't', 'v'),
                 (2, 'summary', 'Current then.', 'of then', 't', 'v');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let hashes: Vec<String> =
            s.conn().prepare("SELECT content_hash FROM articles ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(
            hashes,
            [text_hash(["説明文続き", "let x = 1;", "p99 12 ms"].into_iter()), text_hash(["Some", "words"].into_iter())],
            "a Japanese paragraph broken at the image hashes as one, and the code and the table are what a summary reads too"
        );
        let current: Vec<bool> = s
            .conn()
            .prepare("SELECT s.source_hash = a.content_hash FROM summaries s JOIN articles a ON a.id = s.article_id ORDER BY s.id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(current, [true, false, true]);
    }

    #[test]
    fn medium_feed_links_are_normalized_again() {
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..RENORMALIZE_AT[0] - 1] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", RENORMALIZE_AT[0] as i64 - 1).unwrap();
        conn.execute_batch(
            "INSERT INTO feeds (url, etag) VALUES ('https://m.dev/feed', 'W/1');
             INSERT INTO articles (original_url, normalized_url, domain, feed_id) VALUES
                 ('https://m.dev/a?source=rss----x---4', 'https://m.dev/a?source=rss----x---4', 'm.dev', 1),
                 ('https://m.dev/b', 'https://m.dev/b', 'm.dev', NULL),
                 ('https://m.dev/b?source=rss----x---4', 'https://m.dev/b?source=rss----x---4', 'm.dev', 1);
             INSERT INTO feed_items (feed_id, normalized_url) VALUES (1, 'https://m.dev/a?source=rss----x---4');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let urls: Vec<String> =
            s.conn().prepare("SELECT normalized_url FROM articles ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(urls, ["https://m.dev/a", "https://m.dev/b", "https://m.dev/b?source=rss----x---4"], "a taken URL keeps its old form");
        let item: String = s.conn().query_row("SELECT normalized_url FROM feed_items", [], |r| r.get(0)).unwrap();
        assert_eq!(item, "https://m.dev/a");
        let etag: Option<String> = s.conn().query_row("SELECT etag FROM feeds", [], |r| r.get(0)).unwrap();
        assert_eq!(etag, None, "the next poll fetches the feed in full");
    }

    fn note_view(s: &Store, id: i64) -> (Option<String>, i64) {
        let Note { body, revision, .. } = s.get_article(id, "ja").unwrap().unwrap().note;
        ((!body.is_empty()).then_some(body), revision)
    }

    #[test]
    fn a_blank_note_reads_as_none_and_its_revision_keeps_growing() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        assert_eq!(note_view(&s, id), (None, 0));
        s.set_note(id, "first", 0).unwrap();
        s.set_note(id, "second", 1).unwrap();
        assert_eq!(note_view(&s, id), (Some("second".into()), 2));
        assert_eq!(s.set_note(id, "  \n", 2).unwrap().unwrap(), NoteSave::Saved(Note { article_id: id, body: String::new(), revision: 3 }));
        assert_eq!(note_view(&s, id), (None, 3));
        assert!(matches!(s.set_note(id, "from before the clear", 2).unwrap().unwrap(), NoteSave::Newer(_)), "a copy from before the clear is behind it");
        assert_eq!(s.set_note(id, "again", 3).unwrap().unwrap(), NoteSave::Saved(Note { article_id: id, body: "again".into(), revision: 4 }));
    }

    /// Windows A and B load the memo at revision 0, and B saves first.
    #[test]
    fn a_save_from_an_older_revision_is_refused_and_writes_nothing() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        let x = Note { article_id: id, body: "X".into(), revision: 1 };
        assert_eq!(s.set_note(id, "X", 0).unwrap().unwrap(), NoteSave::Saved(x.clone()));
        assert_eq!(s.set_note(id, "A's text", 0).unwrap().unwrap(), NoteSave::Newer(x.clone()));
        assert_eq!(s.set_note(id, "A's text", 2).unwrap().unwrap(), NoteSave::Newer(x), "nor from one ahead of it");
        assert_eq!(note_view(&s, id), (Some("X".into()), 1));
    }

    /// Another window deleted the article, or merged it into another, while this one has its memo open.
    #[test]
    fn the_memo_of_an_article_that_is_gone_is_neither_saved_nor_added_to() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.set_note(id, "X", 0).unwrap();
        assert!(s.delete_article(id).unwrap());
        for revision in [0, 1] {
            assert_eq!(s.set_note(id, "typed", revision).unwrap(), None, "from revision {revision}");
        }
        assert_eq!(s.append_note(id, "Y").unwrap(), None);
    }

    /// B saves X; A, which loaded the memo before that, adds Y from a sticky.
    #[test]
    fn text_added_goes_after_the_memo_as_stored() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.set_note(id, "X", 0).unwrap();
        assert_eq!(s.append_note(id, "Y").unwrap().unwrap(), Note { article_id: id, body: "X\n\nY".into(), revision: 2 });
        assert_eq!(note_view(&s, id), (Some("X\n\nY".into()), 2));
    }

    #[test]
    fn text_added_to_no_memo_or_a_blank_one_is_the_text_alone() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        assert_eq!(s.append_note(id, "Y").unwrap().unwrap(), Note { article_id: id, body: "Y".into(), revision: 1 });
        s.set_note(id, " \n", 1).unwrap();
        assert_eq!(s.append_note(id, "Z").unwrap().unwrap(), Note { article_id: id, body: "Z".into(), revision: 3 });
        s.set_note(id, "Z \n\n", 3).unwrap();
        assert_eq!(s.append_note(id, "W").unwrap().unwrap().body, "Z\n\nW", "the memo's trailing blank lines make no wider gap");
    }

    /// A feed linking http:// saved its articles under http keys; the browser lands on https.
    #[test]
    fn http_urls_are_keyed_as_https_again() {
        let at = MIGRATIONS.iter().position(|m| m.contains("folds http into https")).unwrap() + 1;
        assert!(RENORMALIZE_AT.contains(&at));
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..at - 1] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64 - 1).unwrap();
        conn.execute_batch(
            "INSERT INTO feeds (url) VALUES ('https://b.dev/rss.xml');
             INSERT INTO articles (original_url, normalized_url, domain, feed_id) VALUES
                 ('http://b.dev/a.html', 'http://b.dev/a.html', 'b.dev', 1),
                 ('http://b.dev/b.html', 'http://b.dev/b.html', 'b.dev', 1),
                 ('https://b.dev/b.html', 'https://b.dev/b.html', 'b.dev', NULL);
             INSERT INTO feed_items (feed_id, normalized_url) VALUES (1, 'http://b.dev/a.html');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        assert_eq!(s.find_article_by_url("https://b.dev/a.html").unwrap(), Some(1));
        assert_eq!(s.find_article_by_url("https://b.dev/b.html").unwrap(), Some(3), "the http copy keeps its key; the saved https one matches");
        let item: String = s.conn().query_row("SELECT normalized_url FROM feed_items", [], |r| r.get(0)).unwrap();
        assert_eq!(item, "https://b.dev/a.html");
        let original: String = s.conn().query_row("SELECT original_url FROM articles WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(original, "http://b.dev/a.html", "pages are still fetched from where the feed points");
    }

    /// Migration 5 moves block translations into the hash-keyed segment cache.
    #[test]
    fn translation_migration_keeps_rows_searchable() {
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..4] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", 4).unwrap();
        let hash = sha256_hex("Snapshot isolation");
        conn.execute_batch(&format!(
            "INSERT INTO articles (original_url, normalized_url, domain, extraction_status) VALUES ('u', 'u', 'd', 'ok');
             INSERT INTO blocks (article_id, ordinal, kind, text, text_hash) VALUES (1, 0, 'paragraph', 'Snapshot isolation', '{hash}');
             INSERT INTO translations (block_id, target_language, text, source_hash, provider, prompt_version)
                 VALUES (1, 'ja', 'スナップショット分離', '{hash}', 'claude-cli', 'translate-v1');"
        ))
        .unwrap();
        let s = Store::init(conn).unwrap();
        let v = s.get_article(1, "ja").unwrap().unwrap();
        assert_eq!(v.blocks[0].translation.as_deref(), Some("スナップショット分離"));
        assert_eq!(s.lexical_search("スナップショット", None, 10).unwrap(), [1]);
        let cached = s.cached_segments(std::slice::from_ref(&hash), "ja").unwrap();
        assert_eq!(cached[&hash], [Unit { source: "Snapshot isolation".into(), translation: "スナップショット分離".into() }]);
    }

    #[test]
    fn re_extraction_reuses_ids_of_unchanged_blocks() {
        use crate::ir::BlockKind::{Heading, Paragraph};
        let b = |kind, text: &str| Block { kind, text: text.into(), inlines: vec![], attrs: Default::default() };
        let ir = |blocks| Ok(ArticleIr { meta: Default::default(), blocks });
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        let f = Fetched { final_url: "https://a.dev/1".into(), status: 200, content_type: None, html: "<p>x</p>".into() };
        let first = vec![b(Heading, "Alpha"), b(Paragraph, "first para"), b(Paragraph, "second para"), b(Heading, "Beta"), b(Paragraph, "third para")];
        s.save_fetched(id, Some(&f), ir(first), None).unwrap();
        let rows = || {
            let v = s.get_article(id, "ja").unwrap().unwrap();
            v.blocks.into_iter().map(|b| (b.block.text, b.id, b.heading_id)).collect::<Vec<_>>()
        };
        let old = rows();
        let old_id = |t: &str| old.iter().find(|r| r.0 == t).unwrap().1;
        let src = |t: &str| EmbedSource { block_id: old_id(t), text_hash: sha256_hex(t), text: t.into(), heading: None };
        let (keep, gone) = (src("second para"), src("first para"));
        s.upsert_embeddings("m", &[(&keep, &[1.0][..]), (&gone, &[1.0][..])]).unwrap();

        // Alpha removed, first para edited, Beta moved to the top, third para unchanged.
        let second = vec![b(Heading, "Beta"), b(Paragraph, "second para"), b(Paragraph, "first para, edited"), b(Paragraph, "third para")];
        s.save_fetched(id, None, ir(second), None).unwrap();
        let new = rows();
        let beta = old_id("Beta");
        assert_eq!(new[0], ("Beta".into(), beta, None));
        assert_eq!(new[1], ("second para".into(), old_id("second para"), Some(beta)));
        assert!(!old.iter().any(|r| r.1 == new[2].1), "edited block gets a new id");
        assert_eq!(new[2].2, Some(beta));
        assert_eq!(new[3], ("third para".into(), old_id("third para"), Some(beta)));

        let mut vecs = Vec::new();
        s.scan_embeddings("m", None, |bid, _| vecs.push(bid)).unwrap();
        assert_eq!(vecs, [old_id("second para")], "embedding of the reused block survives, the dropped one cascades");
        assert_eq!(s.lexical_search("edited", None, 10).unwrap(), [new[2].1]);
        assert!(s.lexical_search("Alpha", None, 10).unwrap().is_empty());
        let snaps: i64 = s.conn().query_row("SELECT count(*) FROM snapshots", [], |r| r.get(0)).unwrap();
        assert_eq!(snaps, 1, "re-extraction stores no new snapshot");
    }

    #[test]
    fn deleting_an_article_leaves_nothing_orphaned() {
        use crate::ir::BlockKind::Paragraph;
        let s = Store::open_in_memory().unwrap();
        let save = |url: &str, texts: &[&str]| {
            let (id, _) = s.upsert_pending(url, url, "a.dev").unwrap();
            let blocks = texts.iter().map(|t| Block { kind: Paragraph, text: t.to_string(), inlines: vec![], attrs: Default::default() }).collect();
            let f = Fetched { final_url: url.into(), status: 200, content_type: None, html: "<p>x</p>".into() };
            s.save_fetched(id, Some(&f), Ok(ArticleIr { meta: Default::default(), blocks }), None).unwrap();
            id
        };
        let a = save("https://a.dev/1", &["shared paragraph", "only in the deleted article"]);
        let b = save("https://a.dev/2", &["shared paragraph"]);
        let unit = |t: &str| vec![Unit { source: t.into(), translation: format!("訳: {t}") }];
        let (shared, only) = (unit("shared paragraph"), unit("only in the deleted article"));
        let (hs, ho) = (sha256_hex("shared paragraph"), sha256_hex("only in the deleted article"));
        s.insert_segments("ja", "v", None, &[(hs.as_str(), &shared[..], "p", None), (ho.as_str(), &only[..], "p", None)]).unwrap();
        let blocks = s.get_article(a, "ja").unwrap().unwrap().blocks;
        let srcs: Vec<EmbedSource> =
            blocks.iter().map(|b| EmbedSource { block_id: b.id, text_hash: sha256_hex(&b.block.text), text: b.block.text.clone(), heading: None }).collect();
        s.upsert_embeddings("m", &srcs.iter().map(|e| (e, &[1.0f32][..])).collect::<Vec<_>>()).unwrap();
        s.add_tag(a, "mine").unwrap();
        s.add_tag(a, "both").unwrap();
        s.add_tag(b, "both").unwrap();
        s.insert_summary(a, "normal", "要約", None, "h", "p", None, "v").unwrap();
        s.enqueue_job("translate", a, "{}", "translate:a").unwrap();
        crate::images::save(&s, a, "https://a.dev/x.png", "image/png", b"\x89PNG only-a").unwrap();
        s.exec_for_test(&format!(
            "INSERT INTO feeds (url) VALUES ('https://a.dev/feed');
             INSERT INTO feed_items (feed_id, normalized_url) VALUES (1, 'https://a.dev/1');
             UPDATE articles SET feed_id = 1 WHERE id = {a};"
        ));

        assert!(s.delete_article(a).unwrap());
        assert!(!s.delete_article(a).unwrap(), "already gone");
        let count = |sql: &str| s.conn().query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        for table in ["snapshots", "blocks", "processing_jobs", "article_tags", "summaries", "article_images"] {
            assert_eq!(count(&format!("SELECT count(*) FROM {table} WHERE article_id NOT IN (SELECT id FROM articles)")), 0, "{table}");
        }
        assert_eq!(count("SELECT count(*) FROM embeddings WHERE block_id NOT IN (SELECT id FROM blocks)"), 0);
        assert_eq!(count("SELECT count(*) FROM embeddings"), 0);
        assert_eq!(count("SELECT count(*) FROM images"), 0, "unused image bytes collected");
        assert_eq!(count("SELECT count(*) FROM snapshots"), 1, "the other article's snapshot stays");
        assert_eq!(s.list_tags().unwrap().iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["both"]);
        assert_eq!(s.cached_segments(&[hs.clone(), ho.clone()], "ja").unwrap().into_keys().collect::<Vec<_>>(), [hs], "a translation still in use stays");
        assert!(s.lexical_search("deleted", None, 10).unwrap().is_empty(), "block FTS rows gone");
        assert_eq!(count("SELECT count(*) FROM translations_fts WHERE translations_fts MATCH '\"deleted article\"'"), 0, "translation FTS rows gone");
        assert_eq!(count("SELECT count(*) FROM translations_fts WHERE translations_fts MATCH '\"shared paragraph\"'"), 1);
        assert_eq!(s.lexical_search("shared", None, 10).unwrap().len(), 1);
        assert_eq!(count("SELECT count(*) FROM feed_items"), 1, "the feed does not import it again");
    }

    fn save_paragraphs(s: &Store, url: &str, texts: &[&str]) -> i64 {
        let (id, _) = s.upsert_pending(url, url, "a.dev").unwrap();
        let blocks = texts.iter().map(|t| Block { kind: BlockKind::Paragraph, text: t.to_string(), inlines: vec![], attrs: Default::default() }).collect();
        let f = Fetched { final_url: url.into(), status: 200, content_type: None, html: "<p>x</p>".into() };
        s.save_fetched(id, Some(&f), Ok(ArticleIr { meta: Default::default(), blocks }), None).unwrap();
        id
    }

    /// Saves a translation of `text` as a Page view on `page` would, or the translate job with None.
    fn save_translation(s: &Store, text: &str, page: Option<i64>) {
        let units = [Unit { source: text.into(), translation: format!("訳: {text}") }];
        s.insert_segments("ja", "v", page, &[(sha256_hex(text).as_str(), &units[..], "p", None)]).unwrap();
    }

    fn translations(s: &Store) -> Vec<(String, Option<i64>)> {
        let c = s.conn();
        let mut st = c.prepare("SELECT text, article_id FROM segment_translations ORDER BY id").unwrap();
        st.query_map([], |r| Ok((r.get::<_, String>(0)?.trim_start_matches("訳: ").to_string(), r.get(1)?))).unwrap().map(Result::unwrap).collect()
    }

    #[test]
    fn only_translations_of_pages_not_in_the_library_are_unused() {
        let s = Store::open_in_memory().unwrap();
        let a = save_paragraphs(&s, "https://a.dev/1", &["shared paragraph", "own paragraph"]);
        save_paragraphs(&s, "https://a.dev/2", &["shared paragraph", "read on its page before it was saved"]);
        save_translation(&s, "shared paragraph", None);
        save_translation(&s, "own paragraph", None);
        save_translation(&s, "the sidebar of a's page", Some(a));
        save_translation(&s, "read on its page before it was saved", None);
        save_translation(&s, "a page not in the library", None);
        save_translation(&s, "another page not in the library", None);

        assert_eq!(s.unused_translations().unwrap(), 2);
        assert_eq!(s.delete_unused_translations().unwrap(), 2);
        assert_eq!(s.unused_translations().unwrap(), 0);
        let left: Vec<String> = translations(&s).into_iter().map(|(text, _)| text).collect();
        assert_eq!(left, ["shared paragraph", "own paragraph", "the sidebar of a's page", "read on its page before it was saved"]);
        let fts: i64 = s.conn().query_row("SELECT count(*) FROM translations_fts WHERE translations_fts MATCH 'library'", [], |r| r.get(0)).unwrap();
        assert_eq!(fts, 0, "nor found by search");
    }

    #[test]
    fn a_saved_articles_page_view_claims_what_it_shows_from_before_it_was_saved() {
        let s = Store::open_in_memory().unwrap();
        save_translation(&s, "the sidebar", None);
        let a = save_paragraphs(&s, "https://a.dev/1", &["body"]);
        let gone = save_paragraphs(&s, "https://a.dev/2", &["other"]);
        assert!(s.delete_article(gone).unwrap());
        let hashes = [sha256_hex("the sidebar"), sha256_hex("not translated yet")];
        assert_eq!(s.claim_segments(gone, &hashes).unwrap(), 0, "a deleted article claims nothing");
        assert_eq!(s.unused_translations().unwrap(), 1);

        assert_eq!(s.claim_segments(a, &hashes).unwrap(), 1);
        assert_eq!(s.unused_translations().unwrap(), 0);
        assert_eq!(translations(&s), [("the sidebar".to_string(), Some(a))]);
    }

    #[test]
    fn deleting_an_article_takes_its_page_views_translations_but_not_what_another_uses() {
        let s = Store::open_in_memory().unwrap();
        let a = save_paragraphs(&s, "https://a.dev/1", &["shared paragraph", "only in a"]);
        let b = save_paragraphs(&s, "https://a.dev/2", &["shared paragraph"]);
        save_translation(&s, "shared paragraph", Some(a));
        save_translation(&s, "only in a", None);
        save_translation(&s, "the sidebar of a's page", Some(a));
        save_translation(&s, "only in a", Some(b));
        save_translation(&s, "the sidebar of b's page", Some(b));
        save_translation(&s, "a page not in the library", None);

        assert!(s.delete_article(a).unwrap());
        assert_eq!(
            translations(&s),
            [
                ("shared paragraph".to_string(), None),
                ("only in a".to_string(), Some(b)),
                ("the sidebar of b's page".to_string(), Some(b)),
                ("a page not in the library".to_string(), None),
            ],
            "b's block and b's Page view keep theirs; a page not in the library waits for the button"
        );
        assert_eq!(s.unused_translations().unwrap(), 1);
        save_translation(&s, "finished after a was deleted", Some(a));
        assert_eq!(translations(&s).pop(), Some(("finished after a was deleted".to_string(), None)), "saved, as a page not in the library's");
    }

    #[test]
    fn upgrading_gives_a_saved_pdf_the_translations_its_page_view_made() {
        let conn = Connection::open_in_memory().unwrap();
        let before = MIGRATIONS.iter().position(|m| m.contains("ADD COLUMN article_id")).unwrap();
        for sql in &MIGRATIONS[..before] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", before as i64).unwrap();
        let bytes = crate::pdf::tests::paper();
        let region = crate::translate::region_hashes(&bytes).unwrap().swap_remove(0);
        conn.execute_batch(
            "INSERT INTO articles (id, original_url, normalized_url, domain) VALUES
                 (1, 'lattice-pdf:1', 'lattice-pdf:1', ''), (2, 'lattice-pdf:2', 'lattice-pdf:2', ''), (3, 'https://a.dev/3', 'https://a.dev/3', 'a.dev');
             INSERT INTO snapshots (article_id, final_url, http_status, content_type, encoding, body) VALUES
                 (2, 'lattice-pdf:2', 200, 'application/pdf', 'identity', x'00'), (3, 'https://a.dev/3', 200, 'text/html', 'identity', x'00');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO snapshots (article_id, final_url, http_status, content_type, encoding, body) VALUES (1, 'lattice-pdf:1', 200, 'application/pdf', 'deflate', ?1)",
            [deflate(&bytes)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO segment_translations (source_hash, target_language, units, text, provider, prompt_version) VALUES
                 (?1, 'ja', '[]', 'a region', 'p', 'v'), ('elsewhere', 'ja', '[]', 'a page not in the library', 'p', 'v')",
            [&region],
        )
        .unwrap();

        let s = Store::init(conn).unwrap();
        assert_eq!(translations(&s)[0], ("a region".to_string(), None), "nothing is laid out while the library opens");
        assert_eq!(s.unused_translations().unwrap(), 1, "an unreadable PDF leaves the count to go on");
        assert_eq!(translations(&s), [("a region".to_string(), Some(1)), ("a page not in the library".to_string(), None)]);
        assert_eq!(s.setting(PDF_REGIONS_PENDING).unwrap(), None, "once");
        assert_eq!(Store::open_in_memory().unwrap().setting(PDF_REGIONS_PENDING).unwrap(), None, "a new library has nothing to give");
    }

    #[test]
    fn re_enqueue_gives_a_failed_job_fresh_attempts() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.enqueue_job("t", id, "{}", "t:1").unwrap();
        s.exec_for_test("UPDATE processing_jobs SET status = 'failed', attempt_count = 5, last_error = 'boom'");
        s.enqueue_job("t", id, "{}", "t:1").unwrap();
        let job = s.claim_next_job(&["t"]).unwrap().unwrap();
        assert_eq!((job.attempt_count, job.last_error), (1, None));
        s.finish_job(job.id, Some("again")).unwrap();
        let status: String = s.conn().query_row("SELECT status FROM processing_jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "pending", "retried with backoff, not failed at once");
        // A running job is left alone.
        s.exec_for_test("UPDATE processing_jobs SET status = 'running', attempt_count = 3");
        s.enqueue_job("t", id, "{}", "t:1").unwrap();
        let row: (String, i64) = s.conn().query_row("SELECT status, attempt_count FROM processing_jobs", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(row, ("running".into(), 3));
    }

    #[test]
    fn a_job_that_keeps_failing_backs_off_doubling_then_fails_for_good() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.enqueue_job("t", id, "{}", "t:1").unwrap();
        let mut seen = Vec::new();
        for _ in 0..MAX_ATTEMPTS {
            let job = s.claim_next_job(&["t"]).unwrap().expect("ready once its backoff has elapsed");
            s.finish_job(job.id, Some("boom")).unwrap();
            assert!(s.claim_next_job(&["t"]).unwrap().is_none(), "not ready during the backoff");
            seen.push(
                s.conn()
                    .query_row(
                        "SELECT status, CAST(round((julianday(next_run_at) - julianday(completed_at)) * 1440) AS INTEGER) FROM processing_jobs",
                        [],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                    )
                    .unwrap(),
            );
            s.exec_for_test("UPDATE processing_jobs SET next_run_at = '2000-01-01T00:00:00.000Z'");
        }
        let pending = |m| ("pending".to_string(), m);
        assert_eq!(seen[..4], [pending(2), pending(4), pending(8), pending(16)]);
        assert_eq!(seen[4].0, "failed");
        assert!(s.claim_next_job(&["t"]).unwrap().is_none(), "a failed job is never claimed again");
    }

    #[test]
    fn only_fetch_jobs_wait_for_a_running_fetch_on_the_same_host() {
        use crate::{images, ingest};
        let s = Store::open_in_memory().unwrap();
        let (a1, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        let (a2, _) = s.upsert_pending("https://a.dev/2", "https://a.dev/2", "a.dev").unwrap();
        s.enqueue_job(ingest::JOB_TYPE, a1, "{}", "ingest:1").unwrap();
        s.enqueue_job(images::JOB_TYPE, a2, "{}", "images:2").unwrap();
        s.enqueue_job("translate", a2, "{}", "translate:2").unwrap();
        let types = [ingest::JOB_TYPE, images::JOB_TYPE, "translate"];
        let claim = || s.claim_next_job(&types).unwrap().map(|j| (j.id, j.job_type));
        let (fetch, kind) = claim().unwrap();
        assert_eq!(kind, ingest::JOB_TYPE);
        assert_eq!(claim().map(|j| j.1).as_deref(), Some("translate"), "the image fetch on a.dev waits, translation does not");
        assert_eq!(claim(), None);
        s.finish_job(fetch, None).unwrap();
        assert_eq!(claim().map(|j| j.1).as_deref(), Some(images::JOB_TYPE));
    }

    /// Ages every job's heartbeat past `ABANDONED_AFTER`, as two minutes without a beat would.
    const LAPSED: &str = "UPDATE processing_jobs SET heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes')";

    /// One database file opened by two Stores, as the app and the CLI open it.
    fn shared_db(name: &str) -> (std::path::PathBuf, Store, Store) {
        let dir = std::env::temp_dir().join(format!("lattice-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("lattice.db");
        let (app, cli) = (Store::open(&db).unwrap(), Store::open(&db).unwrap());
        (dir, app, cli)
    }

    #[test]
    fn a_job_another_process_runs_is_recovered_only_once_its_heartbeat_stops() {
        let (dir, app, cli) = shared_db("abandoned-job");
        let (id, _) = cli.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        cli.enqueue_job("t", id, "{}", "t:1").unwrap();
        let job = cli.claim_next_job(&["t"]).unwrap().unwrap();
        app.heartbeat().unwrap();
        assert_eq!(app.recover_abandoned_jobs().unwrap(), 0, "the CLI is running it");
        assert!(app.claim_next_job(&["t"]).unwrap().is_none());

        // The CLI is stopped mid-job, and two minutes pass.
        drop(cli);
        app.exec_for_test(LAPSED);
        app.heartbeat().unwrap();
        assert_eq!(app.recover_abandoned_jobs().unwrap(), 1);
        assert!(app.claim_next_job(&["t"]).unwrap().is_none(), "waits like any failed try");
        app.exec_for_test("UPDATE processing_jobs SET next_run_at = NULL");
        let again = app.claim_next_job(&["t"]).unwrap().unwrap();
        assert_eq!((again.id, again.attempt_count), (job.id, 2), "back in the queue");
        assert!(again.last_error.is_some_and(|e| e.contains("jobs.interrupted")), "and it says why");
        drop(app);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn heartbeats_keep_a_long_job_from_being_taken_over() {
        let (dir, app, cli) = shared_db("long-job");
        let (id, _) = cli.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        cli.enqueue_job("t", id, "{}", "t:1").unwrap();
        cli.claim_next_job(&["t"]).unwrap().unwrap();
        // Two minutes into the job, the CLI beats again.
        app.exec_for_test(LAPSED);
        cli.heartbeat().unwrap();
        assert_eq!(app.recover_abandoned_jobs().unwrap(), 0);
        assert!(app.claim_next_job(&["t"]).unwrap().is_none(), "the app does not run it a second time");
        drop((app, cli));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_job_this_process_runs_is_never_recovered() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.enqueue_job("t", id, "{}", "t:1").unwrap();
        s.claim_next_job(&["t"]).unwrap().unwrap();
        // Beats lost to another process's write lock.
        s.exec_for_test(LAPSED);
        assert_eq!(s.recover_abandoned_jobs().unwrap(), 0);
        assert!(s.claim_next_job(&["t"]).unwrap().is_none(), "not run twice here");
    }

    #[test]
    fn a_job_left_running_before_heartbeats_existed_is_recovered() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.enqueue_job("t", id, "{}", "t:1").unwrap();
        s.exec_for_test("UPDATE processing_jobs SET status = 'running', heartbeat_at = NULL");
        assert_eq!(s.recover_abandoned_jobs().unwrap(), 1);
        s.exec_for_test("UPDATE processing_jobs SET next_run_at = NULL");
        assert!(s.claim_next_job(&["t"]).unwrap().is_some());
    }

    #[test]
    fn processes_opening_an_old_database_at_once_migrate_it_once() {
        let dir = std::env::temp_dir().join(format!("lattice-migrate-race-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("lattice.db");
        Connection::open(&db).unwrap().pragma_update(None, "journal_mode", "WAL").unwrap();
        let openers: Vec<_> = (0..4)
            .map(|_| {
                let db = db.clone();
                std::thread::spawn(move || Store::open(&db).map(drop).map_err(|e| e.to_string()))
            })
            .collect();
        for opener in openers {
            assert_eq!(opener.join().unwrap(), Ok(()));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_transaction_holds_the_write_lock_from_its_start() {
        let (dir, app, cli) = shared_db("immediate");
        cli.conn().busy_timeout(std::time::Duration::ZERO).unwrap();
        {
            let mut c = app.conn();
            let tx = c.transaction().unwrap();
            let _: i64 = tx.query_row("SELECT count(*) FROM settings", [], |r| r.get(0)).unwrap();
            // The CLI's write cannot slip in between this read and a write that follows it.
            assert!(cli.set_setting("k", Some("v")).is_err());
            tx.execute("INSERT INTO settings (key, value) VALUES ('a', 'b')", []).unwrap();
            tx.commit().unwrap();
        }
        assert!(cli.set_setting("k", Some("v")).is_ok());
        drop((app, cli));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_job_asked_for_while_it_runs_runs_again_only_if_that_costs_nothing() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        for (job_type, again) in [(crate::images::JOB_TYPE, true), (crate::summarize::JOB_TYPE, false)] {
            let key = format!("{job_type}:{id}");
            s.enqueue_job(job_type, id, "{}", &key).unwrap();
            let job = s.claim_next_job(&[job_type]).unwrap().unwrap();
            s.enqueue_job(job_type, id, "{}", &key).unwrap();
            assert!(s.claim_next_job(&[job_type]).unwrap().is_none(), "{job_type} is not run twice at once");
            s.finish_job(job.id, Some("failed this time")).unwrap();
            let next = s.claim_next_job(&[job_type]).unwrap();
            assert_eq!(next.as_ref().map(|j| (j.id, j.attempt_count, j.last_error.is_none())), again.then_some((job.id, 1, true)), "{job_type}");
            if let Some(next) = next {
                s.finish_job(next.id, None).unwrap();
                assert!(s.claim_next_job(&[job_type]).unwrap().is_none(), "once");
            }
        }
    }

    #[test]
    fn closing_the_app_is_not_a_failed_try() {
        let (dir, app, cli) = shared_db("closing");
        for (n, s) in [(1, &app), (2, &cli)] {
            let url = format!("https://a.dev/{n}");
            let (id, _) = s.upsert_pending(&url, &url, "a.dev").unwrap();
            s.enqueue_job("t", id, "{}", &format!("t:{n}")).unwrap();
            s.claim_article_job(&["t"], id).unwrap().unwrap();
        }
        assert_eq!(app.release_running_jobs().unwrap(), 1, "the job the CLI runs stays its own");
        let job = app.claim_next_job(&["t"]).unwrap().unwrap();
        assert_eq!((job.article_id, job.attempt_count, job.last_error), (Some(1), 1, None), "ready at once, the try not counted");
        drop((app, cli));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn release_job_returns_one_running_job_without_counting_an_attempt() {
        let s = Store::open_in_memory().unwrap();
        let a1 = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap().0;
        let a2 = s.upsert_pending("https://a.dev/2", "https://a.dev/2", "a.dev").unwrap().0;
        s.enqueue_job("render", a1, "{}", "render:1").unwrap();
        s.enqueue_job("render", a2, "{}", "render:2").unwrap();
        let j1 = s.claim_article_job(&["render"], a1).unwrap().unwrap();
        let _j2 = s.claim_article_job(&["render"], a2).unwrap().unwrap();
        s.release_job(j1.id).unwrap();
        let again = s.claim_next_job(&["render"]).unwrap().unwrap();
        assert_eq!((again.id, again.article_id, again.attempt_count, again.last_error), (j1.id, Some(a1), 1, None));
        assert!(s.claim_next_job(&["render"]).unwrap().is_none(), "other running jobs stay claimed");
    }

    #[test]
    fn mark_read_changes_only_the_unread_ones_it_names() {
        let s = Store::open_in_memory().unwrap();
        for u in ["https://a.dev/1", "https://a.dev/2", "https://a.dev/3"] {
            s.upsert_pending(u, u, "a.dev").unwrap();
        }
        s.set_read_status(1, true).unwrap();
        assert_eq!(s.mark_read(&[1, 2, 999]).unwrap(), 1);
        assert_eq!(s.list_articles(&ArticleFilter::Unread).unwrap().iter().map(|a| a.id).collect::<Vec<_>>(), [3]);
    }

    #[test]
    fn inbox_filters_and_tags() {
        let s = Store::open_in_memory().unwrap();
        for u in ["https://a.dev/1", "https://a.dev/2", "https://a.dev/3"] {
            s.upsert_pending(u, u, "a.dev").unwrap();
        }
        s.set_read_status(1, true).unwrap();
        s.set_favorite(2, true).unwrap();
        s.add_tag(2, " Database ").unwrap();
        s.add_tag(3, "database").unwrap(); // same tag, case-insensitive
        s.add_tag(3, "Linux").unwrap();
        s.add_tag(3, "  ").unwrap();
        let ids = |f: ArticleFilter| s.list_articles(&f).unwrap().iter().map(|a| a.id).collect::<Vec<_>>();
        assert_eq!(ids(ArticleFilter::All), [3, 2, 1]);
        assert_eq!(ids(ArticleFilter::Unread), [3, 2]);
        assert_eq!(ids(ArticleFilter::Favorites), [2]);
        assert_eq!(ids(ArticleFilter::Tag { name: "DATABASE".into() }), [3, 2]);
        let a3 = s.list_articles(&ArticleFilter::All).unwrap().remove(0);
        assert_eq!(a3.tags, ["Database", "Linux"]);
        assert_eq!(s.list_tags().unwrap().iter().map(|t| (t.name.as_str(), t.count)).collect::<Vec<_>>(), [("Database", 2), ("Linux", 1)]);
        s.remove_tag(3, "Linux").unwrap();
        assert_eq!(s.list_tags().unwrap().len(), 1, "unused tag removed");
    }

    #[test]
    fn feed_filters_restrict_lists_and_search() {
        use std::collections::HashSet;
        let s = Store::open_in_memory().unwrap();
        for u in ["https://a.dev/1", "https://a.dev/2", "https://a.dev/3"] {
            let (id, _) = s.upsert_pending(u, u, "a.dev").unwrap();
            let f = Fetched { final_url: u.into(), status: 200, content_type: None, html: "<p>x</p>".into() };
            let p = Block { kind: crate::ir::BlockKind::Paragraph, text: format!("checkpoint tuning {id}"), inlines: vec![], attrs: Default::default() };
            s.save_fetched(id, Some(&f), Ok(ArticleIr { meta: Default::default(), blocks: vec![p] }), None).unwrap();
        }
        s.exec_for_test(
            "INSERT INTO feeds (url) VALUES ('https://a.dev/feed');
             UPDATE articles SET feed_id = 1 WHERE id = 2;",
        );
        let ids = |f: ArticleFilter| s.list_articles(&f).unwrap().iter().map(|a| a.id).collect::<Vec<_>>();
        let set = |f: ArticleFilter| s.article_ids(&f).unwrap().map(|v| v.into_iter().collect::<HashSet<_>>());
        let db = ArticleFilter::Feed { id: None };
        assert_eq!(ids(ArticleFilter::Feed { id: Some(1) }), [2]);
        assert_eq!(ids(db.clone()), [3, 1]);
        assert_eq!(set(db.clone()), Some(HashSet::from([1, 3])));
        assert_eq!(set(ArticleFilter::Feed { id: Some(9) }), Some(HashSet::new()));
        assert_eq!(set(ArticleFilter::All), None, "unfiltered stays on the fast path");

        let restricted = s.article_ids(&db).unwrap();
        let hits = s.lexical_search("checkpoint", restricted.as_deref(), 10).unwrap();
        let mut owners = s.hit_details(&hits, &Target::default()).unwrap().into_iter().map(|h| h.article_id).collect::<Vec<_>>();
        owners.sort();
        assert_eq!(owners, [1, 3]);
        assert_eq!(s.lexical_search("checkpoint", None, 10).unwrap().len(), 3);
        let serde: ArticleFilter = serde_json::from_str(r#"{"kind":"feed","id":null}"#).unwrap();
        assert_eq!(serde, ArticleFilter::Feed { id: None });
    }

    #[test]
    fn sorts_by_saved_and_published() {
        let s = Store::open_in_memory().unwrap();
        for u in ["https://a.dev/1", "https://a.dev/2", "https://a.dev/3"] {
            s.upsert_pending(u, u, "a.dev").unwrap();
        }
        s.exec_for_test("UPDATE articles SET published_at = '2024-01-01' WHERE id = 1; UPDATE articles SET published_at = '2023-01-01' WHERE id = 3;");
        let ids = |o| s.list_articles_sorted(&ArticleFilter::All, o).unwrap().iter().map(|a| a.id).collect::<Vec<_>>();
        assert_eq!(ids(ArticleSort::SavedDesc), [3, 2, 1]);
        assert_eq!(ids(ArticleSort::SavedAsc), [1, 2, 3]);
        assert_eq!(ids(ArticleSort::PublishedDesc), [1, 3, 2], "undated last");
        s.exec_for_test("UPDATE articles SET title = 'beta' WHERE id = 1; UPDATE articles SET title = 'Alpha' WHERE id = 3;");
        assert_eq!(ids(ArticleSort::TitleAsc), [3, 1, 2], "case-insensitive; untitled by its URL");
    }

    #[test]
    fn settings_and_backup() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.setting("claude_model").unwrap(), None);
        s.set_setting("claude_model", Some("sonnet")).unwrap();
        s.set_setting("claude_model", Some("haiku")).unwrap();
        assert_eq!(s.setting("claude_model").unwrap().as_deref(), Some("haiku"));
        s.set_setting("claude_model", None).unwrap();
        assert_eq!(s.setting("claude_model").unwrap(), None);

        s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.set_setting("secret.openai_api_key", Some("sk-test")).unwrap();
        s.set_setting("claude_model", Some("haiku")).unwrap();
        let dir = std::env::temp_dir().join(format!("lattice-backup-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("b.db");
        let _ = std::fs::remove_file(&path);
        s.backup_to(&path).unwrap();
        let copy = Store::open(&path).unwrap();
        assert_eq!(copy.list_articles(&ArticleFilter::All).unwrap().len(), 1);
        assert_eq!(copy.setting("secret.openai_api_key").unwrap(), None, "secrets are not backed up");
        assert_eq!(copy.setting("claude_model").unwrap().as_deref(), Some("haiku"));
        assert_eq!(s.setting("secret.openai_api_key").unwrap().as_deref(), Some("sk-test"));
        drop(copy);
        let moved = dir.join("moved.db");
        let _ = std::fs::remove_file(&moved);
        s.copy_to(&moved).unwrap();
        assert_eq!(Store::open(&moved).unwrap().setting("secret.openai_api_key").unwrap().as_deref(), Some("sk-test"), "moving keeps secrets");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn read_pool_serves_reads_while_write_lock_is_held() {
        let dir = std::env::temp_dir().join(format!("lattice-readpool-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.join("test.db")).unwrap());
        store.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();

        let mut writer = store.conn();
        let tx = writer.transaction().unwrap();
        tx.execute("INSERT INTO settings (key, value) VALUES ('in_flight', '1')", []).unwrap();

        let reader = store.clone();
        let read_result = std::thread::spawn(move || reader.list_articles(&ArticleFilter::All).unwrap().len()).join().unwrap();
        assert_eq!(read_result, 1, "read pool does not block behind an open write transaction");

        tx.commit().unwrap();
        drop(writer);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_articles_sorted_covers_both_bulk_paths_relevance_and_sorts() {
        let s = Store::open_in_memory().unwrap();
        s.set_setting("user_profile_hash", Some("hash-now")).unwrap();
        s.exec_for_test("INSERT INTO feeds (id, url, title, custom_title) VALUES (1, 'https://f.dev/rss', 'Orig', 'Custom')");
        let wb = crate::workbenches::create(&s, "Topics").unwrap();
        let scratch = crate::workbenches::scratch(&s).unwrap().id;

        // 70 articles to exercise the >64 full-scan bulk tag/workbench path as well as filtered <=64 paths.
        for i in 1..=70 {
            let u = format!("https://a.dev/{i:03}");
            let (id, _) = s.upsert_pending(&u, &u, "a.dev").unwrap();
            if i == 1 {
                s.exec_for_test(&format!(
                    "UPDATE articles SET title = 'beta', feed_id = 1, published_at = '2024-02-01' WHERE id = {id};
                     INSERT INTO snapshots (article_id, final_url, http_status, content_type, encoding, body)
                         VALUES ({id}, '{u}', 200, 'text/html', 'identity', X'00');
                     INSERT INTO snapshots (article_id, final_url, http_status, content_type, encoding, body)
                         VALUES ({id}, '{u}', 200, 'application/pdf', 'identity', X'00');
                     INSERT INTO relevance (article_id, score, reason, profile_hash, provider, prompt_version)
                         VALUES ({id}, 3, 'ok', 'hash-old', 'p', '{}');",
                    crate::relevance::PROMPT_VERSION
                ));
                s.add_tag(id, "zeta").unwrap();
                s.add_tag(id, "alpha").unwrap();
                crate::workbenches::add(&s, wb, &[id]).unwrap();
                crate::workbenches::add(&s, scratch, &[id]).unwrap();
            } else if i == 2 {
                s.exec_for_test(&format!(
                    "UPDATE articles SET title = 'Alpha', relevance_manual = 5, published_at = '2024-03-01' WHERE id = {id};
                     INSERT INTO relevance (article_id, score, reason, profile_hash, provider, prompt_version)
                         VALUES ({id}, 2, 'ok', 'hash-old', 'p', '{}');",
                    crate::relevance::PROMPT_VERSION
                ));
            } else if i == 3 {
                s.exec_for_test(&format!(
                    "INSERT INTO relevance (article_id, score, reason, profile_hash, provider, prompt_version)
                         VALUES ({id}, 4, 'ok', 'hash-now', 'p', '{}');",
                    crate::relevance::PROMPT_VERSION
                ));
            }
        }

        let all = s.list_articles_sorted(&ArticleFilter::Everything, ArticleSort::SavedDesc).unwrap();
        assert_eq!(all.len(), 70);
        let a1 = all.iter().find(|a| a.id == 1).unwrap();
        assert_eq!(a1.tags, ["alpha", "zeta"]);
        assert_eq!(a1.groups, [wb], "scratch desk is excluded from groups");
        assert_eq!(a1.feed_title.as_deref(), Some("Custom"));
        assert!(a1.pdf, "uses newest snapshot");
        assert_eq!((a1.relevance, a1.relevance_stale), (Some(3), true));

        let a2 = all.iter().find(|a| a.id == 2).unwrap();
        assert_eq!((a2.relevance, a2.relevance_manual, a2.relevance_stale), (Some(5), true, false));
        let a3 = all.iter().find(|a| a.id == 3).unwrap();
        assert_eq!((a3.relevance, a3.relevance_stale), (Some(4), false));
        let a4 = all.iter().find(|a| a.id == 4).unwrap();
        assert_eq!((a4.relevance, a4.relevance_stale), (None, false), "unscored article is not stale");

        // Filtered <=64 path gives the exact same tags and groups.
        let one = s.list_articles_sorted(&ArticleFilter::Feed { id: Some(1) }, ArticleSort::SavedDesc).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].tags, ["alpha", "zeta"]);
        assert_eq!(one[0].groups, [wb]);

        let by_rel = s.list_articles_sorted(&ArticleFilter::Everything, ArticleSort::RelevanceDesc).unwrap();
        assert_eq!(by_rel[0].id, 2);
        assert_eq!(by_rel[1].id, 3);
        assert_eq!(by_rel[2].id, 1);

        let by_pub = s.list_articles_sorted(&ArticleFilter::Everything, ArticleSort::PublishedDesc).unwrap();
        assert_eq!(by_pub[0].id, 2);
        assert_eq!(by_pub[1].id, 1);

        let by_title = s.list_articles_sorted(&ArticleFilter::Everything, ArticleSort::TitleAsc).unwrap();
        assert_eq!(by_title[0].id, 2, "Alpha precedes beta case-insensitively");
        assert_eq!(by_title[1].id, 1);
    }

    #[test]
    fn enqueue_missing_embeddings_incremental_tracks_dirty_cancelled_reuse_and_model_switch() {
        let s = Store::open_in_memory().unwrap();
        let sync_mode: i64 = s.conn().query_row("PRAGMA synchronous", [], |r| r.get(0)).unwrap();
        assert_eq!(sync_mode, 2, "writer keeps SQLite FULL durability");

        let save_block = |url: &str, kind: crate::ir::BlockKind, text: &str| {
            let (id, _) = s.upsert_pending(url, url, "a.dev").unwrap();
            let f = Fetched { final_url: url.into(), status: 200, content_type: None, html: "<p>x</p>".into() };
            let b = Block { kind, text: text.into(), inlines: vec![], attrs: Default::default() };
            s.save_fetched(id, Some(&f), Ok(ArticleIr { meta: Default::default(), blocks: vec![b] }), None).unwrap();
            id
        };
        let a1 = save_block("https://a.dev/1", crate::ir::BlockKind::Paragraph, "first paragraph");
        let a2 = save_block("https://a.dev/2", crate::ir::BlockKind::Paragraph, "second paragraph");

        // Early stop on first call leaves initial backfill incomplete so a resumed call scans everything.
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || true).unwrap(), 0);
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || false).unwrap(), 2);
        assert_eq!(s.setting("embed.backfilled_block_id").unwrap().as_deref(), Some("done"));
        // Repeat scan with nothing dirty and all jobs present does nothing.
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || false).unwrap(), 0);

        // Cancelling a pending/failed embed job removes its row; next sweep re-queues it.
        s.exec_for_test(&format!("DELETE FROM processing_jobs WHERE article_id = {a1} AND type = 'embed'"));
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || false).unwrap(), 1);

        // Deleting the highest block and inserting a new article in the same session reuses blocks.id;
        // the blocks trigger marks the new article dirty so the sweep still catches it.
        let prev_max_id: i64 = s.read_conn().query_row("SELECT max(id) FROM blocks", [], |r| r.get(0)).unwrap();
        s.delete_article(a2).unwrap();
        let a3 = save_block("https://a.dev/3", crate::ir::BlockKind::Paragraph, "reused rowid paragraph");
        let new_max_id: i64 = s.read_conn().query_row("SELECT max(id) FROM blocks", [], |r| r.get(0)).unwrap();
        assert_eq!(new_max_id, prev_max_id, "SQLite reused the freed max block id");
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || false).unwrap(), 1);

        // In-place block kind change (non-prose -> prose with identical text_hash, keeping the same block id)
        // resets an already-succeeded embed job via embed_dirty.
        let a4 = save_block("https://a.dev/4", crate::ir::BlockKind::Code, "shared text");
        let old_block_id: i64 = s.read_conn().query_row("SELECT id FROM blocks WHERE article_id = ?1", [a4], |r| r.get(0)).unwrap();
        s.enqueue_job("embed", a4, r#"{"model":"m1"}"#, &format!("embed:{a4}:m1")).unwrap();
        s.exec_for_test(&format!("UPDATE processing_jobs SET status = 'succeeded' WHERE dedup_key = 'embed:{a4}:m1'"));
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || false).unwrap(), 0);
        let f4 = Fetched { final_url: "https://a.dev/4".into(), status: 200, content_type: None, html: "<p>shared text</p>".into() };
        let b4 = Block { kind: crate::ir::BlockKind::Paragraph, text: "shared text".into(), inlines: vec![], attrs: Default::default() };
        s.save_fetched(a4, Some(&f4), Ok(ArticleIr { meta: Default::default(), blocks: vec![b4] }), None).unwrap();
        let same_block_id: i64 = s.read_conn().query_row("SELECT id FROM blocks WHERE article_id = ?1", [a4], |r| r.get(0)).unwrap();
        assert_eq!(same_block_id, old_block_id, "replace_blocks kept the block id in place");
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m1", crate::ir::PROSE_KINDS, || false).unwrap(), 1);
        let status: String =
            s.read_conn().query_row("SELECT status FROM processing_jobs WHERE dedup_key = ?1", [format!("embed:{a4}:m1")], |r| r.get(0)).unwrap();
        assert_eq!(status, "pending");

        // Switching embedding model resets the full backfill and queues every article with prose blocks.
        assert_eq!(s.enqueue_missing_embeddings_incremental("embed", "m2", crate::ir::PROSE_KINDS, || false).unwrap(), 3);
        assert_eq!(s.setting("embed.backfilled_model").unwrap().as_deref(), Some("m2"));
        assert_eq!(s.setting("embed.backfilled_block_id").unwrap().as_deref(), Some("done"));
        let _ = a3;
    }

    #[test]
    fn startup_indexes_are_used_by_query_plans() {
        let s = Store::open_in_memory().unwrap();
        let plan = |sql: &str| -> String {
            let c = s.read_conn();
            let mut st = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            st.query_map([], |r| r.get::<_, String>(3)).unwrap().map(Result::unwrap).collect::<Vec<_>>().join(" | ")
        };
        let snap_plan = plan("SELECT content_type FROM snapshots WHERE article_id = 1 ORDER BY id DESC LIMIT 1");
        assert!(snap_plan.contains("COVERING INDEX snapshots_article_type"), "unexpected plan: {snap_plan}");

        let img_plan = plan(
            "SELECT DISTINCT b.article_id FROM blocks b
             JOIN articles a ON a.id = b.article_id
             WHERE b.kind = 'image' AND a.extraction_status = 'ok'
               AND NOT EXISTS (SELECT 1 FROM article_images ai WHERE ai.article_id = b.article_id AND ai.src = json_extract(b.attrs, '$.src'))",
        );
        // SQLite labels expression-based partial indexes as `USING INDEX` (using `DeferredSeek`
        // without reading the `blocks` table because both columns come from the index).
        assert!(img_plan.contains("USING INDEX blocks_image_src"), "unexpected plan: {img_plan}");

        let feed_plan = plan("SELECT count(*) FROM feed_items WHERE feed_id = 1 AND filter_status IN ('rejected', 'pending') AND filter_status = 'rejected'");
        assert!(feed_plan.contains("COVERING INDEX feed_items_filter"), "unexpected plan: {feed_plan}");
    }
}
