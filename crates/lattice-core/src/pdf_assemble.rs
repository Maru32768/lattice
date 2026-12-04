//! Single-pass PDF document assembly from PDFium page extraction (`PageData`) and
//! `PP-DocLayoutV3` layout boxes (`LayoutRegion`).
//!
//! Produces `ArticleIr` (Reader mode), `Vec<Region>` (Page view overlay), and `Vec<FigureSpec>`
//! (display-space figure boxes encoded as `pdf-figure:v2:` URLs) together in one pass so figures,
//! prose, tables, math runs, and Page view coordinates never drift apart.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::extract::{collapse, raisable, raised};
use crate::ir::{ArticleIr, ArticleMeta, Block, BlockAttrs, BlockKind};
use crate::markdown::joins_without_space;
use crate::msg;
use crate::pdf::{Region, Script, TextRun};
use crate::pdf_engine::{PageData, PageGlyph, PageRule, PdfMetadata};
use crate::pdf_layout::{LayoutClass, LayoutRegion};

/// Prefix shared by v2 region-cropped PDF figure URLs (`pdf-figure:v2:<hash16>/p<page>/<x0>-<y0>-<x1>-<y1>`).
pub const FIGURE_V2_PREFIX: &str = "pdf-figure:v2:";

/// Padding (in PDF points) added around detected figure boxes before clamping against page bounds
/// and adjacent non-figure regions, so edge labels and strokes are not clipped.
const FIGURE_PAD_PT: f64 = 4.0;
/// Maximum outward expansion (in PDF points) when snapping a stray edge label into a figure box.
const FIGURE_EDGE_SNAP_PT: f64 = 8.0;
/// Minimum figure dimensions (in PDF points) to reject tiny specks/icons.
const MIN_FIGURE_WIDTH_PT: f64 = 20.0;
const MIN_FIGURE_HEIGHT_PT: f64 = 16.0;
/// Margin kept clear at page edges when computing Page view `room_up` / `room_down`.
const PAGE_EDGE_RATIO: f64 = 0.05;

// Internal marker codepoints for `TextRun` spans through cross-piece sentence splitting (Unicode noncharacters).
const MARK_SUP: char = '\u{fdd0}';
const MARK_SUB: char = '\u{fdd1}';
const MARK_SCRIPT_END: char = '\u{fdd2}';
const MARK_MATH: char = '\u{fdd3}';
const MARK_MATH_END: char = '\u{fdd4}';
const MARK_ITALIC: char = '\u{fdd5}';
const MARK_ITALIC_END: char = '\u{fdd6}';

/// One cropped figure region referenced by a `BlockKind::Image` block's `src`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FigureSpec {
    pub src: String,
    pub page: usize,
    /// `[x0, y0, x1, y1]` in upright display PDF points (top-left origin).
    pub bbox: [f64; 4],
}

/// Complete single-pass output from PDFium page extraction + `PP-DocLayoutV3` detections.
#[derive(Debug, Serialize, Deserialize)]
pub struct AssembledPdf {
    pub ir: ArticleIr,
    pub regions: Vec<Region>,
    pub figures: Vec<FigureSpec>,
}

/// Encodes a display-space figure rectangle into a deterministic `pdf-figure:v2:` URL.
/// Coordinates are stored in tenths of a PDF point (`0.1 pt`), avoiding float-formatting drift.
pub fn encode_figure_src(pdf_hash_prefix: &str, page: usize, bbox: [f64; 4]) -> String {
    let q = |v: f64| (v.max(0.0) * 10.0).round() as u32;
    format!("{FIGURE_V2_PREFIX}{pdf_hash_prefix}/p{page}/{}-{}-{}-{}", q(bbox[0]), q(bbox[1]), q(bbox[2]), q(bbox[3]))
}

/// Parses a `pdf-figure:v2:` URL belonging to `expected_hash_prefix` back into `(page, bbox_tl)`.
pub fn parse_figure_src(src: &str, expected_hash_prefix: &str) -> Option<(usize, [f64; 4])> {
    let rest = src.strip_prefix(FIGURE_V2_PREFIX)?;
    let (hash, tail) = rest.split_once('/')?;
    if hash.is_empty() || hash != expected_hash_prefix {
        return None;
    }
    let (page_part, box_part) = tail.split_once('/')?;
    let page: usize = page_part.strip_prefix('p')?.parse().ok()?;
    let mut nums = box_part.split('-');
    let x0: u32 = nums.next()?.parse().ok()?;
    let y0: u32 = nums.next()?.parse().ok()?;
    let x1: u32 = nums.next()?.parse().ok()?;
    let y1: u32 = nums.next()?.parse().ok()?;
    if nums.next().is_some() || x1 <= x0 || y1 <= y0 {
        return None;
    }
    Some((page, [f64::from(x0) / 10.0, f64::from(y0) / 10.0, f64::from(x1) / 10.0, f64::from(y1) / 10.0]))
}

#[derive(Debug, Clone)]
struct TextLine {
    text: String,
    marked: String,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    size: f64,
    monospace: bool,
}

#[derive(Debug, Clone)]
struct RegionPiece {
    page_idx: usize,
    bbox: [f64; 4],
    lines: Vec<TextLine>,
    size: f64,
    vertical: bool,
}

#[derive(Debug, Clone)]
enum DraftBlock {
    Prose { kind: BlockKind, level: Option<u8>, pieces: Vec<RegionPiece>, is_display_formula: bool },
    Code { text: String },
    Table { rows: Vec<Vec<String>> },
    Image { spec: FigureSpec },
}

/// Assembles `ArticleIr`, Page view `Region`s, and `FigureSpec`s from extracted pages and layout boxes.
pub fn assemble(
    pages: &[PageData],
    layouts: &[Vec<LayoutRegion>],
    meta: &PdfMetadata,
    fallback_title: Option<&str>,
    pdf_hash_prefix: &str,
) -> Result<AssembledPdf, String> {
    let mut drafts: Vec<DraftBlock> = Vec::new();
    let mut doc_title_candidate: Option<String> = None;
    let mut page_obstacles: Vec<Vec<[f64; 4]>> = vec![Vec::new(); pages.len()];

    for (page_idx, page) in pages.iter().enumerate() {
        let regions = layouts.get(page_idx).map(Vec::as_slice).unwrap_or(&[]);
        let page_out = assemble_page(page_idx, page, regions, pdf_hash_prefix);
        page_obstacles[page_idx] = page_out.obstacles;
        if page_idx == 0 && doc_title_candidate.is_none() {
            doc_title_candidate = page_out.doc_title;
        }
        drafts.extend(page_out.drafts);
    }

    let vocab = build_hyphen_vocabulary(&drafts);
    let merged = merge_split_paragraphs(drafts);

    let mut blocks: Vec<Block> = Vec::with_capacity(merged.len());
    let mut figures: Vec<FigureSpec> = Vec::new();
    let mut regions: Vec<Region> = Vec::new();
    let mut region_display: Vec<(usize, [f64; 4])> = Vec::new();

    for draft in merged {
        let block_idx = blocks.len();
        match draft {
            DraftBlock::Image { spec } => {
                let src = spec.src.clone();
                figures.push(spec);
                blocks.push(Block {
                    kind: BlockKind::Image,
                    text: String::new(),
                    inlines: Vec::new(),
                    attrs: BlockAttrs { src: Some(src), ..Default::default() },
                });
            }
            DraftBlock::Code { text } => {
                if !text.trim().is_empty() {
                    blocks.push(Block { kind: BlockKind::Code, text, inlines: Vec::new(), attrs: BlockAttrs::default() });
                }
            }
            DraftBlock::Table { rows } => {
                if !rows.is_empty() {
                    blocks.push(Block::table(rows));
                }
            }
            DraftBlock::Prose { kind, level, pieces, is_display_formula } => {
                let text = join_pieces_for_reader(&pieces, &vocab);
                let text = collapse(&text).replace('\u{00ad}', "-").trim().to_string();
                if text.is_empty() {
                    continue;
                }
                let (final_kind, final_text, ordered) = normalize_list_item(kind, text);
                let stripped_bullet = final_kind == BlockKind::ListItem;
                let mut attrs = BlockAttrs::default();
                if final_kind == BlockKind::Heading {
                    attrs.level = level.or(Some(2));
                }
                if final_kind == BlockKind::ListItem {
                    attrs.ordered = ordered;
                }
                blocks.push(Block { kind: final_kind.clone(), text: final_text, inlines: Vec::new(), attrs });

                // Emit Page view regions for upright translatable prose blocks (skip display formulas and vertical pages).
                let is_translatable =
                    !is_display_formula && matches!(final_kind, BlockKind::Heading | BlockKind::Paragraph | BlockKind::ListItem | BlockKind::Caption);
                if is_translatable {
                    let mut piece_texts = split_piece_texts(&pieces, &vocab);
                    if stripped_bullet && let Some(first) = piece_texts.first_mut() {
                        *first = strip_leading_bullet_marked(first);
                    }
                    for (piece, ptext) in pieces.iter().zip(piece_texts) {
                        if piece.vertical {
                            continue;
                        }
                        let Some(page) = pages.get(piece.page_idx) else {
                            continue;
                        };
                        if let Some(region) = build_region(page, piece, &ptext, level.filter(|_| final_kind == BlockKind::Heading), block_idx) {
                            regions.push(region);
                            region_display.push((piece.page_idx, piece.bbox));
                        }
                    }
                }
            }
        }
    }

    if !blocks.iter().any(|b| b.kind != BlockKind::Image) {
        return Err(msg!("pdf.noText"));
    }

    compute_region_room(&mut regions, &region_display, pages, &page_obstacles);

    let first_prose =
        blocks.iter().find(|b| b.kind != BlockKind::Image && !b.text.trim().is_empty()).map(|b| collapse(&b.text).chars().take(80).collect::<String>());
    let non_empty = |s: &str| {
        let t = collapse(s).trim().to_string();
        (!t.is_empty()).then_some(t)
    };
    let title = doc_title_candidate
        .filter(|t| !t.trim().is_empty())
        .or_else(|| meta.title.as_deref().and_then(non_empty).filter(|t| reads_like_title(t)))
        .or_else(|| fallback_title.and_then(non_empty))
        .or(first_prose);
    let author = meta.author.as_deref().and_then(non_empty).filter(|a| a.contains(' ') || !a.is_ascii());

    Ok(AssembledPdf {
        ir: ArticleIr { meta: ArticleMeta { title, author, published_at: meta.created.clone(), ..Default::default() }, blocks },
        regions,
        figures,
    })
}

struct PageAssembly {
    drafts: Vec<DraftBlock>,
    doc_title: Option<String>,
    /// Display-space bounding boxes of non-region obstacles on this page (figures, tables, code, display formulas, chrome).
    obstacles: Vec<[f64; 4]>,
}

#[derive(Debug, Clone)]
enum PageItemKind {
    Figure,
    Layout(LayoutClass),
}

#[derive(Debug, Clone)]
struct PageItem {
    kind: PageItemKind,
    bbox: [f64; 4],
    read_index: usize,
}

