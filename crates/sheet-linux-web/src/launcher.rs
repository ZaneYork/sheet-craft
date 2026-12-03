use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::state::{AppState, LaunchAction};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceLock {
    pub pid: u32,
    pub port: u16,
    pub token: String,
}

const CHROMIUM_CANDIDATES: &[&str] = &[
    "browser",           // 统信 UOS 默认浏览器
    "uos-browser",       // 统信浏览器备用命令名
    "qaxbrowser-safe",   // 奇安信可信浏览器（信创常见）
    "qaxbrowser",
    "360browser",        // 360 安全浏览器
    "chromium",
    "chromium-browser",
    "google-chrome-stable",
    "google-chrome",
    "microsoft-edge-stable",
    "microsoft-edge",
    "brave-browser",
    "vivaldi-stable",
    "vivaldi",
];

fn app_cache_root() -> PathBuf {
    let base = env::var("XDG_CACHE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var("HOME").ok().map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(env::temp_dir);
    base.join("cn.zaneyork.sheetcraft")
}

pub fn lock_file_path() -> PathBuf {
    app_cache_root().join("instance.lock")
}

fn persistent_profile_dir() -> PathBuf {
    app_cache_root().join("browser-profile")
}

/// If another SheetCraft instance is already running, forward the launch action to it and return true.
pub fn try_forward_to_existing(action: Option<&LaunchAction>) -> bool {
    let lock_path = lock_file_path();
    let Ok(raw) = fs::read_to_string(&lock_path) else {
        return false;
    };
    let Ok(lock) = serde_json::from_str::<InstanceLock>(&raw) else {
        let _ = fs::remove_file(&lock_path);
        return false;
    };

    let addr = format!("127.0.0.1:{}", lock.port);
    let Ok(mut stream) = TcpStream::connect_timeout(
        &addr.parse().unwrap(),
        Duration::from_millis(400),
    ) else {
        let _ = fs::remove_file(&lock_path);
        return false;
    };

    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

    let body = serde_json::to_string(&action).unwrap_or_else(|_| "null".to_string());
    let req = format!(
        "POST /api/launch-action HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-SheetCraft-Token: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        lock.port,
        lock.token,
        body.len(),
        body
    );

    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = [0u8; 64];
    if let Ok(n) = stream.read(&mut resp) {
        let head = String::from_utf8_lossy(&resp[..n]);
        if head.starts_with("HTTP/1.1 200") {
            return true;
        }
    }
    false
}

pub fn write_instance_lock(port: u16, token: &str) {
    let path = lock_file_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let lock = InstanceLock {
        pid: std::process::id(),
        port,
        token: token.to_string(),
    };
    if let Ok(json) = serde_json::to_string(&lock) {
        let _ = fs::write(&path, json);
    }
}

pub fn remove_instance_lock() {
    let _ = fs::remove_file(lock_file_path());
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let p = dir.join(bin);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub struct BrowserHandle {
    pub child: Option<Child>,
    pub started_at: Instant,
}

/// Pre-seed Chromium sentinel/preferences files and clear stale crash locks
/// so the browser skips first-run agreements, welcome dialogs, and keyring popups.
fn prepare_persistent_profile(profile_dir: &Path) {
    let default_dir = profile_dir.join("Default");
    let _ = fs::create_dir_all(&default_dir);

    let first_run = profile_dir.join("First Run");
    if !first_run.exists() {
        let _ = fs::write(&first_run, b"");
    }

    let prefs = default_dir.join("Preferences");
    if !prefs.exists() {
        let initial_prefs = r#"{"browser":{"has_seen_welcome_page":true,"check_default_browser":false},"distribution":{"skip_first_run_ui":true,"suppress_first_run_bubble":true,"do_not_create_desktop_shortcuts":true,"do_not_launch_chrome":true},"profile":{"exit_type":"Normal","exited_cleanly":true}}"#;
        let _ = fs::write(&prefs, initial_prefs);
    }

    // Safe to remove stale Singleton* files because single-instance lock already verified no active instance.
    for stale in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
        let _ = fs::remove_file(profile_dir.join(stale));
    }
}

/// Launch the UI in an isolated persistent Chromium `--app` window if available, else fall back to `xdg-open`.
pub fn launch_browser_window(url: &str) -> BrowserHandle {
    let started_at = Instant::now();
    let profile_dir = persistent_profile_dir();

    for candidate in CHROMIUM_CANDIDATES {
        if let Some(bin) = find_in_path(candidate) {
            prepare_persistent_profile(&profile_dir);

            let child = Command::new(&bin)
                .arg(format!("--user-data-dir={}", profile_dir.display()))
                .arg(format!("--app={url}"))
                .arg("--window-size=1240,800")
                .arg("--class=cn.zaneyork.sheetcraft")
                .arg("--new-window")
                .arg("--no-first-run")
                .arg("--no-default-browser-check")
                .arg("--disable-sync")
                .arg("--disable-session-crashed-bubble")
                .arg("--noerrdialogs")
                .arg("--password-store=basic")
                .arg("--disable-features=Translate,OptimizationHints")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();

            if let Ok(child) = child {
                return BrowserHandle {
                    child: Some(child),
                    started_at,
                };
            }
        }
    }

    // Fallback: open in system default browser (Linux xdg-open / macOS open)
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(not(target_os = "macos"))]
    let opener = "xdg-open";

    let _ = Command::new(opener)
        .arg(url)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

    BrowserHandle {
        child: None,
        started_at,
    }
}

