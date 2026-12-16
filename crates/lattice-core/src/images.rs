//! Article images (§6, §26-10): downloaded after extraction and kept in SQLite, so they survive
//! link rot and go into the single-file backup (§17). Bytes are deduplicated by content hash;
//! `article_images` maps each image URL an article references to its bytes, and a trigger drops
//! bytes no mapping uses any more. The Reader gets them as `data:` URLs: the app webview never
//! loads a remote URL. Raster formats only: SVG can carry script, so it stays a link.

use std::sync::Arc;
use std::time::{Duration, Instant};

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::fetch::HttpClient;
use crate::msg;
use crate::store::Store;

pub const JOB_TYPE: &str = "images";
/// "off" stops downloading (stored images stay); absent means on.
pub const SAVE_SETTING: &str = "save_images";
pub const MAX_MB_SETTING: &str = "image_max_mb";
pub const DEFAULT_MAX_MB: u32 = 5;
pub const MAX_MB_LIMIT: u32 = 20;
/// All stored images of one article together: a gallery page must not add hundreds of MB.
pub const ARTICLE_CAP: usize = 30 * 1024 * 1024;
const MB: usize = 1024 * 1024;

fn err(e: impl ToString) -> String {
    e.to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ImageSettings {
    pub save: bool,
    /// Per-image size cap in MB.
    pub max_mb: u32,
}

pub fn settings(store: &Store) -> Result<ImageSettings, String> {
    let save = store.setting(SAVE_SETTING).map_err(err)?.as_deref() != Some("off");
    let max_mb = store.setting(MAX_MB_SETTING).map_err(err)?.and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_MAX_MB);
    Ok(ImageSettings { save, max_mb })
}

pub fn set_settings(store: &Store, s: ImageSettings) -> Result<(), String> {
    if !(1..=MAX_MB_LIMIT).contains(&s.max_mb) {
        return Err(msg!("images.maxMbRange", max = MAX_MB_LIMIT));
    }
    store.set_setting(SAVE_SETTING, (!s.save).then_some("off")).map_err(err)?;
    store.set_setting(MAX_MB_SETTING, Some(&s.max_mb.to_string())).map_err(err)
}

/// After every extraction: downloads new image URLs and drops mappings of removed ones.
/// Returns whether a job was queued.
pub fn enqueue(store: &Store, article_id: i64) -> Result<bool, String> {
    let wanted: bool = store
        .read_conn()
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM blocks WHERE article_id = ?1 AND kind = 'image')
                 OR EXISTS (SELECT 1 FROM article_images WHERE article_id = ?1)",
            [article_id],
            |r| r.get(0),
        )
        .map_err(err)?;
    if wanted {
        store.enqueue_job(JOB_TYPE, article_id, "{}", &format!("{JOB_TYPE}:{article_id}")).map_err(err)?;
    }
    Ok(wanted)
}

