-- Cached Page view layout regions for a PDF snapshot, computed in the same pass as Reader extraction
-- so opening Page view does not rerun layout inference. Keyed by snapshot byte SHA-256 so replacing
-- the snapshot invalidates the cached layout automatically.
CREATE TABLE pdf_regions (
    article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
    snapshot_hash TEXT NOT NULL,
    regions_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
