//! Concepts (design-review §43): technical ideas the user has learned, in their own words: a definition, the names it
//! goes by (`aliases`), edge cases worth remembering and where they met it. Reviewed by encounter (`encounters.rs`):
//! a concept found again in a page (`find_in_text`) after its interval is shown once.

use rusqlite::{ErrorCode, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::encounters::next_interval;
use crate::msg;
use crate::store::Store;

pub const MAX_NAME_CHARS: usize = 100;
pub const MAX_ALIASES: usize = 20;
pub const MAX_TEXT_CHARS: usize = 8000;
pub const MAX_SOURCES: usize = 50;
pub const MAX_SOURCE_URL_CHARS: usize = 2000;
pub const MAX_SOURCE_TITLE_CHARS: usize = 300;

/// Where the user met or read up on the concept.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ConceptSourceRef {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub article_id: Option<i64>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub block_id: Option<i64>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub url: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct ConceptRow {
    pub id: i64,
    pub name: String,
    pub aliases: Vec<String>,
    pub definition: String,
    pub edge_cases: String,
    pub source_refs: Vec<ConceptSourceRef>,
    /// Unix seconds of the last encounter.
    pub last_seen_at: Option<i64>,
    pub interval_days: i64,
    pub encounters: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// A concept as the user writes it.
#[derive(Debug, Clone, Default, Deserialize, TS)]
#[ts(export)]
pub struct ConceptInput {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub definition: String,
    #[serde(default)]
    pub edge_cases: String,
    #[serde(default)]
    pub source_refs: Vec<ConceptSourceRef>,
}

/// A concept named in a text, by its name or an alias (`term`, as the concept spells it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct ConceptMatch {
    pub concept_id: i64,
    pub name: String,
    pub term: String,
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn name_of(name: &str) -> Result<String, String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err(msg!("concepts.emptyName"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(msg!("concepts.nameTooLong", max = MAX_NAME_CHARS));
    }
    Ok(name)
}

fn text_of(s: &str) -> Result<String, String> {
    let s = s.trim();
    if s.chars().count() > MAX_TEXT_CHARS {
        return Err(msg!("concepts.textTooLong", max = MAX_TEXT_CHARS));
    }
    Ok(s.to_string())
}

struct Clean {
    name: String,
    aliases: String,
    definition: String,
    edge_cases: String,
    source_refs: String,
}

/// Aliases are trimmed, and blank ones, the name and repeats (ignoring case) dropped.
fn clean(input: &ConceptInput) -> Result<Clean, String> {
    let name = name_of(&input.name)?;
    let mut aliases: Vec<String> = Vec::new();
    for a in &input.aliases {
        if a.trim().is_empty() {
            continue;
        }
        let a = name_of(a)?;
        if a.to_lowercase() != name.to_lowercase() && !aliases.iter().any(|x| x.to_lowercase() == a.to_lowercase()) {
            aliases.push(a);
        }
    }
    if aliases.len() > MAX_ALIASES {
        return Err(msg!("concepts.tooManyAliases", max = MAX_ALIASES));
    }
    if input.source_refs.len() > MAX_SOURCES {
        return Err(msg!("concepts.tooManySources", max = MAX_SOURCES));
    }
    let longer = |s: &Option<String>, max| s.as_deref().is_some_and(|s| s.chars().count() > max);
    if input.source_refs.iter().any(|r| longer(&r.url, MAX_SOURCE_URL_CHARS) || longer(&r.title, MAX_SOURCE_TITLE_CHARS)) {
        return Err(msg!("concepts.sourceTooLong", url = MAX_SOURCE_URL_CHARS, title = MAX_SOURCE_TITLE_CHARS));
    }
    Ok(Clean {
        name,
        aliases: json(&aliases),
        definition: text_of(&input.definition)?,
        edge_cases: text_of(&input.edge_cases)?,
        source_refs: json(&input.source_refs),
    })
}

/// Points the sources that name article `from` at `to`, when a fetch merges `from` into `to`. Block ids belong to `from`, so
/// they are dropped, and a source that would repeat one already naming `to` goes.
pub(crate) fn move_sources(c: &rusqlite::Connection, from: i64, to: i64) -> rusqlite::Result<()> {
    let rows = c
        .prepare("SELECT id, source_refs FROM concepts WHERE EXISTS (SELECT 1 FROM json_each(source_refs) WHERE json_extract(value, '$.article_id') = ?1)")?
        .query_map([from], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, refs) in rows {
        let refs: Vec<ConceptSourceRef> = serde_json::from_str(&refs).unwrap_or_default();
        let mut named = refs.iter().any(|r| r.article_id == Some(to));
        let moved = refs
            .into_iter()
            .filter_map(|mut r| {
                if r.article_id == Some(from) {
                    if named {
                        return None;
                    }
                    named = true;
                    r.article_id = Some(to);
                    r.block_id = None;
                }
                Some(r)
            })
            .collect::<Vec<_>>();
        c.execute("UPDATE concepts SET source_refs = ?2 WHERE id = ?1", params![id, json(&moved)])?;
    }
    Ok(())
}

fn json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).expect("plain values serialize")
}

