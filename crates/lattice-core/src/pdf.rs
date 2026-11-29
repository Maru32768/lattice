//! PDF -> Article IR, Page view regions, and cropped figure PNGs.
//!
//! Powered by Google PDFium (`pdf_engine`), official `PP-DocLayoutV3` ONNX (`pdf_layout`), and
//! single-pass assembly (`pdf_assemble`). Original PDF bytes are stored in `snapshots` so
//! re-extraction and Page view work offline once the layout model is cached.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::{Mutex, RwLock};

use serde::{Deserialize, Serialize};

use crate::images;
use crate::ir::ArticleIr;
use crate::msg;
use crate::pdf_assemble;
use crate::pdf_engine::{PageData, PdfEngine, RgbImage, crop_rendered_region_png};
use crate::pdf_layout::{LayoutModel, LayoutRegion};
use crate::pdf_worker::{self, Request, Session};
use crate::store::{NewSnapshot, Store, sha256_hex};

/// `original_url` and `normalized_url` of every PDF imported from a file.
pub const URL_PREFIX: &str = "local:pdf/";
pub const CONTENT_TYPE: &str = "application/pdf";
/// Larger than any paper; also the download cap for a PDF URL.
pub const MAX_BYTES: usize = 50 * 1024 * 1024;

/// DPI used to rasterize pages for `PP-DocLayoutV3` layout inference (resized to 800x800 internally).
const LAYOUT_DPI: f32 = 150.0;
/// DPI used to render pages when cropping Reader figures (`pdf-figure:v2:`).
const FIGURE_DPI: f32 = 200.0;

/// Stage of PDF extraction reported from the worker to the caller.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExtractPhase {
    /// Preparing or loading the layout detection model (including first-time download).
    Model,
    /// Extracting text and running layout detection page by page (`done` of `total`).
    Pages,
    /// Assembling paragraphs, figures, tables, and Page view regions.
    Assemble,
}

/// Live progress snapshot emitted during PDF extraction.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExtractProgress {
    pub phase: ExtractPhase,
    pub done: usize,
    pub total: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ModelConfig {
    pub models_dir: PathBuf,
    pub allow_download: bool,
}

static MODEL_CONFIG: RwLock<Option<ModelConfig>> = RwLock::new(None);

/// Configures where `PP-DocLayoutV3` weights live and whether missing weights may be downloaded on
/// first PDF parse. GUI passes `(models_dir, true)`; CLI passes `(models_dir, false)`.
pub fn configure_models(models_dir: PathBuf, allow_download: bool) {
    if let Ok(mut guard) = MODEL_CONFIG.write() {
        *guard = Some(ModelConfig { models_dir, allow_download });
    }
}

