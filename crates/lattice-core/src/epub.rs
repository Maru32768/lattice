//! EPUB -> Article IR: one book is one article, its spine's chapters in reading order. An imported EPUB has no URL:
//! its identity is `local:epub/<sha256 of the file>`, so the same file again finds the same article. The archive is
//! kept as the snapshot, which re-extraction and the images job read; nothing in it is written to disk or run.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek};
use std::sync::{Arc, LazyLock};

use percent_encoding::percent_decode_str;
use quick_xml::events::Event;
use regex::{Captures, Regex};
use url::Url;
use zip::ZipArchive;
use zip::result::ZipError;

use crate::extract::{body_blocks, collapse};
use crate::feed_folders::attr;
use crate::images;
use crate::ir::{ArticleIr, ArticleMeta};
use crate::msg;
use crate::store::{NewSnapshot, Store, sha256_hex};

/// `original_url` and `normalized_url` of every imported EPUB.
pub const URL_PREFIX: &str = "local:epub/";
pub const CONTENT_TYPE: &str = "application/epub+zip";
pub const MAX_BYTES: usize = 50 * 1024 * 1024;
/// One file of the book, decompressed: a chapter or an image larger than this is a zip bomb, not a book. Above the
/// largest per-image cap (`images::MAX_MB_LIMIT`), so an image cut off here is one the images job refuses as too large.
const MAX_ENTRY: u64 = 20 * 1024 * 1024;
const _: () = assert!(MAX_ENTRY >= images::MAX_MB_LIMIT as u64 * 1024 * 1024);
/// All chapters together, decompressed. Under test, just above one chapter's cap, so a book over it is two chapters
/// rather than 200 MB.
const MAX_TEXT: usize = if cfg!(test) {
    MAX_ENTRY as usize + 4096
} else {
    200 * 1024 * 1024
};
/// All chapters' tags together. Parsing a tag costs memory a hundred times its bytes (a node, then up to a block), so
/// a book of tiny paragraphs under `MAX_TEXT` would still take gigabytes; a long book has a few hundred thousand. Small
/// under test, where a book over it is built in memory.
const MAX_TAGS: usize = if cfg!(test) {
    4_000
} else {
    1_000_000
};

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn unreadable() -> String {
    msg!("epub.unreadable")
}

/// Imports an EPUB the user picked and returns its article id; the same file again returns the existing one. `name`
/// (the file name without extension) is the title when the book has none.
pub fn import(store: &Store, bytes: &[u8], name: Option<&str>) -> Result<i64, String> {
    let ir = to_ir(bytes, name)?;
    let url = format!("{URL_PREFIX}{}", sha256_hex(bytes));
    let (id, needs_work) = store.upsert_pending(&url, &url, "").map_err(err)?;
    if needs_work {
        let snapshot = NewSnapshot { final_url: &url, status: 200, content_type: Some(CONTENT_TYPE), body: bytes };
        store.save_snapshot(id, Some(&snapshot), Ok(ir), None).map_err(err)?;
        images::enqueue(store, id)?;
    }
    Ok(id)
}

/// Converts the stored book again; the title the app found (not the user's name) is the fallback, as on import.
pub fn reextract(store: &Store, id: i64, bytes: &[u8]) -> Result<i64, String> {
    let title = store.article_row(id).map_err(err)?.and_then(|a| a.auto_title.or(a.title));
    store.save_snapshot(id, None, to_ir(bytes, title.as_deref()), None).map_err(err)?;
    images::enqueue(store, id)?;
    Ok(id)
}

/// An image block's `src` naming a file inside the book (`epub:/OEBPS/images/a.png`).
pub(crate) fn is_image(src: &str) -> bool {
    src.starts_with("epub:")
}

