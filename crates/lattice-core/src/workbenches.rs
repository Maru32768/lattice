//! Workbenches (design-review §43): named desks for a theme the user studies, each remembering its articles, its
//! tabs and split layout (`layout_json`, opaque here: the UI owns its shape) and one pad of notes across them. The
//! scratch desk is always there, for everyday reading, and cannot be renamed or deleted. `groups.rs` shows the named
//! ones under their old name.

use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use serde::Serialize;
use ts_rs::TS;

use crate::msg;
use crate::store::Store;

pub const MAX_NAME_CHARS: usize = 100;
/// The description goes into chat prompts and the importance judge.
pub const MAX_DESCRIPTION_CHARS: usize = 2000;
pub const MAX_LAYOUT_BYTES: usize = 256 * 1024;
pub const MAX_PAD_CHARS: usize = 100_000;

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct WorkbenchRow {
    pub id: i64,
    pub name: String,
    pub color: Option<String>,
    pub description: Option<String>,
    pub is_scratch: bool,
    /// The UI's tabs and panes as it saved them.
    pub layout_json: Option<String>,
    pub pad_body: String,
    pub pad_revision: i64,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
    /// Articles on the desk.
    pub count: i64,
}

/// A workbench's pad as stored; `revision` grows with every save.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Pad {
    pub workbench_id: i64,
    pub body: String,
    pub revision: i64,
}

/// What [`set_pad`] did with a pad written from a revision (`store::NoteSave`'s pattern).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum PadSave {
    Saved(Pad),
    /// Another save landed since that revision: the pad as it stands, left as it was.
    Newer(Pad),
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn clean(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(msg!("workbenches.emptyName"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(msg!("workbenches.nameTooLong", max = MAX_NAME_CHARS));
    }
    Ok(name)
}

fn taken(name: &str) -> impl Fn(rusqlite::Error) -> String + '_ {
    move |e| match e.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation) => msg!("workbenches.exists", name = name),
        _ => err(e),
    }
}

const SELECT: &str = "SELECT w.id, w.name, w.color, w.description, w.is_scratch, w.layout_json, w.pad_body, w.pad_revision, w.position,
    w.created_at, w.updated_at, (SELECT count(*) FROM workbench_articles x WHERE x.workbench_id = w.id) FROM workbenches w";

fn row(r: &rusqlite::Row) -> rusqlite::Result<WorkbenchRow> {
    Ok(WorkbenchRow {
        id: r.get(0)?,
        name: r.get(1)?,
        color: r.get(2)?,
        description: r.get(3)?,
        is_scratch: r.get(4)?,
        layout_json: r.get(5)?,
        pad_body: r.get(6)?,
        pad_revision: r.get(7)?,
        position: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        count: r.get(11)?,
    })
}

/// The scratch desk first, then the user's order.
pub fn list(store: &Store) -> Result<Vec<WorkbenchRow>, String> {
    let c = store.read_conn();
    let mut st = c.prepare(&format!("{SELECT} ORDER BY w.is_scratch DESC, w.position, w.name COLLATE NOCASE")).map_err(err)?;
    st.query_map([], row).map_err(err)?.collect::<Result<_, _>>().map_err(err)
}

pub fn get(store: &Store, id: i64) -> Result<WorkbenchRow, String> {
    store.read_conn().query_row(&format!("{SELECT} WHERE w.id = ?1"), [id], row).optional().map_err(err)?.ok_or_else(|| msg!("workbenches.notFound"))
}

pub fn scratch(store: &Store) -> Result<WorkbenchRow, String> {
    store.read_conn().query_row(&format!("{SELECT} WHERE w.is_scratch"), [], row).optional().map_err(err)?.ok_or_else(|| msg!("workbenches.notFound"))
}

/// Last in the order.
pub fn create(store: &Store, name: &str) -> Result<i64, String> {
    let name = clean(name)?;
    let c = store.conn();
    c.execute("INSERT INTO workbenches (name, position) VALUES (?1, (SELECT coalesce(max(position), -1) + 1 FROM workbenches))", [name])
        .map_err(taken(name))?;
    Ok(c.last_insert_rowid())
}

/// Refuses the scratch desk and an unknown id.
fn named(c: &Connection, id: i64) -> Result<(), String> {
    match c.query_row("SELECT is_scratch FROM workbenches WHERE id = ?1", [id], |r| r.get::<_, bool>(0)).optional().map_err(err)? {
        None => Err(msg!("workbenches.notFound")),
        Some(true) => Err(msg!("workbenches.scratchFixed")),
        Some(false) => Ok(()),
    }
}

