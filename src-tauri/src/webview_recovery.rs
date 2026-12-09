//! Recovery from WebView2 child/browser process crashes (`ICoreWebView2::add_ProcessFailed`).
//!
//! When WebView2's shared browser process exits (for example after Windows error 1455
//! `ERROR_COMMITMENT_LIMIT` on shared memory allocation), every webview on the profile turns white
//! and stays dead until its controller and environment are closed and recreated. This module logs
//! every process failure with its WebView2 diagnostics, reloads individual webviews on renderer
//! crashes, and rebuilds the window tree when the browser process exits — without restarting the
//! Rust process or interrupting background jobs.

#![allow(unsafe_code, reason = "WebView2 COM ProcessFailed registration, Reload, and event inspection")]

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, Webview, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::oneshot;

use crate::browser::{self, Browser, lock};
use crate::location::Location;
use crate::popout::RecoverySnapshot;
use crate::{App, popout, tabdrag, ui_text};

/// Wait after tearing down dead webviews so Crashpad finishes flushing dumps and the old
/// `msedgewebview2.exe` exits before a new environment is created.
const BROWSER_SETTLE_DELAY: Duration = Duration::from_secs(2);
/// Backoff delays when rebuilding `main` fails (e.g. while system commit memory is still full).
const BUILD_RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(3), Duration::from_secs(6), Duration::from_secs(12)];
/// Sliding window for browser-process recovery burst limiting.
const BROWSER_WINDOW: Duration = Duration::from_secs(5 * 60);
/// Maximum automatic browser-process recoveries within `BROWSER_WINDOW` before asking the user.
const MAX_BROWSER_RECOVERIES: usize = 3;
/// Sliding window for per-webview renderer reload limiting.
const RELOAD_WINDOW: Duration = Duration::from_secs(2 * 60);
/// Maximum automatic `reload()` attempts per webview within `RELOAD_WINDOW`.
const MAX_RELOADS: usize = 2;
/// Window after an automatic `main` reload during which `open_window` avoids stealing focus for
/// already-open pop-out windows.
const MAIN_RELOAD_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebviewRole {
    Main,
    Document,
    BrowserTab,
    Renderer,
}

