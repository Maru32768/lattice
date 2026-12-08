//! What the phone reads (G47, design-review §32). The same documents come from the PC's server
//! (`lattice-server`) and from the snapshot in R2, so the page does not care which it reads.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Mutex;

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::chat::{ChatMessage, Scope};
use crate::concepts::{self, ConceptRow};
use crate::favicons;
use crate::groups::{self, GroupRow};
use crate::ingest;
use crate::msg;
use crate::relevance;
use crate::stickies::{self, Sticky, StickyKind};
use crate::store::{ArticleFilter, ArticleKind, ArticleRow, ArticleSort, Store, StoredBlock, SummaryView, hex, random_hex, sha256_hex};
use crate::study_sites::{self, StudySiteRow};
use crate::translate;
use crate::url_norm::normalize;
use crate::vocab::{self, Capture};

/// The one credential of both paths. `secret.`, so it stays out of backups.
const TOKEN: &str = "secret.mobile_token";
/// Which library a QR code belongs to: article ids mean something else in another.
const LIBRARY_ID: &str = "mobile.library_id";
const MODE: &str = "mobile.mode";
/// `MobileIndex::snapshot_at`, written by `mobile_publish`.
pub(crate) const SNAPSHOT_AT: &str = "mobile.snapshot.index_at";
const PORT: &str = "mobile.port";
const PUBLIC_URL: &str = "mobile.public_url";
const AI: &str = "mobile.ai";
pub const DEFAULT_PORT: u16 = 8787;
/// The documents' form. A page and its documents can differ for a while, across an update: `FORMAT` in
/// `src/mobile/client.ts` must match, and the page asks to be reloaded when it does not.
pub const FORMAT: u32 = 2;

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn unix_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or_default()
}

// ---- documents ------------------------------------------------------------------------------

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct MobileIndex {
    pub format: u32,
    /// When this list was made, in Unix seconds: how old a snapshot is.
    pub generated_at: i64,
    /// The PC's display language; the page follows it.
    pub ui_language: Option<String>,
    /// Every article but the archived ones: the study sites' pages too, which the page lists under their site.
    pub articles: Vec<ArticleRow>,
    /// The first line of each article's summary, for the list.
    pub summaries: BTreeMap<i64, String>,
    /// The importance an inbox entry needs to count as important (Settings › 重要度).
    pub important_min: i64,
    pub study_sites: Vec<StudySiteRow>,
    /// The reader's own notes, read and reviewed on the phone without a connection.
    pub concepts: Vec<ConceptRow>,
    /// The words being learnt: Smart Mix keeps their sentences in English, and the phone reviews those due.
    pub vocab: Vec<MobileVocab>,
    /// The names behind `ArticleRow::groups`, for the filter. Absent from a list made before 2026-11.
    #[ts(optional)]
    pub groups: Option<Vec<GroupRow>>,
    /// The operations this list already reflects: the page stops showing them as its own.
    pub applied_ops: Vec<String>,
    /// The server turns operations away (`lattice-cli serve` without `--allow-write`): the page offers none.
    pub read_only: bool,
    /// The server answers questions (`MobileAsk`): only the app's own does, with its setting on, and the page offers none
    /// without. Absent from a list made before there were any.
    #[ts(optional)]
    pub ai: Option<bool>,
    /// The PC's own address. A page reading the snapshot goes there whenever it can reach it.
    pub live_url: Option<String>,
    /// When the list in the snapshot was made, in Unix seconds. A page reading the PC's list keeps showing its own
    /// operations until then: if the PC goes off, the snapshot is what it reads next.
    pub snapshot_at: Option<i64>,
}

/// A word being learnt, as the phone finds and reviews it.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct MobileVocab {
    pub id: i64,
    pub headword: String,
    /// The headword and the forms it was captured in.
    pub forms: Vec<String>,
    pub meaning: String,
    pub definition: String,
    pub last_seen_at: Option<i64>,
    pub interval_days: i64,
    pub encounters: i64,
}

fn learning_vocab(store: &Store) -> Result<Vec<MobileVocab>, String> {
    Ok(vocab::list(store)?
        .into_iter()
        .filter(|e| !e.suspended && !e.graduated && e.state == "ready")
        .map(|e| MobileVocab {
            id: e.id,
            forms: std::iter::once(e.sense.headword.clone()).chain(e.contexts.into_iter().map(|c| c.surface)).collect(),
            headword: e.sense.headword,
            meaning: e.sense.meaning,
            definition: e.sense.definition,
            last_seen_at: e.last_seen_at,
            interval_days: e.interval_days,
            encounters: e.encounters,
        })
        .collect())
}

fn summary_lines(store: &Store) -> Result<BTreeMap<i64, String>, String> {
    let c = store.conn();
    let mut st = c
        .prepare(
            "SELECT article_id, text FROM summaries s WHERE type = 'normal' AND id = (SELECT max(id) FROM summaries WHERE article_id = s.article_id AND type = 'normal')
             AND article_id IN (SELECT id FROM articles WHERE kind != 'archived')",
        )
        .map_err(err)?;
    let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).map_err(err)?;
    let mut out = BTreeMap::new();
    for row in rows {
        let (id, text) = row.map_err(err)?;
        // A summary may begin with a blank line or a list marker the line need not show.
        if let Some(line) = text.lines().map(|l| l.trim().trim_start_matches(['-', '*', '・']).trim()).find(|l| !l.is_empty()) {
            out.insert(id, line.to_string());
        }
    }
    Ok(out)
}

/// The sites' icons for the list, as `data:` URLs by domain: one document, as the page cannot send its token for an image.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct MobileIcons {
    pub format: u32,
    pub icons: BTreeMap<String, String>,
}

pub fn icons(store: &Store) -> Result<MobileIcons, String> {
    Ok(MobileIcons { format: FORMAT, icons: favicons::stored(store)? })
}

/// An article for reading: `ArticleView` without the job list and the memo, which the page does not show, with its stickies.
#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ArticleDoc {
    pub format: u32,
    pub article: ArticleRow,
    #[ts(type = "\"ja\" | \"en\"")]
    pub target_language: &'static str,
    pub blocks: Vec<StoredBlock>,
    pub summary: Option<SummaryView>,
    pub stickies: Vec<Sticky>,
}