fn taken(name: &str) -> impl Fn(rusqlite::Error) -> String + '_ {
    move |e| match e.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation) => msg!("concepts.exists", name = name),
        _ => err(e),
    }
}

const SELECT: &str =
    "SELECT id, name, aliases, definition, edge_cases, source_refs, last_seen_at, interval_days, encounters, created_at, updated_at FROM concepts";
const TOUCH: &str = "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')";

fn row(r: &rusqlite::Row) -> rusqlite::Result<ConceptRow> {
    let json = |i: usize| -> rusqlite::Result<String> { r.get(i) };
    Ok(ConceptRow {
        id: r.get(0)?,
        name: r.get(1)?,
        aliases: serde_json::from_str(&json(2)?).unwrap_or_default(),
        definition: r.get(3)?,
        edge_cases: r.get(4)?,
        source_refs: serde_json::from_str(&json(5)?).unwrap_or_default(),
        last_seen_at: r.get(6)?,
        interval_days: r.get(7)?,
        encounters: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
    })
}

/// By name, ignoring case.
pub fn list(store: &Store) -> Result<Vec<ConceptRow>, String> {
    let c = store.conn();
    let mut st = c.prepare(&format!("{SELECT} ORDER BY name COLLATE NOCASE")).map_err(err)?;
    st.query_map([], row).map_err(err)?.collect::<Result<_, _>>().map_err(err)
}

pub fn get(store: &Store, id: i64) -> Result<ConceptRow, String> {
    store.conn().query_row(&format!("{SELECT} WHERE id = ?1"), [id], row).optional().map_err(err)?.ok_or_else(|| msg!("concepts.notFound"))
}

pub fn create(store: &Store, input: &ConceptInput) -> Result<i64, String> {
    let v = clean(input)?;
    let c = store.conn();
    c.execute(
        "INSERT INTO concepts (name, aliases, definition, edge_cases, source_refs) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![v.name, v.aliases, v.definition, v.edge_cases, v.source_refs],
    )
    .map_err(taken(&v.name))?;
    Ok(c.last_insert_rowid())
}

/// Replaces what the user wrote; the review state stays.
pub fn update(store: &Store, id: i64, input: &ConceptInput) -> Result<(), String> {
    let v = clean(input)?;
    let n = store
        .conn()
        .execute(
            &format!("UPDATE concepts SET name = ?2, aliases = ?3, definition = ?4, edge_cases = ?5, source_refs = ?6, {TOUCH} WHERE id = ?1"),
            params![id, v.name, v.aliases, v.definition, v.edge_cases, v.source_refs],
        )
        .map_err(taken(&v.name))?;
    if n == 0 {
        return Err(msg!("concepts.notFound"));
    }
    Ok(())
}

/// `text` after the definition, a blank line between (a comprehension check's point, kept in one click).
pub fn append_note(store: &Store, id: i64, text: &str) -> Result<ConceptRow, String> {
    let text = text.trim();
    let concept = get(store, id)?;
    if text.is_empty() {
        return Ok(concept);
    }
    let was = concept.definition.trim_end();
    let definition = if was.is_empty() {
        text.to_string()
    } else {
        format!("{was}\n\n{text}")
    };
    let definition = text_of(&definition)?;
    store.conn().execute(&format!("UPDATE concepts SET definition = ?2, {TOUCH} WHERE id = ?1"), params![id, definition]).map_err(err)?;
    get(store, id)
}

pub fn delete(store: &Store, id: i64) -> Result<(), String> {
    store.conn().execute("DELETE FROM concepts WHERE id = ?1", [id]).map_err(err)?;
    Ok(())
}

/// The concept was met again at `now_unix`: recalled, its interval grows; not, it starts over.
pub fn record_encounter(store: &Store, id: i64, recalled: bool, now_unix: i64) -> Result<ConceptRow, String> {
    encounter_on(&store.conn(), id, recalled, now_unix)?;
    get(store, id)
}

