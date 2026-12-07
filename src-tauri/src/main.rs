#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[macro_use]
mod i18n;
mod branches;
mod history;
mod links;
#[cfg(target_os = "macos")]
mod menu;
mod model;
mod repository;
mod search_path;
mod text;
mod update;
mod watch;
mod workspace;

use repository::Repo;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
};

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
    root: PathBuf,
    git: bool,
    _watcher: watch::ProjectWatcher,
}

/// What one window has open. Each window works on its own project.
/// A Git operation in progress, and whether the app started it by itself.
struct Running {
    cancel: Arc<AtomicBool>,
    background: bool,
}

#[derive(Default)]
struct WindowState {
    project: Mutex<Option<OpenProject>>,
    /// The Git operation in progress; at most one runs at a time.
    operation: Mutex<Option<Running>>,
    /// The folder a window opened for a project shows first.
    pending: Mutex<Option<String>>,
}

impl WindowState {
    fn current(&self, root: &str) -> Result<(PathBuf, bool), String> {
        let guard = self.project.lock().map_err(|_| broken_state())?;
        let project = guard
            .as_ref()
            .filter(|p| p.root == Path::new(root))
            .ok_or(tr!("项目已切换", "Another project is open now"))?;
        Ok((project.root.clone(), project.git))
    }
}

/// Every open window's state, by window label.
#[derive(Default)]
struct Session {
    windows: Mutex<HashMap<String, Arc<WindowState>>>,
    opened_windows: AtomicUsize,
}

impl Session {
    fn window(&self, label: &str) -> Result<Arc<WindowState>, String> {
        let mut windows = self.windows.lock().map_err(|_| broken_state())?;
        Ok(windows.entry(label.to_owned()).or_default().clone())
    }

