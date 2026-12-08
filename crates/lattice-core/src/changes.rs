//! Single-source description of store mutations for UI cache synchronization (design-review §44 D2).
//! Both mutating Tauri command responses (`Mutated<T>`) and broadcast `data-changed` events carry the
//! same `ChangeEnvelope`, so the frontend reconciles them through one idempotent handler.

use serde::Serialize;
use ts_rs::TS;

/// Tauri broadcast event name for all data-layer cache invalidations.
pub const DATA_CHANGED_EVENT: &str = "data-changed";

/// Semantic domain change carried in responses and events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum DataChange {
    Vocab,
    Feeds,
    FeedFolders,
    FeedIcon { id: i64 },
    Article { id: i64 },
    Articles,
    ArticlesDeleted { ids: Vec<i64> },
    Tags,
    Groups,
    Workbenches,
    StudySites,
    Relevance,
    Settings,
    LlmSettings,
    TranslationSettings,
    R2,
    Mobile,
    Mcp,
}

/// Monotonic version token for missed-event recovery (design-review §44 D2).
/// `data_version` (SQLite `PRAGMA data_version`) catches external-process writes such as `lattice-cli`;
/// `seq` catches in-process writes on this `Store` connection, which do not bump `PRAGMA data_version`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct SyncToken {
    pub data_version: i64,
    pub seq: i64,
}

/// One broadcast payload emitted on `data-changed` and attached to mutating command responses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct ChangeEnvelope {
    pub token: SyncToken,
    pub changes: Vec<DataChange>,
}

/// Response envelope for mutating Tauri commands: carries the command's return value alongside the
/// semantic change description.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Mutated<T> {
    pub value: T,
    pub change: ChangeEnvelope,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::Effects;
    use crate::store::Store;

    #[test]
    fn record_change_increments_seq_monotonically() {
        let store = Store::open_in_memory().unwrap();
        let t0 = store.sync_token().unwrap();
        assert_eq!(t0.seq, 0);

        let e1 = store.record_change(vec![DataChange::Vocab]);
        let e2 = store.record_change(vec![DataChange::Vocab]);
        assert_eq!(e1.token.seq, 1);
        assert_eq!(e2.token.seq, 2);
        assert_eq!(e1.changes, vec![DataChange::Vocab]);
        assert_eq!(store.sync_token().unwrap(), e2.token);
    }

    #[test]
    fn external_process_write_bumps_sqlite_data_version() {
        let dir = std::env::temp_dir().join(format!("lattice-sync-token-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("library.db");

        let app_store = Store::open(&db).unwrap();
        let before = app_store.sync_token().unwrap();

        // Simulate `lattice-cli` opening the same database on a separate SQLite connection.
        let cli_store = Store::open(&db).unwrap();
        cli_store.set_setting("ui.test_external_write", Some("1")).unwrap();
        drop(cli_store);

        let after = app_store.sync_token().unwrap();
        assert_ne!(after.data_version, before.data_version, "external commit must bump PRAGMA data_version");
        assert_eq!(after.seq, before.seq, "external commit does not touch this process's seq");

        drop(app_store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn effects_maps_migrated_flags_to_data_changes() {
        assert_eq!(Effects::default().to_data_changes(), vec![]);
        assert_eq!(Effects { vocab: true, ..Effects::default() }.to_data_changes(), vec![DataChange::Vocab]);
        assert_eq!(Effects { feeds: true, ..Effects::default() }.to_data_changes(), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles]);
        assert_eq!(
            Effects { article: Some(7), ..Effects::default() }.to_data_changes(),
            vec![DataChange::Article { id: 7 }, DataChange::Tags, DataChange::Groups, DataChange::Workbenches, DataChange::StudySites, DataChange::Relevance,]
        );
        assert_eq!(
            Effects { article: Some(0), ..Effects::default() }.to_data_changes(),
            vec![DataChange::Articles, DataChange::Tags, DataChange::Groups, DataChange::Workbenches, DataChange::StudySites, DataChange::Relevance,]
        );
    }
}
