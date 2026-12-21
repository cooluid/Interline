#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[macro_use]
mod i18n;
mod branches;
mod default_app;
mod editors;
mod history;
mod large_diff;
mod links;
#[cfg(target_os = "macos")]
mod menu;
mod model;
mod repository;
mod search;
mod search_path;
mod svn;
mod terminal;
mod text;
mod update;
mod vcs;
mod watch;
mod workspace;

use repository::Repo;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
};
use vcs::{Repository, Vcs};

/// The id of the menu item that opens the settings.
const SETTINGS_MENU: &str = "settings";
/// The id of the menu item that opens another window.
const NEW_WINDOW_MENU: &str = "new-window";
/// The id of the menu item that checks for a new version.
const CHECK_UPDATES_MENU: &str = "check-updates";
/// The window the app starts with; other windows are labelled `window-<n>`.
const MAIN_WINDOW: &str = "main";

fn broken_state() -> &'static str {
    tr!(
        "内部状态异常，请重新打开项目",
        "Something went wrong inside Interline. Open the project again."
    )
}

struct OpenProject {
    terminal: terminal::Slot,
    working_diff: Arc<large_diff::Slot>,
    history_diff: Arc<large_diff::Slot>,
    root: PathBuf,
    repository: Option<Repository>,
    _watcher: watch::ProjectWatcher,
}

/// A version control operation in progress, and whether the app started it by itself.
struct Running {
    cancel: Arc<AtomicBool>,
    background: bool,
}

#[derive(Default)]
struct WindowState {
    project: Mutex<Option<OpenProject>>,
    /// The version control operation in progress; at most one runs at a time.
    operation: Mutex<Option<Running>>,
    /// What the window shows first, until its page has asked.
    pending: Mutex<Pending>,
    /// Wakes the page waiting to start once the Finder's files it waits for have found their
    /// windows.
    placed: Condvar,
    /// Stops the search in progress; a new search sets it for the one before.
    search: Mutex<Option<Arc<AtomicBool>>>,
}

// Only the macOS app is opened files from the file manager (`RunEvent::Opened`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
struct Pending {
    /// The folder of a project to open, as given.
    open: Option<String>,
    /// A file in it to show, by its path in the project.
    file: Option<String>,
    /// Requests from the Finder whose project is still being found, that the first window
    /// waits for before its page starts: the app is starting to open them.
    awaited: usize,
    /// The page has asked, so what comes later is sent to it as an `open-file` event.
    started: bool,
}

/// How long the first window waits for the project of a file the app was started to open.
/// Finding it waits for the login shell's PATH, which gives up after 5 seconds.
const FINDER_WAIT: Duration = Duration::from_secs(10);

/// A project to show in a window, and maybe a file in it: what the Finder asked to open.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Serialize)]
struct OpenRequest {
    root: String,
    file: Option<String>,
}

impl WindowState {
    fn current(&self, root: &str) -> Result<(PathBuf, Option<Repository>), String> {
        self.with_project(root, |project| {
            (project.root.clone(), project.repository.clone())
        })
    }

    fn with_project<T>(
        &self,
        root: &str,
        read: impl FnOnce(&OpenProject) -> T,
    ) -> Result<T, String> {
        let guard = self.project.lock().map_err(|_| broken_state())?;
        let project = guard
            .as_ref()
            .filter(|p| p.root == Path::new(root))
            .ok_or(tr!("项目已切换", "Another project is open now"))?;
        Ok(read(project))
    }

    /// Starts the window's page: the project and file it opens first. While the window is held
    /// for files from the Finder, waits up to `limit` for them to find their windows. What
    /// comes after goes to the page as `open-file` events.
    fn start(&self, limit: Duration) -> Result<(Option<String>, Option<String>), String> {
        let pending = self.pending.lock().map_err(|_| broken_state())?;
        let (mut pending, _) = self
            .placed
            .wait_timeout_while(pending, limit, |pending| pending.awaited > 0)
            .map_err(|_| broken_state())?;
        pending.started = true;
        Ok((pending.open.take(), pending.file.take()))
    }
}

/// Where a project and file from the Finder go.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq)]
enum Place {
    /// A window whose page has started, as an `open-file` event.
    Send(String),
    /// A window whose page has not started: it opens them as it starts.
    Starting(String),
    /// A new window.
    New,
}

/// Every open window's state, by window label.
#[derive(Default)]
struct Session {
    windows: Mutex<HashMap<String, Arc<WindowState>>>,
    opened_windows: AtomicUsize,
    /// The app has finished launching, and made its first window.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    launched: AtomicBool,
}

impl Session {
    fn window(&self, label: &str) -> Result<Arc<WindowState>, String> {
        let mut windows = self.windows.lock().map_err(|_| broken_state())?;
        Ok(windows.entry(label.to_owned()).or_default().clone())
    }

