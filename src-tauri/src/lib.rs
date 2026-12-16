mod badge;
mod browser;
mod location;
mod logging;
mod mcp;
mod mobile;
mod popout;
mod renderer;
mod tabdrag;
mod tray;
mod update;
mod webview_recovery;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lattice_core::chain::{self, ChainEntry, LlmChain, ProviderKind};
use lattice_core::changes::{ChangeEnvelope, DATA_CHANGED_EVENT, DataChange, Mutated, SyncToken};
use lattice_core::chat::{self, ChatMessage, ChatThread, Scope};
use lattice_core::concepts::{self, ConceptInput, ConceptRow};
use lattice_core::embed::{self, EmbeddingProvider, LocalE5};
use lattice_core::encounters;
use lattice_core::feeds::{self, FeedRow};
use lattice_core::fetch::HttpClient;
use lattice_core::groups::{self, GroupRow};
use lattice_core::ingest::{self, ImportSummary};
use lattice_core::ir::PROSE_KINDS;
use lattice_core::job_status::{self, JobOverview};
use lattice_core::jobs::{self, BULK_JOBS, LLM_JOBS, LOCAL_JOBS, NET_JOBS, OTHER_LLM_JOBS, Providers};
use lattice_core::learning;
use lattice_core::network;
use lattice_core::search::{self, SearchResult};
use lattice_core::segments::{self, Unit};
use lattice_core::stickies::{Sticky, StickyKind, StickyOrigin};
use lattice_core::store::JobRow;
use lattice_core::store::{ArticleFilter, ArticleKind, ArticleRow, ArticleSort, ArticleView, Note, NoteSave, SegmentRow, Store, TagCount};
use lattice_core::study_sites::{self, SaveSitePageInput, StudySiteProfile, StudySiteRow, StudySiteUpdate};
use lattice_core::url_norm::normalize;
use lattice_core::workbenches::{self, Pad, PadSave, WorkbenchRow};
use lattice_core::{
    backup, classify, epub, export, favicons, feed_filter, feed_folders, images, instructions, markdown, pdf, r2, relevance, render, stickies, summarize,
    translate, vocab,
};
use tauri::{Emitter, Manager, State, Webview};
use tauri_plugin_autostart::ManagerExt as _;
use tokio::sync::{Notify, Semaphore};

use browser::{Browser, lock};
use lattice_core::msg;
use location::{Kind, Location};
use ts_rs::TS;

/// Interactive (page overlay) LLM calls in flight at once; jobs run separately.
const OVERLAY_LLM_CONCURRENCY: usize = 3;
/// Questions in flight at once, a chat's and the stickies'; also outside the job queue so they never wait behind it.
const CHAT_LLM_CONCURRENCY: usize = 2;
const OVERLAY_MAX_SNIPPETS: usize = 24;
const OVERLAY_MAX_SNIPPET_BYTES: usize = 20_000;
/// Parallel fetchers for bulk import (at most one per host: see `Store::claim_next_job`).
const NET_WORKERS: usize = 4;

struct App {
    store: Arc<Store>,
    providers: Arc<Providers<LlmChain, LocalE5>>,
    /// The general LLM runner first, then the translation pool's runners (`jobs::run_translate_worker`).
    wake_llm: Vec<Arc<Notify>>,
    wake_local: Arc<Notify>,
    wake_bulk: Arc<Notify>,
    wake_net: Vec<Arc<Notify>>,
    wake_render: Arc<Notify>,
    /// The articles each window shows (by window label), for the reserved job slot (`jobs::run_foreground`).
    on_screen: OnScreen,
    wake_foreground: Arc<Notify>,
    overlay_llm: Semaphore,
    chat_llm: Semaphore,
    db_path: String,
    data_dir: PathBuf,
    log_dir: PathBuf,
    /// The folder `pick_data_dir` returned, waiting for `set_data_dir`.
    picked_dir: Mutex<Option<PathBuf>>,
    /// Automatic background refreshes triggered by initial UI mount (e.g. favicons) wait until
    /// this deadline instead of waking the deferred worker pools early.
    startup_grace_until: Instant,
}

type OnScreen = Arc<Mutex<std::collections::HashMap<String, Vec<i64>>>>;

impl App {
    /// A chat question, from the Chat pane or the phone, answered by `llm` (None: the provider chain).
    async fn chat(&self, thread_id: Option<i64>, question: &str, scope: Scope, llm: Option<ChainEntry>) -> Result<ChatMessage, String> {
        let _permit = self.chat_llm.acquire().await.map_err(err)?;
        let chosen = llm.map(|c| chat::chosen(&self.store, c)).transpose()?;
        let (llm, choice) = chosen.as_ref().map_or((&self.providers.llm, None), |(c, one)| (one, Some(c)));
        chat::ask(&self.store, llm, choice, &self.providers.embedder, thread_id, question, scope).await
    }
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

// Commands that touch the store are async or `command(async)`: sync commands run on the main
// (UI) thread, and waiting there for the store lock held by a background job freezes the window.

#[tauri::command]
async fn save_url(handle: tauri::AppHandle, app: State<'_, App>, url: String) -> Result<Mutated<i64>, String> {
    let id = ingest::save_url(&app.store, &app.providers.http, &url).await?;
    if render::enqueue_if_auto(&app.store, id)? {
        app.wake_render.notify_one();
    }
    let id = indexed(&app, id)?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// 「描画して取り込み直す」: loads the page in the hidden renderer and stores its DOM.
#[tauri::command(async)]
fn render_article(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    render::enqueue(&app.store, id)?;
    app.wake_render.notify_one();
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Article { id }], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn get_auto_render(app: State<'_, App>) -> Result<bool, String> {
    render::auto_enabled(&app.store)
}

/// An error the UI did not catch (`window.onerror`, an unhandled rejection): WebView2's console goes
/// with the window, so it is written to the app log instead.
#[tauri::command]
fn log_ui_error(message: String) {
    log::error!(target: "ui", "{}", logging::ui_record(&message));
}

#[tauri::command(async)]
fn set_auto_render(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    render::set_auto(&app.store, on)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

/// The display language (G51), chosen in the UI; the backend reads it for native dialog titles and
/// automatic translation.
const UI_LANGUAGE: &str = translate::UI_LANGUAGE_SETTING;

/// `None` until the UI first stores the language it detected.
#[tauri::command(async)]
fn get_ui_language(app: State<'_, App>) -> Result<Option<String>, String> {
    app.store.setting(UI_LANGUAGE).map_err(err)
}

#[tauri::command(async)]
fn set_ui_language(app: State<'_, App>, handle: tauri::AppHandle, lang: String) -> Result<(), String> {
    if !matches!(lang.as_str(), "ja" | "en") {
        return Err(format!("unknown language {lang:?}"));
    }
    app.store.set_setting(UI_LANGUAGE, Some(&lang)).map_err(err)?;
    if let Err(e) = tray::refresh(&handle, &app) {
        log::warn!("relabeling the tray menu: {e}");
    }
    Ok(())
}

/// The settings row of a UI preference (`src/lib/prefs.ts`): `ui.` and its localStorage key. Only `lattice.` keys of
/// letters, digits and dots, so these commands cannot reach any other setting, the `secret.` ones least of all.
fn ui_pref_setting(key: &str) -> Result<String, String> {
    if key.starts_with("lattice.") && key.len() <= 64 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.') {
        Ok(format!("ui.{key}"))
    } else {
        Err(format!("not a UI preference {key:?}"))
    }
}

#[tauri::command(async)]
fn get_ui_prefs(app: State<'_, App>, keys: Vec<String>) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::new();
    for key in keys {
        if let Some(value) = app.store.setting(&ui_pref_setting(&key)?).map_err(err)? {
            out.insert(key, value);
        }
    }
    Ok(out)
}

#[tauri::command(async)]
fn set_ui_prefs(app: State<'_, App>, prefs: HashMap<String, String>) -> Result<(), String> {
    // Checked first: a bad key must not leave the keys before it written.
    let rows = prefs.iter().map(|(key, value)| Ok((ui_pref_setting(key)?, value))).collect::<Result<Vec<_>, String>>()?;
    for (setting, value) in rows {
        app.store.set_setting(&setting, Some(value)).map_err(err)?;
    }
    Ok(())
}

/// Native text, such as a dialog's title or the tray menu, in the display language.
fn ui_text(app: &App, ja: &'static str, en: &'static str) -> &'static str {
    if app.store.setting(UI_LANGUAGE).ok().flatten().as_deref() == Some("en") {
        en
    } else {
        ja
    }
}

/// Index every saved article; it is local and free, unlike translation.
fn indexed(app: &App, id: i64) -> Result<i64, String> {
    embed::enqueue(&app.store, id, app.providers.embedder.model_id())?;
    app.wake_local.notify_one();
    app.wake_net.iter().for_each(|w| w.notify_one()); // extraction has queued its images job
    classify::enqueue_if_auto(&app.store, id)?;
    relevance::enqueue_if_auto(&app.store, id)?;
    summarize::enqueue_if_auto(&app.store, id)?;
    translate::enqueue_if_auto(&app.store, id)?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(id)
}

/// An imported file or text, with automatic translation off when the import screen asked (`manual`).
/// A later import of the same one without asking leaves the article's setting as it is.
fn imported(app: &App, id: i64, manual: bool) -> Result<i64, String> {
    if manual {
        translate::set_manual(&app.store, id, true)?;
    }
    indexed(app, id)
}

/// "Indexに追加" in the in-app browser: stores the page as rendered (JS-built pages have no
/// content in their server HTML), or fetches it from the server if the page does not answer.
#[tauri::command]
async fn save_page(app: State<'_, App>, browser: State<'_, Browser>, handle: tauri::AppHandle, tab: String) -> Result<Mutated<i64>, String> {
    let label = browser::label(&tab)?;
    // Before the waits below, during which the tab can go on to another page.
    let page = handle.get_webview(&label).as_ref().and_then(browser::page_key);
    let id = match browser::snapshot(&handle, &browser, &tab, None).await {
        // The overlay answers with nothing for a PDF the webview shows: the server sends the file.
        Some((url, html)) if !html.is_empty() => ingest::save_rendered(&app.store, &url, html)?,
        _ => {
            let wv = handle.get_webview(&label).ok_or("the browser is not open")?;
            log::info!("no DOM snapshot from the page; fetching from the server");
            ingest::save_url(&app.store, &app.providers.http, wv.url().map_err(err)?.as_str()).await?
        }
    };
    // What the page translated before it was saved is the article's Page view's now.
    if let Some(page) = page
        && let Err(e) = app.store.claim_segments(id, &browser.take_unowned(&label, &page))
    {
        log::warn!("saving a page: keeping the translations it showed: {e}");
    }
    let id = indexed(&app, id)?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[derive(Clone, serde::Serialize)]
struct PdfProgressEvent {
    op: &'static str,
    article_id: Option<i64>,
    phase: pdf::ExtractPhase,
    done: usize,
    total: usize,
}

fn emit_pdf_progress(handle: &tauri::AppHandle, op: &'static str, article_id: Option<i64>, p: pdf::ExtractProgress) {
    let _ = handle.emit("pdf-progress", PdfProgressEvent { op, article_id, phase: p.phase, done: p.done, total: p.total });
}

/// Re-runs extraction on the stored snapshot (no network).
#[tauri::command]
async fn reextract_article(app: State<'_, App>, handle: tauri::AppHandle, id: i64) -> Result<Mutated<i64>, String> {
    let store = app.store.clone();
    let emit_handle = handle.clone();
    let id = tokio::task::spawn_blocking(move || {
        let snap = store.latest_snapshot(id).map_err(err)?.ok_or_else(|| "no stored snapshot to re-extract".to_string())?;
        if snap.content_type.as_deref() == Some(pdf::CONTENT_TYPE) {
            pdf::reextract_with_progress(&store, id, &snap.body, |p| emit_pdf_progress(&emit_handle, "reextract", Some(id), p))
        } else {
            ingest::reextract(&store, id)
        }
    })
    .await
    .map_err(err)??;
    let id = indexed(&app, id)?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// Bulk import: any text containing URLs (list, bookmarks HTML, CSV, JSON). Fetching happens
/// in the background; failures are recorded per article and never stop the rest.
#[tauri::command(async)]
fn import_urls(handle: tauri::AppHandle, app: State<'_, App>, text: String) -> Result<Mutated<ImportSummary>, String> {
    let summary = ingest::enqueue_urls(&app.store, &ingest::extract_urls(&text))?;
    app.wake_net.iter().for_each(|w| w.notify_one());
    if summary.queued == 0 {
        return unchanged_mutation(&app.store, summary);
    }
    Ok(finish_mutation_with(&app.store, summary, vec![DataChange::Articles, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// Markdown pasted into the import screen, or a file dropped or pasted there (`name` is then its
/// name, and it has no folder to read relative images from); the same text again opens the article it made.
#[tauri::command(async)]
fn import_markdown(handle: tauri::AppHandle, app: State<'_, App>, text: String, name: Option<String>, manual: bool) -> Result<Mutated<i64>, String> {
    if name.is_some() && text.len() as u64 > markdown::MAX_FILE_BYTES {
        return Err(msg!("file.tooLarge", max = markdown::MAX_FILE_BYTES / 1024 / 1024));
    }
    let id = markdown::import(&app.store, &text, name.as_deref(), None)?;
    let id = imported(&app, id, manual)?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// Picks the file here rather than taking a path from the webview: relative images are read
/// only from the folder of a file the user chose. `None` when the dialog is cancelled.
#[tauri::command]
async fn import_markdown_file(app: State<'_, App>, handle: tauri::AppHandle, manual: bool) -> Result<Mutated<Option<i64>>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = handle.dialog().file().set_title(ui_text(&app, "Markdownを取り込む", "Import Markdown")).add_filter("Markdown", &["md", "markdown"]);
    if let Some(w) = handle.get_window("main") {
        dialog = dialog.set_parent(&w);
    }
    dialog.pick_file(move |p| {
        let _ = tx.send(p);
    });
    let Some(picked) = rx.await.map_err(err)? else {
        return unchanged_mutation(&app.store, None);
    };
    let path = picked.into_path().map_err(err)?;
    if std::fs::metadata(&path).map_err(err)?.len() > markdown::MAX_FILE_BYTES {
        return Err(msg!("file.tooLarge", max = markdown::MAX_FILE_BYTES / 1024 / 1024));
    }
    let text = String::from_utf8(std::fs::read(&path).map_err(err)?).map_err(|_| msg!("file.notUtf8"))?;
    let name = path.file_stem().map(|s| s.to_string_lossy().into_owned());
    let id = markdown::import(&app.store, &text, name.as_deref(), path.parent())?;
    let id = imported(&app, id, manual)?;
    Ok(finish_mutation_with(&app.store, Some(id), vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// A PDF picked, dropped or pasted on the import screen, one call per file. Sent as the raw request body (a JSON array of 50 MB
/// would be several times that), with its percent-encoded name and `manual` in headers.
#[tauri::command]
async fn import_pdf_bytes(app: State<'_, App>, handle: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<Mutated<i64>, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(msg!("pdf.parseFailed"));
    };
    if bytes.len() > pdf::MAX_BYTES {
        return Err(msg!("file.tooLarge", max = pdf::MAX_BYTES / 1024 / 1024));
    }
    let (name, manual) = file_headers(&request);
    let id = import_pdf(&app, &handle, bytes.clone(), name, manual).await?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// An EPUB picked, dropped or pasted on the import screen, sent as a PDF is (`import_pdf_bytes`).
#[tauri::command]
async fn import_epub_bytes(handle: tauri::AppHandle, app: State<'_, App>, request: tauri::ipc::Request<'_>) -> Result<Mutated<i64>, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(msg!("epub.unreadable"));
    };
    if bytes.len() > epub::MAX_BYTES {
        return Err(msg!("file.tooLarge", max = epub::MAX_BYTES / 1024 / 1024));
    }
    let (name, manual) = file_headers(&request);
    let (store, bytes) = (app.store.clone(), bytes.clone());
    // A book of many chapters takes a moment of CPU; keep it off the async runtime's threads.
    let id = tokio::task::spawn_blocking(move || epub::import(&store, &bytes, name.as_deref())).await.map_err(err)??;
    let id = imported(&app, id, manual)?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// An imported file's name (sent percent-encoded) and whether automatic translation is off for it.
fn file_headers(request: &tauri::ipc::Request<'_>) -> (Option<String>, bool) {
    let name = request.headers().get("x-file-name").and_then(|v| percent_encoding::percent_decode(v.as_bytes()).decode_utf8().ok()).map(|s| s.into_owned());
    (name, request.headers().get("x-translate-manual").is_some_and(|v| v == "true"))
}

async fn import_pdf(app: &App, handle: &tauri::AppHandle, bytes: Vec<u8>, name: Option<String>, manual: bool) -> Result<i64, String> {
    // Parsing a paper takes a moment of CPU; keep it off the async runtime's threads.
    let store = app.store.clone();
    let emit_handle = handle.clone();
    let id =
        tokio::task::spawn_blocking(move || pdf::import_with_progress(&store, &bytes, name.as_deref(), |p| emit_pdf_progress(&emit_handle, "import", None, p)))
            .await
            .map_err(err)??;
    imported(app, id, manual)
}

/// The stored image of an image block as a `data:` URL, or `None` (the Reader then shows a link).
#[tauri::command(async)]
fn article_image(app: State<'_, App>, block_id: i64) -> Result<Option<String>, String> {
    images::data_url(&app.store, block_id)
}

/// A site's stored icon as a `data:` URL, or `None` (the UI shows its initial). Queues a
/// background fetch when there is none yet or it is a week old; `favicon-changed` follows.
#[tauri::command(async)]
fn favicon(app: State<'_, App>, domain: String) -> Result<Option<String>, String> {
    let (icon, queued) = favicons::get(&app.store, &domain)?;
    if queued && Instant::now() >= app.startup_grace_until {
        app.wake_net.iter().for_each(|w| w.notify_one());
    }
    Ok(icon)
}

#[tauri::command(async)]
fn get_image_settings(app: State<'_, App>) -> Result<images::ImageSettings, String> {
    images::settings(&app.store)
}

/// Switching saving on also queues the articles whose images were never tried.
#[tauri::command(async)]
fn set_image_settings(handle: tauri::AppHandle, app: State<'_, App>, settings: images::ImageSettings) -> Result<Mutated<()>, String> {
    images::set_settings(&app.store, settings)?;
    let out = finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]);
    if images::enqueue_missing(&app.store)? > 0 {
        app.wake_net.iter().for_each(|w| w.notify_one());
    }
    Ok(out)
}

#[tauri::command(async)]
fn get_network_settings(app: State<'_, App>) -> Result<network::NetworkSettings, String> {
    network::settings(&app.store)
}

#[tauri::command(async)]
fn set_network_settings(handle: tauri::AppHandle, app: State<'_, App>, settings: network::NetworkSettings) -> Result<Mutated<()>, String> {
    app.providers.http.set_settings(&app.store, &settings)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

#[tauri::command(async)]
fn list_articles(app: State<'_, App>, filter: ArticleFilter, sort: Option<ArticleSort>) -> Result<Vec<ArticleRow>, String> {
    app.store.list_articles_sorted(&filter, sort.unwrap_or_default()).map_err(err)
}

/// The articles shown in this window's panes (Reader tabs and saved Page tabs in front): the
/// reserved job slot translates (and summarizes) them before the queue gets to them.
// shortcut: a window that closes leaves its last list until the app restarts; harmless, since the
// slot only runs jobs those articles have queued. Clear it on window destroy if that ever matters.
#[tauri::command(async)]
fn set_articles_on_screen(app: State<'_, App>, window: tauri::Window, ids: Vec<i64>) {
    let mut on_screen = app.on_screen.lock().unwrap_or_else(|e| e.into_inner());
    if ids.is_empty() {
        on_screen.remove(window.label());
    } else {
        on_screen.insert(window.label().to_string(), ids);
    }
    app.wake_foreground.notify_one();
}

/// The user's importance (1-5), pinned against rating runs; `None` goes back to the model's score.
#[tauri::command(async)]
fn set_relevance(handle: tauri::AppHandle, app: State<'_, App>, id: i64, score: Option<i64>) -> Result<Mutated<()>, String> {
    let out = exec_set_relevance(&app.store, id, score, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(out)
}

#[tauri::command(async)]
fn classify_article(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    classify::enqueue_manual(&app.store, id)?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Article { id }], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn classify_unclassified(handle: tauri::AppHandle, app: State<'_, App>) -> Result<Mutated<usize>, String> {
    let n = classify::enqueue_unclassified(&app.store)?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    if n == 0 {
        return unchanged_mutation(&app.store, 0);
    }
    Ok(finish_mutation_with(&app.store, n, vec![DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn get_auto_classify(app: State<'_, App>) -> Result<bool, String> {
    classify::auto_enabled(&app.store)
}

#[tauri::command(async)]
fn set_auto_classify(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    classify::set_auto(&app.store, on)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

#[tauri::command(async)]
fn relevance_status(app: State<'_, App>) -> Result<relevance::Status, String> {
    relevance::status(&app.store)
}

#[tauri::command(async)]
fn set_auto_relevance(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    relevance::set_auto(&app.store, on)?;
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// The lowest score in 重要 (1-5).
#[tauri::command(async)]
fn set_relevance_threshold(handle: tauri::AppHandle, app: State<'_, App>, min: i64) -> Result<Mutated<()>, String> {
    relevance::set_threshold(&app.store, min)?;
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// 「重要度を付け直す」: the picked articles (`ids`), or every article with a missing or stale score.
#[tauri::command(async)]
fn rescore_relevance(handle: tauri::AppHandle, app: State<'_, App>, ids: Option<Vec<i64>>) -> Result<Mutated<usize>, String> {
    let n = relevance::rescore(&app.store, ids.as_deref())?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(finish_mutation_with(&app.store, n, vec![DataChange::Relevance, DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn get_auto_translate(app: State<'_, App>) -> Result<bool, String> {
    translate::auto_enabled(&app.store)
}

#[tauri::command(async)]
fn set_auto_translate(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    translate::set_auto(&app.store, on)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::TranslationSettings]))
}

#[tauri::command(async)]
fn get_auto_translate_own_language(app: State<'_, App>) -> Result<bool, String> {
    translate::auto_own_language(&app.store)
}

#[tauri::command(async)]
fn set_auto_translate_own_language(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    translate::set_auto_own_language(&app.store, on)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::TranslationSettings]))
}

/// 翻訳しないサイト, one host per line.
#[tauri::command(async)]
fn get_page_translate_skip_sites(app: State<'_, App>) -> Result<String, String> {
    Ok(translate::page_skip_sites(&app.store)?.join("\n"))
}

/// Returns the hosts as stored (a pasted URL becomes its host).
#[tauri::command(async)]
fn set_page_translate_skip_sites(app: State<'_, App>, browser: State<'_, Browser>, handle: tauri::AppHandle, text: String) -> Result<Mutated<String>, String> {
    let sites = translate::set_page_skip_sites(&app.store, &text)?;
    let shown = sites.join("\n");
    let out = finish_mutation(&app.store, &handle, shown, vec![DataChange::TranslationSettings]);
    browser.set_skip_sites(&handle, sites)?;
    Ok(out)
}

#[tauri::command(async)]
fn get_translate_parallel(app: State<'_, App>) -> Result<usize, String> {
    translate::parallel(&app.store)
}

#[tauri::command(async)]
fn set_translate_parallel(handle: tauri::AppHandle, app: State<'_, App>, n: usize) -> Result<Mutated<()>, String> {
    translate::set_parallel(&app.store, n)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::TranslationSettings]))
}

#[tauri::command(async)]
fn get_translate_keep_terms(app: State<'_, App>) -> Result<bool, String> {
    translate::keep_terms(&app.store)
}

#[tauri::command(async)]
fn set_translate_keep_terms(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    translate::set_keep_terms(&app.store, on)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::TranslationSettings]))
}

#[tauri::command(async)]
fn get_translate_form(app: State<'_, App>) -> Result<Option<segments::Form>, String> {
    translate::form(&app.store)
}

#[tauri::command(async)]
fn set_translate_form(handle: tauri::AppHandle, app: State<'_, App>, form: Option<segments::Form>) -> Result<Mutated<()>, String> {
    translate::set_form(&app.store, form)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::TranslationSettings]))
}

#[tauri::command(async)]
fn get_translate_engine(app: State<'_, App>) -> Result<translate::EngineSettings, String> {
    translate::engine_settings(&app.store)
}

#[tauri::command(async)]
fn set_translate_engine(handle: tauri::AppHandle, app: State<'_, App>, engine: translate::EngineKind, local_url: String) -> Result<Mutated<String>, String> {
    let stored = translate::set_engine(&app.store, engine, &local_url)?;
    Ok(finish_mutation(&app.store, &handle, stored, vec![DataChange::TranslationSettings]))
}

/// The model the translation server at `url` has loaded, or the coded reason it cannot be reached.
/// It takes the URL so the field can be checked before it is saved.
#[tauri::command]
async fn check_translate_local(url: String) -> Result<String, String> {
    lattice_core::local::Server::new(&url)?.model().await.map_err(|e| e.message())
}

#[tauri::command(async)]
fn get_translate_instructions(app: State<'_, App>) -> Result<String, String> {
    translate::instructions(&app.store)
}

#[tauri::command(async)]
fn set_translate_instructions(handle: tauri::AppHandle, app: State<'_, App>, text: String) -> Result<Mutated<()>, String> {
    translate::set_instructions(&app.store, &text)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::TranslationSettings]))
}

#[tauri::command(async)]
fn get_custom_instructions(app: State<'_, App>) -> Result<instructions::Settings, String> {
    instructions::load(&app.store)
}

#[tauri::command(async)]
fn set_custom_instructions(handle: tauri::AppHandle, app: State<'_, App>, settings: instructions::Patch) -> Result<Mutated<instructions::Settings>, String> {
    let profile_changed = settings.profile.is_some();
    let merged = instructions::patch(&app.store, &settings)?;
    // Changing `profile` affects relevance status and `ArticleRow.relevance_stale`.
    let changes = if profile_changed {
        vec![DataChange::Settings, DataChange::Relevance, DataChange::Articles]
    } else {
        vec![DataChange::Settings]
    };
    Ok(finish_mutation(&app.store, &handle, merged, changes))
}

/// The built-in prompt the instructions extend: the AI engine's, in the current term mode and style, English to Japanese.
#[tauri::command(async)]
fn get_translation_prompt(app: State<'_, App>) -> Result<String, String> {
    let target = segments::Target { keep_terms: translate::keep_terms(&app.store)?, form: translate::form(&app.store)?, ..Default::default() };
    Ok(segments::translation_prompt(&target))
}

#[tauri::command(async)]
fn list_feeds(app: State<'_, App>) -> Result<Vec<FeedRow>, String> {
    feeds::list(&app.store)
}

/// The URL itself if it is a feed, else the feeds its page links (or a common feed path).
#[tauri::command]
async fn discover_feeds(app: State<'_, App>, url: String) -> Result<Vec<feeds::Candidate>, String> {
    feeds::discover(&app.providers.http, &url).await
}

fn unchanged_mutation<T>(store: &Store, value: T) -> Result<Mutated<T>, String> {
    Ok(Mutated { value, change: ChangeEnvelope { token: store.sync_token().map_err(err)?, changes: Vec::new() } })
}

pub(crate) fn finish_mutation<T>(store: &Store, handle: &tauri::AppHandle, value: T, changes: Vec<DataChange>) -> Mutated<T> {
    finish_mutation_with(store, value, changes, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

fn finish_mutation_with<T>(store: &Store, value: T, changes: Vec<DataChange>, emit: impl FnOnce(&ChangeEnvelope)) -> Mutated<T> {
    let change = store.record_change(changes);
    emit(&change);
    Mutated { value, change }
}

fn exec_set_relevance(store: &Store, id: i64, score: Option<i64>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    relevance::set_manual(store, id, score)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }, DataChange::Relevance], emit))
}

fn exec_set_read(store: &Store, id: i64, read: bool, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.set_read_status(id, read).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

fn exec_mark_read(store: &Store, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let n = store.mark_read(ids).map_err(err)?;
    if n == 0 {
        return unchanged_mutation(store, 0);
    }
    Ok(finish_mutation_with(store, n, vec![DataChange::Articles], emit))
}

fn exec_set_article_title(store: &Store, id: i64, title: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.set_title(id, title).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

fn exec_set_favorite(store: &Store, id: i64, favorite: bool, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.set_favorite(id, favorite).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

fn exec_set_article_kind(store: &Store, id: i64, kind: ArticleKind, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    if !store.set_article_kind(id, kind).map_err(err)? {
        return Err(msg!("article.gone"));
    }
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }], emit))
}

