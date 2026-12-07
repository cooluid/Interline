//! Updates: the app checks its release feed now and then, downloads and installs a newer
//! version in the background, and runs it once the user restarts.
//!
//! Every window shows the same status, so it lives here, and each change goes to all of them
//! as `update-status`. Restarting closes the windows the way quitting does, so unsaved files
//! are asked about first; a window that stays open cancels the restart.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_updater::UpdaterExt;

/// Windows each ask for a background check, so checks closer together than this are skipped.
const PERIOD: Duration = Duration::from_secs(6 * 60 * 60);
/// How long a check or a download may stall before it fails.
const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Status {
    /// Not checked yet.
    #[default]
    Idle,
    /// A development build, which is never replaced by a release.
    Unsupported,
    Checking,
    /// The last check found nothing newer, at this time (ms since 1970).
    UpToDate {
        checked_at: u64,
    },
    Downloading {
        version: String,
        received: u64,
        total: Option<u64>,
    },
    /// The new version is installed and runs after a restart.
    Ready {
        version: String,
    },
    Failed {
        message: String,
    },
}

#[derive(Default)]
pub struct Updates {
    status: Mutex<Status>,
    /// When the last check started, to space out the background ones.
    last_check: Mutex<Option<Instant>>,
    /// Set while the windows close for a restart.
    restart: AtomicBool,
}

impl Updates {
    fn status(&self) -> Status {
        self.status.lock().map(|s| s.clone()).unwrap_or_default()
    }

    /// Whether the app should start again once its last window has closed.
    pub fn restarting(&self) -> bool {
        self.restart.load(Ordering::Relaxed)
    }

    /// Claims the right to check: false when a check or download is under way, an update is
    /// waiting for a restart, or (for a background check) the last one was too recent.
    fn claim(&self, manual: bool, now: Instant) -> bool {
        let (Ok(status), Ok(mut last)) = (self.status.lock(), self.last_check.lock()) else {
            return false;
        };
        if matches!(
            *status,
            Status::Checking | Status::Downloading { .. } | Status::Ready { .. }
        ) {
            return false;
        }
        if !manual && last.is_some_and(|last| now.duration_since(last) < PERIOD) {
            return false;
        }
        *last = Some(now);
        true
    }
}

fn set<R: Runtime>(app: &AppHandle<R>, status: Status) {
    if let Ok(mut current) = app.state::<Updates>().status.lock() {
        if *current == status {
            return;
        }
        *current = status.clone();
    }
    let _ = app.emit("update-status", status);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

/// Whole percent, so a download sends about a hundred progress events rather than thousands.
fn progress_step(received: u64, total: Option<u64>) -> u64 {
    match total {
        Some(total) if total > 0 => received * 100 / total,
        // Without a size, every 512 KB.
        _ => received / (512 * 1024),
    }
}

async fn check_and_install<R: Runtime>(app: AppHandle<R>) {
    set(&app, Status::Checking);
    let updater = match app.updater_builder().timeout(TIMEOUT).build() {
        Ok(updater) => updater,
        Err(e) => return set(&app, failed_check(e)),
    };
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => {
            return set(
                &app,
                Status::UpToDate {
                    checked_at: now_ms(),
                },
            )
        }
        Err(e) => return set(&app, failed_check(e)),
    };
    let version = update.version.clone();
    set(
        &app,
        Status::Downloading {
            version: version.clone(),
            received: 0,
            total: None,
        },
    );
    let mut received = 0u64;
    let mut step = 0;
    let result = update
        .download_and_install(
            |chunk, total| {
                received += chunk as u64;
                let next = progress_step(received, total);
                if next != step {
                    step = next;
                    set(
                        &app,
                        Status::Downloading {
                            version: version.clone(),
                            received,
                            total,
                        },
                    );
                }
            },
            || {},
        )
        .await;
    set(
        &app,
        match result {
            Ok(()) => Status::Ready { version },
            Err(e) => Status::Failed {
                message: tr!(
                    format!("无法安装 {version}：{e}"),
                    format!("Couldn't install version {version}: {e}")
                ),
            },
        },
    );
}