impl fmt::Display for WebviewRole {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Main => "main",
            Self::Document => "document",
            Self::BrowserTab => "browser-tab",
            Self::Renderer => "renderer",
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailureKind {
    BrowserProcessExited,
    RenderProcessExited,
    RenderProcessUnresponsive,
    FrameRenderProcessExited,
    UtilityProcessExited,
    SandboxHelperProcessExited,
    GpuProcessExited,
    PpapiPluginProcessExited,
    PpapiBrokerProcessExited,
    UnknownProcessExited,
    Other(i32),
}

impl fmt::Display for FailureKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BrowserProcessExited => f.write_str("browser_process_exited"),
            Self::RenderProcessExited => f.write_str("render_process_exited"),
            Self::RenderProcessUnresponsive => f.write_str("render_process_unresponsive"),
            Self::FrameRenderProcessExited => f.write_str("frame_render_process_exited"),
            Self::UtilityProcessExited => f.write_str("utility_process_exited"),
            Self::SandboxHelperProcessExited => f.write_str("sandbox_helper_process_exited"),
            Self::GpuProcessExited => f.write_str("gpu_process_exited"),
            Self::PpapiPluginProcessExited => f.write_str("ppapi_plugin_process_exited"),
            Self::PpapiBrokerProcessExited => f.write_str("ppapi_broker_process_exited"),
            Self::UnknownProcessExited => f.write_str("unknown_process_exited"),
            Self::Other(code) => write!(f, "other({code})"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailureReason {
    Unexpected,
    Unresponsive,
    Terminated,
    Crashed,
    LaunchFailed,
    OutOfMemory,
    ProfileDeleted,
    Other(i32),
}

impl fmt::Display for FailureReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unexpected => f.write_str("unexpected"),
            Self::Unresponsive => f.write_str("unresponsive"),
            Self::Terminated => f.write_str("terminated"),
            Self::Crashed => f.write_str("crashed"),
            Self::LaunchFailed => f.write_str("launch_failed"),
            Self::OutOfMemory => f.write_str("out_of_memory"),
            Self::ProfileDeleted => f.write_str("profile_deleted"),
            Self::Other(code) => write!(f, "other({code})"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProcessFailure {
    label: String,
    role: WebviewRole,
    epoch: u64,
    instance_id: u64,
    kind: FailureKind,
    reason: Option<FailureReason>,
    exit_code: Option<i32>,
    description: Option<String>,
}

impl ProcessFailure {
    fn format_log(&self) -> String {
        let reason = self.reason.map_or_else(|| "unknown".to_string(), |r| r.to_string());
        let exit = self.exit_code.map_or_else(|| "none".to_string(), |c| format!("{c} (0x{:08X})", c as u32));
        match &self.description {
            Some(desc) => {
                format!("webview {} ({}) process failed: kind={} reason={} exit_code={} desc={desc:?}", self.label, self.role, self.kind, reason, exit)
            }
            None => format!("webview {} ({}) process failed: kind={} reason={} exit_code={}", self.label, self.role, self.kind, reason, exit),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PromptReason {
    BrowserBurstLimit,
    MainReloadLimit,
    RebuildFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecoveryEntry {
    Auto { delay: Duration },
    Prompt(PromptReason),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Decision {
    LogOnly,
    IgnoreStale,
    IgnoreAlreadyRecovering,
    ReloadWebview { label: String, role: WebviewRole, instance_id: u64 },
    CloseDocument { label: String },
    StopBrowserLoading { label: String },
    CloseRenderer { label: String },
    RecoverBrowser { delay: Duration },
    PromptUser { reason: PromptReason },
}

#[derive(Default)]
struct RecoveryState {
    recovering: bool,
    /// Incremented before each `main` rebuild so a crash on the newly rebuilt browser process is
    /// distinguished from late notifications arriving from the torn-down generation.
    epoch: u64,
    /// Set if the browser process for the in-flight rebuild `epoch` exits before recovery finishes.
    failed_epoch: Option<u64>,
    next_instance_id: u64,
    active_instances: HashMap<String, u64>,
    browser_recoveries: VecDeque<Instant>,
    reloads: HashMap<String, VecDeque<Instant>>,
    main_reloaded_at: Option<Instant>,
}

impl RecoveryState {
    fn prune(times: &mut VecDeque<Instant>, now: Instant, window: Duration) {
        while times.front().is_some_and(|t| now.saturating_duration_since(*t) >= window) {
            times.pop_front();
        }
    }

    fn register_instance(&mut self, label: &str) -> (u64, u64) {
        self.next_instance_id = self.next_instance_id.wrapping_add(1);
        let id = self.next_instance_id;
        self.active_instances.insert(label.to_string(), id);
        (self.epoch, id)
    }

    fn is_current_instance(&self, label: &str, instance_id: u64) -> bool {
        self.active_instances.get(label).copied() == Some(instance_id)
    }

    fn begin_browser_recovery(&mut self, now: Instant, burst_reason: PromptReason) -> Decision {
        Self::prune(&mut self.browser_recoveries, now, BROWSER_WINDOW);
        self.recovering = true;
        self.failed_epoch = None;
        self.reloads.clear();
        if self.browser_recoveries.len() >= MAX_BROWSER_RECOVERIES {
            Decision::PromptUser { reason: burst_reason }
        } else {
            self.browser_recoveries.push_back(now);
            Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY }
        }
    }

    fn begin_rebuild_attempt(&mut self) -> u64 {
        self.epoch = self.epoch.wrapping_add(1);
        self.failed_epoch = None;
        self.active_instances.clear();
        self.epoch
    }

    /// Consumes a fresh burst slot when a newly rebuilt `main` crashed before recovery completed.
    fn record_epoch_crash_retry(&mut self, now: Instant) -> RecoveryEntry {
        Self::prune(&mut self.browser_recoveries, now, BROWSER_WINDOW);
        if self.browser_recoveries.len() >= MAX_BROWSER_RECOVERIES {
            RecoveryEntry::Prompt(PromptReason::BrowserBurstLimit)
        } else {
            self.browser_recoveries.push_back(now);
            RecoveryEntry::Auto { delay: BROWSER_SETTLE_DELAY }
        }
    }

    fn on_failure(&mut self, failure: &ProcessFailure, now: Instant, is_closing: bool) -> Decision {
        if is_closing {
            return Decision::LogOnly;
        }
        if self.recovering {
            if failure.kind == FailureKind::BrowserProcessExited && failure.epoch == self.epoch {
                self.failed_epoch = Some(self.epoch);
            }
            return Decision::IgnoreAlreadyRecovering;
        }
        if !self.is_current_instance(&failure.label, failure.instance_id) {
            return Decision::IgnoreStale;
        }
        match failure.kind {
            FailureKind::BrowserProcessExited => self.begin_browser_recovery(now, PromptReason::BrowserBurstLimit),
            FailureKind::RenderProcessExited => match failure.role {
                WebviewRole::Renderer => Decision::CloseRenderer { label: failure.label.clone() },
                WebviewRole::Main | WebviewRole::Document | WebviewRole::BrowserTab => {
                    let history = self.reloads.entry(failure.label.clone()).or_default();
                    Self::prune(history, now, RELOAD_WINDOW);
                    if history.len() < MAX_RELOADS {
                        history.push_back(now);
                        Decision::ReloadWebview { label: failure.label.clone(), role: failure.role, instance_id: failure.instance_id }
                    } else {
                        match failure.role {
                            WebviewRole::Main => self.begin_browser_recovery(now, PromptReason::MainReloadLimit),
                            WebviewRole::Document => Decision::CloseDocument { label: failure.label.clone() },
                            WebviewRole::BrowserTab => Decision::StopBrowserLoading { label: failure.label.clone() },
                            WebviewRole::Renderer => Decision::CloseRenderer { label: failure.label.clone() },
                        }
                    }
                }
            },
            FailureKind::RenderProcessUnresponsive
            | FailureKind::FrameRenderProcessExited
            | FailureKind::UtilityProcessExited
            | FailureKind::SandboxHelperProcessExited
            | FailureKind::GpuProcessExited
            | FailureKind::PpapiPluginProcessExited
            | FailureKind::PpapiBrokerProcessExited
            | FailureKind::UnknownProcessExited
            | FailureKind::Other(_) => Decision::LogOnly,
        }
    }

    fn on_main_reload_failed(&mut self, now: Instant, is_closing: bool) -> Decision {
        if is_closing {
            return Decision::LogOnly;
        }
        if self.recovering {
            return Decision::IgnoreAlreadyRecovering;
        }
        self.begin_browser_recovery(now, PromptReason::MainReloadLimit)
    }

    fn note_main_reloaded(&mut self, now: Instant) {
        self.main_reloaded_at = Some(now);
    }

    fn in_main_reload_grace(&self, now: Instant) -> bool {
        self.main_reloaded_at.is_some_and(|at| now.saturating_duration_since(at) < MAIN_RELOAD_GRACE)
    }

    /// Ends recovery only if `attempt_epoch` did not already report a browser-process exit.
    fn finish_recovery_if_healthy(&mut self, attempt_epoch: u64) -> bool {
        if self.failed_epoch == Some(attempt_epoch) {
            return false;
        }
        self.recovering = false;
        self.failed_epoch = None;
        true
    }

    fn finish_recovery(&mut self) {
        self.recovering = false;
        self.failed_epoch = None;
    }

    fn reset_burst_and_retry(&mut self, now: Instant) {
        self.recovering = true;
        self.failed_epoch = None;
        self.browser_recoveries.clear();
        self.browser_recoveries.push_back(now);
        self.reloads.clear();
    }
}

#[derive(Default)]
pub struct WebviewRecovery(Mutex<RecoveryState>);

/// True while all windows are intentionally torn down and rebuilt after a WebView2 browser crash.
pub fn is_recovering(app: &AppHandle) -> bool {
    app.try_state::<WebviewRecovery>().is_some_and(|r| lock(&r.0).recovering)
}

/// True briefly after an automatic `main` reload so restoring already-open pop-outs does not steal focus.
pub fn in_main_reload_grace(app: &AppHandle) -> bool {
    app.try_state::<WebviewRecovery>().is_some_and(|r| lock(&r.0).in_main_reload_grace(Instant::now()))
}

fn register_instance(app: &AppHandle, label: &str) -> (u64, u64) {
    app.try_state::<WebviewRecovery>().map(|r| lock(&r.0).register_instance(label)).unwrap_or((0, 0))
}

/// Subscribes a `WebviewWindow` (`main` or `doc-<n>`) to WebView2 `ProcessFailed` events.
pub fn attach_window(window: &WebviewWindow, role: WebviewRole) {
    let label = window.label().to_owned();
    let (epoch, instance_id) = register_instance(window.app_handle(), &label);
    #[cfg(windows)]
    {
        let app = window.app_handle().clone();
        if let Err(e) = window.with_webview(move |pw| register_process_failed(app, label, role, epoch, instance_id, &pw)) {
            log::warn!("attaching ProcessFailed handler to {}: {e}", window.label());
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (role, epoch, instance_id);
    }
}

/// Subscribes a child `Webview` (`browser-<tab>` or `renderer`) to WebView2 `ProcessFailed` events.
pub fn attach(webview: &Webview, role: WebviewRole) {
    let label = webview.label().to_owned();
    let (epoch, instance_id) = register_instance(webview.app_handle(), &label);
    #[cfg(windows)]
    {
        let app = webview.app_handle().clone();
        if let Err(e) = webview.with_webview(move |pw| register_process_failed(app, label, role, epoch, instance_id, &pw)) {
            log::warn!("attaching ProcessFailed handler to {}: {e}", webview.label());
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (role, epoch, instance_id);
    }
}

#[cfg(windows)]
fn register_process_failed(app: AppHandle, label: String, role: WebviewRole, epoch: u64, instance_id: u64, pw: &tauri::webview::PlatformWebview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_REASON, COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED, COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY, COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED, COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED, COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE,
        ICoreWebView2ProcessFailedEventArgs2,
    };
    use webview2_com::{ProcessFailedEventHandler, take_pwstr};
    use windows::core::{Interface, PWSTR};

    let map_kind = |k: COREWEBVIEW2_PROCESS_FAILED_KIND| match k {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => FailureKind::BrowserProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => FailureKind::RenderProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => FailureKind::RenderProcessUnresponsive,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => FailureKind::FrameRenderProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED => FailureKind::UtilityProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED => FailureKind::SandboxHelperProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => FailureKind::GpuProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED => FailureKind::PpapiPluginProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED => FailureKind::PpapiBrokerProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED => FailureKind::UnknownProcessExited,
        other => FailureKind::Other(other.0),
    };
    let map_reason = |r: COREWEBVIEW2_PROCESS_FAILED_REASON| match r {
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED => FailureReason::Unexpected,
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => FailureReason::Unresponsive,
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => FailureReason::Terminated,
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => FailureReason::Crashed,
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => FailureReason::LaunchFailed,
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => FailureReason::OutOfMemory,
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => FailureReason::ProfileDeleted,
        other => FailureReason::Other(other.0),
    };

    let handler_label = label.clone();
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else {
            return Ok(());
        };
        let mut raw_kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        // SAFETY: `args` is a live COM pointer supplied by WebView2 for the duration of this callback.
        if let Err(e) = unsafe { args.ProcessFailedKind(&mut raw_kind) } {
            log::warn!("reading ProcessFailedKind for {handler_label}: {e}");
            return Ok(());
        }
        let mut reason = None;
        let mut exit_code = None;
        let mut description = None;
        if let Ok(args2) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
            let mut raw_reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
            // SAFETY: `args2` is a live COM interface queried from `args`.
            if unsafe { args2.Reason(&mut raw_reason) }.is_ok() {
                reason = Some(map_reason(raw_reason));
            }
            let mut code = 0i32;
            // SAFETY: `args2` is a live COM interface queried from `args`.
            if unsafe { args2.ExitCode(&mut code) }.is_ok() {
                exit_code = Some(code);
            }
            let mut raw_desc = PWSTR::null();
            // SAFETY: `ProcessDescription` allocates via CoTaskMemAlloc; `take_pwstr` frees it.
            if unsafe { args2.ProcessDescription(&mut raw_desc) }.is_ok() {
                let text = take_pwstr(raw_desc);
                if !text.is_empty() {
                    description = Some(text);
                }
            }
        }
        let failure = ProcessFailure { label: handler_label.clone(), role, epoch, instance_id, kind: map_kind(raw_kind), reason, exit_code, description };
        // Never destroy or recreate WebView2 synchronously inside the ProcessFailed callback.
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            handle_failure(handle, failure).await;
        });
        Ok(())
    }));

    let mut token = 0i64;
    // SAFETY: `register_process_failed` runs on the main thread inside `with_webview` with a live controller.
    let registered = unsafe { pw.controller().CoreWebView2().and_then(|wv| wv.add_ProcessFailed(&handler, &mut token)) };
    if let Err(e) = registered {
        log::warn!("add_ProcessFailed for {label}: {e}");
    }
}

/// Calls `ICoreWebView2::Reload` on the main thread and awaits its real COM result; `Webview::reload`
/// in `tauri-runtime-wry` is fire-and-forget and discards COM errors.
#[cfg(windows)]
async fn reload_webview(wv: &Webview) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    wv.with_webview(move |pw| {
        // SAFETY: `with_webview` runs on the main thread with wry's live controller.
        let res = unsafe { pw.controller().CoreWebView2().and_then(|c| c.Reload()) }.map_err(|e| e.to_string());
        let _ = tx.send(res);
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

#[cfg(not(windows))]
async fn reload_webview(wv: &Webview) -> Result<(), String> {
    wv.reload().map_err(|e| e.to_string())
}

fn log_failure(failure: &ProcessFailure, decision: &Decision) {
    let summary = failure.format_log();
    match decision {
        Decision::IgnoreAlreadyRecovering => log::info!("{summary} (browser recovery already in progress)"),
        Decision::IgnoreStale => log::debug!("{summary} (stale webview instance ignored)"),
        Decision::LogOnly if !matches!(failure.kind, FailureKind::BrowserProcessExited | FailureKind::RenderProcessExited) => {
            log::warn!("{summary}");
        }
        _ => log::error!("{summary}"),
    }
}

async fn handle_failure(app: AppHandle, failure: ProcessFailure) {
    // Atomically claim a crashed spare before deciding on document reload so adoption cannot race.
    if failure.role == WebviewRole::Document
        && failure.kind == FailureKind::RenderProcessExited
        && !popout::is_closing()
        && !is_recovering(&app)
        && is_current_instance(&app, &failure.label, failure.instance_id)
        && popout::take_crashed_spare(&app, &failure.label)
    {
        log::error!("{} (discarding crashed spare and scheduling replacement)", failure.format_log());
        return;
    }

    let decision = {
        let state = app.state::<WebviewRecovery>();
        let mut g = lock(&state.0);
        g.on_failure(&failure, Instant::now(), popout::is_closing())
    };
    log_failure(&failure, &decision);
    apply_decision(app, failure, decision).await;
}

fn is_current_instance(app: &AppHandle, label: &str, instance_id: u64) -> bool {
    app.try_state::<WebviewRecovery>().is_some_and(|r| lock(&r.0).is_current_instance(label, instance_id))
}

async fn apply_decision(app: AppHandle, failure: ProcessFailure, decision: Decision) {
    match decision {
        Decision::LogOnly | Decision::IgnoreStale | Decision::IgnoreAlreadyRecovering => {}
        Decision::CloseDocument { label } => {
            if is_current_instance(&app, &label, failure.instance_id) {
                log::warn!("closing unrecoverable crashed document window {label}");
                popout::destroy_crashed_doc(&app, &label);
            }
        }
        Decision::StopBrowserLoading { label } => {
            if is_current_instance(&app, &label, failure.instance_id) {
                log::warn!("automatic reload limit reached for {label}; leaving manual reload available");
                browser::stop_loading(&app, &label);
            }
        }
        Decision::CloseRenderer { label } => {
            if is_current_instance(&app, &label, failure.instance_id) {
                if let Some(wv) = app.get_webview(&label)
                    && let Err(e) = wv.close()
                {
                    log::warn!("closing crashed render webview {label}: {e}");
                }
                app.state::<Browser>().forget_tab(&label);
            }
        }
        Decision::ReloadWebview { label, role, instance_id } => {
            if !is_current_instance(&app, &label, instance_id) {
                return;
            }
            let reloaded = match app.get_webview(&label) {
                Some(wv) => reload_webview(&wv).await,
                None => Err("webview no longer exists".into()),
            };
            match reloaded {
                Ok(()) => {
                    if role == WebviewRole::Main {
                        lock(&app.state::<WebviewRecovery>().0).note_main_reloaded(Instant::now());
                    }
                    log::info!("reloaded webview {label} ({role}) after render process exit");
                }
                Err(e) => {
                    log::error!("reloading webview {label} ({role}) failed: {e}");
                    match role {
                        WebviewRole::Main => {
                            let next = {
                                let state = app.state::<WebviewRecovery>();
                                let mut g = lock(&state.0);
                                g.on_main_reload_failed(Instant::now(), popout::is_closing())
                            };
                            match next {
                                Decision::RecoverBrowser { delay } => {
                                    run_browser_recovery(app, failure, RecoveryEntry::Auto { delay }).await;
                                }
                                Decision::PromptUser { reason } => {
                                    run_browser_recovery(app, failure, RecoveryEntry::Prompt(reason)).await;
                                }
                                _ => {}
                            }
                        }
                        WebviewRole::Document => {
                            if is_current_instance(&app, &label, instance_id) {
                                popout::destroy_crashed_doc(&app, &label);
                            }
                        }
                        WebviewRole::BrowserTab => {
                            if is_current_instance(&app, &label, instance_id) {
                                browser::close_crashed_tab(&app, &label).await;
                            }
                        }
                        WebviewRole::Renderer => {}
                    }
                }
            }
        }
        Decision::RecoverBrowser { delay } => {
            run_browser_recovery(app, failure, RecoveryEntry::Auto { delay }).await;
        }
        Decision::PromptUser { reason } => {
            run_browser_recovery(app, failure, RecoveryEntry::Prompt(reason)).await;
        }
    }
}

/// Tears down every window on the dead WebView2 environment and rebuilds `main` (which restores
/// tabs and pop-outs from storage), prompting the user if automatic recovery is exhausted.
async fn run_browser_recovery(app: AppHandle, trigger: ProcessFailure, mut entry: RecoveryEntry) {
    let snapshot = teardown_all_windows(&app).await;
    let mut last_error: Option<String> = None;

    loop {
        if popout::is_closing() {
            finish_recovery_and_check_exit(&app);
            return;
        }
        if let RecoveryEntry::Auto { delay } = entry {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if popout::is_closing() {
                finish_recovery_and_check_exit(&app);
                return;
            }
            match rebuild_main_with_retries(&app).await {
                Ok(attempt_epoch) => {
                    if popout::is_closing() {
                        if let Some(main) = app.get_window(popout::MAIN) {
                            let _ = main.destroy();
                        }
                        finish_recovery_and_check_exit(&app);
                        return;
                    }
                    popout::finish_main_recovery(&app, &snapshot);
                    let healthy = {
                        let state = app.state::<WebviewRecovery>();
                        lock(&state.0).finish_recovery_if_healthy(attempt_epoch)
                    };
                    if healthy {
                        if popout::is_ready_to_exit() {
                            app.exit(0);
                            return;
                        }
                        log::info!("webview browser recovery succeeded");
                        return;
                    }
                    log::error!("rebuilt main window crashed during recovery (epoch {attempt_epoch}); restarting teardown");
                    let _ = teardown_all_windows(&app).await;
                    entry = lock(&app.state::<WebviewRecovery>().0).record_epoch_crash_retry(Instant::now());
                    continue;
                }
                Err(e) => {
                    log::error!("webview browser recovery failed after retries: {e}");
                    last_error = Some(e);
                    entry = RecoveryEntry::Prompt(PromptReason::RebuildFailed);
                }
            }
        }

        let RecoveryEntry::Prompt(prompt_reason) = entry else {
            continue;
        };
        if popout::is_closing() {
            finish_recovery_and_check_exit(&app);
            return;
        }
        let retry = prompt_user_recovery(&app, &trigger, prompt_reason, last_error.as_deref()).await;
        if popout::is_closing() {
            finish_recovery_and_check_exit(&app);
            return;
        }
        if retry {
            log::info!("user requested webview recovery retry");
            let state = app.state::<WebviewRecovery>();
            lock(&state.0).reset_burst_and_retry(Instant::now());
            entry = RecoveryEntry::Auto { delay: Duration::ZERO };
            last_error = None;
        } else {
            log::info!("user chose to quit after webview failure");
            finish_recovery_and_check_exit(&app);
            popout::quit(&app);
            return;
        }
    }
}

fn finish_recovery_and_check_exit(app: &AppHandle) {
    let state = app.state::<WebviewRecovery>();
    lock(&state.0).finish_recovery();
    if popout::is_ready_to_exit() {
        app.exit(0);
    }
}

async fn teardown_all_windows(app: &AppHandle) -> RecoverySnapshot {
    // Save visible window positions on a blocking thread before destroying the windows so `main`
    // comes back where it was.
    let snapshot = popout::prepare_recovery(app);
    if !snapshot.places.is_empty()
        && let Some(handle) = app.try_state::<App>().map(|_| app.clone())
    {
        let places = snapshot.places.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let state = handle.state::<App>();
            for (key, json) in &places {
                popout::save_window_setting(&state, key, json);
            }
        })
        .await;
    }
    app.state::<Browser>().reset();
    tabdrag::reset(app);

    let (tx, rx) = oneshot::channel();
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        for (label, w) in handle.windows() {
            if let Err(err) = w.destroy() {
                log::warn!("destroying window {label} during webview recovery: {err}");
            }
        }
        let _ = tx.send(());
    }) {
        log::warn!("scheduling window teardown on main thread: {e}");
        return snapshot;
    }
    let _ = rx.await;

