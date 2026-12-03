#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[macro_use]
mod i18n;
mod links;
#[cfg(target_os = "macos")]
mod menu;
mod model;
mod repository;
mod search_path;
mod text;
mod watch;
mod workspace;

use repository::Repo;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
};

/// The id of the menu item that opens the settings.
const SETTINGS_MENU: &str = "settings";
/// The id of the menu item that opens another window.
const NEW_WINDOW_MENU: &str = "new-window";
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
#[derive(Default)]
struct WindowState {
    project: Mutex<Option<OpenProject>>,
    /// Cancellation flag of the Git operation in progress; at most one runs at a time.
    operation: Mutex<Option<Arc<AtomicBool>>>,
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

/// Runs a user-started Git operation that `cancel_operation` can stop.
async fn operation<T: Send + 'static>(
    window: &tauri::Window,
    state: &Session,
    root: &str,
    job: impl FnOnce(&Repo) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let state = state.window(window.label())?;
    let (dir, git) = state.current(root)?;
    if !git {
        return Err(tr!(
            "这个文件夹不是 Git 仓库",
            "This folder is not a Git repository"
        )
        .into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut running = state.operation.lock().map_err(|_| broken_state())?;
        if running.is_some() {
            return Err(tr!(
                "另一个 Git 操作还没有完成",
                "Another Git operation is still running"
            )
            .into());
        }
        *running = Some(cancel.clone());
    }
    let result = blocking(move || job(&Repo::new(&dir, &cancel))).await;
    if let Ok(mut running) = state.operation.lock() {
        *running = None;
    }
    result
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
    let watcher = blocking(move || {
        watch::ProjectWatcher::start(watched.clone(), cfg!(target_os = "linux"), move || {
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
    window: tauri::Window,
    state: State<'_, Session>,
) -> Result<workspace::Document, String> {
    let (dir, _) = state.current(window.label(), &root)?;
    blocking(move || workspace::document(&dir, &path, base_path.as_deref(), encoding.as_deref()))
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
    if let Some(cancel) = state.operation.lock().map_err(|_| broken_state())?.as_ref() {
        cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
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
        .manage(Session::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_menu(menu::build(app.handle())?)?;
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            SETTINGS_MENU => {
                // Settings are shared, but the window in front is the one that shows them.
                let window = focused_window(app)
                    .map(|window| window.label().to_owned())
                    .or_else(|| app.webview_windows().into_keys().next());
                if let Some(label) = window {
                    let target = EventTarget::webview_window(label.as_str());
                    let _ = app.emit_to(target, "open-settings", ());
                }
            }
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
            save_document,
            commit_changes,
            push_branch,
            pull_branch,
            discard_change,
            cancel_operation,
            system_locale,
            set_locale,
            model::get_model_settings,
            model::save_model_settings,
            model::clear_model_settings,
            model::generate_commit_message
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 Interline")
        .run(|app, event| {
            if let RunEvent::ExitRequested { api, .. } = event {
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
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(session: &Session, label: &str, root: &Path) {
        let watcher = watch::ProjectWatcher::start(root.to_path_buf(), true, || {}).unwrap();
        *session.window(label).unwrap().project.lock().unwrap() = Some(OpenProject {
            root: root.to_path_buf(),
            git: false,
            _watcher: watcher,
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
