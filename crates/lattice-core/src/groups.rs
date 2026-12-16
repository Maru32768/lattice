//! Resource groups (G53): the named workbenches (`workbenches.rs`) under their old name, for the screens, MCP tools and
//! CLI commands that still speak of groups. The scratch desk is not a group. An article can be in many groups and is
//! never put in one automatically. Lists, search, chat and export take a group as `ArticleFilter::Group`.

use rusqlite::{ErrorCode, OptionalExtension, params};
use serde::Serialize;

use crate::msg;
use crate::store::Store;
use ts_rs::TS;

pub const MAX_NAME_CHARS: usize = 100;
/// The description goes into every chat prompt scoped to the group.
pub const MAX_DESCRIPTION_CHARS: usize = 2000;

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct GroupRow {
    pub id: i64,
    pub name: String,
    pub created_at: String,
    /// Articles in the group.
    pub count: i64,
    /// What the group is for, in the user's words: context for agents and chat.
    pub description: Option<String>,
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn clean(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(msg!("groups.emptyName"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(msg!("groups.nameTooLong", max = MAX_NAME_CHARS));
    }
    Ok(name)
}

/// Names are unique case-insensitively (the column is `COLLATE NOCASE`).
fn taken(name: &str) -> impl Fn(rusqlite::Error) -> String + '_ {
    move |e| match e.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation) => msg!("groups.exists", name = name),
        _ => err(e),
    }
}

const SELECT: &str = "SELECT g.id, g.name, g.created_at, (SELECT count(*) FROM workbench_articles x WHERE x.workbench_id = g.id), g.description
                      FROM workbenches g WHERE NOT g.is_scratch";

fn row(r: &rusqlite::Row) -> rusqlite::Result<GroupRow> {
    Ok(GroupRow { id: r.get(0)?, name: r.get(1)?, created_at: r.get(2)?, count: r.get(3)?, description: r.get(4)? })
}

pub fn list(store: &Store) -> Result<Vec<GroupRow>, String> {
    let c = store.read_conn();
    let mut st = c.prepare(&format!("{SELECT} ORDER BY g.name COLLATE NOCASE")).map_err(err)?;
    st.query_map([], row).map_err(err)?.collect::<Result<_, _>>().map_err(err)
}

pub fn get(store: &Store, id: i64) -> Result<GroupRow, String> {
    store.read_conn().query_row(&format!("{SELECT} AND g.id = ?1"), [id], row).optional().map_err(err)?.ok_or_else(|| msg!("groups.notFound"))
}

pub fn create(store: &Store, name: &str) -> Result<i64, String> {
    let name = clean(name)?;
    let c = store.conn();
    c.execute("INSERT INTO workbenches (name, position) VALUES (?1, (SELECT coalesce(max(position), -1) + 1 FROM workbenches))", [name])
        .map_err(taken(name))?;
    Ok(c.last_insert_rowid())
}

pub fn rename(store: &Store, id: i64, name: &str) -> Result<(), String> {
    let name = clean(name)?;
    let n = store
        .conn()
        .execute("UPDATE workbenches SET name = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND NOT is_scratch", params![id, name])
        .map_err(taken(name))?;
    if n == 0 {
        Err(msg!("groups.notFound"))
    } else {
        Ok(())
    }
}

/// A blank description removes it.
pub fn set_description(store: &Store, id: i64, description: &str) -> Result<(), String> {
    let description = Some(description.trim()).filter(|d| !d.is_empty());
    if description.is_some_and(|d| d.chars().count() > MAX_DESCRIPTION_CHARS) {
        return Err(msg!("groups.descriptionTooLong", max = MAX_DESCRIPTION_CHARS));
    }
    let n = store
        .conn()
        .execute(
            "UPDATE workbenches SET description = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND NOT is_scratch",
            params![id, description],
        )
        .map_err(err)?;
    if n == 0 {
        Err(msg!("groups.notFound"))
    } else {
        Ok(())
    }
}

/// Deletes the group; its articles stay in the library.
pub fn delete(store: &Store, id: i64) -> Result<(), String> {
    store.conn().execute("DELETE FROM workbenches WHERE id = ?1 AND NOT is_scratch", [id]).map_err(err)?;
    Ok(())
}