fn assemble_page(page_idx: usize, page: &PageData, raw_regions: &[LayoutRegion], pdf_hash_prefix: &str) -> PageAssembly {
    let page_w = if page.width.is_finite() {
        page.width.max(1.0)
    } else {
        1.0
    };
    let page_h = if page.height.is_finite() {
        page.height.max(1.0)
    } else {
        1.0
    };
    let is_valid_glyph = |g: &&PageGlyph| {
        !g.ch.is_control()
            && g.x0.is_finite()
            && g.y0.is_finite()
            && g.x1.is_finite()
            && g.y1.is_finite()
            && g.cell_x0.is_finite()
            && g.cell_x1.is_finite()
            && g.baseline_y.is_finite()
            && g.font_size.is_finite()
    };
    let mut visible_glyphs: Vec<&PageGlyph> = page.glyphs.iter().filter(|g| !g.is_invisible && is_valid_glyph(g)).collect();
    // Searchable OCR scans render their entire text layer invisibly (`3 Tr`) over a scanned page image.
    // Fall back to invisible glyphs only when the page has no visible non-whitespace text at all.
    if !visible_glyphs.iter().any(|g| !g.ch.is_whitespace()) {
        visible_glyphs = page.glyphs.iter().filter(is_valid_glyph).collect();
    }

    // Fallback: if no layout boxes were supplied (e.g. blank detector or synthetic page), treat whole page as Text.
    let synthetic;
    let regions: &[LayoutRegion] = if raw_regions.is_empty() && !visible_glyphs.is_empty() {
        synthetic = vec![LayoutRegion { class: LayoutClass::Text, score: 1.0, bbox: [0.0, 0.0, page_w, page_h], read_index: 1 }];
        &synthetic
    } else {
        raw_regions
    };

    let chrome_boxes: Vec<[f64; 4]> = regions.iter().filter(|r| r.class.is_running_chrome()).map(|r| r.bbox).collect();
    let inline_formula_boxes: Vec<[f64; 4]> = regions.iter().filter(|r| r.class == LayoutClass::InlineFormula).map(|r| r.bbox).collect();
    let non_figure_regions: Vec<&LayoutRegion> =
        regions.iter().filter(|r| !r.class.is_running_chrome() && !r.class.is_figure() && r.class != LayoutClass::InlineFormula).collect();

    // Step 1: Collect, merge, verify, and pad figure regions (also absorbing adjacent bare sub-figure markers like `(a)`..`(f)`).
    let (figure_items, active_non_figure_regions) = resolve_page_figures(page, regions, &visible_glyphs, &non_figure_regions, &chrome_boxes);
    let figure_boxes: Vec<[f64; 4]> = figure_items.iter().map(|f| f.bbox).collect();

    // Step 2: Keep any `InlineFormula` that is NOT contained in another non-figure text region as standalone.
    let mut active_items: Vec<PageItem> = Vec::new();
    for fig in &figure_items {
        active_items.push(fig.clone());
    }
    for r in &active_non_figure_regions {
        active_items.push(PageItem { kind: PageItemKind::Layout(r.class), bbox: clamp_box(r.bbox, page.width, page.height), read_index: r.read_index });
    }
    for r in regions.iter().filter(|r| r.class == LayoutClass::InlineFormula) {
        let enclosed = active_non_figure_regions.iter().any(|outer| containment_ratio(r.bbox, outer.bbox) > 0.5);
        if !enclosed {
            active_items.push(PageItem {
                kind: PageItemKind::Layout(LayoutClass::DisplayFormula),
                bbox: clamp_box(r.bbox, page.width, page.height),
                read_index: r.read_index,
            });
        }
    }

    // Downgraded figure candidates (text-only decorative headers like "第1章") are preserved as text unless already covered.
    for r in regions.iter().filter(|r| r.class.is_figure()) {
        let covered_by_fig = figure_boxes.iter().any(|fb| box_iou_f64(r.bbox, *fb) > 0.2 || containment_ratio(r.bbox, *fb) > 0.5);
        let covered_by_text = active_non_figure_regions.iter().any(|nr| containment_ratio(r.bbox, nr.bbox) > 0.5);
        if !covered_by_fig && !covered_by_text && has_glyphs_inside(&visible_glyphs, r.bbox) {
            active_items.push(PageItem {
                kind: PageItemKind::Layout(LayoutClass::Text),
                bbox: clamp_box(r.bbox, page.width, page.height),
                read_index: r.read_index,
            });
        }
    }

    // Sort active items in PP-DocLayoutV3's native reading order (tie-break by y0 then x0).
    active_items.sort_by(|a, b| a.read_index.cmp(&b.read_index).then_with(|| a.bbox[1].total_cmp(&b.bbox[1])).then_with(|| a.bbox[0].total_cmp(&b.bbox[0])));

    // Step 3: Assign each visible glyph to at most one non-figure item, suppressing glyphs inside accepted figures.
    let mut item_glyphs: Vec<Vec<&PageGlyph>> = vec![Vec::new(); active_items.len()];
    let mut orphan_glyphs: Vec<&PageGlyph> = Vec::new();
    for g in &visible_glyphs {
        let cx = 0.5 * (g.x0 + g.x1);
        let cy = 0.5 * (g.y0 + g.y1);

        // Captions (`FigureTitle`) slightly overlapping a figure edge must NEVER be swallowed by the figure.
        let in_caption = active_items
            .iter()
            .enumerate()
            .filter(|(_, it)| matches!(it.kind, PageItemKind::Layout(LayoutClass::FigureTitle)))
            .find(|(_, it)| point_in_box(cx, cy, expand_box(it.bbox, 2.0, page.width, page.height)));
        if let Some((idx, _)) = in_caption {
            item_glyphs[idx].push(g);
            continue;
        }

        // Suppress glyphs inside accepted figure boxes (figure labels stay in the cropped figure image).
        if figure_boxes.iter().any(|fb| point_in_box(cx, cy, *fb)) {
            continue;
        }

        // Drop glyphs inside running chrome boxes.
        if chrome_boxes.iter().any(|cb| point_in_box(cx, cy, expand_box(*cb, 2.0, page.width, page.height))) {
            continue;
        }

        // Pick the smallest (most specific) non-figure region containing the glyph center.
        let mut best: Option<(usize, f64)> = None;
        for (idx, it) in active_items.iter().enumerate() {
            if matches!(it.kind, PageItemKind::Figure) {
                continue;
            }
            if point_in_box(cx, cy, expand_box(it.bbox, 2.0, page.width, page.height)) {
                let area = box_area_f64(it.bbox);
                if best.is_none_or(|(_, best_area)| area < best_area) {
                    best = Some((idx, area));
                }
            }
        }
        match best {
            Some((idx, _)) => item_glyphs[idx].push(g),
            None => orphan_glyphs.push(g),
        }
    }

    // Rescue coherent orphan prose glyphs that fell outside all detected boxes (avoiding figure/chrome fringes).
    let mut combined: Vec<(PageItem, Vec<&PageGlyph>)> = active_items.into_iter().zip(item_glyphs).collect();
    if let Some((bbox, gs)) = rescue_orphan_glyphs(page, &orphan_glyphs, &figure_boxes, &chrome_boxes) {
        let max_order = combined.iter().map(|(it, _)| it.read_index).max().unwrap_or(0);
        let insert_order = combined.iter().find(|(it, _)| it.bbox[1] > bbox[1]).map_or(max_order + 1, |(it, _)| it.read_index);
        combined.push((PageItem { kind: PageItemKind::Layout(LayoutClass::Text), bbox, read_index: insert_order }, gs));
        combined.sort_by(|a, b| {
            a.0.read_index.cmp(&b.0.read_index).then_with(|| a.0.bbox[1].total_cmp(&b.0.bbox[1])).then_with(|| a.0.bbox[0].total_cmp(&b.0.bbox[0]))
        });
    }

    // Step 4: Build draft blocks for this page.
    let mut drafts: Vec<DraftBlock> = Vec::new();
    let mut doc_title: Option<String> = None;
    let mut obstacles: Vec<[f64; 4]> = Vec::with_capacity(figure_boxes.len() + chrome_boxes.len());
    obstacles.extend(figure_boxes.iter().copied());
    obstacles.extend(chrome_boxes.iter().map(|b| clamp_box(*b, page_w, page_h)));

    for (item, glyphs) in combined {
        match item.kind {
            PageItemKind::Figure => {
                let src = encode_figure_src(pdf_hash_prefix, page.index, item.bbox);
                drafts.push(DraftBlock::Image { spec: FigureSpec { src, page: page.index, bbox: item.bbox } });
            }
            PageItemKind::Layout(LayoutClass::Table) => {
                if glyphs.is_empty() {
                    continue;
                }
                let rows = assemble_table(&glyphs, &page.rules, item.bbox);
                if rows.len() >= 2 && rows.iter().any(|r| r.len() >= 2) {
                    obstacles.push(item.bbox);
                    drafts.push(DraftBlock::Table { rows });
                } else {
                    // Single-column or ungriddable table falls back to prose so text is never lost.
                    let lines = build_horizontal_lines(&glyphs, &inline_formula_boxes, false);
                    if let Some(piece) = make_piece(page_idx, lines, false) {
                        drafts.push(DraftBlock::Prose { kind: BlockKind::Paragraph, level: None, pieces: vec![piece], is_display_formula: false });
                    }
                }
            }
            PageItemKind::Layout(cls) => {
                if glyphs.is_empty() {
                    continue;
                }
                let is_vertical = cls == LayoutClass::VerticalText || looks_vertical_glyphs(&glyphs);
                let is_display_formula = matches!(cls, LayoutClass::DisplayFormula | LayoutClass::FormulaNumber);
                let lines = if is_vertical {
                    build_vertical_lines(&glyphs)
                } else {
                    build_horizontal_lines(&glyphs, &inline_formula_boxes, is_display_formula)
                };
                let Some(piece) = make_piece(page_idx, lines, is_vertical) else {
                    continue;
                };

                if cls == LayoutClass::DocTitle && doc_title.is_none() {
                    let t = join_lines_plain(&piece.lines, &HashSet::new());
                    let t = collapse(&t).replace('\u{00ad}', "-").trim().to_string();
                    if !t.is_empty() {
                        doc_title = Some(t);
                    }
                }

                // Pure monospace multi-line blocks or `Algorithm` blocks become `BlockKind::Code`.
                if cls == LayoutClass::Algorithm || (!is_vertical && cls == LayoutClass::Text && is_code_block(&piece.lines)) {
                    obstacles.push(piece.bbox);
                    let min_x = piece.lines.iter().map(|l| l.x0).fold(f64::INFINITY, f64::min);
                    let code_text = piece
                        .lines
                        .iter()
                        .map(|l| {
                            let em_factor = if l.monospace {
                                0.6
                            } else {
                                0.35
                            };
                            let space_w = (em_factor * l.size.max(4.0)).max(2.0);
                            let indent = if min_x.is_finite() {
                                (((l.x0 - min_x).max(0.0) / space_w).round() as usize).min(64)
                            } else {
                                0
                            };
                            format!("{}{}", " ".repeat(indent), l.text.trim_end().replace('\u{00ad}', "-"))
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    drafts.push(DraftBlock::Code { text: code_text });
                    continue;
                }

                if is_display_formula || is_vertical {
                    obstacles.push(piece.bbox);
                }

                let (kind, level) = match cls {
                    LayoutClass::DocTitle => (BlockKind::Heading, Some(1)),
                    LayoutClass::ParagraphTitle => {
                        let first_text = piece.lines.first().map_or("", |l| l.text.as_str());
                        (BlockKind::Heading, Some(infer_heading_level(first_text)))
                    }
                    LayoutClass::FigureTitle => (BlockKind::Caption, None),
                    _ => (BlockKind::Paragraph, None),
                };

                drafts.push(DraftBlock::Prose { kind, level, pieces: vec![piece], is_display_formula });
            }
        }
    }

    PageAssembly { drafts, doc_title, obstacles }
}

/// Resolves candidate `Image`/`Chart` boxes on a page:
/// 1. Drops tiny specks and text-only false positives (boxes lacking any PDFium non-text object
///    when glyphs are present, e.g. stylized chapter numbers like `第1章`).
/// 2. Merges overlapping, horizontally adjacent, or shared-caption multi-panel figure boxes.
/// 3. Absorbs bare sub-figure markers (e.g. `(a)`..`(f)`) adjacent to a figure so they stay inside
///    the cropped figure instead of becoming standalone translated captions.
/// 4. Adds safety padding and snaps stray edge labels without encroaching on prose or captions.
fn resolve_page_figures<'a>(
    page: &PageData,
    regions: &[LayoutRegion],
    visible_glyphs: &[&PageGlyph],
    non_figure_regions: &[&'a LayoutRegion],
    chrome_boxes: &[[f64; 4]],
) -> (Vec<PageItem>, Vec<&'a LayoutRegion>) {
    let mut raw_figs: Vec<(usize, [f64; 4])> = Vec::new();
    for r in regions.iter().filter(|r| r.class.is_figure()) {
        let b = clamp_box(r.bbox, page.width, page.height);
        if b[2] - b[0] < MIN_FIGURE_WIDTH_PT || b[3] - b[1] < MIN_FIGURE_HEIGHT_PT {
            continue;
        }
        let has_graphics = page.non_text_boxes.iter().any(|nb| boxes_intersect(expand_box(b, 4.0, page.width, page.height), *nb));
        let has_glyphs = has_glyphs_inside(visible_glyphs, b);
        // Reject decorative text-only regions that have glyphs and zero non-text PDF objects.
        if !has_graphics && has_glyphs {
            continue;
        }
        raw_figs.push((r.read_index, b));
    }

    let marker_candidates: Vec<bool> = non_figure_regions
        .iter()
        .map(|r| {
            if !matches!(r.class, LayoutClass::FigureTitle | LayoutClass::Text) {
                return false;
            }
            let b = clamp_box(r.bbox, page.width, page.height);
            if b[2] - b[0] > 40.0 || b[3] - b[1] > 25.0 {
                return false;
            }
            let text = region_plain_text(visible_glyphs, expand_box(b, 1.5, page.width, page.height));
            is_subfigure_marker(&text)
        })
        .collect();

    let mut structural_boxes: Vec<[f64; 4]> =
        non_figure_regions.iter().enumerate().filter_map(|(i, r)| (!marker_candidates[i]).then_some(clamp_box(r.bbox, page.width, page.height))).collect();
    // Standalone `InlineFormula` boxes (promoted to `DisplayFormula` in `assemble_page`) are also obstacles.
    let standalone_formulas: Vec<[f64; 4]> = regions
        .iter()
        .filter(|r| r.class == LayoutClass::InlineFormula && !non_figure_regions.iter().any(|outer| containment_ratio(r.bbox, outer.bbox) > 0.5))
        .map(|r| clamp_box(r.bbox, page.width, page.height))
        .collect();
    structural_boxes.extend_from_slice(&standalone_formulas);
    let real_captions: Vec<[f64; 4]> = non_figure_regions
        .iter()
        .enumerate()
        .filter_map(|(i, r)| (!marker_candidates[i] && r.class == LayoutClass::FigureTitle).then_some(clamp_box(r.bbox, page.width, page.height)))
        .collect();

    // Transitively merge overlapping, closely adjacent, or shared-caption side-by-side figure panels.
    let mut merged: Vec<(usize, [f64; 4])> = raw_figs;
    merge_figure_boxes(&mut merged, |a, b| should_merge_figures(a, b, &structural_boxes, &real_captions, page.width, page.height));

    // Absorb bare sub-figure panel markers (e.g. `(a)`..`(f)`) sitting directly next to an original
    // figure box without engulfing unrelated prose/formulas or chaining outward across markers.
    let base_merged: Vec<[f64; 4]> = merged.iter().map(|&(_, fb)| fb).collect();
    let mut absorbed = vec![false; non_figure_regions.len()];
    for (idx, r) in non_figure_regions.iter().enumerate() {
        if !marker_candidates[idx] {
            continue;
        }
        let mb = clamp_box(r.bbox, page.width, page.height);
        let mut best_fig: Option<(usize, f64)> = None;
        for (fig_idx, &fb) in base_merged.iter().enumerate() {
            if mb[0] < fb[0] - 12.0 || mb[2] > fb[2] + 12.0 || mb[1] > fb[3] + 24.0 || mb[3] < fb[1] - 20.0 {
                continue;
            }
            if union_introduces_obstacle(merged[fig_idx].1, mb, &structural_boxes) {
                continue;
            }
            let v_gap = (mb[1] - fb[3]).max(fb[1] - mb[3]).max(0.0);
            if best_fig.is_none_or(|(_, d)| v_gap < d) {
                best_fig = Some((fig_idx, v_gap));
            }
        }
        if let Some((fig_idx, _)) = best_fig {
            merged[fig_idx].1 = union_box(merged[fig_idx].1, mb);
            absorbed[idx] = true;
        }
    }

    let remaining_non_figure: Vec<&'a LayoutRegion> = non_figure_regions.iter().enumerate().filter_map(|(i, &r)| (!absorbed[i]).then_some(r)).collect();

    // Apply safety padding and edge-label snapping while staying clear of remaining non-figure and chrome regions.
    let mut padded_figs: Vec<(usize, [f64; 4])> = Vec::with_capacity(merged.len());
    for (order, base) in merged {
        let mut padded = expand_box(base, FIGURE_PAD_PT, page.width, page.height);

        // Transitively snap nearby stray edge-label words (not belonging to any non-figure or chrome region)
        // into the figure box, capped at 80pt outward from `base` so adjacent columns are never swallowed.
        let max_snap_bounds = expand_box(base, 80.0, page.width, page.height);
        let stray_glyphs: Vec<&PageGlyph> = visible_glyphs
            .iter()
            .copied()
            .filter(|g| {
                if g.ch.is_whitespace() {
                    return false;
                }
                let cx = 0.5 * (g.x0 + g.x1);
                let cy = 0.5 * (g.y0 + g.y1);
                point_in_box(cx, cy, max_snap_bounds)
                    && !remaining_non_figure.iter().any(|nr| point_in_box(cx, cy, nr.bbox))
                    && !standalone_formulas.iter().any(|fb| point_in_box(cx, cy, *fb))
                    && !chrome_boxes.iter().any(|cb| point_in_box(cx, cy, *cb))
            })
            .collect();
        let mut snapped = vec![false; stray_glyphs.len()];
        loop {
            let mut grew = false;
            let reach = expand_box(padded, FIGURE_EDGE_SNAP_PT, page.width, page.height);
            for (idx, g) in stray_glyphs.iter().enumerate() {
                if snapped[idx] {
                    continue;
                }
                let cx = 0.5 * (g.x0 + g.x1);
                let cy = 0.5 * (g.y0 + g.y1);
                if point_in_box(cx, cy, reach) {
                    let gb = clamp_box([g.x0, g.y0, g.x1, g.y1], page.width, page.height);
                    padded = union_box(padded, expand_box(gb, 1.5, page.width, page.height));
                    snapped[idx] = true;
                    grew = true;
                }
            }
            if !grew {
                break;
            }
        }

        // Trim padding back where it would cross into a non-figure, standalone formula, or chrome region (never trim inside `base`).
        for obstacle in remaining_non_figure.iter().map(|nr| nr.bbox).chain(standalone_formulas.iter().copied()).chain(chrome_boxes.iter().copied()) {
            if !boxes_intersect(padded, obstacle) {
                continue;
            }
            if obstacle[3] <= base[1] + 1.0 {
                padded[1] = padded[1].max(obstacle[3]).min(base[1]);
            } else if obstacle[1] >= base[3] - 1.0 {
                padded[3] = padded[3].min(obstacle[1]).max(base[3]);
            } else if obstacle[2] <= base[0] + 1.0 {
                padded[0] = padded[0].max(obstacle[2]).min(base[0]);
            } else if obstacle[0] >= base[2] - 1.0 {
                padded[2] = padded[2].min(obstacle[0]).max(base[2]);
            }
        }

        let final_box = clamp_box(padded, page.width, page.height);
        if final_box[2] - final_box[0] >= 1.0 && final_box[3] - final_box[1] >= 1.0 {
            padded_figs.push((order, final_box));
        }
    }

    // Edge-label snapping can grow adjacent figures into overlap; merge overlapping final boxes
    // only when doing so neither introduces a new structural obstacle nor crosses distinct captions.
    merge_figure_boxes(&mut padded_figs, |a, b| {
        boxes_intersect(a, b) && !union_introduces_obstacle(a, b, &structural_boxes) && !has_exclusive_caption(a, b, &real_captions)
    });

    let out = padded_figs.into_iter().map(|(read_index, bbox)| PageItem { kind: PageItemKind::Figure, bbox, read_index }).collect();
    (out, remaining_non_figure)
}

fn merge_figure_boxes(items: &mut Vec<(usize, [f64; 4])>, mut pred: impl FnMut([f64; 4], [f64; 4]) -> bool) {
    loop {
        let mut changed = false;
        let mut i = 0;
        while i < items.len() {
            let mut j = i + 1;
            while j < items.len() {
                if pred(items[i].1, items[j].1) {
                    items[i].1 = union_box(items[i].1, items[j].1);
                    items[i].0 = items[i].0.min(items[j].0);
                    items.swap_remove(j);
                    changed = true;
                } else {
                    j += 1;
                }
            }
            i += 1;
        }
        if !changed {
            break;
        }
    }
}

fn region_plain_text(glyphs: &[&PageGlyph], bbox: [f64; 4]) -> String {
    let mut inside: Vec<&PageGlyph> =
        glyphs.iter().copied().filter(|g| !g.ch.is_whitespace() && point_in_box(0.5 * (g.x0 + g.x1), 0.5 * (g.y0 + g.y1), bbox)).collect();
    inside.sort_by(|a, b| a.cell_x0.total_cmp(&b.cell_x0).then_with(|| a.x0.total_cmp(&b.x0)));
    inside.into_iter().map(|g| g.ch).collect()
}

fn is_subfigure_marker(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 6 {
        return false;
    }
    if let Some(inner) = t.strip_prefix('(').and_then(|r| r.strip_suffix(')')).or_else(|| t.strip_prefix('[').and_then(|r| r.strip_suffix(']'))) {
        let inner = inner.trim();
        if inner.len() == 1 && (inner.as_bytes()[0].is_ascii_alphabetic() || matches!(inner.as_bytes()[0], b'1'..=b'9')) {
            return true;
        }
        return matches!(inner, "ii" | "iii" | "iv" | "vi" | "vii" | "viii" | "ix");
    }
    if let Some(inner) = t.strip_suffix(')') {
        let inner = inner.trim();
        return inner.len() == 1 && inner.as_bytes()[0].is_ascii_alphabetic();
    }
    false
}

fn vertical_overlap_ratio(a: [f64; 4], b: [f64; 4]) -> f64 {
    let ov = (a[3].min(b[3]) - a[1].max(b[1])).max(0.0);
    let min_h = (a[3] - a[1]).min(b[3] - b[1]).max(1.0);
    ov / min_h
}

fn box_hits_obstacle(b: [f64; 4], ob: [f64; 4]) -> bool {
    let ox = (ob[2].min(b[2]) - ob[0].max(b[0])).max(0.0);
    let oy = (ob[3].min(b[3]) - ob[1].max(b[1])).max(0.0);
    ox > 2.0 && oy > 2.0
}

fn box_intersection_area(a: [f64; 4], b: [f64; 4]) -> f64 {
    let ox = (a[2].min(b[2]) - a[0].max(b[0])).max(0.0);
    let oy = (a[3].min(b[3]) - a[1].max(b[1])).max(0.0);
    ox * oy
}

fn union_introduces_obstacle(a: [f64; 4], b: [f64; 4], obstacles: &[[f64; 4]]) -> bool {
    let u = union_box(a, b);
    let ab = [a[0].max(b[0]), a[1].max(b[1]), a[2].min(b[2]), a[3].min(b[3])];
    obstacles.iter().any(|&ob| {
        if !box_hits_obstacle(u, ob) {
            return false;
        }
        let existing = box_intersection_area(a, ob) + box_intersection_area(b, ob) - box_intersection_area(ab, ob);
        if existing > 0.0 {
            let ox_u = (ob[2].min(u[2]) - ob[0].max(u[0])).max(0.0);
            let oy_u = (ob[3].min(u[3]) - ob[1].max(u[1])).max(0.0);
            // Allow bridging across a thin <=4pt edge graze (e.g. a spanning caption touching panel bottoms),
            // while rejecting merges that deepen overlap into an obstacle body.
            if ox_u <= 4.0 || oy_u <= 4.0 {
                return false;
            }
        }
        box_intersection_area(u, ob) > existing + 4.0
    })
}

fn caption_near_figure(fig: [f64; 4], cap: [f64; 4]) -> bool {
    let below = cap[1] >= fig[3] - 4.0 && cap[1] <= fig[3] + 55.0;
    let above = cap[3] <= fig[1] + 4.0 && cap[3] >= fig[1] - 40.0;
    below || above
}

fn has_exclusive_caption(a: [f64; 4], b: [f64; 4], real_captions: &[[f64; 4]]) -> bool {
    let spans = |cap: [f64; 4], f: [f64; 4]| cap[0] < f[2] && cap[2] > f[0];
    real_captions
        .iter()
        .any(|&cap| (spans(cap, a) && !spans(cap, b) && caption_near_figure(a, cap)) || (spans(cap, b) && !spans(cap, a) && caption_near_figure(b, cap)))
}

fn should_merge_figures(a: [f64; 4], b: [f64; 4], structural_boxes: &[[f64; 4]], real_captions: &[[f64; 4]], page_w: f64, page_h: f64) -> bool {
    if union_introduces_obstacle(a, b, structural_boxes) {
        return false;
    }
    if boxes_intersect(expand_box(a, 4.0, page_w, page_h), b) {
        return true;
    }
    if vertical_overlap_ratio(a, b) < 0.35 || has_exclusive_caption(a, b, real_captions) {
        return false;
    }
    let h_gap = (a[0].max(b[0]) - a[2].min(b[2])).max(0.0);
    if h_gap <= 24.0 {
        return true;
    }
    if h_gap > 0.30 * page_w {
        return false;
    }
    let u = union_box(a, b);
    real_captions.iter().any(|&cap| {
        let spans_both = cap[0] < a[2] && cap[2] > a[0] && cap[0] < b[2] && cap[2] > b[0];
        spans_both && caption_near_figure(u, cap) && !union_introduces_obstacle(u, cap, structural_boxes)
    })
}

/// Rescues coherent lines of unassigned glyphs that are clear of figure and chrome fringes.
fn rescue_orphan_glyphs<'a>(
    page: &PageData,
    orphans: &[&'a PageGlyph],
    figure_boxes: &[[f64; 4]],
    chrome_boxes: &[[f64; 4]],
) -> Option<([f64; 4], Vec<&'a PageGlyph>)> {
    let mut kept: Vec<&'a PageGlyph> = Vec::new();
    for &g in orphans {
        let cx = 0.5 * (g.x0 + g.x1);
        let cy = 0.5 * (g.y0 + g.y1);
        let near_fig = figure_boxes.iter().any(|fb| point_in_box(cx, cy, expand_box(*fb, 6.0, page.width, page.height)));
        let near_chrome = chrome_boxes.iter().any(|cb| point_in_box(cx, cy, expand_box(*cb, 6.0, page.width, page.height)));
        if !near_fig && !near_chrome {
            kept.push(g);
        }
    }
    let non_space = kept.iter().filter(|g| !g.ch.is_whitespace()).count();
    if non_space < 4 {
        return None;
    }
    let mut bbox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for g in &kept {
        bbox[0] = bbox[0].min(g.x0);
        bbox[1] = bbox[1].min(g.y0);
        bbox[2] = bbox[2].max(g.x1);
        bbox[3] = bbox[3].max(g.y1);
    }
    Some((clamp_box(bbox, page.width, page.height), kept))
}

/// Clusters glyphs into horizontal reading lines, inserting spaces on word gaps and marking
/// superscripts, subscripts, and inline math runs.
fn build_horizontal_lines(glyphs: &[&PageGlyph], inline_formula_boxes: &[[f64; 4]], all_math: bool) -> Vec<TextLine> {
    // PDFium synthetic spaces (`is_generated`) carry zero-width boxes that can fall left of the
    // preceding glyph's `x0`, splitting words when sorted horizontally; rely on real spaces and advance gaps instead.
    let mut sorted: Vec<&PageGlyph> = glyphs.iter().copied().filter(|g| !(g.ch.is_whitespace() && g.is_generated)).collect();
    if sorted.is_empty() {
        return Vec::new();
    }

    // Pass 1: Cluster strictly by baseline proximity so every main text line exists before
    // superscripts/subscripts are assigned (prevents a superscript on line N+1 from being stolen by line N).
    sorted.sort_by(|a, b| a.baseline_y.total_cmp(&b.baseline_y).then_with(|| a.cell_x0.total_cmp(&b.cell_x0)).then_with(|| a.x0.total_cmp(&b.x0)));

    let mut buckets: Vec<Vec<&PageGlyph>> = Vec::new();
    let mut bucket_y: Vec<(f64, f64)> = Vec::new(); // (dominant_baseline, dominant_size)

    for g in sorted {
        let g_size = g.font_size.max(4.0);
        let mut target: Option<usize> = None;
        let mut best_dist = f64::INFINITY;
        for (i, &(line_base, line_size)) in bucket_y.iter().enumerate() {
            let tol = 0.42 * line_size.min(g_size);
            let dist = (g.baseline_y - line_base).abs();
            if dist <= tol && dist < best_dist {
                best_dist = dist;
                target = Some(i);
            }
        }
        if let Some(i) = target {
            buckets[i].push(g);
            if !g.ch.is_whitespace() && g_size > bucket_y[i].1 {
                bucket_y[i] = (g.baseline_y, g_size);
            }
        } else {
            buckets.push(vec![g]);
            bucket_y.push((g.baseline_y, g_size));
        }
    }

    // Pass 2: Attach small-font script runs to the nearest established host line with no horizontal glyph collision.
    let bucket_meta: Vec<(f64, f64)> = buckets.iter().zip(&bucket_y).map(|(b, &(fb, fs))| dominant_baseline_and_size(b, fb, fs)).collect();
    let host_spans: Vec<Vec<(f64, f64)>> = buckets.iter().map(|b| b.iter().filter(|g| !g.ch.is_whitespace()).map(|g| (g.x0, g.x1)).collect()).collect();
    let host_min_x: Vec<f64> = host_spans.iter().map(|s| s.iter().map(|&(x0, _)| x0).fold(f64::INFINITY, f64::min)).collect();
    let max_line_size = bucket_meta.iter().map(|&(_, s)| s).fold(0.0_f64, f64::max);
    let mut pending_adds: Vec<Vec<&PageGlyph>> = vec![Vec::new(); buckets.len()];
    let mut absorbed_spans: Vec<Vec<(f64, f64, f64)>> = vec![Vec::new(); buckets.len()];
    let mut absorbed_into: Vec<Option<usize>> = vec![None; buckets.len()];

    for s_idx in 0..buckets.len() {
        let (_, s_size) = bucket_meta[s_idx];
        if s_size >= 0.85 * max_line_size {
            continue;
        }
        let mut non_space: Vec<&PageGlyph> = buckets[s_idx].iter().copied().filter(|g| !g.ch.is_whitespace()).collect();
        if non_space.is_empty() {
            continue;
        }
        non_space.sort_by(|a, b| a.cell_x0.total_cmp(&b.cell_x0).then_with(|| a.x0.total_cmp(&b.x0)));

        let mut runs: Vec<Vec<&PageGlyph>> = Vec::new();
        for g in non_space {
            let start_new = runs.last().and_then(|r| r.last()).is_some_and(|prev| g.cell_x0 - prev.cell_x1 > 0.6 * s_size);
            if start_new || runs.is_empty() {
                runs.push(vec![g]);
            } else if let Some(last) = runs.last_mut() {
                last.push(g);
            }
        }

        let mut absorbed_any = false;
        let mut single_target: Option<usize> = None;
        let mut multiple_targets = false;
        let mut retained: Vec<&PageGlyph> = Vec::new();
        for run in runs {
            let mut bases: Vec<f64> = run.iter().map(|g| g.baseline_y).collect();
            bases.sort_by(f64::total_cmp);
            let run_base = bases[bases.len() / 2];
            let run_size = run.iter().map(|g| g.font_size.max(4.0)).fold(4.0_f64, f64::max);
            // Multi-word prose phrases (at least two 3+ letter alphabetic words) are independent lines,
            // while spaced numeric/math scripts like `^{1, 2, 10}` or textual subscripts inside recognized
            // formulas (e.g. `x_{initial value}`) remain eligible.
            let in_formula = all_math || run.iter().filter(|g| is_math_glyph(g, inline_formula_boxes)).count() * 2 >= run.len();
            if !in_formula && looks_like_prose_run(&run, run_size) {
                retained.extend(run);
                continue;
            }
            let run_x0 = run.iter().map(|g| g.x0).fold(f64::INFINITY, f64::min);
            let run_x1 = run.iter().map(|g| g.x1).fold(f64::NEG_INFINITY, f64::max);
            let run_y0 = run.iter().map(|g| g.y0).fold(f64::INFINITY, f64::min);
            let run_y1 = run.iter().map(|g| g.y1).fold(f64::NEG_INFINITY, f64::max);
            let run_mid = 0.5 * (run_y0 + run_y1);

            let mut best_host: Option<(usize, bool, f64, f64)> = None;
            for (h_idx, &(h_base, h_size)) in bucket_meta.iter().enumerate() {
                // Real typographic scripts scale to ~45%-84% of their host line; smaller ratios
                // indicate body text or kickers next to a large display title or drop-cap number.
                if h_idx == s_idx || host_spans[h_idx].is_empty() || run_size >= 0.85 * h_size || run_size < 0.45 * h_size {
                    continue;
                }
                let shift = run_base - h_base;
                let base_dist = shift.abs();
                // Asymmetric script band: superscripts rise up to ~0.80em above baseline, while subscripts sit
                // within ~0.48em below (keeping the next line's superscripts out of reach even under tight leading).
                if shift < -0.80 * h_size || shift > 0.48 * h_size || run_mid < h_base - 1.25 * h_size || run_mid > h_base + 0.60 * h_size {
                    continue;
                }
                let stacks_same_side = absorbed_spans[h_idx].iter().any(|&(ax0, ax1, abase)| {
                    run_x0 < ax1 && run_x1 > ax0 && ((shift < 0.0) == ((abase - h_base) < 0.0)) && (run_base - abase).abs() > 0.35 * run_size
                });
                if stacks_same_side {
                    continue;
                }
                let collides = run_collides_host(&run, &host_spans[h_idx]);
                // Allow slight horizontal overhang (e.g. tight scripts like `e^{grant}_{i,r}`) only on a close baseline;
                // never steal a distant script that collides horizontally with another line's body glyphs.
                if collides && base_dist > 0.55 * h_size {
                    continue;
                }
                let horiz_dist = host_spans[h_idx].iter().map(|&(hx0, hx1)| (hx0 - run_x1).max(run_x0 - hx1).max(0.0)).fold(f64::INFINITY, f64::min);
                let max_h_dist = if run_x1 <= host_min_x[h_idx] {
                    0.35 * h_size
                } else {
                    1.2 * h_size
                };
                if horiz_dist > max_h_dist {
                    continue;
                }
                let better = best_host.is_none_or(|(_, bc, bd, hd)| {
                    (!collides && bc) || (collides == bc && (base_dist + 0.5 < bd || ((base_dist - bd).abs() <= 0.5 && horiz_dist < hd)))
                });
                if better {
                    best_host = Some((h_idx, collides, base_dist, horiz_dist));
                }
            }

            if let Some((h_idx, _, _, _)) = best_host {
                pending_adds[h_idx].extend(run);
                absorbed_spans[h_idx].push((run_x0, run_x1, run_base));
                absorbed_any = true;
                match single_target {
                    None => single_target = Some(h_idx),
                    Some(prev) if prev != h_idx => multiple_targets = true,
                    _ => {}
                }
            } else {
                retained.extend(run);
            }
        }

        if absorbed_any {
            if retained.is_empty() {
                buckets[s_idx].clear();
                if !multiple_targets {
                    absorbed_into[s_idx] = single_target;
                }
            } else {
                let min_x = retained.iter().map(|g| g.cell_x0).fold(f64::INFINITY, f64::min);
                let max_x = retained.iter().map(|g| g.cell_x1).fold(f64::NEG_INFINITY, f64::max);
                let kept_spaces: Vec<&PageGlyph> =
                    buckets[s_idx].iter().copied().filter(|g| g.ch.is_whitespace() && g.cell_x0 >= min_x && g.cell_x1 <= max_x).collect();
                retained.extend(kept_spaces);
                buckets[s_idx] = retained;
            }
        }
    }

    // Resolve multi-hop chains (e.g. `e^{x^2}` or `a_{b_k}`) so nested scripts follow their
    // intermediate script bucket into the final surviving host line instead of resurrecting an emptied bucket.
    for (src_idx, adds) in pending_adds.into_iter().enumerate() {
        if adds.is_empty() {
            continue;
        }
        let mut dst = src_idx;
        for _ in 0..absorbed_into.len() {
            match absorbed_into[dst] {
                Some(next) if next != dst => dst = next,
                _ => break,
            }
        }
        buckets[dst].extend(adds);
    }

    let mut lines: Vec<TextLine> = Vec::with_capacity(buckets.len());
    for (mut row, (dom_base, dom_size)) in buckets.into_iter().zip(bucket_meta) {
        if row.is_empty() {
            continue;
        }
        row.sort_by(|a, b| a.cell_x0.total_cmp(&b.cell_x0).then_with(|| a.x0.total_cmp(&b.x0)).then_with(|| a.y0.total_cmp(&b.y0)));

        let mut plain = String::new();
        let mut marked = String::new();
        let mut active_script: Option<Script> = None;
        let mut active_math = false;
        let mut active_italic = false;
        let mut saw_explicit_space = false;
        let mut pending_space = false;
        let mut prev: Option<&PageGlyph> = None;
        let mut bbox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
        let mut mono_count = 0usize;
        let mut non_space_count = 0usize;

        for g in &row {
            if g.ch.is_whitespace() {
                if !plain.is_empty() {
                    saw_explicit_space = true;
                }
                continue;
            }

            bbox[0] = bbox[0].min(g.x0);
            bbox[1] = bbox[1].min(g.y0);
            bbox[2] = bbox[2].max(g.x1);
            bbox[3] = bbox[3].max(g.y1);
            non_space_count += 1;
            if g.is_monospace {
                mono_count += 1;
            }

            if let Some(p) = prev {
                let gap = g.cell_x0 - p.cell_x1;
                let ref_size = p.font_size.max(g.font_size).max(4.0);
                let both_no_space = joins_without_space(p.ch) && joins_without_space(g.ch);
                let need_space = if saw_explicit_space {
                    // Suppress negative-kerned explicit spaces embedded mid-word by typesetters
                    // (e.g. `ev ery` with `gap < 0`) while preserving real tight justified spaces.
                    gap >= 0.06 * ref_size
                } else {
                    let thresh = if both_no_space {
                        0.55 * ref_size
                    } else {
                        0.14 * ref_size
                    };
                    gap > thresh
                };
                if need_space {
                    pending_space = true;
                }
            }
            saw_explicit_space = false;

            let script = classify_script(g, dom_base, dom_size);
            let math = all_math || is_math_glyph(g, inline_formula_boxes);
            let italic = math && g.is_italic;

            // Close styles turning off before a pending space so boundary spaces stay outside math/script runs,
            // while keeping active styles open across internal spaces (e.g. `x + y = 0` stays one formula span).
            if active_script.is_some() && active_script != script {
                marked.push(MARK_SCRIPT_END);
                active_script = None;
            }
            if active_math && !math {
                marked.push(MARK_MATH_END);
                active_math = false;
            }
            if active_italic && !italic {
                marked.push(MARK_ITALIC_END);
                active_italic = false;
            }

            if pending_space {
                plain.push(' ');
                marked.push(' ');
                pending_space = false;
            }

            if !active_italic && italic {
                marked.push(MARK_ITALIC);
                active_italic = true;
            }
            if !active_math && math {
                marked.push(MARK_MATH);
                active_math = true;
            }
            if active_script != script {
                match script {
                    Some(Script::Sup) => marked.push(MARK_SUP),
                    Some(Script::Sub) => marked.push(MARK_SUB),
                    None => {}
                }
                active_script = script;
            }

            plain.push(g.ch);
            marked.push(g.ch);
            prev = Some(g);
        }

        if active_script.is_some() {
            marked.push(MARK_SCRIPT_END);
        }
        if active_math {
            marked.push(MARK_MATH_END);
        }
        if active_italic {
            marked.push(MARK_ITALIC_END);
        }

        let plain = plain.trim().to_string();
        if plain.is_empty() || !bbox.iter().all(|v| v.is_finite()) {
            continue;
        }
        lines.push(TextLine {
            text: plain,
            marked: marked.trim().to_string(),
            x0: bbox[0],
            y0: bbox[1],
            x1: bbox[2],
            y1: bbox[3],
            size: dom_size,
            monospace: non_space_count > 0 && mono_count * 4 >= non_space_count * 3,
        });
    }

    lines.sort_by(|a, b| a.y0.total_cmp(&b.y0).then_with(|| a.x0.total_cmp(&b.x0)));
    lines
}

fn run_collides_host(run: &[&PageGlyph], host_spans: &[(f64, f64)]) -> bool {
    run.iter().any(|g| {
        let gw = (g.x1 - g.x0).max(0.0);
        host_spans.iter().any(|&(hx0, hx1)| {
            let ov = (g.x1.min(hx1) - g.x0.max(hx0)).max(0.0);
            let min_w = gw.min((hx1 - hx0).max(0.0)).max(0.5);
            ov > 0.35 * min_w
        })
    })
}

fn looks_like_prose_run(run: &[&PageGlyph], run_size: f64) -> bool {
    let mut multi_letter_words = 0usize;
    let mut cur_alpha = 0usize;
    for (idx, g) in run.iter().enumerate() {
        if idx > 0 && g.cell_x0 - run[idx - 1].cell_x1 >= 0.14 * run_size {
            if cur_alpha >= 3 {
                multi_letter_words += 1;
            }
            cur_alpha = 0;
        }
        if g.ch.is_alphabetic() {
            cur_alpha += 1;
        }
    }
    if cur_alpha >= 3 {
        multi_letter_words += 1;
    }
    multi_letter_words >= 2
}

/// Clusters vertical Japanese glyphs into right-to-left columns, sorts top-to-bottom within each
/// column, drops adjacent ruby/furigana columns, and normalizes vertical CJK punctuation forms.
/// Latin set sideways keeps the spaces between its words.
fn build_vertical_lines(glyphs: &[&PageGlyph]) -> Vec<TextLine> {
    // shortcut: only the spaces a PDF draws separate sideways words, so words it spaces by position alone run together;
    // infer those from the gaps, as `build_horizontal_lines` does, once such a PDF turns up.
    let kept: Vec<&PageGlyph> = glyphs.iter().copied().filter(|g| !g.ch.is_whitespace() || (is_sideways(g) && !g.is_generated)).collect();
    if kept.is_empty() {
        return Vec::new();
    }

    // Sideways Latin centers its line box (the loose cell) on the column, while its ink leans off the center by letter.
    let column_x = |g: &PageGlyph| {
        if is_sideways(g) {
            0.5 * (g.cell_x0 + g.cell_x1)
        } else {
            0.5 * (g.x0 + g.x1)
        }
    };

    // Group into columns by horizontal center proximity, sorted right-to-left.
    let mut sorted = kept;
    sorted.sort_by(|a, b| column_x(b).total_cmp(&column_x(a)).then_with(|| a.y0.total_cmp(&b.y0)));

    let mut cols: Vec<(f64, f64, Vec<&PageGlyph>)> = Vec::new(); // (cx, median_size, glyphs)
    for g in sorted {
        let gx = column_x(g);
        let g_size = g.font_size.max(4.0);
        if let Some((_, c_size, c_glyphs)) = cols.iter_mut().find(|(cx, cs, _)| (gx - *cx).abs() <= 0.55 * cs.max(g_size)) {
            c_glyphs.push(g);
            *c_size = c_size.max(g_size);
        } else {
            cols.push((gx, g_size, vec![g]));
        }
    }

    // Compute median body column font size to recognize tiny ruby/furigana columns sitting beside main columns.
    let mut sizes: Vec<f64> = cols.iter().map(|(_, s, _)| *s).collect();
    sizes.sort_by(f64::total_cmp);
    let body_size = sizes.get(sizes.len() / 2).copied().unwrap_or(10.0);

    cols.sort_by(|a, b| b.0.total_cmp(&a.0));

    let mut lines: Vec<TextLine> = Vec::new();
    for (i, (cx, col_size, mut col_glyphs)) in cols.iter().cloned().enumerate() {
        // Skip furigana/ruby column: much smaller font sitting immediately to the right of a normal body column.
        let is_ruby = col_size < 0.62 * body_size
            && cols.iter().enumerate().any(|(j, (ocx, osize, _))| j != i && *osize >= 0.85 * body_size && (cx - *ocx).abs() <= 1.2 * body_size);
        if is_ruby {
            continue;
        }

        col_glyphs.sort_by(|a, b| a.y0.total_cmp(&b.y0).then_with(|| b.x0.total_cmp(&a.x0)));
        let mut text = String::new();
        let mut bbox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
        for g in &col_glyphs {
            if g.ch.is_whitespace() {
                if !text.ends_with(' ') {
                    text.push(' ');
                }
                continue;
            }
            bbox[0] = bbox[0].min(g.x0);
            bbox[1] = bbox[1].min(g.y0);
            bbox[2] = bbox[2].max(g.x1);
            bbox[3] = bbox[3].max(g.y1);
            text.push(normalize_vertical_char(g.ch));
        }
        let text = text.trim().to_string();
        if text.is_empty() || !bbox.iter().all(|v| v.is_finite()) {
            continue;
        }
        lines.push(TextLine { text: text.clone(), marked: text, x0: bbox[0], y0: bbox[1], x1: bbox[2], y1: bbox[3], size: col_size, monospace: false });
    }
    lines
}

/// Maps Unicode vertical CJK presentation forms (`U+FE10..=U+FE19`, `U+FE30..=U+FE44`) to standard
/// horizontal Japanese punctuation so Reader text and translations are clean.
pub fn normalize_vertical_char(ch: char) -> char {
    match ch {
        '\u{fe10}' => '、',
        '\u{fe11}' => '、',
        '\u{fe12}' => '。',
        '\u{fe13}' => '：',
        '\u{fe14}' => '；',
        '\u{fe15}' => '！',
        '\u{fe16}' => '？',
        '\u{fe17}' => '〖',
        '\u{fe18}' => '〗',
        '\u{fe19}' => '…',
        '\u{fe30}' => '‥',
        '\u{fe31}' => '—',
        '\u{fe32}' => '–',
        '\u{fe35}' => '（',
        '\u{fe36}' => '）',
        '\u{fe37}' => '｛',
        '\u{fe38}' => '｝',
        '\u{fe39}' => '〔',
        '\u{fe3a}' => '〕',
        '\u{fe3b}' => '【',
        '\u{fe3c}' => '】',
        '\u{fe3d}' => '《',
        '\u{fe3e}' => '》',
        '\u{fe3f}' => '〈',
        '\u{fe40}' => '〉',
        '\u{fe41}' => '「',
        '\u{fe42}' => '」',
        '\u{fe43}' => '『',
        '\u{fe44}' => '』',
        other => other,
    }
}

/// Reconstructs table rows and columns inside a `Table` layout box.
/// Uses PDFium `PageRule`s when a grid is present, and falls back to baseline row clustering plus
/// whitespace column-gutter projection for borderless / booktabs tables.
fn assemble_table(glyphs: &[&PageGlyph], page_rules: &[PageRule], table_box: [f64; 4]) -> Vec<Vec<String>> {
    let non_space: Vec<&PageGlyph> = glyphs.iter().copied().filter(|g| !g.ch.is_whitespace()).collect();
    if non_space.is_empty() {
        return Vec::new();
    }

    let mut sizes: Vec<f64> = non_space.iter().map(|g| g.font_size.max(4.0)).collect();
    sizes.sort_by(f64::total_cmp);
    let med_size = sizes.get(sizes.len() / 2).copied().unwrap_or(9.0);

    let tw = (table_box[2] - table_box[0]).max(1.0);
    let th = (table_box[3] - table_box[1]).max(1.0);
    let expanded = [table_box[0] - 4.0, table_box[1] - 4.0, table_box[2] + 4.0, table_box[3] + 4.0];

    let mut h_rules: Vec<f64> = page_rules
        .iter()
        .filter(|r| r.horizontal && boxes_intersect([r.x0, r.y0, r.x1, r.y1], expanded) && (r.x1 - r.x0) >= 0.4 * tw)
        .map(|r| 0.5 * (r.y0 + r.y1))
        .collect();
    dedup_coords(&mut h_rules, 3.0);

    let mut v_rules: Vec<f64> = page_rules
        .iter()
        .filter(|r| !r.horizontal && boxes_intersect([r.x0, r.y0, r.x1, r.y1], expanded) && (r.y1 - r.y0) >= 0.35 * th)
        .map(|r| 0.5 * (r.x0 + r.x1))
        .collect();
    dedup_coords(&mut v_rules, 3.0);

    // Column cuts: interior vertical rules if available, else projected whitespace gutters across glyph x-intervals.
    v_rules.retain(|&v| v > table_box[0] + 4.0 && v < table_box[2] - 4.0);
    let has_v_rules = !v_rules.is_empty();
    let col_cuts = if has_v_rules {
        v_rules
    } else {
        find_column_gutters(&non_space, table_box[0], table_box[2], med_size)
    };
    let num_cols = col_cuts.len() + 1;

    // Row bands: partition by horizontal rules for gridded tables (>= 3 rules) and 4+-rule horizontal-only tables.
    // Gridded tables (`has_v_rules`) keep each ruled band intact so wrapped multi-line cells stay in one row;
    // horizontal-only tables (e.g. 4-rule booktabs with `\cmidrule`) sub-split unruled data bands by baseline.
    let row_groups: Vec<Vec<&PageGlyph>> = if h_rules.len() >= 4 || (has_v_rules && h_rules.len() >= 3) {
        let mut bands: Vec<Vec<&PageGlyph>> = Vec::new();
        let mut bounds = vec![table_box[1] - 2.0];
        bounds.extend(&h_rules);
        bounds.push(table_box[3] + 2.0);
        dedup_coords(&mut bounds, 2.0);
        for pair in bounds.windows(2) {
            let band: Vec<&PageGlyph> = non_space
                .iter()
                .copied()
                .filter(|g| {
                    let cy = 0.5 * (g.y0 + g.y1);
                    cy >= pair[0] && cy < pair[1]
                })
                .collect();
            if !band.is_empty() {
                if has_v_rules {
                    bands.push(band);
                } else {
                    bands.extend(cluster_table_rows(&band, med_size));
                }
            }
        }
        bands
    } else {
        cluster_table_rows(&non_space, med_size)
    };

    let mut out: Vec<Vec<String>> = Vec::new();
    for row_glyphs in row_groups {
        let mut cells: Vec<Vec<&PageGlyph>> = vec![Vec::new(); num_cols];
        for g in row_glyphs {
            let cx = 0.5 * (g.x0 + g.x1);
            let col = col_cuts.partition_point(|&cut| cx > cut);
            cells[col].push(g);
        }
        let row_strs: Vec<String> = cells
            .into_iter()
            .map(|cg| {
                let lines = build_horizontal_lines(&cg, &[], false);
                collapse(&join_lines_plain(&lines, &HashSet::new())).replace('\u{00ad}', "-").trim().to_string()
            })
            .collect();
        if row_strs.iter().any(|c| !c.is_empty()) {
            out.push(row_strs);
        }
    }
    out
}

fn cluster_table_rows<'a>(glyphs: &[&'a PageGlyph], med_size: f64) -> Vec<Vec<&'a PageGlyph>> {
    let mut sorted = glyphs.to_vec();
    sorted.sort_by(|a, b| a.baseline_y.total_cmp(&b.baseline_y).then_with(|| a.x0.total_cmp(&b.x0)));
    let mut rows: Vec<(f64, Vec<&'a PageGlyph>)> = Vec::new();
    let tol = 0.5 * med_size.max(4.0);
    for g in sorted {
        if let Some((_, rg)) = rows.iter_mut().find(|(y, _)| (g.baseline_y - *y).abs() <= tol) {
            rg.push(g);
        } else {
            rows.push((g.baseline_y, vec![g]));
        }
    }
    rows.into_iter().map(|(_, rg)| rg).collect()
}

