//! Pop-out windows (G52, design-review §26): document windows (`doc-<n>`, one pane tree of tabs).
//! Each loads the same frontend, which reads its own label to know
//! what to show (`src/app/windows.ts`) and keeps what it holds in its own storage. This module creates
//! the windows where they last were, keeps their page webviews alive while they close, and, when the
//! main window closes, quits the app or, while the tray icon is there (`tray.rs`), hides every window in it.
//!
//! One document window is kept ready, hidden, with the frontend loaded (`Spare`): a tab torn off
//! or popped out goes to it and shows at once. A new window takes 2-3 s to start WebView2 and load
//! the frontend, which is how long a torn-off tab took to appear.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, State, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent};
use tokio::sync::oneshot;

use crate::browser::lock;
use crate::location::Location;
use crate::webview_recovery::{self, WebviewRole};
use crate::{App, badge, browser, err, tabdrag, tray};

pub const MAIN: &str = "main";
const DEFAULT_SIZE: (f64, f64) = (960.0, 720.0);
/// A pop-out shows once its UI has mounted (`window_ready`), so it never flashes empty; this is
/// how long it waits for that before showing anyway.
const REVEAL_AFTER: Duration = Duration::from_secs(3);
/// How long after startup, or after the spare was taken, the next one is made: not while the app
/// starts or the torn-off window is being dragged.
const SPARE_AFTER: Duration = Duration::from_secs(3);

/// The spare document window's label and, while its frontend waits for a layout (`window_adopted`),
/// what wakes it.
#[derive(Default)]
pub struct Spare(Mutex<Option<(String, Option<oneshot::Sender<()>>)>>);

#[derive(Default)]
struct ReservationState {
    next_token: u64,
    active: HashMap<String, u64>,
}

/// Labels handed out to windows about to open a pop-out before `open_window` or `tab_drag_float` creates it.
#[derive(Default)]
pub struct ReservedLabels(Mutex<ReservationState>);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LabelReservation {
    pub label: String,
    pub token: u64,
}

impl ReservationState {
    fn reserve(&mut self, spare: Option<&str>, avoid: &HashSet<&str>, is_open: impl Fn(&str) -> bool) -> LabelReservation {
        let label = (1u32..)
            .map(|n| format!("doc-{n}"))
            .find(|label| !self.active.contains_key(label) && !avoid.contains(label.as_str()) && (spare == Some(label.as_str()) || !is_open(label)))
            .expect("unbounded doc label sequence");
        self.next_token += 1;
        let token = self.next_token;
        self.active.insert(label.clone(), token);
        LabelReservation { label, token }
    }

    fn release(&mut self, label: &str, token: u64) -> bool {
        if self.active.get(label) == Some(&token) {
            self.active.remove(label);
            true
        } else {
            false
        }
    }
}

/// Reserves the next free `doc-<n>` label atomically across windows so concurrent pop-outs never collide.
#[tauri::command]
pub fn reserve_doc_label(app: AppHandle, reserved: State<'_, ReservedLabels>, spare: State<'_, Spare>, avoid: Vec<String>) -> LabelReservation {
    let mut r = lock(&reserved.0);
    let s = lock(&spare.0);
    let spare_label = s.as_ref().map(|(l, _)| l.as_str());
    let avoid_set: HashSet<&str> = avoid.iter().map(String::as_str).collect();
    r.reserve(spare_label, &avoid_set, |l| app.get_window(l).is_some())
}

/// Releases a previously reserved `doc-<n>` label only if `token` still owns it.
#[tauri::command]
pub fn release_doc_label(reserved: State<'_, ReservedLabels>, label: String, token: u64) {
    lock(&reserved.0).release(&label, token);
}

