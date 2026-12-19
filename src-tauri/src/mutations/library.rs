use lattice_core::changes::{ChangeEnvelope, DataChange, Mutated};
use lattice_core::store::{ArticleKind, DeletedArticle, Store};
use lattice_core::workbenches::{self, Pad, PadSave};
use lattice_core::{groups, msg, relevance, study_sites};

use super::{finish_mutation_with, publish_with, unchanged_mutation};
use crate::err;

pub(crate) fn exec_set_relevance(store: &Store, id: i64, score: Option<i64>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    relevance::set_manual(store, id, score)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }, DataChange::Relevance], emit))
}

pub(crate) fn exec_set_read(store: &Store, id: i64, read: bool, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.set_read_status(id, read).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

pub(crate) fn exec_mark_read(store: &Store, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let n = store.mark_read(ids).map_err(err)?;
    if n == 0 {
        return unchanged_mutation(store, 0);
    }
    Ok(finish_mutation_with(store, n, vec![DataChange::Articles], emit))
}

pub(crate) fn exec_set_article_title(store: &Store, id: i64, title: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.set_title(id, title).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

pub(crate) fn exec_set_favorite(store: &Store, id: i64, favorite: bool, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.set_favorite(id, favorite).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

pub(crate) fn exec_set_article_kind(store: &Store, id: i64, kind: ArticleKind, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    if !store.set_article_kind(id, kind).map_err(err)? {
        return Err(msg!("article.gone"));
    }
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

pub(crate) fn exec_archive_stale_inbox(store: &Store, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let days = store.inbox_auto_archive_days().map_err(err)?;
    let n = store.archive_stale_inbox(days).map_err(err)?;
    if n == 0 {
        return unchanged_mutation(store, 0);
    }
    Ok(finish_mutation_with(store, n, vec![DataChange::Articles], emit))
}

pub(crate) fn exec_add_tag(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.add_tag(id, name).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }, DataChange::Tags], emit))
}

pub(crate) fn exec_remove_tag(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.remove_tag(id, name).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }, DataChange::Tags], emit))
}

pub(crate) fn exec_create_group(store: &Store, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<i64>, String> {
    let id = groups::create(store, name)?;
    Ok(finish_mutation_with(store, id, vec![DataChange::Groups, DataChange::Workbenches], emit))
}

pub(crate) fn exec_rename_group(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches], emit))
}

pub(crate) fn exec_set_group_description(store: &Store, id: i64, description: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::set_description(store, id, description)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches], emit))
}

pub(crate) fn exec_delete_group(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::delete(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles], emit))
}

pub(crate) fn exec_group_add(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::add(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles], emit))
}

pub(crate) fn exec_group_remove(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::remove(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles], emit))
}

pub(crate) fn exec_create_workbench(store: &Store, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<i64>, String> {
    let id = workbenches::create(store, name)?;
    Ok(finish_mutation_with(store, id, vec![DataChange::Workbenches, DataChange::Groups], emit))
}

pub(crate) fn exec_rename_workbench(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups], emit))
}

pub(crate) fn exec_set_workbench_description(store: &Store, id: i64, description: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::set_description(store, id, description)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups], emit))
}

pub(crate) fn exec_set_workbench_layout(store: &Store, id: i64, layout: Option<&str>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::set_layout(store, id, layout)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches], emit))
}

pub(crate) fn exec_set_workbench_pad(
    store: &Store,
    id: i64,
    body: &str,
    revision: i64,
    emit: impl FnOnce(&ChangeEnvelope),
) -> Result<Mutated<PadSave>, String> {
    let save = workbenches::set_pad(store, id, body, revision)?;
    if matches!(save, PadSave::Saved(_)) {
        Ok(finish_mutation_with(store, save, vec![DataChange::Workbenches], emit))
    } else {
        unchanged_mutation(store, save)
    }
}

pub(crate) fn exec_append_workbench_pad(store: &Store, id: i64, text: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<Pad>, String> {
    let pad = workbenches::append_pad(store, id, text)?;
    Ok(finish_mutation_with(store, pad, vec![DataChange::Workbenches], emit))
}

pub(crate) fn exec_delete_workbench(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::delete(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles], emit))
}

pub(crate) fn exec_workbench_add_articles(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::add(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles], emit))
}

pub(crate) fn exec_workbench_remove_articles(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::remove(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles], emit))
}

pub(crate) fn exec_set_study_site_resume(store: &Store, id: i64, url: Option<&str>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    study_sites::set_resume_url(store, id, url)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::StudySites], emit))
}

