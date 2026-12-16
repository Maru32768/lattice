//! Study sites (design-review §43): a site, or a part of one under a URL prefix, read like a book. The pages read under
//! it are kept as `site_page` articles from the DOM the browser shows (`save_site_page`), so stickies, search and
//! offline reading work on them without saving each page. "Continue" (`resume_url`) is only set on purpose; the last
//! page visited is kept apart, so a detour into a glossary does not move the bookmark. The site's profile holds how
//! the browser treats it: keys passed through to an exercise editor, the translation default, no translation at all,
//! and whether it needs a login.

use rusqlite::{ErrorCode, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::extract::extract;
use crate::fetch::Fetched;
use crate::msg;
use crate::store::{ArticleKind, Store};
use crate::url_norm::normalize;

pub const MAX_NAME_CHARS: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum SiteTranslate {
    /// The app's setting.
    #[default]
    Inherit,
    Original,
    Mixed,
    Translated,
}

impl SiteTranslate {
    fn as_str(self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::Original => "original",
            Self::Mixed => "mixed",
            Self::Translated => "translated",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "original" => Self::Original,
            "mixed" => Self::Mixed,
            "translated" => Self::Translated,
            _ => Self::Inherit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct StudySiteProfile {
    /// Single keys go to the page (a web IDE); only the prefix chord and Ctrl+P reach the app.
    #[serde(default)]
    pub passthrough_keys: bool,
    #[serde(default)]
    pub default_translate: SiteTranslate,
    /// Never translated (what the old "sites not to translate" list did).
    #[serde(default)]
    pub skip_translate: bool,
    #[serde(default)]
    pub requires_login: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct StudySiteRow {
    pub id: i64,
    pub name: String,
    /// Normalized (`normalize_prefix`): always ends in `/`.
    pub url_prefix: String,
    pub resume_url: Option<String>,
    pub last_visited_url: Option<String>,
    pub last_visited_at: Option<String>,
    pub profile: StudySiteProfile,
    pub created_at: String,
    pub updated_at: String,
    /// Articles kept under the site.
    pub pages: i64,
}

/// What `update` changes; a field left out stays.
#[derive(Debug, Clone, Default, Deserialize, TS)]
#[ts(export)]
pub struct StudySiteUpdate {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub name: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub url_prefix: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub profile: Option<StudySiteProfile>,
}

/// A page of a study site as the in-app browser shows it.
#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export)]
pub struct SaveSitePageInput {
    pub study_site_id: i64,
    pub url: String,
    /// The page's DOM, untrusted.
    pub html: String,
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

/// `https://host[:port]/path/`: normalized as articles are (`url_norm`), without the query, and the path ending in
/// exactly one `/`, so `/book` covers `/book/ch1` but not `/bookshelf`. Page URLs are compared in this form too.
pub fn normalize_prefix(url: &str) -> Result<String, String> {
    let mut u = normalize(url).map_err(|_| msg!("studySites.badUrl"))?;
    if u.host_str().is_none_or(str::is_empty) {
        return Err(msg!("studySites.badUrl"));
    }
    u.set_query(None);
    let path = format!("{}/", u.path().trim_end_matches('/'));
    u.set_path(&path);
    Ok(u.to_string())
}

fn name_of(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(msg!("studySites.emptyName"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(msg!("studySites.nameTooLong", max = MAX_NAME_CHARS));
    }
    Ok(name.to_string())
}

fn taken(prefix: &str) -> impl Fn(rusqlite::Error) -> String + '_ {
    move |e| match e.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation) => msg!("studySites.exists", prefix = prefix),
        _ => err(e),
    }
}

const SELECT: &str = "SELECT s.id, s.name, s.url_prefix, s.resume_url, s.last_visited_url, s.last_visited_at, s.passthrough_keys,
    s.default_translate, s.skip_translate, s.requires_login, s.created_at, s.updated_at,
    (SELECT count(*) FROM articles WHERE study_site_id = s.id) FROM study_sites s";
const TOUCH: &str = "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')";

fn row(r: &rusqlite::Row) -> rusqlite::Result<StudySiteRow> {
    Ok(StudySiteRow {
        id: r.get(0)?,
        name: r.get(1)?,
        url_prefix: r.get(2)?,
        resume_url: r.get(3)?,
        last_visited_url: r.get(4)?,
        last_visited_at: r.get(5)?,
        profile: StudySiteProfile {
            passthrough_keys: r.get(6)?,
            default_translate: SiteTranslate::parse(&r.get::<_, String>(7)?),
            skip_translate: r.get(8)?,
            requires_login: r.get(9)?,
        },
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
        pages: r.get(12)?,
    })
}

pub fn list(store: &Store) -> Result<Vec<StudySiteRow>, String> {
    let c = store.read_conn();
    let mut st = c.prepare(&format!("{SELECT} ORDER BY s.name COLLATE NOCASE, s.id")).map_err(err)?;
    st.query_map([], row).map_err(err)?.collect::<Result<_, _>>().map_err(err)
}

pub fn get(store: &Store, id: i64) -> Result<StudySiteRow, String> {
    store.read_conn().query_row(&format!("{SELECT} WHERE s.id = ?1"), [id], row).optional().map_err(err)?.ok_or_else(|| msg!("studySites.notFound"))
}

pub fn create(store: &Store, name: &str, url_prefix: &str, profile: StudySiteProfile) -> Result<i64, String> {
    let name = name_of(name)?;
    let prefix = normalize_prefix(url_prefix)?;
    let c = store.conn();
    c.execute(
        "INSERT INTO study_sites (name, url_prefix, passthrough_keys, default_translate, skip_translate, requires_login) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![name, prefix, profile.passthrough_keys, profile.default_translate.as_str(), profile.skip_translate, profile.requires_login],
    )
    .map_err(taken(&prefix))?;
    Ok(c.last_insert_rowid())
}

pub fn update(store: &Store, id: i64, u: &StudySiteUpdate) -> Result<(), String> {
    let mut site = get(store, id)?;
    if let Some(name) = &u.name {
        site.name = name_of(name)?;
    }
    if let Some(prefix) = &u.url_prefix {
        site.url_prefix = normalize_prefix(prefix)?;
        let inside = |url: &Option<String>| url.as_deref().is_some_and(|u| normalize_prefix(u).is_ok_and(|k| k.starts_with(&site.url_prefix)));
        if !inside(&site.resume_url) {
            site.resume_url = None;
        }
        if !inside(&site.last_visited_url) {
            (site.last_visited_url, site.last_visited_at) = (None, None);
        }
    }
    let p = u.profile.unwrap_or(site.profile);
    store
        .conn()
        .execute(
            &format!(
                "UPDATE study_sites SET name = ?2, url_prefix = ?3, passthrough_keys = ?4, default_translate = ?5, skip_translate = ?6,
                 requires_login = ?7, resume_url = ?8, last_visited_url = ?9, last_visited_at = ?10, {TOUCH} WHERE id = ?1"
            ),
            params![
                id,
                site.name,
                site.url_prefix,
                p.passthrough_keys,
                p.default_translate.as_str(),
                p.skip_translate,
                p.requires_login,
                site.resume_url,
                site.last_visited_url,
                site.last_visited_at
            ],
        )
        .map_err(taken(&site.url_prefix))?;
    Ok(())
}

/// Deletes the site. Its pages stay, unlinked: the user's stickies and notes on them are not the site's to take.
pub fn delete(store: &Store, id: i64) -> Result<(), String> {
    store.conn().execute("DELETE FROM study_sites WHERE id = ?1", [id]).map_err(err)?;
    Ok(())
}

/// The site whose prefix covers `url`, the longest when several do.
pub fn match_url(store: &Store, url: &str) -> Result<Option<StudySiteRow>, String> {
    Ok(matching(&list(store)?, url).cloned())
}

/// `match_url` over sites already listed.
pub fn matching<'a>(sites: &'a [StudySiteRow], url: &str) -> Option<&'a StudySiteRow> {
    let key = normalize_prefix(url).ok()?;
    sites.iter().filter(|s| key.starts_with(&s.url_prefix)).max_by_key(|s| s.url_prefix.len())
}

/// The site, if `url` is one of its pages.
fn site_of(store: &Store, id: i64, url: &str) -> Result<StudySiteRow, String> {
    let site = get(store, id)?;
    if !normalize_prefix(url)?.starts_with(&site.url_prefix) {
        return Err(msg!("studySites.outside"));
    }
    Ok(site)
}

/// "Continue from here". `None` clears it.
pub fn set_resume_url(store: &Store, id: i64, url: Option<&str>) -> Result<(), String> {
    match url {
        Some(u) => drop(site_of(store, id, u)?),
        None => drop(get(store, id)?),
    }
    store.conn().execute(&format!("UPDATE study_sites SET resume_url = ?2, {TOUCH} WHERE id = ?1"), params![id, url]).map_err(err)?;
    Ok(())
}

/// The page last read; the resume point stays where the user put it.
pub fn record_visit(store: &Store, id: i64, url: &str) -> Result<(), String> {
    site_of(store, id, url)?;
    store
        .conn()
        .execute("UPDATE study_sites SET last_visited_url = ?2, last_visited_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1", params![id, url])
        .map_err(err)?;
    Ok(())
}

/// Keeps a page read on the site from the DOM shown, with no request of its own (not even for its images), and queues
/// its embeddings under `embed_model`. A new page becomes a `site_page`; a page already saved stays where it is (the
/// inbox, the library) and is only linked to the site. Returns the article id.
// shortcut: a page already extracted is not saved again on later visits, so a page that changes keeps its first text;
// compare the text and re-save when study sites that change come up.
pub fn save_site_page(store: &Store, input: &SaveSitePageInput, embed_model: &str) -> Result<i64, String> {
    site_of(store, input.study_site_id, &input.url)?;
    if input.html.len() > crate::fetch::MAX_BODY {
        return Err(msg!("studySites.pageTooLarge", max = crate::fetch::MAX_BODY / (1024 * 1024)));
    }
    let norm = normalize(&input.url).map_err(|_| msg!("studySites.badUrl"))?;
    let (id, needs_work) = store.upsert_pending_as(&input.url, norm.as_str(), norm.host_str().unwrap_or_default(), ArticleKind::SitePage).map_err(err)?;
    let id = if needs_work {
        let extracted = extract(&input.html, &input.url).map_err(err);
        let canonical = extracted.as_ref().ok().and_then(|ir| ir.meta.canonical_url.as_deref()).and_then(|c| normalize(c).ok()).map(String::from);
        let fetched =
            Fetched { final_url: input.url.clone(), status: 200, content_type: Some(crate::ingest::RENDERED_CONTENT_TYPE.into()), html: input.html.clone() };
        store.save_fetched(id, Some(&fetched), extracted, canonical.as_deref()).map_err(err)?
    } else {
        id
    };
    store.conn().execute("UPDATE articles SET study_site_id = ?2 WHERE id = ?1", params![id, input.study_site_id]).map_err(err)?;
    crate::embed::enqueue(store, id, embed_model)?;
    Ok(id)
}

/// A page read on the site, captured from the browser: kept (`save_site_page`), marked read, and the site's last
/// visit moved to the URL it was kept under, which a redirect within the site may have changed since the reader asked.
pub fn capture_page(store: &Store, input: &SaveSitePageInput, embed_model: &str) -> Result<i64, String> {
    let id = save_site_page(store, input, embed_model)?;
    store.set_read_status(id, true).map_err(err)?;
    record_visit(store, input.study_site_id, &input.url)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::ArticleFilter;

    fn code<T: std::fmt::Debug>(r: Result<T, String>) -> String {
        serde_json::from_str::<serde_json::Value>(&r.unwrap_err()).unwrap()["code"].as_str().unwrap().to_string()
    }

    const PAGE: &str = "<html><head><title>Chapter 1</title></head><body><article><h1>Chapter 1</h1>\
        <p>Processes and threads share an address space only when the kernel says so; this chapter explains how the page tables \
        decide it, what a context switch has to save, and why the TLB has to be flushed or tagged on every switch.</p>\
        <p>The second paragraph keeps the extractor from calling this page thin by going on about schedulers for a while longer.</p>\
        </article></body></html>";

    #[test]
    fn prefixes_are_normalized_with_one_trailing_slash() {
        assert_eq!(normalize_prefix("HTTP://Kernel-Internals.org/book").unwrap(), "https://kernel-internals.org/book/");
        assert_eq!(normalize_prefix("https://a.dev/book///?x=1#top").unwrap(), "https://a.dev/book/");
        assert_eq!(normalize_prefix("https://a.dev").unwrap(), "https://a.dev/");
        assert_eq!(normalize_prefix("http://localhost:8080/x/").unwrap(), "http://localhost:8080/x/");
        assert_eq!(code(normalize_prefix("ftp://a.dev/")), "studySites.badUrl");
        assert_eq!(code(normalize_prefix("not a url")), "studySites.badUrl");
    }

    #[test]
    fn the_longest_prefix_wins_and_siblings_do_not_match() {
        let s = Store::open_in_memory().unwrap();
        let site = create(&s, "Docs", "https://a.dev/", StudySiteProfile::default()).unwrap();
        let book = create(&s, "Book", "https://a.dev/book", StudySiteProfile { passthrough_keys: true, ..Default::default() }).unwrap();
        let m = |u: &str| match_url(&s, u).unwrap().map(|s| s.id);
        assert_eq!(m("https://a.dev/book/ch1?x=1#y"), Some(book));
        assert_eq!(m("http://a.dev/book"), Some(book), "http folds into https");
        assert_eq!(m("https://a.dev/bookshelf"), Some(site));
        assert_eq!(m("https://b.dev/book/ch1"), None);
        assert_eq!(m("garbage"), None);
        assert_eq!(code(create(&s, "Again", "https://A.dev/book/", StudySiteProfile::default())), "studySites.exists");
        assert_eq!(code(create(&s, " ", "https://c.dev/", StudySiteProfile::default())), "studySites.emptyName");
        assert_eq!(code(create(&s, &"x".repeat(MAX_NAME_CHARS + 1), "https://c.dev/", StudySiteProfile::default())), "studySites.nameTooLong");
        assert!(get(&s, book).unwrap().profile.passthrough_keys);
    }

    #[test]
    fn update_changes_only_what_it_names() {
        let s = Store::open_in_memory().unwrap();
        let a = create(&s, "A", "https://a.dev/", StudySiteProfile { requires_login: true, ..Default::default() }).unwrap();
        let b = create(&s, "B", "https://b.dev/", StudySiteProfile::default()).unwrap();
        update(&s, a, &StudySiteUpdate { name: Some(" Renamed ".into()), ..Default::default() }).unwrap();
        let row = get(&s, a).unwrap();
        assert_eq!((row.name.as_str(), row.url_prefix.as_str(), row.profile.requires_login), ("Renamed", "https://a.dev/", true));
        let p = StudySiteProfile { default_translate: SiteTranslate::Mixed, skip_translate: true, ..Default::default() };
        update(&s, a, &StudySiteUpdate { url_prefix: Some("https://a.dev/docs".into()), profile: Some(p), ..Default::default() }).unwrap();
        let row = get(&s, a).unwrap();
        assert_eq!((row.url_prefix.as_str(), row.profile), ("https://a.dev/docs/", p));
        assert_eq!(code(update(&s, b, &StudySiteUpdate { url_prefix: Some("https://a.dev/docs/".into()), ..Default::default() })), "studySites.exists");
        assert_eq!(code(update(&s, 999, &StudySiteUpdate::default())), "studySites.notFound");
        assert_eq!(code(update(&s, b, &StudySiteUpdate { name: Some("".into()), ..Default::default() })), "studySites.emptyName");
    }

    #[test]
    fn a_visit_never_moves_the_resume_point() {
        let s = Store::open_in_memory().unwrap();
        let id = create(&s, "Book", "https://a.dev/book/", StudySiteProfile::default()).unwrap();
        set_resume_url(&s, id, Some("https://a.dev/book/ch3")).unwrap();
        record_visit(&s, id, "https://a.dev/book/glossary").unwrap();
        let row = get(&s, id).unwrap();
        assert_eq!((row.resume_url.as_deref(), row.last_visited_url.as_deref()), (Some("https://a.dev/book/ch3"), Some("https://a.dev/book/glossary")));
        assert!(row.last_visited_at.is_some());
        assert_eq!(code(record_visit(&s, id, "https://a.dev/blog/x")), "studySites.outside");
        assert_eq!(code(set_resume_url(&s, id, Some("https://b.dev/book/ch1"))), "studySites.outside");
        assert_eq!(code(record_visit(&s, 999, "https://a.dev/book/x")), "studySites.notFound");
        set_resume_url(&s, id, None).unwrap();
        assert_eq!(get(&s, id).unwrap().resume_url, None);
        assert_eq!(code(set_resume_url(&s, 999, None)), "studySites.notFound");
    }

    #[test]
    fn a_new_prefix_drops_the_resume_point_and_last_visit_it_no_longer_covers() {
        let s = Store::open_in_memory().unwrap();
        let id = create(&s, "Book", "https://a.dev/", StudySiteProfile::default()).unwrap();
        set_resume_url(&s, id, Some("https://a.dev/book/ch3")).unwrap();
        record_visit(&s, id, "https://a.dev/blog/x").unwrap();
        let urls = || {
            let r = get(&s, id).unwrap();
            (r.resume_url, r.last_visited_url, r.last_visited_at.is_some())
        };
        update(&s, id, &StudySiteUpdate { name: Some("Renamed".into()), ..Default::default() }).unwrap();
        assert_eq!(urls(), (Some("https://a.dev/book/ch3".into()), Some("https://a.dev/blog/x".into()), true), "a rename keeps both");
        update(&s, id, &StudySiteUpdate { url_prefix: Some("https://a.dev/book".into()), ..Default::default() }).unwrap();
        assert_eq!(urls(), (Some("https://a.dev/book/ch3".into()), None, false));
        update(&s, id, &StudySiteUpdate { url_prefix: Some("https://a.dev/docs".into()), ..Default::default() }).unwrap();
        assert_eq!(urls(), (None, None, false));
    }

    #[test]
    fn a_captured_page_records_the_visit_under_the_url_it_is_kept_under() {
        let s = Store::open_in_memory().unwrap();
        let site = create(&s, "Book", "https://a.dev/book/", StudySiteProfile::default()).unwrap();
        record_visit(&s, site, "https://a.dev/book/old").unwrap();
        let id = capture_page(&s, &SaveSitePageInput { study_site_id: site, url: "https://a.dev/book/ch2".into(), html: PAGE.into() }, "m").unwrap();
        let a = s.article_row(id).unwrap().unwrap();
        assert_eq!((a.original_url.as_str(), a.read_status.as_str()), ("https://a.dev/book/ch2", "read"));
        assert_eq!(get(&s, site).unwrap().last_visited_url.as_deref(), Some("https://a.dev/book/ch2"));
    }

    #[test]
    fn pages_are_kept_as_site_pages_and_saved_articles_keep_their_kind() {
        let s = Store::open_in_memory().unwrap();
        let site = create(&s, "Book", "https://a.dev/book/", StudySiteProfile::default()).unwrap();
        let page = SaveSitePageInput { study_site_id: site, url: "https://a.dev/book/ch1".into(), html: PAGE.into() };
        let id = save_site_page(&s, &page, "m").unwrap();
        let a = s.article_row(id).unwrap().unwrap();
        assert_eq!((a.kind, a.study_site_id, a.extraction_status.as_str(), a.title.as_deref()), (ArticleKind::SitePage, Some(site), "ok", Some("Chapter 1")));
        assert!(s.claim_next_job(&[crate::embed::JOB_TYPE]).unwrap().is_some(), "embeddings are queued");
        assert!(s.claim_next_job(&[crate::images::JOB_TYPE]).unwrap().is_none(), "no request of its own");
        assert_eq!(save_site_page(&s, &page, "m").unwrap(), id, "a second visit keeps the page");
        assert_eq!(s.list_articles(&ArticleFilter::StudySite { id: site }).unwrap().len(), 1);
        assert_eq!(get(&s, site).unwrap().pages, 1);

        let (saved, _) = s.upsert_pending("https://a.dev/book/ch2", "https://a.dev/book/ch2", "a.dev").unwrap();
        crate::ingest::save_rendered(&s, "https://a.dev/book/ch2", PAGE.replace("Chapter 1", "Chapter 2")).unwrap();
        let linked = save_site_page(&s, &SaveSitePageInput { url: "https://a.dev/book/ch2".into(), ..page.clone() }, "m").unwrap();
        let a = s.article_row(linked).unwrap().unwrap();
        assert_eq!((linked, a.kind, a.study_site_id), (saved, ArticleKind::Library, Some(site)));

        assert_eq!(code(save_site_page(&s, &SaveSitePageInput { url: "https://a.dev/blog".into(), ..page.clone() }, "m")), "studySites.outside");
        let huge = SaveSitePageInput { url: "https://a.dev/book/huge".into(), html: "x".repeat(crate::fetch::MAX_BODY + 1), ..page.clone() };
        assert_eq!(code(save_site_page(&s, &huge, "m")), "studySites.pageTooLarge");
        assert_eq!(s.find_article_by_url("https://a.dev/book/huge").unwrap(), None, "no pending row is left behind");
        delete(&s, site).unwrap();
        let a = s.article_row(id).unwrap().unwrap();
        assert_eq!((a.kind, a.study_site_id), (ArticleKind::SitePage, None), "the pages stay");
    }
}