/// Startup and when saving is switched on: articles with image URLs never tried (saved before
/// this feature or while it was off). Returns the number of jobs queued or reset.
pub fn enqueue_missing(store: &Store) -> Result<usize, String> {
    if !settings(store)?.save {
        return Ok(0);
    }
    // Read on `read_conn` using the partial covering index `blocks_image_src`, taking the write
    // lock only when there are actually missing images to enqueue.
    let missing: Vec<i64> = {
        let c = store.read_conn();
        let mut st = c
            .prepare(
                "SELECT DISTINCT b.article_id FROM blocks b
                 JOIN articles a ON a.id = b.article_id
                 WHERE b.kind = 'image' AND a.extraction_status = 'ok'
                   AND NOT EXISTS (
                       SELECT 1 FROM article_images ai WHERE ai.article_id = b.article_id AND ai.src = json_extract(b.attrs, '$.src'))",
            )
            .map_err(err)?;
        st.query_map([], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?
    };
    if missing.is_empty() {
        return Ok(0);
    }
    let mut queued = 0usize;
    for chunk in missing.chunks(500) {
        let ids_json = serde_json::to_string(chunk).expect("json serializes");
        let mut c = store.conn();
        let tx = c.transaction().map_err(err)?;
        queued += tx
            .execute(
                "INSERT INTO processing_jobs (type, article_id, params, dedup_key)
                 SELECT ?1, a.id, '{}', ?1 || ':' || a.id
                 FROM articles a
                 WHERE a.id IN (SELECT value FROM json_each(?2))
                   AND a.extraction_status = 'ok'
                   AND EXISTS (
                       SELECT 1 FROM blocks b
                       WHERE b.article_id = a.id AND b.kind = 'image'
                         AND NOT EXISTS (
                             SELECT 1 FROM article_images ai WHERE ai.article_id = a.id AND ai.src = json_extract(b.attrs, '$.src')))
                 ON CONFLICT(dedup_key) DO UPDATE SET status = 'pending', attempt_count = 0, last_error = NULL, next_run_at = NULL
                 WHERE status = 'succeeded'",
                params![JOB_TYPE, ids_json],
            )
            .map_err(err)?;
        tx.commit().map_err(err)?;
    }
    Ok(queued)
}

/// Why an image was not stored. Transient failures (timeouts, 5xx, 429) leave no record, so
/// the job's retry with backoff tries them again; permanent ones are recorded and not retried.
#[derive(Debug, PartialEq)]
pub(crate) enum Fail {
    Permanent(String),
    Transient(String),
}

/// How long one try may take. It holds its site's single fetch slot, so articles of that site wait
/// behind it: a page of images on a host that does not answer, at 30 s each, would hold it for hours.
const TIME_PER_TRY: Duration = Duration::from_secs(5 * 60);

pub async fn run(store: &Store, client: &HttpClient, article_id: i64) -> Result<(), String> {
    run_until(store, client, article_id, Instant::now() + TIME_PER_TRY).await
}

async fn run_until(store: &Store, client: &HttpClient, article_id: i64, deadline: Instant) -> Result<(), String> {
    let (page, pending, mut used) = {
        let c = store.conn();
        c.execute(
            "DELETE FROM article_images WHERE article_id = ?1 AND src NOT IN (
                 SELECT json_extract(attrs, '$.src') FROM blocks
                 WHERE article_id = ?1 AND kind = 'image' AND json_extract(attrs, '$.src') IS NOT NULL)",
            [article_id],
        )
        .map_err(err)?;
        let page: Option<String> = c.query_row("SELECT original_url FROM articles WHERE id = ?1", [article_id], |r| r.get(0)).optional().map_err(err)?;
        let mut st = c
            .prepare(
                "SELECT json_extract(b.attrs, '$.src') AS s FROM blocks b
                 WHERE b.article_id = ?1 AND b.kind = 'image' AND s IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM article_images ai WHERE ai.article_id = ?1 AND ai.src = json_extract(b.attrs, '$.src'))
                 GROUP BY s ORDER BY min(b.ordinal)",
            )
            .map_err(err)?;
        let pending: Vec<String> = st.query_map([article_id], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
        let used: i64 = c
            .query_row(
                "SELECT coalesce(sum(length(i.bytes)), 0) FROM article_images ai JOIN images i ON i.hash = ai.hash WHERE ai.article_id = ?1",
                [article_id],
                |r| r.get(0),
            )
            .map_err(err)?;
        (page, pending, used as usize)
    };
    let Some(page) = page else {
        return Ok(());
    };
    let s = settings(store)?;
    if !s.save || pending.is_empty() {
        return Ok(());
    }
    let cap = s.max_mb as usize * MB;
    // A PDF's figures and an EPUB's images come from its stored copy, opened once, each read off the async runtime: one
    // at a time, so the deadline and the article's cap hold for them as for downloads.
    let mut parsed: Option<Arc<Stored>> = None;
    let mut transient = None;
    for src in pending {
        // What is saved stays: the job's next try goes on from here, with the host free meanwhile.
        if Instant::now() >= deadline {
            return Err(msg!("images.outOfTime"));
        }
        let over = &msg!("images.articleCap");
        if used >= ARTICLE_CAP {
            record(store, article_id, &src, None, Some(over))?;
            continue;
        }
        let epub = crate::epub::is_image(&src);
        let got = if epub || crate::pdf::is_figure(&src) {
            let read = match &parsed {
                Some(read) => read.clone(),
                None => {
                    let body = store.latest_snapshot(article_id).map_err(err)?.map(|s| s.body).unwrap_or_default();
                    let open = move || {
                        if epub {
                            crate::epub::Images::open(body).map(Stored::Epub)
                        } else {
                            crate::pdf::Figures::parse(&body).map(Stored::Pdf)
                        }
                    };
                    match tokio::task::spawn_blocking(open).await.map_err(err)? {
                        Ok(read) => parsed.insert(Arc::new(read)).clone(),
                        Err(e) => {
                            transient = Some(e);
                            break;
                        }
                    }
                }
            };
            let src = src.clone();
            tokio::task::spawn_blocking(move || match read.image(&src) {
                Ok(Some((_, bytes))) if bytes.len() > cap => Err(Fail::Permanent(too_large(cap))),
                Ok(Some(image)) => Ok(image),
                Ok(None) => Err(Fail::Permanent(msg!("images.unsupported"))),
                Err(e) => Err(Fail::Transient(e)),
            })
            .await
            .map_err(err)?
        } else {
            download(client, &src, &page, cap).await
        };
        match got {
            Ok((_, bytes)) if used + bytes.len() > ARTICLE_CAP => record(store, article_id, &src, None, Some(over))?,
            Ok((mime, bytes)) => {
                used += bytes.len();
                save(store, article_id, &src, mime, &bytes)?;
            }
            Err(Fail::Permanent(e)) => record(store, article_id, &src, None, Some(&e))?,
            Err(Fail::Transient(e)) => {
                log::info!("image {src}: {e}");
                transient = Some(e);
            }
        }
    }
    match transient {
        Some(e) => Err(msg!("images.someFailed", error = e)),
        None => Ok(()),
    }
}