pub fn index(store: &Store) -> Result<MobileIndex, String> {
    // Before the articles: an operation applied in between then just stays on the phone for one more
    // list. The other way round, the list would claim one it does not show, and the phone would drop it.
    let applied_ops = applied_ops(store)?;
    Ok(MobileIndex {
        format: FORMAT,
        generated_at: unix_now(),
        ui_language: store.setting(translate::UI_LANGUAGE_SETTING).map_err(err)?,
        articles: store
            .list_articles_sorted(&ArticleFilter::Everything, ArticleSort::SavedDesc)
            .map_err(err)?
            .into_iter()
            .filter(|a| a.kind != ArticleKind::Archived)
            .collect(),
        summaries: summary_lines(store)?,
        important_min: relevance::threshold(store)?,
        study_sites: study_sites::list(store)?,
        concepts: concepts::list(store)?,
        vocab: learning_vocab(store)?,
        // Without the descriptions, which the page does not show.
        groups: Some(groups::list(store)?.into_iter().map(|g| GroupRow { description: None, ..g }).collect()),
        applied_ops,
        read_only: false,
        ai: Some(false),
        live_url: live_url(store)?,
        snapshot_at: store.setting(SNAPSHOT_AT).map_err(err)?.and_then(|v| v.parse().ok()),
    })
}

pub fn article(store: &Store, id: i64) -> Result<Option<ArticleDoc>, String> {
    let Some(v) = translate::article_view(store, id)? else {
        return Ok(None);
    };
    let stickies = stickies::list(store, id)?;
    Ok(Some(ArticleDoc { format: FORMAT, article: v.article, target_language: v.target_language, blocks: v.blocks, summary: v.summary, stickies }))
}

/// Runs what would hold up the async workers: a store call may wait for its lock behind a job, and compressing takes time.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(err)?
}

pub fn gzip(bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Write;
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(bytes)?;
    enc.finish()
}

// ---- operations -----------------------------------------------------------------------------

/// Something done on the phone, sent to the PC directly or left in the snapshot's inbox. The id is
/// the phone's own, so whichever way it arrives and however often, it applies once.
#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export)]
pub struct MobileOp {
    pub id: String,
    pub op: OpKind,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export, rename = "MobileOpKind")]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OpKind {
    VocabAdd {
        capture: Capture,
    },
    SetRead {
        article_id: i64,
        read: bool,
    },
    SetFavorite {
        article_id: i64,
        favorite: bool,
    },
    SaveUrl {
        url: String,
    },
    Translate {
        article_id: i64,
    },
    /// Triage: into the library, or archived.
    /// `kind` is the tag of this enum, hence the field's name.
    SetKind {
        article_id: i64,
        article_kind: ArticleKind,
    },
    /// `at`: when it was answered, in Unix seconds by the phone's clock. Absent from an operation queued before there was one.
    ConceptEncounter {
        concept_id: i64,
        recalled: bool,
        #[serde(default)]
        #[ts(optional)]
        at: Option<i64>,
    },
    VocabEncounter {
        entry_id: i64,
        recalled: bool,
        #[serde(default)]
        #[ts(optional)]
        at: Option<i64>,
    },
}

/// A question from the phone, which only the PC's own server takes. No operation: the answer is the model's, and applying
/// it twice would ask twice. The id is the phone's own, so sent again it is the same question.
#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export)]
pub struct MobileAsk {
    pub id: String,
    pub ask: AskKind,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export, rename = "MobileAskKind")]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AskKind {
    /// On a passage of the article's text.
    Passage {
        article_id: i64,
        block_id: Option<i64>,
        kind: StickyKind,
        quote: String,
        quote_prefix: Option<String>,
        quote_suffix: Option<String>,
        /// Empty where the kind alone is the question.
        question: String,
    },
    /// On in a sticky.
    FollowUp { sticky: i64, question: String },
    /// Of the articles in `scope`, in a new chat thread.
    Chat { scope: Scope, question: String },
    /// On in a chat thread, with the scope and the model it was last asked with.
    ChatOn { thread_id: i64, question: String },
}

impl AskKind {
    /// Why it can never be asked, as far as that shows without the library.
    pub fn check(&self) -> Result<(), String> {
        match self {
            AskKind::Passage { kind, quote, question, .. } => stickies::checked(*kind, quote, question).map(|_| ()),
            AskKind::FollowUp { question, .. } | AskKind::Chat { question, .. } | AskKind::ChatOn { question, .. } => {
                crate::chat::checked_question(question).map(|_| ())
            }
        }
    }
}

/// What a question was answered with, stored by then.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, rename = "MobileAnswer")]
#[serde(rename_all = "snake_case")]
pub enum Answer {
    Sticky(Sticky),
    Chat(ChatMessage),
}

/// How far a question has come.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, rename = "MobileAskState")]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AskState {
    Pending,
    Done {
        #[serde(flatten)]
        answer: Answer,
    },
    /// A coded message.
    Failed {
        error: String,
    },
}

/// What the app has to tell the rest of itself after an operation. Runners find their jobs by themselves
/// within 30 seconds (`IDLE_POLL`), so waking them only makes it sooner.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Effects {
    pub article: Option<i64>,
    pub vocab: bool,
    pub fetch: bool,
    /// An LLM job was queued.
    pub llm: bool,
    /// Feeds or their folders changed. A new feed may also have queued its entries' LLM filter.
    pub feeds: bool,
}