/// A document window's label: `doc-<n>`, the only pop-out. Nothing else is created on the UI's request.
pub fn is_doc(label: &str) -> bool {
    label.strip_prefix("doc-").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn doc_number(label: &str) -> Option<u32> {
    label.strip_prefix("doc-").filter(|_| is_doc(label))?.parse().ok()
}

/// Physical pixels, as the window reports them (a logical size differs per monitor).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct Geometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

type MonitorRect = (PhysicalPosition<i32>, PhysicalSize<u32>);

/// A saved position is used only while the start of its title bar is on some monitor: the one
/// it was on may have been unplugged, and a window nobody can grab is lost.
fn on_a_monitor(g: &Geometry, monitors: &[MonitorRect]) -> bool {
    let (px, py) = (g.x.saturating_add(48), g.y.saturating_add(16));
    monitors.iter().any(|(p, s)| px >= p.x && py >= p.y && px < p.x.saturating_add(s.width as i32) && py < p.y.saturating_add(s.height as i32))
}

fn setting_key(label: &str) -> String {
    format!("window.{label}")
}

/// Where `w` is, as the setting's value; None for a minimized or maximized window.
fn geometry_json(w: &Window) -> Option<String> {
    // shortcut: a minimized or maximized window keeps its last normal geometry; maximized is not restored, save the flag if that is missed.
    if w.is_minimized().unwrap_or(false) || w.is_maximized().unwrap_or(false) {
        return None;
    }
    let saved = w.outer_position().and_then(|p| w.inner_size().map(|s| Geometry { x: p.x, y: p.y, width: s.width, height: s.height }));
    match saved.map_err(err).and_then(|g| serde_json::to_string(&g).map_err(err)) {
        Ok(json) => Some(json),
        Err(e) => {
            log::warn!("saving the position of {}: {e}", w.label());
            None
        }
    }
}

pub fn save_window_setting(app: &App, key: &str, json: &str) {
    save_setting(app, key, json);
}

fn save_setting(app: &App, key: &str, json: &str) {
    if let Err(e) = app.store.set_setting(key, Some(json)) {
        log::warn!("saving the position {key}: {e}");
    }
}

fn save_geometry(app: &App, w: &Window) {
    if let Some(json) = geometry_json(w) {
        save_setting(app, &setting_key(w.label()), &json);
    }
}

fn saved_geometry(app: &App, label: &str) -> Option<Geometry> {
    serde_json::from_str(&app.store.setting(&setting_key(label)).ok()??).ok()
}

/// Opens pop-out `label` where it last was (centered when that spot is on no monitor now), or
/// brings it to the front if it is open.
#[tauri::command]
pub async fn open_window(app: AppHandle, state: State<'_, App>, loc: State<'_, Location>, label: String) -> Result<(), String> {
    if !is_doc(&label) {
        return Err("not a pop-out window".into());
    }
    let Some(w) = create(&app, &loc, &label)? else {
        if webview_recovery::in_main_reload_grace(&app) {
            return Ok(());
        }
        return app.get_window(&label).map_or(Ok(()), |w| w.set_focus().map_err(err));
    };
    place(&app, &state, &w.as_ref().window())
}

/// Puts window `w` where it last was; centered when that spot is on no monitor now.
fn place(app: &AppHandle, state: &App, w: &Window) -> Result<(), String> {
    let monitors: Vec<MonitorRect> = app.available_monitors().map_err(err)?.iter().map(|m| (*m.position(), *m.size())).collect();
    match saved_geometry(state, w.label()).filter(|g| on_a_monitor(g, &monitors)) {
        Some(g) => {
            w.set_position(PhysicalPosition::new(g.x, g.y)).map_err(err)?;
            w.set_size(PhysicalSize::new(g.width, g.height)).map_err(err)?;
        }
        None => w.center().map_err(err)?,
    }
    Ok(())
}

/// Creates the hidden main window from `tauri.conf.json`, with the shared WebView2 args, profile
/// folder and `ProcessFailed` handler.
pub fn build_main(app: &AppHandle, loc: &Location) -> Result<WebviewWindow, String> {
    let conf = app.config().app.windows.iter().find(|w| w.label == MAIN).cloned().ok_or("no main window in tauri.conf.json")?;
    // Hidden until it is moved to where it last was (`restore_main` or `finish_main_recovery`).
    let mut main = WebviewWindowBuilder::from_config(app, &conf).map_err(err)?.visible(false).additional_browser_args(crate::WEBVIEW_ARGS);
    if let Some(d) = loc.webview_dir() {
        main = main.data_directory(d);
    }
    let w = main.build().map_err(err)?;
    webview_recovery::attach_window(&w, WebviewRole::Main);
    Ok(w)
}

/// Shows the (hidden) main window where it last was; at tauri.conf.json's size until it has been closed once. A launch
/// at sign-in with the tray icon there leaves it hidden, in the tray.
pub fn restore_main(app: &AppHandle, state: &App) {
    let Some(w) = app.get_window(MAIN) else {
        return;
    };
    if saved_geometry(state, MAIN).is_some()
        && let Err(e) = place(app, state, &w)
    {
        log::warn!("restoring the main window's position: {e}");
    }
    if tray::launched_at_sign_in() && tray::shown(app) {
        *lock(&TRAYED) = Some(Vec::new());
    } else if let Err(e) = w.show() {
        log::warn!("showing the main window: {e}");
    }
    prepare_spare(app);
}

#[derive(Default)]
pub struct RecoverySnapshot {
    pub places: Vec<(String, String)>,
    pub main_maximized: bool,
    pub main_minimized: bool,
}

/// Captures visible window geometries and resets transient window state before tearing down all
/// windows during a WebView2 browser-process recovery.
pub fn prepare_recovery(app: &AppHandle) -> RecoverySnapshot {
    let (_, places) = shown_windows(app);
    let (main_maximized, main_minimized) =
        app.get_window(MAIN).map(|w| (w.is_maximized().unwrap_or(false), w.is_minimized().unwrap_or(false))).unwrap_or((false, false));
    if let Some(spare) = app.try_state::<Spare>() {
        let _ = lock(&spare.0).take();
    }
    if let Some(reserved) = app.try_state::<ReservedLabels>() {
        lock(&reserved.0).active.clear();
    }
    // Keep the app hidden in the tray if it was there; rebuilt pop-outs register themselves again
    // when the restored main frontend opens them.
    if let Some(held) = lock(&TRAYED).as_mut() {
        held.clear();
    }
    RecoverySnapshot { places, main_maximized, main_minimized }
}

/// Places and shows (unless currently in the tray) the newly rebuilt main window after recovery.
pub fn finish_main_recovery(app: &AppHandle, snapshot: &RecoverySnapshot) {
    // Not `get_webview_window`: a child webview (`renderer` or `browser-*`) may already be attached.
    let Some(w) = app.get_window(MAIN) else {
        return;
    };
    if let Some(state) = app.try_state::<App>() {
        if saved_geometry(&state, MAIN).is_some()
            && let Err(e) = place(app, &state, &w)
        {
            log::warn!("restoring the main window's position after recovery: {e}");
        }
        state.wake_render.notify_one();
    }
    if !in_tray() {
        if let Err(e) = w.show() {
            log::warn!("showing the main window after recovery: {e}");
        }
        if snapshot.main_minimized {
            let _ = w.minimize();
        } else if snapshot.main_maximized {
            let _ = w.maximize();
        }
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || badge::redraw(&handle));
    }
    prepare_spare(app);
}