pub(crate) fn exec_record_study_site_visit(store: &Store, id: i64, url: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    study_sites::record_visit(store, id, url)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::StudySites], emit))
}

pub(crate) fn exec_delete_articles(store: &Store, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    delete_articles_with(store, ids, |id| store.delete_article_with_impact(id).map_err(err), emit)
}

fn delete_articles_with(
    store: &Store,
    ids: &[i64],
    mut delete: impl FnMut(i64) -> Result<DeletedArticle, String>,
    emit: impl FnOnce(&ChangeEnvelope),
) -> Result<Mutated<usize>, String> {
    let mut deleted_ids = Vec::new();
    let mut touched_vocab = false;
    let mut touched_feeds = false;
    let result = ids.iter().try_for_each(|&id| -> Result<(), String> {
        let impact = delete(id)?;
        if impact.deleted {
            deleted_ids.push(id);
        }
        touched_vocab |= impact.touched_vocab;
        touched_feeds |= impact.touched_feeds;
        Ok(())
    });
    let deleted = deleted_ids.len();
    let mut changes = Vec::new();
    if !deleted_ids.is_empty() {
        changes.push(DataChange::ArticlesDeleted { ids: deleted_ids });
        changes.push(DataChange::Tags);
        changes.push(DataChange::Groups);
        changes.push(DataChange::Workbenches);
        changes.push(DataChange::StudySites);
        changes.push(DataChange::Relevance);
    }
    if touched_vocab {
        changes.push(DataChange::Vocab);
    }
    if touched_feeds {
        changes.push(DataChange::Feeds);
    }
    if changes.is_empty() {
        result?;
        return unchanged_mutation(store, deleted);
    }
    // Each deletion commits separately, so a later failure still leaves changes to publish.
    let change = publish_with(store, changes, emit);
    result?;
    Ok(Mutated { value: deleted, change })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_partial_deletion_publishes_only_committed_ids_once_and_returns_the_failure() {
        let store = Store::open_in_memory().unwrap();
        let article = |url| store.upsert_pending(url, url, "example.com").unwrap().0;
        let first = article("https://example.com/1");
        let failed = article("https://example.com/2");
        let last = article("https://example.com/3");
        let before = store.sync_token().unwrap();
        let mut emitted = Vec::new();
        let result = delete_articles_with(
            &store,
            &[first, first, failed, last],
            |id| {
                if id == failed {
                    return Err("delete failed".into());
                }
                store.delete_article_with_impact(id).map_err(err)
            },
            |e| emitted.push(e.clone()),
        );
        assert_eq!(result.unwrap_err(), "delete failed");
        assert!(store.article_row(first).unwrap().is_none());
        assert!(store.article_row(failed).unwrap().is_some());
        assert!(store.article_row(last).unwrap().is_some());
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].token.seq, before.seq + 1);
        assert_eq!(store.sync_token().unwrap(), emitted[0].token);
        assert_eq!(
            emitted[0].changes,
            [
                DataChange::ArticlesDeleted { ids: vec![first] },
                DataChange::Tags,
                DataChange::Groups,
                DataChange::Workbenches,
                DataChange::StudySites,
                DataChange::Relevance,
            ]
        );
    }

    #[test]
    fn unchanged_bulk_updates_and_pad_conflicts_keep_the_sync_token_and_emit_nothing() {
        let store = Store::open_in_memory().unwrap();
        let url = "https://example.com/read";
        let id = store.upsert_pending(url, url, "example.com").unwrap().0;
        let desk = workbenches::create(&store, "Desk").unwrap();
        let revision = workbenches::get(&store, desk).unwrap().pad_revision;
        exec_mark_read(&store, &[id], |_| {}).unwrap();
        exec_set_workbench_pad(&store, desk, "saved", revision, |_| {}).unwrap();
        let before = store.sync_token().unwrap();
        let unexpected = |_: &ChangeEnvelope| panic!("no change to publish");
        let read = exec_mark_read(&store, &[id], unexpected).unwrap();
        let archive = exec_archive_stale_inbox(&store, unexpected).unwrap();
        let pad = exec_set_workbench_pad(&store, desk, "stale", revision, unexpected).unwrap();
        assert_eq!((read.value, archive.value), (0, 0));
        assert!(matches!(pad.value, PadSave::Newer(_)));
        for change in [read.change, archive.change, pad.change] {
            assert_eq!(change.token, before);
            assert!(change.changes.is_empty());
        }
        assert_eq!(store.sync_token().unwrap(), before);
    }
}