impl Effects {
    /// Converts the domains migrated to the unified `data-changed` stream into `DataChange` entries.
    pub fn to_data_changes(&self) -> Vec<crate::changes::DataChange> {
        let mut out = Vec::new();
        if let Some(id) = self.article {
            if id == 0 {
                out.push(crate::changes::DataChange::Articles);
                out.push(crate::changes::DataChange::Tags);
                out.push(crate::changes::DataChange::Groups);
                out.push(crate::changes::DataChange::Workbenches);
                out.push(crate::changes::DataChange::StudySites);
                out.push(crate::changes::DataChange::Relevance);
            } else {
                out.push(crate::changes::DataChange::Article { id });
                out.push(crate::changes::DataChange::Tags);
                out.push(crate::changes::DataChange::Groups);
                out.push(crate::changes::DataChange::Workbenches);
                out.push(crate::changes::DataChange::StudySites);
                out.push(crate::changes::DataChange::Relevance);
            }
        }
        if self.vocab {
            out.push(crate::changes::DataChange::Vocab);
        }
        if self.feeds {
            out.push(crate::changes::DataChange::Feeds);
            out.push(crate::changes::DataChange::FeedFolders);
            if self.article.is_none() {
                out.push(crate::changes::DataChange::Articles);
            }
        }
        out
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Applied(Effects),
    /// Sent before: nothing happened this time.
    AlreadyApplied,
    /// It can never apply. The coded message says why; sending it again would not help.
    Rejected(String),
}

/// `id` becomes an object name in the inbox and a key here, and comes from the network.
pub fn valid_op_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Stored ids older than this are forgotten: the phone gives up on an operation well before.
const KEEP_APPLIED_SECS: i64 = 90 * 24 * 60 * 60;
/// As many as the list carries. Far more than a phone has outstanding at once.
const APPLIED_IN_INDEX: i64 = 1000;
/// `MobileOp::VocabAdd`'s source address is shown as a link.
const MAX_SOURCE_URL: usize = 2048;

/// Two ways in (the server and the inbox) may hold the same operation at once.
static APPLYING: Mutex<()> = Mutex::new(());

/// Applies an operation unless it has been before. The operation is recorded after it applies, so a crash in
/// between applies it again, which changes nothing: each kind but an encounter only sets a value or adds what is not there yet.
/// The record is for later: an operation sent again must not undo what the reader has changed on the PC since.
pub fn apply(store: &Store, op: &MobileOp) -> Result<Outcome, String> {
    if !valid_op_id(&op.id) {
        return Ok(Outcome::Rejected(msg!("mobile.badOp")));
    }
    let _one_at_a_time = APPLYING.lock().unwrap_or_else(|e| e.into_inner());
    let seen = store.conn().query_row("SELECT 1 FROM mobile_ops_applied WHERE id = ?1", [&op.id], |_| Ok(())).optional().map_err(err)?.is_some();
    if seen {
        return Ok(Outcome::AlreadyApplied);
    }
    let effects = match &op.op {
        OpKind::VocabAdd { capture } => {
            if let Err(message) = vocab::validate(&capture.surface, &capture.sentence) {
                return Ok(Outcome::Rejected(message));
            }
            vocab::capture(store, &stored_capture(store, capture)?)?;
            Effects { vocab: true, ..Effects::default() }
        }
        OpKind::SetRead { article_id, read } => {
            store.set_read_status(*article_id, *read).map_err(err)?;
            Effects { article: Some(*article_id), ..Effects::default() }
        }
        OpKind::SetFavorite { article_id, favorite } => {
            store.set_favorite(*article_id, *favorite).map_err(err)?;
            Effects { article: Some(*article_id), ..Effects::default() }
        }
        OpKind::SaveUrl { url } => {
            let saved = ingest::enqueue_urls(store, std::slice::from_ref(url))?;
            if saved.invalid > 0 {
                return Ok(Outcome::Rejected(msg!("mobile.badUrl")));
            }
            Effects { article: saved.ids.first().copied(), fetch: true, ..Effects::default() }
        }
        OpKind::Translate { article_id } => {
            if store.article_row(*article_id).map_err(err)?.is_none() {
                return Ok(Outcome::Rejected(msg!("mobile.noArticle")));
            }
            translate::enqueue(store, *article_id, &translate::article_target(store, *article_id)?)?;
            Effects { article: Some(*article_id), llm: true, ..Effects::default() }
        }
        OpKind::SetKind { article_id, article_kind } => {
            // Triage only: a study site's page belongs to its site, and an old operation must not take it out of there.
            if !matches!(article_kind, ArticleKind::Library | ArticleKind::Archived) {
                return Ok(Outcome::Rejected(msg!("mobile.badOp")));
            }
            match store.article_row(*article_id).map_err(err)? {
                None => return Ok(Outcome::Rejected(msg!("mobile.noArticle"))),
                Some(a) if a.kind == ArticleKind::SitePage => return Ok(Outcome::Rejected(msg!("mobile.badOp"))),
                Some(_) => {}
            }
            if !store.set_article_kind(*article_id, *article_kind).map_err(err)? {
                return Ok(Outcome::Rejected(msg!("mobile.noArticle")));
            }
            Effects { article: Some(*article_id), ..Effects::default() }
        }
        OpKind::ConceptEncounter { .. } | OpKind::VocabEncounter { .. } => return encounter(store, op),
    };
    record(store, &op.id)?;
    Ok(Outcome::Applied(effects))
}

/// An encounter is not safe to apply twice, as the others are: it moves the interval on again. So it commits together
/// with its record, or not at all, and checks the record again inside: a `lattice-cli serve` on the same library does
/// not share `APPLYING`.
fn encounter(store: &Store, op: &MobileOp) -> Result<Outcome, String> {
    type Meet = fn(&rusqlite::Connection, i64, bool, i64) -> Result<(), String>;
    let (table, id, recalled, at, gone, meet, effects): (_, _, _, _, _, Meet, _) = match &op.op {
        OpKind::ConceptEncounter { concept_id, recalled, at } => {
            ("concepts", *concept_id, *recalled, *at, msg!("concepts.notFound"), concepts::encounter_on, Effects::default())
        }
        OpKind::VocabEncounter { entry_id, recalled, at } => {
            ("vocab_entries", *entry_id, *recalled, *at, msg!("vocab.gone"), vocab::encounter_on, Effects { vocab: true, ..Effects::default() })
        }
        _ => return Err(msg!("mobile.badOp")),
    };
    // A phone's clock running ahead must not push the next review out.
    let now = unix_now();
    let at = at.map_or(now, |t| t.min(now));
    let mut c = store.conn();
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(err)?;
    if tx.query_row("SELECT 1 FROM mobile_ops_applied WHERE id = ?1", [&op.id], |_| Ok(())).optional().map_err(err)?.is_some() {
        return Ok(Outcome::AlreadyApplied);
    }
    let Some(last_seen) =
        tx.query_row(&format!("SELECT last_seen_at FROM {table} WHERE id = ?1"), [id], |r| r.get::<_, Option<i64>>(0)).optional().map_err(err)?
    else {
        return Ok(Outcome::Rejected(gone));
    };
    // Answered on the phone before the reader answered again on the PC: the later answer stands.
    if !last_seen.is_some_and(|seen| at <= seen) {
        meet(&tx, id, recalled, at)?;
    }
    record_on(&tx, &op.id)?;
    tx.commit().map_err(err)?;
    Ok(Outcome::Applied(effects))
}

/// Remembers an operation as done with. Also one that can never apply, when it came by the inbox: the phone was told only
/// that it was queued, and keeps sending what follows the same way until a list names it.
pub(crate) fn record(store: &Store, id: &str) -> Result<(), String> {
    record_on(&store.conn(), id)
}

fn record_on(conn: &rusqlite::Connection, id: &str) -> Result<(), String> {
    let now = unix_now();
    conn.execute("INSERT OR IGNORE INTO mobile_ops_applied (id, applied_at) VALUES (?1, ?2)", params![id, now]).map_err(err)?;
    conn.execute("DELETE FROM mobile_ops_applied WHERE applied_at < ?1", [now - KEEP_APPLIED_SECS]).map_err(err)?;
    Ok(())
}

/// The phone's word for where a capture came from, kept only as far as it still holds: the
/// article or its blocks may have gone since (re-extracted, deleted), and the address may be anything.
fn stored_capture(store: &Store, c: &Capture) -> Result<Capture, String> {
    let exists = |sql: &str, values: &[&dyn rusqlite::ToSql]| store.conn().query_row(sql, values, |_| Ok(())).optional().map(|r| r.is_some()).map_err(err);
    let article_id = match c.article_id {
        Some(id) if exists("SELECT 1 FROM articles WHERE id = ?1", &[&id])? => Some(id),
        _ => None,
    };
    let block_id = match (c.block_id, article_id) {
        (Some(block), Some(article)) if exists("SELECT 1 FROM blocks WHERE id = ?1 AND article_id = ?2", &[&block, &article])? => Some(block),
        _ => None,
    };
    let url = c.url.clone().filter(|u| u.len() <= MAX_SOURCE_URL && normalize(u).is_ok());
    Ok(Capture { surface: c.surface.clone(), sentence: c.sentence.clone(), article_id, block_id, url, explanation: None })
}

fn applied_ops(store: &Store) -> Result<Vec<String>, String> {
    let conn = store.conn();
    let mut stmt = conn.prepare("SELECT id FROM mobile_ops_applied ORDER BY applied_at DESC LIMIT ?1").map_err(err)?;
    let ids = stmt.query_map([APPLIED_IN_INDEX], |r| r.get(0)).map_err(err)?.collect::<rusqlite::Result<Vec<String>>>().map_err(err)?;
    Ok(ids)
}

// ---- settings -------------------------------------------------------------------------------

/// Where the PC's server listens. Neither serves TLS: `Local` is for a tunnel in front
/// (Tailscale Serve, cloudflared) that provides it, `Lan` is plain HTTP on the local network.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, rename = "MobileServerMode")]
#[serde(rename_all = "snake_case")]
pub enum ServerMode {
    Off,
    Local,
    Lan,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MobileSettings {
    pub mode: ServerMode,
    pub port: u16,
    /// The address the phone opens, when a tunnel gives it one. Empty: this PC's own address.
    pub public_url: String,
    /// Whoever holds the phone's token may ask this PC's AI.
    pub ai: bool,
}

pub fn settings(store: &Store) -> Result<MobileSettings, String> {
    let mode = match store.setting(MODE).map_err(err)?.as_deref() {
        Some("local") => ServerMode::Local,
        Some("lan") => ServerMode::Lan,
        _ => ServerMode::Off,
    };
    let port = store.setting(PORT).map_err(err)?.and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT);
    let ai = store.setting(AI).map_err(err)?.is_some();
    Ok(MobileSettings { mode, port, public_url: store.setting(PUBLIC_URL).map_err(err)?.unwrap_or_default(), ai })
}

/// Well inside what a QR code holds together with the token.
pub const MAX_PUBLIC_URL: usize = 256;

/// The address as the phone uses it: `https://host` or `http://host:port`, without path or trailing slash.
pub(crate) fn clean_public_url(url: &str) -> Result<String, String> {
    let url = url.trim().trim_end_matches('/');
    if url.is_empty() {
        return Ok(String::new());
    }
    if url.len() > MAX_PUBLIC_URL {
        return Err(msg!("mobile.publicUrl"));
    }
    let parsed = url::Url::parse(url).map_err(|_| msg!("mobile.publicUrl"))?;
    let plain = parsed.path() == "/" && parsed.query().is_none() && parsed.fragment().is_none() && parsed.username().is_empty() && parsed.password().is_none();
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() || !plain {
        return Err(msg!("mobile.publicUrl"));
    }
    Ok(url.to_string())
}

pub fn save_settings(store: &Store, s: &MobileSettings) -> Result<(), String> {
    if s.port < MIN_PORT {
        // As text: the catalog would write a number as 1,024.
        return Err(msg!("mobile.port", min = MIN_PORT.to_string(), max = u16::MAX.to_string()));
    }
    // Not only would one of the two servers fail to start: Tailscale Serve, or any tunnel set up for the phone's
    // port, would carry other devices to the MCP server once that one held the port.
    if s.port == crate::mcp::PORT {
        return Err(msg!("mobile.portTaken", port = s.port.to_string()));
    }
    let public_url = clean_public_url(&s.public_url)?;
    let mode = match s.mode {
        ServerMode::Off => "off",
        ServerMode::Local => "local",
        ServerMode::Lan => "lan",
    };
    store.set_setting(MODE, Some(mode)).map_err(err)?;
    store.set_setting(PORT, Some(&s.port.to_string())).map_err(err)?;
    store.set_setting(AI, s.ai.then_some("1")).map_err(err)?;
    store.set_setting(PUBLIC_URL, Some(public_url.as_str()).filter(|u| !u.is_empty())).map_err(err)
}

/// Below this, Windows lets anyone bind but other software expects the ports for itself.
const MIN_PORT: u16 = 1024;

// ---- token ----------------------------------------------------------------------------------

/// The token, made on first use.
pub fn token(store: &Store) -> Result<String, String> {
    match store.setting(TOKEN).map_err(err)? {
        Some(t) => Ok(t),
        None => regenerate_token(store),
    }
}

/// A new token: whoever holds the old one can no longer read or send anything.
pub fn regenerate_token(store: &Store) -> Result<String, String> {
    let token = random_hex()?;
    store.set_setting(TOKEN, Some(&token)).map_err(err)?;
    Ok(token)
}

/// Whether a request's token is the current one. Read each time, so regenerating it holds for every
/// server on this library at once, a `lattice-cli serve` too. Comparing hashes gives a timing attack nothing to measure.
pub fn token_accepted(store: &Store, presented: &str) -> Result<bool, String> {
    Ok(store.setting(TOKEN).map_err(err)?.is_some_and(|t| sha256_hex(&t) == sha256_hex(presented)))
}

/// What the Worker checks against: only the token's hash leaves this PC. The Worker's page may
/// connect to `live_origin`, the one other place it reads from.
pub(crate) fn auth_document(store: &Store) -> Result<Vec<u8>, String> {
    let live_origin = live_url(store)?.and_then(|u| url::Url::parse(&u).ok()).map(|u| u.origin().ascii_serialization());
    serde_json::to_vec(&serde_json::json!({ "token_hash": sha256_hex(token(store)?), "live_origin": live_origin })).map_err(err)
}

/// The address a tunnel gives the PC's server, while it serves. A bare network address is left out:
/// it would change with the network, and a page on HTTPS could not reach plain HTTP anyway.
fn live_url(store: &Store) -> Result<Option<String>, String> {
    let s = settings(store)?;
    Ok((s.mode != ServerMode::Off && !s.public_url.is_empty()).then_some(s.public_url))
}

// ---- addresses ------------------------------------------------------------------------------

/// The address other devices reach this PC at: the one the route to the Internet leaves from.
/// Connecting a UDP socket sends nothing.
// shortcut: on a full-tunnel VPN this is the VPN's address, and without a default route there is none. The address
// the phone opens can be typed in the settings. Enumerating the interfaces, which needs a dependency, would remove this.
pub fn lan_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(8, 8, 8, 8), 53)).ok()?;
    socket.local_addr().ok().map(|a| a.ip())
}