/// Creates pop-out `label`, hidden until `ready`, or takes the spare when it has that label. None
/// when it is open already (asked twice before the first finished, as a double click does: the
/// first one wins).
pub fn create(app: &AppHandle, loc: &Location, label: &str) -> Result<Option<WebviewWindow>, String> {
    if webview_recovery::is_recovering(app) {
        return Err("webview recovery in progress".into());
    }
    if let Some(w) = take_spare(app, label) {
        if let Some(reserved) = app.try_state::<ReservedLabels>() {
            lock(&reserved.0).active.remove(label);
        }
        reveal_later(app, label);
        prepare_spare(app);
        return Ok(Some(w));
    }
    if app.get_window(label).is_some() {
        return Ok(None);
    }
    // On build errors keep any reservation active until the caller finishes rolling back localStorage and calls `release_doc_label`.
    match build(app, loc, label) {
        Ok(w) => {
            if let Some(reserved) = app.try_state::<ReservedLabels>() {
                lock(&reserved.0).active.remove(label);
            }
            reveal_later(app, label);
            Ok(Some(w))
        }
        Err(tauri::Error::WindowLabelAlreadyExists(_) | tauri::Error::WebviewLabelAlreadyExists(_)) => Ok(None),
        Err(e) => Err(err(e)),
    }
}

