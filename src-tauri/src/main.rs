#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod workspace;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager, RunEvent, State};

struct OpenProject {
    root: PathBuf,
    git: bool,
    _watcher: RecommendedWatcher,
}
#[derive(Default)]
struct Session(Mutex<Option<OpenProject>>);

impl Session {
    fn current(&self, root: &str) -> Result<(PathBuf, bool), String> {
        let guard = self.0.lock().map_err(|e| e.to_string())?;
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
}

fn relevant(relative: &Path) -> bool {
    let mut parts = relative.components();
    if parts.next().is_some_and(|p| p.as_os_str() == ".git") {
        let remaining = parts.as_path();
        return remaining == Path::new("index")
            || remaining == Path::new("HEAD")
            || remaining.starts_with("refs");
    }
    !relative.components().any(|p| {
        matches!(
            p.as_os_str().to_str(),
            Some("node_modules" | "target" | ".svn")
        )
    })
}

#[tauri::command]
async fn open_project(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, Session>,
) -> Result<Opened, String> {
    let (root, git) = workspace::project(&path)?;
    let monitored = root.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }
            if event
                .paths
                .iter()
                .filter_map(|p| p.strip_prefix(&monitored).ok())
                .any(relevant)
            {
                let _ = app.emit("workspace-changed", &monitored);
            }
        }
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    let opened = Opened {
        root: root.to_string_lossy().into_owned(),
        name: root
            .file_name()
            .unwrap_or(root.as_os_str())
            .to_string_lossy()
            .into_owned(),
        git,
    };
    *state.0.lock().map_err(|e| e.to_string())? = Some(OpenProject {
        root,
        git,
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
    workspace::snapshot(&path, git)
}

#[tauri::command]
async fn list_files(root: String, state: State<'_, Session>) -> Result<Vec<String>, String> {
    let (path, git) = state.current(&root)?;
    workspace::files(&path, git)
}

#[tauri::command]
async fn read_document(
    root: String,
    path: String,
    base_path: Option<String>,
    state: State<'_, Session>,
) -> Result<workspace::Document, String> {
    let (dir, _) = state.current(&root)?;
    workspace::document(&dir, &path, base_path.as_deref())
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
    workspace::save(&dir, &path, &before, &after)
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
