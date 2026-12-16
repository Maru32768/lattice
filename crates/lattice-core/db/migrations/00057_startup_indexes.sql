-- Covering index for each article's newest snapshot content_type (list_articles, NEEDS_FETCH, latest_snapshot)
-- so reading article lists does not seek into the snapshots table's body pages.
CREATE INDEX snapshots_article_type ON snapshots(article_id, id DESC, content_type);
DROP INDEX IF EXISTS snapshots_article;

-- Partial covering index for image blocks (images::enqueue_missing, images::enqueue)
-- so checking for untried images does not scan every prose block in the library.
CREATE INDEX blocks_image_src ON blocks(article_id, json_extract(attrs, '$.src')) WHERE kind = 'image';

-- Articles whose blocks changed since the last startup embedding sweep, so incremental backfill
-- catches rowid reuse and in-place kind/text_hash updates without rescanning all embeddings.
CREATE TABLE embed_dirty (
    article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TRIGGER blocks_embed_dirty_ai AFTER INSERT ON blocks BEGIN
    INSERT OR IGNORE INTO embed_dirty (article_id) VALUES (new.article_id);
END;

CREATE TRIGGER blocks_embed_dirty_au AFTER UPDATE OF kind, text_hash ON blocks
WHEN new.kind != old.kind OR new.text_hash != old.text_hash BEGIN
    INSERT OR IGNORE INTO embed_dirty (article_id) VALUES (new.article_id);
END;