/// `record_encounter` on a connection, to share a transaction.
pub(crate) fn encounter_on(c: &rusqlite::Connection, id: i64, recalled: bool, now_unix: i64) -> Result<(), String> {
    let interval: i64 = c
        .query_row("SELECT interval_days FROM concepts WHERE id = ?1", [id], |r| r.get(0))
        .optional()
        .map_err(err)?
        .ok_or_else(|| msg!("concepts.notFound"))?;
    c.execute(
        "UPDATE concepts SET last_seen_at = ?2, interval_days = ?3, encounters = encounters + 1 WHERE id = ?1",
        params![id, now_unix, next_interval(interval, recalled)],
    )
    .map_err(err)?;
    Ok(())
}

/// Where `term` stands alone in `lower` (already lowercased): an ASCII word must not run into letters, digits or `_`
/// on either side; other scripts (Japanese has no spaces) match anywhere.
pub(crate) fn find_term(lower: &str, term: &str) -> Option<usize> {
    if term.is_empty() {
        return None;
    }
    if !term.is_ascii() {
        return lower.find(term);
    }
    // Japanese runs straight into an English term (`RaftはWALを使う`), so only ASCII letters and digits extend a word.
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    lower.match_indices(term).map(|(i, _)| i).find(|&i| !word(lower[..i].chars().next_back()) && !word(lower[i + term.len()..].chars().next()))
}

