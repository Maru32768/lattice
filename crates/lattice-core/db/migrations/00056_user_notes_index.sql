-- The user's own writing as one searchable index (design-review §43): stickies, article notes, workbench pads and concepts.
-- Triggers on the source tables keep it current whatever writes them (the app, the CLI, merges, cascades); `sha256_hex`
-- is the store's own SQL function, registered on every connection it opens.
CREATE TABLE user_docs (
    id           INTEGER PRIMARY KEY,
    kind         TEXT NOT NULL CHECK (kind IN ('sticky', 'article_note', 'workbench_pad', 'concept')),
    entity_id    INTEGER NOT NULL,
    article_id   INTEGER REFERENCES articles(id) ON DELETE CASCADE,
    workbench_id INTEGER REFERENCES workbenches(id) ON DELETE CASCADE,
    title        TEXT NOT NULL DEFAULT '',
    text         TEXT NOT NULL,
    text_hash    TEXT NOT NULL,
    updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (kind, entity_id)
);
CREATE INDEX user_docs_kind ON user_docs(kind);
CREATE INDEX user_docs_article ON user_docs(article_id) WHERE article_id IS NOT NULL;
CREATE INDEX user_docs_workbench ON user_docs(workbench_id) WHERE workbench_id IS NOT NULL;

CREATE VIRTUAL TABLE user_docs_fts USING fts5(title, text, content='user_docs', content_rowid='id', tokenize='trigram');
CREATE TRIGGER user_docs_fts_ai AFTER INSERT ON user_docs BEGIN
    INSERT INTO user_docs_fts (rowid, title, text) VALUES (new.id, new.title, new.text);
END;
CREATE TRIGGER user_docs_fts_ad AFTER DELETE ON user_docs BEGIN
    INSERT INTO user_docs_fts (user_docs_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text);
END;
CREATE TRIGGER user_docs_fts_au AFTER UPDATE OF title, text ON user_docs BEGIN
    INSERT INTO user_docs_fts (user_docs_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text);
    INSERT INTO user_docs_fts (rowid, title, text) VALUES (new.id, new.title, new.text);
END;

CREATE TABLE user_doc_embeddings (
    doc_id      INTEGER NOT NULL REFERENCES user_docs(id) ON DELETE CASCADE,
    model       TEXT NOT NULL,
    vector      BLOB NOT NULL,
    source_hash TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (doc_id, model)
);

-- A changed text queues the one embed job for all of them (`embed::run_user_docs`), as `Store::enqueue_job` would.
CREATE TRIGGER user_docs_embed_ai AFTER INSERT ON user_docs BEGIN
    INSERT INTO processing_jobs (type, dedup_key) VALUES ('embed_notes', 'embed_notes')
    ON CONFLICT (dedup_key) DO UPDATE SET
        requeue = status = 'running',
        attempt_count = CASE WHEN status = 'running' THEN attempt_count ELSE 0 END,
        last_error = CASE WHEN status = 'running' THEN last_error END,
        next_run_at = CASE WHEN status = 'running' THEN next_run_at END,
        status = CASE WHEN status = 'running' THEN 'running' ELSE 'pending' END;
END;
CREATE TRIGGER user_docs_embed_au AFTER UPDATE OF text_hash ON user_docs BEGIN
    INSERT INTO processing_jobs (type, dedup_key) VALUES ('embed_notes', 'embed_notes')
    ON CONFLICT (dedup_key) DO UPDATE SET
        requeue = status = 'running',
        attempt_count = CASE WHEN status = 'running' THEN attempt_count ELSE 0 END,
        last_error = CASE WHEN status = 'running' THEN last_error END,
        next_run_at = CASE WHEN status = 'running' THEN next_run_at END,
        status = CASE WHEN status = 'running' THEN 'running' ELSE 'pending' END;
END;

-- What each source says now. A sticky is its passage, then each question with its answer.
CREATE VIEW user_doc_sources AS
    SELECT 'article_note' AS kind, n.article_id AS entity_id, n.article_id AS article_id, NULL AS workbench_id, '' AS title, n.body AS text
    FROM article_notes n
    UNION ALL
    SELECT 'sticky', s.id, s.article_id, NULL, '',
        concat_ws(char(10, 10), s.quote,
            (SELECT group_concat(trim(m.question || char(10) || m.answer), char(10, 10) ORDER BY m.id) FROM sticky_messages m WHERE m.sticky_id = s.id))
    FROM stickies s
    UNION ALL
    SELECT 'workbench_pad', w.id, NULL, w.id, w.name, w.pad_body FROM workbenches w
    UNION ALL
    SELECT 'concept', c.id, NULL, NULL, c.name,
        concat_ws(char(10), c.name, nullif((SELECT group_concat(value, ', ') FROM json_each(c.aliases)), ''), nullif(c.definition, ''), nullif(c.edge_cases, ''))
    FROM concepts c;