/// Title: the book's `dc:title`, else `fallback`, else the first line of text.
pub fn to_ir(bytes: &[u8], fallback: Option<&str>) -> Result<ArticleIr, String> {
    if too_many_ends(bytes) {
        return Err(unreadable());
    }
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(|_| unreadable())?;
    let container = read_text(&mut zip, "META-INF/container.xml")?;
    let opf = values(&container, "rootfile", "full-path")?.into_iter().next().and_then(|p| in_book(&p)).ok_or_else(unreadable)?;
    let package = Package::parse(&read_text(&mut zip, &entry(&opf).ok_or_else(unreadable)?)?)?;
    // A chapter the spine names twice is read once: repeating one is how a small book would pass for a huge one.
    let mut seen = HashSet::new();
    let chapters: Vec<(Url, String)> = package
        .spine
        .iter()
        .filter_map(|id| opf.join(package.documents.get(id)?).ok())
        .filter_map(|url| entry(&url).map(|name| (url, name)))
        .filter(|(_, name)| seen.insert(name.clone()))
        .collect();
    // Fonts are often obfuscated, which hides nothing to read; a chapter listed here is encrypted for real.
    let encrypted: HashSet<String> = match read(&mut zip, "META-INF/encryption.xml")? {
        Some(xml) => values(&decode(&xml), "CipherReference", "URI")?.iter().filter_map(|u| entry(&in_book(u)?)).collect(),
        None => HashSet::new(),
    };
    if chapters.iter().any(|(_, name)| encrypted.contains(name)) {
        return Err(msg!("epub.drm"));
    }
    let mut blocks = Vec::new();
    let (mut total, mut tags) = (0, 0);
    for (url, name) in &chapters {
        // A chapter the manifest names but the archive lacks: the rest of the book still reads.
        let Some(raw) = read(&mut zip, name)? else {
            continue;
        };
        total += raw.len();
        tags += raw.iter().filter(|&&b| b == b'<').count();
        if raw.len() as u64 > MAX_ENTRY || total > MAX_TEXT || tags > MAX_TAGS {
            return Err(unreadable());
        }
        blocks.extend(body_blocks(&self_closed(&cdata_as_text(&decode(&raw))), url));
    }
    if blocks.is_empty() {
        return Err(msg!("epub.empty"));
    }
    let non_empty = |s: &str| Some(s.trim().to_string()).filter(|s| !s.is_empty());
    let first_line = || blocks.iter().find(|b| !b.text.is_empty()).map(|b| b.text.chars().take(80).collect::<String>());
    let title = package.meta.title.or_else(|| fallback.and_then(non_empty)).or_else(first_line);
    Ok(ArticleIr { meta: ArticleMeta { title, ..package.meta }, blocks })
}

/// The zip crate tries every end-of-central-directory record in the file, last first, and reads the directory each
/// names before giving up on it; under a zip64 one it tries each zip64 record before it the same way. Thousands of
/// false ones of either kind take hours to open. A book has one, or a few when a file it stores happens to hold the
/// signature.
fn too_many_ends(bytes: &[u8]) -> bool {
    bytes.windows(4).filter(|w| matches!(w, [b'P', b'K', 5 | 6, 6])).nth(16).is_some()
}

/// A path inside the book as a URL (`epub:/OEBPS/content.opf`), against which the book's relative hrefs resolve.
fn in_book(path: &str) -> Option<Url> {
    Url::parse("epub:/").ok()?.join(path).ok()
}

/// The archive's name for a file of the book: its path, decoded, without the leading `/`. `None` outside the book.
fn entry(url: &Url) -> Option<String> {
    (url.scheme() == "epub").then(|| percent_decode_str(url.path().trim_start_matches('/')).decode_utf8_lossy().into_owned())
}

/// The file `name`, read up to one byte past `MAX_ENTRY` so that a larger one shows; `None` when there is no such file.
fn read<R: Read + Seek>(zip: &mut ZipArchive<R>, name: &str) -> Result<Option<Vec<u8>>, String> {
    let file = match zip.by_name(name) {
        Ok(file) => file,
        Err(ZipError::FileNotFound) => return Ok(None),
        Err(_) => return Err(unreadable()),
    };
    let mut out = Vec::new();
    file.take(MAX_ENTRY + 1).read_to_end(&mut out).map_err(|_| unreadable())?;
    Ok(Some(out))
}

