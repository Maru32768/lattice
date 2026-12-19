use lattice_core::changes::{ChangeEnvelope, DataChange, Mutated};
use lattice_core::store::Store;
use lattice_core::vocab;

use super::{finish_mutation_with, publish_with};

fn finish_vocab_mutation_with<T>(store: &Store, value: T, emit: impl FnOnce(&ChangeEnvelope)) -> Mutated<T> {
    finish_mutation_with(store, value, vec![DataChange::Vocab], emit)
}

pub(crate) fn exec_vocab_add(store: &Store, capture: &vocab::Capture, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<vocab::Added>, String> {
    let added = vocab::capture(store, capture)?;
    Ok(finish_vocab_mutation_with(store, added, emit))
}

pub(crate) fn exec_overlay_vocab_capture(store: &Store, capture: &vocab::Capture, emit: impl FnOnce(&ChangeEnvelope)) -> Result<vocab::Added, String> {
    let added = vocab::capture(store, capture)?;
    publish_with(store, vec![DataChange::Vocab], emit);
    Ok(added)
}

pub(crate) fn exec_vocab_set_meaning(store: &Store, id: i64, meaning: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::set_meaning(store, id, meaning)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

pub(crate) fn exec_vocab_suspend(store: &Store, id: i64, suspended: bool, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::set_suspended(store, id, suspended)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

pub(crate) fn exec_vocab_delete(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::delete(store, id)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

pub(crate) fn exec_vocab_retry(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::retry(store, id)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

pub(crate) fn exec_vocab_record_encounter(store: &Store, id: i64, recalled: bool, now: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::record_encounter(store, id, recalled, now)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

pub(crate) fn exec_vocab_record_clean_reads(store: &Store, ids: &[i64], now: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<Vec<i64>>, String> {
    let graduated = vocab::record_clean_reads(store, ids, now)?;
    Ok(finish_vocab_mutation_with(store, graduated, emit))
}

pub(crate) fn exec_vocab_record_flip_signal(
    store: &Store,
    capture: &vocab::Capture,
    emit: impl FnOnce(&ChangeEnvelope),
) -> Result<Mutated<vocab::Added>, String> {
    let added = vocab::record_flip_signal(store, capture)?;
    Ok(finish_vocab_mutation_with(store, added, emit))
}