-- `INSERT INTO user_doc_refresh VALUES (kind, id)` brings that one document in line with its source: written, changed or gone.
CREATE VIEW user_doc_refresh (kind, entity_id) AS SELECT NULL, NULL WHERE 0;
CREATE TRIGGER user_doc_refresh_ii INSTEAD OF INSERT ON user_doc_refresh BEGIN
    INSERT INTO user_docs (kind, entity_id, article_id, workbench_id, title, text, text_hash)
        SELECT kind, entity_id, article_id, workbench_id, title, text, sha256_hex(text) FROM user_doc_sources
        WHERE kind = new.kind AND entity_id = new.entity_id AND trim(text) <> ''
    ON CONFLICT (kind, entity_id) DO UPDATE SET
        article_id = excluded.article_id, workbench_id = excluded.workbench_id, title = excluded.title, text = excluded.text,
        text_hash = excluded.text_hash, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE user_docs.text_hash <> excluded.text_hash OR user_docs.title <> excluded.title OR user_docs.article_id IS NOT excluded.article_id;
    DELETE FROM user_docs WHERE kind = new.kind AND entity_id = new.entity_id
        AND NOT EXISTS (SELECT 1 FROM user_doc_sources WHERE kind = new.kind AND entity_id = new.entity_id AND trim(text) <> '');
END;

CREATE TRIGGER article_notes_doc_ai AFTER INSERT ON article_notes BEGIN INSERT INTO user_doc_refresh VALUES ('article_note', new.article_id); END;
CREATE TRIGGER article_notes_doc_au AFTER UPDATE OF body ON article_notes BEGIN INSERT INTO user_doc_refresh VALUES ('article_note', new.article_id); END;
CREATE TRIGGER article_notes_doc_ad AFTER DELETE ON article_notes BEGIN INSERT INTO user_doc_refresh VALUES ('article_note', old.article_id); END;
CREATE TRIGGER stickies_doc_ai AFTER INSERT ON stickies BEGIN INSERT INTO user_doc_refresh VALUES ('sticky', new.id); END;
CREATE TRIGGER stickies_doc_au AFTER UPDATE OF article_id, quote ON stickies BEGIN INSERT INTO user_doc_refresh VALUES ('sticky', new.id); END;
CREATE TRIGGER stickies_doc_ad AFTER DELETE ON stickies BEGIN INSERT INTO user_doc_refresh VALUES ('sticky', old.id); END;
CREATE TRIGGER sticky_messages_doc_ai AFTER INSERT ON sticky_messages BEGIN INSERT INTO user_doc_refresh VALUES ('sticky', new.sticky_id); END;
CREATE TRIGGER sticky_messages_doc_au AFTER UPDATE OF question, answer ON sticky_messages BEGIN INSERT INTO user_doc_refresh VALUES ('sticky', new.sticky_id); END;
CREATE TRIGGER sticky_messages_doc_ad AFTER DELETE ON sticky_messages BEGIN INSERT INTO user_doc_refresh VALUES ('sticky', old.sticky_id); END;
CREATE TRIGGER workbenches_doc_ai AFTER INSERT ON workbenches BEGIN INSERT INTO user_doc_refresh VALUES ('workbench_pad', new.id); END;
CREATE TRIGGER workbenches_doc_au AFTER UPDATE OF name, pad_body ON workbenches BEGIN INSERT INTO user_doc_refresh VALUES ('workbench_pad', new.id); END;
CREATE TRIGGER workbenches_doc_ad AFTER DELETE ON workbenches BEGIN INSERT INTO user_doc_refresh VALUES ('workbench_pad', old.id); END;
CREATE TRIGGER concepts_doc_ai AFTER INSERT ON concepts BEGIN INSERT INTO user_doc_refresh VALUES ('concept', new.id); END;
CREATE TRIGGER concepts_doc_au AFTER UPDATE OF name, aliases, definition, edge_cases ON concepts BEGIN INSERT INTO user_doc_refresh VALUES ('concept', new.id); END;
CREATE TRIGGER concepts_doc_ad AFTER DELETE ON concepts BEGIN INSERT INTO user_doc_refresh VALUES ('concept', old.id); END;

INSERT INTO user_doc_refresh SELECT kind, entity_id FROM user_doc_sources;