/// Block until the user closes the app window or all SSE clients disconnect past the grace window.
pub fn run_lifecycle_watchdog(state: Arc<AppState>, mut browser: BrowserHandle) {
    let startup_grace = Duration::from_secs(30);
    let disconnect_grace = Duration::from_secs(4);
    let mut browser_exited_early = false;

    loop {
        if state.is_shutdown_requested() && !state.has_active_tasks() {
            break;
        }

        // Check Chromium --app child process exit
        if let Some(child) = browser.child.as_mut() {
            if let Ok(Some(_status)) = child.try_wait() {
                browser.child = None;
                let ran_duration = browser.started_at.elapsed();
                if ran_duration >= Duration::from_secs(2) {
                    // Genuine user window close: wait for any active table task, then exit promptly.
                    while state.has_active_tasks() {
                        std::thread::sleep(Duration::from_millis(200));
                    }
                    break;
                } else {
                    // Browser wrapper handed off to an existing instance; fall back to SSE watchdog.
                    browser_exited_early = true;
                }
            }
        }

        // SSE disconnect watchdog (active for xdg-open fallback or wrapper browsers)
        let using_sse_watchdog = browser.child.is_none() || browser_exited_early;
        if using_sse_watchdog && !state.has_active_tasks() {
            let clients = state
                .active_sse_clients
                .load(std::sync::atomic::Ordering::SeqCst);
            let ever_connected = state
                .ever_connected
                .load(std::sync::atomic::Ordering::SeqCst);

            if ever_connected && clients == 0 {
                let disconnected_for = state
                    .last_client_disconnect
                    .lock()
                    .ok()
                    .and_then(|g| g.map(|t| t.elapsed()))
                    .unwrap_or(Duration::ZERO);
                if disconnected_for >= disconnect_grace {
                    break;
                }
            } else if !ever_connected && browser.started_at.elapsed() >= startup_grace {
                // Browser never connected (e.g. failed to launch or closed before load).
                break;
            }
        }

        std::thread::sleep(Duration::from_millis(250));
    }

    remove_instance_lock();
    // Clean temporary uploads from this session if directory is empty or stale
    let _ = cleanup_temp_uploads();
}

fn cleanup_temp_uploads() -> std::io::Result<()> {
    let dir = env::temp_dir().join("sheetcraft-uploads");
    if !Path::new(&dir).is_dir() {
        return Ok(());
    }
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepares_persistent_browser_profile_and_clears_stale_locks() {
        let root = env::temp_dir().join(format!("sheetcraft-profile-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SingletonLock"), b"stale").unwrap();
        fs::write(root.join("SingletonSocket"), b"stale").unwrap();
        fs::write(root.join("SingletonCookie"), b"stale").unwrap();

        prepare_persistent_profile(&root);

        assert!(root.join("First Run").is_file());
        let prefs_raw = fs::read_to_string(root.join("Default").join("Preferences")).unwrap();
        let prefs: serde_json::Value = serde_json::from_str(&prefs_raw).unwrap();
        assert_eq!(prefs["browser"]["has_seen_welcome_page"], serde_json::json!(true));
        assert_eq!(prefs["profile"]["exit_type"], serde_json::json!("Normal"));
        assert!(!root.join("SingletonLock").exists());
        assert!(!root.join("SingletonSocket").exists());
        assert!(!root.join("SingletonCookie").exists());

        let _ = fs::remove_dir_all(&root);
    }
}