fn build(app: &AppHandle, loc: &Location, label: &str) -> tauri::Result<WebviewWindow> {
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Lattice")
        .decorations(false)
        .inner_size(DEFAULT_SIZE.0, DEFAULT_SIZE.1)
        // The same as the main window (tauri.conf.json): files are dropped on the page's own zones.
        .disable_drag_drop_handler()
        .additional_browser_args(crate::WEBVIEW_ARGS)
        .visible(false);
    if let Some(d) = loc.webview_dir() {
        builder = builder.data_directory(d);
    }
    let w = builder.build()?;
    webview_recovery::attach_window(&w, WebviewRole::Document);
    Ok(w)
}

fn reveal_later(app: &AppHandle, label: &str) {
    let (app, label) = (app.clone(), label.to_string());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(REVEAL_AFTER).await;
        // A window following a drag shows when the drag says, and only once it holds the tab.
        if !tabdrag::follows(&app, &label) {
            show(&app, &label);
        }
    });
}

/// The spare, if it is `label`: no longer a spare, its frontend goes on to load the layout stored
/// for it. None while it is still being created; it is no spare then either, and the create that
/// asked for it finds the label taken.
fn take_spare(app: &AppHandle, label: &str) -> Option<WebviewWindow> {
    let (_, wake) = {
        let spare = app.state::<Spare>();
        let mut g = lock(&spare.0);
        g.take_if(|(l, _)| l == label)?
    };
    if let Some(wake) = wake {
        let _ = wake.send(());
    }
    app.get_webview_window(label)
}

/// Atomically claims and destroys `label` if it is still the pre-warmed spare window, scheduling a
/// fresh replacement. Returns `false` if it was already adopted as a normal document window.
pub fn take_crashed_spare(app: &AppHandle, label: &str) -> bool {
    let removed = app.try_state::<Spare>().and_then(|s| lock(&s.0).take_if(|(l, _)| l == label));
    if removed.is_none() {
        return false;
    }
    if let Some(w) = app.get_window(label)
        && let Err(e) = w.destroy()
    {
        log::warn!("closing the crashed spare window {label}: {e}");
    }
    prepare_spare(app);
    true
}

/// Destroys a crashed borderless document window that could not recover by reload so it is not left
/// stuck on screen without a working close button.
pub fn destroy_crashed_doc(app: &AppHandle, label: &str) {
    if let Some(reserved) = app.try_state::<ReservedLabels>() {
        lock(&reserved.0).active.remove(label);
    }
    if let Some(w) = app.get_window(label) {
        if let Some(browser) = app.try_state::<browser::Browser>() {
            for wv in w.webviews().into_iter().filter(|wv| browser::is_browser(wv.label())) {
                browser.forget_tab(wv.label());
            }
        }
        if let Err(e) = w.destroy() {
            log::warn!("closing the crashed document window {label}: {e}");
        }
    }
    respare(app, label);
}

/// Makes a spare document window `SPARE_AFTER` from now, unless there is one, with the lowest free
/// label: the one the UI picks next (`nextDocLabel`).
pub fn prepare_spare(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SPARE_AFTER).await;
        if is_closing() || webview_recovery::is_recovering(&app) {
            return;
        }
        let label = {
            let reserved = app.state::<ReservedLabels>();
            let r = lock(&reserved.0);
            let spare = app.state::<Spare>();
            let mut g = lock(&spare.0);
            if g.is_some() {
                return;
            }
            let Some(label) = (1..).map(|n: u32| format!("doc-{n}")).find(|l| !r.active.contains_key(l) && app.get_window(l).is_none()) else {
                return;
            };
            *g = Some((label.clone(), None));
            label
        };
        if let Err(e) = build(&app, &app.state::<Location>(), &label) {
            log::warn!("creating the spare window {label}: {e}");
            lock(&app.state::<Spare>().0).take_if(|(l, _)| *l == label);
        }
    });
}

