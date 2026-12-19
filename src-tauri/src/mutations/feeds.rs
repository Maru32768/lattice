use lattice_core::changes::{ChangeEnvelope, DataChange, Mutated};
use lattice_core::store::Store;
use lattice_core::{feed_filter, feed_folders, feeds};

use super::finish_mutation_with;

pub(crate) fn exec_remove_feed(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feeds::remove(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], emit))
}

pub(crate) fn exec_rename_feed(store: &Store, id: i64, name: Option<&str>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feeds::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::Articles], emit))
}

pub(crate) fn exec_set_feed_icon(store: &Store, id: i64, bytes: Option<&[u8]>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feeds::set_icon(store, id, bytes)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedIcon { id }], emit))
}

pub(crate) fn exec_set_feed_filter(
    store: &Store,
    feed_id: Option<i64>,
    filter: feed_filter::Filter,
    emit: impl FnOnce(&ChangeEnvelope),
) -> Result<Mutated<()>, String> {
    feed_filter::save(store, feed_id, filter)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds], emit))
}

pub(crate) fn exec_import_rejected(store: &Store, feed_id: i64, url: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let n = feed_filter::import_rejected(store, feed_id, url)?;
    Ok(finish_mutation_with(store, n, vec![DataChange::Feeds, DataChange::Articles], emit))
}

pub(crate) fn exec_reevaluate_rejected(
    store: &Store,
    feed_id: Option<i64>,
    emit: impl FnOnce(&ChangeEnvelope),
) -> Result<Mutated<feed_filter::Reevaluated>, String> {
    let r = feed_filter::reevaluate(store, feed_id)?;
    Ok(finish_mutation_with(store, r, vec![DataChange::Feeds, DataChange::Articles], emit))
}

pub(crate) fn exec_create_feed_folder(store: &Store, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<i64>, String> {
    let id = feed_folders::create(store, name)?;
    Ok(finish_mutation_with(store, id, vec![DataChange::FeedFolders], emit))
}

pub(crate) fn exec_rename_feed_folder(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::FeedFolders, DataChange::Feeds], emit))
}

pub(crate) fn exec_delete_feed_folder(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::delete(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::FeedFolders, DataChange::Feeds, DataChange::Articles], emit))
}

pub(crate) fn exec_reorder_feed_folders(store: &Store, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::reorder(store, ids)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::FeedFolders, DataChange::Feeds], emit))
}

pub(crate) fn exec_reorder_feeds(store: &Store, folder: Option<i64>, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::reorder_feeds(store, folder, ids)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], emit))
}

pub(crate) fn exec_move_feeds_to_folder(store: &Store, feeds: &[i64], folder: Option<i64>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::move_feeds(store, feeds, folder)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], emit))
}

pub(crate) fn exec_import_opml(store: &Store, xml: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<Vec<feed_folders::OpmlFeed>>, String> {
    let list = feed_folders::import_opml(store, xml)?;
    Ok(finish_mutation_with(store, list, vec![DataChange::FeedFolders, DataChange::Feeds], emit))
}
