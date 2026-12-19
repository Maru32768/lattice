pub(super) mod feeds;
pub(super) mod library;
pub(super) mod vocab;

use lattice_core::changes::{ChangeEnvelope, DATA_CHANGED_EVENT, DataChange, Mutated};
use lattice_core::store::Store;
use tauri::Emitter;

use crate::err;

pub(super) fn app_emitter(handle: &tauri::AppHandle) -> impl FnOnce(&ChangeEnvelope) {
    move |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }
}

fn publish_with(store: &Store, changes: Vec<DataChange>, emit: impl FnOnce(&ChangeEnvelope)) -> ChangeEnvelope {
    let change = store.record_change(changes);
    emit(&change);
    change
}

pub(crate) fn emit_change(store: &Store, handle: &tauri::AppHandle, changes: Vec<DataChange>) -> ChangeEnvelope {
    publish_with(store, changes, app_emitter(handle))
}

pub(super) fn unchanged_mutation<T>(store: &Store, value: T) -> Result<Mutated<T>, String> {
    Ok(Mutated { value, change: ChangeEnvelope { token: store.sync_token().map_err(err)?, changes: Vec::new() } })
}

pub(crate) fn finish_mutation<T>(store: &Store, handle: &tauri::AppHandle, value: T, changes: Vec<DataChange>) -> Mutated<T> {
    finish_mutation_with(store, value, changes, app_emitter(handle))
}

fn finish_mutation_with<T>(store: &Store, value: T, changes: Vec<DataChange>, emit: impl FnOnce(&ChangeEnvelope)) -> Mutated<T> {
    Mutated { value, change: publish_with(store, changes, emit) }
}