/// Document window `closed` is gone: the spare is made again when its label is no longer the
/// lowest free one, since the UI would pick that one instead.
fn respare(app: &AppHandle, closed: &str) {
    let Some(n) = doc_number(closed) else {
        return;
    };
    let stale = {
        let spare = app.state::<Spare>();
        let mut g = lock(&spare.0);
        g.take_if(|(l, _)| doc_number(l).is_some_and(|s| s > n))
    };
    if let Some((label, _)) = stale {
        if let Some(w) = app.get_window(&label)
            && let Err(e) = w.destroy()
        {
            log::warn!("closing the spare window {label}: {e}");
        }
        prepare_spare(app);
    }
}

/// The calling window's frontend waits here before it mounts: at once, unless it is the spare,
/// which waits until a tab or document is sent to it (`take_spare`).
#[tauri::command]
pub async fn window_adopted(spare: State<'_, Spare>, webview: Webview) -> Result<(), String> {
    let label = webview.window().label().to_string();
    let woken = {
        let mut g = lock(&spare.0);
        match g.as_mut() {
            Some((l, wake)) if *l == label => {
                let (tx, rx) = oneshot::channel();
                *wake = Some(tx);
                rx
            }
            _ => return Ok(()),
        }
    };
    woken.await.map_err(err)
}

fn show(app: &AppHandle, label: &str) {
    // A pop-out the hidden main window's UI restores stays hidden with it, until the tray brings them back.
    if let Some(held) = lock(&TRAYED).as_mut() {
        if !held.iter().any(|l| l == label) {
            held.push(label.to_string());
        }
        return;
    }
    let Some(w) = app.get_window(label) else {
        return;
    };
    // Showing an already visible window would take the focus.
    if !w.is_visible().unwrap_or(true)
        && let Err(e) = w.show()
    {
        log::warn!("showing {label}: {e}");
    }
}

/// The calling pop-out has mounted its UI: it shows, unless it is following a tab drag (which shows it).
#[tauri::command]
pub async fn window_ready(app: AppHandle, webview: Webview) -> Result<(), String> {
    let label = webview.window().label().to_string();
    if !tabdrag::claim_ready(&app, &label) {
        show(&app, &label);
    }
    Ok(())
}

/// Closes the calling pop-out. Its page webviews go to the main window first, hidden: the UI is
/// moving their tabs there, and they would close with this window.
#[tauri::command]
pub async fn close_window(app: AppHandle, state: State<'_, App>, webview: Webview) -> Result<(), String> {
    let w = webview.window();
    if !is_doc(w.label()) {
        return Err("not a pop-out window".into());
    }
    if let Some(main) = app.get_window(MAIN) {
        browser::park_all(&app, &w, &main).await;
    }
    save_geometry(&state, &w);
    if let Some(reserved) = app.try_state::<ReservedLabels>() {
        lock(&reserved.0).active.remove(w.label());
    }
    w.destroy().map_err(err)?;
    respare(&app, w.label());
    Ok(())
}

/// Set once the quit began saving positions.
static CLOSING: AtomicBool = AtomicBool::new(false);
/// Set once `begin_quit` finished saving positions and releasing running jobs (or on a forced second close).
static READY_TO_EXIT: AtomicBool = AtomicBool::new(false);

pub fn is_closing() -> bool {
    CLOSING.load(Ordering::SeqCst)
}

pub fn is_ready_to_exit() -> bool {
    READY_TO_EXIT.load(Ordering::SeqCst)
}