fn exec_archive_stale_inbox(store: &Store, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let days = store.inbox_auto_archive_days().map_err(err)?;
    let n = store.archive_stale_inbox(days).map_err(err)?;
    if n == 0 {
        return unchanged_mutation(store, 0);
    }
    Ok(finish_mutation_with(store, n, vec![DataChange::Articles], emit))
}

fn exec_add_tag(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.add_tag(id, name).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }, DataChange::Tags], emit))
}

fn exec_remove_tag(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    store.remove_tag(id, name).map_err(err)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Article { id }, DataChange::Tags], emit))
}

fn exec_create_group(store: &Store, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<i64>, String> {
    let id = groups::create(store, name)?;
    Ok(finish_mutation_with(store, id, vec![DataChange::Groups, DataChange::Workbenches], emit))
}

fn exec_rename_group(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches], emit))
}

fn exec_set_group_description(store: &Store, id: i64, description: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::set_description(store, id, description)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches], emit))
}

fn exec_delete_group(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::delete(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles], emit))
}

fn exec_group_add(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::add(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles], emit))
}

fn exec_group_remove(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    groups::remove(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles], emit))
}

fn exec_create_workbench(store: &Store, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<i64>, String> {
    let id = workbenches::create(store, name)?;
    Ok(finish_mutation_with(store, id, vec![DataChange::Workbenches, DataChange::Groups], emit))
}

fn exec_rename_workbench(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups], emit))
}

fn exec_set_workbench_description(store: &Store, id: i64, description: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::set_description(store, id, description)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups], emit))
}

fn exec_set_workbench_layout(store: &Store, id: i64, layout: Option<&str>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::set_layout(store, id, layout)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches], emit))
}

fn exec_set_workbench_pad(store: &Store, id: i64, body: &str, revision: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<PadSave>, String> {
    let save = workbenches::set_pad(store, id, body, revision)?;
    if matches!(save, PadSave::Saved(_)) {
        Ok(finish_mutation_with(store, save, vec![DataChange::Workbenches], emit))
    } else {
        unchanged_mutation(store, save)
    }
}

fn exec_append_workbench_pad(store: &Store, id: i64, text: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<Pad>, String> {
    let pad = workbenches::append_pad(store, id, text)?;
    Ok(finish_mutation_with(store, pad, vec![DataChange::Workbenches], emit))
}

fn exec_delete_workbench(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::delete(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles], emit))
}

fn exec_workbench_add_articles(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::add(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles], emit))
}

fn exec_workbench_remove_articles(store: &Store, id: i64, articles: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    workbenches::remove(store, id, articles)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles], emit))
}

fn exec_set_study_site_resume(store: &Store, id: i64, url: Option<&str>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    study_sites::set_resume_url(store, id, url)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::StudySites], emit))
}

fn exec_record_study_site_visit(store: &Store, id: i64, url: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    study_sites::record_visit(store, id, url)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::StudySites], emit))
}

fn exec_remove_feed(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feeds::remove(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], emit))
}

fn exec_rename_feed(store: &Store, id: i64, name: Option<&str>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feeds::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::Articles], emit))
}

fn exec_set_feed_icon(store: &Store, id: i64, bytes: Option<&[u8]>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feeds::set_icon(store, id, bytes)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedIcon { id }], emit))
}

fn exec_set_feed_filter(store: &Store, feed_id: Option<i64>, filter: feed_filter::Filter, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_filter::save(store, feed_id, filter)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds], emit))
}

fn exec_import_rejected(store: &Store, feed_id: i64, url: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let n = feed_filter::import_rejected(store, feed_id, url)?;
    Ok(finish_mutation_with(store, n, vec![DataChange::Feeds, DataChange::Articles], emit))
}

fn exec_reevaluate_rejected(store: &Store, feed_id: Option<i64>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<feed_filter::Reevaluated>, String> {
    let r = feed_filter::reevaluate(store, feed_id)?;
    Ok(finish_mutation_with(store, r, vec![DataChange::Feeds, DataChange::Articles], emit))
}

fn exec_create_feed_folder(store: &Store, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<i64>, String> {
    let id = feed_folders::create(store, name)?;
    Ok(finish_mutation_with(store, id, vec![DataChange::FeedFolders], emit))
}

fn exec_rename_feed_folder(store: &Store, id: i64, name: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::rename(store, id, name)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::FeedFolders, DataChange::Feeds], emit))
}