/// Adds the articles to the group; ones already in it, or no longer in the library, are skipped.
pub fn add(store: &Store, id: i64, articles: &[i64]) -> Result<(), String> {
    let mut c = store.conn();
    let tx = c.transaction().map_err(err)?;
    if tx.query_row("SELECT count(*) FROM workbenches WHERE id = ?1 AND NOT is_scratch", [id], |r| r.get::<_, i64>(0)).map_err(err)? == 0 {
        return Err(msg!("groups.notFound"));
    }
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
    {
        let mut st = tx.prepare("DELETE FROM workbench_articles WHERE workbench_id = ?1 AND article_id = ?2").map_err(err)?;
        for a in articles {
            st.execute(params![id, a]).map_err(err)?;
        }
    }
    tx.commit().map_err(err)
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

    #[test]
    fn membership_is_many_to_many_and_filters_lists_and_search() {
        let s = library(3);
        let db = create(&s, " Databases ").unwrap();
        let rust = create(&s, "Rust").unwrap();
        add(&s, db, &[1, 3, 3, 99]).unwrap();
        add(&s, rust, &[3]).unwrap();
        let ids = |f: ArticleFilter| s.list_articles(&f).unwrap().iter().map(|a| a.id).collect::<Vec<_>>();
        assert_eq!(ids(ArticleFilter::Group { id: db }), [3, 1], "duplicates and unknown articles are skipped");
        assert_eq!(s.article_ids(&ArticleFilter::Group { id: rust }).unwrap(), Some(vec![3]));
        assert_eq!(s.article_row(3).unwrap().unwrap().groups, [db, rust]);
        assert_eq!(s.article_row(2).unwrap().unwrap().groups, Vec::<i64>::new());
        let counts = list(&s).unwrap().into_iter().map(|g| (g.name, g.count)).collect::<Vec<_>>();
        assert_eq!(counts, [("Databases".to_string(), 2), ("Rust".to_string(), 1)]);

        remove(&s, db, &[1, 2]).unwrap();
        assert_eq!(ids(ArticleFilter::Group { id: db }), [3]);
        let serde: ArticleFilter = serde_json::from_str(r#"{"kind":"group","id":7}"#).unwrap();
        assert_eq!(serde, ArticleFilter::Group { id: 7 });
    }

    #[test]
    fn names_are_trimmed_and_unique_ignoring_case() {
        let s = library(0);
        let id = create(&s, "Paper").unwrap();
        let code = |r: Result<i64, String>| serde_json::from_str::<serde_json::Value>(&r.unwrap_err()).unwrap()["code"].clone();
        assert_eq!(code(create(&s, "paper ")), "groups.exists");
        assert_eq!(code(create(&s, "  ")), "groups.emptyName");
        assert_eq!(code(create(&s, &"x".repeat(MAX_NAME_CHARS + 1))), "groups.nameTooLong");
        let other = create(&s, "Draft").unwrap();
        assert!(rename(&s, other, "PAPER").is_err());
        rename(&s, id, "papers").unwrap();
        assert_eq!(list(&s).unwrap().iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["Draft", "papers"]);
        assert!(rename(&s, 999, "x").is_err());
        assert!(add(&s, 999, &[1]).is_err());
    }

    #[test]
    fn the_scratch_desk_is_not_a_group() {
        let s = library(1);
        let scratch = crate::workbenches::scratch(&s).unwrap().id;
        assert!(list(&s).unwrap().is_empty());
        assert!(get(&s, scratch).is_err());
        assert!(rename(&s, scratch, "Mine").is_err());
        assert!(add(&s, scratch, &[1]).is_err());
        delete(&s, scratch).unwrap();
        assert_eq!(crate::workbenches::scratch(&s).unwrap().id, scratch, "still there");
    }

    #[test]
    fn a_description_is_trimmed_and_a_blank_one_removed() {
        let s = library(0);
        let id = create(&s, "Paper").unwrap();
        assert_eq!(get(&s, id).unwrap().description, None);
        set_description(&s, id, "  Postgres internals for the migration  ").unwrap();
        assert_eq!(get(&s, id).unwrap().description.as_deref(), Some("Postgres internals for the migration"));
        assert_eq!(list(&s).unwrap()[0].description.as_deref(), Some("Postgres internals for the migration"));
        set_description(&s, id, " \n ").unwrap();
        assert_eq!(get(&s, id).unwrap().description, None);

        let code = |r: Result<(), String>| serde_json::from_str::<serde_json::Value>(&r.unwrap_err()).unwrap()["code"].clone();
        set_description(&s, id, &"あ".repeat(MAX_DESCRIPTION_CHARS)).unwrap();
        assert_eq!(code(set_description(&s, id, &"あ".repeat(MAX_DESCRIPTION_CHARS + 1))), "groups.descriptionTooLong");
        assert_eq!(code(set_description(&s, 999, "x")), "groups.notFound");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&get(&s, 999).unwrap_err()).unwrap()["code"], "groups.notFound");
    }

    #[test]
    fn deleting_a_group_keeps_its_articles_and_deleting_an_article_leaves_its_groups() {
        let s = library(2);
        let a = create(&s, "A").unwrap();
        let b = create(&s, "B").unwrap();
        add(&s, a, &[1, 2]).unwrap();
        add(&s, b, &[1]).unwrap();
        delete(&s, a).unwrap();
        assert_eq!(s.list_articles(&ArticleFilter::All).unwrap().len(), 2);
        assert_eq!(s.article_row(1).unwrap().unwrap().groups, [b]);
        s.delete_article(1).unwrap();
        let left: i64 = s.conn().query_row("SELECT count(*) FROM workbench_articles", [], |r| r.get(0)).unwrap();
        assert_eq!((left, list(&s).unwrap()[0].count), (0, 0), "membership cascades, the group stays");
    }
}
