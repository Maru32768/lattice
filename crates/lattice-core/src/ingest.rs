//! URL -> fetch -> extract -> store. Failures are recorded on the article, not raised:
//! a failed article stays visible and saving the same URL again retries it. A PDF worker
//! that did not start is raised as well, so that the job tries again.

use crate::extract::{EXTRACTION_VERSION, extract};
use crate::fetch::{Fetched, HttpClient, Resource, fetch_resource};
use crate::store::{ArticleKind, Reextracted, Store, THIN_TEXT_CHARS};
use crate::url_norm::normalize;
use quick_xml::escape::escape;
use rusqlite::{OptionalExtension, params};
use ts_rs::TS;

pub const JOB_TYPE: &str = "ingest";

pub async fn save_url(store: &Store, client: &HttpClient, url: &str) -> Result<i64, String> {
    let norm = normalize(url)?;
    let domain = norm.host_str().unwrap_or_default().to_string();
    let (id, needs_work) = store.upsert_pending(url.trim(), norm.as_str(), &domain).map_err(|e| e.to_string())?;
    if !needs_work {
        return Ok(id);
    }
    // Through the queue though fetched here: if the app ends during the fetch, the job brings the article back
    // instead of leaving it 取得中 for good. Not claimed, a runner has it or this host is busy, and finds it saved.
    store.enqueue_job(JOB_TYPE, id, "{}", &format!("{JOB_TYPE}:{id}")).map_err(|e| e.to_string())?;
    let job = store.claim_article_job(&[JOB_TYPE], id).map_err(|e| e.to_string())?;
    let saved = crate::jobs::catch_panic(fetch_into(store, client, id, url.trim())).await;
    if let Some(job) = job {
        crate::jobs::finish(store, job.id, saved.as_ref().err().map(String::as_str)).await?;
    }
    saved
}

/// Background half of bulk import: fetches an article registered by `enqueue_urls`. A long queue
/// serialized per host can run this well after the user saved the page from the browser or the
/// palette: that save must stay, whatever the server answers now. So asked before and after the fetch.
pub async fn process(store: &Store, client: &HttpClient, article_id: i64) -> Result<i64, String> {
    let url = store.article_url(article_id).map_err(|e| e.to_string())?.ok_or("article no longer exists")?;
    if !store.needs_fetch(article_id).map_err(|e| e.to_string())? {
        return Ok(article_id);
    }
    let fetched = fetch_resource(client, &url).await;
    if !store.needs_fetch(article_id).map_err(|e| e.to_string())? {
        return Ok(article_id);
    }
    store_fetch_result(store, article_id, fetched)
}

/// A page that is refused (bot protection answers 403 to anything but a browser) or has no
/// text falls back to the feed entry's copy, when its feed carries one.
async fn fetch_into(store: &Store, client: &HttpClient, id: i64, url: &str) -> Result<i64, String> {
    store_fetch_result(store, id, fetch_resource(client, url).await)
}

/// Network-free half of `fetch_into`, also used by tests.
pub(crate) fn store_fetch_result(store: &Store, id: i64, fetched: Result<Resource, String>) -> Result<i64, String> {
    match fetched {
        Ok(fetched) => {
            let id = match fetched {
                Resource::Page(page) => store_fetched(store, id, &page)?,
                Resource::Pdf { final_url, bytes } => crate::pdf::store_fetched(store, id, &final_url, &bytes)?,
            };
            from_feed(store, id, None)?;
            Ok(id)
        }
        Err(e) => {
            store.record_fetch_failure(id, &e).map_err(|e| e.to_string())?;
            from_feed(store, id, Some(&e))?;
            Ok(id)
        }
    }
}

/// Marks snapshots holding a feed entry's own HTML (`feed_items.content`), not the page.
pub const FEED_CONTENT_TYPE: &str = "text/html; source=feed";

