//! Low-level PDF engine backed by Google PDFium (`pdfium-render`).
//!
//! Renders pages and cropped figure regions, and extracts characters, font styles, and page
//! objects normalized to upright display coordinates (top-left origin, in PDF points) with an
//! exact reverse transform back to unrotated PDF user space for the Page view overlay.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};

use crate::msg;

/// Maximum rendered bitmap dimension in pixels for a single figure crop or page render.
const MAX_RENDER_PX: u32 = 4096;
/// Minimum rendered pixel dimension to avoid zero-sized bitmaps.
const MIN_RENDER_PX: u32 = 1;
/// Line thickness ceiling (in PDF points) for recognizing a path object as a table rule.
const MAX_RULE_THICKNESS_PT: f64 = 6.0;
/// Minimum length (in PDF points) for a table rule candidate.
const MIN_RULE_LENGTH_PT: f64 = 8.0;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PdfMetadata {
    pub title: Option<String>,
    pub author: Option<String>,
    pub created: Option<String>,
}

/// Tightly packed 8-bit RGB image.
#[derive(Debug, Clone, PartialEq)]
pub struct RgbImage {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// Single character extracted from a PDF page, in upright display coordinates (points, top-left origin).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageGlyph {
    pub ch: char,
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    /// Typographic advance cell horizontal span in display space (`loose_bounds`), avoiding
    /// ink-sidebearing gaps on narrow glyphs and punctuation during word-space detection.
    pub cell_x0: f64,
    pub cell_x1: f64,
    pub baseline_y: f64,
    pub font_size: f64,
    pub font_name: String,
    pub is_italic: bool,
    pub is_bold: bool,
    pub is_monospace: bool,
    pub is_symbolic: bool,
    pub is_invisible: bool,
    pub is_generated: bool,
    /// Clockwise rotation on the displayed page, in `[0, 360)`: 90 for Latin set sideways in vertical text.
    pub angle_deg: f32,
}

/// Horizontal or vertical stroke/filled bar from PDFium path objects, in upright display coordinates.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct PageRule {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    pub horizontal: bool,
}

/// Everything extracted from one PDF page in a single consistent coordinate frame (upright display
/// space: CropBox rotated by `/Rotate`, origin at top-left, units in PDF points).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageData {
    pub index: usize,
    /// Upright displayed page width in PDF points.
    pub width: f64,
    /// Upright displayed page height in PDF points.
    pub height: f64,
    /// Unrotated visible box `[left, bottom, right, top]` in PDF user space.
    pub view_box: [f64; 4],
    /// Unrotated MediaBox `[left, bottom, right, top]` in PDF user space (the reference frame `regionBox.ts` expects).
    pub media_box: [f64; 4],
    /// Clockwise page rotation in degrees: 0, 90, 180, or 270.
    pub rotation_deg: i32,
    pub glyphs: Vec<PageGlyph>,
    /// Bounding boxes (display space) of non-text graphic objects (`Path`, `Image`, `Form`, `Shading`).
    pub non_text_boxes: Vec<[f64; 4]>,
    pub rules: Vec<PageRule>,
}

impl PageData {
    /// Converts a rectangle in upright display coordinates `(x0, y0, x1, y1)` into the unrotated
    /// MediaBox top-left coordinates `(rx0, ry0, rx1, ry1)` that `src/pdfview/regionBox.ts` expects,
    /// together with `(media_left, media_top)`.
    pub fn display_to_region_box(&self, rect: [f64; 4]) -> ([f64; 4], f64, f64) {
        let corners = [
            display_to_user_point(rect[0], rect[1], self.view_box, self.rotation_deg),
            display_to_user_point(rect[2], rect[1], self.view_box, self.rotation_deg),
            display_to_user_point(rect[0], rect[3], self.view_box, self.rotation_deg),
            display_to_user_point(rect[2], rect[3], self.view_box, self.rotation_deg),
        ];
        let ux0 = corners.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
        let uy0 = corners.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
        let ux1 = corners.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
        let uy1 = corners.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);

        let media_left = self.media_box[0];
        let media_top = self.media_box[3];
        ([ux0 - media_left, media_top - uy1, ux1 - media_left, media_top - uy0], media_left, media_top)
    }
}

/// Converts a point from unrotated PDF user space (bottom-left origin) into upright display space
/// (top-left origin of the rotated `view_box`).
pub fn user_to_display_point(ux: f64, uy: f64, view_box: [f64; 4], rotation_deg: i32) -> (f64, f64) {
    let [vl, vb, vr, vt] = view_box;
    match rotation_deg.rem_euclid(360) {
        90 => (uy - vb, ux - vl),
        180 => (vr - ux, uy - vb),
        270 => (vt - uy, vr - ux),
        _ => (ux - vl, vt - uy),
    }
}

/// Inverse of `user_to_display_point`: upright display space -> unrotated PDF user space.
pub fn display_to_user_point(dx: f64, dy: f64, view_box: [f64; 4], rotation_deg: i32) -> (f64, f64) {
    let [vl, vb, vr, vt] = view_box;
    match rotation_deg.rem_euclid(360) {
        90 => (vl + dy, vb + dx),
        180 => (vr - dx, vb + dy),
        270 => (vr - dy, vt - dx),
        _ => (vl + dx, vt - dy),
    }
}

fn intersect_box(media: [f64; 4], crop: [f64; 4]) -> [f64; 4] {
    let l = media[0].max(crop[0]);
    let b = media[1].max(crop[1]);
    let r = media[2].min(crop[2]);
    let t = media[3].min(crop[3]);
    if r > l && t > b {
        [l, b, r, t]
    } else {
        media
    }
}

fn user_rect_to_display(rect: PdfRect, view_box: [f64; 4], rotation_deg: i32) -> [f64; 4] {
    let l = f64::from(rect.left().value);
    let b = f64::from(rect.bottom().value);
    let r = f64::from(rect.right().value);
    let t = f64::from(rect.top().value);
    let pts = [
        user_to_display_point(l, b, view_box, rotation_deg),
        user_to_display_point(r, b, view_box, rotation_deg),
        user_to_display_point(l, t, view_box, rotation_deg),
        user_to_display_point(r, t, view_box, rotation_deg),
    ];
    let x0 = pts.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
    let y0 = pts.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
    let x1 = pts.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
    let y1 = pts.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
    [x0, y0, x1, y1]
}

fn pdfium_dll_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "pdfium.dll"
    }
    #[cfg(target_os = "macos")]
    {
        "libpdfium.dylib"
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        "libpdfium.so"
    }
}

/// Resolves the PDFium dynamic library from trusted absolute paths only (never PATH or relative
/// lookup, to prevent DLL hijacking). Release builds only load next to the executable; debug/test
/// builds also check `LATTICE_PDFIUM_DLL` and `<workspace>/target/pdfium/pdfium.dll`.
pub(crate) fn resolve_pdfium_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().ok();
    let env_override = std::env::var_os("LATTICE_PDFIUM_DLL").map(PathBuf::from);
    resolve_pdfium_path_with(exe.as_deref(), cfg!(any(debug_assertions, test)), env_override.as_deref(), Some(Path::new(env!("CARGO_MANIFEST_DIR"))))
}