/// What the phone opens, with the token and the library's id. `base` has no trailing slash.
pub fn phone_url(store: &Store, base: &str) -> Result<String, String> {
    let library = match store.setting(LIBRARY_ID).map_err(err)? {
        Some(id) => id,
        None => {
            let mut bytes = [0u8; 8];
            getrandom::fill(&mut bytes).map_err(err)?;
            let id = hex(&bytes);
            store.set_setting(LIBRARY_ID, Some(&id)).map_err(err)?;
            id
        }
    };
    Ok(format!("{base}/#t={}&l={library}", token(store)?))
}

/// `http://<ip>:<port>`, or nothing when `ip` is no address a phone can connect to.
pub fn base_of(ip: IpAddr, port: u16) -> Option<String> {
    (!ip.is_unspecified()).then(|| format!("http://{}", SocketAddr::new(ip, port)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store::open_in_memory().unwrap()
    }

    #[test]
    fn settings_default_to_off_and_keep_what_was_saved() {
        let s = store();
        assert_eq!(settings(&s).unwrap().mode, ServerMode::Off);
        assert_eq!(settings(&s).unwrap().port, DEFAULT_PORT);
        assert!(!settings(&s).unwrap().ai, "asking the PC's AI from the phone is the reader's to turn on");
        save_settings(&s, &MobileSettings { mode: ServerMode::Lan, port: 9000, public_url: " https://pc.example.ts.net/ ".into(), ai: true }).unwrap();
        let got = settings(&s).unwrap();
        assert_eq!((got.mode, got.port, got.public_url.as_str(), got.ai), (ServerMode::Lan, 9000, "https://pc.example.ts.net", true));
        save_settings(&s, &MobileSettings { mode: ServerMode::Off, port: 9000, public_url: String::new(), ai: false }).unwrap();
        assert_eq!(settings(&s).unwrap().public_url, "");
        assert!(!settings(&s).unwrap().ai);
    }

    #[test]
    fn a_bad_port_or_address_is_refused() {
        let s = store();
        let refused = |port, url: &str| save_settings(&s, &MobileSettings { mode: ServerMode::Lan, port, public_url: url.into(), ai: false }).is_err();
        assert!(refused(80, ""));
        assert!(refused(crate::mcp::PORT, ""), "the MCP server's: a tunnel to the phone's port would reach it");
        let local = MobileSettings { mode: ServerMode::Local, port: crate::mcp::PORT, public_url: String::new(), ai: false };
        assert!(save_settings(&s, &local).is_err(), "a tunnel reaches a port on localhost too");
        for url in ["ftp://pc", "pc.example", "https://pc/path", "https://user:pw@pc", "https://pc?x=1", "https://pc#t=1", "javascript:alert(1)"] {
            assert!(refused(8787, url), "{url}");
        }
        let kept = settings(&s).unwrap();
        assert_eq!((kept.mode, kept.port), (ServerMode::Off, DEFAULT_PORT), "a refused save stores none of it");
        assert!(!refused(8787, "http://192.168.0.2:8787"));
    }

    #[test]
    fn the_token_stays_until_regenerated_and_is_never_backed_up() {
        let s = store();
        let first = token(&s).unwrap();
        assert_eq!(first.len(), 64);
        assert_eq!(token(&s).unwrap(), first);
        let second = regenerate_token(&s).unwrap();
        assert_ne!(second, first);
        assert_eq!(token(&s).unwrap(), second);
        assert!(token_accepted(&s, &second).unwrap());
        assert!(!token_accepted(&s, &first).unwrap());
        assert!(TOKEN.starts_with(crate::store::SECRET_PREFIX));
    }

    #[test]
    fn no_token_is_accepted_before_one_exists() {
        assert!(!token_accepted(&store(), "").unwrap());
    }

    #[test]
    fn a_wildcard_address_is_never_offered_to_a_phone() {
        assert_eq!(base_of(Ipv4Addr::UNSPECIFIED.into(), 8787), None);
        assert_eq!(base_of(Ipv4Addr::new(192, 168, 0, 2).into(), 8787).as_deref(), Some("http://192.168.0.2:8787"));
    }

    #[test]
    fn a_library_keeps_its_id_through_a_new_token() {
        let s = store();
        let library = |url: &str| url.split("&l=").nth(1).unwrap().to_string();
        let first = phone_url(&s, "http://pc").unwrap();
        assert!(first.starts_with(&format!("http://pc/#t={}&l=", token(&s).unwrap())));
        regenerate_token(&s).unwrap();
        let second = phone_url(&s, "http://pc").unwrap();
        assert_ne!(first, second);
        assert_eq!(library(&first), library(&second));
        assert_ne!(library(&first), library(&phone_url(&store(), "http://pc").unwrap()));
    }

    #[test]
    fn an_address_too_long_for_a_qr_code_is_refused() {
        let s = store();
        let long = format!("https://{}.example", "x".repeat(MAX_PUBLIC_URL));
        assert!(save_settings(&s, &MobileSettings { mode: ServerMode::Lan, port: 8787, public_url: long, ai: false }).is_err());
    }

    #[test]
    fn documents_read_what_the_reader_reads() {
        let s = store();
        let (id, _) = s.upsert_pending("https://example.com/a", "https://example.com/a", "example.com").unwrap();
        let group = groups::create(&s, "Later").unwrap();
        groups::set_description(&s, group, "for the trip").unwrap();
        let index = index(&s).unwrap();
        assert_eq!(index.articles.iter().map(|a| a.id).collect::<Vec<_>>(), [id]);
        assert_eq!(index.groups.as_ref().unwrap()[0].description, None, "the page does not show descriptions");
        assert_eq!(index.groups.unwrap().iter().map(|g| (g.id, g.name.as_str())).collect::<Vec<_>>(), [(group, "Later")], "the filter names groups");
        assert!(index.generated_at > 0);
        let doc = article(&s, id).unwrap().unwrap();
        assert_eq!(doc.article.original_url, "https://example.com/a");
        assert!(article(&s, id + 1).unwrap().is_none());
        let json = serde_json::to_value(&doc).unwrap();
        assert!(json.get("jobs").is_none() && json.get("note").is_none());
    }

    fn op(id: &str, op: OpKind) -> MobileOp {
        MobileOp { id: id.into(), op }
    }

    fn saved_article(s: &Store) -> i64 {
        s.upsert_pending("https://example.com/a", "https://example.com/a", "example.com").unwrap().0
    }

    fn capture(article_id: Option<i64>, block_id: Option<i64>, url: Option<&str>) -> OpKind {
        OpKind::VocabAdd {
            capture: Capture { surface: "word".into(), sentence: "A word here.".into(), article_id, block_id, url: url.map(Into::into), explanation: None },
        }
    }

    #[test]
    fn operations_set_what_they_say() {
        let s = store();
        let id = saved_article(&s);
        let row = || s.article_row(id).unwrap().unwrap();
        assert_eq!(
            apply(&s, &op("a", OpKind::SetRead { article_id: id, read: true })).unwrap(),
            Outcome::Applied(Effects { article: Some(id), ..Effects::default() })
        );
        assert_eq!(row().read_status, "read");
        apply(&s, &op("b", OpKind::SetFavorite { article_id: id, favorite: true })).unwrap();
        assert!(row().favorite);
        assert_eq!(apply(&s, &op("c", capture(Some(id), None, None))).unwrap(), Outcome::Applied(Effects { vocab: true, ..Effects::default() }));
        assert_eq!(vocab::list(&s).unwrap().len(), 1);
    }

    #[test]
    fn an_operation_sent_again_does_not_undo_what_changed_since() {
        let s = store();
        let id = saved_article(&s);
        let read = op("same-id", OpKind::SetRead { article_id: id, read: true });
        apply(&s, &read).unwrap();
        s.set_read_status(id, false).unwrap();
        assert_eq!(apply(&s, &read).unwrap(), Outcome::AlreadyApplied);
        assert_eq!(s.article_row(id).unwrap().unwrap().read_status, "unread");
    }

    #[test]
    fn the_index_says_which_operations_it_reflects() {
        let s = store();
        let id = saved_article(&s);
        assert!(index(&s).unwrap().applied_ops.is_empty());
        apply(&s, &op("sent-1", OpKind::SetRead { article_id: id, read: true })).unwrap();
        assert_eq!(index(&s).unwrap().applied_ops, ["sent-1"]);
    }

    #[test]
    fn saving_a_url_queues_a_fetch_once() {
        let s = store();
        let url = "https://example.com/new";
        let Outcome::Applied(first) = apply(&s, &op("a", OpKind::SaveUrl { url: url.into() })).unwrap() else {
            panic!("applied");
        };
        assert!(first.fetch && first.article.is_some());
        apply(&s, &op("b", OpKind::SaveUrl { url: url.into() })).unwrap();
        assert_eq!(s.list_articles_sorted(&ArticleFilter::All, ArticleSort::SavedDesc).unwrap().len(), 1);
    }

    #[test]
    fn translating_queues_the_articles_translation_once() {
        let s = store();
        let id = saved_article(&s);
        assert_eq!(
            apply(&s, &op("a", OpKind::Translate { article_id: id })).unwrap(),
            Outcome::Applied(Effects { article: Some(id), llm: true, ..Effects::default() })
        );
        apply(&s, &op("b", OpKind::Translate { article_id: id })).unwrap();
        let queued: i64 = s
            .conn()
            .query_row("SELECT count(*) FROM processing_jobs WHERE type = ?1 AND article_id = ?2", params![translate::JOB_TYPE, id], |r| r.get(0))
            .unwrap();
        assert_eq!(queued, 1);
        assert!(matches!(apply(&s, &op("c", OpKind::Translate { article_id: id + 1 })).unwrap(), Outcome::Rejected(_)));
    }

    #[test]
    fn what_can_never_apply_is_rejected_and_not_recorded() {
        let s = store();
        let rejected = |o: Outcome| matches!(o, Outcome::Rejected(_));
        assert!(rejected(apply(&s, &op("a", OpKind::SaveUrl { url: "javascript:alert(1)".into() })).unwrap()));
        let not_in_sentence = OpKind::VocabAdd { capture: Capture { surface: "word".into(), sentence: "Nothing of the kind.".into(), ..Capture::default() } };
        assert!(rejected(apply(&s, &op("b", not_in_sentence)).unwrap()));
        for id in ["", "../inbox", "a b", "a/b", &"x".repeat(65)] {
            assert!(rejected(apply(&s, &op(id, OpKind::SetRead { article_id: 1, read: true })).unwrap()), "{id}");
        }
        assert!(index(&s).unwrap().applied_ops.is_empty());
    }

    #[test]
    fn a_word_keeps_what_still_holds_of_its_source() {
        let s = store();
        let id = saved_article(&s);
        let source = |o: OpKind| {
            let OpKind::VocabAdd { capture } = o else {
                panic!("a capture")
            };
            let c = stored_capture(&s, &capture).unwrap();
            (c.article_id, c.block_id, c.url)
        };
        assert_eq!(
            source(capture(Some(id), Some(999), Some("https://example.com/a"))),
            (Some(id), None, Some("https://example.com/a".into())),
            "the block is gone"
        );
        assert_eq!(source(capture(Some(id + 1), Some(999), None)), (None, None, None), "the article is gone");
        assert_eq!(source(capture(None, None, Some("javascript:alert(1)"))), (None, None, None), "not an address to link to");
        apply(&s, &op("gone", capture(Some(id + 1), Some(999), None))).unwrap();

        // A sticky's explanation comes only from the app.
        let OpKind::VocabAdd { capture: explained } = capture(Some(id), None, None) else {
            panic!("a capture")
        };
        let explained = Capture { explanation: Some("PHONE".into()), ..explained };
        assert_eq!(stored_capture(&s, &explained).unwrap().explanation, None);
        apply(&s, &op("explained", OpKind::VocabAdd { capture: explained })).unwrap();
        assert!(vocab::list(&s).unwrap().iter().flat_map(|e| &e.contexts).all(|c| c.explanation.is_none()));
    }

    #[test]
    fn old_records_are_forgotten() {
        let s = store();
        s.conn().execute("INSERT INTO mobile_ops_applied (id, applied_at) VALUES ('old', 0)", []).unwrap();
        let id = saved_article(&s);
        apply(&s, &op("new", OpKind::SetRead { article_id: id, read: true })).unwrap();
        assert_eq!(index(&s).unwrap().applied_ops, ["new"]);
    }

    #[test]
    fn operations_read_as_the_page_writes_them() {
        let read: MobileOp = serde_json::from_str(r#"{"id":"a","op":{"kind":"set_read","article_id":1,"read":true}}"#).unwrap();
        assert!(matches!(read.op, OpKind::SetRead { article_id: 1, read: true }));
        let word: MobileOp = serde_json::from_str(r#"{"id":"a","op":{"kind":"vocab_add","capture":{"surface":"w","sentence":"w"}}}"#).unwrap();
        assert!(matches!(word.op, OpKind::VocabAdd { .. }));
        assert!(serde_json::from_str::<MobileOp>(r#"{"id":"a","op":{"kind":"delete_everything"}}"#).is_err());
    }

    #[test]
    fn the_index_carries_site_pages_learning_and_summaries_but_not_the_archive() {
        let s = store();
        let kept = saved_article(&s);
        let (page, _) = s.upsert_pending_as("https://a.dev/book/ch1", "https://a.dev/book/ch1", "a.dev", ArticleKind::SitePage).unwrap();
        let (gone, _) = s.upsert_pending("https://example.com/old", "https://example.com/old", "example.com").unwrap();
        s.set_article_kind(gone, ArticleKind::Archived).unwrap();
        s.insert_summary(
            kept,
            "normal",
            "
- First line.
Second line.",
            None,
            "h",
            "p",
            None,
            "v",
        )
        .unwrap();
        let site = study_sites::create(&s, "Docs", "https://a.dev/", Default::default()).unwrap();
        let concept =
            concepts::create(&s, &concepts::ConceptInput { name: "Raft".into(), definition: "A consensus algorithm.".into(), ..Default::default() }).unwrap();
        apply(&s, &op("w", capture(Some(kept), None, None))).unwrap();
        s.conn().execute("UPDATE vocab_entries SET meaning = '語', state = 'ready'", []).unwrap();
        let i = index(&s).unwrap();
        let mut ids: Vec<i64> = i.articles.iter().map(|a| a.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, [kept, page]);
        assert_eq!(i.summaries.get(&kept).map(String::as_str), Some("First line."));
        s.insert_summary(gone, "normal", "Archived.", None, "h", "p", None, "v").unwrap();
        assert_eq!(index(&s).unwrap().summaries.keys().copied().collect::<Vec<_>>(), [kept], "an archived article's summary stays off the phone");
        assert_eq!(i.study_sites.iter().map(|x| x.id).collect::<Vec<_>>(), [site]);
        assert_eq!(i.concepts.iter().map(|c| (c.id, c.definition.as_str())).collect::<Vec<_>>(), [(concept, "A consensus algorithm.")]);
        assert_eq!(i.vocab.iter().map(|v| (v.headword.as_str(), v.meaning.as_str())).collect::<Vec<_>>(), [("word", "語")]);
        assert!(i.vocab[0].forms.contains(&"word".to_string()));
        s.conn().execute("UPDATE vocab_entries SET suspended = 1", []).unwrap();
        assert!(index(&s).unwrap().vocab.is_empty(), "only the words being learnt");
    }

    #[test]
    fn triage_and_encounters_apply_once() {
        let s = store();
        let id = saved_article(&s);
        let kind = |k| op("k", OpKind::SetKind { article_id: id, article_kind: k });
        assert_eq!(apply(&s, &kind(ArticleKind::Archived)).unwrap(), Outcome::Applied(Effects { article: Some(id), ..Effects::default() }));
        assert_eq!(s.article_row(id).unwrap().unwrap().kind, ArticleKind::Archived);
        s.set_article_kind(id, ArticleKind::Library).unwrap();
        assert_eq!(apply(&s, &kind(ArticleKind::Archived)).unwrap(), Outcome::AlreadyApplied);
        assert_eq!(s.article_row(id).unwrap().unwrap().kind, ArticleKind::Library, "sent again, it does not undo what changed since");
        assert!(matches!(apply(&s, &op("p", OpKind::SetKind { article_id: id, article_kind: ArticleKind::SitePage })).unwrap(), Outcome::Rejected(_)));
        assert!(matches!(apply(&s, &op("q", OpKind::SetKind { article_id: id + 1, article_kind: ArticleKind::Library })).unwrap(), Outcome::Rejected(_)));

        let concept = concepts::create(&s, &concepts::ConceptInput { name: "Raft".into(), ..Default::default() }).unwrap();
        let met = op("c", OpKind::ConceptEncounter { concept_id: concept, recalled: true, at: None });
        assert_eq!(apply(&s, &met).unwrap(), Outcome::Applied(Effects::default()));
        assert_eq!(apply(&s, &met).unwrap(), Outcome::AlreadyApplied);
        let c = concepts::get(&s, concept).unwrap();
        assert_eq!((c.encounters, c.last_seen_at.is_some()), (1, true));
        assert!(matches!(apply(&s, &op("c2", OpKind::ConceptEncounter { concept_id: concept + 1, recalled: true, at: None })).unwrap(), Outcome::Rejected(_)));

        apply(&s, &op("w", capture(Some(id), None, None))).unwrap();
        let entry = vocab::list(&s).unwrap()[0].id;
        let seen = op("v", OpKind::VocabEncounter { entry_id: entry, recalled: false, at: None });
        assert_eq!(apply(&s, &seen).unwrap(), Outcome::Applied(Effects { vocab: true, ..Effects::default() }));
        assert_eq!(apply(&s, &seen).unwrap(), Outcome::AlreadyApplied);
        assert_eq!(vocab::list(&s).unwrap()[0].encounters, 1);
        assert!(matches!(apply(&s, &op("v2", OpKind::VocabEncounter { entry_id: entry + 1, recalled: true, at: None })).unwrap(), Outcome::Rejected(_)));
        let applied: MobileOp =
            serde_json::from_str(r#"{"id":"a","op":{"kind":"set_kind","article_id":1,"article_kind":"library"}}"#).unwrap_or_else(|e| panic!("{e}"));
        assert!(matches!(applied.op, OpKind::SetKind { article_kind: ArticleKind::Library, .. }));
    }

    #[test]
    fn triage_never_moves_a_site_page_nor_into_the_inbox() {
        let s = store();
        let id = saved_article(&s);
        let (page, _) = s.upsert_pending_as("https://a.dev/book/ch1", "https://a.dev/book/ch1", "a.dev", ArticleKind::SitePage).unwrap();
        for (n, k) in [ArticleKind::Archived, ArticleKind::Library].into_iter().enumerate() {
            let o = op(&format!("p{n}"), OpKind::SetKind { article_id: page, article_kind: k });
            assert_eq!(apply(&s, &o).unwrap(), Outcome::Rejected(msg!("mobile.badOp")));
        }
        assert_eq!(s.article_row(page).unwrap().unwrap().kind, ArticleKind::SitePage);
        let inbox = op("i", OpKind::SetKind { article_id: id, article_kind: ArticleKind::FeedInbox });
        assert_eq!(apply(&s, &inbox).unwrap(), Outcome::Rejected(msg!("mobile.badOp")));
        assert_ne!(s.article_row(id).unwrap().unwrap().kind, ArticleKind::FeedInbox);
    }

    #[test]
    fn an_encounter_answered_on_the_phone_before_one_on_the_pc_does_not_replace_it() {
        let s = store();
        let concept = concepts::create(&s, &concepts::ConceptInput { name: "Raft".into(), ..Default::default() }).unwrap();
        let id = saved_article(&s);
        apply(&s, &op("w", capture(Some(id), None, None))).unwrap();
        let entry = vocab::list(&s).unwrap()[0].id;
        let pc = unix_now() - 100;
        concepts::record_encounter(&s, concept, true, pc).unwrap();
        vocab::record_encounter(&s, entry, true, pc).unwrap();
        let state = || {
            let c = concepts::get(&s, concept).unwrap();
            let v = &vocab::list(&s).unwrap()[0];
            ((c.last_seen_at, c.interval_days, c.encounters), (v.last_seen_at, v.interval_days, v.encounters))
        };
        let before = state();
        let old = [
            op("c-old", OpKind::ConceptEncounter { concept_id: concept, recalled: false, at: Some(pc - 3600) }),
            op("v-old", OpKind::VocabEncounter { entry_id: entry, recalled: false, at: Some(pc) }),
        ];
        for o in &old {
            assert!(matches!(apply(&s, o).unwrap(), Outcome::Applied(_)));
        }
        assert_eq!(state(), before, "the PC's later answer stands");
        assert_eq!(index(&s).unwrap().applied_ops.len(), 3, "recorded, so the phone stops sending them");

        let future = op("c-future", OpKind::ConceptEncounter { concept_id: concept, recalled: false, at: Some(i64::MAX) });
        apply(&s, &future).unwrap();
        let c = concepts::get(&s, concept).unwrap();
        assert!(c.last_seen_at.unwrap() <= unix_now(), "a clock ahead counts as now");
        assert_eq!((c.interval_days, c.encounters), (1, 2));

        let later = pc + 50;
        apply(&s, &op("v-new", OpKind::VocabEncounter { entry_id: entry, recalled: true, at: Some(later) })).unwrap();
        let v = &vocab::list(&s).unwrap()[0];
        assert_eq!((v.last_seen_at, v.interval_days, v.encounters), (Some(later), 7, 2));
        let sent: MobileOp = serde_json::from_str(r#"{"id":"a","op":{"kind":"concept_encounter","concept_id":1,"recalled":true}}"#).unwrap();
        assert!(matches!(sent.op, OpKind::ConceptEncounter { at: None, .. }), "queued before there was a time");
    }

    #[test]
    fn an_encounter_that_could_not_be_recorded_did_not_happen() {
        let s = store();
        let concept = concepts::create(&s, &concepts::ConceptInput { name: "Raft".into(), ..Default::default() }).unwrap();
        let id = saved_article(&s);
        apply(&s, &op("w", capture(Some(id), None, None))).unwrap();
        let entry = vocab::list(&s).unwrap()[0].id;
        let ops = [
            op("c", OpKind::ConceptEncounter { concept_id: concept, recalled: true, at: None }),
            op("v", OpKind::VocabEncounter { entry_id: entry, recalled: true, at: None }),
        ];
        s.conn().execute_batch("CREATE TEMP TRIGGER fail BEFORE INSERT ON mobile_ops_applied BEGIN SELECT RAISE(ABORT, 'crash'); END").unwrap();
        for o in &ops {
            assert!(apply(&s, o).is_err());
        }
        assert_eq!((concepts::get(&s, concept).unwrap().encounters, vocab::list(&s).unwrap()[0].encounters), (0, 0));
        s.conn().execute_batch("DROP TRIGGER fail").unwrap();
        for o in &ops {
            assert!(matches!(apply(&s, o).unwrap(), Outcome::Applied(_)));
        }
        assert_eq!(
            (concepts::get(&s, concept).unwrap().encounters, vocab::list(&s).unwrap()[0].encounters),
            (1, 1),
            "sent again after the failure, each moves on once"
        );
    }

    #[test]
    fn the_page_learns_the_pcs_address_only_while_a_tunnel_serves_it() {
        let s = store();
        let live = |mode, public_url: &str| {
            save_settings(&s, &MobileSettings { mode, port: 8787, public_url: public_url.into(), ai: false }).unwrap();
            (index(&s).unwrap().live_url, serde_json::from_slice::<serde_json::Value>(&auth_document(&s).unwrap()).unwrap()["live_origin"].clone())
        };
        assert_eq!(
            live(ServerMode::Local, "https://pc.example.ts.net"),
            (Some("https://pc.example.ts.net".into()), serde_json::json!("https://pc.example.ts.net"))
        );
        assert_eq!(live(ServerMode::Off, "https://pc.example.ts.net"), (None, serde_json::Value::Null));
        assert_eq!(live(ServerMode::Lan, ""), (None, serde_json::Value::Null));
    }

    #[test]
    fn only_the_tokens_hash_leaves_this_pc() {
        let s = store();
        let t = token(&s).unwrap();
        let auth = String::from_utf8(auth_document(&s).unwrap()).unwrap();
        assert!(!auth.contains(&t));
        assert!(auth.contains(&sha256_hex(&t)));
    }

    #[test]
    fn gzip_round_trips() {
        use std::io::Read;
        let mut out = String::new();
        flate2::read::GzDecoder::new(&gzip(b"hello").unwrap()[..]).read_to_string(&mut out).unwrap();
        assert_eq!(out, "hello");
    }
}
