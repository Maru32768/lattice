//! JSON export (§17): articles, their translations, summaries, memos, stickies, workbenches with their pads, concepts,
//! study sites, vocabulary with its review state, and chat, in an open format, so none of it lives only in this database or at an LLM provider. One JSON object per line,
//! gzip-compressed, written article by article: 10^5 articles never sit in memory at once.
//! Left out: settings (API keys and other secrets), raw HTML snapshots, image bytes, embeddings
//! and jobs; the database backup has the snapshots, images and embeddings. Image blocks carry
//! `image_hash` (sha256 of the stored bytes) when the image was saved.

use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::OptionalExtension;
use serde_json::{Value, json};

use crate::store::Store;
use crate::{concepts, msg, stickies, study_sites, vocab, workbenches};

pub const FORMAT: &str = "lattice-export/1";

fn err(e: impl ToString) -> String {
    e.to_string()
}

/// `v`'s fields with `"type": kind`.
fn typed(kind: &str, v: impl serde::Serialize) -> Result<Value, String> {
    let mut v = serde_json::to_value(v).map_err(err)?;
    v.as_object_mut().ok_or("not an object")?.insert("type".into(), kind.into());
    Ok(v)
}

fn line(out: &mut impl Write, v: &Value) -> Result<(), String> {
    serde_json::to_writer(&mut *out, v).map_err(err)?;
    out.write_all(b"\n").map_err(err)
}

/// Blocks in order, each with the newest translation per target language whose source is the
/// block's current text (as the reader shows it).
const BLOCKS: &str = "SELECT json_group_array(json_object(
        'ordinal', b.ordinal, 'kind', b.kind, 'text', b.text,
        'inlines', json(coalesce(b.inlines, '[]')), 'attrs', json(coalesce(b.attrs, '{}')),
        'image_hash', (SELECT ai.hash FROM article_images ai WHERE ai.article_id = b.article_id AND ai.src = json_extract(b.attrs, '$.src')),
        'translations', json((SELECT json_group_array(json_object(
            'target_language', st.target_language, 'text', st.text, 'units', json(st.units),
            'provider', st.provider, 'model', st.model, 'prompt_version', st.prompt_version, 'created_at', st.created_at))
            FROM segment_translations st WHERE st.id IN (
                SELECT max(id) FROM segment_translations WHERE source_hash = b.text_hash GROUP BY target_language))))
        ORDER BY b.ordinal)
    FROM blocks b WHERE b.article_id = ?1";

/// Every summary ever made; `stale` ones predate the current extraction.
const SUMMARIES: &str = "SELECT json_group_array(json_object(
        'type', s.type, 'text', s.text, 'stale', json(iif(s.source_hash IS a.content_hash, 'false', 'true')),
        'provider', s.provider, 'model', s.model, 'prompt_version', s.prompt_version, 'created_at', s.created_at)
        ORDER BY s.id)
    FROM summaries s JOIN articles a ON a.id = s.article_id WHERE s.article_id = ?1";

