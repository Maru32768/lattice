//! The user's own writing as one index (design-review §43): stickies, article notes, workbench pads and concepts, each a
//! `user_docs` row that the triggers of migration 56 keep in step with its source. This module reads it: full text
//! (`user_docs_fts`) and vectors (`user_doc_embeddings`, written by `embed::run_user_docs`).

use rusqlite::params;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::store::{FtsTerms, Store, fts_terms};

/// A hit's text is cut to this many characters: a long pad would fill an agent's result by itself.
const SNIPPET_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum UserDocKind {
    Sticky,
    ArticleNote,
    WorkbenchPad,
    Concept,
}

impl UserDocKind {
    pub const NOTES: &[UserDocKind] = &[Self::Sticky, Self::ArticleNote, Self::WorkbenchPad];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sticky => "sticky",
            Self::ArticleNote => "article_note",
            Self::WorkbenchPad => "workbench_pad",
            Self::Concept => "concept",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "sticky" => Self::Sticky,
            "article_note" => Self::ArticleNote,
            "workbench_pad" => Self::WorkbenchPad,
            _ => Self::Concept,
        }
    }
}

/// One of the user's documents as a search shows it.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct UserDoc {
    pub doc_id: i64,
    pub kind: UserDocKind,
    /// The sticky's, article's (for its note), workbench's or concept's id.
    pub entity_id: i64,
    pub article_id: Option<i64>,
    pub article_title: Option<String>,
    pub workbench_id: Option<i64>,
    /// The workbench's or concept's name; empty for stickies and notes, which go by their article.
    pub title: String,
    /// At most `SNIPPET_CHARS` characters.
    pub text: String,
    pub updated_at: String,
}

fn kinds_json(kinds: &[UserDocKind]) -> String {
    serde_json::to_string(&kinds.iter().map(|k| k.as_str()).collect::<Vec<_>>()).expect("strings serialize")
}

/// `kinds` and, when `articles` is given, only the documents on those articles (stickies and notes) and the pad of
/// `workbench`.
const SCOPE: &str = "d.kind IN (SELECT value FROM json_each(?{k}))
    AND (?{a} IS NULL OR d.article_id IN (SELECT value FROM json_each(?{a})) OR d.workbench_id = ?{w})";

fn scope(k: usize) -> String {
    SCOPE.replace("{k}", &k.to_string()).replace("{a}", &(k + 1).to_string()).replace("{w}", &(k + 2).to_string())
}

/// Which documents a search looks through: all of `kinds`, or with `articles` only those on them and `workbench`'s pad.
#[derive(Debug, Clone, Copy)]
pub struct DocScope<'a> {
    pub kinds: &'a [UserDocKind],
    pub articles: Option<&'a [i64]>,
    pub workbench: Option<i64>,
}

impl DocScope<'_> {
    fn params(&self) -> [Option<String>; 2] {
        [Some(kinds_json(self.kinds)), self.articles.map(|a| serde_json::to_string(a).expect("ids serialize"))]
    }
}

/// Document ids ranked by full text, best first.
pub fn lexical(store: &Store, query: &str, within: DocScope, limit: usize) -> rusqlite::Result<Vec<i64>> {
    let Some(FtsTerms { args, conds, rank }) = fts_terms(query) else {
        return Ok(Vec::new());
    };
    let k = args.len() + 1;
    let sql = format!(
        "SELECT d.id FROM user_docs_fts JOIN user_docs d ON d.id = user_docs_fts.rowid WHERE {} AND {} ORDER BY {} * 1.0, d.id DESC LIMIT {limit}",
        conds.join(" AND ").replace("{t}", "user_docs_fts"),
        scope(k),
        rank.replace("{t}", "user_docs_fts"),
    );
    let c = store.read_conn();
    let mut st = c.prepare(&sql)?;
    let params = args.into_iter().map(Some).chain(within.params()).map(rusqlite::types::Value::from).chain([within.workbench.into()]);
    st.query_map(rusqlite::params_from_iter(params), |r| r.get(0))?.collect()
}