/// A file the book cannot do without (the container, the package document).
fn read_text<R: Read + Seek>(zip: &mut ZipArchive<R>, name: &str) -> Result<String, String> {
    match read(zip, name)? {
        Some(raw) if raw.len() as u64 <= MAX_ENTRY => Ok(decode(&raw)),
        _ => Err(unreadable()),
    }
}

/// UTF-16 and UTF-8 by their byte order mark, which is what XML allows besides a declared encoding; anything else is
/// read as UTF-8, as EPUB requires.
fn decode(raw: &[u8]) -> String {
    encoding_rs::UTF_8.decode(raw).0.into_owned()
}

/// The `attr` of every `element` in an XML document.
fn values(xml: &str, element: &str, name: &str) -> Result<Vec<String>, String> {
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut out = Vec::new();
    loop {
        match reader.read_event().map_err(|_| unreadable())? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == element => out.extend(attr(&e, name)),
            Event::Eof => return Ok(out),
            _ => {}
        }
    }
}

#[derive(Default)]
struct Package {
    meta: ArticleMeta,
    /// The manifest's XHTML documents: id -> href.
    documents: HashMap<String, String>,
    /// The ids of the reading order.
    spine: Vec<String>,
}

impl Package {
    fn parse(xml: &str) -> Result<Package, String> {
        let mut reader = quick_xml::Reader::from_str(xml);
        let mut p = Package::default();
        let mut authors = Vec::new();
        // The Dublin Core element being read, and its text so far as written (entities still escaped).
        let mut field: Option<(String, String)> = None;
        loop {
            match reader.read_event().map_err(|_| unreadable())? {
                Event::Start(e) if matches!(e.local_name().as_ref(), "title" | "creator" | "language") => {
                    field = Some((e.local_name().as_ref().to_string(), String::new()));
                }
                Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                    "item" if matches!(attr(&e, "media-type").as_deref(), Some("application/xhtml+xml" | "text/html")) => {
                        if let (Some(id), Some(href)) = (attr(&e, "id"), attr(&e, "href")) {
                            p.documents.insert(id, href);
                        }
                    }
                    "itemref" => p.spine.extend(attr(&e, "idref")),
                    _ => {}
                },
                Event::Text(t) => {
                    if let Some((_, s)) = &mut field {
                        s.push_str(&t.into_inner());
                    }
                }
                Event::CData(t) => {
                    if let Some((_, s)) = &mut field {
                        s.push_str(&quick_xml::escape::escape(t.into_inner()));
                    }
                }
                Event::GeneralRef(r) => {
                    if let Some((_, s)) = &mut field {
                        s.push_str(&format!("&{};", r.into_inner()));
                    }
                }
                Event::End(_) => {
                    let Some((name, raw)) = field.take() else {
                        continue;
                    };
                    let text = quick_xml::escape::unescape(&raw).map_or_else(|_| raw.clone(), Cow::into_owned);
                    let text = Some(collapse(&text).trim().to_string()).filter(|t| !t.is_empty());
                    match name.as_str() {
                        "title" => p.meta.title = p.meta.title.take().or(text),
                        "creator" => authors.extend(text),
                        _ => p.meta.language = p.meta.language.take().or(text),
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        p.meta.author = Some(authors.join(", ")).filter(|a| !a.is_empty());
        Ok(p)
    }
}

/// XHTML closes an empty element with `/>`, which an HTML parser ignores on all but void elements: `<title/>` would
/// swallow the rest of the chapter as its text, and `<a id="p1"/>` would wrap the rest in a link. As a pair, each
/// stays empty.
fn self_closed(html: &str) -> Cow<'_, str> {
    const VOID: &[&str] = &["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<([A-Za-z][\w:.-]*)(\s[^<>]*?)?/>").expect("static regex"));
    TAG.replace_all(html, |c: &Captures| {
        let name = &c[1];
        if VOID.contains(&name.to_ascii_lowercase().as_str()) {
            c[0].to_string()
        } else {
            format!("<{name}{}></{name}>", c.get(2).map_or("", |m| m.as_str()))
        }
    })
}

/// XHTML's CDATA sections hold text, which an HTML parser takes for a comment and drops: as escaped text, it stays.
fn cdata_as_text(html: &str) -> Cow<'_, str> {
    static CDATA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!\[CDATA\[(.*?)\]\]>").expect("static regex"));
    CDATA.replace_all(html, |c: &Captures| c[1].replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"))
}

/// A stored book's images, for the images job: each read on its own from the archive opened once.
pub(crate) struct Images(ZipArchive<Cursor<Arc<[u8]>>>);

impl Images {
    pub(crate) fn open(bytes: Vec<u8>) -> Result<Images, String> {
        ZipArchive::new(Cursor::new(Arc::from(bytes))).map(Images).map_err(|_| unreadable())
    }