fn resolve_pdfium_path_with(exe: Option<&Path>, allow_dev: bool, env_override: Option<&Path>, manifest_dir: Option<&Path>) -> Result<PathBuf, String> {
    let name = pdfium_dll_name();
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(dir) = exe.and_then(Path::parent) {
        candidates.push(dir.join(name));
    }

    if allow_dev {
        if let Some(p) = env_override
            && p.is_absolute()
        {
            candidates.push(p.to_path_buf());
        }
        // Walk up from current exe or CARGO_MANIFEST_DIR to locate `<repo>/target/pdfium/pdfium.dll`.
        if let Some(exe) = exe {
            for ancestor in exe.ancestors() {
                if ancestor.file_name().is_some_and(|n| n == "target") {
                    candidates.push(ancestor.join("pdfium").join(name));
                    break;
                }
            }
        }
        if let Some(manifest) = manifest_dir {
            let manifest_target = manifest.join("../../target/pdfium").join(name);
            if let Ok(abs) = manifest_target.canonicalize() {
                candidates.push(abs);
            }
        }
    }

    for path in &candidates {
        if path.is_absolute() && path.is_file() {
            return Ok(path.clone());
        }
    }
    Err(format!("PDFium library ({name}) not found in trusted locations"))
}

static PDFIUM: OnceLock<Result<Pdfium, String>> = OnceLock::new();

fn pdfium() -> Result<&'static Pdfium, String> {
    PDFIUM
        .get_or_init(|| {
            let path = resolve_pdfium_path()?;
            let bindings = Pdfium::bind_to_library(&path).map_err(|e| format!("binding PDFium at {}: {e}", path.display()))?;
            Ok(Pdfium::new(bindings))
        })
        .as_ref()
        .map_err(Clone::clone)
}

/// Loaded PDF document backed by PDFium.
pub struct PdfEngine {
    doc: PdfDocument<'static>,
}

impl PdfEngine {
    pub fn open(bytes: &[u8]) -> Result<Self, String> {
        let lib = pdfium().map_err(|e| msg!("pdf.unreadable", error = e))?;
        let mut bytes = bytes.to_vec();
        read_left_to_right(&mut bytes);
        let doc = lib.load_pdf_from_byte_vec(bytes, None).map_err(|e| msg!("pdf.unreadable", error = e.to_string()))?;
        Ok(Self { doc })
    }

    pub fn page_count(&self) -> usize {
        usize::try_from(self.doc.pages().len()).unwrap_or(0)
    }

    /// Upright displayed `(width, height)` in PDF points for `page_index`.
    pub fn page_size(&self, page_index: usize) -> Result<(f64, f64), String> {
        let idx = PdfPageIndex::try_from(page_index).map_err(|_| msg!("pdf.parseFailed"))?;
        let page = self.doc.pages().get(idx).map_err(|e| msg!("pdf.unreadable", error = e.to_string()))?;
        Ok((f64::from(page.width().value).max(1.0), f64::from(page.height().value).max(1.0)))
    }

    pub fn metadata(&self) -> PdfMetadata {
        let meta = self.doc.metadata();
        let get = |tag| meta.get(tag).map(|t| t.value().trim().to_string()).filter(|s| !s.is_empty());
        PdfMetadata {
            title: get(PdfDocumentMetadataTagType::Title),
            author: get(PdfDocumentMetadataTagType::Author),
            created: get(PdfDocumentMetadataTagType::CreationDate).and_then(|s| parse_pdf_date(&s)),
        }
    }

    pub fn extract_page(&self, page_index: usize) -> Result<PageData, String> {
        let idx = PdfPageIndex::try_from(page_index).map_err(|_| msg!("pdf.parseFailed"))?;
        let page = self.doc.pages().get(idx).map_err(|e| msg!("pdf.unreadable", error = e.to_string()))?;
        let rotation_deg = match page.rotation().unwrap_or(PdfPageRenderRotation::None) {
            PdfPageRenderRotation::None => 0,
            PdfPageRenderRotation::Degrees90 => 90,
            PdfPageRenderRotation::Degrees180 => 180,
            PdfPageRenderRotation::Degrees270 => 270,
        };
        let bounds = page.boundaries();
        // `page.width()` / `page.height()` are already rotated, whereas MediaBox is unrotated user space.
        let (unrot_w, unrot_h) = if rotation_deg == 90 || rotation_deg == 270 {
            (page.height(), page.width())
        } else {
            (page.width(), page.height())
        };
        let media_rect =
            bounds.media().or_else(|_| bounds.crop()).map(|b| b.bounds).unwrap_or_else(|_| PdfRect::new(PdfPoints::ZERO, PdfPoints::ZERO, unrot_h, unrot_w));
        let media_box =
            [f64::from(media_rect.left().value), f64::from(media_rect.bottom().value), f64::from(media_rect.right().value), f64::from(media_rect.top().value)];
        let view_box = bounds
            .crop()
            .map(|b| {
                let r = b.bounds;
                intersect_box(media_box, [f64::from(r.left().value), f64::from(r.bottom().value), f64::from(r.right().value), f64::from(r.top().value)])
            })
            .unwrap_or(media_box);
        let width = f64::from(page.width().value).max(1.0);
        let height = f64::from(page.height().value).max(1.0);

        let mut glyphs = Vec::new();
        if let Ok(text_page) = page.text() {
            for ch_obj in text_page.chars().iter() {
                let Some(ch) = ch_obj.unicode_char() else {
                    continue;
                };
                if ch == '\0' {
                    continue;
                }
                // PDFium encodes generated/detected line-end hyphens as U+0002 (`FPDFText_IsHyphen`).
                // Map to standard soft hyphen so `pdf_assemble::join_line` rejoins split words instead of dropping it as control.
                let ch = if ch == '\u{0002}' {
                    '\u{00ad}'
                } else {
                    ch
                };
                let loose_rect = ch_obj.loose_bounds().ok();
                let rect = ch_obj.tight_bounds().ok().or(loose_rect);
                let Some(rect) = rect else {
                    continue;
                };
                let [x0, y0, x1, y1] = user_rect_to_display(rect, view_box, rotation_deg);
                let [cell_x0, cell_x1] = loose_rect
                    .map(|r| user_rect_to_display(r, view_box, rotation_deg))
                    .filter(|b| b[0].is_finite() && b[2].is_finite() && b[2] > b[0])
                    .map(|b| [b[0], b[2]])
                    .unwrap_or([x0, x1]);
                let baseline_y =
                    ch_obj.origin().map(|(ox, oy)| user_to_display_point(f64::from(ox.value), f64::from(oy.value), view_box, rotation_deg).1).unwrap_or(y1);
                let font_name = ch_obj.font_name();
                // Not `scaled_font_size`: it scales by the matrix's `d` alone, which is 0 for a glyph set sideways. A PDF
                // may pair a negative `Tf` with a matrix turned half a turn, which draws upright.
                let font_size =
                    (f64::from(ch_obj.unscaled_font_size().value) * ch_obj.matrix().map_or(0.0, |m| f64::from(m.c()).hypot(f64::from(m.d())))).abs();
                let is_bold = ch_obj.font_weight().is_some_and(|w| {
                    matches!(w, PdfFontWeight::Weight600 | PdfFontWeight::Weight700Bold | PdfFontWeight::Weight800 | PdfFontWeight::Weight900)
                        || matches!(w, PdfFontWeight::Custom(v) if v >= 600)
                }) || ch_obj.font_is_bold_reenforced()
                    || font_name.to_ascii_lowercase().contains("bold");
                let is_italic =
                    ch_obj.font_is_italic() || font_name.to_ascii_lowercase().contains("italic") || font_name.to_ascii_lowercase().contains("oblique");
                let is_monospace = ch_obj.font_is_fixed_pitch() || looks_monospace(&font_name);
                let is_invisible = matches!(ch_obj.render_mode(), Ok(PdfPageTextRenderMode::Invisible));
                let is_generated = ch_obj.is_generated().unwrap_or(false);
                // PDFium gives the angle clockwise in user space; `/Rotate` turns the page further clockwise.
                let angle_deg = (ch_obj.angle_degrees().unwrap_or(0.0) + rotation_deg as f32).rem_euclid(360.0);

                glyphs.push(PageGlyph {
                    ch,
                    x0,
                    y0,
                    x1,
                    y1,
                    cell_x0,
                    cell_x1,
                    baseline_y,
                    font_size,
                    font_name,
                    is_italic,
                    is_bold,
                    is_monospace,
                    is_symbolic: ch_obj.font_is_symbolic(),
                    is_invisible,
                    is_generated,
                    angle_deg,
                });
            }
        }

        let mut non_text_boxes = Vec::new();
        let mut rules = Vec::new();
        let page_area = width * height;
        for obj in page.objects().iter() {
            let kind = obj.object_type();
            if matches!(kind, PdfPageObjectType::Text | PdfPageObjectType::Unsupported) {
                continue;
            }
            let Ok(quad) = obj.bounds() else {
                continue;
            };
            let b = user_rect_to_display(quad.to_rect(), view_box, rotation_deg);
            let bw = (b[2] - b[0]).max(0.0);
            let bh = (b[3] - b[1]).max(0.0);
            if bw * bh > 0.90 * page_area {
                continue;
            }
            if bw >= 1.0 || bh >= 1.0 {
                non_text_boxes.push(b);
            }
            if kind == PdfPageObjectType::Path {
                if bh <= MAX_RULE_THICKNESS_PT && bw >= MIN_RULE_LENGTH_PT {
                    rules.push(PageRule { x0: b[0], y0: b[1], x1: b[2], y1: b[3], horizontal: true });
                } else if bw <= MAX_RULE_THICKNESS_PT && bh >= MIN_RULE_LENGTH_PT {
                    rules.push(PageRule { x0: b[0], y0: b[1], x1: b[2], y1: b[3], horizontal: false });
                }
            }
        }

        Ok(PageData { index: page_index, width, height, view_box, media_box, rotation_deg, glyphs, non_text_boxes, rules })
    }