/// Projects glyph horizontal spans onto `[x_min, x_max]` and returns centers of vertical whitespace
/// gutters wide enough to separate columns in borderless / booktabs tables.
fn find_column_gutters(glyphs: &[&PageGlyph], x_min: f64, x_max: f64, med_size: f64) -> Vec<f64> {
    const MAX_TABLE_SPAN: usize = 10_000;
    if !x_min.is_finite() || !x_max.is_finite() || !med_size.is_finite() || x_max <= x_min {
        return Vec::new();
    }
    let width = x_max - x_min;
    if width < 8.0 || width > MAX_TABLE_SPAN as f64 {
        return Vec::new();
    }
    let span = width.ceil() as usize;
    // Count how many distinct rows cover each 1pt x-bin; ignore single-row spanning headers.
    let rows = cluster_table_rows(glyphs, med_size);
    let mut coverage = vec![0usize; span + 1];
    for row in &rows {
        let mut row_seen = vec![false; span + 1];
        for g in row {
            if !g.x0.is_finite() || !g.x1.is_finite() {
                continue;
            }
            let (lo, hi) = (g.x0.min(g.x1), g.x0.max(g.x1));
            let a = ((lo - x_min).floor().max(0.0) as usize).min(span);
            let b = ((hi - x_min).ceil().max(0.0) as usize).min(span);
            for slot in &mut row_seen[a..=b] {
                *slot = true;
            }
        }
        // Skip rows that span almost the entire table continuously (e.g. merged subheaders).
        let covered = row_seen.iter().filter(|&&v| v).count();
        if rows.len() > 2 && covered * 10 > span * 9 {
            continue;
        }
        for (c, s) in coverage.iter_mut().zip(row_seen) {
            if s {
                *c += 1;
            }
        }
    }

    let min_gutter = (0.65 * med_size).clamp(4.0, 14.0).round() as usize;
    let first_ink = coverage.iter().position(|&c| c > 0).unwrap_or(0);
    let last_ink = coverage.iter().rposition(|&c| c > 0).unwrap_or(0);
    if last_ink <= first_ink {
        return Vec::new();
    }

    let mut cuts = Vec::new();
    let mut gap_start: Option<usize> = None;
    for (x, &cov) in coverage.iter().enumerate().take(last_ink + 1).skip(first_ink) {
        if cov == 0 {
            if gap_start.is_none() {
                gap_start = Some(x);
            }
        } else if let Some(start) = gap_start.take()
            && x - start >= min_gutter
        {
            cuts.push(x_min + 0.5 * (start + x) as f64);
        }
    }
    cuts
}

