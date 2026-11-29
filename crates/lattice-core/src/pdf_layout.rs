//! Document layout analysis backed by official `PaddlePaddle/PP-DocLayoutV3_onnx` (Apache-2.0)
//! running inside the local ONNX Runtime (`ort`), with lazy Hugging Face download into `models/`.

use std::path::PathBuf;
use std::sync::Mutex;

use hf_hub::api::sync::ApiBuilder;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};

use crate::msg;
use crate::pdf_engine::RgbImage;

pub const MODEL_REPO: &str = "PaddlePaddle/PP-DocLayoutV3_onnx";
pub const MODEL_FILE: &str = "inference.onnx";
const INPUT_SIZE: usize = 800;
/// Default confidence threshold matching `inference.yml`'s `draw_threshold: 0.5`.
pub const DEFAULT_SCORE_THRESHOLD: f32 = 0.5;
const NMS_SAME_CLASS_IOU: f32 = 0.6;
const NMS_DIFF_CLASS_IOU: f32 = 0.98;

/// All 25 official `PP-DocLayoutV3` layout classes in model ID order (`0..=24`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayoutClass {
    Abstract = 0,
    Algorithm = 1,
    AsideText = 2,
    Chart = 3,
    Content = 4,
    DisplayFormula = 5,
    DocTitle = 6,
    FigureTitle = 7,
    Footer = 8,
    FooterImage = 9,
    Footnote = 10,
    FormulaNumber = 11,
    Header = 12,
    HeaderImage = 13,
    Image = 14,
    InlineFormula = 15,
    Number = 16,
    ParagraphTitle = 17,
    Reference = 18,
    ReferenceContent = 19,
    Seal = 20,
    Table = 21,
    Text = 22,
    VerticalText = 23,
    VisionFootnote = 24,
}

impl LayoutClass {
    pub fn from_id(id: i32) -> Option<Self> {
        match id {
            0 => Some(Self::Abstract),
            1 => Some(Self::Algorithm),
            2 => Some(Self::AsideText),
            3 => Some(Self::Chart),
            4 => Some(Self::Content),
            5 => Some(Self::DisplayFormula),
            6 => Some(Self::DocTitle),
            7 => Some(Self::FigureTitle),
            8 => Some(Self::Footer),
            9 => Some(Self::FooterImage),
            10 => Some(Self::Footnote),
            11 => Some(Self::FormulaNumber),
            12 => Some(Self::Header),
            13 => Some(Self::HeaderImage),
            14 => Some(Self::Image),
            15 => Some(Self::InlineFormula),
            16 => Some(Self::Number),
            17 => Some(Self::ParagraphTitle),
            18 => Some(Self::Reference),
            19 => Some(Self::ReferenceContent),
            20 => Some(Self::Seal),
            21 => Some(Self::Table),
            22 => Some(Self::Text),
            23 => Some(Self::VerticalText),
            24 => Some(Self::VisionFootnote),
            _ => None,
        }
    }

    pub fn is_figure(self) -> bool {
        matches!(self, Self::Image | Self::Chart)
    }

    pub fn is_running_chrome(self) -> bool {
        matches!(self, Self::Header | Self::Footer | Self::HeaderImage | Self::FooterImage | Self::Number)
    }
}

/// One detected layout region in upright display coordinates (PDF points, top-left origin),
/// ordered by `PP-DocLayoutV3`'s native reading order.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LayoutRegion {
    pub class: LayoutClass,
    pub score: f32,
    /// `[x0, y0, x1, y1]` in upright display PDF points.
    pub bbox: [f64; 4],
    /// 1-based reading order index within the page.
    pub read_index: usize,
}

/// Lazily downloaded and cached `PP-DocLayoutV3` ONNX session.
pub struct LayoutModel {
    cache_dir: PathBuf,
    download: bool,
    session: Mutex<Option<Session>>,
}

impl LayoutModel {
    /// GUI mode: downloads the model into `cache_dir` on first use.
    pub fn new(cache_dir: PathBuf) -> Self {
        Self { cache_dir, download: true, session: Mutex::new(None) }
    }

    /// CLI / offline mode: never downloads; fails with `pdf.modelNotDownloaded` when missing.
    pub fn offline(cache_dir: PathBuf) -> Self {
        Self { download: false, ..Self::new(cache_dir) }
    }

