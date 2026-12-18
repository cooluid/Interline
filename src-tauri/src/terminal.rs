//! One interactive PTY owned by the open project. The terminal consumes one
//! chunk at a time, so a fast command cannot fill the web view's event queue.
use crate::{blocking, broken_state, search_path, Session};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Response, State, Window};

pub type Slot = Arc<Mutex<Option<Terminal>>>;

pub struct Terminal {
    id: usize,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    reader: Arc<Mutex<Box<dyn Read + Send>>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
}

#[derive(Serialize)]
pub struct Started {
    id: usize,
    shell: String,
}

fn failed(error: impl std::fmt::Display) -> String {
    tr!(
        format!("终端操作失败：{error}"),
        format!("Terminal error: {error}")
    )
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl Terminal {
    fn start(mut command: CommandBuilder, root: &Path, size: PtySize) -> Result<Self, String> {
        static NEXT: AtomicUsize = AtomicUsize::new(1);
        let pair = native_pty_system().openpty(size).map_err(failed)?;
        let reader = pair.master.try_clone_reader().map_err(failed)?;
        let writer = pair.master.take_writer().map_err(failed)?;
        command.cwd(root);
        command.env("PWD", root);
        command.env("PATH", search_path::get());
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        command.env("TERM_PROGRAM", "Interline");
        let child = pair.slave.spawn_command(command).map_err(failed)?;
        Ok(Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            master: pair.master,
            child,
            reader: Arc::new(Mutex::new(reader)),
            writer: Arc::new(Mutex::new(writer)),
        })
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if let Ok(Some(_)) = self.child.try_wait() {
            return;
        }
        // A shell doing job control has given the terminal to a different group.
        #[cfg(unix)]
        if let Some(group) = self.master.process_group_leader() {
            if group > 1 && self.child.process_id() != Some(group as u32) {
                // SAFETY: tcgetpgrp on this PTY supplied the foreground process group.
                unsafe {
                    libc::kill(-group, libc::SIGHUP);
                }
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn slot(window: &Window, state: &Session, root: &str) -> Result<Slot, String> {
    state
        .window(window.label())?
        .with_project(root, |project| project.terminal.clone())
}

fn with_terminal<T>(slot: &Slot, id: usize, f: impl FnOnce(&Terminal) -> T) -> Result<T, String> {
    let guard = slot.lock().map_err(|_| broken_state())?;
    let active = guard
        .as_ref()
        .filter(|t| t.id == id)
        .ok_or(tr!("终端已关闭", "The terminal has closed"))?;
    Ok(f(active))
}

#[tauri::command]
pub async fn open_terminal(
    root: String,
    cols: u16,
    rows: u16,
    window: Window,
    state: State<'_, Session>,
) -> Result<Started, String> {
    let slot = slot(&window, &state, &root)?;
    blocking(move || {
        let cmd = CommandBuilder::new_default_prog();
        let shell = Path::new(&cmd.get_shell())
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let term = Terminal::start(cmd, Path::new(&root), size(cols, rows))?;
        let id = term.id;
        *slot.lock().map_err(|_| broken_state())? = Some(term);
        Ok(Started { id, shell })
    })
    .await
}

#[tauri::command]
pub async fn read_terminal(
    root: String,
    id: usize,
    window: Window,
    state: State<'_, Session>,
) -> Result<Response, String> {
    // A blocked read must not keep the shell alive when its window closes.
    let reader = with_terminal(&slot(&window, &state, &root)?, id, |t| t.reader.clone())?;
    blocking(move || {
        let mut bytes = vec![0; 32768];
        let n = reader
            .lock()
            .map_err(|_| broken_state())?
            .read(&mut bytes)
            .map_err(failed)?;
        bytes.truncate(n);
        Ok(Response::new(bytes))
    })
    .await
}

#[tauri::command]
pub async fn write_terminal(
    root: String,
    id: usize,
    data: String,
    window: Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let writer = with_terminal(&slot(&window, &state, &root)?, id, |t| t.writer.clone())?;
    blocking(move || {
        writer
            .lock()
            .map_err(|_| broken_state())?
            .write_all(data.as_bytes())
            .map_err(failed)
    })
    .await
}

#[tauri::command]
pub async fn resize_terminal(
    root: String,
    id: usize,
    cols: u16,
    rows: u16,
    window: Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    with_terminal(&slot(&window, &state, &root)?, id, |t| {
        t.master.resize(size(cols, rows))
    })?
    .map_err(failed)
}

#[tauri::command]
pub async fn close_terminal(
    root: String,
    id: usize,
    window: Window,
    state: State<'_, Session>,
) -> Result<(), String> {
    let slot = slot(&window, &state, &root)?;
    blocking(move || {
        let mut slot = slot.lock().map_err(|_| broken_state())?;
        if slot.as_ref().is_some_and(|t| t.id == id) {
            let old = slot.take();
            drop(slot);
            drop(old);
        }
        Ok(())
    })
    .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn interactive_shell_uses_project_directory_and_keeps_state() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::workspace::real_path(dir.path());
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.env("PS1", "ready> ");
        let term = Terminal::start(cmd, &root, size(80, 24)).unwrap();
        term.master.resize(size(100, 30)).unwrap();
        let reader = term.reader.clone();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let mut output = String::new();
            reader.lock().unwrap().read_to_string(&mut output).unwrap();
            sender.send(output).unwrap();
        });
        term.writer
            .lock()
            .unwrap()
            .write_all("stty size; pwd; value=行间\n".as_bytes())
            .unwrap();
        term.writer
            .lock()
            .unwrap()
            .write_all(b"echo test-$value; exit\n")
            .unwrap();
        let result = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(result.contains(root.to_str().unwrap()), "{result}");
        assert!(
            result.contains("30 100") && result.contains("test-行间"),
            "{result}"
        );
    }
}