fn failed_check(e: tauri_plugin_updater::Error) -> Status {
    Status::Failed {
        message: tr!(
            format!("无法检查更新：{e}"),
            format!("Couldn't check for updates: {e}")
        ),
    }
}

#[tauri::command]
pub fn update_status(state: State<'_, Updates>) -> Status {
    if cfg!(debug_assertions) {
        return Status::Unsupported;
    }
    state.status()
}

/// Starts a check, and a download if it finds a newer version, unless one is due to run
/// later anyway. `manual` is the user asking, which a recent check does not hold up.
/// Progress arrives as `update-status`.
#[tauri::command]
pub fn check_for_updates(manual: bool, app: AppHandle, state: State<'_, Updates>) {
    if cfg!(debug_assertions) || !state.claim(manual, Instant::now()) {
        return;
    }
    tauri::async_runtime::spawn(check_and_install(app));
}

/// Closes every window, asking about unsaved files as quitting does, and starts the new
/// version once the last one has closed.
#[tauri::command]
pub fn restart_to_update(app: AppHandle, state: State<'_, Updates>) -> Result<(), String> {
    if !matches!(state.status(), Status::Ready { .. }) {
        return Err(tr!("没有待安装的更新", "There is no update to install").into());
    }
    state.restart.store(true, Ordering::Relaxed);
    let windows = app.webview_windows();
    if windows.is_empty() {
        app.restart();
    }
    for window in windows.values() {
        let _ = window.close();
    }
    Ok(())
}

/// A window stayed open, for an unsaved file or a Git operation: the app keeps running, and
/// quitting later is a plain quit again.
#[tauri::command]
pub fn cancel_restart(state: State<'_, Updates>) {
    state.restart.store(false, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_checks_are_spaced_out_and_never_overlap() {
        let updates = Updates::default();
        let start = Instant::now();
        assert!(updates.claim(false, start));
        // Another window asking soon after is skipped; the user asking is not.
        assert!(!updates.claim(false, start + Duration::from_secs(60)));
        assert!(updates.claim(true, start + Duration::from_secs(60)));
        assert!(updates.claim(false, start + PERIOD + Duration::from_secs(60)));

        // Nothing starts while a check or download runs, or while an update waits.
        for busy in [
            Status::Checking,
            Status::Downloading {
                version: "1.0.0".into(),
                received: 0,
                total: None,
            },
            Status::Ready {
                version: "1.0.0".into(),
            },
        ] {
            *updates.status.lock().unwrap() = busy;
            assert!(!updates.claim(true, start + PERIOD * 3));
        }
        // A failed check can be tried again at once.
        *updates.status.lock().unwrap() = Status::Failed {
            message: String::new(),
        };
        assert!(updates.claim(true, start + PERIOD * 3));
    }

    #[test]
    fn progress_moves_in_whole_percents() {
        assert_eq!(progress_step(0, Some(1000)), 0);
        assert_eq!(progress_step(9, Some(1000)), 0);
        assert_eq!(progress_step(10, Some(1000)), 1);
        assert_eq!(progress_step(1000, Some(1000)), 100);
        assert_eq!(progress_step(600 * 1024, None), 1);
        assert_eq!(progress_step(10, Some(0)), 0);
    }

    #[test]
    fn status_reads_as_the_interface_expects() {
        let json = |status: Status| serde_json::to_value(status).unwrap();
        assert_eq!(json(Status::Idle), serde_json::json!({ "state": "idle" }));
        assert_eq!(
            json(Status::UpToDate { checked_at: 5 }),
            serde_json::json!({ "state": "upToDate", "checkedAt": 5 })
        );
        assert_eq!(
            json(Status::Downloading {
                version: "1.2.0".into(),
                received: 3,
                total: Some(9)
            }),
            serde_json::json!({
                "state": "downloading",
                "version": "1.2.0",
                "received": 3,
                "total": 9
            })
        );
    }
}