/// The Lattice windows on screen, with their places as settings rows. Not the spare: it never showed, and the place
/// saved under its label is another window's.
fn shown_windows(app: &AppHandle) -> (Vec<Window>, Vec<(String, String)>) {
    let shown: Vec<Window> = app.windows().into_values().filter(|w| (w.label() == MAIN || is_doc(w.label())) && w.is_visible().unwrap_or(false)).collect();
    let places = shown.iter().filter_map(|w| geometry_json(w).map(|json| (setting_key(w.label()), json))).collect();
    (shown, places)
}

/// Begins quitting the app: the places of the shown windows are saved first, since they go down with it (their
/// contents are saved by the UI as they change). False when it cannot begin: a quit already waits on its saves, or
/// the store never opened.
fn begin_quit(app: &AppHandle) -> bool {
    // The saves wait for the store, which a job may hold for a while: not on the event loop, which would freeze the window.
    if CLOSING.swap(true, Ordering::SeqCst) || app.try_state::<App>().is_none() {
        return false;
    }
    let (_, places) = shown_windows(app);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<App>();
        for (key, json) in &places {
            save_setting(&state, key, json);
        }
        if let Err(e) = state.store.release_running_jobs() {
            log::warn!("putting running jobs back in the queue: {e}");
        }
        READY_TO_EXIT.store(true, Ordering::SeqCst);
        // destroy() raises no second CloseRequested; Destroyed then exits the app.
        if let Some(main) = app.get_window(MAIN) {
            let _ = main.destroy();
        } else {
            app.exit(0);
        }
    });
    true
}

/// The tray's quit: as closing the main window without the tray, or at once while that waits on its saves.
pub fn quit(app: &AppHandle) {
    if !begin_quit(app) {
        app.exit(0);
    }
}

/// Some while Lattice is in the tray, its main window hidden: the pop-outs hidden with it, to show again with it.
static TRAYED: Mutex<Option<Vec<String>>> = Mutex::new(None);

pub fn in_tray() -> bool {
    lock(&TRAYED).is_some()
}

/// Hides the shown windows into the tray, where the app goes on running; their places are saved as a quit saves them.
fn put_away(app: &AppHandle) {
    // A second close (a double click on ×, `taskkill`) finds nothing shown, and would forget the pop-outs held.
    if in_tray() {
        return;
    }
    let (shown, places) = shown_windows(app);
    *lock(&TRAYED) = Some(shown.iter().map(|w| w.label().to_string()).filter(|l| l != MAIN).collect());
    for w in &shown {
        if let Err(e) = w.hide() {
            log::warn!("hiding {}: {e}", w.label());
        }
    }
    browser::sound(app);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(state) = app.try_state::<App>() {
            for (key, json) in &places {
                save_setting(&state, key, json);
            }
        }
    });
}

/// Shows the windows the tray holds, the main window last so it is in front, and focuses that. With nothing held, a
/// hidden main window is still starting up, and `restore_main` shows it.
pub fn bring_back(app: &AppHandle) {
    let held = lock(&TRAYED).take();
    if let Some(popouts) = &held {
        for label in popouts.iter().map(String::as_str).chain([MAIN]) {
            show(app, label);
        }
        browser::sound(app);
        // The badge setting is in the store, which a job may hold; this runs on the main thread.
        // shortcut: draws without waiting for TaskbarButtonCreated, which tao does not pass on and whose loss it does not
        // report; the spawn and the store read have been enough for the button to exist. Redraw on that message if a
        // badge goes missing after coming back.
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || badge::redraw(&app));
    }
    if let Some(main) = app.get_window(MAIN)
        && main.is_visible().unwrap_or(false)
        && let Err(e) = main.unminimize().and_then(|()| main.set_focus())
    {
        log::warn!("bringing the main window to the front: {e}");
    }
}