    /// Returns the cached `inference.onnx` path if already present on disk.
    pub fn cached_path(&self) -> Option<PathBuf> {
        // Support both hf-hub's `models--<org>--<repo>/snapshots/<rev>/inference.onnx` layout and
        // a direct `<cache_dir>/pp-doclayoutv3/inference.onnx` file (handy for offline/test setups).
        let direct = self.cache_dir.join("pp-doclayoutv3").join(MODEL_FILE);
        if direct.is_file() {
            return Some(direct);
        }
        let snapshots = self.cache_dir.join("models--PaddlePaddle--PP-DocLayoutV3_onnx").join("snapshots");
        let entries = std::fs::read_dir(snapshots).ok()?;
        for entry in entries.flatten() {
            let candidate = entry.path().join(MODEL_FILE);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    pub fn is_downloaded(&self) -> bool {
        self.cached_path().is_some()
    }

    fn ensure_model_path(&self) -> Result<PathBuf, String> {
        if let Some(p) = self.cached_path() {
            return Ok(p);
        }
        if !self.download {
            return Err(msg!("pdf.modelNotDownloaded"));
        }
        std::fs::create_dir_all(&self.cache_dir).map_err(|e| msg!("pdf.modelDownloadFailed", error = e.to_string()))?;
        let api = ApiBuilder::new()
            .with_cache_dir(self.cache_dir.clone())
            .with_progress(false)
            .build()
            .map_err(|e| msg!("pdf.modelDownloadFailed", error = e.to_string()))?;
        api.model(MODEL_REPO.to_string()).get(MODEL_FILE).map_err(|e| msg!("pdf.modelDownloadFailed", error = e.to_string()))
    }

    /// Ensures the ONNX model file is cached and the inference session is initialized.
    pub fn prepare(&self) -> Result<(), String> {
        let mut guard = self.session.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_session(&mut guard).map(|_| ())
    }

    fn ensure_session<'a>(&self, guard: &'a mut Option<Session>) -> Result<&'a mut Session, String> {
        if guard.is_none() {
            // Keep first-use download under the session mutex so concurrent callers do not race hf-hub's lockfile.
            let model_path = self.ensure_model_path()?;
            let sess = Session::builder()
                .map_err(|e| format!("creating ONNX session builder: {e}"))?
                .with_optimization_level(GraphOptimizationLevel::Level3)
                .map_err(|e| format!("configuring ONNX optimization: {e}"))?
                .with_inter_threads(1)
                .map_err(|e| format!("configuring ONNX threads: {e}"))?
                .commit_from_file(&model_path)
                .map_err(|e| format!("loading layout model {}: {e}", model_path.display()))?;
            *guard = Some(sess);
        }
        Ok(guard.as_mut().expect("session initialized above"))
    }

    /// Runs `PP-DocLayoutV3` on a rendered page image and returns detected layout regions in reading
    /// order, scaled into upright display PDF points (`page_w_pt`, `page_h_pt`).
    pub fn detect(&self, img: &RgbImage, page_w_pt: f64, page_h_pt: f64) -> Result<Vec<LayoutRegion>, String> {
        self.detect_with_threshold(img, page_w_pt, page_h_pt, DEFAULT_SCORE_THRESHOLD)
    }

    pub fn detect_with_threshold(&self, img: &RgbImage, page_w_pt: f64, page_h_pt: f64, score_thresh: f32) -> Result<Vec<LayoutRegion>, String> {
        let mut guard = self.session.lock().unwrap_or_else(|e| e.into_inner());
        let sess = self.ensure_session(&mut guard)?;

        let nchw = preprocess_rgb_800(img);
        let im_shape = vec![INPUT_SIZE as f32, INPUT_SIZE as f32];
        let scale_factor = vec![INPUT_SIZE as f32 / img.height.max(1) as f32, INPUT_SIZE as f32 / img.width.max(1) as f32];

        let img_t = Tensor::from_array(([1usize, 3, INPUT_SIZE, INPUT_SIZE], nchw)).map_err(|e| format!("image tensor: {e}"))?;
        let shape_t = Tensor::from_array(([1usize, 2], im_shape)).map_err(|e| format!("im_shape tensor: {e}"))?;
        let scale_t = Tensor::from_array(([1usize, 2], scale_factor)).map_err(|e| format!("scale_factor tensor: {e}"))?;

        let outputs =
            sess.run(ort::inputs!["image" => img_t, "im_shape" => shape_t, "scale_factor" => scale_t]).map_err(|e| format!("running layout model: {e}"))?;
        let first = outputs.values().next().ok_or_else(|| "layout model returned no outputs".to_string())?;
        let (_out_shape, raw_det) = first.try_extract_tensor::<f32>().map_err(|e| format!("reading layout detections: {e}"))?;

        Ok(decode_outputs(raw_det, img.width as f32, img.height as f32, page_w_pt, page_h_pt, score_thresh))
    }
}