    fn current(&self, label: &str, root: &str) -> Result<(PathBuf, Option<Repository>), String> {
        self.window(label)?.current(root)
    }

    /// The window other than `except` that has the project at `root` open.
    fn showing(&self, root: &Path, except: &str) -> Option<String> {
        let windows = self.windows.lock().ok()?;
        windows
            .iter()
            .filter(|(label, _)| label.as_str() != except)
            .find(|(_, window)| {
                window
                    .project
                    .lock()
                    .is_ok_and(|project| project.as_ref().is_some_and(|p| p.root == root))
            })
            .map(|(label, _)| label.clone())
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    /// Gives `request` to a window whose page has not started yet: one opened for that
    /// project, or the first window while it has nothing else to open. Its page opens it.
    fn waiting(&self, request: &OpenRequest) -> Option<String> {
        let windows = self.windows.lock().ok()?;
        windows.iter().find_map(|(label, window)| {
            let mut pending = window.pending.lock().ok()?;
            let takes = !pending.started
                && match pending.open.as_deref() {
                    Some(open) => open == request.root,
                    None => label == MAIN_WINDOW,
                };
            takes.then(|| {
                pending.open = Some(request.root.clone());
                pending.file = request.file.clone();
                label.clone()
            })
        })
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    /// A window that has started without a project, showing its welcome page; `preferred`
    /// when that one is such a window.
    fn empty(&self, preferred: Option<String>) -> Option<String> {
        let windows = self.windows.lock().ok()?;
        let empty = |window: &Arc<WindowState>| {
            window.pending.lock().is_ok_and(|pending| pending.started)
                && window.project.lock().is_ok_and(|project| project.is_none())
        };
        if let Some(label) = preferred {
            if windows.get(&label).is_some_and(&empty) {
                return Some(label);
            }
        }
        windows
            .iter()
            .find(|(_, window)| empty(window))
            .map(|(label, _)| label.clone())
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    /// Holds the first window for files the Finder has just asked to open, while their project
    /// is being found: its page waits for them instead of reopening the last project. macOS
    /// asks while the app is still launching, before that window exists, and finding the
    /// project can take longer than the page takes to start. `coming`: the first window exists
    /// or is about to. Only a window whose page has not started is held; true when it was.
    fn hold(&self, coming: bool) -> bool {
        if !coming {
            return false;
        }
        let Ok(window) = self.window(MAIN_WINDOW) else {
            return false;
        };
        let Ok(mut pending) = window.pending.lock() else {
            return false;
        };
        if pending.started {
            return false;
        }
        pending.awaited += 1;
        true
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    /// Lets the first window start once the files it was held for have found their windows,
    /// or could not be opened.
    fn release(&self) {
        let window = self
            .windows
            .lock()
            .ok()
            .and_then(|windows| windows.get(MAIN_WINDOW).cloned());
        if let Some(window) = window {
            if let Ok(mut pending) = window.pending.lock() {
                pending.awaited = pending.awaited.saturating_sub(1);
            }
            window.placed.notify_all();
        }
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    /// Where a project and file from the Finder go: the window with that project open, one
    /// about to start on it, the first window while the app starts for them, an empty window
    /// (`focused` first), or else a new one.
    fn place(&self, request: &OpenRequest, focused: Option<String>) -> Place {
        if let Some(label) = self.showing(Path::new(&request.root), "") {
            return Place::Send(label);
        }
        if let Some(label) = self.waiting(request) {
            return Place::Starting(label);
        }
        match self.empty(focused) {
            Some(label) => Place::Send(label),
            None => Place::New,
        }
    }

    /// Drops a closed window's project, which stops watching its files and searching them.
    fn forget(&self, label: &str) {
        let Ok(mut windows) = self.windows.lock() else {
            return;
        };
        if let Some(window) = windows.remove(label) {
            stop_search(&window);
        }
    }
}

/// The window in front, if any window of the app is.
fn focused_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false))
}

/// Brings a window to the front, out of the Dock if it was minimized.
fn show_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Opens another window like the first one, a little below and to the right of the
/// focused window. It starts on `path` when given, showing `file` in it, and empty otherwise.
fn open_window(
    app: &AppHandle,
    session: &Session,
    path: Option<String>,
    file: Option<String>,
) -> Result<(), String> {
    let number = session.opened_windows.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("window-{number}");
    *session
        .window(&label)?
        .pending
        .lock()
        .map_err(|_| broken_state())? = Pending {
        open: path,
        file,
        ..Pending::default()
    };
    let mut config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(broken_state)?;
    config.label = label.clone();
    let mut builder = WebviewWindowBuilder::from_config(app, &config).map_err(|e| e.to_string())?;
    if let Some(focused) = focused_window(app) {
        if let (Ok(position), Ok(scale)) = (focused.outer_position(), focused.scale_factor()) {
            let position = position.to_logical::<f64>(scale);
            builder = builder.position(position.x + 28.0, position.y + 28.0);
        }
    }
    if let Err(error) = builder.build() {
        session.forget(&label);
        return Err(tr!(
            format!("无法打开新窗口：{error}"),
            format!("Couldn't open a new window: {error}")
        ));
    }
    Ok(())
}

#[derive(Serialize)]
struct Opened {
    root: String,
    name: String,
    vcs: Option<Vcs>,
    warning: Option<String>,
}

/// Runs file system and Git work off the async runtime's worker threads.
async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| {
            tr!(
                format!("后台任务失败：{e}"),
                format!("A background task failed: {e}")
            )
        })?
}