fn exists(c: &Connection, id: i64) -> Result<(), String> {
    if c.prepare_cached("SELECT 1 FROM workbenches WHERE id = ?1").map_err(err)?.exists([id]).map_err(err)? {
        Ok(())
    } else {
        Err(msg!("workbenches.notFound"))
    }
}

const TOUCH: &str = "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')";

pub fn rename(store: &Store, id: i64, name: &str) -> Result<(), String> {
    let name = clean(name)?;
    let c = store.conn();
    named(&c, id)?;
    c.execute(&format!("UPDATE workbenches SET name = ?2, {TOUCH} WHERE id = ?1"), params![id, name]).map_err(taken(name))?;
    Ok(())
}

/// A blank description removes it. The scratch desk can have one too.
pub fn set_description(store: &Store, id: i64, description: &str) -> Result<(), String> {
    let description = Some(description.trim()).filter(|d| !d.is_empty());
    if description.is_some_and(|d| d.chars().count() > MAX_DESCRIPTION_CHARS) {
        return Err(msg!("workbenches.descriptionTooLong", max = MAX_DESCRIPTION_CHARS));
    }
    let c = store.conn();
    exists(&c, id)?;
    c.execute(&format!("UPDATE workbenches SET description = ?2, {TOUCH} WHERE id = ?1"), params![id, description]).map_err(err)?;
    Ok(())
}

/// `None` forgets the layout. Any JSON is kept as given.
pub fn set_layout(store: &Store, id: i64, layout: Option<&str>) -> Result<(), String> {
    if let Some(l) = layout
        && (l.len() > MAX_LAYOUT_BYTES || serde_json::from_str::<serde_json::Value>(l).is_err())
    {
        return Err(msg!("workbenches.badLayout"));
    }
    let c = store.conn();
    exists(&c, id)?;
    c.execute(&format!("UPDATE workbenches SET layout_json = ?2, {TOUCH} WHERE id = ?1"), params![id, layout]).map_err(err)?;
    Ok(())
}

fn pad_in(c: &Connection, id: i64) -> Result<Pad, String> {
    c.query_row("SELECT pad_body, pad_revision FROM workbenches WHERE id = ?1", [id], |r| Ok(Pad { workbench_id: id, body: r.get(0)?, revision: r.get(1)? }))
        .optional()
        .map_err(err)?
        .ok_or_else(|| msg!("workbenches.notFound"))
}

fn write_pad(c: &Connection, id: i64, body: &str, revision: i64) -> Result<Pad, String> {
    let body = if body.trim().is_empty() {
        ""
    } else {
        body
    };
    if body.chars().count() > MAX_PAD_CHARS {
        return Err(msg!("workbenches.padTooLong", max = MAX_PAD_CHARS));
    }
    c.execute(&format!("UPDATE workbenches SET pad_body = ?2, pad_revision = ?3, {TOUCH} WHERE id = ?1"), params![id, body, revision]).map_err(err)?;
    Ok(Pad { workbench_id: id, body: body.into(), revision })
}

/// Saves the pad written from `revision`, unless another save landed since. A blank pad is stored as "".
pub fn set_pad(store: &Store, id: i64, body: &str, revision: i64) -> Result<PadSave, String> {
    let mut c = store.conn();
    let tx = c.transaction().map_err(err)?;
    let stored = pad_in(&tx, id)?;
    if stored.revision != revision {
        return Ok(PadSave::Newer(stored));
    }
    let saved = write_pad(&tx, id, body, revision + 1)?;
    tx.commit().map_err(err)?;
    Ok(PadSave::Saved(saved))
}

/// `text` after the pad as stored, a blank line between. Blank `text` leaves the pad as it is.
pub fn append_pad(store: &Store, id: i64, text: &str) -> Result<Pad, String> {
    let mut c = store.conn();
    let tx = c.transaction().map_err(err)?;
    let stored = pad_in(&tx, id)?;
    if text.trim().is_empty() {
        return Ok(stored);
    }
    let was = stored.body.trim_end();
    let body = if was.is_empty() {
        text.to_string()
    } else {
        format!("{was}\n\n{text}")
    };
    let pad = write_pad(&tx, id, &body, stored.revision + 1)?;
    tx.commit().map_err(err)?;
    Ok(pad)
}

/// Deletes the desk; its articles stay in the library.
pub fn delete(store: &Store, id: i64) -> Result<(), String> {
    let c = store.conn();
    named(&c, id)?;
    c.execute("DELETE FROM workbenches WHERE id = ?1", [id]).map_err(err)?;
    Ok(())
}