fn dedup_coords(vals: &mut Vec<f64>, tol: f64) {
    vals.sort_by(f64::total_cmp);
    let mut out: Vec<f64> = Vec::with_capacity(vals.len());
    for v in vals.drain(..) {
        if out.last().is_none_or(|&prev| (v - prev).abs() > tol) {
            out.push(v);
        }
    }
    *vals = out;
}

fn dominant_baseline_and_size(row: &[&PageGlyph], fallback_base: f64, fallback_size: f64) -> (f64, f64) {
    let mut sizes: Vec<f64> = row.iter().filter(|g| !g.ch.is_whitespace()).map(|g| g.font_size.max(4.0)).collect();
    if sizes.is_empty() {
        return (fallback_base, fallback_size);
    }
    sizes.sort_by(f64::total_cmp);
    let dom_size = sizes[sizes.len() * 3 / 4];
    let mut bases: Vec<f64> = row.iter().filter(|g| !g.ch.is_whitespace() && g.font_size >= 0.85 * dom_size).map(|g| g.baseline_y).collect();
    if bases.is_empty() {
        return (fallback_base, dom_size);
    }
    bases.sort_by(f64::total_cmp);
    (bases[bases.len() / 2], dom_size)
}

fn classify_script(g: &PageGlyph, dom_base: f64, dom_size: f64) -> Option<Script> {
    if g.font_size >= 0.85 * dom_size {
        return None;
    }
    let shift = g.baseline_y - dom_base; // display y increases downward: negative = raised (sup), positive = lowered (sub).
    if shift <= -0.15 * dom_size {
        Some(Script::Sup)
    } else if shift >= 0.12 * dom_size {
        Some(Script::Sub)
    } else {
        None
    }
}

fn is_math_glyph(g: &PageGlyph, inline_formula_boxes: &[[f64; 4]]) -> bool {
    let cx = 0.5 * (g.x0 + g.x1);
    let cy = 0.5 * (g.y0 + g.y1);
    if inline_formula_boxes.iter().any(|fb| point_in_box(cx, cy, *fb)) {
        return true;
    }
    let lower = g.font_name.to_ascii_lowercase();
    let math_font = ["cmmi", "cmsy", "cmex", "msam", "msbm", "symbol", "stix", "math", "cambriamath", "eufrak", "eufm"].iter().any(|k| lower.contains(k));
    if math_font {
        return true;
    }
    matches!(
        g.ch,
        '∑' | '∏'
            | '∫'
            | '∂'
            | '∇'
            | '∞'
            | '≈'
            | '≠'
            | '≤'
            | '≥'
            | '±'
            | '×'
            | '÷'
            | '∈'
            | '∉'
            | '⊂'
            | '⊆'
            | '∪'
            | '∩'
            | '∀'
            | '∃'
            | '→'
            | '←'
            | '↔'
            | '⇒'
            | '⇔'
    )
}

fn looks_vertical_glyphs(glyphs: &[&PageGlyph]) -> bool {
    let non_space: Vec<&PageGlyph> = glyphs.iter().copied().filter(|g| !g.ch.is_whitespace()).collect();
    if non_space.len() < 4 {
        return false;
    }
    let vertical_punct = non_space.iter().filter(|g| matches!(g.ch, '\u{fe10}'..='\u{fe19}' | '\u{fe30}'..='\u{fe44}')).count();
    if vertical_punct > 0 {
        return true;
    }
    // Check if consecutive glyphs predominantly advance downward (`dy > dx`) with CJK characters or Latin set sideways.
    let column_glyphs = non_space.iter().filter(|g| joins_without_space(g.ch) || is_sideways(g)).count();
    if column_glyphs * 2 < non_space.len() {
        return false;
    }
    let mut down_steps = 0usize;
    let mut right_steps = 0usize;
    for pair in non_space.windows(2) {
        let dx = (pair[1].x0 - pair[0].x0).abs();
        let dy = pair[1].y0 - pair[0].y0;
        let sz = pair[0].font_size.max(4.0);
        // A sideways letter steps down by its width, under 0.4 em for `i`, `l`, `t` or `r`.
        let min_dy = if is_sideways(pair[0]) {
            0.0
        } else {
            0.4 * sz
        };
        if dy > min_dy && dx < 0.5 * sz {
            down_steps += 1;
        } else if (pair[1].x0 - pair[0].x0) > 0.4 * sz && dy.abs() < 0.5 * sz {
            right_steps += 1;
        }
    }
    down_steps > right_steps * 2 && down_steps >= 3
}

/// Turned a quarter clockwise, as vertical text sets Latin, so that it reads down the column.
fn is_sideways(g: &PageGlyph) -> bool {
    (45.0..135.0).contains(&g.angle_deg)
}

fn make_piece(page_idx: usize, lines: Vec<TextLine>, vertical: bool) -> Option<RegionPiece> {
    if lines.is_empty() {
        return None;
    }
    let mut bbox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    let mut sizes: Vec<f64> = Vec::with_capacity(lines.len());
    for l in &lines {
        bbox[0] = bbox[0].min(l.x0);
        bbox[1] = bbox[1].min(l.y0);
        bbox[2] = bbox[2].max(l.x1);
        bbox[3] = bbox[3].max(l.y1);
        sizes.push(l.size);
    }
    sizes.sort_by(f64::total_cmp);
    let size = sizes[sizes.len() / 2];
    Some(RegionPiece { page_idx, bbox, lines, size, vertical })
}

fn is_code_block(lines: &[TextLine]) -> bool {
    lines.len() >= 2 && lines.iter().all(|l| l.monospace)
}

fn infer_heading_level(text: &str) -> u8 {
    let first = text.split_whitespace().next().unwrap_or("");
    let stripped = first.trim_end_matches('.');
    let parts: Vec<&str> = stripped.split('.').collect();
    let all_num = !parts.is_empty() && parts.iter().all(|p| (1..=2).contains(&p.len()) && p.chars().all(|c| c.is_ascii_digit()));
    if all_num {
        (parts.len() as u8 + 1).min(4)
    } else {
        2
    }
}

/// Collects lowercase hyphenated words that appear intact inside lines so hyphenated line breaks
/// keep real compounds (e.g. `read-only`, `user-mode`) while joining broken words (`distri-buted`).
fn build_hyphen_vocabulary(drafts: &[DraftBlock]) -> HashSet<String> {
    let mut vocab = HashSet::new();
    for d in drafts {
        let DraftBlock::Prose { pieces, .. } = d else {
            continue;
        };
        for p in pieces {
            for l in &p.lines {
                for tok in l.text.split_whitespace() {
                    let clean = tok.trim_matches(|c: char| !c.is_alphabetic() && c != '-');
                    if clean.contains('-') && !clean.starts_with('-') && !clean.ends_with('-') {
                        vocab.insert(clean.to_ascii_lowercase());
                    }
                }
            }
        }
    }
    vocab
}

/// Joins a line onto an accumulator buffer, handling hyphenated line breaks and CJK no-space joins.
fn join_line(buf: &mut String, next: &str, vocab: &HashSet<String>) {
    let next = next.trim();
    if next.is_empty() {
        return;
    }
    if buf.is_empty() {
        buf.push_str(next);
        return;
    }
    let last_char = buf.chars().rev().find(|&c| !is_marker(c));
    let first_char = next.chars().find(|&c| !is_marker(c));

    // Soft hyphen or trailing ASCII hyphen followed by lowercase letter -> rejoin word (keeping
    // `-` for known hyphenated compounds). A soft hyphen after digits (`64-\nbit`) or before
    // uppercase/digit (`CD-\nROMs`, `FAT-\n32` where PDFium mapped `-` to U+0002) restores `-`.
    if let Some(lc) = last_char
        && (lc == '-' || lc == '\u{00ad}')
    {
        let prev_is_alnum = || buf.chars().rev().filter(|&c| !is_marker(c)).nth(1).is_some_and(char::is_alphanumeric);
        if first_char.is_some_and(char::is_lowercase) {
            let prev_word = last_plain_word(buf);
            if !prev_word.is_empty() {
                let next_word = first_plain_word(next);
                let compound = format!("{prev_word}-{next_word}").to_ascii_lowercase();
                if vocab.contains(&compound) {
                    if lc == '\u{00ad}' {
                        replace_last_non_marker(buf, Some('-'));
                    }
                    buf.push_str(next);
                    return;
                }
                replace_last_non_marker(buf, None);
                buf.push_str(next);
                return;
            }
            if lc == '\u{00ad}' && prev_is_alnum() {
                replace_last_non_marker(buf, Some('-'));
                buf.push_str(next);
                return;
            }
        } else if lc == '\u{00ad}' && first_char.is_some_and(char::is_alphanumeric) && prev_is_alnum() {
            replace_last_non_marker(buf, Some('-'));
            buf.push_str(next);
            return;
        }
    }

    if last_char.is_some_and(joins_without_space) && first_char.is_some_and(joins_without_space) {
        buf.push_str(next);
    } else {
        buf.push(' ');
        buf.push_str(next);
    }
}

fn is_marker(c: char) -> bool {
    matches!(c, MARK_SUP | MARK_SUB | MARK_SCRIPT_END | MARK_MATH | MARK_MATH_END | MARK_ITALIC | MARK_ITALIC_END)
}

fn last_plain_word(buf: &str) -> String {
    let stripped: String = buf.chars().filter(|&c| !is_marker(c)).collect();
    let without_hyphen = stripped.trim_end_matches(['-', '\u{00ad}']);
    without_hyphen.rsplit(|c: char| !c.is_alphabetic()).next().unwrap_or("").to_string()
}

fn first_plain_word(s: &str) -> String {
    s.chars().filter(|&c| !is_marker(c)).take_while(|c| c.is_alphabetic()).collect()
}

fn replace_last_non_marker(buf: &mut String, replacement: Option<char>) {
    let mut trail = String::new();
    while let Some(c) = buf.pop() {
        if is_marker(c) {
            trail.push(c);
        } else {
            break;
        }
    }
    if let Some(ch) = replacement {
        buf.push(ch);
    }
    for c in trail.chars().rev() {
        buf.push(c);
    }
}

fn join_lines_plain(lines: &[TextLine], vocab: &HashSet<String>) -> String {
    let mut out = String::new();
    for l in lines {
        join_line(&mut out, &l.text, vocab);
    }
    out
}

fn join_pieces_for_reader(pieces: &[RegionPiece], vocab: &HashSet<String>) -> String {
    let mut marked = String::new();
    for p in pieces {
        for l in &p.lines {
            join_line(&mut marked, &l.marked, vocab);
        }
    }
    let mut text = String::new();
    for run in parse_text_runs(&marked) {
        if run.script == Some(Script::Sup) && run.text.chars().all(raisable) {
            text.push_str(&raised(&run.text));
        } else {
            text.push_str(&run.text);
        }
    }
    text
}

/// Merges paragraphs that were split across columns, pages, or intervening floats (`Image`/`Caption`/`Table`)
/// while preserving each physical `RegionPiece` for Page view overlays.
fn merge_split_paragraphs(drafts: Vec<DraftBlock>) -> Vec<DraftBlock> {
    let mut out: Vec<DraftBlock> = Vec::with_capacity(drafts.len());
    for draft in drafts {
        let should_merge = match &draft {
            DraftBlock::Prose { kind: BlockKind::Paragraph, pieces, is_display_formula: false, .. } => {
                pieces.first().and_then(|p| p.lines.first().map(|l| (l.text.as_str(), p.vertical)))
            }
            _ => None,
        };

        if let Some((first_text, vertical)) = should_merge {
            let trimmed = first_text.trim_start_matches(['(', '“', '‘', '"', '\'']);
            let starts_continuation = if vertical {
                !trimmed.starts_with(['　', '「', '『', '（', '【'])
            } else {
                trimmed.chars().next().is_some_and(char::is_lowercase)
            };

            if starts_continuation && !looks_like_list_item(first_text) {
                // Find the most recent non-float block; allow skipping intervening Image/Caption/Table floats.
                let target_idx = out
                    .iter()
                    .rposition(|d| !matches!(d, DraftBlock::Image { .. } | DraftBlock::Table { .. } | DraftBlock::Prose { kind: BlockKind::Caption, .. }));
                if let Some(idx) = target_idx
                    && let DraftBlock::Prose { kind: BlockKind::Paragraph, pieces: prev_pieces, is_display_formula: false, .. } = &mut out[idx]
                    && prev_pieces.last().is_some_and(|p| p.vertical == vertical)
                    && let Some(last_line) = prev_pieces.last().and_then(|p| p.lines.last())
                    && !ends_sentence(&last_line.text)
                {
                    if let DraftBlock::Prose { pieces: new_pieces, .. } = draft {
                        prev_pieces.extend(new_pieces);
                    }
                    continue;
                }
            }
        }
        out.push(draft);
    }
    out
}

fn ends_sentence(text: &str) -> bool {
    let t = text.trim_end_matches(['"', '\'', '”', '’', ')', ']', '」', '』', '）']);
    t.ends_with(['.', '!', '?', ':', '。', '！', '？'])
}

const BULLETS: [char; 7] = ['•', '◦', '▪', '●', '■', '‣', '・'];

fn looks_like_list_item(text: &str) -> bool {
    let t = text.trim_start();
    if t.starts_with(BULLETS) {
        return true;
    }
    if t.starts_with("- ") || t.starts_with("* ") {
        return true;
    }
    false
}

fn normalize_list_item(kind: BlockKind, text: String) -> (BlockKind, String, Option<bool>) {
    if kind != BlockKind::Paragraph {
        return (kind, text, None);
    }
    let trimmed = text.trim_start();
    if let Some(first) = trimmed.chars().next()
        && BULLETS.contains(&first)
    {
        let rest = trimmed[first.len_utf8()..].trim_start();
        if !rest.is_empty() {
            return (BlockKind::ListItem, rest.to_string(), Some(false));
        }
    }
    if let Some(rest) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
        let rest = rest.trim_start();
        if !rest.is_empty() {
            return (BlockKind::ListItem, rest.to_string(), Some(false));
        }
    }
    (kind, text, None)
}

/// Strips a leading bullet prefix without discarding the formatting markers of the list item.
fn strip_leading_bullet_marked(marked: &str) -> String {
    let mut out = String::with_capacity(marked.len());
    let mut chars = marked.chars().peekable();
    let mut skipped_bullet = false;
    while let Some(c) = chars.next() {
        if !skipped_bullet {
            if is_marker(c) {
                out.push(c);
                continue;
            }
            if c.is_whitespace() {
                continue;
            }
            let eat_space = |chars: &mut std::iter::Peekable<std::str::Chars<'_>>, out: &mut String| {
                while let Some(&ch) = chars.peek() {
                    if is_marker(ch) {
                        out.push(ch);
                        chars.next();
                    } else if ch.is_whitespace() {
                        chars.next();
                    } else {
                        break;
                    }
                }
            };
            if BULLETS.contains(&c) {
                skipped_bullet = true;
                eat_space(&mut chars, &mut out);
                continue;
            }
            if (c == '-' || c == '*') && chars.clone().find(|&ch| !is_marker(ch)).is_some_and(char::is_whitespace) {
                skipped_bullet = true;
                eat_space(&mut chars, &mut out);
                continue;
            }
            skipped_bullet = true;
        }
        out.push(c);
    }
    out
}

/// Splits a multi-piece paragraph's marked text across its physical Page view pieces at whole-sentence
/// boundaries whenever possible, preserving `translate::saved_units` compatibility.
fn split_piece_texts(pieces: &[RegionPiece], vocab: &HashSet<String>) -> Vec<String> {
    let mut whole = String::new();
    let mut breaks = Vec::new();
    for piece in pieces {
        for l in &piece.lines {
            join_line(&mut whole, &l.marked, vocab);
        }
        breaks.push(whole.len());
    }
    breaks.pop();
    if breaks.is_empty() {
        return vec![whole];
    }

    let ends = sentence_ends(&whole);
    let len = whole.len();
    let mut texts = Vec::with_capacity(pieces.len());
    let mut start = 0;
    for (i, &raw_at) in breaks.iter().enumerate() {
        let at = raw_at.min(len);
        let before = ends.iter().rev().find(|&&e| e <= at).copied().unwrap_or(0);
        let after = ends.iter().find(|&&e| e > at).copied().unwrap_or(len);
        let dist_before = at.saturating_sub(before);
        let dist_after = after.saturating_sub(at);
        let (most, rest) = if dist_before > dist_after {
            (after, before)
        } else {
            (before, after)
        };
        let span = after.saturating_sub(before);
        let rest = (3 * dist_before.min(dist_after) >= span).then_some(rest);
        let next = breaks.get(i + 1).copied().unwrap_or(len).min(len);
        let cut = [Some(most), rest].into_iter().flatten().find(|&c| c > start && c < next).unwrap_or_else(|| word_break(&whole, at).max(start)).min(len);
        texts.push(whole[start..cut].to_string());
        start = cut;
    }
    texts.push(whole[start..].to_string());
    texts
}

fn sentence_ends(text: &str) -> Vec<usize> {
    let mut ends = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((_, c)) = chars.next() {
        if matches!(c, '。' | '！' | '？') {
            if let Some(&(i, _)) = chars.peek() {
                ends.push(i);
            }
            continue;
        }
        if !matches!(c, '.' | '!' | '?') {
            continue;
        }
        while chars.next_if(|(_, c)| matches!(c, '"' | '\'' | ')' | ']' | '”' | '’') || is_marker(*c)).is_some() {}
        if chars.next_if(|(_, c)| c.is_whitespace()).is_none() {
            continue;
        }
        if let Some(&(i, next)) = chars.peek()
            && (next.is_uppercase() || is_marker(next))
        {
            ends.push(i);
        }
    }
    ends
}

fn word_break(text: &str, at: usize) -> usize {
    text.as_bytes()[..(at + 1).min(text.len())]
        .iter()
        .rposition(|&b| b == b' ')
        .map_or_else(|| (at..text.len()).find(|&i| text.is_char_boundary(i)).unwrap_or(text.len()), |space| space + 1)
}

fn parse_text_runs(marked: &str) -> Vec<TextRun> {
    let mut runs: Vec<TextRun> = Vec::new();
    let (mut script, mut math, mut italic) = (None, false, false);
    for c in marked.chars() {
        match c {
            MARK_SUP => script = Some(Script::Sup),
            MARK_SUB => script = Some(Script::Sub),
            MARK_SCRIPT_END => script = None,
            MARK_MATH => math = true,
            MARK_MATH_END => math = false,
            MARK_ITALIC => italic = true,
            MARK_ITALIC_END => italic = false,
            c => match runs.last_mut() {
                Some(run) if run.script == script && run.math == math && run.italic == italic => run.text.push(c),
                _ => runs.push(TextRun { text: c.to_string(), script, math, italic }),
            },
        }
    }
    runs
}