fn another_running() -> String {
    tr!("另一个操作还没有完成", "Another operation is still running").into()
}

/// Time limit for a background remote check.
const BACKGROUND_LIMIT: Duration = Duration::from_secs(90);

/// Takes the window's operation slot. A user's operation stops a background one and waits
/// for it; a background one gives way (None) to anything already running.
async fn claim(state: &WindowState, background: bool) -> Result<Option<Arc<AtomicBool>>, String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        {
            let mut running = state.operation.lock().map_err(|_| broken_state())?;
            match running.as_ref() {
                None => {
                    let cancel = Arc::new(AtomicBool::new(false));
                    *running = Some(Running {
                        cancel: cancel.clone(),
                        background,
                    });
                    return Ok(Some(cancel));
                }
                Some(_) if background => return Ok(None),
                Some(other) if other.background => other.cancel.store(true, Ordering::Relaxed),
                Some(_) => return Err(another_running()),
            }
        }
        if Instant::now() >= deadline {
            return Err(another_running());
        }
        blocking(|| {
            std::thread::sleep(Duration::from_millis(30));
            Ok(())
        })
        .await?;
    }
}

/// Runs an operation that `cancel_operation` can stop. Resolves to None when it was a
/// background one and something else was running.
async fn run_operation<T: Send + 'static>(
    window: &tauri::Window,
    state: &Session,
    root: &str,
    background: bool,
    job: impl FnOnce(vcs::Client) -> Result<T, String> + Send + 'static,
) -> Result<Option<T>, String> {
    let state = state.window(window.label())?;
    let (dir, repository) = state.current(root)?;
    let Some(repository) = repository else {
        return Err(vcs::unversioned_folder());
    };
    let Some(cancel) = claim(&state, background).await? else {
        return Ok(None);
    };
    if background {
        let limit = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(BACKGROUND_LIMIT);
            limit.store(true, Ordering::Relaxed);
        });
    }
    let result = blocking(move || job(repository.client(&dir, &cancel))).await;
    if let Ok(mut running) = state.operation.lock() {
        *running = None;
    }
    result.map(Some)
}

/// Runs a user-started operation that `cancel_operation` can stop.
async fn operation<T: Send + 'static>(
    window: &tauri::Window,
    state: &Session,
    root: &str,
    job: impl FnOnce(vcs::Client) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    run_operation(window, state, root, false, job)
        .await?
        .ok_or_else(another_running)
}

/// Runs a user-started operation that only Git has, such as pushing.
async fn git_operation<T: Send + 'static>(
    window: &tauri::Window,
    state: &Session,
    root: &str,
    job: impl FnOnce(&Repo) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    operation(window, state, root, move |work| job(work.git()?)).await
}