pub fn on_window_event(w: &Window, e: &WindowEvent) {
    if w.label() != MAIN {
        return;
    }
    let app = w.app_handle();
    match e {
        // Without the icon the app would run on with nothing to bring it back, so the setting alone does not keep it.
        WindowEvent::CloseRequested { api, .. } if tray::shown(app) => {
            api.prevent_close();
            put_away(app);
        }
        // A second close request while the saves wait closes at once (the saves are then lost).
        WindowEvent::CloseRequested { api, .. } => {
            if begin_quit(app) {
                api.prevent_close();
            } else {
                READY_TO_EXIT.store(true, Ordering::SeqCst);
            }
        }
        WindowEvent::Destroyed => {
            // While `begin_quit` is still saving positions / releasing jobs, do not let a stale
            // recovery-destroyed `main` exit early.
            let should_exit = if is_closing() {
                is_ready_to_exit()
            } else {
                !webview_recovery::is_recovering(app)
            };
            if should_exit {
                app.exit(0);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_windows_number_is_its_label_s() {
        assert_eq!((doc_number("doc-1"), doc_number("doc-12")), (Some(1), Some(12)));
        for other in ["doc-", "doc-x", "chat", "main", "doc-1-2"] {
            assert_eq!(doc_number(other), None, "{other:?}");
        }
    }

    #[test]
    fn only_document_labels_are_pop_outs() {
        assert!(is_doc("doc-1") && is_doc("doc-42"));
        for other in ["chat", "main", "doc-", "doc-x", "doc-1-2", "browser-abc", "renderer", ""] {
            assert!(!is_doc(other), "{other:?}");
        }
    }

    #[test]
    fn a_saved_position_is_kept_only_while_its_monitor_is_there() {
        let primary = (PhysicalPosition::new(0, 0), PhysicalSize::new(2560, 1440));
        let left = (PhysicalPosition::new(-1920, 200), PhysicalSize::new(1920, 1080));
        let on_left = Geometry { x: -1800, y: 300, width: 900, height: 700 };
        assert!(on_a_monitor(&on_left, &[primary, left]));
        assert!(!on_a_monitor(&on_left, &[primary]), "the left monitor was unplugged");
        assert!(on_a_monitor(&Geometry { x: 2500, y: 0, width: 900, height: 700 }, &[primary]), "its left edge is still on screen");
        assert!(!on_a_monitor(&Geometry { x: 2520, y: 0, width: 900, height: 700 }, &[primary]), "nothing of the title bar's start is visible");
        assert!(!on_a_monitor(&Geometry { x: 0, y: 0, width: 1, height: 1 }, &[]));
        let g: Geometry = serde_json::from_str(r#"{"x":-1800,"y":300,"width":900,"height":700}"#).unwrap();
        assert_eq!(g, on_left, "stored as plain JSON in the settings table");
    }

    #[test]
    fn label_reservation_avoids_open_stored_and_reserved_windows_and_guards_release_by_token() {
        let mut state = ReservationState::default();
        let open: HashSet<&str> = ["doc-1", "doc-2"].into_iter().collect();
        let avoid: HashSet<&str> = ["doc-3"].into_iter().collect();
        // doc-2 is the pre-warmed spare (it exists in Tauri's window map, hidden): reserving picks it first.
        let first = state.reserve(Some("doc-2"), &avoid, |l| open.contains(l));
        assert_eq!(first.label, "doc-2");
        // A concurrent second reservation skips open doc-1, reserved doc-2, and stored/avoid doc-3.
        let second = state.reserve(Some("doc-2"), &avoid, |l| open.contains(l));
        assert_eq!(second.label, "doc-4");
        // Stale release with wrong token cannot drop another caller's reservation.
        assert!(!state.release("doc-2", first.token + 999));
        assert!(state.active.contains_key("doc-2"));
        // Matching token releases doc-2, making it eligible again.
        assert!(state.release("doc-2", first.token));
        let third = state.reserve(Some("doc-2"), &avoid, |l| open.contains(l));
        assert_eq!(third.label, "doc-2");
        assert_ne!(third.token, first.token);
        // First caller's stale token still cannot release the third caller's reservation.
        assert!(!state.release("doc-2", first.token));
        assert!(state.active.contains_key("doc-2"));
    }
}