/// Writes the export as JSON lines: a header (`format`), then `feed_folder`, `feed` (with its
/// `folder_id`), `workbench`, `article`, `concept`, `study_site`, `vocab` and
/// `chat_thread` objects; each article lists the ids of the named workbenches it is on (`groups`). `group` limits it to
/// that workbench's articles (and that workbench), without the rest, which is not the workbench's.
/// Returns the number of articles written.
// shortcut: not a snapshot (the store lock is taken per article so jobs and the UI keep going);
// changes made during an export may be half in it. Export from a `backup_to` copy if that matters.
pub fn export_to(store: &Store, out: &mut impl Write, group: Option<i64>) -> Result<usize, String> {
    let groups = workbenches::list(store)?
        .into_iter()
        .filter(|w| group.is_none_or(|g| w.id == g && !w.is_scratch))
        .map(|w| typed("workbench", w))
        .collect::<Result<Vec<_>, _>>()?;
    if group.is_some() && groups.is_empty() {
        return Err(msg!("groups.notFound"));
    }
    let exported_at: String = store.conn().query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0)).map_err(err)?;
    let mut header = json!({"format": FORMAT, "exported_at": exported_at});
    if let Some(id) = group {
        header["group"] = id.into();
    }
    line(out, &header)?;

    let feeds: Vec<Value> = {
        let c = store.conn();
        let mut st = c.prepare("SELECT id, url, title, site_url, created_at, folder_id FROM feeds ORDER BY id").map_err(err)?;
        st.query_map([], |r| {
            Ok(json!({"type": "feed", "id": r.get::<_, i64>(0)?, "url": r.get::<_, String>(1)?, "title": r.get::<_, Option<String>>(2)?,
                      "site_url": r.get::<_, Option<String>>(3)?, "created_at": r.get::<_, String>(4)?, "folder_id": r.get::<_, Option<i64>>(5)?}))
        })
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?
    };
    let folders: Vec<Value> = {
        let c = store.conn();
        let mut st = c.prepare("SELECT id, name, position, created_at FROM feed_folders ORDER BY position, id").map_err(err)?;
        st.query_map([], |r| {
            Ok(json!({"type": "feed_folder", "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "position": r.get::<_, i64>(2)?,
                      "created_at": r.get::<_, String>(3)?}))
        })
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?
    };
    for v in folders.iter().chain(&feeds).chain(&groups) {
        line(out, v)?;
    }

    let ids: Vec<i64> = {
        let c = store.conn();
        let mut st = c
            .prepare("SELECT id FROM articles WHERE ?1 IS NULL OR id IN (SELECT article_id FROM workbench_articles WHERE workbench_id = ?1) ORDER BY id")
            .map_err(err)?;
        st.query_map([group], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?
    };
    let mut n = 0;
    for id in ids {
        let Some(article) = store.article_row(id).map_err(err)? else {
            continue;
        }; // deleted meanwhile
        let (blocks, summaries, stickies, note): (String, String, String, Option<Value>) = {
            let c = store.conn();
            let q = |sql: &str| c.query_row(sql, [id], |r| r.get::<_, String>(0)).map_err(err);
            let note = c
                .query_row("SELECT body, updated_at FROM article_notes WHERE article_id = ?1 AND body <> ''", [id], |r| {
                    Ok(json!({"text": r.get::<_, String>(0)?, "updated_at": r.get::<_, String>(1)?}))
                })
                .optional()
                .map_err(err)?;
            (q(BLOCKS)?, q(SUMMARIES)?, q(stickies::EXPORT)?, note)
        };
        let mut v = json!({"type": "article"});
        v.as_object_mut().expect("object").extend(serde_json::to_value(article).map_err(err)?.as_object().cloned().unwrap_or_default());
        v["blocks"] = serde_json::from_str(&blocks).map_err(err)?;
        v["summaries"] = serde_json::from_str(&summaries).map_err(err)?;
        v["stickies"] = serde_json::from_str(&stickies).map_err(err)?;
        v["note"] = note.unwrap_or(Value::Null);
        line(out, &v)?;
        n += 1;
    }

    if group.is_some() {
        return Ok(n);
    }
    for v in concepts::list(store)?.into_iter().map(|c| typed("concept", c)) {
        line(out, &v?)?;
    }
    for v in study_sites::list(store)?.into_iter().map(|s| typed("study_site", s)) {
        line(out, &v?)?;
    }
    for v in vocab::list(store)?.into_iter().rev().map(|e| typed("vocab", e)) {
        line(out, &v?)?;
    }
    for t in store.chat_threads().map_err(err)? {
        let messages = store.chat_messages(t.id).map_err(err)?;
        line(out, &json!({"type": "chat_thread", "id": t.id, "title": t.title, "updated_at": t.updated_at, "llm": t.llm, "messages": messages}))?;
    }
    Ok(n)
}

/// Writes `lattice-export-<UTC>.jsonl.gz` into `dir` and returns its path. A failed export
/// leaves no partial file behind.
pub fn export_file(store: &Store, dir: &Path, group: Option<i64>) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(err)?;
    let stamp: String = store.conn().query_row("SELECT strftime('%Y%m%dT%H%M%SZ','now')", [], |r| r.get(0)).map_err(err)?;
    let stamp = match group {
        Some(g) => format!("group{g}-{stamp}"),
        None => stamp,
    };
    let path = dir.join(format!("lattice-export-{stamp}.jsonl.gz"));
    let part = dir.join(format!("lattice-export-{stamp}.part"));
    let write = || -> Result<usize, String> {
        let file = std::io::BufWriter::new(std::fs::File::create(&part).map_err(err)?);
        let mut gz = flate2::write::GzEncoder::new(file, flate2::Compression::default());
        let n = export_to(store, &mut gz, group)?;
        gz.finish().map_err(err)?.into_inner().map_err(err)?.sync_all().map_err(err)?;
        std::fs::rename(&part, &path).map_err(err)?;
        Ok(n)
    };
    match write() {
        Ok(n) => {
            log::info!("exported {n} articles to {}", path.display());
            Ok(path)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            Err(e)
        }
    }
}