/// Calls `f` with each stored vector of `model` within `within`, with its document's article.
pub fn scan_embeddings(store: &Store, model: &str, within: DocScope, mut f: impl FnMut(i64, Option<i64>, &[f32])) -> rusqlite::Result<()> {
    // shortcut: one read of every vector, fine while the user's own writing stays in the thousands; chunk it as
    // `Store::scan_embeddings` does if it grows past that.
    let rows: Vec<(i64, Option<i64>, Vec<u8>)> = {
        let c = store.read_conn();
        let mut st = c.prepare(&format!(
            "SELECT d.id, d.article_id, e.vector FROM user_doc_embeddings e JOIN user_docs d ON d.id = e.doc_id
             WHERE e.model = ?1 AND e.source_hash = d.text_hash AND {}",
            scope(2)
        ))?;
        let [kinds, articles] = within.params();
        st.query_map(params![model, kinds, articles, within.workbench], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?
    };
    let mut buf = Vec::new();
    for (id, article, blob) in rows {
        buf.clear();
        buf.extend(blob.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)));
        f(id, article, &buf);
    }
    Ok(())
}

/// The documents of `ids`, in that order.
pub fn get(store: &Store, ids: &[i64]) -> rusqlite::Result<Vec<UserDoc>> {
    let c = store.read_conn();
    let mut st = c.prepare(
        "SELECT d.id, d.kind, d.entity_id, d.article_id, coalesce(a.title, a.original_url), d.workbench_id, d.title, d.text, d.updated_at
         FROM user_docs d LEFT JOIN articles a ON a.id = d.article_id WHERE d.id IN (SELECT value FROM json_each(?1))",
    )?;
    let mut docs: Vec<UserDoc> = st
        .query_map([serde_json::to_string(ids).expect("ids serialize")], |r| {
            let text: String = r.get(7)?;
            let text = match text.char_indices().nth(SNIPPET_CHARS) {
                Some((at, _)) => format!("{}…", &text[..at]),
                None => text,
            };
            Ok(UserDoc {
                doc_id: r.get(0)?,
                kind: UserDocKind::parse(&r.get::<_, String>(1)?),
                entity_id: r.get(2)?,
                article_id: r.get(3)?,
                article_title: r.get(4)?,
                workbench_id: r.get(5)?,
                title: r.get(6)?,
                text,
                updated_at: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    docs.sort_by_key(|d| ids.iter().position(|&id| id == d.doc_id));
    Ok(docs)
}

/// A document whose text has no current vector for the embedding model.
pub struct Unembedded {
    pub id: i64,
    pub text_hash: String,
    pub text: String,
}

pub fn unembedded(store: &Store, model: &str, limit: usize) -> rusqlite::Result<Vec<Unembedded>> {
    let c = store.read_conn();
    let mut st = c.prepare(
        "SELECT d.id, d.text_hash, d.text FROM user_docs d
         WHERE NOT EXISTS (SELECT 1 FROM user_doc_embeddings e WHERE e.doc_id = d.id AND e.model = ?1 AND e.source_hash = d.text_hash)
         ORDER BY d.id LIMIT ?2",
    )?;
    st.query_map(params![model, limit as i64], |r| Ok(Unembedded { id: r.get(0)?, text_hash: r.get(1)?, text: r.get(2)? }))?.collect()
}

pub fn upsert_embeddings(store: &Store, model: &str, items: &[(&Unembedded, &[f32])]) -> rusqlite::Result<()> {
    let mut c = store.conn();
    let tx = c.transaction()?;
    {
        let mut ins = tx.prepare("INSERT OR REPLACE INTO user_doc_embeddings (doc_id, model, vector, source_hash) VALUES (?1, ?2, ?3, ?4)")?;
        for (doc, v) in items {
            let blob: Vec<u8> = v.iter().flat_map(|f| f.to_le_bytes()).collect();
            ins.execute(params![doc.id, model, blob, doc.text_hash])?;
        }
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::{self, ConceptInput};
    use crate::workbenches;

    fn docs(s: &Store) -> Vec<(String, i64, Option<i64>, String, String)> {
        let c = s.conn();
        let mut st = c.prepare("SELECT kind, entity_id, article_id, title, text FROM user_docs ORDER BY kind, entity_id").unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).unwrap().map(Result::unwrap).collect()
    }

    fn article(s: &Store, url: &str) -> i64 {
        s.upsert_pending(url, url, "example.com").unwrap().0
    }

    #[test]
    fn every_kind_of_writing_is_indexed_as_it_changes_and_leaves_when_it_is_gone() {
        let s = Store::open_in_memory().unwrap();
        let a = article(&s, "https://example.com/a");
        s.set_note(a, "MVCC keeps old row versions", 0).unwrap();
        let sticky: i64 = {
            let c = s.conn();
            c.execute("INSERT INTO stickies (article_id, kind, quote) VALUES (?1, 'question', 'the heap')", [a]).unwrap();
            let id = c.last_insert_rowid();
            c.execute(
                "INSERT INTO sticky_messages (sticky_id, question, answer, citations, prompt_version) VALUES (?1, 'why?', 'visibility', '[]', 'v')",
                [id],
            )
            .unwrap();
            id
        };
        let w = workbenches::create(&s, "Databases").unwrap();
        workbenches::append_pad(&s, w, "Read the vacuum chapter").unwrap();
        let concept =
            concepts::create(&s, &ConceptInput { name: "MVCC".into(), aliases: vec!["多版型".into()], definition: "Snapshots.".into(), ..Default::default() })
                .unwrap();
        assert_eq!(
            docs(&s),
            vec![
                ("article_note".into(), a, Some(a), "".into(), "MVCC keeps old row versions".into()),
                ("concept".into(), concept, None, "MVCC".into(), "MVCC\n多版型\nSnapshots.".into()),
                ("sticky".into(), sticky, Some(a), "".into(), "the heap\n\nwhy?\nvisibility".into()),
                ("workbench_pad".into(), w, None, "Databases".into(), "Read the vacuum chapter".into()),
            ]
        );
        assert_eq!(lexical(&s, "vacuum", DocScope { kinds: &[UserDocKind::WorkbenchPad], articles: None, workbench: None }, 10).unwrap().len(), 1);
        assert_eq!(lexical(&s, "visibility", DocScope { kinds: UserDocKind::NOTES, articles: Some(&[a]), workbench: None }, 10).unwrap().len(), 1);
        assert!(
            lexical(&s, "visibility", DocScope { kinds: UserDocKind::NOTES, articles: Some(&[a + 1]), workbench: None }, 10).unwrap().is_empty(),
            "another article's"
        );
        assert_eq!(
            lexical(&s, "多版", DocScope { kinds: &[UserDocKind::Concept], articles: None, workbench: None }, 10).unwrap().len(),
            1,
            "a short term by LIKE"
        );
        let job: String = s.conn().query_row("SELECT status FROM processing_jobs WHERE type = 'embed_notes'", [], |r| r.get(0)).unwrap();
        assert_eq!(job, "pending", "writing queues the embed job");

        // A changed text keeps its document and its id; a blank or deleted source takes it away.
        let before = docs(&s).len();
        workbenches::rename(&s, w, "DB internals").unwrap();
        assert!(docs(&s).iter().any(|d| d.3 == "DB internals"));
        s.set_note(a, "  ", 1).unwrap();
        concepts::delete(&s, concept).unwrap();
        s.conn().execute("DELETE FROM sticky_messages", []).unwrap();
        assert_eq!(docs(&s).iter().find(|d| d.0 == "sticky").unwrap().4, "the heap", "the passage stays without its answers");
        assert_eq!(docs(&s).len(), before - 2);
        assert!(
            lexical(&s, "MVCC", DocScope { kinds: &[UserDocKind::Concept, UserDocKind::ArticleNote], articles: None, workbench: None }, 10).unwrap().is_empty(),
            "the FTS index follows"
        );
        s.delete_article(a).unwrap();
        workbenches::delete(&s, w).unwrap();
        assert!(docs(&s).is_empty());
    }

    #[test]
    fn the_migration_indexes_what_the_library_already_has() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let at = crate::store::MIGRATIONS.iter().position(|m| m.contains("CREATE TABLE user_docs")).unwrap();
        for sql in &crate::store::MIGRATIONS[..at] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", at as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO concepts (name, definition) VALUES ('Raft', 'Consensus by a leader');
             UPDATE workbenches SET pad_body = 'scratch thoughts' WHERE is_scratch;",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let kinds: Vec<String> = docs(&s).into_iter().map(|d| d.0).collect();
        assert_eq!(kinds, ["concept", "workbench_pad"]);
        assert_eq!(unembedded(&s, "m", 10).unwrap().len(), 2);
    }
}