fn build_region(page: &PageData, piece: &RegionPiece, marked_text: &str, level: Option<u8>, block: usize) -> Option<Region> {
    let normalized = collapse(marked_text).replace('\u{00ad}', "-");
    let runs = parse_text_runs(normalized.trim());
    let text: String = runs.iter().map(|r| r.text.as_str()).collect();
    if text.trim().is_empty() {
        return None;
    }
    let ([x0, y0, x1, y1], left, top) = page.display_to_region_box(piece.bbox);
    Some(Region {
        page: page.index,
        block,
        x0,
        y0,
        x1,
        y1,
        size: piece.size,
        text,
        runs,
        level,
        room_up: 0.0,
        room_down: 0.0,
        room_left: 0.0,
        room_right: 0.0,
        left,
        top,
    })
}

/// Computes safe expansion margins (`room_up`, `room_down`, `room_left`, `room_right`) in upright
/// display space and projects the expanded box back to unrotated MediaBox coordinates so
/// `src/pdfview/regionBox.ts::onViewport` recovers the exact margins across all 4 page rotations.
fn compute_region_room(regions: &mut [Region], region_display: &[(usize, [f64; 4])], pages: &[PageData], page_obstacles: &[Vec<[f64; 4]>]) {
    let mut by_page: HashMap<usize, Vec<[f64; 4]>> = HashMap::new();
    for &(page_idx, dbox) in region_display {
        by_page.entry(page_idx).or_default().push(dbox);
    }
    for (p_idx, obs) in page_obstacles.iter().enumerate() {
        by_page.entry(p_idx).or_default().extend(obs.iter().copied());
    }

    for (r, &(page_idx, dbox)) in regions.iter_mut().zip(region_display) {
        let Some(page) = pages.get(page_idx) else {
            continue;
        };
        let page_w = if page.width.is_finite() {
            page.width.max(1.0)
        } else {
            1.0
        };
        let page_h = if page.height.is_finite() {
            page.height.max(1.0)
        } else {
            1.0
        };
        let top_limit = PAGE_EDGE_RATIO * page_h;
        let bot_limit = (1.0 - PAGE_EDGE_RATIO) * page_h;
        let left_limit = PAGE_EDGE_RATIO * page_w;
        let right_limit = (1.0 - PAGE_EDGE_RATIO) * page_w;

        let obstacles = by_page.get(&page_idx).map(Vec::as_slice).unwrap_or(&[]);
        let single_line = (dbox[3] - dbox[1]) <= 1.8 * r.size;
        let is_self =
            |ob: [f64; 4]| (ob[0] - dbox[0]).abs() < 0.5 && (ob[1] - dbox[1]).abs() < 0.5 && (ob[2] - dbox[2]).abs() < 0.5 && (ob[3] - dbox[3]).abs() < 0.5;

        // Compute horizontal room first (single-line regions widen sideways before expanding vertically),
        // then check vertical obstacles against the widened x-span so the combined box never covers a diagonal obstacle.
        let mut left_stop = left_limit;
        let mut right_stop = right_limit;
        if single_line {
            for &ob in obstacles {
                if is_self(ob) {
                    continue;
                }
                if ob[1] < dbox[3] && ob[3] > dbox[1] {
                    if ob[2] <= dbox[0] + 1.0 {
                        left_stop = left_stop.max(ob[2]);
                    } else if ob[0] >= dbox[2] - 1.0 {
                        right_stop = right_stop.min(ob[0]);
                    }
                }
            }
        }
        let (d_left, d_right) = if single_line {
            ((dbox[0] - left_stop).max(0.0), (right_stop - dbox[2]).max(0.0))
        } else {
            (0.0, 0.0)
        };
        let wide_x0 = dbox[0] - d_left;
        let wide_x1 = dbox[2] + d_right;

        let mut up_stop = top_limit;
        let mut down_stop = bot_limit;
        for &ob in obstacles {
            if is_self(ob) {
                continue;
            }
            if ob[0] < wide_x1 && ob[2] > wide_x0 {
                if ob[3] <= dbox[1] + 1.0 {
                    up_stop = up_stop.max(ob[3]);
                } else if ob[1] >= dbox[3] - 1.0 {
                    down_stop = down_stop.min(ob[1]);
                }
            }
        }
        let d_up = (dbox[1] - up_stop).max(0.0);
        let d_down = (down_stop - dbox[3]).max(0.0);
        let expanded_display = [wide_x0, dbox[1] - d_up, wide_x1, dbox[3] + d_down];
        let ([ox0, oy0, ox1, oy1], _, _) = page.display_to_region_box(expanded_display);
        r.room_left = (r.x0 - ox0).max(0.0);
        r.room_right = (ox1 - r.x1).max(0.0);
        r.room_up = (r.y0 - oy0).max(0.0);
        r.room_down = (oy1 - r.y1).max(0.0);
    }
}

fn reads_like_title(t: &str) -> bool {
    let lower = t.to_lowercase();
    (t.contains(' ') || !t.is_ascii())
        && !t.contains('_')
        && !lower.starts_with("microsoft word")
        && ![".pdf", ".dvi", ".doc", ".docx", ".tex"].iter().any(|e| lower.ends_with(e))
}

fn clamp_box(b: [f64; 4], w: f64, h: f64) -> [f64; 4] {
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 || b.iter().any(|v| !v.is_finite()) {
        return [0.0, 0.0, 0.0, 0.0];
    }
    let x0 = b[0].min(b[2]).clamp(0.0, w);
    let y0 = b[1].min(b[3]).clamp(0.0, h);
    let x1 = b[0].max(b[2]).clamp(x0, w);
    let y1 = b[1].max(b[3]).clamp(y0, h);
    [x0, y0, x1, y1]
}

fn expand_box(b: [f64; 4], pad: f64, w: f64, h: f64) -> [f64; 4] {
    clamp_box([b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad], w, h)
}

fn union_box(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]
}

fn box_area_f64(b: [f64; 4]) -> f64 {
    (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0)
}

fn boxes_intersect(a: [f64; 4], b: [f64; 4]) -> bool {
    a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]
}

fn point_in_box(x: f64, y: f64, b: [f64; 4]) -> bool {
    x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]
}

fn box_iou_f64(a: [f64; 4], b: [f64; 4]) -> f64 {
    let iw = (a[2].min(b[2]) - a[0].max(b[0])).max(0.0);
    let ih = (a[3].min(b[3]) - a[1].max(b[1])).max(0.0);
    let inter = iw * ih;
    let union = box_area_f64(a) + box_area_f64(b) - inter;
    if union <= 0.0 {
        0.0
    } else {
        inter / union
    }
}

fn containment_ratio(inner: [f64; 4], outer: [f64; 4]) -> f64 {
    let area = box_area_f64(inner);
    if area <= 0.0 {
        return 0.0;
    }
    let iw = (inner[2].min(outer[2]) - inner[0].max(outer[0])).max(0.0);
    let ih = (inner[3].min(outer[3]) - inner[1].max(outer[1])).max(0.0);
    (iw * ih) / area
}