/// Opens a project in the calling window. Resolves to null when another window already has
/// it open: that window comes to the front instead.
#[tauri::command]
async fn open_project(
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<Option<Opened>, String> {
    let project = blocking(move || workspace::project(&path)).await?;
    if let Some(other) = state.showing(&project.root, window.label()) {
        show_window(window.app_handle(), &other);
        return Ok(None);
    }
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    let watched = project.root.clone();
    let repository = project.vcs.map(|vcs| Repository::open(vcs, &project.root));
    let watching = repository.clone();
    let watcher = blocking(move || {
        let linux = cfg!(target_os = "linux");
        watch::ProjectWatcher::start(watched.clone(), linux, watching, move |relist| {
            let target = EventTarget::webview_window(label.as_str());
            let _ = app.emit_to(target, "workspace-changed", (&watched, relist));
        })
    })
    .await?;
    let root = project.root;
    let opened = Opened {
        root: root.to_string_lossy().into_owned(),
        name: root
            .file_name()
            .unwrap_or(root.as_os_str())
            .to_string_lossy()
            .into_owned(),
        vcs: project.vcs,
        warning: project.warning,
    };
    *state
        .window(window.label())?
        .project
        .lock()
        .map_err(|_| broken_state())? = Some(OpenProject {
        terminal: Arc::default(),
        working_diff: Arc::default(),
        history_diff: Arc::default(),
        root,
        repository,
        _watcher: watcher,
    });
    // Names the window in the Window menu and in Mission Control.
    let _ = window.set_title(&opened.name);
    Ok(Some(opened))
}

/// What a window opens first: the main window reopens the last project, and a window opened
/// for a project opens that one.
#[derive(Serialize)]
struct WindowStart {
    main: bool,
    open: Option<String>,
    /// A file to show in that project, by its path there.
    file: Option<String>,
}

/// The first window started to open a file from the Finder waits here until that file's
/// project is known.
#[tauri::command]
async fn window_start(
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<WindowStart, String> {
    let window_state = state.window(window.label())?;
    let (open, file) = blocking(move || window_state.start(FINDER_WAIT)).await?;
    Ok(WindowStart {
        main: window.label() == MAIN_WINDOW,
        open,
        file,
    })
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
/// Opens what the Finder asked for. Files of one project open in one window, showing the
/// last of them, since a window shows one file at a time. `held`: the first window waits for
/// them (`Session::hold`).
async fn open_from_finder(app: AppHandle, paths: Vec<PathBuf>, held: bool) {
    let mut requests: Vec<OpenRequest> = Vec::new();
    for path in paths {
        let Ok(Ok((root, file))) =
            tauri::async_runtime::spawn_blocking(move || workspace::locate(&path)).await
        else {
            continue;
        };
        let root = root.to_string_lossy().into_owned();
        requests.retain(|request| request.root != root);
        requests.push(OpenRequest { root, file });
    }
    let session = app.state::<Session>();
    for request in requests {
        let _ = deliver(&app, &session, request);
    }
    if held {
        session.release();
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
/// Sends a project and file to the window that should show them (`Session::place`).
fn deliver(app: &AppHandle, session: &Session, request: OpenRequest) -> Result<(), String> {
    let focused = focused_window(app).map(|window| window.label().to_owned());
    match session.place(&request, focused) {
        Place::Send(label) => send(app, &label, &request),
        Place::Starting(label) => {
            show_window(app, &label);
            Ok(())
        }
        Place::New => open_window(app, session, Some(request.root), request.file),
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn send(app: &AppHandle, label: &str, request: &OpenRequest) -> Result<(), String> {
    show_window(app, label);
    app.emit_to(EventTarget::webview_window(label), "open-file", request)
        .map_err(|e| e.to_string())
}

/// Opens another window, empty or on the project at `path`. A project that is open already
/// brings its window to the front.
#[tauri::command]
async fn new_window(
    path: Option<String>,
    app: AppHandle,
    state: State<'_, Session>,
) -> Result<(), String> {
    if let Some(path) = path.clone() {
        let project = blocking(move || workspace::project(&path)).await?;
        if let Some(other) = state.showing(&project.root, "") {
            show_window(&app, &other);
            return Ok(());
        }
    }
    open_window(&app, &state, path, None)
}

#[tauri::command]
async fn read_changes(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Snapshot, String> {
    let (path, repository) = state.current(window.label(), &root)?;
    blocking(move || vcs::snapshot(&path, repository.as_ref())).await
}

#[tauri::command]
async fn list_files(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::FileListing, String> {
    let (path, repository) = state.current(window.label(), &root)?;
    blocking(move || vcs::files(&path, repository.as_ref())).await
}

#[tauri::command]
async fn read_document(
    root: String,
    path: String,
    base_path: Option<String>,
    encoding: Option<String>,
    known: Option<String>,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Document, String> {
    let (dir, vcs, slot) = state.window(window.label())?.with_project(&root, |p| {
        (
            p.root.clone(),
            p.repository.as_ref().map(Repository::vcs),
            p.working_diff.clone(),
        )
    })?;
    let id = large_diff::request_id();
    blocking(move || {
        let doc = workspace::document(
            &dir,
            vcs,
            &path,
            base_path.as_deref(),
            encoding.as_deref(),
            known.as_deref(),
        )?;
        slot.present(id, doc)
    })
    .await
}

#[derive(serde::Deserialize)]
struct PageRequest {
    history: bool,
    id: usize,
    start: usize,
    query: String,
    major: bool,
    expanded: bool,
}

#[tauri::command]
async fn read_diff_page(
    root: String,
    request: PageRequest,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<large_diff::Page, String> {
    let slot = state.window(window.label())?.with_project(&root, |p| {
        if request.history {
            p.history_diff.clone()
        } else {
            p.working_diff.clone()
        }
    })?;
    blocking(move || {
        slot.page(
            request.id,
            request.start,
            &request.query,
            request.major,
            request.expanded,
        )
    })
    .await
}

#[tauri::command]
async fn read_images(
    root: String,
    path: String,
    base_path: Option<String>,
    known: Option<String>,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Images, String> {
    let (dir, repository) = state.current(window.label(), &root)?;
    let vcs = repository.as_ref().map(Repository::vcs);
    blocking(move || workspace::images(&dir, vcs, &path, base_path.as_deref(), known.as_deref()))
        .await
}

#[tauri::command]
async fn reveal_file(
    root: String,
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || workspace::reveal(&dir, &path)).await
}

fn start_file_drag(window: &tauri::Window, file: PathBuf) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    let window = &window.gtk_window().map_err(|e| e.to_string())?;
    drag::start_drag(
        window,
        drag::DragItem::Files(vec![file]),
        drag::Image::Raw(include_bytes!("../icons/32x32.png").to_vec()),
        |_, _| {},
        drag::Options::default(),
    )
    .map_err(|e| {
        tr!(
            format!("无法拖出文件：{e}"),
            format!("Couldn't drag the file: {e}")
        )
    })
}

#[tauri::command]
async fn drag_file(
    root: String,
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(window.label(), &root)?;
    let file = workspace::local_path(&dir, &path)?;
    if !file.is_file() {
        return Err(tr!("只能拖出本地文件", "Only local files can be dragged out").into());
    }

    // Native drag sessions must start on the window's UI thread.
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let source = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.try_send(start_file_drag(&source, file));
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or_else(broken_state)?
}

/// Sets the flag that stops the window's search in progress, if any.
fn stop_search(window: &WindowState) {
    if let Some(cancel) = window
        .search
        .lock()
        .ok()
        .and_then(|mut search| search.take())
    {
        cancel.store(true, Ordering::Relaxed);
    }
}

/// Searches the text of the project's files. A new search stops the one before, which then
/// resolves to null, as it does after `cancel_search`.
#[tauri::command]
async fn search_files(
    root: String,
    query: search::Query,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<Option<search::Results>, String> {
    let state = state.window(window.label())?;
    let (dir, repository) = state.current(&root)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let previous = state
        .search
        .lock()
        .map_err(|_| broken_state())?
        .replace(cancel.clone());
    if let Some(previous) = previous {
        previous.store(true, Ordering::Relaxed);
    }
    let flag = cancel.clone();
    let result = blocking(move || search::search(&dir, repository.as_ref(), &query, &flag)).await;
    if let Ok(mut search) = state.search.lock() {
        if search.as_ref().is_some_and(|now| Arc::ptr_eq(now, &cancel)) {
            *search = None;
        }
    }
    result
}

#[tauri::command]
fn cancel_search(window: tauri::Window, state: State<'_, Session>) -> Result<(), String> {
    stop_search(&*state.window(window.label())?);
    Ok(())
}

fn versioned(
    window: &tauri::Window,
    state: &Session,
    root: &str,
) -> Result<(PathBuf, Repository), String> {
    let (dir, repo) = state.current(window.label(), root)?;
    Ok((dir, repo.ok_or_else(vcs::unversioned_folder)?))
}

/// The project of the calling window, which must be a Git repository.
fn repository_of(window: &tauri::Window, state: &Session, root: &str) -> Result<PathBuf, String> {
    match state.current(window.label(), root)? {
        (dir, Some(Repository::Git)) => Ok(dir),
        _ => Err(vcs::git_only()),
    }
}

#[tauri::command]
async fn read_log(
    root: String,
    skip: usize,
    before: Option<String>,
    limit: usize,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<history::LogPage, String> {
    let (dir, repo) = versioned(&window, &state, &root)?;
    blocking(move || repo.log(&dir, skip, before.as_deref(), limit.clamp(1, 500))).await
}

#[tauri::command]
async fn read_commit(
    root: String,
    hash: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<history::CommitDetails, String> {
    let (dir, repo) = versioned(&window, &state, &root)?;
    blocking(move || repo.details(&dir, &hash)).await
}

/// Where a file of a commit is, as the page names it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitPath {
    #[serde(default)]
    deleted: bool,
    hash: String,
    path: String,
    old_path: Option<String>,
    parent: Option<String>,
}

impl CommitPath {
    fn version(&self) -> history::Version<'_> {
        history::Version {
            deleted: self.deleted,
            hash: &self.hash,
            path: &self.path,
            old_path: self.old_path.as_deref(),
            parent: self.parent.as_deref(),
        }
    }
}

#[tauri::command]
async fn read_commit_document(
    root: String,
    file: CommitPath,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Document, String> {
    let (dir, repo, slot) = state.window(window.label())?.with_project(&root, |p| {
        (p.root.clone(), p.repository.clone(), p.history_diff.clone())
    })?;
    let repo = repo.ok_or_else(vcs::unversioned_folder)?;
    let id = large_diff::request_id();
    blocking(move || slot.present(id, history::document(&dir, &repo, &file.version())?)).await
}

#[tauri::command]
async fn read_commit_images(
    root: String,
    file: CommitPath,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Images, String> {
    let (dir, repo) = versioned(&window, &state, &root)?;
    blocking(move || history::images(&dir, &repo, &file.version())).await
}

#[tauri::command]
async fn list_branches(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<branches::Branches, String> {
    let dir = repository_of(&window, &state, &root)?;
    blocking(move || branches::list(&dir)).await
}

#[tauri::command]
async fn switch_branch(
    root: String,
    target: repository::SwitchTarget,
    leave: bool,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<repository::Switched, String> {
    git_operation(&window, &state, &root, move |repo| {
        repository::switch(repo, &target, leave)
    })
    .await
}

#[tauri::command]
async fn prune_worktrees(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    git_operation(&window, &state, &root, repository::prune_worktrees).await
}

#[tauri::command]
async fn open_link(url: String) -> Result<(), String> {
    blocking(move || links::open(&url)).await
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|_| {
        tr!(
            "找不到应用的配置目录",
            "Couldn't find the app's settings folder"
        )
        .into()
    })
}

/// Whether Interline opens text files from the Finder by default.
#[tauri::command]
async fn default_app_status(app: AppHandle) -> Result<default_app::Status, String> {
    let config = config_dir(&app)?;
    blocking(move || Ok(default_app::status(&config))).await
}

/// Makes Interline the default app for text and code files.
#[tauri::command]
async fn make_default_app(app: AppHandle) -> Result<default_app::Status, String> {
    let config = config_dir(&app)?;
    blocking(move || default_app::make_default(&config)).await
}

/// Gives text and code files back to the apps that opened them before.
#[tauri::command]
async fn restore_default_apps(app: AppHandle) -> Result<default_app::Status, String> {
    let config = config_dir(&app)?;
    blocking(move || default_app::restore(&config)).await
}

/// The code editors installed on this machine that a file can be opened in.
#[tauri::command]
async fn list_editors() -> Result<Vec<editors::Found>, String> {
    blocking(|| Ok(editors::available())).await
}

/// Opens a project file in the editor `editor`, at `line` and `column` when given.
#[tauri::command]
async fn open_in_editor(
    root: String,
    path: String,
    editor: String,
    line: Option<u32>,
    column: Option<u32>,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || editors::open(&editor, &dir, &path, line.zip(column))).await
}

// The arguments are the command's IPC parameters, plus the calling window and the state.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn save_document(
    root: String,
    path: String,
    before: String,
    after: String,
    stored: workspace::Stored,
    save_as: Option<workspace::Stored>,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || workspace::save(&dir, &path, &before, &after, &stored, save_as.as_ref())).await
}

/// Makes an empty file in the project, and the folders it goes in.
#[tauri::command]
async fn create_file(
    root: String,
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || workspace::create(&dir, &path)).await
}

/// Returns a warning when the commit was made but something after it failed.
#[tauri::command]
async fn commit_changes(
    root: String,
    paths: Vec<String>,
    message: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<Option<String>, String> {
    operation(&window, &state, &root, move |client| {
        client.commit(&paths, &message)
    })
    .await
}

#[tauri::command]
async fn push_branch(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    git_operation(&window, &state, &root, repository::push).await
}

#[tauri::command]
async fn fetch_remote(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    git_operation(&window, &state, &root, repository::fetch).await
}

/// None when the check gave way to another operation.
#[tauri::command]
async fn check_upstream(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<Option<bool>, String> {
    run_operation(&window, &state, &root, true, |work| {
        repository::check_upstream(work.git()?)
    })
    .await
}

#[tauri::command]
async fn pull_branch(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    git_operation(&window, &state, &root, repository::pull).await
}

#[tauri::command]
async fn read_properties(
    root: String,
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<svn::Properties, String> {
    let (_, repo) = versioned(&window, &state, &root)?;
    blocking(move || svn::properties(repo.svn()?, &path)).await
}

#[tauri::command]
async fn set_property(
    root: String,
    path: String,
    edit: svn::PropertyEdit,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, move |client| {
        svn::set_property(client.svn()?, &path, edit)
    })
    .await
}

#[tauri::command]
async fn read_conflict(
    root: String,
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<svn::Conflict, String> {
    let (_, repo) = versioned(&window, &state, &root)?;
    blocking(move || svn::conflict(repo.svn()?, &path)).await
}

#[tauri::command]
async fn resolve_conflict(
    root: String,
    path: String,
    stamp: String,
    resolution: svn::Resolution,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, move |client| {
        svn::resolve(client.svn()?, &path, &stamp, resolution)
    })
    .await
}

/// Brings a Subversion working copy up to date with the server. Returns a warning when files
/// were left conflicted.
#[tauri::command]
async fn update_working_copy(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<Option<String>, String> {
    operation(&window, &state, &root, |client| svn::update(client.svn()?)).await
}

#[tauri::command]
async fn discard_changes(
    root: String,
    paths: Vec<String>,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, move |client| client.discard(&paths)).await
}

#[tauri::command]
fn cancel_operation(window: tauri::Window, state: State<'_, Session>) -> Result<(), String> {
    let state = state.window(window.label())?;
    if let Some(running) = state.operation.lock().map_err(|_| broken_state())?.as_ref() {
        running.cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// Sends a menu command to the window in front, or to some window when none is.
fn emit_to_front(app: &AppHandle, event: &str) {
    let window = focused_window(app)
        .map(|window| window.label().to_owned())
        .or_else(|| app.webview_windows().into_keys().next());
    if let Some(label) = window {
        let _ = app.emit_to(EventTarget::webview_window(label.as_str()), event, ());
    }
}

/// The user's preferred language as the system reports it, such as "zh-Hans-CN". The web view
/// cannot tell: it reports the languages the app bundle declares.
#[tauri::command]
fn system_locale() -> String {
    sys_locale::get_locale().unwrap_or_default()
}

/// Sets the language of backend messages and of the menu bar.
#[tauri::command]
fn set_locale(locale: String, app: tauri::AppHandle) -> Result<(), String> {
    let english = !i18n::is_chinese(&locale);
    if english == i18n::english() {
        return Ok(());
    }
    i18n::set_english(english);
    #[cfg(target_os = "macos")]
    app.set_menu(menu::build(&app).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

fn main() {
    search_path::prepare();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Session::default())
        .manage(update::Updates::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_menu(menu::build(app.handle())?)?;
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            // Settings are shared, but the window in front is the one that shows them.
            SETTINGS_MENU => emit_to_front(app, "open-settings"),
            CHECK_UPDATES_MENU => emit_to_front(app, "check-updates"),
            NEW_WINDOW_MENU => {
                let _ = open_window(app, &app.state::<Session>(), None, None);
            }
            _ => {}
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                window.state::<Session>().forget(window.label());
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_project,
            terminal::open_terminal,
            terminal::read_terminal,
            terminal::write_terminal,
            terminal::resize_terminal,
            terminal::close_terminal,
            window_start,
            new_window,
            read_changes,
            list_files,
            read_document,
            read_diff_page,
            read_images,
            reveal_file,
            drag_file,
            search_files,
            cancel_search,
            open_link,
            list_editors,
            open_in_editor,
            default_app_status,
            make_default_app,
            restore_default_apps,
            read_log,
            list_branches,
            switch_branch,
            prune_worktrees,
            read_commit,
            read_commit_document,
            read_commit_images,
            save_document,
            create_file,
            commit_changes,
            push_branch,
            pull_branch,
            update_working_copy,
            read_properties,
            set_property,
            read_conflict,
            resolve_conflict,
            fetch_remote,
            check_upstream,
            discard_changes,
            cancel_operation,
            system_locale,
            set_locale,
            model::get_model_settings,
            model::save_model_settings,
            model::clear_model_settings,
            model::generate_commit_message,
            update::update_status,
            update::check_for_updates,
            update::restart_to_update,
            update::cancel_restart
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 Interline")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, .. } => {
                let windows = app.webview_windows();
                if !windows.is_empty() {
                    // Route Quit through the same unsaved-document prompt as closing each
                    // window; the app quits once the last one has closed.
                    api.prevent_exit();
                    for window in windows.values() {
                        let _ = window.close();
                    }
                }
            }
            // The windows closed to restart into an update that is already installed.
            RunEvent::Exit if app.state::<update::Updates>().restarting() => app.restart(),
            // Setup has made the first window.
            #[cfg(target_os = "macos")]
            RunEvent::Ready => app
                .state::<Session>()
                .launched
                .store(true, Ordering::Relaxed),
            // A file or folder opened from the Finder: as a double click, or dropped on the
            // Dock icon. When the Finder starts the app for it, this comes before `Ready`, so
            // before the first window exists; finding its project takes a while longer. The
            // first window is held for it now, so that it opens the file instead of the last
            // project and the file does not get a window of its own.
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                let paths = urls
                    .into_iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .collect();
                let session = app.state::<Session>();
                let coming = !session.launched.load(Ordering::Relaxed)
                    || app.get_webview_window(MAIN_WINDOW).is_some();
                let held = session.hold(coming);
                tauri::async_runtime::spawn(open_from_finder(app.clone(), paths, held));
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(session: &Session, label: &str, root: &Path) {
        let watcher = watch::ProjectWatcher::start(root.to_path_buf(), true, None, |_| {}).unwrap();
        *session.window(label).unwrap().project.lock().unwrap() = Some(OpenProject {
            terminal: Arc::default(),
            working_diff: Arc::default(),
            history_diff: Arc::default(),
            root: root.to_path_buf(),
            repository: None,
            _watcher: watcher,
        });
    }

    #[test]
    fn a_users_operation_stops_a_background_one_and_takes_over() {
        let state = Arc::new(WindowState::default());
        tauri::async_runtime::block_on(async {
            let background = claim(&state, true).await.unwrap().unwrap();
            // Another background operation gives way instead of waiting.
            assert!(claim(&state, true).await.unwrap().is_none());
            // The background one ends once it sees it was cancelled.
            let running = state.clone();
            let watcher = std::thread::spawn(move || {
                while !background.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                *running.operation.lock().unwrap() = None;
            });
            let mine = claim(&state, false).await.unwrap().unwrap();
            watcher.join().unwrap();
            assert!(!mine.load(Ordering::Relaxed));
            // A user's operation is not stopped for another one.
            assert!(claim(&state, false).await.is_err());
        });
    }

    #[test]
    fn files_from_the_finder_go_to_a_window_that_can_show_them() {
        let session = Session::default();
        let request = |root: &str| OpenRequest {
            root: root.into(),
            file: Some("a.txt".into()),
        };
        // The app starts for a file: the first window opens it instead of the last project.
        assert!(session.hold(true));
        assert_eq!(
            session.waiting(&request("/one")).as_deref(),
            Some(MAIN_WINDOW)
        );
        // A file of another project at the same time needs a window of its own.
        assert_eq!(session.waiting(&request("/two")), None);
        let main = session.window(MAIN_WINDOW).unwrap();
        assert_eq!(main.pending.lock().unwrap().open.as_deref(), Some("/one"));
        assert_eq!(session.empty(None), None);

        // Once its page has started, an empty window takes files; the focused one first.
        main.pending.lock().unwrap().started = true;
        session
            .window("window-1")
            .unwrap()
            .pending
            .lock()
            .unwrap()
            .started = true;
        assert_eq!(session.waiting(&request("/one")), None);
        assert_eq!(
            session.empty(Some("window-1".into())).as_deref(),
            Some("window-1")
        );
        let folder = tempfile::tempdir().unwrap();
        open(&session, "window-1", folder.path());
        assert_eq!(
            session.empty(Some("window-1".into())).as_deref(),
            Some(MAIN_WINDOW)
        );
    }

    #[test]
    fn the_app_started_for_a_file_shows_it_in_its_first_window_only() {
        let request = |root: &str| OpenRequest {
            root: root.into(),
            file: Some("app.js".into()),
        };
        let opened = (Some("/one".to_owned()), Some("app.js".to_owned()));
        let limit = Duration::from_secs(10);

        // macOS asks for the file before the app has finished launching, so before its first
        // window exists, and the file's project is found later. It goes to that window all the
        // same, not to a window of its own.
        let session = Session::default();
        assert!(session.hold(true));
        assert_eq!(
            session.place(&request("/one"), None),
            Place::Starting(MAIN_WINDOW.into())
        );
        session.release();
        let main = session.window(MAIN_WINDOW).unwrap();
        assert_eq!(main.start(limit).unwrap(), opened);

        // Finding the project waits for the login shell's PATH, so the page may start first:
        // it waits for the file instead of reopening the last project.
        let session = Session::default();
        assert!(session.hold(true));
        let main = session.window(MAIN_WINDOW).unwrap();
        let page = std::thread::spawn(move || main.start(limit).unwrap());
        std::thread::sleep(Duration::from_millis(100));
        assert!(!page.is_finished());
        assert_eq!(
            session.place(&request("/one"), None),
            Place::Starting(MAIN_WINDOW.into())
        );
        session.release();
        assert_eq!(page.join().unwrap(), opened);

        // Once the page has started, files are not held for it: they go to it while it has no
        // project, then to the window that has theirs open, or else to a new window.
        assert!(!session.hold(true));
        assert_eq!(
            session.place(&request("/two"), Some(MAIN_WINDOW.into())),
            Place::Send(MAIN_WINDOW.into())
        );
        let folder = tempfile::tempdir().unwrap();
        open(&session, MAIN_WINDOW, folder.path());
        assert_eq!(
            session.place(&request(&folder.path().to_string_lossy()), None),
            Place::Send(MAIN_WINDOW.into())
        );
        assert_eq!(session.place(&request("/two"), None), Place::New);

        // A file that can't be opened lets the first window go on to the last project.
        let session = Session::default();
        assert!(session.hold(true));
        session.release();
        let main = session.window(MAIN_WINDOW).unwrap();
        assert_eq!(main.start(limit).unwrap(), (None, None));

        // A first window that was closed is not held: the app has others.
        let session = Session::default();
        assert!(!session.hold(false));
        assert_eq!(session.place(&request("/one"), None), Place::New);
    }

    #[test]
    fn each_window_keeps_its_own_project() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let session = Session::default();
        open(&session, "main", first.path());
        open(&session, "window-1", second.path());

        assert!(session.current("main", &text(first.path())).is_ok());
        assert!(session.current("main", &text(second.path())).is_err());
        assert!(session.current("window-1", &text(second.path())).is_ok());
        // A project open in one window is found from the others, not from itself.
        assert_eq!(
            session.showing(first.path(), "window-1").as_deref(),
            Some("main")
        );
        assert_eq!(session.showing(first.path(), "main"), None);

        session.forget("main");
        assert_eq!(session.showing(first.path(), ""), None);
        assert!(session.current("main", &text(first.path())).is_err());
        assert!(session.current("window-1", &text(second.path())).is_ok());
    }
}
