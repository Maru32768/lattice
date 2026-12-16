-- Covering index for each article's newest snapshot content_type (list_articles, NEEDS_FETCH, latest_snapshot)
-- so reading article lists does not seek into the snapshots table's body pages.
CREATE INDEX snapshots_article_type ON snapshots(article_id, id DESC, content_type);
DROP INDEX IF EXISTS snapshots_article;

-- Partial covering index for image blocks (images::enqueue_missing, images::enqueue)
-- so checking for untried images does not scan every prose block in the library.
CREATE INDEX blocks_image_src ON blocks(article_id, json_extract(attrs, '$.src')) WHERE kind = 'image';