/// Bilinearly resizes an RGB8 image to `800 x 800` (`keep_ratio: false`) and converts to NCHW `f32`
/// scaled to `[0.0, 1.0]`, matching `PP-DocLayoutV3_onnx/inference.yml`.
pub fn preprocess_rgb_800(img: &RgbImage) -> Vec<f32> {
    let dst = INPUT_SIZE;
    let plane = dst * dst;
    let mut out = vec![0.0f32; 3 * plane];
    let sw = img.width as usize;
    let sh = img.height as usize;
    let Some(expected_len) = sw.checked_mul(sh).and_then(|n| n.checked_mul(3)) else {
        return out;
    };
    if sw == 0 || sh == 0 || img.pixels.len() < expected_len {
        return out;
    }

    let scale_x = sw as f32 / dst as f32;
    let scale_y = sh as f32 / dst as f32;
    let inv255 = 1.0f32 / 255.0;

    for dy in 0..dst {
        let sy = ((dy as f32 + 0.5) * scale_y - 0.5).clamp(0.0, (sh - 1) as f32);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(sh - 1);
        let wy = sy - y0 as f32;
        let row0 = y0 * sw * 3;
        let row1 = y1 * sw * 3;
        let dst_row = dy * dst;

        for dx in 0..dst {
            let sx = ((dx as f32 + 0.5) * scale_x - 0.5).clamp(0.0, (sw - 1) as f32);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let wx = sx - x0 as f32;

            let i00 = row0 + x0 * 3;
            let i01 = row0 + x1 * 3;
            let i10 = row1 + x0 * 3;
            let i11 = row1 + x1 * 3;

            let w00 = (1.0 - wx) * (1.0 - wy);
            let w01 = wx * (1.0 - wy);
            let w10 = (1.0 - wx) * wy;
            let w11 = wx * wy;

            let pos = dst_row + dx;
            for c in 0..3 {
                let v = f32::from(img.pixels[i00 + c]) * w00
                    + f32::from(img.pixels[i01 + c]) * w01
                    + f32::from(img.pixels[i10 + c]) * w10
                    + f32::from(img.pixels[i11 + c]) * w11;
                out[c * plane + pos] = v * inv255;
            }
        }
    }
    out
}

#[derive(Clone, Copy)]
struct RawDet {
    class: LayoutClass,
    score: f32,
    box_px: [f32; 4],
    order: f32,
}