/// The stored file an imported article's images come from.
enum Stored {
    Pdf(crate::pdf::Figures),
    Epub(crate::epub::Images),
}

impl Stored {
    fn image(&self, src: &str) -> Result<Option<(&'static str, Vec<u8>)>, String> {
        match self {
            Stored::Pdf(figures) => figures.image(src),
            Stored::Epub(book) => Ok(book.image(src)),
        }
    }
}

/// Stores `bytes` once per content hash and maps `src` of the article to it.
pub(crate) fn save(store: &Store, article_id: i64, src: &str, mime: &str, bytes: &[u8]) -> Result<(), String> {
    let hash = crate::store::sha256_hex(bytes);
    let mut c = store.conn();
    // In one go: bytes no `article_images` row refers to (the article deleted just now) are never collected.
    let tx = c.transaction().map_err(err)?;
    tx.execute("INSERT INTO images (hash, mime, bytes) VALUES (?1, ?2, ?3) ON CONFLICT(hash) DO NOTHING", params![hash, mime, bytes]).map_err(err)?;
    insert_mapping(&tx, article_id, src, Some(&hash), None)?;
    tx.commit().map_err(err)
}

fn record(store: &Store, article_id: i64, src: &str, hash: Option<&str>, error: Option<&str>) -> Result<(), String> {
    insert_mapping(&store.conn(), article_id, src, hash, error)
}

fn insert_mapping(c: &rusqlite::Connection, article_id: i64, src: &str, hash: Option<&str>, error: Option<&str>) -> Result<(), String> {
    c.execute(
        "INSERT INTO article_images (article_id, src, hash, error) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(article_id, src) DO NOTHING",
        params![article_id, src, hash, error],
    )
    .map_err(err)?;
    Ok(())
}