/// Puts the articles on the desk; ones already on it, or no longer in the library, are skipped.
pub fn add(store: &Store, id: i64, articles: &[i64]) -> Result<(), String> {
    let mut c = store.conn();
    let tx = c.transaction().map_err(err)?;
    exists(&tx, id)?;
    {
        let mut st =
            tx.prepare("INSERT OR IGNORE INTO workbench_articles (workbench_id, article_id) SELECT ?1, id FROM articles WHERE id = ?2").map_err(err)?;
        for a in articles {
            st.execute(params![id, a]).map_err(err)?;
        }
    }
    tx.commit().map_err(err)
}

pub fn remove(store: &Store, id: i64, articles: &[i64]) -> Result<(), String> {
    let mut c = store.conn();
    let tx = c.transaction().map_err(err)?;
    exists(&tx, id)?;
    {
        let mut st = tx.prepare("DELETE FROM workbench_articles WHERE workbench_id = ?1 AND article_id = ?2").map_err(err)?;
        for a in articles {
            st.execute(params![id, a]).map_err(err)?;
        }
    }
    tx.commit().map_err(err)
}

/// The named desks with something on them, for the importance judge: the themes the user is working on.
pub fn active_topics(store: &Store) -> Result<Vec<(String, Option<String>)>, String> {
    let c = store.read_conn();
    let mut st = c
        .prepare("SELECT name, description FROM workbenches w WHERE NOT is_scratch AND EXISTS (SELECT 1 FROM workbench_articles WHERE workbench_id = w.id) ORDER BY position, name COLLATE NOCASE")
        .map_err(err)?;
    st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::ArticleFilter;

    fn library(n: usize) -> Store {
        let s = Store::open_in_memory().unwrap();
        for i in 1..=n {
            let u = format!("https://a.dev/{i}");
            s.upsert_pending(&u, &u, "a.dev").unwrap();
        }
        s
    }

    fn code<T: std::fmt::Debug>(r: Result<T, String>) -> String {
        serde_json::from_str::<serde_json::Value>(&r.unwrap_err()).unwrap()["code"].as_str().unwrap().to_string()
    }

    #[test]
    fn a_new_library_has_the_scratch_desk_and_it_stays() {
        let s = library(1);
        let all = list(&s).unwrap();
        assert_eq!(all.len(), 1);
        let desk = scratch(&s).unwrap();
        assert!(desk.is_scratch && desk.name == "Scratch" && desk.pad_body.is_empty() && desk.pad_revision == 1);
        assert_eq!(code(rename(&s, desk.id, "Mine")), "workbenches.scratchFixed");
        assert_eq!(code(delete(&s, desk.id)), "workbenches.scratchFixed");
        add(&s, desk.id, &[1]).unwrap();
        set_description(&s, desk.id, "everyday").unwrap();
        assert_eq!(get(&s, desk.id).unwrap().count, 1);
        assert!(s.conn().execute("INSERT INTO workbenches (name, is_scratch) VALUES ('Another', 1)", []).is_err(), "one scratch desk");
        assert_eq!(s.article_row(1).unwrap().unwrap().groups, Vec::<i64>::new(), "the scratch desk is not a group");
    }

    #[test]
    fn names_are_trimmed_unique_ignoring_case_and_new_desks_go_last() {
        let s = library(0);
        let a = create(&s, " Databases ").unwrap();
        let b = create(&s, "Rust").unwrap();
        assert_eq!(code(create(&s, "rust")), "workbenches.exists");
        assert_eq!(code(create(&s, "scratch")), "workbenches.exists");
        assert_eq!(code(create(&s, " ")), "workbenches.emptyName");
        assert_eq!(code(create(&s, &"x".repeat(MAX_NAME_CHARS + 1))), "workbenches.nameTooLong");
        create(&s, &"x".repeat(MAX_NAME_CHARS)).unwrap();
        assert_eq!(code(rename(&s, b, "DATABASES")), "workbenches.exists");
        assert_eq!(code(rename(&s, 999, "x")), "workbenches.notFound");
        rename(&s, a, "DB").unwrap();
        let names = list(&s).unwrap().into_iter().map(|w| (w.name, w.position)).collect::<Vec<_>>();
        assert_eq!(names[..3], [("Scratch".to_string(), -1), ("DB".to_string(), 0), ("Rust".to_string(), 1)]);
    }

    #[test]
    fn membership_filters_lists_and_deleting_keeps_the_articles() {
        let s = library(3);
        let w = create(&s, "WAL").unwrap();
        add(&s, w, &[1, 3, 3, 99]).unwrap();
        assert_eq!(s.list_articles(&ArticleFilter::Group { id: w }).unwrap().iter().map(|a| a.id).collect::<Vec<_>>(), [3, 1]);
        assert_eq!(s.article_row(1).unwrap().unwrap().groups, [w]);
        remove(&s, w, &[1, 2]).unwrap();
        assert_eq!(get(&s, w).unwrap().count, 1);
        assert_eq!(code(add(&s, 999, &[1])), "workbenches.notFound");
        assert_eq!(code(remove(&s, 999, &[1])), "workbenches.notFound");
        delete(&s, w).unwrap();
        assert_eq!(s.list_articles(&ArticleFilter::All).unwrap().len(), 3);
        assert_eq!(code(delete(&s, w)), "workbenches.notFound");
    }

    #[test]
    fn the_pad_saves_only_from_its_current_revision() {
        let s = library(0);
        let w = create(&s, "Pad").unwrap();
        let PadSave::Saved(p) = set_pad(&s, w, "first", 1).unwrap() else {
            panic!("saved")
        };
        assert_eq!(p, Pad { workbench_id: w, body: "first".into(), revision: 2 });
        assert_eq!(set_pad(&s, w, "stale", 1).unwrap(), PadSave::Newer(p.clone()), "a copy from before is behind");
        assert_eq!(append_pad(&s, w, "more").unwrap(), Pad { workbench_id: w, body: "first\n\nmore".into(), revision: 3 });
        let PadSave::Saved(p) = set_pad(&s, w, " \n", 3).unwrap() else {
            panic!("saved")
        };
        assert_eq!((p.body.as_str(), p.revision), ("", 4));
        assert_eq!(append_pad(&s, w, "only").unwrap().body, "only");
        assert_eq!(
            append_pad(
                &s, w, " 
 "
            )
            .unwrap(),
            Pad { workbench_id: w, body: "only".into(), revision: 5 },
            "a blank append is no save"
        );
        let full = "あ".repeat(MAX_PAD_CHARS);
        let PadSave::Saved(p) = set_pad(&s, w, &full, 5).unwrap() else {
            panic!("saved")
        };
        assert_eq!(code(set_pad(&s, w, &format!("{full}x"), p.revision)), "workbenches.padTooLong");
        assert_eq!(code(append_pad(&s, w, "x")), "workbenches.padTooLong");
        assert_eq!(get(&s, w).unwrap().pad_revision, p.revision, "nothing refused was stored");
        assert_eq!(code(set_pad(&s, 999, "x", 1)), "workbenches.notFound");
        assert_eq!(code(append_pad(&s, 999, "x")), "workbenches.notFound");
    }

    #[test]
    fn layouts_must_be_json_and_descriptions_bounded() {
        let s = library(0);
        let w = create(&s, "L").unwrap();
        set_layout(&s, w, Some(r#"{"tabs":[1,2]}"#)).unwrap();
        assert_eq!(get(&s, w).unwrap().layout_json.as_deref(), Some(r#"{"tabs":[1,2]}"#));
        assert_eq!(code(set_layout(&s, w, Some("{not json"))), "workbenches.badLayout");
        assert_eq!(code(set_layout(&s, w, Some(&format!("\"{}\"", "x".repeat(MAX_LAYOUT_BYTES))))), "workbenches.badLayout");
        set_layout(&s, w, None).unwrap();
        assert_eq!(get(&s, w).unwrap().layout_json, None);
        assert_eq!(code(set_layout(&s, 999, None)), "workbenches.notFound");

        set_description(&s, w, "  Postgres internals  ").unwrap();
        assert_eq!(get(&s, w).unwrap().description.as_deref(), Some("Postgres internals"));
        set_description(&s, w, "").unwrap();
        assert_eq!(get(&s, w).unwrap().description, None);
        assert_eq!(code(set_description(&s, w, &"あ".repeat(MAX_DESCRIPTION_CHARS + 1))), "workbenches.descriptionTooLong");
        assert_eq!(code(set_description(&s, 999, "x")), "workbenches.notFound");
    }

    #[test]
    fn active_topics_are_the_named_desks_with_articles() {
        let s = library(1);
        let busy = create(&s, "Busy").unwrap();
        create(&s, "Empty").unwrap();
        set_description(&s, busy, "consensus").unwrap();
        add(&s, busy, &[1]).unwrap();
        add(&s, scratch(&s).unwrap().id, &[1]).unwrap();
        assert_eq!(active_topics(&s).unwrap(), [("Busy".to_string(), Some("consensus".to_string()))]);
    }
}