fn has_glyphs_inside(glyphs: &[&PageGlyph], b: [f64; 4]) -> bool {
    glyphs.iter().any(|g| !g.ch.is_whitespace() && point_in_box(0.5 * (g.x0 + g.x1), 0.5 * (g.y0 + g.y1), b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_page(index: usize, width: f64, height: f64) -> PageData {
        PageData {
            index,
            width,
            height,
            view_box: [0.0, 0.0, width, height],
            media_box: [0.0, 0.0, width, height],
            rotation_deg: 0,
            glyphs: Vec::new(),
            non_text_boxes: Vec::new(),
            rules: Vec::new(),
        }
    }

    fn push_text(page: &mut PageData, text: &str, x0: f64, baseline_y: f64, size: f64, font: &str, italic: bool) {
        let mut x = x0;
        let adv = size * 0.55;
        for ch in text.chars() {
            let w = if ch == ' ' {
                size * 0.3
            } else if joins_without_space(ch) {
                size
            } else {
                adv
            };
            page.glyphs.push(PageGlyph {
                ch,
                x0: x,
                y0: baseline_y - size * 0.8,
                x1: x + w,
                y1: baseline_y + size * 0.2,
                cell_x0: x,
                cell_x1: x + w,
                baseline_y,
                font_size: size,
                font_name: font.to_string(),
                is_italic: italic,
                is_bold: false,
                is_monospace: font.contains("Mono") || font.contains("Courier"),
                is_symbolic: false,
                is_invisible: false,
                is_generated: false,
                angle_deg: 0.0,
            });
            x += w;
        }
    }

    fn push_vertical_col(page: &mut PageData, text: &str, cx: f64, y0: f64, size: f64) {
        let mut y = y0;
        for ch in text.chars() {
            page.glyphs.push(PageGlyph {
                ch,
                x0: cx - size * 0.5,
                y0: y,
                x1: cx + size * 0.5,
                y1: y + size,
                cell_x0: cx - size * 0.5,
                cell_x1: cx + size * 0.5,
                baseline_y: y + size * 0.85,
                font_size: size,
                font_name: "Ryumin-Light".to_string(),
                is_italic: false,
                is_bold: false,
                is_monospace: false,
                is_symbolic: false,
                is_invisible: false,
                is_generated: false,
                angle_deg: 0.0,
            });
            y += size * 1.05;
        }
    }

    fn lr(class: LayoutClass, bbox: [f64; 4], read_index: usize) -> LayoutRegion {
        LayoutRegion { class, score: 0.95, bbox, read_index }
    }

    #[test]
    fn figure_v2_src_roundtrip_and_validation() {
        let src = encode_figure_src("0123456789abcdef", 2, [102.54, 198.04, 498.5, 412.0]);
        assert_eq!(src, "pdf-figure:v2:0123456789abcdef/p2/1025-1980-4985-4120");
        let parsed = parse_figure_src(&src, "0123456789abcdef").expect("valid v2 src");
        assert_eq!(parsed.0, 2);
        assert_eq!(parsed.1, [102.5, 198.0, 498.5, 412.0]);

        // Wrong hash, legacy v1 format, inverted box, or extra segments must be rejected.
        assert_eq!(parse_figure_src(&src, "fedcba9876543210"), None);
        assert_eq!(parse_figure_src("pdf-figure:0123456789abcdef/12.0", "0123456789abcdef"), None);
        assert_eq!(parse_figure_src("pdf-figure:v2:0123456789abcdef/p2/500-100-500-200", "0123456789abcdef"), None);
        assert_eq!(parse_figure_src("pdf-figure:v2:0123456789abcdef/p2/100-200-300-400-500", "0123456789abcdef"), None);
    }

    #[test]
    fn vector_figure_emits_image_excludes_internal_labels_and_keeps_caption() {
        let mut page = mk_page(0, 612.0, 792.0);
        push_text(&mut page, "Introductory paragraph about operating systems.", 72.0, 120.0, 11.0, "Times", false);
        // Vector diagram graphics + embedded labels inside the figure box [120, 180, 480, 360].
        page.non_text_boxes.push([150.0, 200.0, 440.0, 340.0]);
        push_text(&mut page, "User mode", 130.0, 240.0, 9.0, "Helvetica", false);
        push_text(&mut page, "Kernel mode", 130.0, 290.0, 9.0, "Helvetica", false);
        push_text(&mut page, "Hardware", 260.0, 330.0, 9.0, "Helvetica", false);
        push_text(&mut page, "Figure 1-1. Where the operating system fits in.", 140.0, 385.0, 10.0, "Times", false);
        push_text(&mut page, "The user interface program is the lowest level.", 72.0, 430.0, 11.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::Text, [68.0, 105.0, 500.0, 130.0], 1),
            lr(LayoutClass::Image, [120.0, 180.0, 480.0, 360.0], 2),
            lr(LayoutClass::FigureTitle, [135.0, 370.0, 460.0, 395.0], 3),
            lr(LayoutClass::Text, [68.0, 415.0, 500.0, 440.0], 4),
        ]];

        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), Some("OS"), "abcd1234abcd1234").expect("assemble");
        assert_eq!(assembled.figures.len(), 1);
        assert_eq!(assembled.ir.blocks.len(), 4);
        assert_eq!(assembled.ir.blocks[0].kind, BlockKind::Paragraph);
        assert_eq!(assembled.ir.blocks[1].kind, BlockKind::Image);
        assert_eq!(assembled.ir.blocks[2].kind, BlockKind::Caption);
        assert!(assembled.ir.blocks[2].text.contains("Figure 1-1"));
        assert_eq!(assembled.ir.blocks[3].kind, BlockKind::Paragraph);

        let all_prose: String = assembled.ir.blocks.iter().map(|b| b.text.as_str()).collect::<Vec<_>>().join(" ");
        for label in ["User mode", "Kernel mode", "Hardware"] {
            assert!(!all_prose.contains(label), "figure label {label:?} leaked into prose: {all_prose}");
            assert!(!assembled.regions.iter().any(|r| r.text.contains(label)), "figure label {label:?} leaked into regions");
        }
    }

    #[test]
    fn decorative_text_box_without_non_text_graphics_is_not_treated_as_figure() {
        let mut page = mk_page(0, 500.0, 700.0);
        push_text(&mut page, "Chapter 1 Overview", 72.0, 100.0, 20.0, "Helvetica", false);
        push_text(&mut page, "Body paragraph text follows cleanly.", 72.0, 160.0, 11.0, "Times", false);
        // No `non_text_boxes`: PP-DocLayoutV3 falsely flagged the stylized heading as `Image`.
        let layouts = vec![vec![lr(LayoutClass::Image, [68.0, 78.0, 320.0, 112.0], 1), lr(LayoutClass::Text, [68.0, 145.0, 420.0, 170.0], 2)]];

        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "1111222233334444").expect("assemble");
        assert!(assembled.figures.is_empty(), "text-only box without graphics must not become a figure");
        assert!(assembled.ir.blocks.iter().any(|b| b.text.contains("Chapter 1 Overview")));
    }

    #[test]
    fn overlapping_figures_merge_and_edge_label_snaps_into_padding() {
        let mut page = mk_page(0, 612.0, 792.0);
        page.non_text_boxes.push([100.0, 200.0, 350.0, 350.0]);
        // Stray edge label 3pt outside the right edge of the detected figure box (like "persistent" on Fig 1-9).
        push_text(&mut page, "persistent", 353.0, 260.0, 8.0, "Helvetica", false);
        push_text(&mut page, "Paragraph below the diagram.", 72.0, 420.0, 11.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::Image, [100.0, 200.0, 260.0, 340.0], 1),
            lr(LayoutClass::Image, [240.0, 210.0, 350.0, 350.0], 2),
            lr(LayoutClass::Text, [68.0, 405.0, 480.0, 430.0], 3),
        ]];

        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "aaaa1111bbbb2222").expect("assemble");
        assert_eq!(assembled.figures.len(), 1, "overlapping figures should merge into one union box");
        let fb = assembled.figures[0].bbox;
        assert!(fb[2] > 380.0, "edge label 'persistent' should expand padded figure bbox right edge: {fb:?}");
        assert!(!assembled.ir.blocks.iter().any(|b| b.text.contains("persistent")), "edge label must not leak to prose");
    }

    #[test]
    fn vertical_japanese_reads_right_to_left_and_normalizes_vertical_punctuation() {
        let mut page = mk_page(0, 500.0, 700.0);
        // Rightmost column first, then left column, plus a small ruby column beside the first column.
        push_vertical_col(&mut page, "﹁日本語﹂の縦書き︑", 400.0, 80.0, 12.0);
        push_vertical_col(&mut page, "にほんご", 410.0, 92.0, 5.5); // ruby beside rightmost column
        // An ideographic space drawn upright is spacing inside the column, not a word space.
        push_vertical_col(&mut page, "正しく\u{3000}読める︒", 370.0, 80.0, 12.0);

        let layouts = vec![vec![lr(LayoutClass::VerticalText, [340.0, 70.0, 430.0, 320.0], 1)]];
        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "9999888877776666").expect("assemble");
        assert_eq!(assembled.ir.blocks.len(), 1);
        assert_eq!(assembled.ir.blocks[0].text, "「日本語」の縦書き、正しく読める。");
        assert!(assembled.regions.is_empty(), "vertical text pages omit horizontal Page view overlay regions");
    }

    #[test]
    fn two_column_math_scripts_hyphen_join_and_cross_column_merge() {
        let mut page = mk_page(0, 612.0, 792.0);
        // Intact "read-only" populates hyphen vocab; line-end "read-" + "only" MUST keep its hyphen,
        // while line-end "distri-" + "buted" (not in vocab) drops its hyphen.
        push_text(&mut page, "A read-only query uses read-", 50.0, 100.0, 10.0, "Times", false);
        push_text(&mut page, "only snapshots and distri-", 50.0, 114.0, 10.0, "Times", false);
        push_text(&mut page, "buted timestamps ", 50.0, 128.0, 10.0, "Times", false);
        // Plain Times italic inside `InlineFormula` proves `inline_formula_boxes` detection (not just math font!).
        push_text(&mut page, "t", 145.0, 128.0, 10.0, "Times", true);
        push_text(&mut page, "2", 152.0, 123.0, 6.5, "Times", false);
        push_text(&mut page, "i", 158.0, 131.0, 6.5, "Times", false);
        push_text(&mut page, " across", 166.0, 128.0, 10.0, "Times", false);
        // Right column continues the exact same sentence cleanly.
        push_text(&mut page, "multiple datacenters worldwide.", 320.0, 100.0, 10.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::Text, [45.0, 85.0, 280.0, 140.0], 1),
            lr(LayoutClass::InlineFormula, [143.0, 117.0, 164.0, 134.0], 2),
            lr(LayoutClass::Text, [315.0, 85.0, 560.0, 110.0], 3),
        ]];

        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "1234567890abcdef").expect("assemble");
        assert_eq!(assembled.ir.blocks.len(), 1, "cross-column split paragraph must merge into 1 IR block");
        let text = &assembled.ir.blocks[0].text;
        assert!(text.contains("uses read-only snapshots"), "line-broken vocab compound must keep hyphen: {text}");
        assert!(text.contains("distributed"), "line-break hyphen must rejoin: {text}");
        assert!(text.contains("across multiple datacenters worldwide."), "cross-column continuation merged: {text}");

        // Page view emits 2 physical regions sharing the same `block` index, with math, sup & sub runs preserved!
        assert_eq!(assembled.regions.len(), 2);
        assert_eq!(assembled.regions[0].block, assembled.regions[1].block);
        let all_runs: Vec<&TextRun> = assembled.regions.iter().flat_map(|r| r.runs.iter()).collect();
        assert!(all_runs.iter().any(|r| r.math && r.italic && r.text.contains('t')), "inline math italic run missing: {all_runs:?}");
        assert!(all_runs.iter().any(|r| r.script == Some(Script::Sup) && r.text.contains('2')), "superscript run missing: {all_runs:?}");
        assert!(all_runs.iter().any(|r| r.script == Some(Script::Sub) && r.text.contains('i')), "subscript run missing: {all_runs:?}");
    }

    #[test]
    fn gridded_and_booktabs_tables_reconstruct_rows_and_columns() {
        // Page 0: ruled grid table with a 2-line wrapped cell in row 2. Page 1: borderless booktabs table.
        let mut p0 = mk_page(0, 612.0, 792.0);
        for y in [100.0, 125.0, 165.0, 190.0] {
            p0.rules.push(PageRule { x0: 60.0, y0: y, x1: 420.0, y1: y + 1.0, horizontal: true });
        }
        for x in [60.0, 220.0, 420.0] {
            p0.rules.push(PageRule { x0: x, y0: 100.0, x1: x + 1.0, y1: 190.0, horizontal: false });
        }
        push_text(&mut p0, "Layer", 70.0, 116.0, 10.0, "Helvetica", false);
        push_text(&mut p0, "Role", 230.0, 116.0, 10.0, "Helvetica", false);
        push_text(&mut p0, "Kernel", 70.0, 141.0, 10.0, "Helvetica", false);
        push_text(&mut p0, "Hardware access", 230.0, 141.0, 10.0, "Helvetica", false);
        push_text(&mut p0, "and scheduling", 230.0, 155.0, 10.0, "Helvetica", false);
        push_text(&mut p0, "User", 70.0, 181.0, 10.0, "Helvetica", false);
        push_text(&mut p0, "Applications", 230.0, 181.0, 10.0, "Helvetica", false);

        let mut p1 = mk_page(1, 612.0, 792.0);
        // Only top and bottom booktabs rules (no vertical rules, no inner horizontal rules).
        p1.rules.push(PageRule { x0: 60.0, y0: 100.0, x1: 420.0, y1: 101.0, horizontal: true });
        p1.rules.push(PageRule { x0: 60.0, y0: 160.0, x1: 420.0, y1: 161.0, horizontal: true });
        push_text(&mut p1, "Metric", 70.0, 118.0, 10.0, "Times", false);
        push_text(&mut p1, "Mean", 220.0, 118.0, 10.0, "Times", false);
        push_text(&mut p1, "P99", 340.0, 118.0, 10.0, "Times", false);
        push_text(&mut p1, "Read", 70.0, 136.0, 10.0, "Times", false);
        push_text(&mut p1, "8.7ms", 220.0, 136.0, 10.0, "Times", false);
        push_text(&mut p1, "14.2ms", 340.0, 136.0, 10.0, "Times", false);
        push_text(&mut p1, "Write", 70.0, 154.0, 10.0, "Times", false);
        push_text(&mut p1, "12.1ms", 220.0, 154.0, 10.0, "Times", false);
        push_text(&mut p1, "21.9ms", 340.0, 154.0, 10.0, "Times", false);

        let layouts = vec![vec![lr(LayoutClass::Table, [58.0, 98.0, 422.0, 193.0], 1)], vec![lr(LayoutClass::Table, [58.0, 98.0, 422.0, 165.0], 1)]];
        let assembled = assemble(&[p0, p1], &layouts, &PdfMetadata::default(), Some("Tables"), "cafe1234cafe1234").expect("assemble");
        assert_eq!(assembled.ir.blocks.len(), 2);
        assert_eq!(
            assembled.ir.blocks[0].attrs.rows.as_ref(),
            Some(&vec![
                vec!["Layer".to_string(), "Role".to_string()],
                vec!["Kernel".to_string(), "Hardware access and scheduling".to_string()],
                vec!["User".to_string(), "Applications".to_string()],
            ])
        );
        assert_eq!(
            assembled.ir.blocks[1].attrs.rows.as_ref(),
            Some(&vec![
                vec!["Metric".to_string(), "Mean".to_string(), "P99".to_string()],
                vec!["Read".to_string(), "8.7ms".to_string(), "14.2ms".to_string()],
                vec!["Write".to_string(), "12.1ms".to_string(), "21.9ms".to_string()],
            ])
        );

        // 2-row gridded table (only 3 horizontal rules + interior vertical rule) with a wrapped cell in row 2.
        let mut p2 = mk_page(2, 612.0, 792.0);
        for y in [100.0, 125.0, 165.0] {
            p2.rules.push(PageRule { x0: 60.0, y0: y, x1: 420.0, y1: y + 1.0, horizontal: true });
        }
        for x in [60.0, 220.0, 420.0] {
            p2.rules.push(PageRule { x0: x, y0: 100.0, x1: x + 1.0, y1: 165.0, horizontal: false });
        }
        push_text(&mut p2, "Key", 70.0, 116.0, 10.0, "Helvetica", false);
        push_text(&mut p2, "Description", 230.0, 116.0, 10.0, "Helvetica", false);
        push_text(&mut p2, "Mode", 70.0, 141.0, 10.0, "Helvetica", false);
        push_text(&mut p2, "Wraps onto", 230.0, 141.0, 10.0, "Helvetica", false);
        push_text(&mut p2, "second line", 230.0, 155.0, 10.0, "Helvetica", false);
        let a2 = assemble(&[p2], &[vec![lr(LayoutClass::Table, [58.0, 98.0, 422.0, 168.0], 1)]], &PdfMetadata::default(), None, "cafe1234cafe1234")
            .expect("2-row gridded table");
        assert_eq!(
            a2.ir.blocks[0].attrs.rows.as_ref(),
            Some(&vec![vec!["Key".to_string(), "Description".to_string()], vec!["Mode".to_string(), "Wraps onto second line".to_string()],])
        );
    }

    #[test]
    fn running_chrome_and_invisible_glyphs_dropped_and_empty_returns_no_text() {
        let mut page = mk_page(0, 612.0, 792.0);
        push_text(&mut page, "RUNNING HEADER", 200.0, 40.0, 9.0, "Times", false);
        push_text(&mut page, "42", 300.0, 760.0, 9.0, "Times", false);
        push_text(&mut page, "hidden", 100.0, 200.0, 10.0, "Times", false);
        for g in page.glyphs.iter_mut().rev().take(6) {
            g.is_invisible = true;
        }
        let layouts = vec![vec![
            lr(LayoutClass::Header, [180.0, 25.0, 400.0, 50.0], 1),
            lr(LayoutClass::Number, [290.0, 745.0, 330.0, 770.0], 2),
            lr(LayoutClass::Text, [90.0, 185.0, 300.0, 215.0], 3),
        ]];
        assert_eq!(assemble(&[page], &layouts, &PdfMetadata::default(), None, "deadbeefdeadbeef").err(), Some(msg!("pdf.noText")));

        // Image-only PDF (valid figure, zero prose blocks) and empty page list also return `pdf.noText`.
        let mut img_only = mk_page(0, 612.0, 792.0);
        img_only.non_text_boxes.push([100.0, 100.0, 400.0, 300.0]);
        assert_eq!(
            assemble(&[img_only], &[vec![lr(LayoutClass::Image, [100.0, 100.0, 400.0, 300.0], 1)]], &PdfMetadata::default(), None, "deadbeefdeadbeef").err(),
            Some(msg!("pdf.noText"))
        );
        assert_eq!(assemble(&[], &[], &PdfMetadata::default(), None, "deadbeefdeadbeef").err(), Some(msg!("pdf.noText")));

        // Searchable OCR scan (all glyphs rendered invisibly with `3 Tr`, zero visible text) must still extract prose.
        let mut ocr = mk_page(0, 612.0, 792.0);
        push_text(&mut ocr, "Scanned page recognized by OCR.", 72.0, 140.0, 11.0, "Times", false);
        for g in &mut ocr.glyphs {
            g.is_invisible = true;
        }
        let ocr_res =
            assemble(&[ocr], &[vec![lr(LayoutClass::Text, [68.0, 125.0, 360.0, 150.0], 1)]], &PdfMetadata::default(), None, "deadbeefdeadbeef").expect("ocr");
        assert_eq!(ocr_res.ir.blocks[0].text, "Scanned page recognized by OCR.");
        assert_eq!(ocr_res.regions[0].text, "Scanned page recognized by OCR.");
    }

    #[test]
    fn ungriddable_table_fallback_metadata_priority_headings_and_algorithm_code() {
        let mut page = mk_page(0, 612.0, 792.0);
        push_text(&mut page, "Distributed Consensus Design", 72.0, 80.0, 18.0, "Helvetica", false);
        push_text(&mut page, "1.2 Architecture", 72.0, 130.0, 13.0, "Helvetica", false);
        push_text(&mut page, "Single column table text.", 72.0, 180.0, 10.0, "Times", false);
        push_text(&mut page, "fn commit() {", 72.0, 230.0, 10.0, "Times", false);
        push_text(&mut page, "  apply();", 72.0, 245.0, 10.0, "Times", false);
        push_text(&mut page, "}", 72.0, 260.0, 10.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::DocTitle, [68.0, 60.0, 420.0, 92.0], 1),
            lr(LayoutClass::ParagraphTitle, [68.0, 114.0, 260.0, 138.0], 2),
            lr(LayoutClass::Table, [68.0, 166.0, 280.0, 190.0], 3),
            lr(LayoutClass::Algorithm, [68.0, 215.0, 260.0, 270.0], 4),
        ]];
        let meta = PdfMetadata { title: Some("Meta Title Here".into()), author: Some("Jane Doe".into()), created: Some("2026-11-29".into()) };
        let assembled = assemble(std::slice::from_ref(&page), &layouts, &meta, Some("Fallback"), "0011223344556677").expect("assemble");
        // DocTitle wins over meta.title and fallback_title; author & published_at preserved.
        assert_eq!(assembled.ir.meta.title.as_deref(), Some("Distributed Consensus Design"));
        assert_eq!(assembled.ir.meta.author.as_deref(), Some("Jane Doe"));
        assert_eq!(assembled.ir.meta.published_at.as_deref(), Some("2026-11-29"));
        // Headings levels: DocTitle=1, "1.2 Architecture"=3.
        assert_eq!((&assembled.ir.blocks[0].kind, assembled.ir.blocks[0].attrs.level), (&BlockKind::Heading, Some(1)));
        assert_eq!((&assembled.ir.blocks[1].kind, assembled.ir.blocks[1].attrs.level), (&BlockKind::Heading, Some(3)));
        // 1-column Table falls back to Paragraph and emits a Region.
        assert_eq!(assembled.ir.blocks[2].kind, BlockKind::Paragraph);
        assert_eq!(assembled.ir.blocks[2].text, "Single column table text.");
        assert!(assembled.regions.iter().any(|r| r.text == "Single column table text."));
        // Algorithm becomes Code preserving line breaks and indentation, and omits Region.
        assert_eq!(assembled.ir.blocks[3].kind, BlockKind::Code);
        assert_eq!(assembled.ir.blocks[3].text, "fn commit() {\n  apply();\n}");
        assert!(!assembled.regions.iter().any(|r| r.text.contains("fn commit")));

        // Metadata fallback chain without DocTitle: reads_like_title(meta.title) -> fallback_title -> first_prose; bad titles/authors filtered.
        let mut p2 = mk_page(0, 612.0, 792.0);
        push_text(&mut p2, "Plain body paragraph.", 72.0, 100.0, 10.0, "Times", false);
        let l2 = vec![vec![lr(LayoutClass::Text, [68.0, 85.0, 300.0, 110.0], 1)]];
        let a_meta = assemble(std::slice::from_ref(&p2), &l2, &meta, Some("Fallback"), "0011223344556677").expect("meta title");
        assert_eq!(a_meta.ir.meta.title.as_deref(), Some("Meta Title Here"));

        let bad_meta = PdfMetadata { title: Some("Microsoft Word - draft.docx".into()), author: Some("admin".into()), created: None };
        let a_fb = assemble(std::slice::from_ref(&p2), &l2, &bad_meta, Some("Fallback Name"), "0011223344556677").expect("fallback title");
        assert_eq!(a_fb.ir.meta.title.as_deref(), Some("Fallback Name"));
        assert_eq!(a_fb.ir.meta.author, None);

        let a_first = assemble(&[p2], &l2, &bad_meta, None, "0011223344556677").expect("first prose title");
        assert_eq!(a_first.ir.meta.title.as_deref(), Some("Plain body paragraph."));
    }

    #[test]
    fn nan_negative_inverted_and_oversized_inputs_do_not_panic() {
        // Negative / NaN page dimensions + NaN bbox + inverted table glyph + 1e9 table width must never panic.
        let mut p_bad = mk_page(0, -10.0, f64::NAN);
        push_text(&mut p_bad, "Safe text", 10.0, 20.0, 10.0, "Times", false);
        p_bad.glyphs[0].x0 = 30.0;
        p_bad.glyphs[0].x1 = 10.0; // inverted x0 > x1
        let layouts_bad = vec![vec![lr(LayoutClass::Image, [f64::NAN, 0.0, 100.0, 100.0], 1), lr(LayoutClass::Table, [0.0, 0.0, 1e9, 200.0], 2)]];
        let _ = assemble(&[p_bad], &layouts_bad, &PdfMetadata::default(), None, "0000111122223333");

        // Inverted glyph in a real borderless table must not panic in `find_column_gutters`.
        let mut p_tbl = mk_page(0, 612.0, 792.0);
        push_text(&mut p_tbl, "ColA", 50.0, 100.0, 10.0, "Times", false);
        push_text(&mut p_tbl, "ColB", 200.0, 100.0, 10.0, "Times", false);
        p_tbl.glyphs[0].x0 = 80.0;
        p_tbl.glyphs[0].x1 = 40.0;
        let _ = assemble(&[p_tbl], &[vec![lr(LayoutClass::Table, [40.0, 80.0, 300.0, 140.0], 1)]], &PdfMetadata::default(), None, "0000111122223333");
        assert_eq!(clamp_box([f64::NAN, 10.0, 50.0, 50.0], 100.0, 100.0), [0.0, 0.0, 0.0, 0.0]);
        assert_eq!(clamp_box([10.0, 10.0, 50.0, 50.0], -5.0, 100.0), [0.0, 0.0, 0.0, 0.0]);
    }

    #[test]
    fn split_piece_texts_handles_soft_hyphen_shrink_and_sentence_boundaries() {
        let mk_piece = |text: &str| RegionPiece {
            page_idx: 0,
            bbox: [0.0, 0.0, 100.0, 20.0],
            lines: vec![TextLine { text: text.into(), marked: text.into(), x0: 0.0, y0: 0.0, x1: 100.0, y1: 20.0, size: 10.0, monospace: false }],
            size: 10.0,
            vertical: false,
        };
        // Soft hyphen (2 bytes) + 1-byte ASCII shrinks `whole.len()` below recorded break offset; must not underflow.
        let pieces = vec![mk_piece("foo\u{00ad}"), mk_piece("s")];
        let out = split_piece_texts(&pieces, &HashSet::new());
        assert_eq!(out.concat(), "foos");

        // Multi-sentence English split moves the split sentence whole to the side holding most of it.
        let en = vec![
            mk_piece("First sentence ends cleanly. Second sentence begins on piece one and continues"),
            mk_piece("briefly here. Third sentence lives completely on piece two."),
        ];
        let out_en = split_piece_texts(&en, &HashSet::new());
        assert_eq!(out_en[0].trim(), "First sentence ends cleanly. Second sentence begins on piece one and continues briefly here.");
        assert_eq!(out_en[1].trim(), "Third sentence lives completely on piece two.");

        // Multi-sentence Japanese split respects `。` boundaries cleanly on UTF-8 char boundaries.
        let ja = vec![mk_piece("最初の文です。二番目の文の大部分がここにあり"), mk_piece("ます。三番目の文です。")];
        let out_ja = split_piece_texts(&ja, &HashSet::new());
        assert_eq!(out_ja[0], "最初の文です。二番目の文の大部分がここにあります。");
        assert_eq!(out_ja[1], "三番目の文です。");
    }

    #[test]
    fn figure_transitive_merge_caption_overlap_padding_trim_chrome_exclusion_and_orphan_order() {
        let mut page = mk_page(0, 612.0, 792.0);
        page.non_text_boxes.push([100.0, 100.0, 350.0, 200.0]);
        // Running header sits 2pt above the figure: must NOT be snapped into figure, and padding must trim at y=98!
        push_text(&mut page, "HEADER", 150.0, 94.0, 9.0, "Helvetica", false);
        // Caption overlaps bottom 3pt of figure box: caption must win over figure suppression!
        push_text(&mut page, "Figure 2. Overlapping caption.", 120.0, 202.0, 10.0, "Times", false);
        // Main body with high read_index (simulating dropped earlier chrome boxes).
        push_text(&mut page, "Main prose paragraph.", 72.0, 300.0, 11.0, "Times", false);
        // Orphan prose below main body (outside all layout regions).
        push_text(&mut page, "Orphan trailing note.", 72.0, 420.0, 11.0, "Times", false);

        // Figures A [100..180], C [270..350], and bridge B [170..280] arrive in [A, C, B] order -> transitive 1 union box!
        let layouts = vec![vec![
            lr(LayoutClass::Header, [140.0, 82.0, 260.0, 98.0], 1),
            lr(LayoutClass::Image, [100.0, 100.0, 180.0, 200.0], 5),
            lr(LayoutClass::Image, [270.0, 100.0, 350.0, 200.0], 7),
            lr(LayoutClass::Image, [170.0, 100.0, 280.0, 200.0], 6),
            lr(LayoutClass::FigureTitle, [115.0, 195.0, 340.0, 212.0], 8),
            lr(LayoutClass::Text, [68.0, 285.0, 420.0, 315.0], 9),
        ]];

        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "1122334455667788").expect("assemble");
        assert_eq!(assembled.figures.len(), 1, "A, C, and bridge B must merge transitively into 1 figure");
        let fb = assembled.figures[0].bbox;
        assert!(fb[0] <= 100.0 && fb[2] >= 350.0, "merged figure must span A..C: {fb:?}");
        assert!(fb[1] >= 98.0, "figure top padding must trim at header bottom y=98 (got {fb:?})");
        assert!(assembled.ir.blocks.iter().any(|b| b.kind == BlockKind::Caption && b.text.contains("Figure 2. Overlapping caption.")));
        let texts: Vec<&str> = assembled.ir.blocks.iter().filter(|b| b.kind != BlockKind::Image).map(|b| b.text.as_str()).collect();
        let main_pos = texts.iter().position(|t| t.contains("Main prose")).expect("main prose");
        let orphan_pos = texts.iter().position(|t| t.contains("Orphan trailing")).expect("orphan prose");
        assert!(orphan_pos > main_pos, "orphan below main prose must appear after main prose: {texts:?}");
    }

    #[test]
    fn booktabs_four_rules_subsplit_math_trailing_space_and_listitem_region_text_align() {
        let mut page = mk_page(0, 612.0, 792.0);
        // 4-rule booktabs table (\toprule, \cmidrule, \midrule, \bottomrule) with 2 unruled data rows.
        for y in [80.0, 98.0, 114.0, 158.0] {
            page.rules.push(PageRule { x0: 60.0, y0: y, x1: 420.0, y1: y + 1.0, horizontal: true });
        }
        push_text(&mut page, "Metric", 70.0, 92.0, 10.0, "Times", false);
        push_text(&mut page, "Latency", 240.0, 92.0, 10.0, "Times", false);
        push_text(&mut page, "Read", 70.0, 130.0, 10.0, "Times", false);
        push_text(&mut page, "8ms", 240.0, 130.0, 10.0, "Times", false);
        push_text(&mut page, "Write", 70.0, 148.0, 10.0, "Times", false);
        push_text(&mut page, "12ms", 240.0, 148.0, 10.0, "Times", false);

        // Math glyph followed by trailing space on line 1 + continuation on line 2 -> Block.text == Region.text!
        push_text(&mut page, "Value ", 70.0, 220.0, 10.0, "Times", false);
        push_text(&mut page, "x ", 106.0, 220.0, 10.0, "CMMI10", true);
        push_text(&mut page, "equals zero.", 70.0, 234.0, 10.0, "Times", false);

        // Multi-token inline formula `For x + y = 0 we have`: internal spaces stay inside ONE contiguous math span,
        // while boundary spaces stay outside math.
        push_text(&mut page, "For ", 70.0, 320.0, 10.0, "Times", false);
        push_text(&mut page, "x", 96.0, 320.0, 10.0, "CMMI10", true);
        push_text(&mut page, " + ", 102.0, 320.0, 10.0, "CMR10", false);
        push_text(&mut page, "y", 120.0, 320.0, 10.0, "CMMI10", true);
        push_text(&mut page, " = 0", 126.0, 320.0, 10.0, "CMR10", false);
        push_text(&mut page, " we have.", 152.0, 320.0, 10.0, "Times", false);

        // Bullet list items (plain + symbolic-font LaTeX `•` and `-`): Block.text and Region.text must both match!
        push_text(&mut page, "• First bullet point.", 70.0, 280.0, 10.0, "Times", false);
        push_text(&mut page, "•", 70.0, 360.0, 10.0, "CMSY10", false);
        push_text(&mut page, " Symbolic bullet item.", 80.0, 360.0, 10.0, "Times", false);
        push_text(&mut page, "-", 70.0, 390.0, 10.0, "CMSY10", false);
        push_text(&mut page, " Symbolic dash item.", 80.0, 390.0, 10.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::Table, [58.0, 78.0, 422.0, 162.0], 1),
            lr(LayoutClass::Text, [65.0, 205.0, 300.0, 242.0], 2),
            lr(LayoutClass::Text, [65.0, 265.0, 300.0, 290.0], 3),
            lr(LayoutClass::Text, [65.0, 305.0, 320.0, 330.0], 4),
            lr(LayoutClass::InlineFormula, [95.0, 309.0, 151.0, 323.0], 5),
            lr(LayoutClass::Text, [65.0, 348.0, 300.0, 370.0], 6),
            lr(LayoutClass::Text, [65.0, 378.0, 300.0, 400.0], 7),
        ]];
        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "aabbccddeeff0011").expect("assemble");
        assert_eq!(
            assembled.ir.blocks[0].attrs.rows.as_ref(),
            Some(&vec![
                vec!["Metric".to_string(), "Latency".to_string()],
                vec!["Read".to_string(), "8ms".to_string()],
                vec!["Write".to_string(), "12ms".to_string()],
            ])
        );
        assert_eq!(assembled.ir.blocks[1].text, "Value x equals zero.");
        assert_eq!(assembled.regions[0].text, assembled.ir.blocks[1].text);
        assert_eq!(assembled.regions[0].translated_text(), "Value  equals zero.");
        let x_math: String = assembled.regions[0].runs.iter().filter(|r| r.math).map(|r| r.text.as_str()).collect();
        assert_eq!(x_math, "x", "trailing space must not be trapped inside math run: {:?}", assembled.regions[0].runs);
        assert_eq!(assembled.ir.blocks[2].kind, BlockKind::ListItem);
        assert_eq!(assembled.ir.blocks[2].text, "First bullet point.");
        assert_eq!(assembled.regions[1].text, "First bullet point.");

        let formula_reg = &assembled.regions[2];
        assert_eq!(formula_reg.text, "For x + y = 0 we have.");
        assert_eq!(formula_reg.translated_text(), "For  we have.");
        // Count contiguous `math == true` run groups: must be 1 (`x + y = 0`), not shattered at spaces!
        let math_groups = formula_reg.runs.chunk_by(|a, b| a.math == b.math).filter(|g| g[0].math).count();
        assert_eq!(math_groups, 1, "inline formula must stay one contiguous math span: {:?}", formula_reg.runs);
        let formula_math: String = formula_reg.runs.iter().filter(|r| r.math).map(|r| r.text.as_str()).collect();
        assert_eq!(formula_math, "x + y = 0");

        // Symbolic-flag CJK/custom prose font must NOT be misclassified as math (must remain translatable!).
        let mut cjk = mk_page(0, 612.0, 792.0);
        push_text(&mut cjk, "日本語の本文です。", 72.0, 120.0, 11.0, "YuMincho-Regular", false);
        for g in &mut cjk.glyphs {
            g.is_symbolic = true;
        }
        let cjk_assembled =
            assemble(&[cjk], &[vec![lr(LayoutClass::Text, [68.0, 105.0, 300.0, 130.0], 1)]], &PdfMetadata::default(), None, "aabbccddeeff0011").expect("cjk");
        assert_eq!(cjk_assembled.regions[0].translated_text(), "日本語の本文です。");
        assert!(cjk_assembled.regions[0].runs.iter().all(|r| !r.math));

        assert_eq!(assembled.ir.blocks[4].kind, BlockKind::ListItem);
        assert_eq!(assembled.ir.blocks[4].text, "Symbolic bullet item.");
        assert_eq!(assembled.regions[3].text, "Symbolic bullet item.");
        assert_eq!(assembled.ir.blocks[5].kind, BlockKind::ListItem);
        assert_eq!(assembled.ir.blocks[5].text, "Symbolic dash item.");
        assert_eq!(assembled.regions[4].text, "Symbolic dash item.");
    }

    #[test]
    fn compute_region_room_respects_obstacles_single_line_and_rotation() {
        let mut page = mk_page(0, 600.0, 800.0);
        // Header at y=[40, 60], single-line heading at y=[100, 114], code block at y=[160, 220], multi-line para at y=[260, 310].
        push_text(&mut page, "RUNNING HEADER", 100.0, 55.0, 9.0, "Times", false);
        push_text(&mut page, "Section Title", 100.0, 110.0, 12.0, "Times", false);
        push_text(&mut page, "let x = 1;", 100.0, 175.0, 10.0, "Courier", false);
        push_text(&mut page, "let y = 2;", 100.0, 195.0, 10.0, "Courier", false);
        push_text(&mut page, "Multi line paragraph first line here.", 100.0, 270.0, 10.0, "Times", false);
        push_text(&mut page, "Second line of the same paragraph.", 100.0, 295.0, 10.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::Header, [90.0, 40.0, 300.0, 60.0], 1),
            lr(LayoutClass::ParagraphTitle, [95.0, 98.0, 260.0, 116.0], 2),
            lr(LayoutClass::Text, [95.0, 160.0, 260.0, 205.0], 3),
            lr(LayoutClass::Text, [95.0, 255.0, 340.0, 305.0], 4),
        ]];
        let assembled = assemble(&[page], &layouts, &PdfMetadata::default(), None, "1111000011110000").expect("assemble");
        assert_eq!(assembled.regions.len(), 2);
        let heading = &assembled.regions[0];
        let para = &assembled.regions[1];
        // Heading stops above at header bottom (60) and below at code block top (~167); single-line gets side room!
        assert!(heading.room_up > 30.0 && heading.room_up < 45.0, "heading.room_up={}", heading.room_up);
        assert!(heading.room_down > 45.0 && heading.room_down < 65.0, "heading.room_down={}", heading.room_down);
        assert!(heading.room_left > 50.0 && heading.room_right > 200.0, "single-line side room: L={} R={}", heading.room_left, heading.room_right);
        // Multi-line paragraph gets vertical room (stopped above by code block) and zero horizontal side room.
        assert!(para.room_up > 50.0 && para.room_up < 80.0, "para.room_up={}", para.room_up);
        assert_eq!((para.room_left, para.room_right), (0.0, 0.0));

        // Diagonal figure below-right of a single-line heading must constrain the combined expanded box!
        let mut diag = mk_page(0, 600.0, 800.0);
        push_text(&mut diag, "Short Heading", 100.0, 110.0, 12.0, "Times", false);
        diag.non_text_boxes.push([300.0, 150.0, 500.0, 300.0]);
        let diag_layouts = vec![vec![lr(LayoutClass::ParagraphTitle, [95.0, 96.0, 220.0, 115.0], 1), lr(LayoutClass::Image, [300.0, 150.0, 500.0, 300.0], 2)]];
        let diag_res = assemble(&[diag], &diag_layouts, &PdfMetadata::default(), None, "1111000011110000").expect("diag");
        let h = &diag_res.regions[0];
        assert!(h.x1 + h.room_right > 300.0, "heading widens right: {}", h.x1 + h.room_right);
        assert!(h.y1 + h.room_down <= 150.0, "combined expanded box must not cover diagonal figure at y=150: y1+down={}", h.y1 + h.room_down);

        // 90-deg rotated page: single-line display heading at display y=[100..112] gets rotated room_up/down -> MediaBox room_left/right.
        let mut rot = PageData {
            index: 5, // non-zero page.index also verifies C1 (page_idx != page.index)!
            width: 800.0,
            height: 600.0,
            view_box: [0.0, 0.0, 600.0, 800.0],
            media_box: [0.0, 0.0, 600.0, 800.0],
            rotation_deg: 90,
            glyphs: Vec::new(),
            non_text_boxes: Vec::new(),
            rules: Vec::new(),
        };
        push_text(&mut rot, "Rotated Heading", 200.0, 110.0, 12.0, "Times", false);
        let rot_res =
            assemble(&[rot], &[vec![lr(LayoutClass::ParagraphTitle, [195.0, 98.0, 350.0, 116.0], 1)]], &PdfMetadata::default(), None, "1111000011110000")
                .expect("assemble rotated");
        assert_eq!(rot_res.regions.len(), 1);
        assert_eq!(rot_res.regions[0].page, 5);
        // Under 90-deg CW rotation, display up/down maps to MediaBox left/right (`room_left`/`room_right`), and display side room maps to `room_up`/`room_down`!
        assert!(rot_res.regions[0].room_left > 60.0 && rot_res.regions[0].room_right > 400.0, "rot={:?}", rot_res.regions[0]);
        assert!(rot_res.regions[0].room_up > 150.0 && rot_res.regions[0].room_down > 100.0, "rot={:?}", rot_res.regions[0]);
    }

    #[test]
    fn multi_panel_figures_merge_and_absorb_bare_subfigure_markers() {
        // Case 1: 3 side-by-side figure panels (9pt gaps) + bare `(a)`..`(f)` FigureTitle markers + shared caption.
        let mut p1 = mk_page(0, 540.0, 720.0);
        p1.non_text_boxes.push([85.0, 345.0, 196.0, 446.0]);
        p1.non_text_boxes.push([205.0, 344.0, 358.0, 446.0]);
        p1.non_text_boxes.push([368.0, 362.0, 444.0, 445.0]);
        let markers = [("(a)", 94.0), ("(b)", 153.0), ("(c)", 214.0), ("(d)", 276.0), ("(e)", 336.0), ("(f)", 402.0)];
        let mut layouts1 = vec![
            lr(LayoutClass::Image, [85.0, 345.0, 196.0, 446.0], 1),
            lr(LayoutClass::Image, [205.0, 344.0, 358.0, 446.0], 4),
            lr(LayoutClass::Image, [368.0, 362.0, 444.0, 445.0], 8),
        ];
        for (idx, (label, x)) in markers.iter().enumerate() {
            push_text(&mut p1, label, *x, 460.0, 8.5, "Helvetica", false);
            layouts1.push(lr(LayoutClass::FigureTitle, [*x - 1.0, 452.0, *x + 16.0, 462.0], 2 + idx));
        }
        push_text(&mut p1, "Figure 1-3. An early batch system.", 122.0, 484.0, 9.0, "Times", false);
        layouts1.push(lr(LayoutClass::FigureTitle, [120.0, 475.0, 408.0, 490.0], 20));

        let res1 = assemble(&[p1], &[layouts1], &PdfMetadata::default(), None, "1111222233334444").expect("p1");
        assert_eq!(res1.figures.len(), 1, "3 horizontal panels must merge into 1 figure: {:?}", res1.figures);
        assert!(res1.figures[0].bbox[3] >= 462.0, "merged figure bbox must include absorbed (a)..(f): {:?}", res1.figures[0].bbox);
        assert_eq!(res1.ir.blocks.len(), 2, "must emit only 1 Image + 1 real Caption: {:?}", res1.ir.blocks);
        assert_eq!(res1.ir.blocks[0].kind, BlockKind::Image);
        assert_eq!(res1.ir.blocks[1].kind, BlockKind::Caption);
        assert_eq!(res1.ir.blocks[1].text, "Figure 1-3. An early batch system.");
        assert_eq!(res1.regions.len(), 1, "no standalone (a)..(f) Page view regions: {:?}", res1.regions);

        // Case 2: 2 wider panels (55pt gap) of uneven height sharing one spanning caption + `(a)`/`(b)` markers.
        let mut p2 = mk_page(0, 540.0, 720.0);
        p2.non_text_boxes.push([115.0, 379.0, 233.0, 429.0]);
        p2.non_text_boxes.push([289.0, 379.0, 415.0, 451.0]);
        push_text(&mut p2, "(a)", 170.0, 461.0, 8.5, "Helvetica", false);
        push_text(&mut p2, "(b)", 347.0, 461.0, 8.5, "Helvetica", false);
        push_text(&mut p2, "Figure 1-22. (a) Before mount. (b) After mount.", 121.0, 484.0, 9.0, "Times", false);
        let layouts2 = vec![
            lr(LayoutClass::Image, [115.0, 379.0, 233.0, 429.0], 1),
            lr(LayoutClass::FigureTitle, [169.0, 453.0, 185.0, 463.0], 2),
            lr(LayoutClass::Image, [289.0, 379.0, 415.0, 451.0], 3),
            lr(LayoutClass::FigureTitle, [346.0, 453.0, 362.0, 463.0], 4),
            lr(LayoutClass::FigureTitle, [120.0, 476.0, 402.0, 488.0], 5),
        ];
        let res2 = assemble(&[p2], &[layouts2], &PdfMetadata::default(), None, "1111222233334444").expect("p2");
        assert_eq!(res2.figures.len(), 1, "shared-caption panels must merge into 1 figure");
        assert_eq!(res2.ir.blocks.len(), 2, "must absorb both (a) and (b) markers");

        // Boundary 1: Two separate 2-column figures with independent captions MUST stay 2 figures
        // across both an 18pt ACM/IEEE gutter and a 7pt gutter where +4pt padding causes box overlap.
        for right_x0 in [315.0, 304.0] {
            let mut p3 = mk_page(0, 612.0, 792.0);
            p3.non_text_boxes.push([50.0, 200.0, 297.0, 320.0]);
            p3.non_text_boxes.push([right_x0, 200.0, 562.0, 320.0]);
            push_text(&mut p3, "Figure 1. Left column chart.", 55.0, 340.0, 9.0, "Times", false);
            push_text(&mut p3, "Figure 2. Right column chart.", right_x0 + 5.0, 340.0, 9.0, "Times", false);
            let layouts3 = vec![
                lr(LayoutClass::Image, [50.0, 200.0, 297.0, 320.0], 1),
                lr(LayoutClass::FigureTitle, [52.0, 330.0, 292.0, 345.0], 2),
                lr(LayoutClass::Image, [right_x0, 200.0, 562.0, 320.0], 3),
                lr(LayoutClass::FigureTitle, [right_x0 + 2.0, 330.0, 558.0, 345.0], 4),
            ];
            let res3 = assemble(&[p3], &[layouts3], &PdfMetadata::default(), None, "1111222233334444").expect("p3");
            assert_eq!(res3.figures.len(), 2, "independent 2-column figures (right_x0={right_x0}) must not merge");
        }

        // Boundary 2: Uneven-height panels must NOT merge (across both a 3pt close gap and a 7pt post-padding gap)
        // if their 2D union would engulf prose under the shorter panel, and a corner equation number `(1)`
        // must NOT be absorbed if the union would engulf an adjacent standalone `InlineFormula`.
        for right_x0 in [300.0, 304.0] {
            let mut p5 = mk_page(0, 612.0, 792.0);
            p5.non_text_boxes.push([50.0, 100.0, 297.0, 300.0]);
            p5.non_text_boxes.push([right_x0, 100.0, 562.0, 200.0]);
            push_text(&mut p5, "Right column paragraph under shorter figure.", right_x0 + 6.0, 240.0, 10.0, "Times", false);
            push_text(&mut p5, "E = mc2", 120.0, 318.0, 10.0, "Times", false);
            push_text(&mut p5, "(1)", 278.0, 318.0, 10.0, "Times", false);
            let layouts5 = vec![
                lr(LayoutClass::Image, [50.0, 100.0, 297.0, 300.0], 1),
                lr(LayoutClass::Image, [right_x0, 100.0, 562.0, 200.0], 2),
                lr(LayoutClass::Text, [right_x0 + 2.0, 225.0, 560.0, 250.0], 3),
                lr(LayoutClass::InlineFormula, [115.0, 308.0, 260.0, 324.0], 4),
                lr(LayoutClass::Text, [275.0, 308.0, 295.0, 324.0], 5),
            ];
            let res5 = assemble(&[p5], &[layouts5], &PdfMetadata::default(), None, "1111222233334444").expect("p5");
            assert_eq!(res5.figures.len(), 2, "uneven panels (right_x0={right_x0}) must not merge across prose below shorter panel");
            let texts5: String = res5.ir.blocks.iter().map(|b| b.text.as_str()).collect::<Vec<_>>().join(" | ");
            assert!(texts5.contains("Right column paragraph"), "prose under shorter panel must survive: {texts5}");
            assert!(texts5.contains("E = mc2"), "standalone InlineFormula next to equation number (1) must survive: {texts5}");
            assert!(texts5.contains("(1)"), "equation number (1) itself must stay unabsorbed: {texts5}");
        }

        // Boundary 3: Wide-gap panels with prose between them and a spanning caption below must NOT merge.
        let mut p6 = mk_page(0, 612.0, 792.0);
        p6.non_text_boxes.push([60.0, 200.0, 220.0, 300.0]);
        p6.non_text_boxes.push([280.0, 200.0, 440.0, 300.0]);
        push_text(&mut p6, "Intervening note above caption.", 120.0, 322.0, 10.0, "Times", false);
        push_text(&mut p6, "Figure 9. Spanning caption below note.", 100.0, 344.0, 9.0, "Times", false);
        let layouts6 = vec![
            lr(LayoutClass::Image, [60.0, 200.0, 220.0, 300.0], 1),
            lr(LayoutClass::Image, [280.0, 200.0, 440.0, 300.0], 2),
            lr(LayoutClass::Text, [115.0, 310.0, 380.0, 328.0], 3),
            lr(LayoutClass::FigureTitle, [95.0, 334.0, 400.0, 350.0], 4),
        ];
        let res6 = assemble(&[p6], &[layouts6], &PdfMetadata::default(), None, "1111222233334444").expect("p6");
        assert_eq!(res6.figures.len(), 2, "intervening prose between panels and caption blocks shared-caption merge");

        // Boundary 4: Descriptive sub-caption `(a) Before mounting` and far-away `(c)` are NOT swallowed.
        let mut p4 = mk_page(0, 540.0, 720.0);
        p4.non_text_boxes.push([100.0, 200.0, 300.0, 300.0]);
        push_text(&mut p4, "(a) Before mounting", 120.0, 315.0, 9.0, "Times", false);
        push_text(&mut p4, "(c)", 120.0, 520.0, 9.0, "Times", false);
        let layouts4 = vec![
            lr(LayoutClass::Image, [100.0, 200.0, 300.0, 300.0], 1),
            lr(LayoutClass::FigureTitle, [118.0, 306.0, 240.0, 320.0], 2),
            lr(LayoutClass::Text, [118.0, 510.0, 134.0, 523.0], 3),
        ];
        let res4 = assemble(&[p4], &[layouts4], &PdfMetadata::default(), None, "1111222233334444").expect("p4");
        assert_eq!(res4.ir.blocks.len(), 3, "descriptive sub-caption and distant marker must be preserved");
        assert_eq!(res4.ir.blocks[1].text, "(a) Before mounting");
        assert_eq!(res4.ir.blocks[2].text, "(c)");

        // Boundary 5: Marker `(a)` within 24pt of original figure is absorbed, while `(b)` >24pt below
        // original figure (though <=24pt below `(a)`) must NOT chain-absorb via `(a)`.
        let mut p7 = mk_page(0, 540.0, 720.0);
        p7.non_text_boxes.push([100.0, 200.0, 300.0, 300.0]);
        push_text(&mut p7, "(a)", 120.0, 320.0, 9.0, "Times", false);
        push_text(&mut p7, "(b)", 120.0, 338.0, 9.0, "Times", false);
        let layouts7 = vec![
            lr(LayoutClass::Image, [100.0, 200.0, 300.0, 300.0], 1),
            lr(LayoutClass::FigureTitle, [118.0, 311.0, 134.0, 323.0], 2),
            lr(LayoutClass::Text, [118.0, 329.0, 134.0, 341.0], 3),
        ];
        let res7 = assemble(&[p7], &[layouts7], &PdfMetadata::default(), None, "1111222233334444").expect("p7");
        assert_eq!(res7.ir.blocks.len(), 2, "(a) absorbed into figure, (b) kept as prose: {:?}", res7.ir.blocks);
        assert_eq!(res7.ir.blocks[0].kind, BlockKind::Image);
        assert_eq!(res7.ir.blocks[1].text, "(b)");

        // Boundary 6: A paragraph that slightly grazes the bottom edge (3pt) of a shorter figure panel
        // must still block merging with a taller neighboring panel, and an upper spanning caption must not
        // override independent column captions on two 2-column figures below it.
        let mut p8 = mk_page(0, 612.0, 792.0);
        p8.non_text_boxes.push([50.0, 100.0, 297.0, 300.0]);
        p8.non_text_boxes.push([315.0, 100.0, 562.0, 200.0]);
        push_text(&mut p8, "Grazing paragraph under shorter panel.", 320.0, 230.0, 10.0, "Times", false);
        let layouts8 = vec![
            lr(LayoutClass::Image, [50.0, 100.0, 297.0, 300.0], 1),
            lr(LayoutClass::Image, [315.0, 100.0, 562.0, 200.0], 2),
            lr(LayoutClass::Text, [317.0, 197.0, 560.0, 250.0], 3),
        ];
        let res8 = assemble(&[p8], &[layouts8], &PdfMetadata::default(), None, "1111222233334444").expect("p8");
        assert_eq!(res8.figures.len(), 2, "grazed paragraph must block merge expanding overlap");
        assert!(res8.ir.blocks.iter().any(|b| b.text.contains("Grazing paragraph")));

        let mut p9 = mk_page(0, 612.0, 792.0);
        p9.non_text_boxes.push([50.0, 80.0, 562.0, 240.0]);
        p9.non_text_boxes.push([50.0, 290.0, 292.0, 410.0]);
        p9.non_text_boxes.push([320.0, 290.0, 562.0, 410.0]);
        push_text(&mut p9, "Figure 1. Upper spanning figure.", 55.0, 260.0, 9.0, "Times", false);
        push_text(&mut p9, "Figure 2. Left lower figure.", 55.0, 430.0, 9.0, "Times", false);
        push_text(&mut p9, "Figure 3. Right lower figure.", 325.0, 430.0, 9.0, "Times", false);
        let layouts9 = vec![
            lr(LayoutClass::Image, [50.0, 80.0, 562.0, 240.0], 1),
            lr(LayoutClass::FigureTitle, [50.0, 250.0, 562.0, 266.0], 2),
            lr(LayoutClass::Image, [50.0, 290.0, 292.0, 410.0], 3),
            lr(LayoutClass::FigureTitle, [50.0, 420.0, 292.0, 435.0], 4),
            lr(LayoutClass::Image, [320.0, 290.0, 562.0, 410.0], 5),
            lr(LayoutClass::FigureTitle, [320.0, 420.0, 562.0, 435.0], 6),
        ];
        let res9 = assemble(&[p9], &[layouts9], &PdfMetadata::default(), None, "1111222233334444").expect("p9");
        assert_eq!(res9.figures.len(), 3, "upper spanning caption must not merge two independent figures below it");

        // Side-by-side panels whose bottoms graze a spanning caption by 3pt still merge cleanly.
        let mut p10 = mk_page(0, 612.0, 792.0);
        p10.non_text_boxes.push([50.0, 100.0, 290.0, 250.0]);
        p10.non_text_boxes.push([310.0, 100.0, 550.0, 250.0]);
        push_text(&mut p10, "Figure 4. Shared caption grazing panel bottoms.", 55.0, 260.0, 9.0, "Times", false);
        let layouts10 = vec![
            lr(LayoutClass::Image, [50.0, 100.0, 290.0, 250.0], 1),
            lr(LayoutClass::Image, [310.0, 100.0, 550.0, 250.0], 2),
            lr(LayoutClass::FigureTitle, [50.0, 247.0, 550.0, 265.0], 3),
        ];
        let res10 = assemble(&[p10], &[layouts10], &PdfMetadata::default(), None, "1111222233334444").expect("p10");
        assert_eq!(res10.figures.len(), 1, "3pt-grazing spanning caption must not block panel merge");
    }

    #[test]
    fn two_pass_horizontal_lines_keep_superscripts_on_host_line() {
        let mut page = mk_page(0, 540.0, 720.0);
        // Exact vertical spacing where superscript `70` on Line 2 (`base=89.13`) has `g_mid=82.18`
        // inside Line 1's old loose sub/sup band (`base=76.41`, `bot+0.3*size=83.36`) and overlaps `allows`.
        push_text(&mut page, "UEFI allows for fast booting,", 245.0, 76.41, 10.69, "Times", false);
        push_text(&mut page, "up to 8 ZiB, or 8 × 2", 180.0, 89.13, 10.69, "Times", false);
        let after_two = page.glyphs.last().map_or(280.4, |g| g.cell_x1);
        push_text(&mut page, "70", after_two + 0.1, 84.63, 7.49, "Times", false);
        let after_exp = page.glyphs.last().map_or(288.0, |g| g.cell_x1);
        push_text(&mut page, "bytes.", after_exp + 3.7, 89.13, 10.69, "Times", false);

        // Standalone smaller-font footnote line 12pt below Line 2 must NOT be swallowed into Line 2.
        push_text(&mut page, "Note: binary prefix.", 180.0, 103.0, 8.0, "Times", false);

        let layouts = vec![vec![lr(LayoutClass::Text, [175.0, 62.0, 440.0, 94.0], 1), lr(LayoutClass::Text, [175.0, 95.0, 440.0, 110.0], 2)]];
        let res = assemble(&[page], &layouts, &PdfMetadata::default(), None, "2222333344445555").expect("assemble");
        assert_eq!(res.ir.blocks.len(), 2);
        let p_text = &res.ir.blocks[0].text;
        assert!(p_text.contains("UEFI allows for fast booting,"), "Line 1 must stay intact: {p_text}");
        assert!(p_text.contains("8 × 2⁷⁰ bytes."), "superscript 70 must attach to Line 2 in the Reader: {p_text}");
        assert!(res.regions[0].runs.iter().any(|r| r.script == Some(Script::Sup) && r.text == "70"), "70 must be Script::Sup: {:?}", res.regions[0].runs);
        assert_eq!(res.ir.blocks[1].text, "Note: binary prefix.");

        // Simultaneous subscript + superscript (`x_i^2`) at the same x both attach to `x`'s host line,
        // and a standalone small-font line inside the SAME region stays its own line.
        let mut p2 = mk_page(0, 540.0, 720.0);
        push_text(&mut p2, "x", 100.0, 100.0, 10.0, "Times", true);
        push_text(&mut p2, "2", 106.0, 95.5, 6.5, "Times", false);
        push_text(&mut p2, "i", 106.0, 103.0, 6.5, "Times", false);
        push_text(&mut p2, "footnote text here", 100.0, 113.0, 7.5, "Times", false);
        let lines = build_horizontal_lines(&p2.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines.len(), 2, "x_i^2 is 1 line, separate footnote line below is line 2: {lines:?}");
        assert!(lines[0].text.contains('x') && lines[0].text.contains('2') && lines[0].text.contains('i'));
        assert_eq!(lines[1].text, "footnote text here");

        // Short math expression where script glyphs outnumber base glyphs (`2^{1024}`):
        // reusing Pass-1 host size keeps `1024` classified as `Script::Sup`.
        let mut p3 = mk_page(0, 540.0, 720.0);
        push_text(&mut p3, "2", 100.0, 100.0, 10.0, "Times", false);
        push_text(&mut p3, "1024", 106.0, 95.5, 6.5, "Times", false);
        let res3 =
            assemble(&[p3], &[vec![lr(LayoutClass::Text, [95.0, 88.0, 160.0, 108.0], 1)]], &PdfMetadata::default(), None, "2222333344445555").expect("p3");
        assert_eq!(res3.ir.blocks[0].text, "2¹⁰²⁴");
        assert!(
            res3.regions[0].runs.iter().any(|r| r.script == Some(Script::Sup) && r.text == "1024"),
            "1024 must stay Script::Sup: {:?}",
            res3.regions[0].runs
        );

        // Tight leading where Line 2's superscript is slightly closer in baseline to Line 1 (+4.2pt, colliding)
        // than to Line 2 (-4.5pt, non-colliding): collision preference must keep it on Line 2.
        let mut p4 = mk_page(0, 540.0, 720.0);
        push_text(&mut p4, "alpha beta gamma", 100.0, 100.0, 10.0, "Times", false);
        push_text(&mut p4, "value 2", 100.0, 108.7, 10.0, "Times", false);
        let after_2 = p4.glyphs.last().expect("2").cell_x1;
        push_text(&mut p4, "n", after_2 + 0.1, 104.2, 6.5, "Times", false);
        let lines4 = build_horizontal_lines(&p4.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines4.len(), 2, "must remain 2 lines: {lines4:?}");
        assert_eq!(lines4[0].text, "alpha beta gamma", "Line 1 must not steal colliding superscript from Line 2");
        assert_eq!(lines4[1].text, "value 2n");

        // Tight overhanging script (`e^{grant}` where `'g'` overlaps `'e'` horizontally at shift=-3.6pt) still attaches.
        let mut p5 = mk_page(0, 540.0, 720.0);
        push_text(&mut p5, "lease e", 100.0, 100.0, 10.0, "Times", false);
        let e_x0 = p5.glyphs.last().expect("e").x0;
        push_text(&mut p5, "grant", e_x0 + 2.5, 96.4, 7.0, "Times", false);
        let res5 =
            assemble(&[p5], &[vec![lr(LayoutClass::Text, [95.0, 88.0, 220.0, 108.0], 1)]], &PdfMetadata::default(), None, "2222333344445555").expect("p5");
        assert_eq!(res5.ir.blocks[0].text, "lease egrant");
        assert!(
            res5.regions[0].runs.iter().any(|r| r.script == Some(Script::Sup) && r.text == "grant"),
            "tight overhanging script must attach: {:?}",
            res5.regions[0].runs
        );

        // Multi-word kicker above large title and 2 body lines beside a large drop-cap number must NOT interleave or turn into Script::Sup.
        let mut p6 = mk_page(0, 540.0, 720.0);
        push_text(&mut p6, "CHAPTER 1", 50.0, 82.0, 10.0, "Helvetica", false);
        push_text(&mut p6, "Overview", 120.0, 100.0, 24.0, "Helvetica", false);
        let lines6 = build_horizontal_lines(&p6.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines6.len(), 2, "kicker must stay separate from large title: {lines6:?}");
        assert_eq!(lines6[0].text, "CHAPTER 1");
        assert_eq!(lines6[1].text, "Overview");

        let mut p7 = mk_page(0, 540.0, 720.0);
        push_text(&mut p7, "01", 50.0, 110.0, 28.0, "Helvetica", false);
        push_text(&mut p7, "Distributed systems", 92.0, 100.0, 10.0, "Times", false);
        push_text(&mut p7, "Introduction notes", 92.0, 116.0, 10.0, "Times", false);
        let lines7 = build_horizontal_lines(&p7.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines7.len(), 3, "drop-cap side lines must not interleave into one host line: {lines7:?}");

        // CJK and single-word lines beside a large drop cap (scale < 0.45x) and single-word kicker above large title stay separate.
        let mut p8 = mk_page(0, 540.0, 720.0);
        push_text(&mut p8, "01", 50.0, 110.0, 28.0, "Helvetica", false);
        push_text(&mut p8, "分散システムの設計", 92.0, 100.0, 10.0, "YuMincho", false);
        push_text(&mut p8, "基本的な考え方", 92.0, 116.0, 10.0, "YuMincho", false);
        let lines8 = build_horizontal_lines(&p8.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines8.len(), 3, "CJK lines beside drop cap must stay separate: {lines8:?}");

        // Nested 3-level scripts (`e^{x^2}` and `a_{b_k}`) follow multi-hop absorption into the main host line.
        let mut p9 = mk_page(0, 540.0, 720.0);
        push_text(&mut p9, "e", 100.0, 100.0, 10.0, "Times", true);
        push_text(&mut p9, "x", 106.0, 95.5, 7.0, "Times", true);
        push_text(&mut p9, "2", 110.5, 92.5, 5.0, "Times", false);
        let lines9 = build_horizontal_lines(&p9.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines9.len(), 1, "nested superscript e^(x^2) must stay 1 line: {lines9:?}");
        assert_eq!(lines9[0].text, "ex2");

        let mut p10 = mk_page(0, 540.0, 720.0);
        push_text(&mut p10, "a", 100.0, 100.0, 10.0, "Times", true);
        push_text(&mut p10, "b", 106.0, 103.0, 7.0, "Times", true);
        push_text(&mut p10, "k", 110.5, 105.2, 5.0, "Times", true);
        let lines10 = build_horizontal_lines(&p10.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines10.len(), 1, "nested subscript a_(b_k) must stay 1 line: {lines10:?}");
        assert_eq!(lines10[0].text, "abk");

        // Spaced citation/math scripts (`^{1, 2, 10}` and `A_{i + 1, j + 1}`) must still attach to their host line.
        let mut p11 = mk_page(0, 540.0, 720.0);
        push_text(&mut p11, "work", 100.0, 100.0, 10.0, "Times", false);
        let w_end = p11.glyphs.last().expect("k").cell_x1;
        push_text(&mut p11, "1, 2, 10", w_end + 0.5, 95.5, 6.5, "Times", false);
        let lines11 = build_horizontal_lines(&p11.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines11.len(), 1, "spaced citation superscript must stay on host line: {lines11:?}");
        assert_eq!(lines11[0].text, "work1, 2, 10");

        // Asymmetric downward bound (`shift = +0.60em > +0.48em`, zero collision) keeps a separate small label below a line from being stolen,
        // and `stacks_same_side` prevents two single-word lines stacked on the same side of a moderately larger host (`16pt`) from interleaving.
        let mut p12 = mk_page(0, 540.0, 720.0);
        push_text(&mut p12, "alpha", 100.0, 100.0, 10.0, "Times", false);
        push_text(&mut p12, "note", 132.0, 106.0, 7.0, "Times", false);
        let lines12 = build_horizontal_lines(&p12.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines12.len(), 2, "small token at shift=+0.60em must not be absorbed as subscript: {lines12:?}");

        let mut p13 = mk_page(0, 540.0, 720.0);
        push_text(&mut p13, "01", 50.0, 110.0, 16.0, "Helvetica", false);
        push_text(&mut p13, "Alpha", 72.0, 99.0, 10.0, "Times", false);
        push_text(&mut p13, "Beta", 72.0, 104.5, 10.0, "Times", false);
        let lines13 = build_horizontal_lines(&p13.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert!(lines13.len() >= 2 && lines13.iter().any(|l| l.text == "Beta"), "second same-side stacked line must not interleave into host: {lines13:?}");

        // Multi-word textual subscript inside a recognized formula (`value = x_{initial value}`) stays attached as Script::Sub.
        let mut p14 = mk_page(0, 540.0, 720.0);
        push_text(&mut p14, "value = x", 100.0, 100.0, 10.0, "Times", false);
        let x_end = p14.glyphs.last().expect("x").cell_x1;
        push_text(&mut p14, "initial value", x_end + 0.5, 103.0, 7.0, "Times", false);
        let formula_box = [x_end - 6.0, 90.0, x_end + 65.0, 108.0];
        let res14 = assemble(
            &[p14],
            &[vec![lr(LayoutClass::Text, [95.0, 88.0, 240.0, 110.0], 1), lr(LayoutClass::InlineFormula, formula_box, 2)]],
            &PdfMetadata::default(),
            None,
            "2222333344445555",
        )
        .expect("p14");
        assert_eq!(res14.ir.blocks[0].text, "value = xinitial value");
        assert!(
            res14.regions[0].runs.iter().any(|r| r.script == Some(Script::Sub) && r.text == "initial value"),
            "multi-word formula subscript must stay Script::Sub: {:?}",
            res14.regions[0].runs
        );

        // Multi-word prose containing a lone math symbol (`×`) beside a larger number must NOT bypass `looks_like_prose_run`.
        let mut p15 = mk_page(0, 540.0, 720.0);
        push_text(&mut p15, "01", 50.0, 110.0, 16.0, "Helvetica", false);
        push_text(&mut p15, "Matrix 4 × 4 overview", 72.0, 102.0, 10.0, "Times", false);
        let lines15 = build_horizontal_lines(&p15.glyphs.iter().collect::<Vec<_>>(), &[], false);
        assert_eq!(lines15.len(), 2, "prose line containing lone math symbol must stay separate: {lines15:?}");
    }

    #[test]
    fn advance_cell_spacing_ignores_generated_and_negative_kerned_spaces_and_rejoins_soft_hyphens() {
        let mut page = mk_page(0, 540.0, 720.0);
        // 1. Bogus `is_generated` zero-width space falling left of last 's' in "Process A",
        // with a 0.09em tracking gap (`0.06em < gap < 0.14em`) so keeping the generated space would split the word.
        push_text(&mut page, "Proces", 100.0, 100.0, 10.0, "Times", false);
        let prev_s_x1 = page.glyphs.last().expect("s").cell_x1;
        push_text(&mut page, "s", prev_s_x1 + 0.9, 100.0, 10.0, "Times", false);
        let last_s_x0 = page.glyphs.last().expect("s").x0;
        let last_s_x1 = page.glyphs.last().expect("s").cell_x1;
        page.glyphs.push(PageGlyph {
            ch: ' ',
            x0: last_s_x0 - 0.1,
            y0: 92.0,
            x1: last_s_x0 - 0.1,
            y1: 102.0,
            cell_x0: last_s_x0 - 0.1,
            cell_x1: last_s_x0 - 0.1,
            baseline_y: 100.0,
            font_size: 10.0,
            font_name: "Times".into(),
            is_italic: false,
            is_bold: false,
            is_monospace: false,
            is_symbolic: false,
            is_invisible: false,
            is_generated: true,
            angle_deg: 0.0,
        });
        push_text(&mut page, "A", last_s_x1 + 3.4, 100.0, 10.0, "Times", false);

        // 2. Large tight-bounds ink gap (`1.92pt > 0.16em`) with zero loose-bounds advance gap (`8 ZiB,`).
        push_text(&mut page, "8 ZiB", 100.0, 120.0, 10.69, "Times", false);
        let b_cell_x1 = page.glyphs.last().expect("B").cell_x1;
        page.glyphs.push(PageGlyph {
            ch: ',',
            x0: b_cell_x1 + 1.92,
            y0: 118.0,
            x1: b_cell_x1 + 3.42,
            y1: 122.0,
            cell_x0: b_cell_x1,
            cell_x1: b_cell_x1 + 3.5,
            baseline_y: 120.0,
            font_size: 10.69,
            font_name: "Times".into(),
            is_italic: false,
            is_bold: false,
            is_monospace: false,
            is_symbolic: false,
            is_invisible: false,
            is_generated: false,
            angle_deg: 0.0,
        });

        // 3. Negative-kerned explicit space mid-word ("ev ery" -> "every") vs tight real justified space (`0.08em`).
        push_text(&mut page, "ev", 100.0, 140.0, 10.0, "Times", false);
        let v_x1 = page.glyphs.last().expect("v").cell_x1;
        page.glyphs.push(PageGlyph {
            ch: ' ',
            x0: v_x1 - 0.2,
            y0: 132.0,
            x1: v_x1 + 2.5,
            y1: 142.0,
            cell_x0: v_x1 - 0.2,
            cell_x1: v_x1 + 2.5,
            baseline_y: 140.0,
            font_size: 10.0,
            font_name: "Times".into(),
            is_italic: false,
            is_bold: false,
            is_monospace: false,
            is_symbolic: false,
            is_invisible: false,
            is_generated: false,
            angle_deg: 0.0,
        });
        push_text(&mut page, "ery", v_x1 - 0.15, 140.0, 10.0, "Times", false);
        let y_x1 = page.glyphs.last().expect("y").cell_x1;
        page.glyphs.push(PageGlyph {
            ch: ' ',
            x0: y_x1,
            y0: 132.0,
            x1: y_x1 + 0.85,
            y1: 142.0,
            cell_x0: y_x1,
            cell_x1: y_x1 + 0.85,
            baseline_y: 140.0,
            font_size: 10.0,
            font_name: "Times".into(),
            is_italic: false,
            is_bold: false,
            is_monospace: false,
            is_symbolic: false,
            is_invisible: false,
            is_generated: false,
            angle_deg: 0.0,
        });
        push_text(&mut page, "file", y_x1 + 0.85, 140.0, 10.0, "Times", false);

        // 4. Soft hyphens (`U+00AD`, mapped from PDFium `U+0002`): lowercase rejoins, compound keeps `-`,
        // alphanumeric/uppercase/digit (`64-\nbit`, `CD-\nROMs`, `FAT-\n32`) restores `-`, and Code/Table/DocTitle never leak `\u{00ad}`.
        push_text(&mut page, "64\u{00ad}bit Kernel", 100.0, 60.0, 14.0, "Helvetica", false);
        push_text(&mut page, "read-only par\u{00ad}", 100.0, 160.0, 10.0, "Times", false);
        push_text(&mut page, "tition and read\u{00ad}", 100.0, 174.0, 10.0, "Times", false);
        push_text(&mut page, "only 64\u{00ad}", 100.0, 188.0, 10.0, "Times", false);
        push_text(&mut page, "bit CD\u{00ad}", 100.0, 202.0, 10.0, "Times", false);
        push_text(&mut page, "ROMs on FAT\u{00ad}", 100.0, 216.0, 10.0, "Times", false);
        push_text(&mut page, "32, option \u{00ad}", 100.0, 230.0, 10.0, "Times", false);
        push_text(&mut page, "Bar.", 100.0, 244.0, 10.0, "Times", false);
        push_text(&mut page, "let x = a \u{00ad}", 100.0, 274.0, 9.0, "Courier", false);
        push_text(&mut page, "let y = b;", 100.0, 288.0, 9.0, "Courier", false);
        push_text(&mut page, "Col\u{00ad}A", 100.0, 324.0, 9.0, "Times", false);
        push_text(&mut page, "Val\u{00ad}1", 220.0, 324.0, 9.0, "Times", false);
        push_text(&mut page, "Row\u{00ad}2", 100.0, 340.0, 9.0, "Times", false);
        push_text(&mut page, "Val\u{00ad}2", 220.0, 340.0, 9.0, "Times", false);

        let layouts = vec![vec![
            lr(LayoutClass::DocTitle, [95.0, 44.0, 300.0, 66.0], 0),
            lr(LayoutClass::Text, [95.0, 88.0, 300.0, 106.0], 1),
            lr(LayoutClass::Text, [95.0, 108.0, 300.0, 126.0], 2),
            lr(LayoutClass::Text, [95.0, 128.0, 300.0, 146.0], 3),
            lr(LayoutClass::Text, [95.0, 148.0, 350.0, 252.0], 4),
            lr(LayoutClass::Algorithm, [95.0, 262.0, 300.0, 296.0], 5),
            lr(LayoutClass::Table, [95.0, 312.0, 300.0, 350.0], 6),
        ]];
        let res = assemble(&[page], &layouts, &PdfMetadata::default(), None, "3333444455556666").expect("assemble");
        assert_eq!(res.ir.meta.title.as_deref(), Some("64-bit Kernel"));
        let joined: String = res.ir.blocks.iter().map(|b| b.text.as_str()).collect::<Vec<_>>().join(" | ");
        assert!(joined.contains("Process A"), "generated space must not split word: {joined}");
        assert!(joined.contains("8 ZiB,"), "tight-bounds ink gap must not insert space before comma: {joined}");
        assert!(joined.contains("every file"), "negative-kerned space dropped, tight real space kept: {joined}");
        assert!(joined.contains("read-only partition and read-only 64-bit CD-ROMs on FAT-32, option - Bar."), "soft-hyphen handling: {joined}");
        assert!(res.ir.blocks.iter().any(|b| b.kind == BlockKind::Code && b.text.contains("let x = a -")), "code block must restore -: {:?}", res.ir.blocks);
        assert!(
            res.ir
                .blocks
                .iter()
                .any(|b| b.kind == BlockKind::Table && b.attrs.rows.as_ref().is_some_and(|r| r == &[vec!["Col-A", "Val-1"], vec!["Row-2", "Val-2"]])),
            "table cell must restore -: {:?}",
            res.ir.blocks
        );
        assert!(!joined.contains('\u{00ad}'), "no stray U+00AD must leak into IR blocks: {joined}");
        assert!(res.regions.iter().any(|r| r.text == "64-bit Kernel"), "Page view regions must normalize soft hyphen: {:?}", res.regions);
        assert!(
            res.regions.iter().all(|r| !r.text.contains('\u{00ad}') && r.runs.iter().all(|run| !run.text.contains('\u{00ad}'))),
            "no stray U+00AD must leak into Page view regions or runs: {:?}",
            res.regions
        );
    }
}
