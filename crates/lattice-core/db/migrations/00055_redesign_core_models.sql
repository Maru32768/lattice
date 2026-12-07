-- Study sites, article kinds, workbenches (groups promoted), concepts and encounter-based vocab review (design-review §43).
CREATE TABLE study_sites (
    id               INTEGER PRIMARY KEY,
    name             TEXT NOT NULL,
    url_prefix       TEXT NOT NULL UNIQUE,
    resume_url       TEXT,
    last_visited_url TEXT,
    last_visited_at  TEXT,
    passthrough_keys INTEGER NOT NULL DEFAULT 0,
    default_translate TEXT NOT NULL DEFAULT 'inherit' CHECK (default_translate IN ('inherit','original','mixed','translated')),
    skip_translate   INTEGER NOT NULL DEFAULT 0,
    requires_login   INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

ALTER TABLE articles ADD COLUMN kind TEXT NOT NULL DEFAULT 'library' CHECK (kind IN ('feed_inbox','library','archived','site_page'));
ALTER TABLE articles ADD COLUMN study_site_id INTEGER REFERENCES study_sites(id) ON DELETE SET NULL;
ALTER TABLE articles ADD COLUMN kind_changed_at TEXT;
UPDATE articles SET kind = 'feed_inbox' WHERE feed_id IS NOT NULL AND read_status = 'unread';
CREATE INDEX articles_kind ON articles(kind, saved_at);
CREATE INDEX articles_study_site ON articles(study_site_id) WHERE study_site_id IS NOT NULL;

CREATE TABLE workbenches (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color        TEXT,
    description  TEXT,
    is_scratch   INTEGER NOT NULL DEFAULT 0,
    layout_json  TEXT,
    pad_body     TEXT NOT NULL DEFAULT '',
    pad_revision INTEGER NOT NULL DEFAULT 1,
    position     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE workbench_articles (
    workbench_id INTEGER NOT NULL REFERENCES workbenches(id) ON DELETE CASCADE,
    article_id   INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    added_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (workbench_id, article_id)
);
CREATE INDEX workbench_articles_article ON workbench_articles(article_id);
CREATE UNIQUE INDEX workbenches_scratch_unique ON workbenches(is_scratch) WHERE is_scratch = 1;

-- Ids are kept: `group:ID` scopes in saved chats and agent prompts keep pointing at the same set.
INSERT INTO workbenches (id, name, color, description, created_at, updated_at) SELECT id, name, color, description, created_at, created_at FROM groups;
INSERT INTO workbench_articles (workbench_id, article_id, added_at) SELECT group_id, article_id, added_at FROM group_articles;
-- A group already named Scratch keeps the name; the scratch desk then takes the first free one.
INSERT INTO workbenches (name, is_scratch, position)
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10000),
        candidates(i, name) AS (SELECT i, CASE i WHEN 0 THEN 'Scratch' WHEN 1 THEN 'Scratch (desk)' ELSE 'Scratch (desk ' || i || ')' END FROM n)
    SELECT name, 1, -1 FROM candidates c WHERE NOT EXISTS (SELECT 1 FROM workbenches w WHERE w.name = c.name) ORDER BY i LIMIT 1;
DROP TABLE group_articles;
DROP TABLE groups;

CREATE TABLE concepts (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
    aliases       TEXT NOT NULL DEFAULT '[]',
    definition    TEXT NOT NULL DEFAULT '',
    edge_cases    TEXT NOT NULL DEFAULT '',
    source_refs   TEXT NOT NULL DEFAULT '[]',
    last_seen_at  INTEGER,
    interval_days INTEGER NOT NULL DEFAULT 1,
    encounters    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

ALTER TABLE vocab_entries ADD COLUMN last_seen_at INTEGER;
ALTER TABLE vocab_entries ADD COLUMN interval_days INTEGER NOT NULL DEFAULT 1;
ALTER TABLE vocab_entries ADD COLUMN encounters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vocab_entries ADD COLUMN clean_reads INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vocab_entries ADD COLUMN auto_candidate INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vocab_entries ADD COLUMN graduated INTEGER NOT NULL DEFAULT 0;