/// Stores the article's feed entry content through the normal pipeline (it is as untrusted as
/// any page) when the article has nothing better: no text, a thin one, or an earlier feed copy.
/// `page_error` stays as `last_error` to say why. Returns whether it stored anything.
fn from_feed(store: &Store, id: i64, page_error: Option<&str>) -> Result<bool, String> {
    let row: Option<(String, Option<String>, Vec<u8>, i64)> = store
        .conn()
        .query_row(
            "SELECT a.original_url, i.title, i.content,
                    CASE WHEN a.extraction_status = 'ok' AND (SELECT content_type FROM snapshots
                              WHERE article_id = a.id ORDER BY id DESC LIMIT 1) IS NOT ?2
                         THEN coalesce(a.text_length, 0) ELSE -1 END
             FROM articles a JOIN feed_items i ON i.feed_id = a.feed_id AND i.normalized_url = a.normalized_url
             WHERE a.id = ?1 AND i.content IS NOT NULL",
            rusqlite::params![id, FEED_CONTENT_TYPE],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((url, title, content, current)) = row.filter(|r| r.3 < THIN_TEXT_CHARS) else {
        return Ok(false);
    };
    let content = crate::store::inflate("deflate", &content).map_err(|e| e.to_string())?;
    let html = format!("<html><head><title>{}</title></head><body><article>{content}</article></body></html>", escape(title.as_deref().unwrap_or("")));
    let Ok(ir) = extract(&html, &url) else {
        return Ok(false);
    };
    if ir.blocks.iter().map(|b| b.text.chars().count() as i64).sum::<i64>() <= current {
        return Ok(false);
    }
    let id = store_fetched(store, id, &Fetched { final_url: url, status: 200, content_type: Some(FEED_CONTENT_TYPE.into()), html })?;
    // The entry's title is exact; Readability would cut "Title — Part II" at the dash as a site name.
    store
        .conn()
        .execute(
            "UPDATE articles SET title = iif(auto_title IS NULL, coalesce(?2, title), title),
             auto_title = iif(auto_title IS NULL, NULL, coalesce(?2, auto_title)), last_error = coalesce(?3, last_error) WHERE id = ?1",
            rusqlite::params![id, title, page_error],
        )
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[derive(Debug, Default, PartialEq, serde::Serialize, TS)]
#[ts(export)]
pub struct ImportSummary {
    pub found: usize,
    pub queued: usize,
    pub existing: usize,
    pub invalid: usize,
    /// The articles the valid URLs are (new and already saved), in order.
    pub ids: Vec<i64>,
}

/// Registers every URL as a pending article and queues a fetch job for those not yet saved.
/// Invalid URLs are counted, not fatal.
pub fn enqueue_urls(store: &Store, urls: &[String]) -> Result<ImportSummary, String> {
    enqueue_urls_as(store, urls, ArticleKind::Library)
}

/// `enqueue_urls` saving new articles as `kind` (a feed's go to the inbox).
pub fn enqueue_urls_as(store: &Store, urls: &[String], kind: ArticleKind) -> Result<ImportSummary, String> {
    let mut s = ImportSummary { found: urls.len(), ..Default::default() };
    for url in urls {
        let Ok(norm) = normalize(url) else {
            s.invalid += 1;
            continue;
        };
        let domain = norm.host_str().unwrap_or_default();
        let (id, needs_work) = store.upsert_pending_as(url, norm.as_str(), domain, kind).map_err(|e| e.to_string())?;
        s.ids.push(id);
        if needs_work {
            store.enqueue_job(JOB_TYPE, id, "{}", &format!("{JOB_TYPE}:{id}")).map_err(|e| e.to_string())?;
            s.queued += 1;
        } else {
            s.existing += 1;
        }
    }
    Ok(s)
}

/// Pulls http(s) URLs out of any text: URL lists, bookmarks HTML, CSV, JSON, Markdown.
/// Order is kept and duplicates (by normalized URL) dropped.
pub fn extract_urls(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut rest = text;
    while let Some(start) = rest.find("http") {
        let tail = &rest[start..];
        if !(tail.starts_with("https://") || tail.starts_with("http://")) {
            rest = &tail[4..];
            continue;
        }
        let end = tail.find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '`' | ',' | '|' | '{' | '}')).unwrap_or(tail.len());
        let mut url = tail[..end].replace("&amp;", "&");
        // Trailing punctuation belongs to the surrounding prose; a ')' only if unbalanced (Markdown links).
        loop {
            let unbalanced = url.ends_with(')') && url.matches('(').count() < url.matches(')').count();
            if url.ends_with(['.', ';', ':', '!', '?', ']']) || unbalanced {
                url.pop();
            } else {
                break;
            }
        }
        if let Ok(norm) = normalize(&url)
            && seen.insert(norm.to_string())
        {
            out.push(url);
        }
        rest = &tail[end.max(1)..];
    }
    out
}

/// Network-free half of the pipeline, also used by tests.
pub fn store_fetched(store: &Store, id: i64, fetched: &Fetched) -> Result<i64, String> {
    extract_into(store, id, &fetched.html, &fetched.final_url, Some(fetched))
}

/// Saves the DOM of a page as rendered in the in-app browser: JS-built pages have little or
/// no content in their server HTML. Always re-extracts, since the user asked for this rendering.
pub fn save_rendered(store: &Store, url: &str, html: String) -> Result<i64, String> {
    let norm = normalize(url)?;
    let domain = norm.host_str().unwrap_or_default().to_string();
    let (id, _) = store.upsert_pending(url, norm.as_str(), &domain).map_err(|e| e.to_string())?;
    let fetched = Fetched { final_url: url.to_string(), status: 200, content_type: Some(RENDERED_CONTENT_TYPE.into()), html };
    store_fetched(store, id, &fetched)
}

/// Marks snapshots taken from the browser's DOM rather than fetched from the server.
pub const RENDERED_CONTENT_TYPE: &str = "text/html; source=webview";

/// Re-runs extraction on the newest stored snapshot: no network, and blocks whose text is
/// unchanged keep their ids (and with them embeddings and search hits).
pub fn reextract(store: &Store, id: i64) -> Result<i64, String> {
    let snap = store.latest_snapshot(id).map_err(|e| e.to_string())?.ok_or("no stored snapshot to re-extract")?;
    if snap.content_type.as_deref() == Some(crate::pdf::CONTENT_TYPE) {
        return crate::pdf::reextract(store, id, &snap.body);
    }
    if snap.content_type.as_deref() == Some(crate::epub::CONTENT_TYPE) {
        return crate::epub::reextract(store, id, &snap.body);
    }
    if crate::markdown::is_local(&snap.final_url) {
        return crate::markdown::reextract(store, id, &snap.html());
    }
    extract_into(store, id, &snap.html(), &snap.final_url, None)
}

/// Re-extracts an article that an older extractor read, from its stored page: what a newer one keeps (images inside
/// paragraphs, since version 3) reaches the articles saved before it. A local job without network or LLM, which may queue
/// paid work in one case: an article translated before, whose paragraphs now break otherwise, gets them translated if
/// translation is automatic.
pub const REEXTRACT_JOB: &str = "reextract";