/// Decodes `PP-DocLayoutV3_onnx`'s `fetch_name_0` tensor (`[N, 7]`: `[cls, score, x1, y1, x2, y2, order]`),
/// applies class-aware NMS, drops page-sized background images, sorts by native reading order, and
/// converts pixel coordinates to upright display PDF points.
pub fn decode_outputs(raw_det: &[f32], page_w_px: f32, page_h_px: f32, page_w_pt: f64, page_h_pt: f64, score_thresh: f32) -> Vec<LayoutRegion> {
    if !page_w_px.is_finite()
        || !page_h_px.is_finite()
        || !page_w_pt.is_finite()
        || !page_h_pt.is_finite()
        || page_w_px <= 0.0
        || page_h_px <= 0.0
        || page_w_pt <= 0.0
        || page_h_pt <= 0.0
    {
        return Vec::new();
    }

    let mut dets: Vec<RawDet> = raw_det
        .as_chunks::<7>()
        .0
        .iter()
        .filter_map(|row| {
            let score = row[1];
            if !row[0].is_finite() || !score.is_finite() || score < score_thresh || !row[2..6].iter().all(|v| v.is_finite()) {
                return None;
            }
            let cls = LayoutClass::from_id(row[0].round() as i32)?;
            let x1 = row[2].clamp(0.0, page_w_px);
            let y1 = row[3].clamp(0.0, page_h_px);
            let x2 = row[4].clamp(0.0, page_w_px);
            let y2 = row[5].clamp(0.0, page_h_px);
            if x2 <= x1 || y2 <= y1 {
                return None;
            }
            let order = if row[6].is_finite() {
                row[6]
            } else {
                f32::MAX
            };
            Some(RawDet { class: cls, score, box_px: [x1, y1, x2, y2], order })
        })
        .collect();

    // Sort descending by confidence before NMS.
    dets.sort_by(|a, b| b.score.total_cmp(&a.score));

    let mut kept: Vec<RawDet> = Vec::with_capacity(dets.len());
    for cand in dets {
        let suppressed = kept.iter().any(|prev| {
            let thr = if prev.class == cand.class {
                NMS_SAME_CLASS_IOU
            } else {
                NMS_DIFF_CLASS_IOU
            };
            box_iou(prev.box_px, cand.box_px) > thr
        });
        if !suppressed {
            kept.push(cand);
        }
    }

    // Official PaddleX full-page background image filter: drop `Image` covering >82% (landscape) or
    // >93% (portrait) when other regions exist.
    if kept.len() > 1 {
        let thr = if page_w_px > page_h_px {
            0.82
        } else {
            0.93
        };
        let page_area = page_w_px * page_h_px;
        let is_bg = |d: &RawDet| d.class == LayoutClass::Image && box_area(d.box_px) > thr * page_area;
        if !kept.iter().all(is_bg) {
            kept.retain(|d| !is_bg(d));
        }
    }

    kept.sort_by(|a, b| a.order.total_cmp(&b.order));

    let sx = page_w_pt / f64::from(page_w_px);
    let sy = page_h_pt / f64::from(page_h_px);
    kept.into_iter()
        .enumerate()
        .map(|(i, d)| LayoutRegion {
            class: d.class,
            score: d.score,
            bbox: [f64::from(d.box_px[0]) * sx, f64::from(d.box_px[1]) * sy, f64::from(d.box_px[2]) * sx, f64::from(d.box_px[3]) * sy],
            read_index: i + 1,
        })
        .collect()
}

fn box_area(b: [f32; 4]) -> f32 {
    (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0)
}