fn current_model_config() -> Option<ModelConfig> {
    MODEL_CONFIG.read().ok().and_then(|g| g.clone())
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

/// By the declared type, or by the magic bytes when a server says nothing useful.
pub fn is_pdf(content_type: Option<&str>, body: &[u8]) -> bool {
    content_type.is_some_and(|ct| ct.trim().to_ascii_lowercase().starts_with(CONTENT_TYPE)) || body.starts_with(b"%PDF-")
}

/// Imports a PDF the user picked and returns its article id; the same file again returns the
/// existing one. `name` (the file name without extension) is the title when the PDF has none.
pub fn import(store: &Store, bytes: &[u8], name: Option<&str>) -> Result<i64, String> {
    import_with_progress(store, bytes, name, |_| {})
}

/// Like `import`, invoking `on_progress` as model preparation, pages, and assembly advance.
pub fn import_with_progress(store: &Store, bytes: &[u8], name: Option<&str>, on_progress: impl FnMut(ExtractProgress)) -> Result<i64, String> {
    let (ir, regions) = extract_with_progress(bytes, name, current_model_config(), on_progress)?;
    let hash = sha256_hex(bytes);
    let url = format!("{URL_PREFIX}{hash}");
    let (id, needs_work) = store.upsert_pending(&url, &url, "").map_err(err)?;
    if needs_work {
        store.save_snapshot(id, Some(&snapshot(&url, bytes)), Ok(ir), None).map_err(err)?;
        store.save_pdf_regions(id, &hash, &regions).map_err(err)?;
        images::enqueue(store, id)?;
    }
    Ok(id)
}

/// A PDF fetched from a URL: like a page, a failed extraction is recorded on the article. A worker
/// that did not start (or could not reach the layout model) fails the job as well so it retries.
pub fn store_fetched(store: &Store, id: i64, final_url: &str, bytes: &[u8]) -> Result<i64, String> {
    let read = extract(bytes, None);
    let transient = transient_error(&read);
    let (ir_res, regions) = match read {
        Ok((ir, r)) => (Ok(ir), Some(r)),
        Err(e) => (Err(e), None),
    };
    let id = store.save_snapshot(id, Some(&snapshot(final_url, bytes)), ir_res, None).map_err(err)?;
    if let Some(regions) = regions {
        store.save_pdf_regions(id, &sha256_hex(bytes), &regions).map_err(err)?;
    }
    images::enqueue(store, id)?;
    transient.map_or(Ok(id), Err)
}

/// Extracts the stored bytes again; the title the app found (not the user's name) is the fallback,
/// as on import. A worker or model availability failure leaves the existing article intact.
pub fn reextract(store: &Store, id: i64, bytes: &[u8]) -> Result<i64, String> {
    reextract_with(store, id, bytes, current_model_config(), |_| {})
}

/// Like `reextract`, invoking `on_progress` as model preparation, pages, and assembly advance.
pub fn reextract_with_progress(store: &Store, id: i64, bytes: &[u8], on_progress: impl FnMut(ExtractProgress)) -> Result<i64, String> {
    reextract_with(store, id, bytes, current_model_config(), on_progress)
}

fn reextract_with(store: &Store, id: i64, bytes: &[u8], model: Option<ModelConfig>, on_progress: impl FnMut(ExtractProgress)) -> Result<i64, String> {
    let title = store.article_row(id).map_err(err)?.and_then(|a| a.auto_title.or(a.title));
    let read = extract_with_progress(bytes, title.as_deref(), model, on_progress);
    if let Some(e) = transient_error(&read) {
        return Err(e);
    }
    let (ir_res, regions) = match read {
        Ok((ir, r)) => (Ok(ir), Some(r)),
        Err(e) => (Err(e), None),
    };
    let id = store.save_snapshot(id, None, ir_res, None).map_err(err)?;
    if let Some(regions) = regions {
        store.save_pdf_regions(id, &sha256_hex(bytes), &regions).map_err(err)?;
    }
    images::enqueue(store, id)?;
    Ok(id)
}

/// Errors that reflect process or layout-model availability rather than a broken PDF.
fn transient_error<T>(read: &Result<T, String>) -> Option<String> {
    let e = read.as_ref().err()?;
    let worker_failed = msg!("pdf.workerFailed");
    let not_downloaded = msg!("pdf.modelNotDownloaded");
    if *e == worker_failed || *e == not_downloaded || e.contains("\"pdf.modelDownloadFailed\"") {
        Some(e.clone())
    } else {
        None
    }
}

fn snapshot<'a>(url: &'a str, bytes: &'a [u8]) -> NewSnapshot<'a> {
    NewSnapshot { final_url: url, status: 200, content_type: Some(CONTENT_TYPE), body: bytes }
}

/// Single-pass extraction returning both Reader `ArticleIr` and Page view `Vec<Region>`.
pub(crate) fn extract(bytes: &[u8], fallback: Option<&str>) -> Result<(ArticleIr, Vec<Region>), String> {
    extract_with_progress(bytes, fallback, current_model_config(), |_| {})
}

fn extract_with_progress(
    bytes: &[u8],
    fallback: Option<&str>,
    model: Option<ModelConfig>,
    on_progress: impl FnMut(ExtractProgress),
) -> Result<(ArticleIr, Vec<Region>), String> {
    pdf_worker::ask_with_progress(Request::Extract { fallback: fallback.map(str::to_owned), model: model.clone() }, bytes, on_progress, |cb| {
        extract_here_with_progress(bytes, fallback, model.as_ref(), cb)
    })
}

/// Title: `DocTitle` on the first page, else the document's metadata title (when it reads like one),
/// else `fallback`, else the first prose block.
pub fn to_ir(bytes: &[u8], fallback: Option<&str>) -> Result<ArticleIr, String> {
    extract(bytes, fallback).map(|(ir, _)| ir)
}

/// Where a run of body text sits on its page, in points from the page's top left, for the Page
/// view to draw its translation over the original.
#[derive(Debug, Serialize, Deserialize)]
pub struct Region {
    pub page: usize,
    /// Which block it is a piece of: the same on all of a block's pieces, whatever columns and pages they are on.
    pub block: usize,
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    pub size: f64,
    pub text: String,
    /// `text` cut where a superscript or a subscript starts and ends.
    pub runs: Vec<TextRun>,
    /// A heading's level, for the contents of a PDF that has no bookmarks.
    pub level: Option<u8>,
    /// How far a translation may run past the box, in points: a region at the edge of the page's text
    /// has the margin beyond it. A sentence moved here from another page needs more than the box holds.
    pub room_up: f64,
    pub room_down: f64,
    /// How far a single line may run to its sides, in points: to the edges of its column, or to what else is
    /// printed on the line. The viewer widens it before it goes up or down, where a frame may be drawn.
    pub room_left: f64,
    pub room_right: f64,
    /// The top left of the page's MediaBox in the PDF's own coordinates, which `x0`.. are measured from.
    /// The viewer's page is the CropBox, possibly turned, so it places a box by these.
    pub left: f64,
    pub top: f64,
}

impl Region {
    /// The text as the overlay sends it: a formula goes as a placeholder, which its hash leaves out.
    pub fn translated_text(&self) -> String {
        self.runs.iter().filter(|r| !r.math).map(|r| r.text.as_str()).collect()
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TextRun {
    pub text: String,
    /// The element that sets it.
    pub script: Option<Script>,
    /// Part of a formula: shown as it stands, never sent to be translated.
    pub math: bool,
    /// Set in italics, inside a formula: elsewhere translation would not keep it.
    pub italic: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Script {
    Sub,
    Sup,
}

/// Computes Page view `Region`s directly from PDF bytes (inside the isolated PDF worker).
pub fn regions(bytes: &[u8]) -> Result<Vec<Region>, String> {
    let model = current_model_config();
    pdf_worker::ask(Request::Regions { model: model.clone() }, bytes, || regions_here(bytes, model.as_ref()))
}

/// Returns cached Page view `Region`s from SQLite when the snapshot hash matches; on miss (e.g. a
/// PDF imported before `pdf_regions` existed), computes once via `regions` and populates the cache.
pub fn cached_regions(store: &Store, article_id: i64, bytes: &[u8]) -> Result<Vec<Region>, String> {
    let hash = sha256_hex(bytes);
    if let Ok(Some(cached)) = store.load_pdf_regions(article_id, &hash) {
        return Ok(cached);
    }
    let computed = regions(bytes)?;
    let _ = store.save_pdf_regions(article_id, &hash, &computed);
    Ok(computed)
}

pub(crate) fn extract_here_with_progress(
    bytes: &[u8],
    fallback: Option<&str>,
    model: Option<&ModelConfig>,
    mut on_progress: impl FnMut(ExtractProgress),
) -> Result<(ArticleIr, Vec<Region>), String> {
    catch_unwind(AssertUnwindSafe(|| extract_in_process(bytes, fallback, model, &mut on_progress))).unwrap_or_else(|_| Err(msg!("pdf.parseFailed")))
}

pub(crate) fn regions_here(bytes: &[u8], model: Option<&ModelConfig>) -> Result<Vec<Region>, String> {
    regions_here_with_progress(bytes, model, |_| {})
}

pub(crate) fn regions_here_with_progress(bytes: &[u8], model: Option<&ModelConfig>, on_progress: impl FnMut(ExtractProgress)) -> Result<Vec<Region>, String> {
    extract_here_with_progress(bytes, None, model, on_progress).map(|(_, regions)| regions)
}

fn extract_in_process(
    bytes: &[u8],
    fallback: Option<&str>,
    model: Option<&ModelConfig>,
    on_progress: &mut dyn FnMut(ExtractProgress),
) -> Result<(ArticleIr, Vec<Region>), String> {
    let engine = PdfEngine::open(bytes)?;
    let page_count = engine.page_count();
    if page_count == 0 {
        return Err(msg!("pdf.noText"));
    }
    let meta = engine.metadata();
    on_progress(ExtractProgress { phase: ExtractPhase::Model, done: 0, total: page_count });
    let layout_model = resolve_layout_model(model)?;
    if let Some(lm) = &layout_model {
        lm.prepare()?;
    }

    on_progress(ExtractProgress { phase: ExtractPhase::Pages, done: 0, total: page_count });
    let mut pages: Vec<PageData> = Vec::with_capacity(page_count);
    let mut layouts: Vec<Vec<LayoutRegion>> = Vec::with_capacity(page_count);
    for page_idx in 0..page_count {
        let page_data = engine.extract_page(page_idx)?;
        let page_layout = match &layout_model {
            Some(lm) => {
                let rgb = engine.render_page_rgb(page_idx, LAYOUT_DPI)?;
                lm.detect(&rgb, page_data.width, page_data.height)?
            }
            None => {
                #[cfg(test)]
                {
                    tests::synthetic_layout(&page_data)
                }
                #[cfg(not(test))]
                {
                    return Err(msg!("pdf.modelNotDownloaded"));
                }
            }
        };
        pages.push(page_data);
        layouts.push(page_layout);
        on_progress(ExtractProgress { phase: ExtractPhase::Pages, done: page_idx + 1, total: page_count });
    }

    on_progress(ExtractProgress { phase: ExtractPhase::Assemble, done: page_count, total: page_count });
    let hash = sha256_hex(bytes);
    let assembled = pdf_assemble::assemble(&pages, &layouts, &meta, fallback, &hash[..16])?;
    Ok((assembled.ir, assembled.regions))
}

fn resolve_layout_model(model: Option<&ModelConfig>) -> Result<Option<LayoutModel>, String> {
    if let Some(cfg) = model {
        let lm = if cfg.allow_download {
            LayoutModel::new(cfg.models_dir.clone())
        } else {
            LayoutModel::offline(cfg.models_dir.clone())
        };
        return Ok(Some(lm));
    }
    #[cfg(test)]
    {
        Ok(None)
    }
    #[cfg(not(test))]
    {
        let loc = crate::location::detect().map_err(|_| msg!("pdf.modelNotDownloaded"))?;
        Ok(Some(LayoutModel::offline(loc.dir.join("models"))))
    }
}

/// Identifies PDF figure URLs (`pdf-figure:...`), including v2 region-cropped URLs (`pdf-figure:v2:...`).
pub(crate) fn is_figure(src: &str) -> bool {
    src.starts_with("pdf-figure:")
}

/// Single-page rendered bitmap cache reused across consecutive figure crops on the same page.
pub(crate) struct PageRenderCache {
    page: usize,
    width: f64,
    height: f64,
    rgb: RgbImage,
}

/// Crops a `pdf-figure:v2:` image from an already-opened `PdfEngine`, caching the last rendered page
/// bitmap so multiple figures on one page render the page only once.
pub(crate) fn crop_figure_with_engine(engine: &PdfEngine, hash_prefix: &str, src: &str, cache: &mut Option<PageRenderCache>) -> Option<Vec<u8>> {
    let (page, bbox) = pdf_assemble::parse_figure_src(src, hash_prefix)?;
    if page >= engine.page_count() {
        return None;
    }
    if cache.as_ref().is_none_or(|c| c.page != page) {
        let (width, height) = engine.page_size(page).ok()?;
        let rgb = engine.render_page_rgb(page, FIGURE_DPI).ok()?;
        *cache = Some(PageRenderCache { page, width, height, rgb });
    }
    let c = cache.as_ref()?;
    crop_rendered_region_png(&c.rgb, c.width, c.height, bbox).ok()
}

/// Renders cropped figure PNGs from a stored PDF's bytes (in a worker process when `pdf_worker::init`
/// was called, or locally in tests). Never loads ONNX Runtime.
pub(crate) struct Figures {
    source: FigureSource,
    hash_prefix: String,
}

enum FigureSource {
    Here { pdf: Vec<u8>, cache: Mutex<Option<PageRenderCache>> },
    Worker(Mutex<Session>),
}

impl Figures {
    pub(crate) fn parse(pdf: &[u8]) -> Result<Figures, String> {
        Figures::read_by(pdf_worker::this(), pdf)
    }

    /// Read by `worker`, or here. Fails only when the worker does not start or ends before it has
    /// the PDF, which says nothing about the PDF: figures stay queued for a later retry.
    pub(crate) fn read_by(worker: Option<&pdf_worker::Worker>, pdf: &[u8]) -> Result<Figures, String> {
        let hash_prefix = sha256_hex(pdf)[..16].to_string();
        let source = match worker {
            Some(worker) => FigureSource::Worker(Mutex::new(worker.start(&Request::Figures, pdf)?)),
            None => FigureSource::Here { pdf: pdf.to_vec(), cache: Mutex::new(None) },
        };
        Ok(Figures { source, hash_prefix })
    }

    /// The figure's PNG bytes. `None` when `src` names another PDF or an invalid/non-v2 region.
    /// An error when the worker has ended (timeout, memory limit, crash).
    pub(crate) fn image(&self, src: &str) -> Result<Option<(&'static str, Vec<u8>)>, String> {
        let Some((page, bbox)) = pdf_assemble::parse_figure_src(src, &self.hash_prefix) else {
            return Ok(None);
        };
        match &self.source {
            FigureSource::Worker(session) => {
                let mut session = session.lock().map_err(|_| msg!("pdf.parseFailed"))?;
                session.send(src.as_bytes())?;
                let bytes = session.frame()?;
                Ok(crate::images::sniff(&bytes).map(|mime| (mime, bytes)))
            }
            FigureSource::Here { pdf, cache } => {
                let mut guard = cache.lock().map_err(|_| msg!("pdf.parseFailed"))?;
                if let Some(c) = guard.as_ref()
                    && c.page == page
                {
                    return Ok(crop_rendered_region_png(&c.rgb, c.width, c.height, bbox).ok().map(|b| ("image/png", b)));
                }
                let engine = catch_unwind(AssertUnwindSafe(|| PdfEngine::open(pdf))).unwrap_or_else(|_| Err(msg!("pdf.parseFailed")))?;
                let png = catch_unwind(AssertUnwindSafe(|| crop_figure_with_engine(&engine, &self.hash_prefix, src, &mut guard))).ok().flatten();
                Ok(png.map(|b| ("image/png", b)))
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::ir::BlockKind;
    use crate::pdf_assemble::FIGURE_V2_PREFIX;
    use crate::pdf_engine::PageGlyph;
    use crate::pdf_layout::LayoutClass;

    /// `(x, y_from_top, font_size, text)` on a US Letter (612x792) page.
    pub(crate) type Run<'a> = (f64, f64, f64, &'a str);

    const L: f64 = 72.;
    const R: f64 = 320.;
    const HEADER: Run = (72., 40., 9., "Journal of Imaginary Results");

    fn escape_pdf_string(text: &str) -> Vec<u8> {
        let mut out = Vec::with_capacity(text.len());
        for ch in text.chars() {
            let b = match ch {
                '•' => 0x95u8,
                c if (c as u32) <= 0xFF => c as u8,
                _ => b'?',
            };
            if matches!(b, b'\\' | b'(' | b')') {
                out.push(b'\\');
            }
            out.push(b);
        }
        out
    }

    struct RawPdfImage {
        page_idx: usize,
        x: f64,
        y_from_top: f64,
        w: f64,
        h: f64,
        rgb: [u8; 3],
    }

    /// Minimal spec-compliant PDF 1.4 builder (no external PDF-writing crate needed).
    fn build_raw_pdf(pages: &[Vec<Run>], images: &[RawPdfImage], title: Option<&str>) -> Vec<u8> {
        // Object layout:
        // 1: Catalog, 2: Pages, 3: Helvetica (/F1),
        // optional Info object (4 if title.is_some()), then Image XObjects, then (Content, Page) pairs.
        let mut objs: Vec<Vec<u8>> = Vec::new();
        objs.resize(3, Vec::new());

        let info_id = if let Some(t) = title {
            let id = objs.len() + 1;
            let mut body = b"<</Title (".to_vec();
            body.extend(escape_pdf_string(t));
            body.extend(b") /CreationDate (D:20190524002235Z)>>");
            objs.push(body);
            Some(id)
        } else {
            None
        };

        // Add 10x10 solid RGB image XObjects.
        let mut img_ids: Vec<(usize, usize)> = Vec::new();
        for (idx, im) in images.iter().enumerate() {
            let id = objs.len() + 1;
            let mut pixels = Vec::with_capacity(10 * 10 * 3);
            for _ in 0..100 {
                pixels.extend_from_slice(&im.rgb);
            }
            let mut body = format!(
                "<</Type /XObject /Subtype /Image /Width 10 /Height 10 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {}>>\nstream\n",
                pixels.len()
            )
            .into_bytes();
            body.extend(pixels);
            body.extend(b"\nendstream");
            objs.push(body);
            img_ids.push((id, idx));
        }

        let mut page_ids = Vec::with_capacity(pages.len());
        for (page_idx, runs) in pages.iter().enumerate() {
            let mut stream = Vec::new();
            for &(x, y, size, text) in runs {
                stream.extend_from_slice(format!("BT /F1 {size:.2} Tf ").as_bytes());
                if text.starts_with("arXiv:") {
                    stream.extend_from_slice(format!("0 1 -1 0 {x:.2} {:.2} Tm (", 792.0 - y).as_bytes());
                } else {
                    stream.extend_from_slice(format!("{x:.2} {:.2} Td (", 792.0 - y).as_bytes());
                }
                stream.extend(escape_pdf_string(text));
                stream.extend_from_slice(b") Tj ET\n");
            }
            let mut xobj_entries = String::new();
            for &(obj_id, idx) in &img_ids {
                let im = &images[idx];
                if im.page_idx == page_idx {
                    let name = format!("Im{idx}");
                    xobj_entries.push_str(&format!("/{name} {obj_id} 0 R "));
                    stream.extend_from_slice(
                        format!("q {:.2} 0 0 {:.2} {:.2} {:.2} cm /{name} Do Q\n", im.w, im.h, im.x, 792.0 - im.y_from_top - im.h).as_bytes(),
                    );
                }
            }
            let content_id = objs.len() + 1;
            let mut content = format!("<</Length {}>>\nstream\n", stream.len()).into_bytes();
            content.extend(stream);
            content.extend(b"\nendstream");
            objs.push(content);

            let page_id = objs.len() + 1;
            let xobj_dict = if xobj_entries.is_empty() {
                String::new()
            } else {
                format!(" /XObject <<{xobj_entries}>>")
            };
            let page_dict =
                format!("<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_id} 0 R /Resources <</Font <</F1 3 0 R>>{xobj_dict}>>>>");
            objs.push(page_dict.into_bytes());
            page_ids.push(page_id);
        }

        let kids = page_ids.iter().map(|id| format!("{id} 0 R")).collect::<Vec<_>>().join(" ");
        objs[0] = b"<</Type /Catalog /Pages 2 0 R>>".to_vec();
        objs[1] = format!("<</Type /Pages /Count {} /Kids [{kids}]>>", page_ids.len()).into_bytes();
        objs[2] = b"<</Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding>>".to_vec();

        let mut out = b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = Vec::with_capacity(objs.len() + 1);
        offsets.push(0usize);
        for (i, body) in objs.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()).as_bytes());
        for &off in &offsets[1..] {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        let info_ref = info_id.map_or(String::new(), |id| format!(" /Info {id} 0 R"));
        out.extend_from_slice(format!("trailer\n<</Size {} /Root 1 0 R{info_ref}>>\nstartxref\n{xref_pos}\n%%EOF\n", offsets.len()).as_bytes());
        out
    }

    pub(crate) fn pdf(pages: &[Vec<Run>], title: Option<&str>) -> Vec<u8> {
        build_raw_pdf(pages, &[], title)
    }

    /// A two-column first page whose columns are interleaved in content order, followed by
    /// single-column pages.
    pub(crate) fn paper() -> Vec<u8> {
        let left: &[Run] = &[
            (L, 150., 12., "Abstract"),
            (L, 165., 10., "We study how the order of text in a page"),
            (L, 177., 10., "differs from the way people read it, with a"),
            (L, 189., 10., "pre-trained reader and a simple pre-"),
            (L, 201., 10., "trained baseline for the repre-"),
            (L, 213., 10., "sentation of columns."),
            (L, 237., 12., "1 Introduction"),
            (L, 252., 10., "Most papers are set in two columns, and"),
            (L, 264., 10., "content streams do not always follow the usual"),
        ];
        let right: &[Run] = &[
            (R, 150., 10., "reading order, so a reader has to rebuild"),
            (R, 162., 10., "it from positions in a careful left-to-"),
            (R, 174., 10., "right pass."),
            (R, 198., 10., "2.1 Running headers"),
            (R, 213., 10., "Figure 1: Columns are read top to bottom."),
            (R, 237., 12., "References"),
            (R, 252., 10., "[1] A. Author. A study of reading in"),
            (R, 264., 10., "columns. 2020."),
            (R, 276., 10., "[2] B. Author. Another study. 2021."),
        ];
        let mut page1 = vec![
            HEADER,
            (40., 500., 10., "arXiv:2401.00001v1 [cs.CL] 1 Jan 2024"),
            (150., 80., 18., "Reading Order in Two Column Papers"),
            (230., 110., 11., "Ada Lovelace and Alan Turing"),
            (250., 124., 9., "Analytical Engines Ltd."),
        ];
        for (l, r) in left.iter().zip(right) {
            page1.extend([*l, *r]);
        }
        page1.push((300., 760., 10., "1"));
        let page2 = vec![
            HEADER,
            (L, 100., 12., "A Proofs"),
            (L, 120., 10., "A single column page keeps its content order,"),
            (L, 132., 10., "line by line."),
            (300., 760., 10., "2"),
        ];
        let page3 = vec![
            HEADER,
            (L, 100., 10., "A paragraph that runs to the end of its line and is cut by a"),
            (200., 130., 10., "Encoder"),
            (L, 150., 10., "Figure 2: A figure in the middle of a paragraph."),
            (L, 175., 10., "figure before it ends here."),
            (300., 760., 10., "3"),
        ];
        pdf(&[page1, page2, page3], Some("making_paper_v2"))
    }

    fn quorum_text() -> Vec<Run<'static>> {
        vec![
            (L, 100., 10., "With n replicas, every write must be confirmed by w nodes and every read by r nodes."),
            (L, 315., 9., "Figure 6-13. If w + r > n, reads see the latest write."),
            (L, 340., 10., "The parameters are usually configurable, and a common choice is an odd n."),
            (L, 520., 10., "A paragraph under a second figure, which has no caption."),
        ]
    }

    /// `quorum_text` with a red figure at y=200..300 over its caption, and an uncaptioned blue
    /// figure at y=400..500 over the last paragraph.
    pub(crate) fn quorum() -> Vec<u8> {
        build_raw_pdf(
            &[quorum_text()],
            &[
                RawPdfImage { page_idx: 0, x: L, y_from_top: 200., w: 300., h: 100., rgb: [200, 0, 0] },
                RawPdfImage { page_idx: 0, x: L, y_from_top: 400., w: 300., h: 100., rgb: [0, 0, 200] },
            ],
            None,
        )
    }

    /// Test-only lightweight layout generator used when `MODEL_CONFIG` is unset so `cargo test`
    /// exercises real PDFium + `pdf_assemble` + `pdf_worker` offline without downloading the 124 MB
    /// ONNX model. Production binaries always run `PP-DocLayoutV3` via `configure_models`.
    pub(super) fn synthetic_layout(page: &PageData) -> Vec<LayoutRegion> {
        let mut out: Vec<LayoutRegion> = Vec::new();
        let mut figures: Vec<[f64; 4]> = Vec::new();
        for &b in &page.non_text_boxes {
            if b[2] - b[0] >= 20.0 && b[3] - b[1] >= 20.0 {
                figures.push(b);
            }
        }

        // Group non-rotated, non-invisible glyphs into horizontal lines by baseline.
        let mut glyphs: Vec<&PageGlyph> = page.glyphs.iter().filter(|g| !g.is_invisible && !g.ch.is_whitespace() && g.angle_deg.abs() < 45.0).collect();
        glyphs.sort_by(|a, b| a.baseline_y.total_cmp(&b.baseline_y).then_with(|| a.x0.total_cmp(&b.x0)));
        if glyphs.is_empty() && figures.is_empty() {
            return out;
        }

        // Detect 2-column pages (clean central gutter around page mid-x).
        let mid_x = 0.5 * page.width;
        let split_col = |g: &PageGlyph| -> u8 {
            if g.x1 < mid_x - 4.0 {
                1
            } else if g.x0 > mid_x + 4.0 {
                2
            } else {
                0
            }
        };
        let in_body = |g: &&PageGlyph| g.baseline_y > 135.0 && g.baseline_y < page.height - 50.0;
        let left_count = glyphs.iter().filter(|g| in_body(g) && split_col(g) == 1).count();
        let right_count = glyphs.iter().filter(|g| in_body(g) && split_col(g) == 2).count();
        let mid_crossings = glyphs.iter().filter(|g| in_body(g) && g.x0 < mid_x + 4.0 && g.x1 > mid_x - 4.0).count();
        let two_col = left_count >= 15 && right_count >= 15 && mid_crossings == 0;

        struct SynLine {
            col: u8, // 0 = full/header, 1 = left, 2 = right
            bbox: [f64; 4],
            baseline: f64,
            size: f64,
            text: String,
        }
        let mut lines: Vec<SynLine> = Vec::new();
        for g in &glyphs {
            let col = if two_col && g.baseline_y > 135.0 && g.baseline_y < page.height - 50.0 {
                split_col(g)
            } else {
                0
            };
            if let Some(l) = lines.iter_mut().find(|l| l.col == col && (l.baseline - g.baseline_y).abs() <= 0.65 * l.size.max(g.font_size).max(4.0)) {
                l.bbox[0] = l.bbox[0].min(g.x0);
                l.bbox[1] = l.bbox[1].min(g.y0);
                l.bbox[2] = l.bbox[2].max(g.x1);
                l.bbox[3] = l.bbox[3].max(g.y1);
                l.size = l.size.max(g.font_size);
                l.text.push(g.ch);
            } else {
                lines.push(SynLine { col, bbox: [g.x0, g.y0, g.x1, g.y1], baseline: g.baseline_y, size: g.font_size, text: g.ch.to_string() });
            }
        }
        lines.sort_by(|a, b| a.col.cmp(&b.col).then_with(|| a.baseline.total_cmp(&b.baseline)));

        let mut sizes: Vec<f64> = lines.iter().map(|l| l.size).collect();
        sizes.sort_by(f64::total_cmp);
        let body_size = sizes.get(sizes.len() / 2).copied().unwrap_or(10.0).max(6.0);

        // Group lines into logical blocks per column.
        let mut items: Vec<(u8, f64, LayoutClass, [f64; 4])> = Vec::new();
        for fig in figures {
            items.push((0, fig[1], LayoutClass::Image, fig));
        }

        let mut i = 0;
        while i < lines.len() {
            let l = &lines[i];
            if lines.len() > 1 && l.baseline < 52.0 && l.size <= body_size {
                items.push((0, l.bbox[1], LayoutClass::Header, pad(l.bbox, 2.0)));
                i += 1;
                continue;
            }
            if lines.len() > 1 && l.baseline > page.height - 45.0 && l.text.trim().chars().all(|c| c.is_ascii_digit()) {
                items.push((0, l.bbox[1], LayoutClass::Number, pad(l.bbox, 2.0)));
                i += 1;
                continue;
            }
            if page.index == 0 && l.size >= 15.0 && l.size > body_size * 1.3 {
                items.push((0, l.bbox[1], LayoutClass::DocTitle, pad(l.bbox, 2.0)));
                i += 1;
                continue;
            }
            if l.size >= body_size * 1.08 {
                items.push((l.col, l.bbox[1], LayoutClass::ParagraphTitle, pad(l.bbox, 2.0)));
                i += 1;
                continue;
            }
            if l.text.starts_with("Figure") || l.text.starts_with("Table") {
                items.push((l.col, l.bbox[1], LayoutClass::FigureTitle, pad(l.bbox, 2.0)));
                i += 1;
                continue;
            }
            let mut bbox = l.bbox;
            let mut last_base = l.baseline;
            let col = l.col;
            let mut j = i + 1;
            while j < lines.len() {
                let next = &lines[j];
                if next.col != col
                    || next.size >= body_size * 1.08
                    || next.text.starts_with("Figure")
                    || next.text.starts_with("Table")
                    || next.baseline > page.height - 45.0
                    || (next.baseline - last_base) > 1.75 * body_size
                {
                    break;
                }
                bbox[0] = bbox[0].min(next.bbox[0]);
                bbox[1] = bbox[1].min(next.bbox[1]);
                bbox[2] = bbox[2].max(next.bbox[2]);
                bbox[3] = bbox[3].max(next.bbox[3]);
                last_base = next.baseline;
                j += 1;
            }
            items.push((col, bbox[1], LayoutClass::Text, pad(bbox, 2.0)));
            i = j;
        }

        // Reading order: top-band items (col 0 above y=140), then col 0/1/2 ordered cleanly.
        items.sort_by(|a, b| {
            let group = |col: u8, y: f64| -> u8 {
                if !two_col || (col == 0 && y < 140.0) {
                    0
                } else if col == 1 {
                    1
                } else if col == 2 {
                    2
                } else {
                    3
                }
            };
            group(a.0, a.1).cmp(&group(b.0, b.1)).then_with(|| a.1.total_cmp(&b.1))
        });

        for (order, (_, _, class, bbox)) in items.into_iter().enumerate() {
            out.push(LayoutRegion { class, score: 0.99, bbox, read_index: order + 1 });
        }
        out
    }

    fn pad(b: [f64; 4], p: f64) -> [f64; 4] {
        [(b[0] - p).max(0.0), (b[1] - p).max(0.0), b[2] + p, b[3] + p]
    }

    #[test]
    fn import_caches_pdf_regions_in_sqlite_and_reextract_updates_cache() {
        let store = Store::open_in_memory().unwrap();
        let bytes = paper();
        let hash = sha256_hex(&bytes);
        let id = import(&store, &bytes, None).unwrap();

        // 1-pass import must populate `pdf_regions` immediately.
        let cached = store.load_pdf_regions(id, &hash).unwrap().expect("cached regions on import");
        assert!(!cached.is_empty());
        assert!(cached.iter().any(|r| r.text.starts_with("reading order")), "cross-column piece cached");

        // Sentinel overwrite proves `cached_regions` reads SQLite directly without recomputing.
        let sentinel = vec![Region {
            page: 0,
            block: 0,
            x0: 1.0,
            y0: 2.0,
            x1: 3.0,
            y1: 4.0,
            size: 10.0,
            text: "SENTINEL_CACHED_REGION".into(),
            runs: Vec::new(),
            level: None,
            room_up: 0.0,
            room_down: 0.0,
            room_left: 0.0,
            room_right: 0.0,
            left: 0.0,
            top: 792.0,
        }];
        store.save_pdf_regions(id, &hash, &sentinel).unwrap();
        let via_cache = cached_regions(&store, id, &bytes).unwrap();
        assert_eq!(via_cache.len(), 1);
        assert_eq!(via_cache[0].text, "SENTINEL_CACHED_REGION");

        // Different snapshot hash misses the cache cleanly.
        assert!(store.load_pdf_regions(id, "0000000000000000").unwrap().is_none());

        // Corrupt JSON is ignored as a miss and `cached_regions` repopulates SQLite.
        store.exec_for_test("UPDATE pdf_regions SET regions_json = '{corrupt'");
        assert!(store.load_pdf_regions(id, &hash).unwrap().is_none());
        let recovered = cached_regions(&store, id, &bytes).unwrap();
        assert_eq!(recovered.len(), cached.len());
        assert_eq!(store.load_pdf_regions(id, &hash).unwrap().expect("repopulated").len(), cached.len());

        // Deleting `pdf_regions` then calling `reextract` proves `reextract` writes the cache itself.
        store.exec_for_test("DELETE FROM pdf_regions");
        assert!(store.load_pdf_regions(id, &hash).unwrap().is_none());
        let id2 = reextract(&store, id, &bytes).unwrap();
        assert_eq!(id2, id);
        assert_eq!(store.load_pdf_regions(id, &hash).unwrap().expect("reextract populated cache").len(), cached.len());
    }

    #[test]
    fn quorum_emits_v2_figures_and_crops_pngs() {
        let bytes = quorum();
        let ir = to_ir(&bytes, None).unwrap();
        let img_blocks: Vec<_> = ir.blocks.iter().filter(|b| b.kind == BlockKind::Image).collect();
        assert_eq!(img_blocks.len(), 2, "expected 2 figures: {:?}", ir.blocks);
        let prefix = format!("{FIGURE_V2_PREFIX}{}/", &sha256_hex(&bytes)[..16]);
        let src0 = img_blocks[0].attrs.src.as_deref().unwrap();
        let src1 = img_blocks[1].attrs.src.as_deref().unwrap();
        assert!(src0.starts_with(&prefix), "unexpected v2 src: {src0}");
        assert_ne!(src0, src1);

        let figures = Figures::parse(&bytes).unwrap();
        let (mime, png) = figures.image(src0).unwrap().expect("cropped PNG");
        assert_eq!(mime, "image/png");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(figures.image(src1).unwrap().is_some());
        assert_eq!(figures.image("pdf-figure:v2:0000000000000000/p0/0-0-10-10").unwrap(), None);
        assert_eq!(figures.image("pdf-figure:12.0").unwrap(), None);

        // Corrupt PDF must return `Err` (transient failure) rather than `Ok(None)` (`images.unsupported`).
        let broken = b"%PDF-1.4 broken";
        let broken_src = format!("{FIGURE_V2_PREFIX}{}/p0/0-0-100-100", &sha256_hex(broken)[..16]);
        let broken_figs = Figures::parse(broken).unwrap();
        assert!(broken_figs.image(&broken_src).is_err(), "open failure must propagate as Err");
    }

    #[test]
    fn offline_model_config_missing_weights_returns_model_not_downloaded_and_preserves_article_on_reextract() {
        let dir = std::env::temp_dir().join(format!("lattice-pdf-missing-model-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let cfg = ModelConfig { models_dir: dir.clone(), allow_download: false };
        let bytes = paper();
        assert_eq!(extract_here_with_progress(&bytes, None, Some(&cfg), |_| {}).err(), Some(msg!("pdf.modelNotDownloaded")));

        // `reextract` with missing model weights must fail without clobbering the existing article.
        let store = Store::open_in_memory().unwrap();
        let id = import(&store, &bytes, None).unwrap();
        assert_eq!(reextract_with(&store, id, &bytes, Some(cfg), |_| {}), Err(msg!("pdf.modelNotDownloaded")));
        let row = store.article_row(id).unwrap().unwrap();
        assert_eq!(row.extraction_status, "ok");
        assert!(row.last_error.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_and_reextract_report_model_pages_and_assemble_progress_in_order() {
        let bytes = pdf(&[vec![(72., 100., 11., "First page body text.")], vec![(72., 100., 11., "Second page body text.")]], None);
        let store = Store::open_in_memory().unwrap();
        let mut import_events = Vec::new();
        let id = import_with_progress(&store, &bytes, Some("TwoPage"), |p| import_events.push(p)).unwrap();
        let expected = vec![
            ExtractProgress { phase: ExtractPhase::Model, done: 0, total: 2 },
            ExtractProgress { phase: ExtractPhase::Pages, done: 0, total: 2 },
            ExtractProgress { phase: ExtractPhase::Pages, done: 1, total: 2 },
            ExtractProgress { phase: ExtractPhase::Pages, done: 2, total: 2 },
            ExtractProgress { phase: ExtractPhase::Assemble, done: 2, total: 2 },
        ];
        assert_eq!(import_events, expected);

        let mut reextract_events = Vec::new();
        let id2 = reextract_with_progress(&store, id, &bytes, |p| reextract_events.push(p)).unwrap();
        assert_eq!(id2, id);
        assert_eq!(reextract_events, expected);
    }
}