/// At startup: every web page extracted by an older `EXTRACTION_VERSION`. Returns the number of jobs queued.
pub fn enqueue_outdated(store: &Store) -> Result<usize, String> {
    let ids: Vec<i64> = {
        let c = store.read_conn();
        let mut st = c.prepare("SELECT id FROM articles WHERE extraction_status = 'ok' AND extraction_version < ?1 ORDER BY id").map_err(|e| e.to_string())?;
        st.query_map([EXTRACTION_VERSION], |r| r.get(0)).map_err(|e| e.to_string())?.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    if ids.is_empty() {
        return Ok(0);
    }
    // Chunk writes so an EXTRACTION_VERSION bump across tens of thousands of articles never holds the write lock for seconds.
    let mut queued = 0usize;
    for chunk in ids.chunks(500) {
        let ids_json = serde_json::to_string(chunk).expect("json serializes");
        let mut c = store.conn();
        let tx = c.transaction().map_err(|e| e.to_string())?;
        queued += tx
            .execute(
                "INSERT INTO processing_jobs (type, article_id, params, dedup_key)
                 SELECT ?1, a.id, '{}', ?1 || ':' || a.id
                 FROM articles a
                 WHERE a.id IN (SELECT value FROM json_each(?2))
                   AND a.extraction_status = 'ok' AND a.extraction_version < ?3
                 ON CONFLICT(dedup_key) DO UPDATE SET status = 'pending', attempt_count = 0, last_error = NULL, next_run_at = NULL
                 WHERE status IN ('succeeded', 'failed')",
                params![REEXTRACT_JOB, ids_json, EXTRACTION_VERSION],
            )
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(queued)
}

/// The job. A page that does not read now (gone, damaged, or no longer extracting) keeps the article as it is: what it
/// has is better than nothing, and trying again would not change that. PDFs and Markdown have extractors of their own,
/// which this version says nothing about; an EPUB's chapters go through this extractor's segmentation, so it reads them again.
pub fn reextract_outdated(store: &Store, id: i64) -> Result<(), String> {
    let err = |e: rusqlite::Error| e.to_string();
    let keep_as_is =
        || store.conn().execute("UPDATE articles SET extraction_version = ?2 WHERE id = ?1", params![id, EXTRACTION_VERSION]).map(drop).map_err(err);
    let snap = match store.latest_snapshot(id) {
        Ok(snap) => snap,
        // A page that cannot be decoded will not decode next time. Anything else (the CLI holding the database) is tried again.
        Err(rusqlite::Error::FromSqlConversionFailure(..)) => None,
        Err(e) => return Err(e.to_string()),
    };
    let ir = snap.and_then(|s| match s.content_type.as_deref() {
        Some(crate::epub::CONTENT_TYPE) => crate::epub::to_ir(&s.body, None).ok(),
        Some(crate::pdf::CONTENT_TYPE) => None,
        _ if crate::markdown::is_local(&s.final_url) => None,
        _ => extract(&s.html(), &s.final_url).ok(),
    });
    let Some(ir) = ir else {
        return keep_as_is();
    };
    // shortcut: these follow the save, outside its transaction. One that fails (the database held past its timeout) fails
    // the job, and its retry finds the article saved: the images are queued again at the next start (enqueue_missing),
    // the translation when the article is next translated. Queue them in the save's transaction if that shows up.
    let key = crate::translate::article_target(store, id)?.key();
    if let Reextracted::Saved { retranslate } = store.save_reextraction(id, &ir, &key).map_err(err)? {
        crate::images::enqueue(store, id)?;
        if retranslate {
            crate::translate::enqueue_if_auto(store, id)?;
        }
    }
    Ok(())
}

fn extract_into(store: &Store, id: i64, html: &str, url: &str, snapshot: Option<&Fetched>) -> Result<i64, String> {
    let extracted = extract(html, url).map_err(|e| e.to_string());
    let canonical = extracted.as_ref().ok().and_then(|ir| ir.meta.canonical_url.as_deref()).and_then(|c| normalize(c).ok()).map(String::from);
    let id = store.save_fetched(id, snapshot, extracted, canonical.as_deref()).map_err(|e| e.to_string())?;
    crate::images::enqueue(store, id)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_urls_from_any_format() {
        let text = r#"https://a.dev/x?utm_source=feed
            <DT><A HREF="https://b.dev/post?id=1&amp;p=2" ADD_DATE="1">B</A>
            "c",https://c.dev/y,2024-01-01
            {"url": "https://d.dev/z"} see [docs](https://e.dev/wiki/Rust_(lang)) and https://f.dev/end.
            dup https://a.dev/x#frag ftp://nope.dev"#;
        assert_eq!(
            extract_urls(text),
            [
                "https://a.dev/x?utm_source=feed",
                "https://b.dev/post?id=1&p=2",
                "https://c.dev/y",
                "https://d.dev/z",
                "https://e.dev/wiki/Rust_(lang)",
                "https://f.dev/end",
            ]
        );
    }

    #[test]
    fn extracts_http_and_https_in_order_past_bare_words() {
        let text = "http://a.dev/1 says http is fine https://b.dev/2 httpd http://c.dev/3 http://a.dev/1";
        assert_eq!(extract_urls(text), ["http://a.dev/1", "https://b.dev/2", "http://c.dev/3"]);
    }

    #[test]
    fn enqueue_counts_and_is_idempotent() {
        let s = Store::open_in_memory().unwrap();
        let urls: Vec<String> = ["https://a.dev/1", "https://a.dev/2", "notaurl"].map(String::from).to_vec();
        assert_eq!(enqueue_urls(&s, &urls).unwrap(), ImportSummary { found: 3, queued: 2, existing: 0, invalid: 1, ids: vec![1, 2] });
        // Not yet fetched: queued again, but dedup_key keeps one job per article.
        assert_eq!(enqueue_urls(&s, &urls[..1]).unwrap().queued, 1);
        let first = s.claim_next_job(&[JOB_TYPE]).unwrap().unwrap();
        assert_eq!(first.article_id, Some(1));
        s.finish_job(first.id, None).unwrap();
        assert_eq!(s.claim_next_job(&[JOB_TYPE]).unwrap().unwrap().article_id, Some(2));
        assert!(s.claim_next_job(&[JOB_TYPE]).unwrap().is_none());
    }

    fn page(body: &str) -> Fetched {
        Fetched {
            final_url: "https://example.com/post".into(),
            status: 200,
            content_type: Some("text/html".into()),
            html: format!(
                r#"<html><head><title>T</title><link rel="canonical" href="https://example.com/post?utm_source=feed"></head><body><article>{body}</article></body></html>"#
            ),
        }
    }

    fn titles(s: &Store, id: i64) -> (Option<String>, Option<String>) {
        let a = s.article_row(id).unwrap().unwrap();
        (a.title, a.auto_title)
    }

    const BODY: &str = "<h2>Section</h2><p>Snapshot isolation prevents dirty reads but still permits write skew, which is why SSI exists. This sentence pads the paragraph so readability keeps it.</p>";

    #[test]
    fn a_renamed_article_keeps_its_name_through_refetches_and_a_blank_name_brings_back_the_found_one() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        s.set_title(id, " Part 2 ").unwrap();
        assert_eq!(titles(&s, id), (Some("Part 2".into()), Some("https://example.com/post".into())), "named before it has a title of its own");
        store_fetched(&s, id, &page(BODY)).unwrap();
        assert_eq!(titles(&s, id), (Some("Part 2".into()), Some("T".into())));
        let mut revised = page(BODY);
        revised.html = revised.html.replace("<title>T</title>", "<title>Revised</title>");
        store_fetched(&s, id, &revised).unwrap();
        assert_eq!(titles(&s, id), (Some("Part 2".into()), Some("Revised".into())), "a refetch updates the found title, not the name");
        s.set_title(id, "Part two").unwrap();
        assert_eq!(titles(&s, id), (Some("Part two".into()), Some("Revised".into())), "renaming again keeps the found title");
        s.set_title(id, "Revised").unwrap();
        assert_eq!(titles(&s, id), (Some("Revised".into()), None), "naming it the found title is not a name of its own");
        s.set_title(id, "Revised").unwrap();
        assert_eq!(titles(&s, id), (Some("Revised".into()), None), "nor is naming it what it is already called");
        s.set_title(id, "Part two").unwrap();
        s.set_title(id, "  ").unwrap();
        assert_eq!(titles(&s, id), (Some("Revised".into()), None));
        store_fetched(&s, id, &page(BODY)).unwrap();
        assert_eq!(titles(&s, id), (Some("T".into()), None), "without a name a refetch titles it again");
    }

    #[test]
    fn clearing_the_name_of_an_article_that_never_had_a_title_leaves_it_untitled() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        s.set_title(id, "Part 2").unwrap();
        s.set_title(id, "").unwrap();
        assert_eq!(titles(&s, id), (None, None));
    }

    #[test]
    fn clearing_the_title_of_an_article_never_renamed_keeps_its_title() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        store_fetched(&s, id, &page(BODY)).unwrap();
        s.set_title(id, "").unwrap();
        assert_eq!(titles(&s, id), (Some("T".into()), None));
    }

    #[test]
    fn stores_blocks_and_dedups() {
        let s = Store::open_in_memory().unwrap();
        let (id, needs) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        assert!(needs);
        assert_eq!(store_fetched(&s, id, &page(BODY)).unwrap(), id);

        let v = s.get_article(id, "ja").unwrap().unwrap();
        assert_eq!(v.article.extraction_status, "ok");
        assert_eq!(v.article.canonical_url.as_deref(), Some("https://example.com/post"));
        assert_eq!(v.blocks.len(), 2);
        assert_eq!(v.blocks[1].heading_id, Some(v.blocks[0].id));
        assert_eq!(s.latest_snapshot(id).unwrap().unwrap().html(), page(BODY).html, "snapshot round-trips through deflate");

        // Same URL again: already extracted, nothing to do.
        assert_eq!(s.upsert_pending("https://example.com/post#x", "https://example.com/post", "example.com").unwrap(), (id, false));

        // A short page reads alike on every URL (a paywall, a JS app's stub): its canonical does not merge it.
        let (stub, _) = s.upsert_pending("https://example.com/stub", "https://example.com/stub", "example.com").unwrap();
        assert_eq!(store_fetched(&s, stub, &page(BODY)).unwrap(), stub);
    }

    #[test]
    fn a_different_url_with_the_same_text_collapses_into_the_article_its_canonical_names() {
        let s = Store::open_in_memory().unwrap();
        let long: String = (0..5)
            .map(|n| format!("<p>Paragraph {n} says snapshot isolation prevents dirty reads but still permits write skew, which is why SSI exists.</p>"))
            .collect();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        assert_eq!(store_fetched(&s, id, &page(&long)).unwrap(), id);

        let (other, _) = s.upsert_pending("https://example.com/p?id=1", "https://example.com/p?id=1", "example.com").unwrap();
        // Its Page view translated the page while it was still being fetched.
        let units = [crate::segments::Unit { source: "A sidebar".into(), translation: "サイドバー".into() }];
        s.insert_segments("ja", "v", Some(other), &[(crate::store::sha256_hex("A sidebar").as_str(), &units[..], "p", None)]).unwrap();
        s.set_title(other, "My name").unwrap();
        use crate::concepts::{ConceptInput, ConceptSourceRef};
        let src = |article_id, block_id| ConceptSourceRef { article_id: Some(article_id), block_id, ..Default::default() };
        let concept = |name: &str, source_refs| crate::concepts::create(&s, &ConceptInput { name: name.into(), source_refs, ..Default::default() }).unwrap();
        let only = concept("SSI", vec![src(other, Some(99))]);
        let both = concept("Write skew", vec![src(id, Some(1)), src(other, None), src(other, Some(2))]);
        assert_eq!(store_fetched(&s, other, &page(&format!("{long}<p>A related post sits at the end of this copy.</p>"))).unwrap(), id);
        let sources = |c| crate::concepts::get(&s, c).unwrap().source_refs;
        assert_eq!(sources(only), [src(id, None)], "a concept's source follows the article it was merged into");
        assert_eq!(sources(both), [src(id, Some(1))], "and does not name that article twice");
        assert_eq!(titles(&s, id), (Some("My name".into()), Some("T".into())), "the name given to the row goes with it");
        assert_eq!(s.unused_translations().unwrap(), 0, "its Page view's translations go with it");
        assert_eq!(s.list_articles(&crate::store::ArticleFilter::All).unwrap().len(), 1);
        assert_eq!(s.find_article_by_url("https://example.com/p?id=1").unwrap(), None, "the row is gone");

        // The same canonical on a page of other text is a site's mistake, not a copy.
        let (third, _) = s.upsert_pending("https://example.com/third", "https://example.com/third", "example.com").unwrap();
        let different: String = (0..5)
            .map(|n| format!("<p>Section {n} of another post is about how a B-tree page splits when it fills up, with a worked example and numbers.</p>"))
            .collect();
        assert_eq!(store_fetched(&s, third, &page(&different)).unwrap(), third);
        assert_eq!(s.find_article_by_url("https://example.com/third").unwrap(), Some(third));
        assert_eq!(s.find_article_by_url("https://example.com/post").unwrap(), Some(id), "the URL's own article, not the other that names it");
    }

    #[test]
    fn merging_keeps_the_survivors_name_and_an_unnamed_row_renames_nothing() {
        let s = Store::open_in_memory().unwrap();
        let long: String = (0..5)
            .map(|n| format!("<p>Paragraph {n} says snapshot isolation prevents dirty reads but still permits write skew, which is why SSI exists.</p>"))
            .collect();
        let copy = page(&format!("{long}<p>A related post sits at the end of this copy.</p>"));
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        assert_eq!(store_fetched(&s, id, &page(&long)).unwrap(), id);
        let (row, _) = s.upsert_pending("https://example.com/p?id=1", "https://example.com/p?id=1", "example.com").unwrap();
        assert_eq!(store_fetched(&s, row, &copy).unwrap(), id);
        assert_eq!(titles(&s, id), (Some("T".into()), None), "a row never renamed changes no title");
        s.set_title(id, "Mine").unwrap();
        let (row, _) = s.upsert_pending("https://example.com/p?id=2", "https://example.com/p?id=2", "example.com").unwrap();
        s.set_title(row, "Row name").unwrap();
        assert_eq!(store_fetched(&s, row, &copy).unwrap(), id);
        assert_eq!(titles(&s, id), (Some("Mine".into()), Some("T".into())), "the article keeps a name of its own");
    }

    #[tokio::test]
    async fn saving_a_url_leaves_a_job_that_outlives_the_app() {
        let s = Store::open_in_memory().unwrap();
        let client = crate::fetch::client();
        // The app ends during the fetch: the future is dropped where it waits.
        let mut saving = Box::pin(save_url(&s, &client, "https://example.com/post"));
        assert!(futures::poll!(&mut saving).is_pending());
        drop(saving);
        let v = s.get_article(1, "ja").unwrap().unwrap();
        assert_eq!((v.article.fetch_status.as_str(), v.jobs[0].job_type.as_str(), v.jobs[0].status.as_str()), ("pending", JOB_TYPE, "running"));
    }

    #[tokio::test]
    async fn saving_a_url_finishes_its_job() {
        let s = Store::open_in_memory().unwrap();
        // The default network policy refuses it at once: nothing is sent, and the refusal is recorded on the article.
        let id = save_url(&s, &crate::fetch::client(), "http://127.0.0.1:9/post").await.unwrap();
        let v = s.get_article(id, "ja").unwrap().unwrap();
        assert_eq!((v.article.fetch_status.as_str(), v.jobs[0].status.as_str()), ("failed", "succeeded"));
    }

    #[test]
    fn one_fetch_per_host_at_a_time() {
        let s = Store::open_in_memory().unwrap();
        let urls: Vec<String> = ["https://a.dev/1", "https://a.dev/2", "https://b.dev/1"].map(String::from).to_vec();
        enqueue_urls(&s, &urls).unwrap();
        let claim = || s.claim_next_job(&[JOB_TYPE]).unwrap().map(|j| (j.id, j.article_id.unwrap()));
        let (first, a1) = claim().unwrap();
        assert_eq!(a1, 1);
        assert_eq!(claim().map(|j| j.1), Some(3), "a.dev/2 waits; b.dev goes ahead");
        assert_eq!(claim(), None);
        s.finish_job(first, None).unwrap();
        assert_eq!(claim().map(|j| j.1), Some(2));
    }

    #[test]
    fn rendered_save_replaces_thin_extraction_and_reextract_keeps_ids() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        // Server HTML of a JS app: only a loading stub.
        store_fetched(&s, id, &page("<p>Loading the application, please wait for a moment.</p>")).unwrap();
        assert!(s.article_row(id).unwrap().unwrap().thin);

        let rendered = page(&BODY.repeat(3)).html;
        assert_eq!(save_rendered(&s, "https://example.com/post", rendered.clone()).unwrap(), id);
        let v = s.get_article(id, "ja").unwrap().unwrap();
        assert!(!v.article.thin && v.blocks.len() > 1, "{:?}", v.blocks);
        assert_eq!(s.latest_snapshot(id).unwrap().unwrap().html(), rendered);

        let ids: Vec<i64> = v.blocks.iter().map(|b| b.id).collect();
        assert_eq!(reextract(&s, id).unwrap(), id);
        let again: Vec<i64> = s.get_article(id, "ja").unwrap().unwrap().blocks.iter().map(|b| b.id).collect();
        assert_eq!(again, ids, "unchanged blocks keep their ids");
    }

    #[test]
    fn an_article_an_older_extractor_read_is_read_again_from_its_page() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        let with_image = format!("{BODY}<p><img src=\"/fig.png\" alt=\"A figure\"></p>");
        store_fetched(&s, id, &page(&with_image)).unwrap();
        // As version 2 stored it: no image block.
        s.conn().execute("DELETE FROM blocks WHERE article_id = ?1 AND kind = 'image'", [id]).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        let (shorter, _) = s.upsert_pending("https://example.com/shorter", "https://example.com/shorter", "example.com").unwrap();
        // Its stored page reads as a third of what the article holds.
        store_fetched(&s, shorter, &page(BODY)).unwrap();
        let held = extract(&page(&BODY.repeat(3)).html, "https://example.com/shorter").unwrap();
        s.save_fetched(shorter, None, Ok(held), None).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [shorter]).unwrap();
        let long = s.get_article(shorter, "ja").unwrap().unwrap().blocks.len();
        // One whose page now reads without its long code block: losing code is losing text.
        let (coded, _) = s.upsert_pending("https://example.com/coded", "https://example.com/coded", "example.com").unwrap();
        store_fetched(&s, coded, &page(BODY)).unwrap();
        let code = format!("{BODY}<pre><code>{}</code></pre>", "let snapshot = isolation();\n".repeat(40));
        s.save_fetched(coded, None, Ok(extract(&page(&code).html, "https://example.com/coded").unwrap()), None).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [coded]).unwrap();
        let (gone, _) = s.upsert_pending("https://example.com/gone", "https://example.com/gone", "example.com").unwrap();
        store_fetched(&s, gone, &page(BODY)).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [gone]).unwrap();
        s.conn().execute("UPDATE snapshots SET body = x'' WHERE article_id = ?1", [gone]).unwrap();
        let kept = s.get_article(gone, "ja").unwrap().unwrap().blocks.len();

        // A summary of its text, and a feed's title and date.
        s.conn().execute("UPDATE articles SET title = 'The feed title', published_at = '2026-01-02' WHERE id = ?1", [id]).unwrap();
        s.conn()
            .execute(
                "INSERT INTO summaries (article_id, type, text, source_hash, provider, prompt_version)
                 SELECT id, 'summary', 'A summary.', content_hash, 'test', 'v' FROM articles WHERE id = ?1",
                [id],
            )
            .unwrap();
        let current = |s: &Store| -> bool {
            s.conn().query_row("SELECT s.source_hash = a.content_hash FROM summaries s JOIN articles a ON a.id = s.article_id", [], |r| r.get(0)).unwrap()
        };

        assert_eq!(enqueue_outdated(&s).unwrap(), 4);
        assert_eq!(enqueue_outdated(&s).unwrap(), 0, "once");
        reextract_outdated(&s, id).unwrap();
        assert!(current(&s), "the text is unchanged: its summary is not out of date for the image found in it");
        let meta: (String, String) =
            s.conn().query_row("SELECT title, published_at FROM articles WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(meta, ("The feed title".into(), "2026-01-02".into()), "the extractor's change is to the text, not the title or date");
        reextract(&s, id).unwrap();
        assert!(current(&s), "nor does re-reading the same page by hand make it so later");
        let blocks = s.get_article(id, "ja").unwrap().unwrap().blocks;
        assert!(blocks.iter().any(|b| b.block.kind == crate::ir::BlockKind::Image && b.block.text == "A figure"), "{blocks:?}");
        reextract_outdated(&s, shorter).unwrap();
        assert_eq!(s.get_article(shorter, "ja").unwrap().unwrap().blocks.len(), long, "a page read shorter keeps what the article has");
        reextract_outdated(&s, coded).unwrap();
        assert!(s.get_article(coded, "ja").unwrap().unwrap().blocks.iter().any(|b| b.block.kind == crate::ir::BlockKind::Code), "the code stays");
        reextract_outdated(&s, gone).unwrap();
        assert_eq!(s.get_article(gone, "ja").unwrap().unwrap().blocks.len(), kept, "a page that no longer reads keeps the article as it was");
        let versions: Vec<i64> =
            s.conn().prepare("SELECT extraction_version FROM articles").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(versions, [EXTRACTION_VERSION; 4]);
    }

    #[test]
    fn an_article_read_from_its_feed_keeps_its_page_error_when_read_again() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        let feed = Fetched { content_type: Some(FEED_CONTENT_TYPE.into()), ..page(BODY) };
        store_fetched(&s, id, &feed).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2, last_error = 'HTTP 403' WHERE id = ?1", [id]).unwrap();
        // A web page whose re-fetch failed, or whose render gained nothing, keeps its reason too.
        let (web, _) = s.upsert_pending("https://example.com/web", "https://example.com/web", "example.com").unwrap();
        store_fetched(&s, web, &page(BODY)).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2, last_error = 'render.noGain' WHERE id = ?1", [web]).unwrap();
        for a in [id, web] {
            reextract_outdated(&s, a).unwrap();
        }
        let errors: Vec<Option<String>> =
            s.conn().prepare("SELECT last_error FROM articles ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(errors, [Some("HTTP 403".to_string()), Some("render.noGain".to_string())]);
    }

    #[test]
    fn an_article_whose_text_changed_gets_a_new_hash_when_read_again() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        // Its stored page reads longer than what it holds: a summary of the shorter text is out of date.
        store_fetched(&s, id, &page(&BODY.repeat(2))).unwrap();
        let held = extract(&page(BODY).html, "https://example.com/post").unwrap();
        s.save_fetched(id, None, Ok(held), None).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        s.conn()
            .execute(
                "INSERT INTO summaries (article_id, type, text, source_hash, provider, prompt_version)
                 SELECT id, 'summary', 'Of the shorter text.', content_hash, 'test', 'v' FROM articles WHERE id = ?1",
                [id],
            )
            .unwrap();
        reextract_outdated(&s, id).unwrap();
        assert!(!summary_current(&s, id), "a summary of the shorter text is out of date");
    }

    fn summary_current(s: &Store, id: i64) -> bool {
        s.conn()
            .query_row("SELECT s.source_hash = a.content_hash FROM summaries s JOIN articles a ON a.id = s.article_id WHERE a.id = ?1", [id], |r| r.get(0))
            .unwrap()
    }

    /// The same two sentences as one paragraph or as two: where an extractor breaks the text.
    fn breaks(two: bool) -> String {
        let (first, second) = (
            "Snapshot isolation prevents dirty reads but still permits write skew, which is why SSI exists in the database.",
            "This second sentence pads the paragraph, so that readability keeps it as the article's content.",
        );
        if two {
            format!("<h2>Section</h2><p>{first}</p><p>{second}</p>")
        } else {
            format!("<h2>Section</h2><p>{first} {second}</p>")
        }
    }

    #[test]
    fn the_same_words_keep_their_summary_current_whatever_images_or_breaks_come_with_them() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        store_fetched(&s, id, &page(BODY)).unwrap();
        s.conn()
            .execute(
                "INSERT INTO summaries (article_id, type, text, source_hash, provider, prompt_version)
                 SELECT id, 'summary', 'A summary.', content_hash, 'test', 'v' FROM articles WHERE id = ?1",
                [id],
            )
            .unwrap();
        // A refetch that finds an image in the same text, then one that breaks its paragraph around the image.
        store_fetched(&s, id, &page(&format!("{BODY}<p><img src=\"/fig.png\" alt=\"A figure\"></p>"))).unwrap();
        assert!(summary_current(&s, id), "an image found");
        let texts = |s: &Store| -> usize { s.get_article(id, "ja").unwrap().unwrap().blocks.len() };
        store_fetched(&s, id, &page(&breaks(false))).unwrap();
        s.conn().execute("UPDATE summaries SET source_hash = (SELECT content_hash FROM articles WHERE id = ?1)", [id]).unwrap();
        let whole = texts(&s);
        store_fetched(&s, id, &page(&breaks(true))).unwrap();
        assert_eq!(texts(&s), whole + 1);
        assert!(summary_current(&s, id), "a paragraph broken in two");
        let coded = |text: &str| page(&format!("{text}<pre><code>let x = 2;</code></pre>"));
        store_fetched(&s, id, &coded(&breaks(true))).unwrap();
        assert!(!summary_current(&s, id), "code, which a summary reads too");
        s.conn().execute("UPDATE summaries SET source_hash = (SELECT content_hash FROM articles WHERE id = ?1)", [id]).unwrap();
        store_fetched(&s, id, &coded(&breaks(true).replace("dirty reads", "dirty writes"))).unwrap();
        assert!(!summary_current(&s, id), "other words");
    }

    #[test]
    fn a_page_saved_since_it_was_read_is_not_overwritten_by_the_re_extraction() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        store_fetched(&s, id, &page(BODY)).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        let read = extract(&page(BODY).html, "https://example.com/post").unwrap();
        // A refetch of as much text lands between the read and the save: only the version says it is newer.
        store_fetched(&s, id, &page(&BODY.replace("dirty reads", "dirty write"))).unwrap();
        let blocks = s.get_article(id, "ja").unwrap().unwrap().blocks.len();
        assert_eq!(s.save_reextraction(id, &read, "ja").unwrap(), Reextracted::Kept);
        assert_eq!(s.get_article(id, "ja").unwrap().unwrap().blocks.len(), blocks);
        assert!(s.get_article(id, "ja").unwrap().unwrap().blocks.iter().any(|b| b.block.text.contains("dirty write")), "the refetch's text stays");
    }

    #[test]
    fn paragraphs_the_re_extraction_breaks_otherwise_are_translated_when_translation_is_automatic() {
        let s = Store::open_in_memory().unwrap();
        crate::translate::set_auto(&s, true).unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        store_fetched(&s, id, &page(&breaks(true))).unwrap();
        // As an older version read it: the two sentences in one paragraph.
        let whole = extract(&page(&breaks(false)).html, "https://example.com/post").unwrap();
        s.save_fetched(id, None, Ok(whole), None).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        s.conn().execute("DELETE FROM processing_jobs", []).unwrap();
        let queued = |s: &Store| -> i64 { s.conn().query_row("SELECT count(*) FROM processing_jobs", [], |r| r.get(0)).unwrap() };
        // This one was translated: all its text, into its target. Into another target is not translated for this.
        let key = crate::translate::article_target(&s, id).unwrap().key();
        let translate = |s: &Store, key: &str, kinds: &str| {
            s.conn()
                .execute(
                    "INSERT OR IGNORE INTO segment_translations (source_hash, target_language, units, text, provider, prompt_version)
                     SELECT text_hash, ?2, '[]', '訳', 'test', 'v' FROM blocks WHERE article_id = ?1 AND kind LIKE ?3",
                    params![id, key, kinds],
                )
                .unwrap()
        };
        translate(&s, "a target since left", "%");
        // Another never was, though its heading ("Section") has a translation into its target, from an article that shares it.
        assert_eq!(translate(&s, &key, "heading"), 1);
        let other = |two: bool| page(&breaks(two).replace("Snapshot isolation", "Serializable isolation"));
        let (untranslated, _) = s.upsert_pending("https://example.com/other", "https://example.com/other", "example.com").unwrap();
        store_fetched(&s, untranslated, &other(true)).unwrap();
        s.save_fetched(untranslated, None, Ok(extract(&other(false).html, "https://example.com/other").unwrap()), None).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [untranslated]).unwrap();
        s.conn().execute("DELETE FROM processing_jobs", []).unwrap();
        reextract_outdated(&s, untranslated).unwrap();
        assert_eq!(queued(&s), 0, "an article never translated is not translated for this, whatever text it shares");
        reextract_outdated(&s, id).unwrap();
        assert_eq!(queued(&s), 0, "translated only into a target since left, but for a shared heading");
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        s.save_fetched(id, None, Ok(extract(&page(&breaks(false)).html, "https://example.com/post").unwrap()), None).unwrap();
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        translate(&s, &key, "%");
        reextract_outdated(&s, id).unwrap();
        let kinds: Vec<String> =
            s.conn().prepare("SELECT type FROM processing_jobs ORDER BY type").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(kinds, [crate::translate::JOB_TYPE], "the two paragraphs are new text; no image to fetch");
        // The same paragraphs read again: nothing to translate.
        s.conn().execute("UPDATE articles SET extraction_version = 2 WHERE id = ?1", [id]).unwrap();
        s.conn().execute("DELETE FROM processing_jobs", []).unwrap();
        reextract_outdated(&s, id).unwrap();
        assert_eq!(queued(&s), 0, "unchanged paragraphs");
    }

    #[test]
    fn resaving_an_extracted_article_never_merges_it_away() {
        let s = Store::open_in_memory().unwrap();
        let (a, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        store_fetched(&s, a, &page(BODY)).unwrap();
        let (b, _) = s.upsert_pending("https://example.com/b", "https://example.com/b", "example.com").unwrap();
        let no_canonical = page(BODY).html.replace(r#"<link rel="canonical" href="https://example.com/post?utm_source=feed">"#, "");
        store_fetched(&s, b, &Fetched { final_url: "https://example.com/b".into(), html: no_canonical, ..page(BODY) }).unwrap();
        s.add_tag(b, "keep").unwrap();
        // The rendered DOM of b now reveals a canonical equal to a.
        assert_eq!(save_rendered(&s, "https://example.com/b", page(&BODY.repeat(2)).html).unwrap(), b);
        let all = s.list_articles(&crate::store::ArticleFilter::All).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all.iter().find(|x| x.id == b).unwrap().tags, ["keep"]);
    }

    #[test]
    fn a_pdf_url_becomes_an_article_of_that_url() {
        let s = Store::open_in_memory().unwrap();
        let url = "https://arxiv.org/pdf/2401.00001";
        let (id, _) = s.upsert_pending(url, url, "arxiv.org").unwrap();
        let bytes = crate::pdf::tests::paper();
        store_fetch_result(&s, id, Ok(Resource::Pdf { final_url: url.into(), bytes: bytes.clone() })).unwrap();
        let a = s.article_row(id).unwrap().unwrap();
        assert_eq!((a.title.as_deref(), a.extraction_status.as_str(), a.pdf), (Some("Reading Order in Two Column Papers"), "ok", true));
        assert_eq!(s.latest_snapshot(id).unwrap().unwrap().body, bytes);
        assert_eq!(reextract(&s, id).unwrap(), id);
        assert_eq!(s.upsert_pending(url, url, "arxiv.org").unwrap(), (id, false), "saving it again finds it");

        let (short, _) = s.upsert_pending("https://a.dev/s.pdf", "https://a.dev/s.pdf", "a.dev").unwrap();
        let one_line = crate::pdf::tests::pdf(&[vec![(72., 100., 10., "A one-line poster.")]], None);
        store_fetch_result(&s, short, Ok(Resource::Pdf { final_url: "https://a.dev/s.pdf".into(), bytes: one_line })).unwrap();
        assert!(!s.article_row(short).unwrap().unwrap().thin, "a short PDF is not a JS page");
        assert!(!crate::render::enqueue_if_auto(&s, short).unwrap(), "a PDF is never rendered in a browser");

        let (bad, _) = s.upsert_pending("https://a.dev/x.pdf", "https://a.dev/x.pdf", "a.dev").unwrap();
        store_fetch_result(&s, bad, Ok(Resource::Pdf { final_url: "https://a.dev/x.pdf".into(), bytes: b"%PDF-1.4 broken".to_vec() })).unwrap();
        let a = s.article_row(bad).unwrap().unwrap();
        assert_eq!((a.fetch_status.as_str(), a.extraction_status.as_str(), a.pdf), ("ok", "failed", true), "kept to re-extract");
    }

    #[test]
    fn extraction_failure_is_recorded_and_retryable() {
        let s = Store::open_in_memory().unwrap();
        let (id, _) = s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap();
        store_fetched(&s, id, &page("")).unwrap();
        let a = s.get_article(id, "ja").unwrap().unwrap().article;
        assert_eq!((a.fetch_status.as_str(), a.extraction_status.as_str()), ("ok", "failed"));
        assert!(s.upsert_pending("https://example.com/post", "https://example.com/post", "example.com").unwrap().1);
    }
}