    /// Renders a page to tightly packed RGB8 at the given DPI (capped at `MAX_RENDER_PX`).
    pub fn render_page_rgb(&self, page_index: usize, dpi: f32) -> Result<RgbImage, String> {
        let idx = PdfPageIndex::try_from(page_index).map_err(|_| msg!("pdf.parseFailed"))?;
        let page = self.doc.pages().get(idx).map_err(|e| msg!("pdf.unreadable", error = e.to_string()))?;
        let scale = (dpi / 72.0).max(0.1);
        let raw_w = (page.width().value * scale).round();
        let raw_h = (page.height().value * scale).round();
        let clamp = (MAX_RENDER_PX as f32 / raw_w.max(raw_h).max(1.0)).min(1.0);
        let target_w = ((raw_w * clamp).round() as u32).clamp(MIN_RENDER_PX, MAX_RENDER_PX);
        let target_h = ((raw_h * clamp).round() as u32).clamp(MIN_RENDER_PX, MAX_RENDER_PX);

        let config = PdfRenderConfig::new().set_fixed_size(target_w as Pixels, target_h as Pixels).set_format(PdfBitmapFormat::BGRA).render_annotations(true);
        let bitmap = page.render_with_config(&config).map_err(|e| msg!("pdf.unreadable", error = e.to_string()))?;
        let rgba = bitmap.as_rgba_bytes();
        let w = bitmap.width() as u32;
        let h = bitmap.height() as u32;
        Ok(rgba_to_rgb(w, h, &rgba))
    }

    /// Renders a display-space rectangle `[x0, y0, x1, y1]` (in PDF points, top-left origin) at `dpi`
    /// and returns PNG bytes. Uses the same `render_page_rgb` path as layout detection so rotations,
    /// annotations, and form data align pixel-for-pixel with display coordinates.
    pub fn crop_region_png(&self, page_index: usize, bbox_tl: [f64; 4], dpi: f32) -> Result<Vec<u8>, String> {
        let (page_w, page_h) = self.page_size(page_index)?;
        let rendered = self.render_page_rgb(page_index, dpi)?;
        crop_rendered_region_png(&rendered, page_w, page_h, bbox_tl)
    }
}

/// Crops a display-space rectangle `[x0, y0, x1, y1]` (in PDF points, top-left origin) from an
/// already-rendered upright page image and encodes it as PNG.
pub fn crop_rendered_region_png(rendered: &RgbImage, page_w: f64, page_h: f64, bbox_tl: [f64; 4]) -> Result<Vec<u8>, String> {
    if rendered.width == 0
        || rendered.height == 0
        || !page_w.is_finite()
        || !page_h.is_finite()
        || page_w <= 0.0
        || page_h <= 0.0
        || bbox_tl.iter().any(|v| !v.is_finite())
    {
        return Err("empty figure region".to_string());
    }
    let page_w = page_w.max(1.0);
    let page_h = page_h.max(1.0);
    let x0 = bbox_tl[0].clamp(0.0, page_w);
    let y0 = bbox_tl[1].clamp(0.0, page_h);
    let x1 = bbox_tl[2].clamp(x0, page_w);
    let y1 = bbox_tl[3].clamp(y0, page_h);
    if x1 - x0 < 1.0 || y1 - y0 < 1.0 {
        return Err("empty figure region".to_string());
    }

    let sx = f64::from(rendered.width) / page_w;
    let sy = f64::from(rendered.height) / page_h;
    let max_x = rendered.width.saturating_sub(1);
    let max_y = rendered.height.saturating_sub(1);
    let left = ((x0 * sx).floor() as u32).min(max_x);
    let top = ((y0 * sy).floor() as u32).min(max_y);
    let right = ((x1 * sx).ceil() as u32).clamp(left + 1, rendered.width);
    let bottom = ((y1 * sy).ceil() as u32).clamp(top + 1, rendered.height);

    let cropped = crop_rgb(rendered, left, top, right - left, bottom - top);
    encode_rgb_png(&cropped)
}