    fn current(&self, label: &str, root: &str) -> Result<(PathBuf, bool), String> {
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

    /// Drops a closed window's project, which stops watching its files.
    fn forget(&self, label: &str) {
        if let Ok(mut windows) = self.windows.lock() {
            windows.remove(label);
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
/// focused window. It starts on `path` when given, and empty otherwise.
fn open_window(app: &AppHandle, session: &Session, path: Option<String>) -> Result<(), String> {
    let number = session.opened_windows.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("window-{number}");
    *session
        .window(&label)?
        .pending
        .lock()
        .map_err(|_| broken_state())? = path;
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
    git: bool,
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
    tr!(
        "另一个 Git 操作还没有完成",
        "Another Git operation is still running"
    )
    .into()
}

/// How long a fetch the app started by itself may take before it gives up.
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

/// Runs a Git operation that `cancel_operation` can stop. Resolves to None when it was a
/// background one and something else was running.
async fn run_operation<T: Send + 'static>(
    window: &tauri::Window,
    state: &Session,
    root: &str,
    background: bool,
    job: impl FnOnce(&Repo) -> Result<T, String> + Send + 'static,
) -> Result<Option<T>, String> {
    let state = state.window(window.label())?;
    let (dir, git) = state.current(root)?;
    if !git {
        return Err(tr!(
            "这个文件夹不是 Git 仓库",
            "This folder is not a Git repository"
        )
        .into());
    }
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
    let result = blocking(move || job(&Repo::new(&dir, &cancel))).await;
    if let Ok(mut running) = state.operation.lock() {
        *running = None;
    }
    result.map(Some)
}

/// Runs a user-started Git operation that `cancel_operation` can stop.
async fn operation<T: Send + 'static>(
    window: &tauri::Window,
    state: &Session,
    root: &str,
    job: impl FnOnce(&Repo) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    run_operation(window, state, root, false, job)
        .await?
        .ok_or_else(another_running)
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
    let git = project.git;
    let watcher = blocking(move || {
        watch::ProjectWatcher::start(watched.clone(), cfg!(target_os = "linux"), git, move || {
            let target = EventTarget::webview_window(label.as_str());
            let _ = app.emit_to(target, "workspace-changed", &watched);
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
        git: project.git,
        warning: project.warning,
    };
    *state
        .window(window.label())?
        .project
        .lock()
        .map_err(|_| broken_state())? = Some(OpenProject {
        root,
        git: project.git,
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
}

#[tauri::command]
fn window_start(window: tauri::Window, state: State<'_, Session>) -> Result<WindowStart, String> {
    let open = state
        .window(window.label())?
        .pending
        .lock()
        .map_err(|_| broken_state())?
        .take();
    Ok(WindowStart {
        main: window.label() == MAIN_WINDOW,
        open,
    })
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
    open_window(&app, &state, path)
}

#[tauri::command]
async fn read_changes(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Snapshot, String> {
    let (path, git) = state.current(window.label(), &root)?;
    blocking(move || workspace::snapshot(&path, git)).await
}

#[tauri::command]
async fn list_files(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::FileListing, String> {
    let (path, git) = state.current(window.label(), &root)?;
    blocking(move || workspace::files(&path, git)).await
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
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || {
        workspace::document(
            &dir,
            &path,
            base_path.as_deref(),
            encoding.as_deref(),
            known.as_deref(),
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
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || workspace::images(&dir, &path, base_path.as_deref(), known.as_deref())).await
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

/// The project of the calling window, which must be a Git repository.
fn repository_of(window: &tauri::Window, state: &Session, root: &str) -> Result<PathBuf, String> {
    let (dir, git) = state.current(window.label(), root)?;
    if git {
        Ok(dir)
    } else {
        Err(tr!(
            "这个文件夹不是 Git 仓库",
            "This folder is not a Git repository"
        )
        .into())
    }
}

#[tauri::command]
async fn read_log(
    root: String,
    skip: usize,
    limit: usize,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<history::LogPage, String> {
    let dir = repository_of(&window, &state, &root)?;
    blocking(move || history::log(&dir, skip, limit.clamp(1, 500))).await
}

#[tauri::command]
async fn read_commit(
    root: String,
    hash: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<history::CommitDetails, String> {
    let dir = repository_of(&window, &state, &root)?;
    blocking(move || history::commit(&dir, &hash)).await
}

/// Where a file of a commit is, as the page names it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitPath {
    hash: String,
    path: String,
    old_path: Option<String>,
    parent: Option<String>,
}

impl CommitPath {
    fn version(&self) -> history::Version<'_> {
        history::Version {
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
    let dir = repository_of(&window, &state, &root)?;
    blocking(move || history::document(&dir, &file.version())).await
}

#[tauri::command]
async fn read_commit_images(
    root: String,
    file: CommitPath,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Images, String> {
    let dir = repository_of(&window, &state, &root)?;
    blocking(move || history::images(&dir, &file.version())).await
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
    operation(&window, &state, &root, move |repo| {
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
    operation(&window, &state, &root, repository::prune_worktrees).await
}

#[tauri::command]
async fn open_link(url: String) -> Result<(), String> {
    blocking(move || links::open(&url)).await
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

/// Returns a warning when the commit was made but something after it failed.
#[tauri::command]
async fn commit_changes(
    root: String,
    paths: Vec<String>,
    message: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<Option<String>, String> {
    operation(&window, &state, &root, move |repo| {
        repository::commit(repo, &paths, &message)
    })
    .await
}

#[tauri::command]
async fn push_branch(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, repository::push).await
}

#[tauri::command]
async fn fetch_remote(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, repository::fetch).await
}

/// A fetch the app starts by itself. Resolves to false when it did not run because another
/// Git operation was running.
#[tauri::command]
async fn fetch_in_background(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<bool, String> {
    Ok(run_operation(
        &window,
        &state,
        &root,
        true,
        repository::fetch_in_background,
    )
    .await?
    .is_some())
}

#[tauri::command]
async fn pull_branch(
    root: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, repository::pull).await
}

#[tauri::command]
async fn discard_change(
    root: String,
    path: String,
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&window, &state, &root, move |repo| {
        repository::discard(repo, &path, &repository::move_to_trash)
    })
    .await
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
                let _ = open_window(app, &app.state::<Session>(), None);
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
            window_start,
            new_window,
            read_changes,
            list_files,
            read_document,
            read_images,
            reveal_file,
            open_link,
            read_log,
            list_branches,
            switch_branch,
            prune_worktrees,
            read_commit,
            read_commit_document,
            read_commit_images,
            save_document,
            commit_changes,
            push_branch,
            pull_branch,
            fetch_remote,
            fetch_in_background,
            discard_change,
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
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(session: &Session, label: &str, root: &Path) {
        let watcher = watch::ProjectWatcher::start(root.to_path_buf(), true, false, || {}).unwrap();
        *session.window(label).unwrap().project.lock().unwrap() = Some(OpenProject {
            root: root.to_path_buf(),
            git: false,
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