/// Writes `json` (the keyboard shortcuts, which the UI keeps) to `lattice-shortcuts-<UTC>.json` in `dir` and returns its path.
pub fn export_shortcuts(store: &Store, dir: &Path, json: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(err)?;
    let stamp: String = store.conn().query_row("SELECT strftime('%Y%m%dT%H%M%SZ','now')", [], |r| r.get(0)).map_err(err)?;
    let path = dir.join(format!("lattice-shortcuts-{stamp}.json"));
    std::fs::write(&path, json).map_err(err)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fetch::Fetched;
    use crate::ingest::store_fetched;
    use crate::segments::{Unit, source_hash};
    use crate::store::SECRET_PREFIX;

    #[test]
    fn exports_articles_translations_and_chat_without_secrets_or_html() {
        let s = Store::open_in_memory().unwrap();
        let url = "https://example.com/a";
        let (id, _) = s.upsert_pending(url, url, "example.com").unwrap();
        let html = "<html><head><title>Post</title></head><body><article><h2>Intro</h2><p>Snapshot isolation permits <code>write skew</code>, which serializable snapshot isolation prevents at commit time. Padding so readability keeps it.</p></article></body></html>";
        store_fetched(&s, id, &Fetched { final_url: url.into(), status: 200, content_type: None, html: html.into() }).unwrap();
        s.add_tag(id, "mvcc").unwrap();
        let units = [Unit { source: "Intro".into(), translation: "旧訳".into() }];
        let newer = [Unit { source: "Intro".into(), translation: "はじめに".into() }];
        let hash = source_hash("Intro");
        s.insert_segments("ja", "v1", None, &[(hash.as_str(), &units[..], "fake", None)]).unwrap();
        s.insert_segments("ja", "v1", None, &[(hash.as_str(), &newer[..], "fake", Some("m"))]).unwrap();
        s.insert_summary(id, "normal", "要約", None, "old-hash", "fake", None, "s1").unwrap();
        s.set_note(id, "SSI と比べる", 0).unwrap();
        assert_eq!(s.get_article(id, "ja").unwrap().unwrap().note.body, "SSI と比べる");
        s.set_setting(&format!("{SECRET_PREFIX}openai"), Some("sk-TOPSECRET")).unwrap();
        s.exec_for_test(&format!(
            "INSERT INTO chat_threads (id, title, llm) VALUES (1, 'q', '{{\"kind\":\"gemini\",\"model\":null}}');
             INSERT INTO chat_messages (thread_id, question, answer, citations, scope, mode, prompt_version)
             VALUES (1, 'what?', 'answer [1]', '[]', '{{\"kind\":\"article\",\"id\":{id}}}', 'full', 'c1');"
        ));
        let para: i64 = s.conn().query_row("SELECT id FROM blocks WHERE article_id = ?1 AND ordinal = 1", [id], |r| r.get(0)).unwrap();
        s.exec_for_test(&format!(
            "INSERT INTO stickies (id, article_id, block_id, origin, kind, quote) VALUES (1, {id}, {para}, 'text', 'question', 'write skew'), (2, {id}, NULL, 'answer', 'term', 'SSI');
             INSERT INTO sticky_messages (sticky_id, question, answer, citations, provider, prompt_version) VALUES
                 (1, 'なぜ？', '答え [1]', '[{{\"n\":1}}]', 'fake', 'sticky-v1'), (2, '', '用語の答え', '[]', 'fake', 'sticky-v1');"
        ));

        let mut out = Vec::new();
        assert_eq!(export_to(&s, &mut out, None).unwrap(), 1);
        let text = String::from_utf8(out).unwrap();
        assert!(!text.contains("sk-TOPSECRET") && !text.contains("<article>"), "{text}");
        let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines[0]["format"], FORMAT);
        assert_eq!((lines[1]["type"].as_str(), lines[1]["is_scratch"].as_bool()), (Some("workbench"), Some(true)), "the scratch desk");
        let article = lines.iter().find(|l| l["type"] == "article").unwrap();
        assert_eq!(article["note"]["text"], "SSI と比べる");
        let a = &lines[2];
        assert_eq!((a["type"].as_str(), a["title"].as_str(), a["tags"].clone()), (Some("article"), Some("Post"), json!(["mvcc"])));
        let intro = &a["blocks"][0];
        assert_eq!((intro["kind"].as_str(), intro["text"].as_str()), (Some("heading"), Some("Intro")));
        assert_eq!(
            intro["translations"],
            json!([{"target_language": "ja", "text": "はじめに", "units": [{"source": "Intro", "translation": "はじめに"}],
            "provider": "fake", "model": "m", "prompt_version": "v1", "created_at": intro["translations"][0]["created_at"]}])
        );
        assert_eq!(a["blocks"][1]["inlines"][1], json!({"t": "code", "v": "write skew"}));
        assert_eq!((a["summaries"][0]["text"].as_str(), a["summaries"][0]["stale"].as_bool()), (Some("要約"), Some(true)));
        let stickies = a["stickies"].as_array().unwrap();
        assert_eq!((stickies.len(), stickies[0]["kind"].as_str(), stickies[0]["quote"].as_str()), (2, Some("question"), Some("write skew")));
        assert_eq!((stickies[0]["block_ordinal"].as_i64(), &stickies[1]["block_ordinal"]), (Some(1), &Value::Null), "the block as its ordinal");
        assert_eq!((&stickies[0]["origin"], &stickies[1]["origin"]), (&json!("text"), &json!("answer")), "of an answer that is gone");
        assert_eq!(
            stickies[0]["messages"],
            json!([{"question": "なぜ？", "answer": "答え [1]", "citations": [{"n": 1}], "provider": "fake", "model": null, "prompt_version": "sticky-v1",
                    "created_at": stickies[0]["messages"][0]["created_at"]}])
        );
        assert_eq!(stickies[1]["messages"][0]["answer"], "用語の答え");
        let chat = &lines[3];
        assert_eq!((chat["type"].as_str(), chat["messages"][0]["answer"].as_str()), (Some("chat_thread"), Some("answer [1]")));
        assert_eq!(chat["llm"], json!({"kind": "gemini", "model": null}));
        assert_eq!(lines.len(), 4);
    }

    #[test]
    fn a_group_export_has_its_articles_and_every_article_its_groups() {
        let s = Store::open_in_memory().unwrap();
        for u in ["https://a.dev/1", "https://a.dev/2"] {
            s.upsert_pending(u, u, "a.dev").unwrap();
        }
        let g = crate::groups::create(&s, "Paper").unwrap();
        let other = crate::groups::create(&s, "Other").unwrap();
        crate::groups::add(&s, g, &[2]).unwrap();
        crate::groups::add(&s, other, &[1, 2]).unwrap();
        s.exec_for_test("INSERT INTO chat_threads (id, title) VALUES (1, 'q');");
        let export = |group| {
            let mut out = Vec::new();
            let n = export_to(&s, &mut out, group).unwrap();
            (n, String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).collect::<Vec<_>>())
        };
        let (n, lines) = export(Some(g));
        assert_eq!((n, lines[0]["group"].as_i64()), (1, Some(g)));
        let kinds = lines[1..].iter().map(|l| (l["type"].as_str().unwrap(), l["id"].as_i64().unwrap())).collect::<Vec<_>>();
        assert_eq!(kinds, [("workbench", g), ("article", 2)], "no chats, no other workbenches or articles");
        assert_eq!((lines[1]["name"].as_str(), lines[2]["groups"].clone()), (Some("Paper"), json!([g, other])));
        let (n, lines) = export(None);
        assert_eq!((n, lines.iter().filter(|l| l["type"] == "workbench").count(), lines.last().unwrap()["type"].as_str()), (2, 3, Some("chat_thread")));
        assert!(export_to(&s, &mut Vec::new(), Some(999)).is_err());
        let scratch = crate::workbenches::scratch(&s).unwrap().id;
        assert!(export_to(&s, &mut Vec::new(), Some(scratch)).is_err(), "the scratch desk is not a group");
    }

    #[test]
    fn exports_the_users_desks_concepts_study_sites_and_vocab_review_state() {
        let s = Store::open_in_memory().unwrap();
        let desk = crate::workbenches::create(&s, "Isolation").unwrap();
        crate::workbenches::append_pad(&s, desk, "compare SSI").unwrap();
        let scratch = crate::workbenches::scratch(&s).unwrap().id;
        crate::workbenches::append_pad(&s, scratch, "today").unwrap();
        let input = crate::concepts::ConceptInput { name: "Write skew".into(), definition: "Two snapshots miss each other".into(), ..Default::default() };
        let concept = crate::concepts::create(&s, &input).unwrap();
        crate::concepts::record_encounter(&s, concept, true, 1_000).unwrap();
        let site = crate::study_sites::create(&s, "Book", "https://a.dev/book/", Default::default()).unwrap();
        crate::study_sites::set_resume_url(&s, site, Some("https://a.dev/book/ch2")).unwrap();
        s.exec_for_test(
            "INSERT INTO vocab_entries (id, headword, state, last_seen_at, interval_days, encounters, clean_reads, auto_candidate, graduated)
             VALUES (1, 'skew', 'ready', 1000, 4, 3, 2, 1, 0);",
        );
        let mut out = Vec::new();
        export_to(&s, &mut out, None).unwrap();
        let lines: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        let of = |t: &str| lines.iter().filter(|l| l["type"] == t).cloned().collect::<Vec<_>>();
        let desks = of("workbench").iter().map(|w| (w["id"].as_i64().unwrap(), w["pad_body"].clone(), w["is_scratch"].clone())).collect::<Vec<_>>();
        assert_eq!(desks, [(scratch, json!("today"), json!(true)), (desk, json!("compare SSI"), json!(false))]);
        let c = &of("concept")[0];
        assert_eq!(
            (&c["id"], &c["definition"], &c["encounters"], &c["last_seen_at"]),
            (&json!(concept), &json!("Two snapshots miss each other"), &json!(1), &json!(1_000))
        );
        let site = &of("study_site")[0];
        assert_eq!((&site["url_prefix"], &site["resume_url"]), (&json!("https://a.dev/book/"), &json!("https://a.dev/book/ch2")));
        let v = &of("vocab")[0];
        assert_eq!(
            [&v["headword"], &v["last_seen_at"], &v["interval_days"], &v["encounters"], &v["clean_reads"], &v["auto_candidate"], &v["graduated"]],
            [&json!("skew"), &json!(1000), &json!(4), &json!(3), &json!(2), &json!(true), &json!(false)]
        );
    }

    #[test]
    fn a_blank_memo_is_exported_as_none() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://a.dev/1", "https://a.dev/1", "a.dev").unwrap();
        s.set_note(id, "cleared later", 0).unwrap();
        s.set_note(id, "", 1).unwrap();
        let mut out = Vec::new();
        export_to(&s, &mut out, None).unwrap();
        let text = String::from_utf8(out).unwrap();
        let article = text.lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).find(|l| l["type"] == "article").unwrap();
        assert_eq!(article["note"], Value::Null);
    }

    #[test]
    fn feeds_carry_their_folder() {
        let s = Store::open_in_memory().unwrap();
        let folder = crate::feed_folders::create(&s, "TechFeed").unwrap();
        let (feed, _) = crate::feeds::add(&s, "https://a.dev/feed", Some(folder)).unwrap();
        let mut out = Vec::new();
        export_to(&s, &mut out, None).unwrap();
        let lines: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!((lines[1]["type"].as_str(), lines[1]["name"].as_str()), (Some("feed_folder"), Some("TechFeed")));
        assert_eq!((lines[2]["id"].as_i64(), lines[2]["folder_id"].as_i64()), (Some(feed), Some(folder)));
    }

    #[test]
    fn shortcuts_are_written_as_given_to_a_stamped_file_in_a_new_folder() {
        let s = Store::open_in_memory().unwrap();
        let dir = std::env::temp_dir().join(format!("lattice-shortcuts-test-{}", std::process::id())).join("exports");
        let json = "{\n  \"format\": \"lattice.shortcuts\",\n  \"version\": 2,\n  \"next\": [\n    \"N\"\n  ]\n}";
        let path = export_shortcuts(&s, &dir, json).unwrap();
        let written = std::fs::read_to_string(&path);
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
        assert_eq!(written.unwrap(), json);
        assert_eq!(path.parent(), Some(dir.as_path()));
        let name = path.file_name().unwrap().to_str().unwrap();
        let stamp = name.strip_prefix("lattice-shortcuts-").and_then(|n| n.strip_suffix(".json")).unwrap();
        assert!(stamp.len() == 16 && stamp.as_bytes()[8] == b'T' && stamp.ends_with('Z'), "{name}");
    }
}