fn rgba_to_rgb(width: u32, height: u32, rgba: &[u8]) -> RgbImage {
    let n = width as usize * height as usize;
    let mut pixels = Vec::with_capacity(n * 3);
    for px in rgba.as_chunks::<4>().0.iter().take(n) {
        // Composite over white in case PDFium leaves transparent background pixels.
        let a = u16::from(px[3]);
        if a == 255 {
            pixels.extend_from_slice(&px[..3]);
        } else {
            let inv = 255 - a;
            pixels.push(((u16::from(px[0]) * a + 255 * inv) / 255) as u8);
            pixels.push(((u16::from(px[1]) * a + 255 * inv) / 255) as u8);
            pixels.push(((u16::from(px[2]) * a + 255 * inv) / 255) as u8);
        }
    }
    RgbImage { width, height, pixels }
}

fn crop_rgb(img: &RgbImage, x: u32, y: u32, w: u32, h: u32) -> RgbImage {
    let x = x.min(img.width.saturating_sub(1));
    let y = y.min(img.height.saturating_sub(1));
    let w = w.min(img.width.saturating_sub(x)).max(1);
    let h = h.min(img.height.saturating_sub(y)).max(1);
    let stride = img.width as usize * 3;
    let mut pixels = Vec::with_capacity(w as usize * h as usize * 3);
    for row in y..(y + h) {
        let start = row as usize * stride + x as usize * 3;
        let end = start + w as usize * 3;
        if let Some(slice) = img.pixels.get(start..end) {
            pixels.extend_from_slice(slice);
        }
    }
    RgbImage { width: w, height: h, pixels }
}

/// Encodes an RGB8 image into a PNG byte buffer.
pub fn encode_rgb_png(img: &RgbImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, img.width, img.height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| format!("PNG header: {e}"))?;
        writer.write_image_data(&img.pixels).map_err(|e| format!("PNG data: {e}"))?;
    }
    Ok(out)
}

/// A book bound on the right, as vertical Japanese books are, declares `/Direction /R2L`, and PDFium then reads each
/// text line right to left: the punctuation that ends a line comes back mirrored and compatibility-decomposed, so a
/// closing bracket reads as an opening one and a full-width question mark as `?`. Nothing here needs that order, so the
/// entry is rewritten to `/L2R` in place, which keeps every byte offset.
/// shortcut: the scan finds only the plain `/Direction /R2L` in raw bytes, so any other spelling (a string, an escaped name,
/// an indirect object, a comment between) or an entry in a compressed object stream stays R2L, and the same bytes printed
/// in an uncompressed stream or string are rewritten too; parse the catalog if such a PDF turns up.
fn read_left_to_right(pdf: &mut [u8]) {
    const KEY: &[u8] = b"/Direction";
    const SPACE: &[u8] = b" \t\r\n\x0c\0";
    let mut at = 0;
    while let Some(found) = pdf[at..].windows(KEY.len()).position(|w| w == KEY) {
        at += found + KEY.len();
        let value = at + pdf[at..].iter().take_while(|b| SPACE.contains(b)).count();
        let ends = pdf.get(value + 4).is_none_or(|b| SPACE.contains(b) || b"()<>[]{}/%".contains(b));
        if pdf.get(value..value + 4) == Some(b"/R2L") && ends {
            pdf[value + 1..value + 4].copy_from_slice(b"L2R");
        }
    }
}

fn looks_monospace(font_name: &str) -> bool {
    let lower = font_name.to_ascii_lowercase();
    ["courier", "mono", "consolas", "menlo", "inconsolata", "cmtt", "txtt", "firacode", "sourcecode", "fixed"].iter().any(|k| lower.contains(k))
}