pub(crate) async fn download(client: &HttpClient, src: &str, referer: &str, cap: usize) -> Result<(&'static str, Vec<u8>), Fail> {
    if !(src.starts_with("https://") || src.starts_with("http://")) {
        return Err(Fail::Permanent(msg!("images.notHttp")));
    }
    // Many sites refuse hotlinked images without a Referer from their own pages. Imported
    // Markdown has no page to name.
    let mut headers = reqwest::header::HeaderMap::new();
    if referer.starts_with("http") {
        let value = referer.parse().map_err(|e: reqwest::header::InvalidHeaderValue| Fail::Permanent(e.to_string()))?;
        headers.insert(reqwest::header::REFERER, value);
    }
    let sent = client.get(src, headers).await;
    let mut resp = sent.map_err(|e| {
        if e.is_timeout() {
            Fail::Transient(e.message())
        } else {
            Fail::Permanent(e.message())
        }
    })?;
    let status = resp.status();
    if status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(Fail::Transient(format!("HTTP {status}")));
    }
    if !status.is_success() {
        return Err(Fail::Permanent(format!("HTTP {status}")));
    }
    let ct = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
    check_response(ct.as_deref(), resp.content_length(), cap).map_err(Fail::Permanent)?;
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| Fail::Transient(format!("read failed: {e}")))? {
        body.extend_from_slice(&chunk);
        if body.len() > cap {
            return Err(Fail::Permanent(too_large(cap)));
        }
    }
    let mime = sniff(&body).ok_or_else(|| Fail::Permanent(msg!("images.unsupported")))?;
    Ok((mime, body))
}

fn too_large(cap: usize) -> String {
    msg!("images.tooLarge", max = cap / MB)
}

/// Header checks before reading the body. The stored type comes from `sniff`, never the header.
fn check_response(content_type: Option<&str>, content_length: Option<u64>, cap: usize) -> Result<(), String> {
    let ct = content_type.unwrap_or("").to_ascii_lowercase();
    let image = ct.starts_with("image/") || ct.is_empty() || ct.starts_with("application/octet-stream");
    if !image || ct.contains("svg") {
        return Err(msg!("images.skippedType", kind = ct));
    }
    if content_length.is_some_and(|n| n > cap as u64) {
        return Err(too_large(cap));
    }
    Ok(())
}

