use lattice_core::article_ref::ArticleRef;
use lattice_core::ir::BlockKind;
use lattice_core::store::{ArticleView, Store, StoredBlock};
use lattice_core::{stickies, summarize, translate};
use serde_json::{Value, json};

use super::{Out, article, err, lines};

pub(super) fn execute(store: &Store, reference: ArticleRef, blocks: bool, translation: bool, with_stickies: bool) -> Result<Out, String> {
    let id = reference.id;
    article(store, id)?;
    let target = translate::article_target(store, id)?;
    let mut view = store.get_article(id, &target.key()).map_err(err)?.ok_or_else(|| format!("no article {id}"))?;
    summarize::mark_stale(store, &mut view)?;
    // Stickies sort before summary and text in JSON and can exhaust the MCP result limit on their own.
    let notes = with_stickies.then(|| stickies::list(store, id)).transpose()?;
    let shown = select_blocks(reference, &view.blocks)?;
    Ok(render(&view, shown, blocks || reference.blocks.is_some(), translation, notes.as_deref()))
}

fn select_blocks(reference: ArticleRef, blocks: &[StoredBlock]) -> Result<&[StoredBlock], String> {
    let Some((from, to)) = reference.blocks else {
        return Ok(blocks);
    };
    let at = |id| blocks.iter().position(|b| b.id == id).ok_or_else(|| format!("no block {id} in article {}", reference.id));
    let (from, to) = (at(from)?, at(to)?);
    Ok(&blocks[from.min(to)..=from.max(to)])
}

fn sticky_json(s: &stickies::Sticky, all_blocks: &[StoredBlock]) -> Value {
    let messages: Vec<Value> = s
        .messages
        .iter()
        .map(|m| {
            // As in the Reader, by its text too: the id of a block that is gone can be another block's by now.
            let citations: Vec<Value> = m
                .citations
                .iter()
                .filter(|c| all_blocks.iter().any(|b| b.id == c.block_id && b.block.text == c.text))
                .map(|c| json!({ "n": c.n, "block_id": c.block_id }))
                .collect();
            json!({ "id": m.id, "question": m.question, "answer": m.answer, "citations": citations })
        })
        .collect();
    json!({ "id": s.id, "block_id": s.block_id, "parent": s.parent, "origin": s.origin, "kind": s.kind, "quote": s.quote, "messages": messages })
}

fn render(view: &ArticleView, shown: &[StoredBlock], blocks: bool, translation: bool, notes: Option<&[stickies::Sticky]>) -> Out {
    let a = &view.article;
    let mut text = format!("# {}\n<{}>\n", a.title.as_deref().unwrap_or(&a.original_url), a.original_url);
    if let Some(s) = &view.summary {
        text += &format!("\n{}\n", s.text);
    }
    let mut json = json!({ "article": a, "summary": view.summary });
    if let Some(notes) = notes {
        // MCP clients can fetch stickies and block ranges separately, so check each citation's `block_id` against the whole article.
        json["stickies"] = notes.iter().map(|s| sticky_json(s, &view.blocks)).collect();
    }
    if blocks {
        json["blocks"] = shown
            .iter()
            .map(|b| {
                let mut o = json!({ "id": b.id, "kind": b.block.kind.as_str(), "text": b.block.text });
                if translation {
                    o["translation"] = json!(b.translation);
                }
                o
            })
            .collect();
    } else {
        json["text"] = json!(joined(shown, source));
        if translation {
            json["translation_language"] = json!(view.target_language);
            json["translation"] = json!(joined(shown, translated));
        }
    }
    let pick = if translation {
        translated
    } else {
        source
    };
    text += &if blocks {
        format!("\n{}\n", lines(shown, |b| format!("[block {}] {}: {}", b.id, b.block.kind.as_str(), pick(b))))
    } else {
        format!("\n{}\n", joined(shown, pick))
    };
    if let Some(notes) = notes {
        text += &format!(
            "\n## Stickies\n\n{}\n",
            if notes.is_empty() {
                "(none)".into()
            } else {
                lines(notes, sticky_lines)
            }
        );
    }
    Out { json, text }
}

fn joined(blocks: &[StoredBlock], text: fn(&StoredBlock) -> &str) -> String {
    let parts: Vec<String> = blocks
        .iter()
        .map(|b| {
            let t = text(b);
            match b.block.kind {
                BlockKind::Heading => format!("## {t}"),
                BlockKind::Code => format!("```\n{t}\n```"),
                BlockKind::ListItem => format!("- {t}"),
                BlockKind::Blockquote => format!("> {t}"),
                BlockKind::Image => format!("[image: {t}]"),
                _ => t.to_string(),
            }
        })
        .collect();
    parts.join("\n\n")
}

fn source(b: &StoredBlock) -> &str {
    &b.block.text
}

// Code and blocks already in the target language may have no translation.
fn translated(b: &StoredBlock) -> &str {
    b.translation.as_deref().unwrap_or(&b.block.text)
}

// A quoted line must not look like the start of another sticky, message or answer.
pub(super) fn sticky_lines(s: &stickies::Sticky) -> String {
    let text = |t: &str| t.replace('\n', "\n    ");
    let kind = json!(s.kind);
    let on = s.block_id.map(|b| format!(" on block {b}")).unwrap_or_default();
    let from = match (s.parent, s.origin) {
        (Some(m), _) => format!(" from message {m}"),
        (None, stickies::StickyOrigin::Answer) => " from an answer".into(),
        (None, stickies::StickyOrigin::Text) => String::new(),
    };
    let mut out = format!("[sticky {} {}{on}{from}] {}", s.id, kind.as_str().unwrap_or_default(), text(&s.quote));
    for m in &s.messages {
        out += &format!("\n  [message {}]", m.id);
        if !m.question.is_empty() {
            out += &format!(" Q: {}\n ", text(&m.question));
        }
        out += &format!(" A: {}", text(&m.answer));
    }
    out
}