/// Parses PDF `D:YYYYMMDDHHmmSS...` date strings into ISO-8601 (`YYYY-MM-DD`).
fn parse_pdf_date(raw: &str) -> Option<String> {
    let s = raw.strip_prefix("D:").unwrap_or(raw);
    let bytes = s.as_bytes();
    if bytes.len() < 8 || !bytes[..8].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let y = &s[0..4];
    let m = &s[4..6];
    let d = &s[6..8];
    let (mn, dn): (u32, u32) = (m.parse().ok()?, d.parse().ok()?);
    if !(1..=12).contains(&mn) || !(1..=31).contains(&dn) {
        return None;
    }
    Some(format!("{y}-{m}-{d}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A PDF of these objects, numbered from 1, whose first is the catalog.
    fn pdf_of(objects: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref_pos = out.len();
        let size = objects.len() + 1;
        out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for off in offsets {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n").as_bytes());
        out
    }

    fn stream_object(stream: &[u8]) -> Vec<u8> {
        [format!("<< /Length {} >>\nstream\n", stream.len()).as_bytes(), stream, b"endstream"].concat()
    }

    /// Builds a minimal valid 1-page PDF with Helvetica text and a stroked rectangle.
    fn sample_vector_pdf_opts(rotate: i32, crop_box: Option<&str>, extra_stream: &[u8]) -> Vec<u8> {
        let mut stream = b"BT /F1 12 Tf 72 700 Td (Hello Figure World) Tj ET\n0 0 0 RG 2 w 100 500 200 100 re S\n".to_vec();
        stream.extend_from_slice(extra_stream);
        let rotate_entry = if rotate == 0 {
            String::new()
        } else {
            format!(" /Rotate {rotate}")
        };
        let crop_entry = crop_box.map(|c| format!(" /CropBox [{c}]")).unwrap_or_default();
        pdf_of(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]{crop_entry}{rotate_entry} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>")
                .into_bytes(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            stream_object(&stream),
        ])
    }

    /// A column of Adobe-Japan1 CIDs set vertically, each in its own text object, in a font that gives no ToUnicode,
    /// as typeset Japanese books embed theirs.
    fn japanese_column_pdf(catalog: &str, cids: &[u16]) -> Vec<u8> {
        let stream: String = cids.iter().enumerate().map(|(i, cid)| format!("BT /F1 10 Tf 1 0 0 1 300 {} Tm <{cid:04X}> Tj ET\n", 700 - 12 * i)).collect();
        vertical_page_pdf(catalog, 0, &stream)
    }

    /// A page shown turned `rotate` degrees clockwise, whose `/F1` sets Adobe-Japan1 CIDs vertically and whose `/F2` is
    /// Helvetica.
    fn vertical_page_pdf(catalog: &str, rotate: i32, stream: &str) -> Vec<u8> {
        pdf_of(&[
            catalog.as_bytes().to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate {rotate} /Resources << /Font << /F1 4 0 R /F2 7 0 R >> >> /Contents 6 0 R >>"
            )
            .into_bytes(),
            b"<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /Identity-V /DescendantFonts [5 0 R] >>".to_vec(),
            b"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> >>"
                .to_vec(),
            stream_object(stream.as_bytes()),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        ])
    }

    /// Japanese set vertically with Latin turned sideways (`0 -8 8 0` puts the glyph's top to the right), as vertical
    /// books print English: あいう, then `see (the` and `end) of "it",` in columns of their own, then `ok` and あ sharing one.
    /// The quotes and the comma ink opposite edges of their line. Every size of 8 comes from the text matrix over
    /// `1 Tf`, as typesetting software writes it, and う is condensed to 80% across.
    fn sideways_latin_pdf(rotate: i32) -> Vec<u8> {
        let stream = "BT /F1 1 Tf 8 0 0 8 300 700 Tm <034B> Tj ET\nBT /F1 1 Tf 8 0 0 8 300 692 Tm <034D> Tj ET\n\
                      BT /F1 1 Tf 6.4 0 0 8 300 684 Tm <034F> Tj ET\n\
                      BT /F2 1 Tf 0 -8 8 0 288 700 Tm (see \\(the) Tj ET\nBT /F2 1 Tf 0 -8 8 0 278 700 Tm (end\\) of \"it\",) Tj ET\n\
                      BT /F2 1 Tf 0 -8 8 0 268 700 Tm (ok) Tj ET\nBT /F1 1 Tf 8 0 0 8 270 690 Tm <034B> Tj ET\n";
        vertical_page_pdf("<< /Type /Catalog /Pages 2 0 R >>", rotate, stream)
    }

    fn sample_vector_pdf_with_rotate(rotate: i32) -> Vec<u8> {
        sample_vector_pdf_opts(rotate, None, b"")
    }

    fn sample_vector_pdf() -> Vec<u8> {
        sample_vector_pdf_with_rotate(0)
    }

    #[test]
    fn coordinate_roundtrip_and_exact_display_values_across_all_rotations() {
        let view_box = [10.0, 20.0, 510.0, 720.0];
        // Concrete non-symmetric point (110, 220) inside [10,20,510,720] (w=500, h=700).
        assert_eq!(user_to_display_point(110.0, 220.0, view_box, 0), (100.0, 500.0));
        assert_eq!(user_to_display_point(110.0, 220.0, view_box, 90), (200.0, 100.0));
        assert_eq!(user_to_display_point(110.0, 220.0, view_box, 180), (400.0, 200.0));
        assert_eq!(user_to_display_point(110.0, 220.0, view_box, 270), (500.0, 400.0));
        for rot in [0, 90, 180, 270] {
            for (ux, uy) in [(10.0, 20.0), (510.0, 720.0), (123.5, 456.25), (300.0, 200.0)] {
                let (dx, dy) = user_to_display_point(ux, uy, view_box, rot);
                let (rx, ry) = display_to_user_point(dx, dy, view_box, rot);
                assert!((rx - ux).abs() < 1e-9 && (ry - uy).abs() < 1e-9, "rot={rot} ({ux},{uy}) -> ({dx},{dy}) -> ({rx},{ry})");
            }
        }
    }

    #[test]
    fn display_to_region_box_matches_mediabox_top_left_contract() {
        let page = PageData {
            index: 0,
            width: 500.0,
            height: 700.0,
            view_box: [50.0, 40.0, 550.0, 740.0],
            media_box: [0.0, 0.0, 612.0, 792.0],
            rotation_deg: 0,
            glyphs: Vec::new(),
            non_text_boxes: Vec::new(),
            rules: Vec::new(),
        };
        let (rbox, left, top) = page.display_to_region_box([10.0, 20.0, 110.0, 120.0]);
        assert_eq!((left, top), (0.0, 792.0));
        // Display (10, 20) on CropBox [50, 40, 550, 740] -> PDF user (60, 720) -> MediaBox TL (60, 72).
        assert!((rbox[0] - 60.0).abs() < 1e-9);
        assert!((rbox[1] - 72.0).abs() < 1e-9);
        assert!((rbox[2] - 160.0).abs() < 1e-9);
        assert!((rbox[3] - 172.0).abs() < 1e-9);
    }

    #[test]
    fn pdfium_opens_extracts_renders_and_crops_vector_pdf() {
        let bytes = sample_vector_pdf();
        let engine = PdfEngine::open(&bytes).expect("PDFium should open valid PDF");
        assert_eq!(engine.page_count(), 1);

        let page = engine.extract_page(0).expect("extract page 0");
        assert!((page.width - 612.0).abs() < 0.5);
        assert!((page.height - 792.0).abs() < 0.5);
        let text: String = page.glyphs.iter().map(|g| g.ch).collect();
        assert!(text.contains("Hello Figure World"), "extracted text was {text:?}");
        assert!(!page.non_text_boxes.is_empty(), "stroked rectangle should appear in non_text_boxes");

        let rendered = engine.render_page_rgb(0, 150.0).expect("render page 0");
        assert!(rendered.width > 1000 && rendered.height > 1400);
        assert_eq!(rendered.pixels.len(), rendered.width as usize * rendered.height as usize * 3);

        // Crop around the rectangle (PDF user y=500..600 -> display y=192..292, x=100..300)
        let png_bytes = engine.crop_region_png(0, [95.0, 187.0, 305.0, 297.0], 150.0).expect("crop region");
        assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        let mut reader = png::Decoder::new(std::io::Cursor::new(&png_bytes)).read_info().expect("valid PNG");
        assert!(reader.info().width > 350 && reader.info().width < 550, "width={}", reader.info().width);
        assert!(reader.info().height > 180 && reader.info().height < 300, "height={}", reader.info().height);
        let mut buf = vec![0u8; reader.output_buffer_size().unwrap_or(0)];
        let frame = reader.next_frame(&mut buf).expect("decode PNG frame");
        let dark_pixels = buf[..frame.buffer_size()].as_chunks::<3>().0.iter().filter(|p| p[0] < 128 && p[1] < 128 && p[2] < 128).count();
        assert!(dark_pixels > 100, "cropped 0-deg region had only {dark_pixels} dark pixels");
    }

    #[test]
    fn pdfium_rotated_90_page_aligns_glyphs_objects_and_crop() {
        let bytes = sample_vector_pdf_with_rotate(90);
        let engine = PdfEngine::open(&bytes).expect("PDFium should open rotated PDF");
        let page = engine.extract_page(0).expect("extract rotated page");
        assert_eq!(page.rotation_deg, 90);
        assert!((page.width - 792.0).abs() < 0.5, "width={}", page.width);
        assert!((page.height - 612.0).abs() < 0.5, "height={}", page.height);

        let rendered = engine.render_page_rgb(0, 72.0).expect("render rotated page");
        assert!(rendered.width > rendered.height, "rendered={}x{}", rendered.width, rendered.height);

        // User-space rect [100, 500, 300, 600] rotated 90 deg CW on [0,0,612,792] -> display x=[500..600], y=[100..300].
        assert!(!page.non_text_boxes.is_empty(), "expected stroked rectangle");
        let rect = page.non_text_boxes[0];
        assert!((rect[0] - 500.0).abs() < 4.0 && (rect[2] - 600.0).abs() < 4.0, "rect={rect:?}");
        assert!((rect[1] - 100.0).abs() < 4.0 && (rect[3] - 300.0).abs() < 4.0, "rect={rect:?}");

        // Cropping the display-space rect must capture the dark stroked border, proving rendered bitmap matches display coords.
        let pad = 6.0;
        let crop_box = [rect[0] - pad, rect[1] - pad, rect[2] + pad, rect[3] + pad];
        let png_bytes = engine.crop_region_png(0, crop_box, 144.0).expect("crop rotated rect");
        let mut decoder = png::Decoder::new(std::io::Cursor::new(&png_bytes)).read_info().expect("valid PNG");
        let mut buf = vec![0u8; decoder.output_buffer_size().unwrap_or(0)];
        let frame = decoder.next_frame(&mut buf).expect("decode PNG frame");
        let dark_pixels = buf[..frame.buffer_size()].as_chunks::<3>().0.iter().filter(|p| p[0] < 128 && p[1] < 128 && p[2] < 128).count();
        assert!(dark_pixels > 100, "cropped rotated region had only {dark_pixels} dark pixels");

        // Round-trip back to unrotated MediaBox top-left space must recover x=[100..300], y=[192..292].
        let (rbox, left, top) = page.display_to_region_box(rect);
        assert_eq!((left, top), (0.0, 792.0));
        assert!((rbox[0] - 100.0).abs() < 4.0 && (rbox[2] - 300.0).abs() < 4.0, "rbox={rbox:?}");
        assert!((rbox[1] - 192.0).abs() < 4.0 && (rbox[3] - 292.0).abs() < 4.0, "rbox={rbox:?}");
    }

    #[test]
    fn oversized_cropbox_is_intersected_with_mediabox() {
        let bytes = sample_vector_pdf_opts(0, Some("-50 40 500 900"), b"");
        let engine = PdfEngine::open(&bytes).expect("open partially oversized cropbox PDF");
        let page = engine.extract_page(0).expect("extract page");
        assert_eq!(page.view_box, [0.0, 40.0, 500.0, 792.0]);
        let rect = page.non_text_boxes[0];
        assert!((rect[0] - 100.0).abs() < 4.0 && (rect[2] - 300.0).abs() < 4.0, "rect={rect:?}");
        assert!((rect[1] - 192.0).abs() < 4.0 && (rect[3] - 292.0).abs() < 4.0, "rect={rect:?}");
        // Both-axis disjoint and single-axis disjoint intersections fall back to MediaBox.
        let media = [0.0, 0.0, 612.0, 792.0];
        assert_eq!(intersect_box(media, [700.0, 800.0, 900.0, 1000.0]), media);
        assert_eq!(intersect_box(media, [100.0, 800.0, 300.0, 900.0]), media);
        assert_eq!(intersect_box(media, [700.0, 100.0, 800.0, 300.0]), media);
    }

    #[test]
    fn crop_rendered_region_rejects_empty_inverted_nan_and_zero_sized_inputs() {
        let img = RgbImage { width: 100, height: 100, pixels: vec![255; 100 * 100 * 3] };
        assert_eq!(crop_rendered_region_png(&img, 100.0, 100.0, [f64::NAN, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 100.0, 100.0, [0.0, 0.0, f64::INFINITY, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, f64::NAN, 100.0, [0.0, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 100.0, f64::NAN, [0.0, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 0.0, 100.0, [0.0, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 100.0, -5.0, [0.0, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 100.0, 100.0, [10.0, 10.0, 10.5, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 100.0, 100.0, [50.0, 10.0, 10.0, 50.0]), Err("empty figure region".into()));
        assert_eq!(crop_rendered_region_png(&img, 100.0, 100.0, [200.0, 10.0, 250.0, 50.0]), Err("empty figure region".into()));
        let empty_w = RgbImage { width: 0, height: 100, pixels: Vec::new() };
        assert_eq!(crop_rendered_region_png(&empty_w, 100.0, 100.0, [0.0, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
        let empty_h = RgbImage { width: 100, height: 0, pixels: Vec::new() };
        assert_eq!(crop_rendered_region_png(&empty_h, 100.0, 100.0, [0.0, 0.0, 50.0, 50.0]), Err("empty figure region".into()));
    }

    #[test]
    fn pdfium_all_rotations_and_nonzero_cropbox_align_with_crop_and_region_box() {
        // Check 180 and 270 deg rotations plus a non-zero CropBox [50 40 550 740] against real PDFium bitmaps.
        for (rot, crop, expected_view, expected_rect) in [
            (180, None, [0.0, 0.0, 612.0, 792.0], [312.0, 500.0, 512.0, 600.0]),
            (270, None, [0.0, 0.0, 612.0, 792.0], [192.0, 312.0, 292.0, 512.0]),
            (90, Some("50 40 550 740"), [50.0, 40.0, 550.0, 740.0], [460.0, 50.0, 560.0, 250.0]),
        ] {
            let bytes = sample_vector_pdf_opts(rot, crop, b"");
            let engine = PdfEngine::open(&bytes).expect("open rotated PDF");
            let page = engine.extract_page(0).expect("extract page");
            assert_eq!(page.rotation_deg, rot);
            assert_eq!(page.view_box, expected_view);
            let non_ws: Vec<&PageGlyph> = page.glyphs.iter().filter(|g| !g.ch.is_whitespace()).collect();
            assert!(!non_ws.is_empty(), "rot={rot} expected extracted glyphs");
            for g in &non_ws {
                assert!(
                    g.cell_x0.is_finite() && g.cell_x1.is_finite() && g.cell_x1 > g.cell_x0,
                    "rot={rot} bad advance cell on {:?}: [{}, {}]",
                    g.ch,
                    g.cell_x0,
                    g.cell_x1
                );
            }
            let rect = page.non_text_boxes[0];
            assert!((rect[0] - expected_rect[0]).abs() < 4.0 && (rect[2] - expected_rect[2]).abs() < 4.0, "rot={rot} rect={rect:?}");
            assert!((rect[1] - expected_rect[1]).abs() < 4.0 && (rect[3] - expected_rect[3]).abs() < 4.0, "rot={rot} rect={rect:?}");
            let pad = 6.0;
            let png_bytes = engine.crop_region_png(0, [rect[0] - pad, rect[1] - pad, rect[2] + pad, rect[3] + pad], 144.0).expect("crop");
            let mut decoder = png::Decoder::new(std::io::Cursor::new(&png_bytes)).read_info().expect("valid PNG");
            let mut buf = vec![0u8; decoder.output_buffer_size().unwrap_or(0)];
            let frame = decoder.next_frame(&mut buf).expect("decode PNG");
            let dark_pixels = buf[..frame.buffer_size()].as_chunks::<3>().0.iter().filter(|p| p[0] < 128 && p[1] < 128 && p[2] < 128).count();
            assert!(dark_pixels > 100, "rot={rot} crop={crop:?} had only {dark_pixels} dark pixels");

            // Round-trip back to MediaBox top-left space must always recover [100..300, 192..292].
            let (rbox, left, top) = page.display_to_region_box(rect);
            assert_eq!((left, top), (0.0, 792.0));
            assert!((rbox[0] - 100.0).abs() < 4.0 && (rbox[2] - 300.0).abs() < 4.0, "rot={rot} rbox={rbox:?}");
            assert!((rbox[1] - 192.0).abs() < 4.0 && (rbox[3] - 292.0).abs() < 4.0, "rot={rot} rbox={rbox:?}");
        }
    }

    #[test]
    fn pdfium_preserves_rgb_channel_order_alpha_and_extracts_table_rules() {
        // Draw a red horizontal bar (height 2pt, width 200pt) and a blue vertical bar (width 2pt, height 100pt).
        let extra = b"1 0 0 rg 100 300 200 2 re f\n0 0 1 rg 150 200 2 100 re f\n";
        let bytes = sample_vector_pdf_opts(0, None, extra);
        let engine = PdfEngine::open(&bytes).expect("open colored rules PDF");
        let page = engine.extract_page(0).expect("extract page");
        assert!(page.rules.iter().any(|r| r.horizontal && (r.x1 - r.x0) > 150.0), "expected horizontal rule: {:?}", page.rules);
        assert!(page.rules.iter().any(|r| !r.horizontal && (r.y1 - r.y0) > 80.0), "expected vertical rule: {:?}", page.rules);

        // Cropping the red bar (user y=300..302 -> display y=490..492) must yield red pixels (R > 200, B < 60).
        let png_bytes = engine.crop_region_png(0, [95.0, 485.0, 305.0, 497.0], 144.0).expect("crop red rule");
        let mut decoder = png::Decoder::new(std::io::Cursor::new(&png_bytes)).read_info().expect("valid PNG");
        let mut buf = vec![0u8; decoder.output_buffer_size().unwrap_or(0)];
        let frame = decoder.next_frame(&mut buf).expect("decode PNG");
        let red_pixels = buf[..frame.buffer_size()].as_chunks::<3>().0.iter().filter(|p| p[0] > 200 && p[1] < 80 && p[2] < 80).count();
        assert!(red_pixels > 50, "expected red pixels preserving R/B channel order, got {red_pixels}");

        // Alpha compositing over white: 50% opaque red [255, 0, 0, 128] -> [255, ~127, ~127].
        let comp = rgba_to_rgb(1, 1, &[255, 0, 0, 128]);
        assert_eq!(comp.pixels[0], 255);
        assert!((125..=129).contains(&comp.pixels[1]) && (125..=129).contains(&comp.pixels[2]), "pixels={:?}", comp.pixels);
    }

    #[test]
    fn pdfium_rejects_invalid_empty_and_out_of_range_with_unreadable_code() {
        for bad in [&b""[..], b"not a pdf", b"%PDF-1.4\ngarbage"] {
            let err = PdfEngine::open(bad).err().expect("expected Err");
            assert!(err.contains(r#""code":"pdf.unreadable""#), "unexpected error format: {err}");
        }
        let engine = PdfEngine::open(&sample_vector_pdf()).expect("open valid PDF");
        let oob = engine.extract_page(99).expect_err("out-of-range page must fail");
        assert!(oob.contains(r#""code":"pdf.unreadable""#), "unexpected oob error: {oob}");
    }

    #[test]
    fn resolve_pdfium_path_enforces_release_isolation_and_absolute_paths() {
        let base = std::env::temp_dir().join(format!("lattice-pdfium-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let exe_dir = base.join("bin");
        let env_dir = base.join("override");
        std::fs::create_dir_all(&exe_dir).expect("create exe dir");
        std::fs::create_dir_all(&env_dir).expect("create env dir");
        let name = pdfium_dll_name();
        let fake_exe = exe_dir.join("lattice.exe");
        let exe_dll = exe_dir.join(name);
        let env_dll = env_dir.join(name);
        std::fs::write(&env_dll, b"env").expect("write env dll");

        // Release mode (`allow_dev = false`) ignores env override and manifest dir even when they exist.
        assert!(resolve_pdfium_path_with(Some(&fake_exe), false, Some(&env_dll), Some(Path::new(env!("CARGO_MANIFEST_DIR")))).is_err());

        // Dev mode accepts an absolute env override when exe dir lacks the library.
        assert_eq!(resolve_pdfium_path_with(Some(&fake_exe), true, Some(&env_dll), None).as_deref(), Ok(env_dll.as_path()));

        // Relative paths are rejected even if they exist relative to CWD.
        let rel_path = Path::new("Cargo.toml");
        assert!(rel_path.is_file(), "expected Cargo.toml in test CWD");
        assert!(resolve_pdfium_path_with(Some(Path::new("rel/lattice.exe")), true, Some(rel_path), None).is_err());

        // Exe-adjacent library takes precedence over env override in both release and dev modes.
        std::fs::write(&exe_dll, b"exe").expect("write exe dll");
        assert_eq!(resolve_pdfium_path_with(Some(&fake_exe), false, Some(&env_dll), None).as_deref(), Ok(exe_dll.as_path()));
        assert_eq!(resolve_pdfium_path_with(Some(&fake_exe), true, Some(&env_dll), None).as_deref(), Ok(exe_dll.as_path()));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn pdfium_extracts_loose_advance_cells_and_maps_line_end_hyphens() {
        let extra = b"BT /F1 12 Tf 72 420 Td (8 ZiB, par-) Tj 0 -14 Td (tition) Tj ET\n";
        let bytes = sample_vector_pdf_opts(0, None, extra);
        let engine = PdfEngine::open(&bytes).expect("open hyphen PDF");
        let page = engine.extract_page(0).expect("extract page");

        // `loose_bounds` advance cells must be strictly wider than `tight_bounds` ink boxes on narrow glyphs/punctuation.
        let comma = page.glyphs.iter().find(|g| g.ch == ',').expect("comma glyph");
        assert!(
            (comma.cell_x1 - comma.cell_x0) > (comma.x1 - comma.x0) + 0.2,
            "comma advance cell [{}, {}] should exceed tight box [{}, {}]",
            comma.cell_x0,
            comma.cell_x1,
            comma.x0,
            comma.x1
        );

        // PDFium encodes a line-break hyphen (`par-\ntition`) as U+0002; `extract_page` must map it to U+00AD.
        assert!(!page.glyphs.iter().any(|g| g.ch == '\u{0002}'), "raw PDFium U+0002 sentinel must not leak");
        assert!(
            page.glyphs.iter().any(|g| g.ch == '\u{00ad}'),
            "line-end hyphen from PDFium must be mapped to U+00AD: {:?}",
            page.glyphs.iter().map(|g| g.ch).collect::<String>()
        );
    }

    #[test]
    fn pdfium_keeps_punctuation_in_a_pdf_declared_right_to_left() {
        // 「あ」？（い）！ in the vertical forms of the brackets (CIDs 7911, 7912, 7899, 7900) and full-width ？！ (641, 642).
        let cids = [7911, 843, 7912, 641, 7899, 845, 7900, 642];
        for catalog in [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /Direction /R2L >> >>",
            "<</Type/Catalog/Pages 2 0 R/ViewerPreferences<</Direction\n/R2L>>>>",
        ] {
            let page = PdfEngine::open(&japanese_column_pdf(catalog, &cids)).expect("open").extract_page(0).expect("extract page");
            let text: String = page.glyphs.iter().filter(|g| !g.is_generated).map(|g| g.ch).collect();
            assert_eq!(text, "「あ」？（い）！", "{catalog}");
        }
    }

    #[test]
    fn glyphs_keep_their_size_and_give_their_angle_on_the_displayed_page() {
        for rotate in [0, 90, 180, 270] {
            let page = PdfEngine::open(&sample_vector_pdf_with_rotate(rotate)).expect("open").extract_page(0).expect("extract page");
            let glyphs: Vec<_> = page.glyphs.iter().filter(|g| !g.is_generated).collect();
            assert!(!glyphs.is_empty());
            for g in glyphs {
                assert_eq!(g.font_size, 12.0, "{rotate}: {}", g.ch);
                assert!((g.angle_deg - rotate as f32).abs() < 0.01, "{rotate}: {} at {}", g.ch, g.angle_deg);
            }
        }
        // `21` is turned counter-clockwise, to read up its line, and `narrow` clockwise and condensed to 80% along its
        // line, which leaves its size at 8.
        let other_turns = "BT /F2 1 Tf 0 8 -8 0 100 100 Tm (21) Tj ET\nBT /F2 1 Tf 0 -6.4 8 0 200 700 Tm (narrow) Tj ET\n";
        for rotate in [0, 90, 180, 270] {
            let pages = [
                (sideways_latin_pdf(rotate), r#"あいうsee (theend) of "it",okあ"#),
                (vertical_page_pdf("<< /Type /Catalog /Pages 2 0 R >>", rotate, other_turns), "21narrow"),
            ];
            for (pdf, drawn) in pages {
                let page = PdfEngine::open(&pdf).expect("open").extract_page(0).expect("extract page");
                let glyphs: Vec<_> = page.glyphs.iter().filter(|g| !g.is_generated).collect();
                let mut chars: Vec<char> = glyphs.iter().map(|g| g.ch).collect();
                let mut expected: Vec<char> = drawn.chars().collect();
                chars.sort_unstable();
                expected.sort_unstable();
                assert_eq!(chars, expected, "{rotate}");
                for g in glyphs {
                    let turned = if !g.ch.is_ascii() {
                        0
                    } else if g.ch.is_ascii_digit() {
                        270
                    } else {
                        90
                    };
                    let angle = ((turned + rotate) % 360) as f32;
                    assert_eq!(g.font_size, 8.0, "{rotate}: {}", g.ch);
                    assert!((g.angle_deg - angle).abs() < 0.01, "{rotate}: {} at {}", g.ch, g.angle_deg);
                }
            }
        }
    }

    #[test]
    fn a_negative_font_size_under_a_matrix_turned_half_a_turn_gives_a_positive_size() {
        let page = PdfEngine::open(&vertical_page_pdf("<< /Type /Catalog /Pages 2 0 R >>", 0, "BT /F2 -1 Tf -8 0 0 -8 100 400 Tm (q) Tj ET\n"))
            .expect("open")
            .extract_page(0)
            .expect("extract page");
        let sizes: Vec<f64> = page.glyphs.iter().filter(|g| !g.is_generated).map(|g| g.font_size).collect();
        assert_eq!(sizes, [8.0]);
    }

    /// A sideways line steps down by its letters' widths: under 0.4 em for most of `First`, 0.17 em from `i` to `t` in
    /// `Fit`, and 0.32 em from that `t` to the `あ` below it. Steps by a full letter would make neither a column.
    #[test]
    fn short_words_set_sideways_read_down_their_column() {
        let cases = [
            ("BT /F2 1 Tf 0 -8 8 0 300 700 Tm (First) Tj ET\n", "First"),
            ("BT /F2 1 Tf 0 -8 8 0 300 700 Tm (Fit) Tj ET\nBT /F1 1 Tf 8 0 0 8 303 691.112 Tm <034B> Tj ET\n", "Fitあ"),
        ];
        for (stream, expected) in cases {
            let page =
                PdfEngine::open(&vertical_page_pdf("<< /Type /Catalog /Pages 2 0 R >>", 0, stream)).expect("open").extract_page(0).expect("extract page");
            let assembled = crate::pdf_assemble::assemble(&[page], &[Vec::new()], &PdfMetadata::default(), None, "0000000000000000").expect("assemble");
            let text: Vec<&str> = assembled.ir.blocks.iter().map(|b| b.text.as_str()).collect();
            assert_eq!(text, [expected]);
        }
    }

    #[test]
    fn latin_set_sideways_in_vertical_text_reads_down_its_columns() {
        let page = PdfEngine::open(&sideways_latin_pdf(0)).expect("open").extract_page(0).expect("extract page");
        let assembled = crate::pdf_assemble::assemble(&[page], &[Vec::new()], &PdfMetadata::default(), None, "0000000000000000").expect("assemble");
        let text: Vec<&str> = assembled.ir.blocks.iter().map(|b| b.text.as_str()).collect();
        assert_eq!(text, [r#"あいう see (the end) of "it", okあ"#]);
    }

    #[test]
    fn read_left_to_right_rewrites_only_a_right_to_left_direction_value() {
        let cases: [(&[u8], &[u8]); 16] = [
            (b"<</Direction/R2L>>", b"<</Direction/L2R>>"),
            (b"<</Direction/R2L/HideToolbar true>>", b"<</Direction/L2R/HideToolbar true>>"),
            (b"<< /Direction  \r\n/R2L /X 1 >>", b"<< /Direction  \r\n/L2R /X 1 >>"),
            (b"<<\n/Direction\t/R2L\n>>", b"<<\n/Direction\t/L2R\n>>"),
            (b"<</Direction\x0c/R2L\0>>", b"<</Direction\x0c/L2R\0>>"),
            (b"<</Direction /R2L%x\n>>", b"<</Direction /L2R%x\n>>"),
            // An incremental update appends a second catalog, and PDFium reads the last one.
            (b"1 0 obj<</Direction /R2L>>endobj 9 0 obj<</Direction /R2L>>", b"1 0 obj<</Direction /L2R>>endobj 9 0 obj<</Direction /L2R>>"),
            (b"1 0 obj<</Direction /L2R>>endobj 9 0 obj<</Direction /R2L>>", b"1 0 obj<</Direction /L2R>>endobj 9 0 obj<</Direction /L2R>>"),
            (b"/Direction /R2L", b"/Direction /L2R"),
            (b"/Direction /R2Lx>>", b"/Direction /R2Lx>>"),
            (b"/Direction /L2R>>", b"/Direction /L2R>>"),
            (b"/Directions /R2L>>", b"/Directions /R2L>>"),
            (b"/Direction /R2", b"/Direction /R2"),
            (b"/Direction", b"/Direction"),
            (b"/Direction ", b"/Direction "),
            (b"", b""),
        ];
        for (input, expected) in cases {
            let mut pdf = input.to_vec();
            read_left_to_right(&mut pdf);
            assert_eq!(pdf, expected, "{}", String::from_utf8_lossy(input));
        }
    }

    #[test]
    fn parse_pdf_date_handles_valid_and_invalid_dates() {
        assert_eq!(parse_pdf_date("D:20261129120000+09'00'").as_deref(), Some("2026-11-29"));
        assert_eq!(parse_pdf_date("20240105").as_deref(), Some("2024-01-05"));
        assert_eq!(parse_pdf_date("D:20241301"), None);
        assert_eq!(parse_pdf_date("invalid"), None);
    }
}