/// Raster formats by magic number. Anything else (SVG, HTML error pages) is not stored.
pub(crate) fn sniff(b: &[u8]) -> Option<&'static str> {
    match b {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some("image/png"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        [_, _, _, _, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f' | b's', ..] => Some("image/avif"),
        [0, 0, 1, 0, ..] => Some("image/x-icon"),
        _ => None,
    }
}

/// The stored image of an image block as a `data:` URL (the main webview's CSP allows
/// `data:` and nothing remote); `None` while not downloaded or when it was not stored.
pub fn data_url(store: &Store, block_id: i64) -> Result<Option<String>, String> {
    Ok(stored(store, block_id)?.map(|(mime, bytes)| format!("data:{mime};base64,{}", base64(&bytes))))
}

/// The stored copy of an image block's image, with its type: `None` when there is none.
pub fn stored(store: &Store, block_id: i64) -> Result<Option<(String, Vec<u8>)>, String> {
    store
        .read_conn()
        .query_row(
            "SELECT i.mime, i.bytes FROM blocks b
             JOIN article_images ai ON ai.article_id = b.article_id AND ai.src = json_extract(b.attrs, '$.src')
             JOIN images i ON i.hash = ai.hash
             WHERE b.id = ?1 AND b.kind = 'image'",
            [block_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(err)
}

pub fn base64(b: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::epub::tests::PNG;
    use crate::fetch::Fetched;
    use crate::ir::{ArticleIr, Block, BlockAttrs, BlockKind};

    /// An article with one image block of `src`.
    fn with_image(s: &Store, src: &str) -> i64 {
        let (id, _) = s.upsert_pending("https://example.com/p", "https://example.com/p", "example.com").unwrap();
        let attrs = BlockAttrs { src: Some(src.into()), ..Default::default() };
        let ir = ArticleIr { blocks: vec![Block { kind: BlockKind::Image, text: String::new(), inlines: Vec::new(), attrs }], ..Default::default() };
        let f = Fetched { final_url: "https://example.com/p".into(), status: 200, content_type: None, html: String::new() };
        s.save_fetched(id, Some(&f), Ok(ir), None).unwrap();
        id
    }

    #[tokio::test]
    async fn a_try_out_of_time_leaves_the_rest_for_the_next_one() {
        let s = Store::open_in_memory().unwrap();
        let id = with_image(&s, "https://cdn.example.com/a.png");
        let e = run_until(&s, &crate::fetch::client(), id, Instant::now()).await.unwrap_err();
        assert!(e.contains("images.outOfTime"), "{e}");
        let tried: i64 = s.conn().query_row("SELECT count(*) FROM article_images", [], |r| r.get(0)).unwrap();
        assert_eq!(tried, 0, "not recorded as failed: the next try goes on from it");
    }

    #[test]
    fn an_image_of_an_article_deleted_meanwhile_leaves_no_bytes_behind() {
        let s = Store::open_in_memory().unwrap();
        let id = with_image(&s, "https://cdn.example.com/a.png");
        s.delete_article(id).unwrap();
        assert!(save(&s, id, "https://cdn.example.com/a.png", "image/png", PNG).is_err());
        let bytes: i64 = s.conn().query_row("SELECT count(*) FROM images", [], |r| r.get(0)).unwrap();
        assert_eq!(bytes, 0);
    }

    #[test]
    fn filters_by_type_and_size() {
        assert_eq!(sniff(PNG), Some("image/png"));
        assert_eq!(sniff(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff(b"\0\0\0\x1cftypavif"), Some("image/avif"));
        assert_eq!(sniff(b"\0\0\x01\0\x01\0\x10\x10"), Some("image/x-icon"));
        assert_eq!(sniff(b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>"), None);
        assert_eq!(sniff(b"<!doctype html>"), None);
        assert!(check_response(Some("image/png"), Some(1000), MB).is_ok());
        assert!(check_response(None, None, MB).is_ok(), "type is then decided by sniffing");
        assert!(check_response(Some("application/octet-stream"), None, MB).is_ok());
        assert!(check_response(Some("image/svg+xml"), None, MB).is_err());
        assert!(check_response(Some("text/html; charset=utf-8"), None, MB).is_err());
        assert!(check_response(Some("image/jpeg"), Some(MB as u64 + 1), MB).unwrap_err().contains("images.tooLarge"));
    }

    #[tokio::test]
    async fn refuses_other_schemes_and_private_hosts() {
        let c = crate::fetch::client();
        for src in ["ftp://example.com/a.png", "data:image/png;base64,AAAA", "http://127.0.0.1/a.png", "http://[::1]/a.png"] {
            assert!(matches!(download(&c, src, "https://example.com/", MB).await, Err(Fail::Permanent(_))), "{src}");
        }
    }

    fn article(s: &Store, url: &str, srcs: &[&str]) -> i64 {
        let (id, _) = s.upsert_pending(url, url, "example.com").unwrap();
        let mut blocks = vec![Block { kind: BlockKind::Paragraph, text: "body".into(), inlines: vec![], attrs: Default::default() }];
        blocks.extend(srcs.iter().map(|src| Block {
            kind: BlockKind::Image,
            text: String::new(),
            inlines: vec![],
            attrs: BlockAttrs { src: Some(src.to_string()), ..Default::default() },
        }));
        let f = Fetched { final_url: url.into(), status: 200, content_type: None, html: "<p>x</p>".into() };
        s.save_fetched(id, Some(&f), Ok(ArticleIr { meta: Default::default(), blocks }), None).unwrap();
        id
    }

    fn count(s: &Store, table: &str) -> i64 {
        s.conn().query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0)).unwrap()
    }

    fn image_block(s: &Store, id: i64) -> i64 {
        s.get_article(id, "ja").unwrap().unwrap().blocks.iter().find(|b| b.block.kind == BlockKind::Image).unwrap().id
    }

    #[tokio::test]
    async fn dedups_serves_and_collects_garbage() {
        let s = Store::open_in_memory().unwrap();
        let a = article(&s, "https://example.com/a", &["https://cdn.example.com/x.png", "https://cdn.example.com/y.svg"]);
        let b = article(&s, "https://example.com/b", &["https://other.example.com/copy.png"]);
        assert!(enqueue(&s, a).unwrap());
        save(&s, a, "https://cdn.example.com/x.png", "image/png", PNG).unwrap();
        record(&s, a, "https://cdn.example.com/y.svg", None, Some("保存しない形式です: image/svg+xml")).unwrap();
        save(&s, b, "https://other.example.com/copy.png", "image/png", PNG).unwrap();
        assert_eq!(count(&s, "images"), 1, "same bytes stored once");

        let url = data_url(&s, image_block(&s, a)).unwrap().unwrap();
        assert_eq!(url, format!("data:image/png;base64,{}", base64(PNG)));
        assert_eq!(data_url(&s, image_block(&s, b)).unwrap().as_deref(), Some(url.as_str()));
        let svg = s.get_article(a, "ja").unwrap().unwrap().blocks.last().unwrap().id;
        assert_eq!(data_url(&s, svg).unwrap(), None, "not stored: the Reader shows the link");
        let mut out = Vec::new();
        crate::export::export_to(&s, &mut out, None).unwrap();
        let hash = crate::store::sha256_hex(PNG);
        assert_eq!(String::from_utf8(out).unwrap().matches(&format!("\"image_hash\":\"{hash}\"")).count(), 2, "export lists hashes, not bytes");

        // Re-extraction drops the PNG from a; b still uses the bytes. Nothing is pending, so no network.
        article(&s, "https://example.com/a", &["https://cdn.example.com/y.svg"]);
        run(&s, &crate::fetch::client(), a).await.unwrap();
        assert_eq!((count(&s, "article_images"), count(&s, "images")), (2, 1));
        // Deleting b cascades to its mapping and the trigger removes the now unused bytes.
        s.exec_for_test(&format!("DELETE FROM articles WHERE id = {b}"));
        assert_eq!((count(&s, "article_images"), count(&s, "images")), (1, 0));
    }

    #[tokio::test]
    async fn an_epubs_images_come_from_the_stored_book() {
        let s = Store::open_in_memory().unwrap();
        let id = crate::epub::import(&s, &crate::epub::tests::two_chapters(), None).unwrap();
        run(&s, &crate::fetch::client(), id).await.unwrap();
        let blocks = s.get_article(id, "ja").unwrap().unwrap().blocks;
        let stored: Vec<_> = blocks.iter().filter(|b| b.block.kind == BlockKind::Image).map(|b| data_url(&s, b.id).unwrap()).collect();
        assert_eq!(stored, [Some(format!("data:image/png;base64,{}", base64(PNG))), None, None], "the SVG and the missing file are not stored");
        let unsupported = msg!("images.unsupported");
        let errors: Vec<Option<String>> =
            s.conn().prepare("SELECT error FROM article_images ORDER BY src").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(errors, [None, Some(unsupported.clone()), Some(unsupported)], "recorded, so not tried again");
    }

    #[tokio::test]
    async fn nothing_is_read_from_a_book_while_saving_images_is_off() {
        let s = Store::open_in_memory().unwrap();
        set_settings(&s, ImageSettings { save: false, max_mb: DEFAULT_MAX_MB }).unwrap();
        let id = crate::epub::import(&s, &crate::epub::tests::two_chapters(), None).unwrap();
        run(&s, &crate::fetch::client(), id).await.unwrap();
        assert_eq!(count(&s, "article_images"), 0);
    }

    #[test]
    fn backfill_skips_tried_urls_and_respects_the_setting() {
        let s = Store::open_in_memory().unwrap();
        let a = article(&s, "https://example.com/a", &["https://cdn.example.com/x.png"]);
        article(&s, "https://example.com/b", &[]);
        assert_eq!(enqueue_missing(&s).unwrap(), 1);
        s.finish_job(s.claim_next_job(&[JOB_TYPE]).unwrap().unwrap().id, None).unwrap();
        record(&s, a, "https://cdn.example.com/x.png", None, Some("HTTP 404")).unwrap();
        assert_eq!(enqueue_missing(&s).unwrap(), 0, "a recorded failure is not retried");
        assert!(set_settings(&s, ImageSettings { save: true, max_mb: 0 }).is_err());
        set_settings(&s, ImageSettings { save: false, max_mb: 8 }).unwrap();
        assert_eq!(settings(&s).unwrap(), ImageSettings { save: false, max_mb: 8 });
        s.exec_for_test("DELETE FROM article_images");
        assert_eq!(enqueue_missing(&s).unwrap(), 0, "off: nothing queued");
    }
}