    // `Window::destroy` posts an async message to the event loop; wait until every window and its
    // `InnerWebView` have actually been removed before attempting to recreate `main`.
    for _ in 0..50 {
        if app.windows().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    snapshot
}

async fn rebuild_main_with_retries(app: &AppHandle) -> Result<u64, String> {
    let Some(loc) = app.try_state::<Location>().map(|l| l.inner().clone()) else {
        return Err("app location state not initialized".into());
    };
    let mut attempt = 0usize;
    loop {
        if popout::is_closing() {
            return Ok(0);
        }
        attempt += 1;
        let attempt_epoch = lock(&app.state::<WebviewRecovery>().0).begin_rebuild_attempt();
        log::info!("rebuilding main window after webview crash (attempt {attempt}, epoch {attempt_epoch})");
        match build_main_on_main_thread(app, &loc).await {
            Ok(()) => return Ok(attempt_epoch),
            Err(e) => {
                log::error!("rebuilding main window (attempt {attempt}) failed: {e}");
                let Some(backoff) = BUILD_RETRY_DELAYS.get(attempt - 1).copied() else {
                    return Err(e);
                };
                tokio::time::sleep(backoff).await;
            }
        }
    }
}

async fn build_main_on_main_thread(app: &AppHandle, loc: &Location) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    let handle = app.clone();
    let loc = loc.clone();
    app.run_on_main_thread(move || {
        let res = popout::build_main(&handle, &loc).map(drop).map_err(|e| e.to_string());
        let _ = tx.send(res);
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

async fn prompt_user_recovery(app: &AppHandle, trigger: &ProcessFailure, reason: PromptReason, last_error: Option<&str>) -> bool {
    let (ja_head, en_head) = match reason {
        PromptReason::BrowserBurstLimit => (
            "WebView2プロセスが短時間に繰り返し終了したため、自動復旧を停止しました。",
            "The WebView2 process exited repeatedly, so automatic recovery was paused.",
        ),
        PromptReason::MainReloadLimit => (
            "画面の描画プロセスが繰り返し終了したため、自動復旧を停止しました。",
            "The UI renderer process exited repeatedly, so automatic recovery was paused.",
        ),
        PromptReason::RebuildFailed => (
            "WebView2プロセスが予期せず終了し、画面を自動復旧できませんでした。",
            "The WebView2 process exited unexpectedly and Lattice could not recover automatically.",
        ),
    };
    let ja_body = "仮想メモリ不足などが原因の可能性があります。不要なアプリを閉じてメモリを確保してから「再試行」を押すか、「終了」を選んでください。";
    let en_body = "Low virtual memory is a common cause. Free up memory by closing other apps and click Retry, or click Quit.";

    let (base_msg, retry_label, quit_label) = match app.try_state::<App>() {
        Some(state) => (
            format!("{}\n{}", ui_text(&state, ja_head, en_head), ui_text(&state, ja_body, en_body)),
            ui_text(&state, "再試行", "Retry"),
            ui_text(&state, "終了", "Quit"),
        ),
        None => (format!("{ja_head}\n{ja_body}\n\n{en_head}\n{en_body}"), "再試行 / Retry", "終了 / Quit"),
    };
    let detail = match last_error {
        Some(err) => format!("{base_msg}\n\n{}\n{err}", trigger.format_log()),
        None => format!("{base_msg}\n\n{}", trigger.format_log()),
    };

    let (tx, rx) = oneshot::channel();
    app.dialog()
        .message(detail)
        .title("Lattice")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(retry_label.into(), quit_label.into()))
        .show(move |retry_clicked| {
            let _ = tx.send(retry_clicked);
        });
    rx.await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registered(state: &mut RecoveryState, label: &str, role: WebviewRole, kind: FailureKind) -> ProcessFailure {
        let (epoch, instance_id) = state.register_instance(label);
        ProcessFailure {
            label: label.into(),
            role,
            epoch,
            instance_id,
            kind,
            reason: Some(FailureReason::Crashed),
            exit_code: Some(0x8000_0003u32 as i32),
            description: None,
        }
    }

    fn failure_for(label: &str, role: WebviewRole, epoch: u64, instance_id: u64, kind: FailureKind) -> ProcessFailure {
        ProcessFailure {
            label: label.into(),
            role,
            epoch,
            instance_id,
            kind,
            reason: Some(FailureReason::Crashed),
            exit_code: Some(0x8000_0003u32 as i32),
            description: None,
        }
    }

    #[test]
    fn browser_exit_coalesces_concurrent_events_from_multiple_webviews() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        let f_main = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        let f_doc = registered(&mut state, "doc-1", WebviewRole::Document, FailureKind::BrowserProcessExited);
        let f_tab = registered(&mut state, "browser-abc", WebviewRole::BrowserTab, FailureKind::BrowserProcessExited);

        let first = state.on_failure(&f_main, t0, false);
        assert_eq!(first, Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
        assert!(state.recovering);

        // Simultaneous browser-exit notifications from doc and browser webviews are ignored while recovering.
        assert_eq!(state.on_failure(&f_doc, t0, false), Decision::IgnoreAlreadyRecovering);
        assert_eq!(state.on_failure(&f_tab, t0, false), Decision::IgnoreAlreadyRecovering);
        assert_eq!(state.browser_recoveries.len(), 1);
    }

    #[test]
    fn browser_exit_stops_auto_recovery_at_burst_limit_and_resets_after_window() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        for i in 0..MAX_BROWSER_RECOVERIES {
            let t = t0 + Duration::from_secs((i as u64) * 30);
            let f = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
            assert_eq!(state.on_failure(&f, t, false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
            state.finish_recovery();
        }
        // The (MAX + 1)th crash inside the window prompts the user instead of looping forever.
        let t_burst = t0 + Duration::from_secs(120);
        let f_burst = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f_burst, t_burst, false), Decision::PromptUser { reason: PromptReason::BrowserBurstLimit });
        assert!(state.recovering);
        state.finish_recovery();

        // Once the sliding window passes, automatic recovery is allowed again.
        let t_after = t0 + BROWSER_WINDOW + Duration::from_secs(1);
        let f_after = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f_after, t_after, false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
    }

    #[test]
    fn render_exit_reloads_within_limit_and_escalates_closes_or_stops_loading_beyond_limit() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();

        // Main reloads up to MAX_RELOADS times, then escalates to browser recovery.
        let (ep_m, id_m) = state.register_instance("main");
        for i in 0..MAX_RELOADS {
            let f = failure_for("main", WebviewRole::Main, ep_m, id_m, FailureKind::RenderProcessExited);
            assert_eq!(
                state.on_failure(&f, t0 + Duration::from_secs(i as u64), false),
                Decision::ReloadWebview { label: "main".into(), role: WebviewRole::Main, instance_id: id_m }
            );
        }
        let f_esc = failure_for("main", WebviewRole::Main, ep_m, id_m, FailureKind::RenderProcessExited);
        assert_eq!(state.on_failure(&f_esc, t0 + Duration::from_secs(10), false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
        state.finish_recovery();

        // Rebuilt main starts with a fresh reload budget even inside the original RELOAD_WINDOW.
        let (ep_m2, id_m2) = state.register_instance("main");
        let f_fresh = failure_for("main", WebviewRole::Main, ep_m2, id_m2, FailureKind::RenderProcessExited);
        assert_eq!(
            state.on_failure(&f_fresh, t0 + Duration::from_secs(20), false),
            Decision::ReloadWebview { label: "main".into(), role: WebviewRole::Main, instance_id: id_m2 }
        );

        // Browser tab reloads up to MAX_RELOADS times, then stops loading while keeping manual reload usable.
        let (ep_b, id_b) = state.register_instance("browser-k1");
        for i in 0..MAX_RELOADS {
            let f = failure_for("browser-k1", WebviewRole::BrowserTab, ep_b, id_b, FailureKind::RenderProcessExited);
            assert_eq!(
                state.on_failure(&f, t0 + Duration::from_secs(i as u64), false),
                Decision::ReloadWebview { label: "browser-k1".into(), role: WebviewRole::BrowserTab, instance_id: id_b }
            );
        }
        let f_b_lim = failure_for("browser-k1", WebviewRole::BrowserTab, ep_b, id_b, FailureKind::RenderProcessExited);
        assert_eq!(state.on_failure(&f_b_lim, t0 + Duration::from_secs(10), false), Decision::StopBrowserLoading { label: "browser-k1".into() });

        // Document reloads up to MAX_RELOADS times, then closes so a dead borderless window does not remain stuck.
        let (ep_d, id_d) = state.register_instance("doc-1");
        for i in 0..MAX_RELOADS {
            let f = failure_for("doc-1", WebviewRole::Document, ep_d, id_d, FailureKind::RenderProcessExited);
            assert_eq!(
                state.on_failure(&f, t0 + Duration::from_secs(i as u64), false),
                Decision::ReloadWebview { label: "doc-1".into(), role: WebviewRole::Document, instance_id: id_d }
            );
        }
        let f_d_lim = failure_for("doc-1", WebviewRole::Document, ep_d, id_d, FailureKind::RenderProcessExited);
        assert_eq!(state.on_failure(&f_d_lim, t0 + Duration::from_secs(10), false), Decision::CloseDocument { label: "doc-1".into() });
    }

    #[test]
    fn renderer_and_non_fatal_kinds_are_handled_specifically() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();

        let f_r = registered(&mut state, "renderer", WebviewRole::Renderer, FailureKind::RenderProcessExited);
        assert_eq!(state.on_failure(&f_r, t0, false), Decision::CloseRenderer { label: "renderer".into() });

        let (ep_m, id_m) = state.register_instance("main");
        for non_fatal in [
            FailureKind::GpuProcessExited,
            FailureKind::UtilityProcessExited,
            FailureKind::FrameRenderProcessExited,
            FailureKind::RenderProcessUnresponsive,
            FailureKind::SandboxHelperProcessExited,
            FailureKind::UnknownProcessExited,
        ] {
            let f = failure_for("main", WebviewRole::Main, ep_m, id_m, non_fatal);
            assert_eq!(state.on_failure(&f, t0, false), Decision::LogOnly);
        }
    }

    #[test]
    fn closing_app_never_starts_recovery_or_reloads() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        let f = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f, t0, true), Decision::LogOnly);
        assert_eq!(state.on_main_reload_failed(t0, true), Decision::LogOnly);
        assert!(!state.recovering);
    }

    #[test]
    fn crash_on_rebuilt_epoch_is_not_swallowed_as_healthy() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        let f_old = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f_old, t0, false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });

        let attempt_epoch = state.begin_rebuild_attempt();
        let (new_epoch, new_id) = state.register_instance("main");
        assert_eq!(new_epoch, attempt_epoch);

        // A late event from the old epoch does not poison the new attempt.
        assert_eq!(state.on_failure(&f_old, t0 + Duration::from_secs(2), false), Decision::IgnoreAlreadyRecovering);
        assert_eq!(state.failed_epoch, None);

        // A crash on the newly rebuilt epoch marks the attempt unhealthy so recovery retries instead of succeeding.
        let f_new = failure_for("main", WebviewRole::Main, new_epoch, new_id, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f_new, t0 + Duration::from_secs(2), false), Decision::IgnoreAlreadyRecovering);
        assert!(!state.finish_recovery_if_healthy(attempt_epoch));
        assert!(state.recovering);
    }

    #[test]
    fn stale_instance_notifications_are_ignored_after_label_reuse() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        let (ep1, id1) = state.register_instance("renderer");
        let (_ep2, id2) = state.register_instance("renderer");
        assert_ne!(id1, id2);

        let stale = failure_for("renderer", WebviewRole::Renderer, ep1, id1, FailureKind::RenderProcessExited);
        assert_eq!(state.on_failure(&stale, t0, false), Decision::IgnoreStale);
    }

    #[test]
    fn main_reload_failure_escalates_and_user_retry_clears_burst_counter() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        for _ in 0..MAX_BROWSER_RECOVERIES {
            assert_eq!(state.on_main_reload_failed(t0, false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
            state.finish_recovery();
        }
        assert_eq!(state.on_main_reload_failed(t0, false), Decision::PromptUser { reason: PromptReason::MainReloadLimit });

        state.reset_burst_and_retry(t0 + Duration::from_secs(5));
        assert!(state.recovering);
        assert_eq!(state.browser_recoveries.len(), 1);
        state.finish_recovery();
        let f = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f, t0 + Duration::from_secs(10), false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
    }

    #[test]
    fn main_reload_grace_suppresses_focus_only_within_window() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        assert!(!state.in_main_reload_grace(t0));
        state.note_main_reloaded(t0);
        assert!(state.in_main_reload_grace(t0 + Duration::from_secs(1)));
        assert!(!state.in_main_reload_grace(t0 + MAIN_RELOAD_GRACE));
    }

    #[test]
    fn format_log_includes_hex_exit_code_and_description() {
        let mut state = RecoveryState::default();
        let mut f = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        f.reason = Some(FailureReason::OutOfMemory);
        f.description = Some("msedgewebview2.exe".into());
        let line = f.format_log();
        assert!(line.contains("webview main (main) process failed"));
        assert!(line.contains("kind=browser_process_exited"));
        assert!(line.contains("reason=out_of_memory"));
        assert!(line.contains("0x80000003"));
        assert!(line.contains("msedgewebview2.exe"));

        let minimal = ProcessFailure {
            label: "browser-a".into(),
            role: WebviewRole::BrowserTab,
            epoch: 0,
            instance_id: 1,
            kind: FailureKind::Other(99),
            reason: None,
            exit_code: None,
            description: None,
        };
        let min_line = minimal.format_log();
        assert!(min_line.contains("kind=other(99)"));
        assert!(min_line.contains("reason=unknown"));
        assert!(min_line.contains("exit_code=none"));
        assert!(!min_line.contains("desc="));
    }

    #[test]
    fn reload_window_prunes_at_exact_boundary_and_ignores_events_while_recovering() {
        let mut state = RecoveryState::default();
        let t0 = Instant::now();
        let (ep_b, id_b) = state.register_instance("browser-x");
        for i in 0..MAX_RELOADS {
            let f = failure_for("browser-x", WebviewRole::BrowserTab, ep_b, id_b, FailureKind::RenderProcessExited);
            assert_eq!(
                state.on_failure(&f, t0 + Duration::from_secs(i as u64), false),
                Decision::ReloadWebview { label: "browser-x".into(), role: WebviewRole::BrowserTab, instance_id: id_b }
            );
        }
        // Still inside the window 1s before expiry: stops loading instead of reloading again.
        let f_in = failure_for("browser-x", WebviewRole::BrowserTab, ep_b, id_b, FailureKind::RenderProcessExited);
        assert_eq!(
            state.on_failure(&f_in, t0 + RELOAD_WINDOW.saturating_sub(Duration::from_secs(1)), false),
            Decision::StopBrowserLoading { label: "browser-x".into() }
        );
        // At exact RELOAD_WINDOW boundary the oldest entry expires, allowing a reload again.
        let f_at = failure_for("browser-x", WebviewRole::BrowserTab, ep_b, id_b, FailureKind::RenderProcessExited);
        assert_eq!(
            state.on_failure(&f_at, t0 + RELOAD_WINDOW, false),
            Decision::ReloadWebview { label: "browser-x".into(), role: WebviewRole::BrowserTab, instance_id: id_b }
        );

        // While recovering from a browser crash, render exits and main reload failures are ignored.
        let f_m = registered(&mut state, "main", WebviewRole::Main, FailureKind::BrowserProcessExited);
        assert_eq!(state.on_failure(&f_m, t0 + RELOAD_WINDOW, false), Decision::RecoverBrowser { delay: BROWSER_SETTLE_DELAY });
        assert_eq!(state.on_failure(&f_at, t0 + RELOAD_WINDOW, false), Decision::IgnoreAlreadyRecovering);
        assert_eq!(state.on_main_reload_failed(t0 + RELOAD_WINDOW, false), Decision::IgnoreAlreadyRecovering);
    }
}