    /// A raster image's type and bytes; `None` when the book has no such file, or it cannot be read or stored (SVG).
    pub(crate) fn image(&self, src: &str) -> Option<(&'static str, Vec<u8>)> {
        let name = entry(&Url::parse(src).ok()?)?;
        let bytes = read(&mut self.0.clone(), &name).ok()??;
        Some((images::sniff(&bytes)?, bytes))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::io::Write;

    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    use super::*;
    use crate::ir::{BlockKind, Inline};

    pub(crate) const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

    /// An EPUB of `files` (archive name, bytes) after its mimetype and a container that points at `OEBPS/content.opf`.
    fn book(files: &[(&str, &[u8])]) -> Vec<u8> {
        let container = br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
        let mut w = ZipWriter::new(Cursor::new(Vec::new()));
        let stored = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, bytes) in [("mimetype", CONTENT_TYPE.as_bytes()), ("META-INF/container.xml", container)].into_iter().chain(files.iter().copied()) {
            w.start_file(name, stored).unwrap();
            w.write_all(bytes).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    const OPF: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>Designing &amp; Data</dc:title><dc:creator>Ann Author</dc:creator><dc:creator>Bob Writer</dc:creator><dc:language>en</dc:language>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="Text/ch%201.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="fig" href="Images/fig.png" media-type="image/png"/>
<item id="css" href="style.css" media-type="text/css"/>
</manifest>
<spine><itemref idref="c1"/><itemref idref="css"/><itemref idref="c2"/></spine>
</package>"#;

    const CH1: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title/><script src="x.js"/></head>
<body><a id="p1"/><h1>Chapter One</h1><p>First paragraph.</p><script>alert("never text")</script>
<p><img src="../Images/fig.png" alt="Figure 1"/></p><p><img src="../Images/logo.svg"/><img src="gone.png"/></p></body></html>"#;

    const CH2: &str = r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body><h2>Two</h2><ul><li>alpha</li><li>beta</li></ul>
<aside epub:type="footnote"><p>A note.</p></aside></body></html>"#;

    /// Two chapters (the first under a name with a space) around a stylesheet the spine names, a PNG, an SVG, and a
    /// chapter's image that is missing.
    pub(crate) fn two_chapters() -> Vec<u8> {
        book(&[
            ("OEBPS/content.opf", OPF.as_bytes()),
            ("OEBPS/Text/ch 1.xhtml", CH1.as_bytes()),
            ("OEBPS/Text/ch2.xhtml", CH2.as_bytes()),
            ("OEBPS/style.css", b"p { color: red }"),
            ("OEBPS/Images/fig.png", PNG),
            ("OEBPS/Images/logo.svg", b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>x()</script></svg>"),
        ])
    }

    fn kinds(ir: &ArticleIr) -> Vec<(&str, &str)> {
        ir.blocks.iter().map(|b| (b.kind.as_str(), b.text.as_str())).collect()
    }

    #[test]
    fn reads_the_spine_in_order_with_its_metadata() {
        let ir = to_ir(&two_chapters(), Some("file name")).unwrap();
        assert_eq!(ir.meta.title.as_deref(), Some("Designing & Data"));
        assert_eq!(ir.meta.author.as_deref(), Some("Ann Author, Bob Writer"));
        assert_eq!(ir.meta.language.as_deref(), Some("en"));
        assert_eq!(
            kinds(&ir),
            [
                ("heading", "Chapter One"),
                ("paragraph", "First paragraph."),
                ("image", "Figure 1"),
                ("image", ""),
                ("image", ""),
                ("heading", "Two"),
                ("list_item", "alpha"),
                ("list_item", "beta"),
                ("paragraph", "A note."),
            ],
            "the script and the stylesheet are dropped, and the footnote aside kept"
        );
        let srcs: Vec<_> = ir.blocks.iter().filter_map(|b| b.attrs.src.as_deref()).collect();
        assert_eq!(srcs, ["epub:/OEBPS/Images/fig.png", "epub:/OEBPS/Images/logo.svg", "epub:/OEBPS/Text/gone.png"]);
        assert_eq!(ir.blocks[0].attrs.level, Some(1));
    }

    #[test]
    fn a_web_page_never_names_an_image_inside_a_book() {
        let blocks = body_blocks("<body><p>x</p><img src=\"epub:/OEBPS/a.png\"><img src=\"/b.png\"></body>", &Url::parse("https://example.com/p").unwrap());
        let srcs: Vec<_> = blocks.iter().filter_map(|b| b.attrs.src.as_deref()).collect();
        assert_eq!(srcs, ["https://example.com/b.png"]);
    }

    #[test]
    fn a_chapter_keeps_only_web_links_and_images_from_the_web_or_the_book() {
        let ch = r#"<html><body><p>See <a href="ch2.xhtml#n">two</a>, <a href="https://example.com/x">the site</a> and <a href="javascript:alert(1)">this</a>.</p>
<img src="file:///C:/x.png"/><img src="data:image/png;base64,AAAA"/><img src="https://example.com/i.png"/><img src="../Images/fig.png"/></body></html>"#;
        let ir = to_ir(&book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", ch.as_bytes())]), None).unwrap();
        let hrefs: Vec<_> = ir
            .blocks
            .iter()
            .flat_map(|b| &b.inlines)
            .filter_map(|i| match i {
                Inline::Link { href, .. } => Some(href.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(hrefs, ["https://example.com/x"]);
        let srcs: Vec<_> = ir.blocks.iter().filter_map(|b| b.attrs.src.as_deref()).collect();
        assert_eq!(srcs, ["https://example.com/i.png", "epub:/OEBPS/Images/fig.png"]);
    }

    #[test]
    fn a_chapter_keeps_its_footer_and_leaves_out_its_navigation() {
        let ch = "<html><body><nav><p>Contents</p></nav><p>Text.</p><footer><p>Notes for this chapter.</p></footer></body></html>";
        let ir = to_ir(&book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", ch.as_bytes())]), None).unwrap();
        assert_eq!(kinds(&ir), [("paragraph", "Text."), ("paragraph", "Notes for this chapter.")]);
    }

    #[test]
    fn reads_the_text_of_a_cdata_section() {
        let ch = "<html><body><p><![CDATA[Read A & B, <not a tag/>.]]></p><script><![CDATA[x()]]></script>
<pre><![CDATA[if a &lt; b &&
  <b> &copy]]></pre></body></html>";
        let ir = to_ir(&book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", ch.as_bytes())]), None).unwrap();
        assert_eq!(
            kinds(&ir),
            [
                ("paragraph", "Read A & B, <not a tag/>."),
                (
                    "code",
                    "if a &lt; b &&
  <b> &copy"
                )
            ],
            "a CDATA section's text is literal"
        );
    }

    #[test]
    fn title_falls_back_to_the_name_then_the_first_line() {
        let opf = OPF.replace("<dc:title>Designing &amp; Data</dc:title>", "");
        let bytes = book(&[("OEBPS/content.opf", opf.as_bytes()), ("OEBPS/Text/ch2.xhtml", CH2.as_bytes())]);
        assert_eq!(to_ir(&bytes, Some(" my-book ")).unwrap().meta.title.as_deref(), Some("my-book"));
        assert_eq!(to_ir(&bytes, None).unwrap().meta.title.as_deref(), Some("Two"));
    }

    #[test]
    fn reads_metadata_in_a_cdata_section() {
        let opf = OPF.replace("<dc:title>Designing &amp; Data</dc:title>", "<dc:title><![CDATA[Tom & <Jerry>]]> &amp; Co</dc:title>");
        let bytes = book(&[("OEBPS/content.opf", opf.as_bytes()), ("OEBPS/Text/ch2.xhtml", CH2.as_bytes())]);
        assert_eq!(to_ir(&bytes, Some("file")).unwrap().meta.title.as_deref(), Some("Tom & <Jerry> & Co"));
    }

    #[test]
    fn imports_once_per_file_and_reextracts_in_place() {
        let s = Store::open_in_memory().unwrap();
        let bytes = two_chapters();
        let id = import(&s, &bytes, Some("book")).unwrap();
        assert_eq!(import(&s, &bytes, None).unwrap(), id, "same file, same article");
        let a = s.article_row(id).unwrap().unwrap();
        assert!(a.original_url.starts_with(URL_PREFIX) && a.domain.is_empty());
        assert_eq!((a.title.as_deref(), a.extraction_status.as_str(), a.thin, a.pdf), (Some("Designing & Data"), "ok", false, false));
        assert_eq!(s.active_jobs(images::JOB_TYPE).unwrap().len(), 1, "its images are stored now, not at the next start");
        let ids: Vec<i64> = s.get_article(id, "ja").unwrap().unwrap().blocks.iter().map(|b| b.id).collect();
        assert_eq!(crate::ingest::reextract(&s, id).unwrap(), id);
        let v = s.get_article(id, "ja").unwrap().unwrap();
        assert_eq!(v.blocks.iter().map(|b| b.id).collect::<Vec<_>>(), ids, "re-extraction converts the stored book");
        assert_eq!(v.article.title.as_deref(), Some("Designing & Data"));
        let a = s.article_row(id).unwrap().unwrap();
        assert_eq!((a.extraction_status.as_str(), a.last_error), ("ok", None), "the web extractor would fail on the zip and keep the old blocks");
    }

    #[test]
    fn reextracting_a_book_without_a_title_keeps_its_file_name_and_stores_its_images_again() {
        let s = Store::open_in_memory().unwrap();
        let opf = OPF.replace("<dc:title>Designing &amp; Data</dc:title>", "");
        let bytes = book(&[("OEBPS/content.opf", opf.as_bytes()), ("OEBPS/Text/ch 1.xhtml", CH1.as_bytes()), ("OEBPS/Images/fig.png", PNG)]);
        let id = import(&s, &bytes, Some("my-book")).unwrap();
        s.exec_for_test("DELETE FROM processing_jobs");
        crate::ingest::reextract(&s, id).unwrap();
        assert_eq!(s.article_row(id).unwrap().unwrap().title.as_deref(), Some("my-book"), "not the first line, Chapter One");
        assert_eq!(s.active_jobs(images::JOB_TYPE).unwrap().len(), 1);
    }

    #[test]
    fn an_outdated_extraction_reads_the_book_again() {
        let s = Store::open_in_memory().unwrap();
        let id = import(&s, &two_chapters(), None).unwrap();
        s.exec_for_test(&format!("UPDATE articles SET extraction_version = 0 WHERE id = {id}"));
        s.exec_for_test(&format!("DELETE FROM blocks WHERE article_id = {id} AND kind = 'list_item'"));
        crate::ingest::reextract_outdated(&s, id).unwrap();
        let blocks = s.get_article(id, "ja").unwrap().unwrap().blocks;
        assert_eq!(blocks.iter().filter(|b| b.block.kind == BlockKind::ListItem).count(), 2, "not the web extractor, which reads no zip");
    }

    #[test]
    fn refuses_drm_but_not_obfuscated_fonts() {
        let encryption = |uri: &str| {
            format!(
                r#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
<enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
<enc:CipherData><enc:CipherReference URI="{uri}"/></enc:CipherData></enc:EncryptedData></encryption>"#
            )
        };
        let with = |uri: &str| {
            let xml = encryption(uri);
            book(&[("META-INF/encryption.xml", xml.as_bytes()), ("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", CH2.as_bytes())])
        };
        assert_eq!(to_ir(&with("OEBPS/Text/ch2.xhtml"), None).err(), Some(msg!("epub.drm")));
        assert_eq!(to_ir(&with("OEBPS/Text/ch%201.xhtml"), None).err(), Some(msg!("epub.drm")), "the URI names `ch 1.xhtml` encoded");
        assert_eq!(to_ir(&with("OEBPS/Fonts/a.otf"), None).unwrap().blocks.len(), 4);
    }

    #[test]
    fn refuses_what_is_not_a_book_or_has_no_text() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(import(&s, b"not a zip at all", None), Err(msg!("epub.unreadable")));
        assert_eq!(to_ir(&book(&[]), None).err(), Some(msg!("epub.unreadable")), "no package document");
        assert_eq!(to_ir(&book(&[("OEBPS/content.opf", b"<package><manifest")]), None).err(), Some(msg!("epub.unreadable")));
        let blank = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", b"<html><body><p> </p><script>x</script></body></html>")]);
        assert_eq!(import(&s, &blank, None), Err(msg!("epub.empty")));
        let count: i64 = s.conn().query_row("SELECT count(*) FROM articles", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0, "nothing is stored for a book that does not read");
    }

    #[test]
    fn reads_utf16_chapters_by_their_byte_order_mark() {
        let mut ch: Vec<u8> = vec![0xFF, 0xFE];
        ch.extend("<html><body><p>日本語の本文。</p></body></html>".encode_utf16().flat_map(u16::to_le_bytes));
        let bytes = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", &ch)]);
        assert_eq!(kinds(&to_ir(&bytes, None).unwrap()), [("paragraph", "日本語の本文。")]);
    }

    /// A book whose end-of-central-directory record is followed by `fakes` copies that each claim one more file than it has.
    fn with_false_ends(mut bytes: Vec<u8>, fakes: usize) -> Vec<u8> {
        let mut end = bytes[bytes.len() - 22..].to_vec();
        let files = u16::from_le_bytes([end[10], end[11]]) + 1;
        end[8..10].copy_from_slice(&files.to_le_bytes());
        end[10..12].copy_from_slice(&files.to_le_bytes());
        for _ in 0..fakes {
            bytes.extend_from_slice(&end);
        }
        bytes
    }

    #[test]
    fn refuses_a_zip_of_more_end_records_than_a_book_has() {
        assert!(to_ir(&with_false_ends(two_chapters(), 15), None).is_ok(), "the zip crate passes over a few");
        assert_eq!(to_ir(&with_false_ends(two_chapters(), 16), None).err(), Some(msg!("epub.unreadable")));
    }

    #[test]
    fn counts_zip64_end_records_too() {
        let with = |n: usize| {
            let stored = b"PK\x06\x06".repeat(n);
            book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", CH2.as_bytes()), ("OEBPS/data.bin", &stored)])
        };
        assert!(to_ir(&with(15), None).is_ok(), "the archive's own end record and 15 more");
        assert_eq!(to_ir(&with(16), None).err(), Some(msg!("epub.unreadable")));
    }

    #[test]
    fn a_chapter_the_spine_repeats_is_read_once() {
        let opf = OPF.replace(r#"<itemref idref="c2"/>"#, r#"<itemref idref="c2"/><itemref idref="c2"/><itemref idref="c2"/>"#);
        let bytes = book(&[("OEBPS/content.opf", opf.as_bytes()), ("OEBPS/Text/ch2.xhtml", b"<html><body><p>Once.</p></body></html>")]);
        assert_eq!(kinds(&to_ir(&bytes, None).unwrap()), [("paragraph", "Once.")]);
    }

    #[test]
    fn refuses_a_file_or_book_larger_than_its_cap() {
        let chapter = |len: u64| {
            let mut ch = b"<html><body><p>a</p></body></html>".to_vec();
            ch.resize(len as usize, b' ');
            ch
        };
        let (big, small) = (chapter(MAX_ENTRY + 1), chapter(8192));
        let one = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", &big)]);
        assert_eq!(to_ir(&one, None).err(), Some(msg!("epub.unreadable")), "a chapter");
        let (full, opf) = (chapter(MAX_ENTRY), format!("{OPF}{}", " ".repeat(MAX_ENTRY as usize)));
        let two = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch 1.xhtml", &small), ("OEBPS/Text/ch2.xhtml", &full)]);
        assert_eq!(to_ir(&two, None).err(), Some(msg!("epub.unreadable")), "the chapters together");
        let package = book(&[("OEBPS/content.opf", opf.as_bytes()), ("OEBPS/Text/ch2.xhtml", &small)]);
        assert_eq!(to_ir(&package, None).err(), Some(msg!("epub.unreadable")), "the package document");
        let control = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", &small)]);
        assert_eq!(kinds(&to_ir(&control, None).unwrap()), [("paragraph", "a")]);
    }

    /// Under test the tag cap is 4,000, below the 5,000 levels that overflowed a 2 MB stack, so the depth stays under the
    /// cap and the stack is smaller instead.
    #[test]
    fn a_deeply_nested_chapter_is_cut_off_instead_of_overflowing_the_stack() {
        let ch = format!("<html><body><p>top</p>{}<p>deep</p></body></html>", "<div>".repeat(3900));
        let bytes = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", ch.as_bytes())]);
        let ir = std::thread::Builder::new().stack_size(1024 * 1024).spawn(move || to_ir(&bytes, None)).unwrap().join().unwrap().unwrap();
        assert_eq!(kinds(&ir), [("paragraph", "top")]);
    }

    /// Each tag costs a node while a chapter is parsed and up to a block after: tiny paragraphs that stay under the byte
    /// caps would still take gigabytes. The cap holds for the book as a whole, not each chapter.
    #[test]
    fn refuses_a_book_of_more_tags_than_any_book_has() {
        let half = "<p>a</p>".repeat(MAX_TAGS / 4 + 1);
        let html = |p: &str| format!("<html><body>{p}</body></html>");
        let one = book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch2.xhtml", html(&half).as_bytes())]);
        assert_eq!(to_ir(&one, None).map(|ir| ir.blocks.len()), Ok(MAX_TAGS / 4 + 1), "half the cap reads");
        let two =
            book(&[("OEBPS/content.opf", OPF.as_bytes()), ("OEBPS/Text/ch 1.xhtml", html(&half).as_bytes()), ("OEBPS/Text/ch2.xhtml", html(&half).as_bytes())]);
        assert_eq!(to_ir(&two, None).err(), Some(msg!("epub.unreadable")));
    }
}
