-- Genres, difficulty, multiple-choice quizzes and their SM-2 review go; classification only adds tags.
DELETE FROM processing_jobs WHERE type = 'quiz';
DROP TABLE IF EXISTS review_log;
DROP TABLE IF EXISTS review_cards;
DROP TABLE IF EXISTS quiz_questions;
DROP TABLE IF EXISTS quizzes;
DROP TABLE IF EXISTS vocab_log;
DROP TABLE IF EXISTS vocab_cards;
DROP TABLE IF EXISTS classifications;
DROP INDEX IF EXISTS articles_genre;
-- DROP COLUMN refuses a column with a REFERENCES clause, and rebuilding articles would cascade into every table
-- that references it (foreign_keys cannot be turned off inside the migration's transaction). Removing a foreign
-- key leaves the stored rows as they are, so the clause is cut from the schema text first (lang_altertable.html#otheralter).
PRAGMA writable_schema = ON;
UPDATE sqlite_schema SET sql = replace(sql, 'genre_id INTEGER REFERENCES genres(id) ON DELETE SET NULL', 'genre_id INTEGER')
    WHERE type = 'table' AND name = 'articles';
PRAGMA writable_schema = RESET;
ALTER TABLE articles DROP COLUMN genre_id;
ALTER TABLE articles DROP COLUMN genre_source;
ALTER TABLE articles DROP COLUMN difficulty;
ALTER TABLE articles DROP COLUMN difficulty_source;
DROP TABLE IF EXISTS genres;
