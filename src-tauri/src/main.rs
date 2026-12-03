#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod watch;
mod workspace;

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager, RunEvent, State};

struct OpenProject {
    root: PathBuf,
    git: bool,
    _watcher: watch::ProjectWatcher,
}
#[derive(Default)]
struct Session(Mutex<Option<OpenProject>>);

impl Session {
    fn current(&self, root: &str) -> Result<(PathBuf, bool), String> {
        let guard = self.0.lock().map_err(|_| "内部状态异常，请重新打开项目")?;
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
    *state.0.lock().map_err(|_| "内部状态异常，请重新打开项目")? = Some(OpenProject {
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
async fn list_files(root: String, state: State<'_, Session>) -> Result<Vec<String>, String> {
    let (path, git) = state.current(&root)?;
    blocking(move || workspace::files(&path, git)).await
}

#[tauri::command]
async fn read_document(
    root: String,
    path: String,
    base_path: Option<String>,
    state: State<'_, Session>,
) -> Result<workspace::Document, String> {
    let (dir, _) = state.current(&root)?;
    blocking(move || workspace::document(&dir, &path, base_path.as_deref())).await
}

#[tauri::command]
async fn save_document(
    root: String,
    path: String,
    before: String,
    after: String,
    state: State<'_, Session>,
) -> Result<(), String> {
    let (dir, _) = state.current(&root)?;
    blocking(move || workspace::save(&dir, &path, &before, &after)).await
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .invoke_handler(tauri::generate_handler![
            open_project,
            read_changes,
            list_files,
            read_document,
            save_document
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