fn box_iou(a: [f32; 4], b: [f32; 4]) -> f32 {
    let x1 = a[0].max(b[0]);
    let y1 = a[1].max(b[1]);
    let x2 = a[2].min(b[2]);
    let y2 = a[3].min(b[3]);
    let inter = (x2 - x1).max(0.0) * (y2 - y1).max(0.0);
    let denom = box_area(a) + box_area(b) - inter;
    if denom <= 0.0 {
        0.0
    } else {
        inter / denom
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_25_layout_classes_roundtrip() {
        for id in 0..25 {
            let cls = LayoutClass::from_id(id).expect("valid class id");
            assert_eq!(cls as i32, id);
        }
        assert_eq!(LayoutClass::from_id(-1), None);
        assert_eq!(LayoutClass::from_id(25), None);
        assert!(LayoutClass::Image.is_figure());
        assert!(LayoutClass::Chart.is_figure());
        assert!(!LayoutClass::Table.is_figure());
        assert!(LayoutClass::Header.is_running_chrome());
        assert!(LayoutClass::Number.is_running_chrome());
        assert!(!LayoutClass::Text.is_running_chrome());
    }

    #[test]
    fn preprocess_rgb_800_preserves_spatial_quadrants_nchw_and_short_buffer_guard() {
        // 2x2 asymmetric colors: TL=red, TR=green, BL=blue, BR=white.
        let img = RgbImage { width: 2, height: 2, pixels: vec![255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255] };
        let nchw = preprocess_rgb_800(&img);
        assert_eq!(nchw.len(), 3 * 800 * 800);
        let plane = 800 * 800;
        let pixel = |x: usize, y: usize| (nchw[y * 800 + x], nchw[plane + y * 800 + x], nchw[2 * plane + y * 800 + x]);
        // Top-left (0, 0) -> pure red (1, 0, 0)
        assert_eq!(pixel(0, 0), (1.0, 0.0, 0.0));
        // Top-right (799, 0) -> pure green (0, 1, 0) (fails if XY-transposed!)
        assert_eq!(pixel(799, 0), (0.0, 1.0, 0.0));
        // Bottom-left (0, 799) -> pure blue (0, 0, 1) (fails if XY-transposed or flipped!)
        assert_eq!(pixel(0, 799), (0.0, 0.0, 1.0));
        // Bottom-right (799, 799) -> white (1, 1, 1)
        assert_eq!(pixel(799, 799), (1.0, 1.0, 1.0));
        // Short buffer and zero-dimension images return zeroed tensor safely without panicking.
        let bad = RgbImage { width: 4, height: 4, pixels: vec![1; 3] };
        assert!(preprocess_rgb_800(&bad).iter().all(|&v| v == 0.0));
        let zero = RgbImage { width: 0, height: 10, pixels: Vec::new() };
        assert!(preprocess_rgb_800(&zero).iter().all(|&v| v == 0.0));
    }

    #[test]
    fn decode_outputs_filters_nms_drops_bg_and_sorts_by_reading_order() {
        // Two overlapping images (same class, IoU > 0.6 -> keep higher score), one background image,
        // two vertical_text regions with reading order 2 then 1, and one low-score detection.
        #[rustfmt::skip]
        let raw: Vec<f32> = vec![
            // cls, score, x1,    y1,    x2,    y2,    order
            14.0,  0.95,  0.0,   0.0,   990.0, 1390.0, 0.0, // full-page background image (>93%) -> dropped
            14.0,  0.80,  100.0, 100.0, 400.0, 300.0,  3.0, // image (lower score duplicate)
            14.0,  0.92,  102.0, 102.0, 398.0, 298.0,  3.0, // image (higher score wins NMS)
            23.0,  0.90,  100.0, 400.0, 300.0, 900.0,  2.0, // vertical_text #2
            23.0,  0.94,  500.0, 400.0, 700.0, 900.0,  1.0, // vertical_text #1 (comes first!)
            22.0,  0.30,  100.0, 950.0, 700.0, 1050.0, 4.0, // below threshold -> dropped
        ];
        let regions = decode_outputs(&raw, 1000.0, 1400.0, 500.0, 700.0, 0.5);
        assert_eq!(regions.len(), 3);
        assert_eq!(regions[0].class, LayoutClass::VerticalText);
        assert_eq!(regions[0].read_index, 1);
        assert!((regions[0].bbox[0] - 250.0).abs() < 1e-6);
        assert_eq!(regions[1].class, LayoutClass::VerticalText);
        assert_eq!(regions[1].read_index, 2);
        assert_eq!(regions[2].class, LayoutClass::Image);
        assert_eq!(regions[2].read_index, 3);
        assert!((regions[2].score - 0.92).abs() < 1e-6);
    }

    #[test]
    fn decode_outputs_rejects_nan_and_non_finite_values() {
        #[rustfmt::skip]
        let raw: Vec<f32> = vec![
            f32::NAN, 0.95, 10.0,  10.0,  100.0, 100.0, 1.0, // NaN class must not become Abstract(0)
            22.0, f32::NAN, 200.0, 200.0, 300.0, 300.0, 2.0, // NaN score (non-overlapping with valid row!)
            22.0, 0.95, f32::NAN, 10.0,  100.0, 100.0, 3.0, // NaN coord
            22.0, 0.95, 10.0,  10.0, f32::INFINITY, 100.0, 4.0, // Inf coord
            22.0, 0.95, 10.0,  10.0,  100.0, 100.0, 5.0,     // valid
        ];
        let regions = decode_outputs(&raw, 1000.0, 1000.0, 500.0, 500.0, 0.5);
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].class, LayoutClass::Text);
        assert!(regions[0].score.is_finite() && (regions[0].score - 0.95).abs() < 1e-6);
        assert!(regions[0].bbox.iter().all(|v| v.is_finite()));

        assert!(decode_outputs(&raw, f32::NAN, 1000.0, 500.0, 500.0, 0.5).is_empty());
        assert!(decode_outputs(&raw, 1000.0, f32::NAN, 500.0, 500.0, 0.5).is_empty());
        assert!(decode_outputs(&raw, 1000.0, 1000.0, f64::NAN, 500.0, 0.5).is_empty());
        assert!(decode_outputs(&raw, 1000.0, 1000.0, 500.0, f64::NAN, 0.5).is_empty());
        assert!(decode_outputs(&raw, 0.0, 1000.0, 500.0, 500.0, 0.5).is_empty());
        assert!(decode_outputs(&raw, 1000.0, -1.0, 500.0, 500.0, 0.5).is_empty());
        assert!(decode_outputs(&raw, 1000.0, 1000.0, 0.0, 500.0, 0.5).is_empty());
        assert!(decode_outputs(&raw, 1000.0, 1000.0, 500.0, -1.0, 0.5).is_empty());
    }

    #[test]
    fn decode_outputs_enforces_nms_boundaries_landscape_bg_and_sole_bg_protection() {
        // 1. Landscape page (1400x1000): 85% bg image exceeds 0.82 threshold -> dropped when text exists.
        #[rustfmt::skip]
        let landscape: Vec<f32> = vec![
            14.0, 0.95, 0.0, 0.0, 1400.0, 850.0, 1.0, // 85% > 82% landscape bg -> dropped
            22.0, 0.90, 100.0, 100.0, 400.0, 200.0, 2.0,
        ];
        let r = decode_outputs(&landscape, 1400.0, 1000.0, 700.0, 500.0, 0.5);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].class, LayoutClass::Text);

        // 2. Sole full-page image must NOT be dropped when no other region exists.
        let sole_bg: Vec<f32> = vec![14.0, 0.95, 0.0, 0.0, 990.0, 1390.0, 1.0];
        let r = decode_outputs(&sole_bg, 1000.0, 1400.0, 500.0, 700.0, 0.5);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].class, LayoutClass::Image);

        // 3. Same-class NMS boundary (0.6): IoU = 0.65 suppressed, IoU = 0.50 kept.
        // Box A [0,0,100,100] (area 10000); Box B [21,0,121,100] -> inter 7900, union 12100, IoU = 0.653 > 0.6 -> suppressed.
        // Box C [34,0,134,100] -> inter 6600, union 13400, IoU = 0.493 <= 0.6 -> kept.
        #[rustfmt::skip]
        let same_cls: Vec<f32> = vec![
            22.0, 0.95, 0.0, 0.0, 100.0, 100.0, 1.0,
            22.0, 0.85, 21.0, 0.0, 121.0, 100.0, 2.0,
            22.0, 0.80, 34.0, 0.0, 134.0, 100.0, 3.0,
        ];
        let r = decode_outputs(&same_cls, 1000.0, 1000.0, 500.0, 500.0, 0.5);
        assert_eq!(r.len(), 2, "expected A and C only: {r:?}");
        assert!((r[0].score - 0.95).abs() < 1e-6);
        assert!((r[1].score - 0.80).abs() < 1e-6);

        // 4. Different-class NMS boundary (0.98): IoU = 0.70 kept, IoU = 0.99 suppressed.
        #[rustfmt::skip]
        let diff_cls: Vec<f32> = vec![
            14.0, 0.95, 0.0, 0.0, 100.0, 100.0, 1.0, // Image
            7.0,  0.90, 0.0, 0.0, 100.0, 70.0,  2.0, // FigureTitle (IoU 0.70 <= 0.98 -> kept)
            21.0, 0.85, 0.0, 0.0, 100.0, 99.5,  3.0, // Table (IoU 0.995 > 0.98 -> suppressed)
        ];
        let r = decode_outputs(&diff_cls, 1000.0, 1000.0, 500.0, 500.0, 0.5);
        assert_eq!(r.len(), 2, "expected Image + FigureTitle only: {r:?}");
        assert_eq!(r[0].class, LayoutClass::Image);
        assert_eq!(r[1].class, LayoutClass::FigureTitle);
    }

    #[test]
    fn offline_model_reports_missing_code_and_detects_cached_layouts() {
        let dir = std::env::temp_dir().join(format!("lattice-layout-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let model = LayoutModel::offline(dir.clone());
        assert!(!model.is_downloaded());
        let img = RgbImage { width: 10, height: 10, pixels: vec![255; 300] };
        assert_eq!(model.detect(&img, 100.0, 100.0), Err(msg!("pdf.modelNotDownloaded")));
        assert!(!dir.exists(), "offline mode must not create cache directory");

        // hf-hub snapshot layout is discovered.
        let hf_file = dir.join("models--PaddlePaddle--PP-DocLayoutV3_onnx").join("snapshots").join("rev1").join(MODEL_FILE);
        std::fs::create_dir_all(hf_file.parent().expect("parent")).expect("mkdir");
        std::fs::write(&hf_file, b"onnx").expect("write");
        assert!(model.is_downloaded());
        assert_eq!(model.cached_path(), Some(hf_file));

        // Direct pp-doclayoutv3 layout takes precedence when present.
        let direct = dir.join("pp-doclayoutv3").join(MODEL_FILE);
        std::fs::create_dir_all(direct.parent().expect("parent")).expect("mkdir");
        std::fs::write(&direct, b"onnx").expect("write");
        assert_eq!(model.cached_path(), Some(direct));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