/// The concepts named in `text`, each once, in the order they first appear.
pub fn find_in_text(concepts: &[ConceptRow], text: &str) -> Vec<ConceptMatch> {
    let lower = text.to_lowercase();
    let mut found: Vec<(usize, ConceptMatch)> = concepts
        .iter()
        .filter_map(|c| {
            std::iter::once(&c.name)
                .chain(&c.aliases)
                .filter_map(|t| find_term(&lower, &t.to_lowercase()).map(|at| (at, t)))
                .min_by_key(|(at, _)| *at)
                .map(|(at, t)| (at, ConceptMatch { concept_id: c.id, name: c.name.clone(), term: t.clone() }))
        })
        .collect();
    found.sort_by_key(|(at, m)| (*at, m.concept_id));
    found.into_iter().map(|(_, m)| m).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code<T: std::fmt::Debug>(r: Result<T, String>) -> String {
        serde_json::from_str::<serde_json::Value>(&r.unwrap_err()).unwrap()["code"].as_str().unwrap().to_string()
    }

    fn input(name: &str, aliases: &[&str]) -> ConceptInput {
        ConceptInput { name: name.into(), aliases: aliases.iter().map(|a| a.to_string()).collect(), ..Default::default() }
    }

    #[test]
    fn concepts_are_cleaned_and_unique_ignoring_case() {
        let s = Store::open_in_memory().unwrap();
        let mut i = input("  Write-ahead   log ", &["WAL", " wal ", "", "write-ahead log", "ログ先行書き込み"]);
        i.definition = "  Changes go to the log first. ".into();
        i.source_refs = vec![ConceptSourceRef { url: Some("https://a.dev/wal".into()), ..Default::default() }];
        let id = create(&s, &i).unwrap();
        let c = get(&s, id).unwrap();
        assert_eq!((c.name.as_str(), c.aliases.clone()), ("Write-ahead log", vec!["WAL".to_string(), "ログ先行書き込み".to_string()]));
        assert_eq!((c.definition.as_str(), c.source_refs[0].url.as_deref()), ("Changes go to the log first.", Some("https://a.dev/wal")));
        assert_eq!((c.interval_days, c.encounters, c.last_seen_at), (1, 0, None));

        assert_eq!(code(create(&s, &input("WRITE-AHEAD LOG", &[]))), "concepts.exists");
        assert_eq!(code(create(&s, &input(" ", &[]))), "concepts.emptyName");
        assert_eq!(code(create(&s, &input(&"x".repeat(MAX_NAME_CHARS + 1), &[]))), "concepts.nameTooLong");
        assert_eq!(code(create(&s, &input("A", &[&"x".repeat(MAX_NAME_CHARS + 1)]))), "concepts.nameTooLong");
        let many: Vec<String> = (0..=MAX_ALIASES).map(|n| format!("a{n}")).collect();
        assert_eq!(code(create(&s, &input("A", &many.iter().map(String::as_str).collect::<Vec<_>>()))), "concepts.tooManyAliases");
        let long = ConceptInput { edge_cases: "x".repeat(MAX_TEXT_CHARS + 1), ..input("A", &[]) };
        assert_eq!(code(create(&s, &long)), "concepts.textTooLong");
        let sources = ConceptInput { source_refs: vec![ConceptSourceRef::default(); MAX_SOURCES + 1], ..input("A", &[]) };
        assert_eq!(code(create(&s, &sources)), "concepts.tooManySources");
        let source = |url: usize, title: usize| ConceptSourceRef { url: Some("u".repeat(url)), title: Some("t".repeat(title)), ..Default::default() };
        let with = |r| ConceptInput { source_refs: vec![r], ..input("B", &[]) };
        assert_eq!(code(create(&s, &with(source(MAX_SOURCE_URL_CHARS + 1, 1)))), "concepts.sourceTooLong");
        assert_eq!(code(create(&s, &with(source(1, MAX_SOURCE_TITLE_CHARS + 1)))), "concepts.sourceTooLong");
        let b = create(&s, &with(source(MAX_SOURCE_URL_CHARS, MAX_SOURCE_TITLE_CHARS))).unwrap();
        delete(&s, b).unwrap();
        assert_eq!(list(&s).unwrap().len(), 1, "nothing refused was stored");
    }

    #[test]
    fn update_append_and_delete() {
        let s = Store::open_in_memory().unwrap();
        let a = create(&s, &input("Raft", &[])).unwrap();
        let b = create(&s, &input("Paxos", &[])).unwrap();
        record_encounter(&s, a, true, 100).unwrap();
        update(&s, a, &ConceptInput { definition: "Leader-based consensus.".into(), ..input("Raft", &["raft consensus"]) }).unwrap();
        let c = get(&s, a).unwrap();
        assert_eq!((c.aliases.len(), c.encounters, c.interval_days), (1, 1, 3), "the review state stays");
        assert_eq!(code(update(&s, b, &input("raft", &[]))), "concepts.exists");
        assert_eq!(code(update(&s, 999, &input("New", &[]))), "concepts.notFound");

        assert_eq!(append_note(&s, a, "  Terms fence stale leaders. ").unwrap().definition, "Leader-based consensus.\n\nTerms fence stale leaders.");
        assert_eq!(append_note(&s, a, " ").unwrap().definition, "Leader-based consensus.\n\nTerms fence stale leaders.");
        assert_eq!(append_note(&s, b, "first").unwrap().definition, "first");
        assert_eq!(code(append_note(&s, b, &"x".repeat(MAX_TEXT_CHARS))), "concepts.textTooLong");
        assert_eq!(code(append_note(&s, 999, "x")), "concepts.notFound");

        delete(&s, a).unwrap();
        delete(&s, a).unwrap();
        assert_eq!(code(get(&s, a)), "concepts.notFound");
        assert_eq!(list(&s).unwrap().iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["Paxos"]);
    }

    #[test]
    fn encounters_lengthen_the_interval_until_one_is_missed() {
        let s = Store::open_in_memory().unwrap();
        let id = create(&s, &input("MVCC", &[])).unwrap();
        let steps: Vec<i64> = (0..3).map(|n| record_encounter(&s, id, true, 1_000 + n).unwrap().interval_days).collect();
        assert_eq!(steps, [3, 7, 14]);
        let c = record_encounter(&s, id, false, 2_000).unwrap();
        assert_eq!((c.interval_days, c.encounters, c.last_seen_at), (1, 4, Some(2_000)));
        assert_eq!(code(record_encounter(&s, 999, true, 0)), "concepts.notFound");
    }

    #[test]
    fn concepts_are_found_by_name_or_alias_as_whole_words_once_each() {
        let s = Store::open_in_memory().unwrap();
        create(&s, &input("Write-ahead log", &["WAL", "ログ先行書き込み"])).unwrap();
        create(&s, &input("Raft", &[])).unwrap();
        create(&s, &input("C++", &[])).unwrap();
        create(&s, &input("B-tree", &["btree"])).unwrap();
        let all = list(&s).unwrap();
        let terms = |t: &str| find_in_text(&all, t).into_iter().map(|m| m.term).collect::<Vec<_>>();
        assert_eq!(terms("Raft keeps a wal; the WAL and raft again"), ["Raft", "WAL"], "case ignored, each once, in order");
        assert_eq!(terms("walrus aircraft draft_wal wal_x"), Vec::<String>::new(), "not inside other words");
        assert_eq!(terms("PostgreSQLはログ先行書き込みを使う"), ["ログ先行書き込み"], "Japanese matches inside a sentence");
        assert_eq!(terms("RaftはWALを使う"), ["Raft", "WAL"], "English terms next to Japanese");
        assert_eq!(terms("Drafting"), Vec::<String>::new());
        assert_eq!(terms("written in C++, indexed by a B-tree."), ["C++", "B-tree"]);
        assert_eq!(terms(""), Vec::<String>::new());
        let m = &find_in_text(&all, "a write-ahead log (WAL)")[0];
        assert_eq!((m.name.as_str(), m.term.as_str()), ("Write-ahead log", "Write-ahead log"), "the earliest of its terms");
    }
}
