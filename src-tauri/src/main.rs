#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod model;
mod repository;
mod search_path;
mod text;
mod watch;
mod workspace;

use repository::Repo;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, RunEvent, State};

const BROKEN_STATE: &str = "内部状态异常，请重新打开项目";

struct OpenProject {
    root: PathBuf,
    git: bool,
    _watcher: watch::ProjectWatcher,
}

#[derive(Default)]
struct Session {
    project: Mutex<Option<OpenProject>>,
    /// Cancellation flag of the Git operation in progress; at most one runs at a time.
    operation: Mutex<Option<Arc<AtomicBool>>>,
}

impl Session {
    fn current(&self, root: &str) -> Result<(PathBuf, bool), String> {
        let guard = self.project.lock().map_err(|_| BROKEN_STATE)?;
        let project = guard
            .as_ref()
            .filter(|p| p.root == Path::new(root))
            .ok_or("项目已切换")?;
        Ok((project.root.clone(), project.git))
    }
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
        .map_err(|e| format!("后台任务失败：{e}"))?
}

/// Runs a user-started Git operation that `cancel_operation` can stop.
async fn operation<T: Send + 'static>(
    state: &Session,
    root: &str,
    job: impl FnOnce(&Repo) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (dir, git) = state.current(root)?;
    if !git {
        return Err("这个文件夹不是 Git 仓库".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut running = state.operation.lock().map_err(|_| BROKEN_STATE)?;
        if running.is_some() {
            return Err("另一个 Git 操作还没有完成".into());
        }
        *running = Some(cancel.clone());
    }
    let result = blocking(move || job(&Repo::new(&dir, &cancel))).await;
    if let Ok(mut running) = state.operation.lock() {
        *running = None;
    }
    result
}

#[tauri::command]
async fn open_project(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, Session>,
) -> Result<Opened, String> {
    let (project, watcher) = blocking(move || {
        let project = workspace::project(&path)?;
        let root = project.root.clone();
        let watcher = watch::ProjectWatcher::start(
            project.root.clone(),
            cfg!(target_os = "linux"),
            move || {
                let _ = app.emit("workspace-changed", &root);
            },
        )?;
        Ok((project, watcher))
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
    *state.project.lock().map_err(|_| BROKEN_STATE)? = Some(OpenProject {
        root,
        git: project.git,
        _watcher: watcher,
    });
    Ok(opened)
}

#[tauri::command]
async fn read_changes(
    root: String,
    state: State<'_, Session>,
) -> Result<workspace::Snapshot, String> {
    let (path, git) = state.current(&root)?;
    blocking(move || workspace::snapshot(&path, git)).await
}

#[tauri::command]
async fn list_files(
    root: String,
    state: State<'_, Session>,
) -> Result<workspace::FileListing, String> {
    let (path, git) = state.current(&root)?;
    blocking(move || workspace::files(&path, git)).await
}

#[tauri::command]
async fn read_document(
    root: String,
    path: String,
    base_path: Option<String>,
    encoding: Option<String>,
    state: State<'_, Session>,
) -> Result<workspace::Document, String> {
    let (dir, _) = state.current(&root)?;
    blocking(move || workspace::document(&dir, &path, base_path.as_deref(), encoding.as_deref()))
        .await
}

#[tauri::command]
async fn save_document(
    root: String,
    path: String,
    before: String,
    after: String,
    stored: workspace::Stored,
    save_as: Option<workspace::Stored>,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(&root)?;
    blocking(move || workspace::save(&dir, &path, &before, &after, &stored, save_as.as_ref())).await
}

/// Returns a warning when the commit was made but something after it failed.
#[tauri::command]
async fn commit_changes(
    root: String,
    paths: Vec<String>,
    message: String,
    state: State<'_, Session>,
) -> Result<Option<String>, String> {
    operation(&state, &root, move |repo| {
        repository::commit(repo, &paths, &message)
    })
    .await
}

#[tauri::command]
async fn push_branch(root: String, state: State<'_, Session>) -> Result<(), String> {
    operation(&state, &root, repository::push).await
}

#[tauri::command]
async fn pull_branch(root: String, state: State<'_, Session>) -> Result<(), String> {
    operation(&state, &root, repository::pull).await
}

#[tauri::command]
async fn discard_change(
    root: String,
    path: String,
    state: State<'_, Session>,
) -> Result<(), String> {
    operation(&state, &root, move |repo| {
        repository::discard(repo, &path, &repository::move_to_trash)
    })
    .await
}

#[tauri::command]
fn cancel_operation(state: State<'_, Session>) -> Result<(), String> {
    if let Some(cancel) = state.operation.lock().map_err(|_| BROKEN_STATE)?.as_ref() {
        cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

fn main() {
    search_path::prepare();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
                let menu = Menu::default(app.handle())?;
                if let Some(app_menu) = menu
                    .items()?
                    .first()
                    .and_then(|item| item.as_submenu())
                    .cloned()
                {
                    let settings =
                        MenuItem::with_id(app, "model-settings", "设置…", true, Some("Cmd+,"))?;
                    app_menu.insert(&settings, 2)?;
                    app_menu.insert(&PredefinedMenuItem::separator(app)?, 3)?;
                }
                app.set_menu(menu)?;
            }
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "model-settings" {
                let _ = app.emit("open-settings", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_project,
            read_changes,
            list_files,
            read_document,
            save_document,
            commit_changes,
            push_branch,
            pull_branch,
            discard_change,
            cancel_operation,
            model::get_model_settings,
            model::save_model_settings,
            model::clear_model_settings,
            model::generate_commit_message
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 Interline")
        .run(|app, event| {
            if let RunEvent::ExitRequested { api, .. } = event {
                if let Some(window) = app.get_webview_window("main") {
                    // Route Quit through the same unsaved-document prompt as closing the window.
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
        });
}