fn exec_delete_feed_folder(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::delete(store, id)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::FeedFolders, DataChange::Feeds, DataChange::Articles], emit))
}

fn exec_reorder_feed_folders(store: &Store, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::reorder(store, ids)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::FeedFolders, DataChange::Feeds], emit))
}

fn exec_reorder_feeds(store: &Store, folder: Option<i64>, ids: &[i64], emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::reorder_feeds(store, folder, ids)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], emit))
}

fn exec_move_feeds_to_folder(store: &Store, feeds: &[i64], folder: Option<i64>, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    feed_folders::move_feeds(store, feeds, folder)?;
    Ok(finish_mutation_with(store, (), vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], emit))
}

fn exec_import_opml(store: &Store, xml: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<Vec<feed_folders::OpmlFeed>>, String> {
    let list = feed_folders::import_opml(store, xml)?;
    Ok(finish_mutation_with(store, list, vec![DataChange::FeedFolders, DataChange::Feeds], emit))
}

/// Subscribes and fetches right away; a new URL that is not a readable feed is not kept.
/// `folder` puts the feed in that folder, new or already subscribed.
#[tauri::command]
async fn add_feed(handle: tauri::AppHandle, app: State<'_, App>, url: String, folder: Option<i64>) -> Result<Mutated<i64>, String> {
    let id = feeds::subscribe(&app.store, &app.providers.http, &url, folder).await?;
    app.wake_net.iter().for_each(|w| w.notify_one());
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn remove_feed(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    exec_remove_feed(&app.store, id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// `None` or blank goes back to the feed's own title.
#[tauri::command(async)]
fn rename_feed(handle: tauri::AppHandle, app: State<'_, App>, id: i64, name: Option<String>) -> Result<Mutated<()>, String> {
    exec_rename_feed(&app.store, id, name.as_deref(), |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// Image bytes picked by the user (checked and typed by content), or `None` for the site's favicon.
#[tauri::command(async)]
fn set_feed_icon(handle: tauri::AppHandle, app: State<'_, App>, id: i64, bytes: Option<Vec<u8>>) -> Result<Mutated<()>, String> {
    exec_set_feed_icon(&app.store, id, bytes.as_deref(), |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// The user's icon for a feed as a `data:` URL, or `None` (the UI then shows the site's favicon).
#[tauri::command(async)]
fn feed_icon(app: State<'_, App>, id: i64) -> Result<Option<String>, String> {
    feeds::icon(&app.store, id)
}

#[tauri::command]
async fn refresh_feeds(handle: tauri::AppHandle, app: State<'_, App>) -> Result<Mutated<usize>, String> {
    let n = feeds::refresh_all(&app.store, &app.providers.http).await;
    app.wake_net.iter().for_each(|w| w.notify_one());
    Ok(finish_mutation_with(&app.store, n, vec![DataChange::Feeds, DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// `feed_id` `None`: the global defaults (Settings › 取り込みフィルタ).
#[tauri::command(async)]
fn get_feed_filter(app: State<'_, App>, feed_id: Option<i64>) -> Result<feed_filter::Filter, String> {
    feed_filter::load(&app.store, feed_id)
}

#[tauri::command(async)]
fn set_feed_filter(handle: tauri::AppHandle, app: State<'_, App>, feed_id: Option<i64>, filter: feed_filter::Filter) -> Result<Mutated<()>, String> {
    exec_set_feed_filter(&app.store, feed_id, filter, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn feed_rejected(app: State<'_, App>, feed_id: i64) -> Result<Vec<feed_filter::Rejected>, String> {
    feed_filter::rejected(&app.store, feed_id)
}

/// 「取り込む」 on an entry the filters rejected; `url` is the entry's normalized URL.
#[tauri::command(async)]
fn import_rejected(handle: tauri::AppHandle, app: State<'_, App>, feed_id: i64, url: String) -> Result<Mutated<usize>, String> {
    let out = exec_import_rejected(&app.store, feed_id, &url, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_net.iter().for_each(|w| w.notify_one());
    Ok(out)
}

/// 「除外分を再評価」 for one feed, or every feed (`None`).
#[tauri::command(async)]
fn reevaluate_rejected(handle: tauri::AppHandle, app: State<'_, App>, feed_id: Option<i64>) -> Result<Mutated<feed_filter::Reevaluated>, String> {
    let out = exec_reevaluate_rejected(&app.store, feed_id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_net.iter().for_each(|w| w.notify_one());
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(out)
}

#[tauri::command(async)]
fn list_feed_folders(app: State<'_, App>) -> Result<Vec<feed_folders::FolderRow>, String> {
    feed_folders::list(&app.store)
}

#[tauri::command(async)]
fn create_feed_folder(handle: tauri::AppHandle, app: State<'_, App>, name: String) -> Result<Mutated<i64>, String> {
    exec_create_feed_folder(&app.store, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn rename_feed_folder(handle: tauri::AppHandle, app: State<'_, App>, id: i64, name: String) -> Result<Mutated<()>, String> {
    exec_rename_feed_folder(&app.store, id, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// Its feeds stay, without a folder.
#[tauri::command(async)]
fn delete_feed_folder(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    exec_delete_feed_folder(&app.store, id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn reorder_feed_folders(handle: tauri::AppHandle, app: State<'_, App>, ids: Vec<i64>) -> Result<Mutated<()>, String> {
    exec_reorder_feed_folders(&app.store, &ids, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// `ids` first in `folder` (`None`: the feeds in no folder), in this order (H26).
#[tauri::command(async)]
fn reorder_feeds(handle: tauri::AppHandle, app: State<'_, App>, folder: Option<i64>, ids: Vec<i64>) -> Result<Mutated<()>, String> {
    exec_reorder_feeds(&app.store, folder, &ids, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// `folder` `None` takes the feeds out of their folders.
#[tauri::command(async)]
fn move_feeds_to_folder(handle: tauri::AppHandle, app: State<'_, App>, feeds: Vec<i64>, folder: Option<i64>) -> Result<Mutated<()>, String> {
    exec_move_feeds_to_folder(&app.store, &feeds, folder, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// An OPML file's feeds with their folders, created by name; the UI then subscribes to each.
#[tauri::command(async)]
fn import_opml(handle: tauri::AppHandle, app: State<'_, App>, xml: String) -> Result<Mutated<Vec<feed_folders::OpmlFeed>>, String> {
    exec_import_opml(&app.store, &xml, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// Writes <data>/exports/lattice-feeds-<UTC>.opml and returns its path.
#[tauri::command(async)]
fn export_opml(app: State<'_, App>) -> Result<String, String> {
    Ok(feed_folders::export_opml_file(&app.store, &app.data_dir.join("exports"))?.display().to_string())
}

#[tauri::command(async)]
fn list_tags(app: State<'_, App>) -> Result<Vec<TagCount>, String> {
    app.store.list_tags().map_err(err)
}

#[tauri::command(async)]
fn list_groups(app: State<'_, App>) -> Result<Vec<GroupRow>, String> {
    groups::list(&app.store)
}

#[tauri::command(async)]
fn create_group(handle: tauri::AppHandle, app: State<'_, App>, name: String) -> Result<Mutated<i64>, String> {
    exec_create_group(&app.store, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn rename_group(handle: tauri::AppHandle, app: State<'_, App>, id: i64, name: String) -> Result<Mutated<()>, String> {
    exec_rename_group(&app.store, id, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn set_group_description(handle: tauri::AppHandle, app: State<'_, App>, id: i64, description: String) -> Result<Mutated<()>, String> {
    exec_set_group_description(&app.store, id, &description, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn delete_group(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    exec_delete_group(&app.store, id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn group_add(handle: tauri::AppHandle, app: State<'_, App>, id: i64, articles: Vec<i64>) -> Result<Mutated<()>, String> {
    exec_group_add(&app.store, id, &articles, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn group_remove(handle: tauri::AppHandle, app: State<'_, App>, id: i64, articles: Vec<i64>) -> Result<Mutated<()>, String> {
    exec_group_remove(&app.store, id, &articles, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn set_article_kind(handle: tauri::AppHandle, app: State<'_, App>, id: i64, kind: ArticleKind) -> Result<Mutated<()>, String> {
    exec_set_article_kind(&app.store, id, kind, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// Archives the inbox entries left alone longer than the `inbox_auto_archive_days` setting.
#[tauri::command(async)]
fn archive_stale_inbox(handle: tauri::AppHandle, app: State<'_, App>) -> Result<Mutated<usize>, String> {
    exec_archive_stale_inbox(&app.store, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn list_study_sites(app: State<'_, App>) -> Result<Vec<StudySiteRow>, String> {
    study_sites::list(&app.store)
}

#[tauri::command(async)]
fn get_study_site(app: State<'_, App>, id: i64) -> Result<StudySiteRow, String> {
    study_sites::get(&app.store, id)
}

/// The open pages take the sites' profiles as they now are.
fn study_sites_changed(app: &App, browser: &Browser, handle: &tauri::AppHandle) -> Result<(), String> {
    browser.set_study_sites(handle, study_sites::list(&app.store)?)
}

#[tauri::command(async)]
fn create_study_site(
    app: State<'_, App>,
    browser: State<'_, Browser>,
    handle: tauri::AppHandle,
    name: String,
    url_prefix: String,
    profile: StudySiteProfile,
) -> Result<Mutated<i64>, String> {
    let id = study_sites::create(&app.store, &name, &url_prefix, profile)?;
    study_sites_changed(&app, &browser, &handle)?;
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::StudySites, DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn update_study_site(
    app: State<'_, App>,
    browser: State<'_, Browser>,
    handle: tauri::AppHandle,
    id: i64,
    update: StudySiteUpdate,
) -> Result<Mutated<()>, String> {
    study_sites::update(&app.store, id, &update)?;
    study_sites_changed(&app, &browser, &handle)?;
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::StudySites, DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn delete_study_site(app: State<'_, App>, browser: State<'_, Browser>, handle: tauri::AppHandle, id: i64) -> Result<Mutated<()>, String> {
    study_sites::delete(&app.store, id)?;
    study_sites_changed(&app, &browser, &handle)?;
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::StudySites, DataChange::Articles], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn set_study_site_resume(handle: tauri::AppHandle, app: State<'_, App>, id: i64, url: Option<String>) -> Result<Mutated<()>, String> {
    exec_set_study_site_resume(&app.store, id, url.as_deref(), |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn record_study_site_visit(handle: tauri::AppHandle, app: State<'_, App>, id: i64, url: String) -> Result<Mutated<()>, String> {
    exec_record_study_site_visit(&app.store, id, &url, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn save_site_page(handle: tauri::AppHandle, app: State<'_, App>, input: SaveSitePageInput) -> Result<Mutated<i64>, String> {
    let id = study_sites::save_site_page(&app.store, &input, app.providers.embedder.model_id())?;
    app.wake_local.notify_one();
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::StudySites, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// A page of a study site the user has open in `tab`, kept from the DOM it shows (no request of its own), marked read (the
/// path view's ✓) and recorded as the page last read. A page already kept under the site is not snapshotted again.
/// Returns the article id.
#[tauri::command]
async fn capture_site_page(
    app: State<'_, App>,
    browser: State<'_, Browser>,
    handle: tauri::AppHandle,
    tab: String,
    study_site_id: i64,
) -> Result<Mutated<i64>, String> {
    let wv = handle.get_webview(&browser::label(&tab)?).ok_or("the browser is not open")?;
    let url = wv.url().map_err(err)?.to_string();
    let kept = lattice_core::url_norm::normalize(&url)
        .ok()
        .and_then(|n| app.store.find_article_by_url(n.as_str()).ok().flatten())
        .and_then(|id| app.store.article_row(id).ok().flatten())
        .filter(|a| a.study_site_id == Some(study_site_id) && a.extraction_status == "ok");
    let id = match kept {
        Some(a) => {
            app.store.set_read_status(a.id, true).map_err(err)?;
            study_sites::record_visit(&app.store, study_site_id, &url)?;
            a.id
        }
        None => {
            let (url, html) = browser::snapshot(&handle, &browser, &tab, Some(browser::SITE_PAGE_SETTLE))
                .await
                .filter(|(_, html)| !html.is_empty())
                .ok_or_else(|| msg!("studySites.noSnapshot"))?;
            let id = study_sites::capture_page(&app.store, &SaveSitePageInput { study_site_id, url, html }, app.providers.embedder.model_id())?;
            app.wake_local.notify_one();
            id
        }
    };
    Ok(finish_mutation_with(&app.store, id, vec![DataChange::Article { id }, DataChange::StudySites, DataChange::Relevance], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command(async)]
fn list_workbenches(app: State<'_, App>) -> Result<Vec<WorkbenchRow>, String> {
    workbenches::list(&app.store)
}

#[tauri::command(async)]
fn get_workbench(app: State<'_, App>, id: i64) -> Result<WorkbenchRow, String> {
    workbenches::get(&app.store, id)
}

#[tauri::command(async)]
fn create_workbench(handle: tauri::AppHandle, app: State<'_, App>, name: String) -> Result<Mutated<i64>, String> {
    exec_create_workbench(&app.store, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn rename_workbench(handle: tauri::AppHandle, app: State<'_, App>, id: i64, name: String) -> Result<Mutated<()>, String> {
    exec_rename_workbench(&app.store, id, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn set_workbench_description(handle: tauri::AppHandle, app: State<'_, App>, id: i64, description: String) -> Result<Mutated<()>, String> {
    exec_set_workbench_description(&app.store, id, &description, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn set_workbench_layout(handle: tauri::AppHandle, app: State<'_, App>, id: i64, layout: Option<String>) -> Result<Mutated<()>, String> {
    exec_set_workbench_layout(&app.store, id, layout.as_deref(), |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn set_workbench_pad(handle: tauri::AppHandle, app: State<'_, App>, id: i64, body: String, revision: i64) -> Result<Mutated<PadSave>, String> {
    exec_set_workbench_pad(&app.store, id, &body, revision, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn append_workbench_pad(handle: tauri::AppHandle, app: State<'_, App>, id: i64, text: String) -> Result<Mutated<Pad>, String> {
    exec_append_workbench_pad(&app.store, id, &text, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn delete_workbench(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    exec_delete_workbench(&app.store, id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn workbench_add_articles(handle: tauri::AppHandle, app: State<'_, App>, id: i64, articles: Vec<i64>) -> Result<Mutated<()>, String> {
    exec_workbench_add_articles(&app.store, id, &articles, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn workbench_remove_articles(handle: tauri::AppHandle, app: State<'_, App>, id: i64, articles: Vec<i64>) -> Result<Mutated<()>, String> {
    exec_workbench_remove_articles(&app.store, id, &articles, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn list_concepts(app: State<'_, App>) -> Result<Vec<ConceptRow>, String> {
    concepts::list(&app.store)
}

#[tauri::command(async)]
fn get_concept(app: State<'_, App>, id: i64) -> Result<ConceptRow, String> {
    concepts::get(&app.store, id)
}

#[tauri::command(async)]
fn create_concept(app: State<'_, App>, input: ConceptInput) -> Result<i64, String> {
    concepts::create(&app.store, &input)
}

#[tauri::command(async)]
fn update_concept(app: State<'_, App>, id: i64, input: ConceptInput) -> Result<(), String> {
    concepts::update(&app.store, id, &input)
}

#[tauri::command(async)]
fn append_concept_note(app: State<'_, App>, id: i64, text: String) -> Result<ConceptRow, String> {
    concepts::append_note(&app.store, id, &text)
}

#[tauri::command(async)]
fn delete_concept(app: State<'_, App>, id: i64) -> Result<(), String> {
    concepts::delete(&app.store, id)
}

#[tauri::command(async)]
fn record_concept_encounter(app: State<'_, App>, id: i64, recalled: bool) -> Result<ConceptRow, String> {
    concepts::record_encounter(&app.store, id, recalled, encounters::unix_now())
}

/// The user's name for the article; blank goes back to the title the app found.
#[tauri::command(async)]
fn set_article_title(handle: tauri::AppHandle, app: State<'_, App>, id: i64, title: String) -> Result<Mutated<()>, String> {
    exec_set_article_title(&app.store, id, &title, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn set_favorite(handle: tauri::AppHandle, app: State<'_, App>, id: i64, favorite: bool) -> Result<Mutated<()>, String> {
    exec_set_favorite(&app.store, id, favorite, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// The memo beside the Reader, written from `revision` (`Store::set_note`). `note-changed` tells every window of a save
/// that lands, not `data-changed`: that would reload the library too.
#[tauri::command(async)]
fn set_article_note(handle: tauri::AppHandle, app: State<'_, App>, id: i64, body: String, revision: i64) -> Result<NoteSave, String> {
    let save = app.store.set_note(id, &body, revision).map_err(err)?.ok_or_else(|| msg!("note.articleGone"))?;
    if let NoteSave::Saved(note) = &save {
        let _ = handle.emit("note-changed", note);
    }
    Ok(save)
}

/// A sticky's メモに足す: `text` after the memo as stored, whichever revision the window holds; `note-changed` follows.
#[tauri::command(async)]
fn append_article_note(handle: tauri::AppHandle, app: State<'_, App>, id: i64, text: String) -> Result<Note, String> {
    let note = app.store.append_note(id, &text).map_err(err)?.ok_or_else(|| msg!("note.articleGone"))?;
    let _ = handle.emit("note-changed", &note);
    Ok(note)
}

#[tauri::command(async)]
fn add_tag(handle: tauri::AppHandle, app: State<'_, App>, id: i64, name: String) -> Result<Mutated<()>, String> {
    exec_add_tag(&app.store, id, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn remove_tag(handle: tauri::AppHandle, app: State<'_, App>, id: i64, name: String) -> Result<Mutated<()>, String> {
    exec_remove_tag(&app.store, id, &name, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn get_article(app: State<'_, App>, id: i64) -> Result<Option<ArticleView>, String> {
    translate::article_view(&app.store, id)
}

fn exec_delete_articles(store: &Store, ids: &[i64], mut emit_data_change: impl FnMut(&ChangeEnvelope)) -> Result<Mutated<usize>, String> {
    let mut deleted_ids = Vec::new();
    let mut touched_vocab = false;
    let mut touched_feeds = false;
    let mut result = Ok(());
    for &id in ids {
        match store.delete_article_with_impact(id) {
            Ok(impact) => {
                if impact.deleted {
                    deleted_ids.push(id);
                }
                touched_vocab |= impact.touched_vocab;
                touched_feeds |= impact.touched_feeds;
            }
            Err(e) => {
                result = Err(err(e));
                break;
            }
        }
    }
    let deleted = deleted_ids.len();
    let mut changes = Vec::new();
    if !deleted_ids.is_empty() {
        changes.push(DataChange::ArticlesDeleted { ids: deleted_ids });
        changes.push(DataChange::Tags);
        changes.push(DataChange::Groups);
        changes.push(DataChange::Workbenches);
        changes.push(DataChange::StudySites);
        changes.push(DataChange::Relevance);
    }
    if touched_vocab {
        changes.push(DataChange::Vocab);
    }
    if touched_feeds {
        changes.push(DataChange::Feeds);
    }
    match result {
        Ok(()) => {
            if changes.is_empty() {
                unchanged_mutation(store, deleted)
            } else {
                Ok(finish_mutation_with(store, deleted, changes, emit_data_change))
            }
        }
        Err(e) => {
            if !changes.is_empty() {
                let envelope = store.record_change(changes);
                emit_data_change(&envelope);
            }
            Err(e)
        }
    }
}

/// Removes the articles and everything derived from them (`Store::delete_article`), returning how many there were.
/// One transaction each, so a long list never holds the store from the job runners.
#[tauri::command(async)]
fn delete_articles(handle: tauri::AppHandle, app: State<'_, App>, ids: Vec<i64>) -> Result<Mutated<usize>, String> {
    exec_delete_articles(&app.store, &ids, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn article_for_url(app: State<'_, App>, url: String) -> Result<Option<ArticleRow>, String> {
    if let Some(id) = tauri::Url::parse(&url).ok().as_ref().and_then(browser::pdf_article) {
        return app.store.article_row(id).map_err(err);
    }
    let Ok(norm) = normalize(&url) else {
        return Ok(None);
    };
    match app.store.find_article_by_url(norm.as_str()).map_err(err)? {
        Some(id) => app.store.article_row(id).map_err(err),
        None => Ok(None),
    }
}

/// Translation for the page overlay: saved units where available, the LLM for the rest unless
/// `cached_only`, which lets the overlay show what is saved without waiting on what is not. `fresh`
/// translates all of it again, for a saved PDF's page only: a remote page must not bypass the cache.
/// Nothing is deleted first, so a provider failure leaves the old translation saved.
/// Snippets come from an untrusted page, so size and count are bounded. `target` is the
/// overlay's choice for the page ("en" for a Japanese page); anything else means Japanese.
#[tauri::command]
async fn overlay_translate(
    app: State<'_, App>,
    browser: State<'_, Browser>,
    webview: Webview,
    snippets: Vec<String>,
    target: Option<String>,
    cached_only: bool,
    fresh: Option<bool>,
) -> Result<Vec<Option<Vec<Unit>>>, String> {
    browser::ensure_translation_allowed(&webview, &browser)?;
    if snippets.len() > OVERLAY_MAX_SNIPPETS || snippets.iter().any(|s| s.len() > OVERLAY_MAX_SNIPPET_BYTES) {
        return Err("request too large".into());
    }
    // The engine and the key its translations go under, fixed for the whole call: the wait below can outlast a settings change.
    let tr = translate::translator(&app.store, &app.providers.llm, translate::target(&app.store)?.for_source(target.as_deref() == Some("en")))?;
    let target = &tr.key();
    let document = browser.document(webview.label());
    // The page within it: a route that pushState opens is another page in the same document.
    let page = browser::page_key(&webview);
    let article = webview.url().ok().as_ref().and_then(browser::pdf_article);
    let fresh = fresh == Some(true) && article.is_some();
    let saved = || {
        if fresh {
            Ok(Default::default())
        } else {
            translate::saved_units(&app.store, article, &snippets, target)
        }
    };
    let hashes: Vec<String> = snippets.iter().map(|s| segments::source_hash(s)).collect();
    let mut cached = saved()?;
    // Unowned, a saved page's own text (none of its article's blocks) would count as unused: also what it translated
    // before it was saved, which a page not saved yet notes for its save.
    let owner = browser::page_article(&webview);
    match owner {
        Some(id) => {
            if let Err(e) = app.store.claim_segments(id, &hashes) {
                log::warn!("overlay translate: keeping the translations of article {id}'s page: {e}");
            }
        }
        None => {
            if let Some(page) = &page {
                browser.note_unowned(webview.label(), page, &hashes);
            }
        }
    }
    if !cached_only && hashes.iter().any(|h| !cached.contains_key(h)) {
        let _permit = app.overlay_llm.acquire().await.map_err(err)?;
        // This wait can take minutes behind other calls: the page may be gone, and whatever was
        // translating the same text meanwhile has saved it. Sending it again only makes the wait longer.
        if browser.document(webview.label()) != document {
            return Err("page left".into());
        }
        cached = saved()?;
        let mut misses: Vec<usize> = Vec::new();
        for (i, h) in hashes.iter().enumerate() {
            if !cached.contains_key(h) && !misses.iter().any(|&j| hashes[j] == *h) {
                misses.push(i);
            }
        }
        if !misses.is_empty() {
            let batch: Vec<String> = misses.iter().map(|&i| snippets[i].clone()).collect();
            let t = tr.translate(&batch).await;
            let rows: Vec<SegmentRow> = misses
                .iter()
                .zip(&t.results)
                .filter_map(|(&i, r)| r.as_ref().map(|(u, o)| (hashes[i].as_str(), &u[..], o.provider.as_str(), o.model.as_deref())))
                .collect();
            // Saved during the wait or the call, the page's rows go to its article; one the tab has left keeps what it had.
            let owner = if browser.document(webview.label()) == document && browser::page_key(&webview) == page {
                browser::page_article(&webview)
            } else {
                owner
            };
            app.store.insert_segments(target, tr.prompt_version(), owner, &rows).map_err(err)?;
            // A paragraph that is a whole block is the Reader's translation too, and the article's ⋯ offers 訳し直す by what it has.
            if let Some(id) = article.filter(|_| !rows.is_empty()) {
                emit_change(&app.store, webview.app_handle(), vec![DataChange::Article { id }]);
            }
            for (&i, r) in misses.iter().zip(t.results) {
                if let Some((units, _)) = r {
                    cached.insert(hashes[i].clone(), units);
                }
            }
            if let Some(e) = t.error {
                log::warn!("overlay translate: {e}");
            }
        }
    }
    Ok(hashes.iter().map(|h| cached.get(h).cloned()).collect())
}

#[tauri::command(async)]
fn summarize_article(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    summarize::enqueue(&app.store, id)?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Article { id }], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// Records a semantic store change and broadcasts it on `data-changed`.
pub(crate) fn emit_change(store: &Store, handle: &tauri::AppHandle, changes: Vec<DataChange>) -> ChangeEnvelope {
    let envelope = store.record_change(changes);
    let _ = handle.emit(DATA_CHANGED_EVENT, &envelope);
    envelope
}

fn job_data_changes(job: &JobRow, phase: jobs::JobPhase) -> Vec<DataChange> {
    if let Some(id) = job.article_id {
        let mut changes = vec![DataChange::Article { id }];
        if phase != jobs::JobPhase::Claimed {
            if job.job_type == classify::JOB_TYPE {
                changes.push(DataChange::Tags);
            } else if job.job_type == relevance::JOB_TYPE || job.job_type == ingest::JOB_TYPE || job.job_type == ingest::REEXTRACT_JOB {
                changes.push(DataChange::Relevance);
            }
        }
        return changes;
    }
    // Non-article jobs only mutate visible rows after writing results.
    if phase == jobs::JobPhase::Claimed {
        return Vec::new();
    }
    match job.job_type.as_str() {
        vocab::JOB_TYPE => vec![DataChange::Vocab],
        feed_filter::JOB_TYPE => vec![DataChange::Feeds, DataChange::Articles],
        _ => Vec::new(),
    }
}

fn finish_vocab_mutation_with<T>(store: &Store, value: T, emit: impl FnOnce(&ChangeEnvelope)) -> Mutated<T> {
    finish_mutation_with(store, value, vec![DataChange::Vocab], emit)
}

fn exec_vocab_add(store: &Store, capture: &vocab::Capture, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<vocab::Added>, String> {
    let added = vocab::capture(store, capture)?;
    Ok(finish_vocab_mutation_with(store, added, emit))
}

fn exec_overlay_vocab_capture(store: &Store, capture: &vocab::Capture, emit: impl FnOnce(&ChangeEnvelope)) -> Result<vocab::Added, String> {
    let added = vocab::capture(store, capture)?;
    let envelope = store.record_change(vec![DataChange::Vocab]);
    emit(&envelope);
    Ok(added)
}

fn exec_vocab_set_meaning(store: &Store, id: i64, meaning: &str, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::set_meaning(store, id, meaning)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

fn exec_vocab_suspend(store: &Store, id: i64, suspended: bool, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::set_suspended(store, id, suspended)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

fn exec_vocab_delete(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::delete(store, id)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

fn exec_vocab_retry(store: &Store, id: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::retry(store, id)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

fn exec_vocab_record_encounter(store: &Store, id: i64, recalled: bool, now: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<()>, String> {
    vocab::record_encounter(store, id, recalled, now)?;
    Ok(finish_vocab_mutation_with(store, (), emit))
}

fn exec_vocab_record_clean_reads(store: &Store, ids: &[i64], now: i64, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<Vec<i64>>, String> {
    let graduated = vocab::record_clean_reads(store, ids, now)?;
    Ok(finish_vocab_mutation_with(store, graduated, emit))
}

fn exec_vocab_record_flip_signal(store: &Store, capture: &vocab::Capture, emit: impl FnOnce(&ChangeEnvelope)) -> Result<Mutated<vocab::Added>, String> {
    let added = vocab::record_flip_signal(store, capture)?;
    Ok(finish_vocab_mutation_with(store, added, emit))
}

#[tauri::command(async)]
fn sync_token(app: State<'_, App>) -> Result<SyncToken, String> {
    app.store.sync_token().map_err(err)
}

#[tauri::command(async)]
fn vocab_add(handle: tauri::AppHandle, app: State<'_, App>, capture: vocab::Capture) -> Result<Mutated<vocab::Added>, String> {
    let out = exec_vocab_add(&app.store, &capture, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(out)
}

/// 単語を登録 from a page's overlay. Exposed to remote pages: the selection is untrusted and
/// bounded (`vocab::validate`), the page must be on screen, and captures are spaced out
/// (`browser::ensure_capture_allowed`). The source is the webview's own URL, not the page's word.
/// Keeps its response to `vocab::Added` (never exposing internal sync tokens to remote pages);
/// app windows receive the change through `data-changed`.
#[tauri::command(async)]
fn overlay_vocab(app: State<'_, App>, browser: State<'_, Browser>, webview: Webview, selection: String, sentence: String) -> Result<vocab::Added, String> {
    if selection.len() > 4 * vocab::MAX_SURFACE || sentence.len() > 4 * vocab::MAX_SENTENCE {
        return Err("request too large".into());
    }
    browser::ensure_capture_allowed(&webview, &browser)?;
    let url = webview.url().map_err(err)?;
    let article_id = browser::page_article(&webview);
    // A saved PDF's address is the viewer's, good for nothing once saved: the article is the source.
    let url = browser::pdf_article(&url).is_none().then(|| url.to_string());
    let capture = vocab::Capture { surface: selection, sentence, article_id, block_id: None, url, explanation: None };
    let handle = webview.app_handle();
    let added = exec_overlay_vocab_capture(&app.store, &capture, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(added)
}

#[tauri::command(async)]
fn vocab_list(app: State<'_, App>) -> Result<Vec<vocab::Entry>, String> {
    vocab::list(&app.store)
}

#[tauri::command(async)]
fn vocab_set_meaning(handle: tauri::AppHandle, app: State<'_, App>, id: i64, meaning: String) -> Result<Mutated<()>, String> {
    exec_vocab_set_meaning(&app.store, id, &meaning, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn vocab_suspend(handle: tauri::AppHandle, app: State<'_, App>, id: i64, suspended: bool) -> Result<Mutated<()>, String> {
    exec_vocab_suspend(&app.store, id, suspended, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn vocab_delete(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    exec_vocab_delete(&app.store, id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn vocab_retry(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<Mutated<()>, String> {
    let out = exec_vocab_retry(&app.store, id, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(out)
}

#[tauri::command(async)]
fn vocab_record_encounter(handle: tauri::AppHandle, app: State<'_, App>, id: i64, recalled: bool) -> Result<Mutated<()>, String> {
    exec_vocab_record_encounter(&app.store, id, recalled, encounters::unix_now(), |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

/// Returns the entries that graduated.
#[tauri::command(async)]
fn vocab_record_clean_reads(handle: tauri::AppHandle, app: State<'_, App>, ids: Vec<i64>) -> Result<Mutated<Vec<i64>>, String> {
    exec_vocab_record_clean_reads(&app.store, &ids, encounters::unix_now(), |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn vocab_record_flip_signal(handle: tauri::AppHandle, app: State<'_, App>, capture: vocab::Capture) -> Result<Mutated<vocab::Added>, String> {
    let out = exec_vocab_record_flip_signal(&app.store, &capture, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })?;
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(out)
}

#[tauri::command(async)]
fn export_vocab_csv(app: State<'_, App>) -> Result<String, String> {
    Ok(vocab::export_csv(&app.store, &app.data_dir.join("exports"))?.display().to_string())
}

/// Turns automatic translation of one article off or back on; its open pages follow at once.
#[tauri::command(async)]
fn set_translate_manual(app: State<'_, App>, browser: State<'_, Browser>, handle: tauri::AppHandle, id: i64, on: bool) -> Result<Mutated<()>, String> {
    translate::set_manual(&app.store, id, on)?;
    browser.reconfigure(&handle)?;
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Article { id }], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

/// Articles being translated or waiting to be, for the article list.
#[tauri::command(async)]
fn translation_status(app: State<'_, App>) -> Result<Vec<translate::Progress>, String> {
    translate::in_progress(&app.store)
}

#[tauri::command(async)]
fn translate_article(handle: tauri::AppHandle, app: State<'_, App>, id: i64, fresh: Option<bool>) -> Result<Mutated<()>, String> {
    let target = translate::article_target(&app.store, id)?;
    if fresh == Some(true) {
        translate::retranslate(&app.store, id, &target)?;
    } else {
        translate::enqueue(&app.store, id, &target)?;
    }
    app.wake_llm.iter().for_each(|w| w.notify_one());
    Ok(finish_mutation_with(&app.store, (), vec![DataChange::Article { id }], |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    }))
}

#[tauri::command]
async fn search_blocks(app: State<'_, App>, query: String, filter: Option<ArticleFilter>, articles: Option<Vec<i64>>) -> Result<SearchResult, String> {
    let articles = match articles {
        Some(ids) => Some(ids),
        None => app.store.article_ids(&filter.unwrap_or(ArticleFilter::All)).map_err(err)?,
    };
    search::search(&app.store, &app.providers.embedder, &query, articles.as_deref(), &translate::target(&app.store)?, 30).await
}

/// `search_blocks` across the user's own writing too (`search::search_knowledge`).
#[tauri::command]
async fn search_knowledge(
    app: State<'_, App>,
    query: String,
    kind: search::SearchKind,
    filter: Option<ArticleFilter>,
    articles: Option<Vec<i64>>,
) -> Result<search::KnowledgeSearchResult, String> {
    let workbench = match filter {
        Some(ArticleFilter::Group { id }) => Some(id),
        _ => None,
    };
    let articles = match articles {
        Some(ids) => Some(ids),
        None => app.store.article_ids(&filter.unwrap_or(ArticleFilter::All)).map_err(err)?,
    };
    search::search_knowledge(&app.store, &app.providers.embedder, &query, kind, articles.as_deref(), workbench, &translate::target(&app.store)?, 30).await
}

/// The user's earlier writing close to an article, for the reader's companion (design-review §43, Ambient Surfacing).
#[tauri::command]
async fn related_knowledge(app: State<'_, App>, article_id: i64) -> Result<Vec<search::UserDocHit>, String> {
    search::related_knowledge(&app.store, app.providers.embedder.model_id(), article_id, search::RELATED_MIN_SCORE, 8)
}

/// The concepts named in an article and the words due in it, for the reader's 学習 tab (design-review §43).
#[tauri::command(async)]
fn article_encounters(app: State<'_, App>, article_id: i64) -> Result<learning::ArticleEncounters, String> {
    learning::article_encounters(&app.store, article_id, encounters::unix_now())
}

#[tauri::command]
async fn comprehension_question(app: State<'_, App>, article_id: i64, include_edge_case: bool) -> Result<learning::ComprehensionPrompt, String> {
    learning::comprehension_question(&app.store, &app.providers.llm, &app.chat_llm, article_id, include_edge_case).await
}

#[tauri::command]
async fn comprehension_evaluate(
    app: State<'_, App>,
    article_id: i64,
    question: String,
    answer: String,
    edge_case_prompt: Option<String>,
) -> Result<learning::ComprehensionFeedback, String> {
    learning::comprehension_evaluate(&app.store, &app.providers.llm, &app.chat_llm, article_id, &question, &answer, edge_case_prompt.as_deref()).await
}

#[tauri::command]
async fn exercise_hint(app: State<'_, App>, article_id: i64, level: u8, stuck_note: Option<String>) -> Result<learning::ExerciseHint, String> {
    learning::exercise_hint(&app.store, &app.providers.llm, &app.chat_llm, article_id, level, stuck_note.as_deref()).await
}

const MAX_SETTLED_CHAT_REQUESTS: usize = 64;

#[derive(Clone, Debug, serde::Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
enum ChatAskStatus {
    Pending,
    Done {
        #[serde(rename = "threadId")]
        thread_id: i64,
        message: ChatMessage,
    },
    Failed {
        error: String,
    },
}

#[derive(Default)]
struct ChatRequestStore {
    entries: HashMap<String, ChatAskStatus>,
    settled_order: std::collections::VecDeque<String>,
}

impl ChatRequestStore {
    fn start(&mut self, id: String) {
        self.entries.insert(id, ChatAskStatus::Pending);
    }

    fn finish(&mut self, id: String, status: ChatAskStatus) {
        self.entries.insert(id.clone(), status);
        self.settled_order.push_back(id);
        while self.settled_order.len() > MAX_SETTLED_CHAT_REQUESTS {
            if let Some(old) = self.settled_order.pop_front()
                && !matches!(self.entries.get(&old), Some(ChatAskStatus::Pending))
            {
                self.entries.remove(&old);
            }
        }
    }

    fn get(&self, id: &str) -> Option<ChatAskStatus> {
        self.entries.get(id).cloned()
    }
}

#[derive(Default)]
struct ChatRequests(Mutex<ChatRequestStore>);

#[derive(Clone, serde::Serialize)]
struct ChatSettledEvent {
    #[serde(rename = "sendId")]
    send_id: String,
    #[serde(rename = "threadId", skip_serializing_if = "Option::is_none")]
    thread_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments, reason = "Tauri's injected state, then the call's own arguments")]
async fn chat_ask(
    handle: tauri::AppHandle,
    app: State<'_, App>,
    requests: State<'_, ChatRequests>,
    thread_id: Option<i64>,
    question: String,
    scope: Scope,
    llm: Option<ChainEntry>,
    request_id: Option<String>,
) -> Result<ChatMessage, String> {
    if let Some(send_id) = request_id.as_ref() {
        browser::lock(&requests.0).start(send_id.clone());
    }
    let res = app.chat(thread_id, &question, scope, llm).await;
    if let Some(send_id) = request_id {
        let (status, payload) = match &res {
            Ok(m) => (
                ChatAskStatus::Done { thread_id: m.thread_id, message: m.clone() },
                ChatSettledEvent { send_id: send_id.clone(), thread_id: Some(m.thread_id), message: Some(m.clone()), error: None },
            ),
            Err(e) => (
                ChatAskStatus::Failed { error: e.clone() },
                ChatSettledEvent { send_id: send_id.clone(), thread_id: None, message: None, error: Some(e.clone()) },
            ),
        };
        browser::lock(&requests.0).finish(send_id, status);
        let _ = handle.emit("chat-settled", payload);
    }
    res
}

#[tauri::command]
fn chat_ask_status(requests: State<'_, ChatRequests>, request_id: String) -> Option<ChatAskStatus> {
    browser::lock(&requests.0).get(&request_id)
}

#[tauri::command(async)]
fn chat_threads(app: State<'_, App>) -> Result<Vec<ChatThread>, String> {
    app.store.chat_threads().map_err(err)
}

#[tauri::command(async)]
fn chat_messages(app: State<'_, App>, thread_id: i64) -> Result<Vec<ChatMessage>, String> {
    app.store.chat_messages(thread_id).map_err(err)
}

#[tauri::command(async)]
fn chat_delete_thread(app: State<'_, App>, thread_id: i64) -> Result<(), String> {
    app.store.delete_chat_thread(thread_id).map_err(err)
}

/// Asks about a passage of an article, or of a sticky's answer (`parent`); the answer is stored as a sticky.
#[tauri::command]
#[allow(clippy::too_many_arguments, reason = "Tauri's injected state, then the call's own arguments")]
async fn sticky_ask(
    handle: tauri::AppHandle,
    app: State<'_, App>,
    article_id: i64,
    block_id: Option<i64>,
    parent: Option<i64>,
    origin: StickyOrigin,
    kind: StickyKind,
    quote: String,
    quote_prefix: Option<String>,
    quote_suffix: Option<String>,
    question: String,
) -> Result<Sticky, String> {
    let new = stickies::Ask {
        article_id,
        block_id,
        parent,
        origin,
        kind,
        quote: &quote,
        quote_prefix: quote_prefix.as_deref(),
        quote_suffix: quote_suffix.as_deref(),
        question: &question,
    };
    let sticky = stickies::ask(&app.store, &app.providers.llm, &app.chat_llm, new).await?;
    let _ = handle.emit("stickies-changed", sticky.article_id);
    Ok(sticky)
}

/// Asks on in a sticky; the answer is stored in it.
#[tauri::command]
async fn sticky_follow_up(handle: tauri::AppHandle, app: State<'_, App>, id: i64, question: String) -> Result<Sticky, String> {
    let sticky = stickies::follow_up(&app.store, &app.providers.llm, &app.chat_llm, id, &question).await?;
    let _ = handle.emit("stickies-changed", sticky.article_id);
    Ok(sticky)
}

/// メモに下書き: a draft for the article's memo of what a sticky says. Nothing is stored.
#[tauri::command]
async fn sticky_note_draft(app: State<'_, App>, id: i64) -> Result<String, String> {
    stickies::note_draft(&app.store, &app.providers.llm, &app.chat_llm, id).await
}

#[tauri::command(async)]
fn list_stickies(app: State<'_, App>, article_id: i64) -> Result<Vec<Sticky>, String> {
    stickies::list(&app.store, article_id)
}

#[tauri::command(async)]
fn delete_sticky(handle: tauri::AppHandle, app: State<'_, App>, id: i64) -> Result<(), String> {
    if let Some(article_id) = stickies::delete(&app.store, id)? {
        let _ = handle.emit("stickies-changed", article_id);
    }
    Ok(())
}

#[tauri::command(async)]
fn get_chat_budget(app: State<'_, App>) -> Result<chat::Budget, String> {
    chat::budget(&app.store)
}

#[tauri::command(async)]
fn set_chat_budget(handle: tauri::AppHandle, app: State<'_, App>, budget: chat::Budget) -> Result<Mutated<()>, String> {
    chat::set_budget(&app.store, budget)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

#[tauri::command(async)]
fn get_auto_summarize(app: State<'_, App>) -> Result<summarize::Auto, String> {
    summarize::auto(&app.store)
}

#[tauri::command(async)]
fn set_auto_summarize(handle: tauri::AppHandle, app: State<'_, App>, mode: summarize::Auto) -> Result<Mutated<()>, String> {
    summarize::set_auto(&app.store, mode)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

#[tauri::command(async)]
fn set_read(handle: tauri::AppHandle, app: State<'_, App>, id: i64, read: bool) -> Result<Mutated<()>, String> {
    exec_set_read(&app.store, id, read, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command(async)]
fn mark_read(handle: tauri::AppHandle, app: State<'_, App>, ids: Vec<i64>) -> Result<Mutated<usize>, String> {
    exec_mark_read(&app.store, &ids, |envelope| {
        let _ = handle.emit(DATA_CHANGED_EVENT, envelope);
    })
}

#[tauri::command]
fn db_path(app: State<'_, App>) -> String {
    app.db_path.clone()
}

#[derive(serde::Serialize, TS)]
#[ts(export)]
struct Settings {
    db_path: String,
    data_dir: String,
    location: Kind,
    /// Why the folder the user chose is not in use.
    location_warning: Option<String>,
    log_dir: String,
    backup_dir: String,
    backup_keep: u64,
}

#[tauri::command(async)]
fn get_settings(app: State<'_, App>, loc: State<'_, Location>) -> Result<Settings, String> {
    Ok(Settings {
        db_path: app.db_path.clone(),
        data_dir: app.data_dir.display().to_string(),
        location: loc.kind,
        location_warning: loc.warning.clone(),
        log_dir: app.log_dir.display().to_string(),
        backup_dir: backup_dir(&app).display().to_string(),
        backup_keep: backup::keep_generations(&app.store)?,
    })
}

#[derive(serde::Serialize, TS)]
#[ts(export)]
struct PickedDir {
    path: String,
    /// It already holds a Lattice database, which `set_data_dir` can switch to instead of copying.
    has_data: bool,
}

fn open_in_explorer(dir: &Path) -> Result<(), String> {
    let explorer =
        std::env::var_os("SystemRoot").map(PathBuf::from).ok_or_else(|| msg!("location.openFailed", error = "SystemRoot is not set"))?.join("explorer.exe");
    std::process::Command::new(explorer).arg(dir).spawn().map_err(|e| msg!("location.openFailed", error = e.to_string()))?;
    Ok(())
}

#[tauri::command(async)]
fn open_data_dir(app: State<'_, App>) -> Result<(), String> {
    open_in_explorer(&app.data_dir)
}

#[tauri::command(async)]
fn open_log_dir(app: State<'_, App>) -> Result<(), String> {
    open_in_explorer(&app.log_dir)
}

/// Translations no saved article uses (`Store::unused_translations`): mostly pages not in the library. The first
/// count after migration 40 lays out every saved PDF, which can take minutes, so it runs off the async workers.
#[tauri::command]
async fn unused_translations(app: State<'_, App>) -> Result<usize, String> {
    let store = app.store.clone();
    tokio::task::spawn_blocking(move || store.unused_translations()).await.map_err(err)?.map_err(err)
}

#[tauri::command]
async fn delete_unused_translations(app: State<'_, App>) -> Result<usize, String> {
    let store = app.store.clone();
    tokio::task::spawn_blocking(move || store.delete_unused_translations()).await.map_err(err)?.map_err(err)
}

/// Picks the new data folder with a native dialog (the webview never passes a path).
#[tauri::command]
async fn pick_data_dir(app: State<'_, App>, loc: State<'_, Location>, handle: tauri::AppHandle) -> Result<Option<PickedDir>, String> {
    use tauri_plugin_dialog::DialogExt;
    if loc.kind == Kind::Portable {
        return Err(msg!("location.portable"));
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = handle.dialog().file().set_title(ui_text(&app, "データの保存場所を選ぶ", "Choose where to keep the data")).set_directory(&app.data_dir);
    if let Some(w) = handle.get_window("main") {
        dialog = dialog.set_parent(&w);
    }
    dialog.pick_folder(move |p| {
        let _ = tx.send(p);
    });
    let Some(picked) = rx.await.map_err(err)? else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(err)?;
    let canonical = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    location::check_target(&canonical(&app.data_dir), &canonical(&path))?;
    let has_data = path.join(location::DB_FILE).exists();
    *lock(&app.picked_dir) = Some(path.clone());
    Ok(Some(PickedDir { path: path.display().to_string(), has_data }))
}

/// Uses the picked folder from the next start: copies the data there (`copy`), or switches to the
/// Lattice data already in it. The current folder is left as it is.
#[tauri::command]
async fn set_data_dir(app: State<'_, App>, copy: bool) -> Result<String, String> {
    let target = lock(&app.picked_dir).take().ok_or_else(|| msg!("location.pickAgain"))?;
    let has_data = target.join(location::DB_FILE).exists();
    if copy && has_data {
        return Err(msg!("location.hasData"));
    }
    if !copy && !has_data {
        return Err(msg!("location.noData"));
    }
    if copy {
        let (from, to) = (app.data_dir.clone(), target.clone());
        tauri::async_runtime::spawn_blocking(move || location::copy_data(&from, &to)).await.map_err(err)??;
        log::info!("copied the data from {} to {}", app.data_dir.display(), target.display());
    }
    let default_dir = location::default_dir().ok_or_else(|| msg!("location.noDefaultFolder"))?;
    location::write_bootstrap(&default_dir, &target)
        .map_err(|e| msg!("location.recordFailed", path = default_dir.join(location::BOOTSTRAP_FILE).display().to_string(), error = e.to_string()))?;
    Ok(target.display().to_string())
}

/// What `AppHandle::restart` does on the main thread, where a sync command runs, but without `--autostart`: a restart
/// passes the arguments on, and a process started at sign-in would come back hidden in the tray.
#[tauri::command]
fn restart_app(handle: tauri::AppHandle) {
    let mut env = handle.env();
    env.args_os.retain(|a| a != tray::AUTOSTART_ARG);
    handle.cleanup_before_exit();
    tauri::process::restart(&env)
}

/// Launch at sign-in. The OS registration is the only record, so turning it off in Task
/// Manager's Startup apps shows here too.
#[tauri::command(async)]
fn get_autostart(handle: tauri::AppHandle) -> Result<bool, String> {
    handle.autolaunch().is_enabled().map_err(err)
}

#[tauri::command(async)]
fn set_autostart(handle: tauri::AppHandle, app: State<'_, App>, on: bool) -> Result<Mutated<()>, String> {
    let launch = handle.autolaunch();
    if on {
        launch.enable()
    } else {
        launch.disable()
    }
    .map_err(err)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

/// Fallback chain plus where each API key comes from ("stored" / "env"); never the keys.
#[derive(serde::Serialize, TS)]
#[ts(export)]
struct LlmSettings {
    chain: Vec<ChainEntry>,
    /// Whether a provider was chosen (`chain::configured`); otherwise `chain` is the default.
    configured: bool,
    #[ts(type = "\"stored\" | \"env\" | null")]
    openai_key: Option<&'static str>,
    #[ts(type = "\"stored\" | \"env\" | null")]
    gemini_key: Option<&'static str>,
    #[ts(type = "\"stored\" | \"env\" | null")]
    anthropic_key: Option<&'static str>,
}

#[tauri::command(async)]
fn get_llm_settings(app: State<'_, App>) -> Result<LlmSettings, String> {
    let source = |k| chain::api_key(&app.store, k).map(|o| o.map(|(_, s)| s));
    Ok(LlmSettings {
        chain: chain::load_config(&app.store)?,
        configured: chain::configured(&app.store)?,
        openai_key: source(ProviderKind::Openai)?,
        gemini_key: source(ProviderKind::Gemini)?,
        anthropic_key: source(ProviderKind::Anthropic)?,
    })
}

/// The CLI providers on PATH, for the first-run screen's one-click setup.
#[tauri::command(async)]
fn detect_local_clis() -> Vec<chain::DetectedCli> {
    chain::detect_local_clis(std::env::var_os("PATH").as_deref())
}

/// How each chain step fared on its last call: a step that fails while a later one answers is
/// otherwise visible only in the log.
#[tauri::command(async)]
fn llm_health(app: State<'_, App>) -> Vec<chain::ProviderHealth> {
    app.providers.llm.health()
}

#[tauri::command(async)]
fn set_llm_chain(handle: tauri::AppHandle, app: State<'_, App>, chain: Vec<ChainEntry>) -> Result<Mutated<()>, String> {
    chain::save_config(&app.store, chain)?;
    let out = finish_mutation(&app.store, &handle, (), vec![DataChange::LlmSettings]);
    app.providers.llm.set(chain::load(&app.store)?);
    Ok(out)
}

#[tauri::command(async)]
fn set_api_key(handle: tauri::AppHandle, app: State<'_, App>, kind: ProviderKind, key: Option<String>) -> Result<Mutated<()>, String> {
    chain::set_api_key(&app.store, kind, key.as_deref())?;
    let out = finish_mutation(&app.store, &handle, (), vec![DataChange::LlmSettings]);
    app.providers.llm.set(chain::load(&app.store)?);
    Ok(out)
}

fn backup_dir(app: &App) -> PathBuf {
    app.data_dir.join("backups")
}

/// Writes a consistent copy of the database to app_data/backups and prunes old generations.
#[tauri::command]
async fn backup_db(app: State<'_, App>) -> Result<backup::LocalBackup, String> {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(err)?.as_secs();
    let keep = backup::keep_generations(&app.store)?;
    let (db, dir) = (PathBuf::from(&app.db_path), backup_dir(&app));
    // Its own connection: the copy (VACUUM INTO) would otherwise hold the store lock for every command and job.
    tauri::async_runtime::spawn_blocking(move || backup::backup_local(&db, &dir, secs, keep)).await.map_err(err)?
}

#[tauri::command(async)]
fn set_backup_keep(handle: tauri::AppHandle, app: State<'_, App>, keep: u64) -> Result<Mutated<()>, String> {
    backup::set_keep_generations(&app.store, keep)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::Settings]))
}

/// Wakes the runner for `job_type`, or every runner.
fn wake(app: &App, job_type: Option<&str>) {
    let is = |types: &[&str]| job_type.is_none_or(|t| types.contains(&t));
    if is(LLM_JOBS) {
        app.wake_llm.iter().for_each(|w| w.notify_one());
    }
    if is(LOCAL_JOBS) {
        app.wake_local.notify_one();
    }
    if is(BULK_JOBS) {
        app.wake_bulk.notify_one();
    }
    if is(NET_JOBS) {
        app.wake_net.iter().for_each(|w| w.notify_one());
    }
}

#[tauri::command(async)]
fn job_overview(app: State<'_, App>) -> Result<JobOverview, String> {
    job_status::overview(&app.store)
}

#[tauri::command(async)]
fn retry_job(app: State<'_, App>, id: i64) -> Result<bool, String> {
    let t = job_status::retry(&app.store, id)?;
    if let Some(t) = &t {
        wake(&app, Some(t));
    }
    Ok(t.is_some())
}

#[tauri::command(async)]
fn retry_failed_jobs(app: State<'_, App>, job_type: Option<String>) -> Result<usize, String> {
    let n = job_status::retry_failed(&app.store, job_type.as_deref())?;
    wake(&app, job_type.as_deref());
    Ok(n)
}

#[tauri::command(async)]
fn cancel_job(app: State<'_, App>, id: i64) -> Result<bool, String> {
    job_status::cancel(&app.store, id)
}

/// Writes <data>/exports/lattice-export-<UTC>.jsonl.gz (only `group`'s articles when given) and returns its path.
#[tauri::command(async)]
fn export_json(app: State<'_, App>, group: Option<i64>) -> Result<String, String> {
    Ok(export::export_file(&app.store, &app.data_dir.join("exports"), group)?.display().to_string())
}

/// Writes `json` to <data>/exports/lattice-shortcuts-<UTC>.json and returns its path.
#[tauri::command(async)]
fn export_shortcuts(app: State<'_, App>, json: String) -> Result<String, String> {
    Ok(export::export_shortcuts(&app.store, &app.data_dir.join("exports"), &json)?.display().to_string())
}

#[tauri::command(async)]
fn r2_status(app: State<'_, App>) -> Result<r2::R2Status, String> {
    r2::status(&app.store)
}

#[tauri::command(async)]
fn r2_save(handle: tauri::AppHandle, app: State<'_, App>, settings: r2::R2Settings) -> Result<Mutated<()>, String> {
    r2::save(&app.store, settings)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::R2]))
}

#[tauri::command(async)]
fn r2_clear_secret(handle: tauri::AppHandle, app: State<'_, App>) -> Result<Mutated<()>, String> {
    r2::clear_secret(&app.store)?;
    Ok(finish_mutation(&app.store, &handle, (), vec![DataChange::R2]))
}

#[tauri::command]
async fn r2_backup_now(handle: tauri::AppHandle, app: State<'_, App>, loc: State<'_, Location>) -> Result<Mutated<String>, String> {
    if loc.warning.is_some() {
        return Err(msg!("r2.fellBack"));
    }
    let on_started = || {
        emit_change(&app.store, &handle, vec![DataChange::R2]);
    };
    match r2::backup_now_notifying(&app.store, &r2::client(), app.db_path.as_ref(), &backup_dir(&app), on_started).await {
        Ok(key) => Ok(finish_mutation(&app.store, &handle, key, vec![DataChange::R2])),
        Err(e) => {
            // `backup_now` records `last_error` in the store before failing; notify status readers.
            emit_change(&app.store, &handle, vec![DataChange::R2]);
            Err(e)
        }
    }
}

const PDF_VIEWER_HTML: &str = include_str!("pdfview.html");
const PDF_VIEWER_JS: &str = include_str!("../pdfview-dist/viewer.js");
const PDF_WORKER_JS: &str = include_str!("../pdfview-dist/pdf.worker.js");
const PDF_OPENJPEG_WASM: &[u8] = include_bytes!("../pdfview-dist/openjpeg.wasm");
const PDF_JBIG2_WASM: &[u8] = include_bytes!("../pdfview-dist/jbig2.wasm");
const PDF_QCMS_WASM: &[u8] = include_bytes!("../pdfview-dist/qcms_bg.wasm");
include!(concat!(env!("OUT_DIR"), "/pdf_cmaps.rs"));
/// pdf.js runs here with the PDF's untrusted data: nothing but this origin's scripts and pdf.js's image decoders, and no way out but the overlay's IPC.
const PDF_VIEWER_CSP: &str = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost";

/// The Page view of a saved PDF, so the original opens offline and for a file with no URL: `/<id>` the
/// viewer (`src/pdfview`), `/<id>/file` the PDF, `/<id>/layout` where its text is. Only for the tab `browser_open` opened it in.
fn saved_pdf(handle: &tauri::AppHandle, label: &str, path: &str) -> tauri::http::Response<Vec<u8>> {
    let status = |code: u16| tauri::http::Response::builder().status(code).body(Vec::new()).unwrap_or_default();
    let ok = |content_type: &str, body: Vec<u8>| {
        tauri::http::Response::builder()
            .header("Content-Type", content_type)
            .header("Cross-Origin-Resource-Policy", "same-origin")
            .header("Content-Security-Policy", PDF_VIEWER_CSP)
            .body(body)
            .unwrap_or_else(|_| status(500))
    };
    if !browser::is_browser(label) {
        return status(403);
    }
    match path {
        "/assets/viewer.js" => return ok("text/javascript", PDF_VIEWER_JS.into()),
        "/assets/pdf.worker.js" => return ok("text/javascript", PDF_WORKER_JS.into()),
        "/assets/wasm/openjpeg.wasm" => return ok("application/wasm", PDF_OPENJPEG_WASM.into()),
        "/assets/wasm/jbig2.wasm" => return ok("application/wasm", PDF_JBIG2_WASM.into()),
        "/assets/wasm/qcms_bg.wasm" => return ok("application/wasm", PDF_QCMS_WASM.into()),
        _ => {}
    }
    if let Some(name) = path.strip_prefix("/assets/cmaps/") {
        return PDF_CMAPS.iter().find(|(n, _)| *n == name).map_or_else(|| status(404), |(_, bytes)| ok("application/octet-stream", bytes.to_vec()));
    }
    let (article, part) = path.rfind('/').filter(|&i| i > 0).map_or((path, ""), |i| path.split_at(i));
    let Some(id) = browser::pdf_path(article) else {
        return status(404);
    };
    if !handle.state::<Browser>().pdf_allowed(label, id) {
        return status(403);
    }
    if part.is_empty() {
        return ok("text/html; charset=utf-8", PDF_VIEWER_HTML.into());
    }
    let bytes = match handle.state::<App>().store.latest_snapshot(id) {
        Ok(Some(s)) if s.content_type.as_deref() == Some(pdf::CONTENT_TYPE) => s.body,
        Ok(_) => return status(404),
        Err(e) => {
            log::warn!("reading the PDF of article {id}: {e}");
            return status(500);
        }
    };
    match part {
        "/file" => ok(pdf::CONTENT_TYPE, bytes),
        "/layout" => match pdf::cached_regions(&handle.state::<App>().store, id, &bytes).map(|r| serde_json::to_vec(&r)) {
            Ok(Ok(json)) => ok("application/json", json),
            // The article may hold a PDF with no readable text: the viewer draws it all the same.
            _ => status(404),
        },
        _ => status(404),
    }
}

fn translation_changed(store: &Store, handle: &tauri::AppHandle, job: &JobRow) {
    if let Some(id) = job.article_id {
        emit_change(store, handle, vec![DataChange::Article { id }]);
        handle.state::<Browser>().show_saved(handle, id);
    }
}

/// Every webview's WebView2 arguments, in place of wry's defaults: their `--disable-features` (no mini menu, no
/// SmartScreen) without their `--autoplay-policy=no-user-gesture-required`, under which a page played a video's
/// sound as soon as it opened. `MediaEngagementBypassAutoplayPolicies` is off too: with it, a site where the user had
/// played sound on a few visits autoplayed with sound before any input. The webviews share one profile, and a webview
/// whose arguments differ from the first one's fails to be created (WebView2 error 0x8007139F), so every builder passes
/// these.
pub(crate) const WEBVIEW_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,MediaEngagementBypassAutoplayPolicies --autoplay-policy=document-user-activation-required";

/// Grace period after the main window appears before background workers, feed polling, and
/// startup housekeeping start touching SQLite, so initial UI queries run uncontended.
const STARTUP_DEFER: Duration = Duration::from_secs(2);

async fn defer_startup(wake: &Notify, until: Instant) {
    tokio::select! {
        _ = wake.notified() => {}
        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(until)) => {}
    }
}

struct StartupLibrary {
    loc: Location,
    store: Arc<Store>,
    llm: LlmChain,
    http: HttpClient,
    skip_sites: Vec<String>,
    study_sites: Vec<StudySiteRow>,
    elapsed_ms: u128,
}

fn open_startup_library(loc: Location) -> Result<StartupLibrary, String> {
    let started = Instant::now();
    // Only a chosen folder reads the default, and detect() has found that one.
    let (loc, store) = location::open_library(loc, &location::default_dir().unwrap_or_default())?;
    let store = Arc::new(store);
    let llm = LlmChain::new(chain::load(&store)?);
    let http = HttpClient::configured(&network::settings(&store)?)?;
    let skip_sites = translate::page_skip_sites(&store)?;
    let study_sites = study_sites::list(&store)?;
    Ok(StartupLibrary { loc, store, llm, http, skip_sites, study_sites, elapsed_ms: started.elapsed().as_millis() })
}

fn run_startup_housekeeping(
    handle: &tauri::AppHandle,
    store: &Store,
    embed_model: &str,
    wake_local: &Notify,
    wake_bulk: &Notify,
    wake_net: &[Arc<Notify>],
    wake_llm: &[Arc<Notify>],
) {
    let started = Instant::now();
    if popout::is_closing() {
        return;
    }
    match store.enqueue_missing_embeddings_incremental(embed::JOB_TYPE, embed_model, PROSE_KINDS, popout::is_closing) {
        Ok(n) if n > 0 => wake_local.notify_one(),
        Ok(_) => {}
        Err(e) => log::warn!("startup housekeeping (embeddings): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match embed::enqueue_user_docs(store, embed_model) {
        Ok(()) => wake_local.notify_one(),
        Err(e) => log::warn!("startup housekeeping (user docs): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match images::enqueue_missing(store) {
        Ok(n) if n > 0 => wake_net.iter().for_each(|w| w.notify_one()),
        Ok(_) => {}
        Err(e) => log::warn!("startup housekeeping (images): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match ingest::enqueue_outdated(store) {
        Ok(n) if n > 0 => wake_bulk.notify_one(),
        Ok(_) => {}
        Err(e) => log::warn!("startup housekeeping (reextract): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match store.inbox_auto_archive_days().and_then(|days| store.archive_stale_inbox(days)) {
        Ok(n) if n > 0 => {
            emit_change(store, handle, vec![DataChange::Articles]);
        }
        Ok(_) => {}
        Err(e) => log::warn!("startup housekeeping (archive stale inbox): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match classify::enqueue_missing(store) {
        Ok(n) if n > 0 => wake_llm[0].notify_one(),
        Ok(_) => {}
        Err(e) => log::warn!("startup housekeeping (classify): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match vocab::enqueue_missing(store) {
        Ok(()) => wake_llm[0].notify_one(),
        Err(e) => log::warn!("startup housekeeping (vocab): {e}"),
    }
    if popout::is_closing() {
        return;
    }
    match feed_filter::enqueue_pending(store) {
        Ok(n) if n > 0 => wake_llm[0].notify_one(),
        Ok(_) => {}
        Err(e) => log::warn!("startup housekeeping (feed filter): {e}"),
    }
    log::info!("startup: housekeeping finished in {}ms", started.elapsed().as_millis());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Opens the library and starts everything that works on it.
fn start(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let started = Instant::now();
    let loc = location::detect()?;
    let log_dir = location::log_dir(&loc, || app.path().local_data_dir())?;
    logging::init(&log_dir)?;

    // `webview_dir()` depends only on `Kind::Portable`, which `open_library` never changes, so
    // WebView2 creation and opening SQLite can overlap.
    let open_loc = loc.clone();
    let open_library = std::thread::spawn(move || open_startup_library(open_loc));

    // Created here rather than from the config so a portable install can give it its own
    // WebView2 profile folder (tauri.conf.json has `create: false`).
    let window_started = Instant::now();
    popout::build_main(app.handle(), &loc)?;
    let window_ms = window_started.elapsed().as_millis();

    let StartupLibrary { loc, store, llm, http, skip_sites, study_sites, elapsed_ms: library_ms } =
        open_library.join().map_err(|_| "opening the library panicked")??;
    if let Some(w) = &loc.warning {
        log::warn!("{w}");
    }
    let (dir, fell_back) = (loc.dir.clone(), loc.warning.is_some());
    app.manage(loc);
    let path = dir.join(location::DB_FILE);
    let models_dir = dir.join("models");
    pdf::configure_models(models_dir.clone(), true);
    let providers = Arc::new(Providers { llm, embedder: LocalE5::new(models_dir), http });

    app.state::<Browser>().set_skip_sites(app.handle(), skip_sites)?;
    app.state::<Browser>().set_study_sites(app.handle(), study_sites)?;

    let wake_llm: Vec<Arc<Notify>> = (0..=translate::MAX_PARALLEL).map(|_| Arc::new(Notify::new())).collect();
    let wake_local = Arc::new(Notify::new());
    let wake_bulk = Arc::new(Notify::new());
    let wake_net: Vec<Arc<Notify>> = (0..NET_WORKERS).map(|_| Arc::new(Notify::new())).collect();
    let wake_render = Arc::new(Notify::new());
    let (on_screen, wake_foreground): (OnScreen, _) = (Arc::default(), Arc::new(Notify::new()));
    let startup_grace_until = Instant::now() + STARTUP_DEFER;

    app.manage(App {
        store: store.clone(),
        providers: providers.clone(),
        wake_llm: wake_llm.clone(),
        wake_local: wake_local.clone(),
        wake_bulk: wake_bulk.clone(),
        wake_net: wake_net.clone(),
        wake_render: wake_render.clone(),
        on_screen: on_screen.clone(),
        wake_foreground: wake_foreground.clone(),
        overlay_llm: Semaphore::new(OVERLAY_LLM_CONCURRENCY),
        chat_llm: Semaphore::new(CHAT_LLM_CONCURRENCY),
        db_path: path.display().to_string(),
        data_dir: dir.clone(),
        log_dir,
        picked_dir: Mutex::new(None),
        startup_grace_until,
    });
    // Before the main window would show: a launch at sign-in starts hidden only with the icon there.
    tray::start(app.handle(), &app.state::<App>());
    popout::restore_main(app.handle(), &app.state::<App>());
    log::info!("startup: ready in {}ms (window={}ms, library={}ms)", started.elapsed().as_millis(), window_ms, library_ms);

    // Not from a fallback folder either: a phone or an agent would read and write the old copy.
    if !fell_back {
        mobile::start_publisher(app.handle());
        let handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = mobile::apply(&handle).await {
                log::warn!("starting the mobile server: {e}");
            }
            if let Err(e) = mcp::apply(&handle).await {
                log::warn!("starting the MCP server: {e}");
            }
        });
    }

    // Also puts back the jobs left running by a process that is gone (this app's last run, a stopped CLI).
    let keeper = store.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(startup_grace_until)).await;
        jobs::keep_alive(&keeper).await;
    });
    let runners = [(OTHER_LLM_JOBS, wake_llm[0].clone()), (LOCAL_JOBS, wake_local.clone()), (BULK_JOBS, wake_bulk.clone())]
        .into_iter()
        .chain(wake_net.iter().map(|w| (NET_JOBS, w.clone())));
    for (types, wake) in runners {
        let (handle, job_store, embedder_wake, llm_wake, render_wake) =
            (app.handle().clone(), store.clone(), wake_local.clone(), wake_llm.clone(), wake_render.clone());
        let fetchers = wake_net.clone();
        let on_change = move |job: &JobRow, phase: jobs::JobPhase| {
            let changes = job_data_changes(job, phase);
            if !changes.is_empty() {
                emit_change(&job_store, &handle, changes);
            } else if job.article_id.is_none()
                && job.job_type == favicons::JOB_TYPE
                && let Some(p) = job.params.as_deref().and_then(|p| serde_json::from_str::<serde_json::Value>(p).ok())
            {
                // Favicon jobs are per domain, not per article.
                let _ = handle.emit("favicon-changed", p["domain"].as_str());
            }
            // The LLM filter has queued the entries it let through.
            if phase != jobs::JobPhase::Claimed && job.job_type == feed_filter::JOB_TYPE {
                fetchers.iter().for_each(|w| w.notify_one());
            }
            if job.job_type == ingest::REEXTRACT_JOB {
                fetchers.iter().for_each(|w| w.notify_one()); // a re-extracted article has queued its images job
                embedder_wake.notify_one(); // ... and its embed job
                llm_wake.iter().for_each(|w| w.notify_one()); // ... and, if its paragraphs break otherwise now, their translation
            }
            if job.job_type == ingest::JOB_TYPE {
                embedder_wake.notify_one(); // a fetched article has just queued its embed job
                llm_wake.iter().for_each(|w| w.notify_one()); // ... and maybe its classify (and translate) job
                render_wake.notify_one(); // ... and, if it came back thin, a render job
            }
        };
        let (worker_store, worker_providers) = (store.clone(), providers.clone());
        tauri::async_runtime::spawn(async move {
            defer_startup(&wake, startup_grace_until).await;
            jobs::run_worker(worker_store, worker_providers, types, wake, on_change).await;
        });
    }
    // Rendering is heavy and needs the webview, so it has its own single runner here.
    let (handle, render_store, embedder_wake, llm_wake, net_wake) =
        (app.handle().clone(), store.clone(), wake_local.clone(), wake_llm.clone(), wake_net.clone());
    let on_render = move |article_id: i64| {
        emit_change(&render_store, &handle, vec![DataChange::Article { id: article_id }, DataChange::Relevance]);
        embedder_wake.notify_one();
        llm_wake.iter().for_each(|w| w.notify_one());
        net_wake.iter().for_each(|w| w.notify_one()); // the stored rendering has queued its images job
    };
    // Translation's own pool: 並列実行数 of its runners take an article each, sharing one gate.
    let gate = Arc::new(translate::Gate::default());
    for (index, wake) in wake_llm[1..].iter().enumerate() {
        let (handle, translate_store, worker_store, worker_providers, worker_gate, worker_wake) =
            (app.handle().clone(), store.clone(), store.clone(), providers.clone(), gate.clone(), wake.clone());
        let on_change = move |job: &JobRow, _phase: jobs::JobPhase| translation_changed(&translate_store, &handle, job);
        tauri::async_runtime::spawn(async move {
            defer_startup(&worker_wake, startup_grace_until).await;
            jobs::run_translate_worker(worker_store, worker_providers, index, worker_gate, worker_wake, on_change).await;
        });
    }
    // The reserved slot for the articles on screen, beside the LLM runners above.
    let shown = on_screen.clone();
    let ids = move || {
        let mut ids: Vec<i64> = shown.lock().unwrap_or_else(|e| e.into_inner()).values().flatten().copied().collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    };
    let (handle, fg_store, worker_store, worker_providers, fg_wake) =
        (app.handle().clone(), store.clone(), store.clone(), providers.clone(), wake_foreground.clone());
    let on_change = move |job: &JobRow, _phase: jobs::JobPhase| translation_changed(&fg_store, &handle, job);
    tauri::async_runtime::spawn(async move {
        defer_startup(&fg_wake, startup_grace_until).await;
        jobs::run_foreground(worker_store, worker_providers, ids, fg_wake, on_change).await;
    });

    let embed_model = providers.embedder.model_id().to_string();
    let (render_handle, render_store, render_model, render_wake) = (app.handle().clone(), store.clone(), embed_model.clone(), wake_render.clone());
    tauri::async_runtime::spawn(async move {
        defer_startup(&render_wake, startup_grace_until).await;
        renderer::run(render_handle, render_store, render_model, render_wake, on_render).await;
    });

    // Not from a fallback folder: its database is an old copy when the library has moved, and R2 keeps
    // a set number of generations per device, so its uploads would push out the real library's backups.
    if !fell_back {
        let (r2_handle, r2_store) = (app.handle().clone(), store.clone());
        tauri::async_runtime::spawn(r2::run_scheduler(store.clone(), path.clone(), dir.join("backups"), move || {
            emit_change(&r2_store, &r2_handle, vec![DataChange::R2]);
        }));
    }

    let (handle, poll_store, poll_http, fetchers) = (app.handle().clone(), store.clone(), providers.http.clone(), wake_net.clone());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(startup_grace_until)).await;
        feeds::poll_forever(poll_store.clone(), poll_http, move |queued| {
            let changes = if queued > 0 {
                fetchers.iter().for_each(|w| w.notify_one());
                vec![DataChange::Feeds, DataChange::Articles]
            } else {
                vec![DataChange::Feeds]
            };
            emit_change(&poll_store, &handle, changes);
        })
        .await;
    });

    let (hk_handle, hk_store, hk_local, hk_bulk, hk_net, hk_llm) =
        (app.handle().clone(), store.clone(), wake_local.clone(), wake_bulk.clone(), wake_net.clone(), wake_llm.clone());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(startup_grace_until)).await;
        let _ = tauri::async_runtime::spawn_blocking(move || {
            run_startup_housekeeping(&hk_handle, &hk_store, &embed_model, &hk_local, &hk_bulk, &hk_net, &hk_llm);
        })
        .await;
    });

    Ok(())
}

pub fn run() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = location::APP_IDENTIFIER.into();
    tauri::Builder::default()
        // First, so a second launch exits before it opens the store: it would start a second set of job runners and schedulers.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| popout::bring_back(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // The Run entry is keyed by this name, which would otherwise be the product name both builds share.
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(if cfg!(debug_assertions) {
                    "Lattice Dev"
                } else {
                    "Lattice"
                })
                .arg(tray::AUTOSTART_ARG)
                .build(),
        )
        .manage(Browser::default())
        .manage(badge::Badge::default())
        .manage(tabdrag::TabDrag::default())
        .manage(popout::Spare::default())
        .manage(popout::ReservedLabels::default())
        .manage(webview_recovery::WebviewRecovery::default())
        .manage(ChatRequests::default())
        .manage(mobile::MobileServer::default())
        .manage(mcp::McpServer::default())
        .register_asynchronous_uri_scheme_protocol(browser::PDF_SCHEME, |ctx, request, responder| {
            let (handle, label) = (ctx.app_handle().clone(), ctx.webview_label().to_string());
            tauri::async_runtime::spawn_blocking(move || responder.respond(saved_pdf(&handle, &label, request.uri().path())));
        })
        .on_window_event(|w, e| {
            mcp::on_window_event(w, e);
            popout::on_window_event(w, e);
        })
        .on_menu_event(tray::on_menu_event)
        .setup(|app| {
            if let Err(e) = start(app) {
                // Returned from here it would be Tauri's panic, with no console to show it in a release build: the app would just never appear, at every launch.
                log::error!("starting: {e}");
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                let dialog = app.dialog().message(format!("Lattice could not start.\nLatticeを起動できませんでした。\n\n{e}"));
                dialog.title("Lattice").kind(MessageDialogKind::Error).show(|_| std::process::exit(1));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            save_url,
            save_page,
            reextract_article,
            render_article,
            get_auto_render,
            get_ui_language,
            set_ui_language,
            get_ui_prefs,
            set_ui_prefs,
            set_auto_render,
            log_ui_error,
            import_urls,
            import_markdown,
            import_markdown_file,
            import_pdf_bytes,
            import_epub_bytes,
            article_image,
            favicon,
            get_image_settings,
            set_image_settings,
            get_network_settings,
            set_network_settings,
            list_articles,
            list_tags,
            set_articles_on_screen,
            set_article_note,
            append_article_note,
            set_relevance,
            classify_article,
            classify_unclassified,
            get_auto_classify,
            set_auto_classify,
            relevance_status,
            set_auto_relevance,
            set_relevance_threshold,
            rescore_relevance,
            get_translate_engine,
            set_translate_engine,
            check_translate_local,
            get_translate_keep_terms,
            set_translate_keep_terms,
            get_translate_form,
            set_translate_form,
            get_auto_translate,
            set_auto_translate,
            get_translate_parallel,
            set_translate_parallel,
            get_auto_translate_own_language,
            set_auto_translate_own_language,
            get_page_translate_skip_sites,
            set_page_translate_skip_sites,
            get_translate_instructions,
            set_translate_instructions,
            get_translation_prompt,
            get_custom_instructions,
            set_custom_instructions,
            list_feeds,
            add_feed,
            discover_feeds,
            remove_feed,
            refresh_feeds,
            rename_feed,
            set_feed_icon,
            feed_icon,
            get_feed_filter,
            set_feed_filter,
            feed_rejected,
            import_rejected,
            reevaluate_rejected,
            list_feed_folders,
            create_feed_folder,
            rename_feed_folder,
            delete_feed_folder,
            reorder_feed_folders,
            move_feeds_to_folder,
            reorder_feeds,
            import_opml,
            export_opml,
            set_favorite,
            set_article_title,
            add_tag,
            list_groups,
            create_group,
            rename_group,
            set_group_description,
            delete_group,
            group_add,
            group_remove,
            set_article_kind,
            archive_stale_inbox,
            list_study_sites,
            get_study_site,
            create_study_site,
            update_study_site,
            delete_study_site,
            set_study_site_resume,
            record_study_site_visit,
            save_site_page,
            capture_site_page,
            list_workbenches,
            get_workbench,
            create_workbench,
            rename_workbench,
            set_workbench_description,
            set_workbench_layout,
            set_workbench_pad,
            append_workbench_pad,
            delete_workbench,
            workbench_add_articles,
            workbench_remove_articles,
            list_concepts,
            get_concept,
            create_concept,
            update_concept,
            append_concept_note,
            delete_concept,
            record_concept_encounter,
            vocab_record_encounter,
            vocab_record_clean_reads,
            vocab_record_flip_signal,
            remove_tag,
            get_article,
            delete_articles,
            article_for_url,
            translate_article,
            set_translate_manual,
            translation_status,
            summarize_article,
            sync_token,
            vocab_add,
            vocab_list,
            vocab_set_meaning,
            vocab_suspend,
            vocab_delete,
            vocab_retry,
            export_vocab_csv,
            overlay_vocab,
            search_blocks,
            search_knowledge,
            related_knowledge,
            article_encounters,
            comprehension_question,
            comprehension_evaluate,
            exercise_hint,
            chat_ask,
            chat_ask_status,
            chat_threads,
            chat_messages,
            chat_delete_thread,
            sticky_ask,
            sticky_follow_up,
            sticky_note_draft,
            list_stickies,
            delete_sticky,
            get_chat_budget,
            set_chat_budget,
            get_auto_summarize,
            set_auto_summarize,
            set_read,
            mark_read,
            db_path,
            get_settings,
            get_llm_settings,
            set_llm_chain,
            llm_health,
            detect_local_clis,
            set_api_key,
            backup_db,
            set_backup_keep,
            r2_status,
            r2_save,
            r2_clear_secret,
            r2_backup_now,
            mobile::mobile_status,
            mobile::mobile_save,
            mobile::mobile_regenerate_token,
            mobile::mobile_snapshot_save,
            mobile::mobile_publish_now,
            mobile::mobile_tailscale,
            mobile::mobile_tailscale_serve,
            mcp::mcp_status,
            mcp::mcp_edit,
            mcp::mcp_approvals,
            mcp::mcp_screen,
            mcp::mcp_answer,
            job_overview,
            retry_job,
            retry_failed_jobs,
            cancel_job,
            export_json,
            export_shortcuts,
            pick_data_dir,
            open_data_dir,
            open_log_dir,
            unused_translations,
            delete_unused_translations,
            set_data_dir,
            restart_app,
            get_autostart,
            set_autostart,
            overlay_translate,
            badge::set_unread_badge,
            badge::get_taskbar_badge,
            badge::set_taskbar_badge,
            tray::get_close_to_tray,
            tray::set_close_to_tray,
            browser::browser_open,
            browser::browser_set_bounds,
            browser::browser_hide,
            browser::browser_close,
            browser::browser_retain,
            browser::browser_capture,
            browser::browser_go,
            browser::browser_set_translation,
            browser::overlay_config,
            browser::overlay_snapshot,
            browser::overlay_history,
            browser::overlay_progress,
            browser::overlay_place,
            browser::browser_set_keys,
            browser::browser_run_doc,
            browser::browser_repeat_keys,
            browser::browser_focus,
            browser::overlay_key,
            browser::overlay_ask,
            browser::overlay_print,
            popout::reserve_doc_label,
            popout::release_doc_label,
            popout::open_window,
            popout::close_window,
            popout::window_ready,
            popout::window_adopted,
            tabdrag::tab_drag_start,
            tabdrag::tab_drag_strips,
            tabdrag::tab_drag_float,
            tabdrag::tab_drag_held,
            tabdrag::tab_drag_release,
            update::update_info,
            update::update_check,
            update::update_install,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            // Tearing down all windows to recreate WebView2 temporarily leaves zero windows; keep the
            // event loop alive until `main` is rebuilt, unless shutdown has finished saving and asked to exit.
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event
                && webview_recovery::is_recovering(app)
                && !popout::is_ready_to_exit()
            {
                api.prevent_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pdf_viewer_has_the_cjk_cmaps() {
        for name in ["UniJIS-UCS2-V.bcmap", "UniGB-UCS2-H.bcmap", "UniKS-UCS2-V.bcmap", "90ms-RKSJ-V.bcmap"] {
            assert!(PDF_CMAPS.iter().any(|(n, bytes)| *n == name && !bytes.is_empty()), "{name} is served");
        }
    }

    #[test]
    fn chat_request_store_tracks_pending_settled_and_evicts_only_oldest_settled() {
        let mut store = ChatRequestStore::default();
        store.start("live".into());
        assert!(matches!(store.get("live"), Some(ChatAskStatus::Pending)));
        for i in 0..=MAX_SETTLED_CHAT_REQUESTS {
            let id = format!("done-{i}");
            store.start(id.clone());
            store.finish(id, ChatAskStatus::Failed { error: format!("e{i}") });
        }
        assert!(matches!(store.get("live"), Some(ChatAskStatus::Pending)), "in-flight request is never evicted");
        assert!(store.get("done-0").is_none(), "oldest settled entry evicted past cap");
        assert!(matches!(
            store.get(&format!("done-{MAX_SETTLED_CHAT_REQUESTS}")),
            Some(ChatAskStatus::Failed { ref error }) if error == &format!("e{MAX_SETTLED_CHAT_REQUESTS}")
        ));
    }

    #[test]
    fn ui_prefs_reach_only_their_own_rows() {
        assert_eq!(ui_pref_setting("lattice.shortcuts").unwrap(), "ui.lattice.shortcuts");
        assert_eq!(ui_pref_setting("lattice.vocabMarks").unwrap(), "ui.lattice.vocabMarks");
        let long = format!("lattice.{}", "a".repeat(57));
        for key in ["secret.openai_api_key", "ui_language", "ui.lattice.shortcuts", "lattice.a b", "lattice.a_b", "lattice.é", "", long.as_str()] {
            assert!(ui_pref_setting(key).is_err(), "{key:?} is refused");
        }
        assert!(ui_pref_setting(&long[..64]).is_ok(), "64 bytes is the limit");
    }

    #[test]
    fn vocab_mutations_overlay_deletes_and_jobs_emit_vocab_data_changes() {
        let store = Store::open_in_memory().unwrap();
        let mut emitted: Vec<ChangeEnvelope> = Vec::new();
        let cap = |surface: &str, article_id: Option<i64>| vocab::Capture {
            surface: surface.into(),
            sentence: format!("A {surface} read stays linearizable."),
            article_id,
            block_id: None,
            url: None,
            explanation: None,
        };

        let added = exec_vocab_add(&store, &cap("quorum", None), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(added.change.changes, vec![DataChange::Vocab]);
        assert_eq!(added.change.token.seq, 1);
        assert_eq!(emitted.last(), Some(&added.change));

        let id = added.value.entry_id;
        let m2 = exec_vocab_set_meaning(&store, id, "定足数", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m2.change.token.seq, 2);
        assert_eq!(emitted.last(), Some(&m2.change));

        let m3 = exec_vocab_suspend(&store, id, true, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m3.change.token.seq, 3);
        assert_eq!(emitted.last(), Some(&m3.change));

        let m4 = exec_vocab_retry(&store, id, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m4.change.token.seq, 4);
        assert_eq!(emitted.last(), Some(&m4.change));

        let m5 = exec_vocab_record_encounter(&store, id, true, 1_700_000_000, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m5.change.token.seq, 5);
        assert_eq!(emitted.last(), Some(&m5.change));

        let m6 = exec_vocab_record_clean_reads(&store, &[id], 1_700_000_100, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m6.change.token.seq, 6);
        assert_eq!(emitted.last(), Some(&m6.change));

        let m7 = exec_vocab_record_flip_signal(&store, &cap("linearizable", None), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m7.change.token.seq, 7);
        assert_eq!(emitted.last(), Some(&m7.change));

        let m8 = exec_vocab_delete(&store, id, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(m8.change.token.seq, 8);
        assert_eq!(emitted.last(), Some(&m8.change));

        // Overlay capture returns plain `vocab::Added` (trust boundary) while still broadcasting `DataChange::Vocab`.
        let (a_with_vocab, _) = store.upsert_pending("https://example.com/1", "https://example.com/1", "example.com").unwrap();
        let (a_without_vocab, _) = store.upsert_pending("https://example.com/2", "https://example.com/2", "example.com").unwrap();
        let overlay = exec_overlay_vocab_capture(&store, &cap("idempotent", Some(a_with_vocab)), |e| emitted.push(e.clone())).unwrap();
        assert!(overlay.new);
        assert_eq!(emitted.last().unwrap().token.seq, 9);
        assert_eq!(emitted.last().unwrap().changes, vec![DataChange::Vocab]);

        // Deleting an article with no vocab contexts emits library deletion changes without `DataChange::Vocab`.
        let count_before = emitted.len();
        let n1 = exec_delete_articles(&store, &[a_without_vocab], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(n1.value, 1);
        assert_eq!(emitted.len(), count_before + 1);
        assert!(!n1.change.changes.contains(&DataChange::Vocab));
        assert!(n1.change.changes.contains(&DataChange::ArticlesDeleted { ids: vec![a_without_vocab] }));

        // Deleting an article referenced by `vocab_contexts` clears `article_id` via `ON DELETE SET NULL` and emits `DataChange::Vocab`.
        let n2 = exec_delete_articles(&store, &[a_with_vocab], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(n2.value, 1);
        assert_eq!(emitted.len(), count_before + 2);
        assert_eq!(emitted.last().unwrap().token.seq, 11);
        assert!(emitted.last().unwrap().changes.contains(&DataChange::Vocab));
        assert!(emitted.last().unwrap().changes.contains(&DataChange::ArticlesDeleted { ids: vec![a_with_vocab] }));
        let refreshed = vocab::list(&store).unwrap().into_iter().find(|e| e.id == overlay.entry_id).unwrap();
        assert!(refreshed.contexts.iter().all(|c| c.article_id.is_none()));

        let vocab_job = JobRow {
            id: 1,
            job_type: vocab::JOB_TYPE.into(),
            article_id: None,
            params: None,
            status: "running".into(),
            attempt_count: 1,
            last_error: None,
            next_run_at: None,
        };
        assert!(job_data_changes(&vocab_job, jobs::JobPhase::Claimed).is_empty());
        assert_eq!(job_data_changes(&vocab_job, jobs::JobPhase::Finished), vec![DataChange::Vocab]);

        let filter_job = JobRow { job_type: feed_filter::JOB_TYPE.into(), ..vocab_job };
        assert!(job_data_changes(&filter_job, jobs::JobPhase::Claimed).is_empty());
        assert_eq!(job_data_changes(&filter_job, jobs::JobPhase::Finished), vec![DataChange::Feeds, DataChange::Articles]);
    }

    #[test]
    fn feed_and_folder_mutations_and_article_deletes_emit_feed_data_changes() {
        let store = Store::open_in_memory().unwrap();
        let mut emitted: Vec<ChangeEnvelope> = Vec::new();

        let f1 = exec_create_feed_folder(&store, "Tech", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(f1.change.changes, vec![DataChange::FeedFolders]);
        assert_eq!(emitted.last(), Some(&f1.change));

        let f2 = exec_create_feed_folder(&store, "News", |e| emitted.push(e.clone())).unwrap();
        let r1 = exec_rename_feed_folder(&store, f1.value, "Engineering", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(r1.change.changes, vec![DataChange::FeedFolders, DataChange::Feeds]);
        assert_eq!(emitted.last(), Some(&r1.change));

        let ro = exec_reorder_feed_folders(&store, &[f2.value, f1.value], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(ro.change.changes, vec![DataChange::FeedFolders, DataChange::Feeds]);

        let opml = r#"<opml version="2.0"><body><outline text="DB"><outline xmlUrl="https://example.com/db.xml"/></outline></body></opml>"#;
        let imported = exec_import_opml(&store, opml, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(imported.value.len(), 1);
        assert_eq!(imported.change.changes, vec![DataChange::FeedFolders, DataChange::Feeds]);

        // Seed a feed row and an article belonging to it to exercise feed mutations & article-delete cross-domain impact.
        let (feed_id, _) = feeds::add(&store, "https://example.com/feed.xml", None).unwrap();
        let rn = exec_rename_feed(&store, feed_id, Some("Renamed Feed"), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(rn.change.changes, vec![DataChange::Feeds, DataChange::Articles]);

        let mv = exec_move_feeds_to_folder(&store, &[feed_id], Some(f1.value), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(mv.change.changes, vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles]);

        let rf = exec_reorder_feeds(&store, Some(f1.value), &[feed_id], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(rf.change.changes, vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles]);

        let icon = exec_set_feed_icon(&store, feed_id, None, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(icon.change.changes, vec![DataChange::Feeds, DataChange::FeedIcon { id: feed_id }]);

        let flt = exec_set_feed_filter(&store, Some(feed_id), feed_filter::Filter::default(), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(flt.change.changes, vec![DataChange::Feeds]);

        let reev = exec_reevaluate_rejected(&store, Some(feed_id), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(reev.change.changes, vec![DataChange::Feeds, DataChange::Articles]);

        feeds::import(&store, feed_id, &[feeds::Entry { url: "https://example.com/p1".into(), title: Some("Post 1".into()), ..Default::default() }]).unwrap();
        let feed_article = store.find_article_by_url("https://example.com/p1").unwrap().unwrap();
        let count_before = emitted.len();
        exec_delete_articles(&store, &[feed_article], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(emitted.len(), count_before + 1);
        assert!(emitted.last().unwrap().changes.contains(&DataChange::Feeds));
        assert!(emitted.last().unwrap().changes.contains(&DataChange::ArticlesDeleted { ids: vec![feed_article] }));

        let del_folder = exec_delete_feed_folder(&store, f1.value, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(del_folder.change.changes, vec![DataChange::FeedFolders, DataChange::Feeds, DataChange::Articles]);

        let rm = exec_remove_feed(&store, feed_id, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(rm.change.changes, vec![DataChange::Feeds, DataChange::FeedFolders, DataChange::Articles]);
    }

    #[test]
    fn article_group_workbench_and_study_site_mutations_emit_library_data_changes() {
        let store = Store::open_in_memory().unwrap();
        let mut emitted: Vec<ChangeEnvelope> = Vec::new();
        let (a1, _) = store.upsert_pending("https://example.com/a1", "https://example.com/a1", "example.com").unwrap();
        let (a2, _) = store.upsert_pending("https://example.com/a2", "https://example.com/a2", "example.com").unwrap();

        let r = exec_set_read(&store, a1, true, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(r.change.changes, vec![DataChange::Article { id: a1 }]);
        let fav = exec_set_favorite(&store, a1, true, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(fav.change.changes, vec![DataChange::Article { id: a1 }]);
        let title = exec_set_article_title(&store, a1, "Custom Title", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(title.change.changes, vec![DataChange::Article { id: a1 }]);
        let kind = exec_set_article_kind(&store, a1, ArticleKind::Library, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(kind.change.changes, vec![DataChange::Article { id: a1 }]);
        let rel = exec_set_relevance(&store, a1, Some(5), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(rel.change.changes, vec![DataChange::Article { id: a1 }, DataChange::Relevance]);
        let tag_add = exec_add_tag(&store, a1, "rust", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(tag_add.change.changes, vec![DataChange::Article { id: a1 }, DataChange::Tags]);
        let tag_rm = exec_remove_tag(&store, a1, "rust", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(tag_rm.change.changes, vec![DataChange::Article { id: a1 }, DataChange::Tags]);

        // Bulk mark_read emits `Articles` when rows change, and is a no-op without bumping `seq` when none do.
        let mr1 = exec_mark_read(&store, &[a2], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(mr1.value, 1);
        assert_eq!(mr1.change.changes, vec![DataChange::Articles]);
        let count_before_noop = emitted.len();
        let mr2 = exec_mark_read(&store, &[a2], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(mr2.value, 0);
        assert!(mr2.change.changes.is_empty());
        assert_eq!(emitted.len(), count_before_noop);

        // Groups (shared backing table with workbenches).
        let g = exec_create_group(&store, "Systems", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(g.change.changes, vec![DataChange::Groups, DataChange::Workbenches]);
        let gr = exec_rename_group(&store, g.value, "Distributed", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(gr.change.changes, vec![DataChange::Groups, DataChange::Workbenches]);
        let gd = exec_set_group_description(&store, g.value, "Notes", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(gd.change.changes, vec![DataChange::Groups, DataChange::Workbenches]);
        let ga = exec_group_add(&store, g.value, &[a1], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(ga.change.changes, vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles]);
        let gm = exec_group_remove(&store, g.value, &[a1], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(gm.change.changes, vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles]);
        let gdel = exec_delete_group(&store, g.value, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(gdel.change.changes, vec![DataChange::Groups, DataChange::Workbenches, DataChange::Articles]);

        // Workbenches.
        let wb = exec_create_workbench(&store, "Desk", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wb.change.changes, vec![DataChange::Workbenches, DataChange::Groups]);
        let wbr = exec_rename_workbench(&store, wb.value, "Desk 2", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wbr.change.changes, vec![DataChange::Workbenches, DataChange::Groups]);
        let wbd = exec_set_workbench_description(&store, wb.value, "Desc", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wbd.change.changes, vec![DataChange::Workbenches, DataChange::Groups]);
        let wbl = exec_set_workbench_layout(&store, wb.value, Some("{}"), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wbl.change.changes, vec![DataChange::Workbenches]);
        let rev0 = workbenches::get(&store, wb.value).unwrap().pad_revision;
        let wbp = exec_set_workbench_pad(&store, wb.value, "hello", rev0, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wbp.change.changes, vec![DataChange::Workbenches]);
        let count_before_conflict = emitted.len();
        let wbp_conflict = exec_set_workbench_pad(&store, wb.value, "stale", rev0, |e| emitted.push(e.clone())).unwrap();
        assert!(wbp_conflict.change.changes.is_empty());
        assert_eq!(emitted.len(), count_before_conflict);
        let wba_pad = exec_append_workbench_pad(&store, wb.value, "more", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wba_pad.change.changes, vec![DataChange::Workbenches]);
        let wba = exec_workbench_add_articles(&store, wb.value, &[a1], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wba.change.changes, vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles]);
        let wbm = exec_workbench_remove_articles(&store, wb.value, &[a1], |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wbm.change.changes, vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles]);
        let wbdel = exec_delete_workbench(&store, wb.value, |e| emitted.push(e.clone())).unwrap();
        assert_eq!(wbdel.change.changes, vec![DataChange::Workbenches, DataChange::Groups, DataChange::Articles]);

        // Study sites resume & visit.
        let site_id = study_sites::create(&store, "Docs", "https://example.com/docs", StudySiteProfile::default()).unwrap();
        let sr = exec_set_study_site_resume(&store, site_id, Some("https://example.com/docs/1"), |e| emitted.push(e.clone())).unwrap();
        assert_eq!(sr.change.changes, vec![DataChange::StudySites]);
        let sv = exec_record_study_site_visit(&store, site_id, "https://example.com/docs/2", |e| emitted.push(e.clone())).unwrap();
        assert_eq!(sv.change.changes, vec![DataChange::StudySites]);

        // Article job changes across phases.
        let make_job = |job_type: &str| JobRow {
            id: 1,
            job_type: job_type.into(),
            article_id: Some(a1),
            params: None,
            status: "running".into(),
            attempt_count: 1,
            last_error: None,
            next_run_at: None,
        };
        let classify_job = make_job(classify::JOB_TYPE);
        assert_eq!(job_data_changes(&classify_job, jobs::JobPhase::Claimed), vec![DataChange::Article { id: a1 }]);
        assert_eq!(job_data_changes(&classify_job, jobs::JobPhase::Finished), vec![DataChange::Article { id: a1 }, DataChange::Tags]);

        let rel_job = make_job(relevance::JOB_TYPE);
        assert_eq!(job_data_changes(&rel_job, jobs::JobPhase::Claimed), vec![DataChange::Article { id: a1 }]);
        assert_eq!(job_data_changes(&rel_job, jobs::JobPhase::Finished), vec![DataChange::Article { id: a1 }, DataChange::Relevance]);

        let ingest_job = make_job(ingest::JOB_TYPE);
        assert_eq!(job_data_changes(&ingest_job, jobs::JobPhase::Claimed), vec![DataChange::Article { id: a1 }]);
        assert_eq!(job_data_changes(&ingest_job, jobs::JobPhase::Finished), vec![DataChange::Article { id: a1 }, DataChange::Relevance]);

        let reextract_job = make_job(ingest::REEXTRACT_JOB);
        assert_eq!(job_data_changes(&reextract_job, jobs::JobPhase::Finished), vec![DataChange::Article { id: a1 }, DataChange::Relevance]);
    }
}
