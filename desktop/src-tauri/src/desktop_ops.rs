//! Native OS integrations for OAKe Desktop:
//! - Persistent desktop preferences (`keep_in_tray`, `notifications_enabled`)
//! - Cross-platform Launch at Login (macOS LaunchAgent, Linux XDG autostart, Windows HKCU Run)
//! - Safe Reveal in Finder / File Explorer (canonical paths only, never URLs or shell strings)
//! - Calm argv-safe OS notifications
//! - Lightweight debounced filesystem watcher (stat-only, zero external crate dependencies)
//! - Pending file-association open paths queue

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopPrefs {
    #[serde(default = "default_true")]
    pub keep_in_tray: bool,
    #[serde(default = "default_true")]
    pub notifications_enabled: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            keep_in_tray: true,
            notifications_enabled: true,
        }
    }
}

fn prefs_path() -> Result<PathBuf, String> {
    Ok(oake_core::get_oake_home_dir()?.join("desktop-prefs.json"))
}

pub fn load_desktop_prefs() -> DesktopPrefs {
    let Ok(path) = prefs_path() else {
        return DesktopPrefs::default();
    };
    fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice::<DesktopPrefs>(&b).ok())
        .unwrap_or_default()
}

pub fn save_desktop_prefs(prefs: &DesktopPrefs) -> Result<(), String> {
    let path = prefs_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(prefs).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("Failed to write preferences: {}", e))?;
    fs::rename(&tmp, &path).map_err(|e| format!("Failed to save preferences: {}", e))?;
    Ok(())
}

// ============================================================================
// Launch at login (cross-platform)
// ============================================================================

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or("Could not determine home directory.")?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join("cc.madaralabs.oake.plist"))
}

#[cfg(target_os = "macos")]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_desktop_entry_path() -> Result<PathBuf, String> {
    let config = dirs::config_dir().ok_or("Could not determine config directory.")?;
    Ok(config.join("autostart").join("oake-desktop.desktop"))
}

pub fn is_autostart_enabled() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(macos_plist_path()?.is_file())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Ok(linux_desktop_entry_path()?.is_file())
    }
    #[cfg(target_os = "windows")]
    {
        let out = std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "OAKeDesktop",
            ])
            .output()
            .map_err(|e| format!("Could not query Windows startup settings: {}", e))?;
        Ok(out.status.success())
    }
}

pub fn set_autostart_enabled(enabled: bool) -> Result<bool, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Could not locate application binary: {}", e))?;
    let exe_str = exe.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    {
        let plist = macos_plist_path()?;
        if !enabled {
            if plist.exists() {
                fs::remove_file(&plist)
                    .map_err(|e| format!("Could not remove LaunchAgent: {}", e))?;
            }
            return Ok(false);
        }
        if let Some(parent) = plist.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let content = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>cc.madaralabs.oake</string>
  <key>ProgramArguments</key>
  <array>
    <string>{}</string>
    <string>--background</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#,
            xml_escape(&exe_str)
        );
        fs::write(&plist, content.as_bytes())
            .map_err(|e| format!("Could not write LaunchAgent: {}", e))?;
        Ok(true)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let entry = linux_desktop_entry_path()?;
        if !enabled {
            if entry.exists() {
                fs::remove_file(&entry)
                    .map_err(|e| format!("Could not remove autostart entry: {}", e))?;
            }
            return Ok(false);
        }
        if let Some(parent) = entry.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let escaped = exe_str.replace('"', "\\\"");
        let content = format!(
            "[Desktop Entry]\nType=Application\nName=OAKe Desktop\nComment=Local-first cryptographic provenance\nExec=\"{}\" --background\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
            escaped
        );
        fs::write(&entry, content.as_bytes())
            .map_err(|e| format!("Could not write autostart entry: {}", e))?;
        Ok(true)
    }

    #[cfg(target_os = "windows")]
    {
        if !enabled {
            let _ = std::process::Command::new("reg")
                .args([
                    "delete",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                    "/v",
                    "OAKeDesktop",
                    "/f",
                ])
                .output();
            return Ok(false);
        }
        let value = format!("\"{}\" --background", exe_str);
        let out = std::process::Command::new("reg")
            .args([
                "add",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "OAKeDesktop",
                "/t",
                "REG_SZ",
                "/d",
                &value,
                "/f",
            ])
            .output()
            .map_err(|e| format!("Could not update Windows startup settings: {}", e))?;
        if !out.status.success() {
            return Err("Windows refused to update startup settings.".to_string());
        }
        Ok(true)
    }
}

// ============================================================================
// Reveal in Finder / File Explorer
// ============================================================================

fn expand_tilde(path: &str) -> PathBuf {
    let trimmed = path.trim();
    if trimmed == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(trimmed));
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Safely reveals an existing local file or folder in the native file manager.
/// Refuses non-existent paths and never invokes a shell.
pub fn reveal_path(raw_path: &str) -> Result<(), String> {
    let expanded = expand_tilde(raw_path);
    if !expanded.exists() {
        return Err("That file or folder could not be found.".to_string());
    }
    let canon = fs::canonicalize(&expanded)
        .map_err(|e| format!("Could not locate that path: {}", e))?;
    let is_dir = canon.is_dir();

    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if !is_dir {
            cmd.arg("-R");
        }
        cmd.arg(&canon)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open Finder: {}", e))
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if is_dir {
            cmd.arg(&canon);
        } else {
            cmd.arg(format!("/select,{}", canon.to_string_lossy()));
        }
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open File Explorer: {}", e))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if is_dir {
            canon.as_path()
        } else {
            canon.parent().unwrap_or(canon.as_path())
        };
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open the file manager: {}", e))
    }
}

// ============================================================================
// Calm OS notifications (safe argv-only dispatch)
// ============================================================================

fn clean_notif_text(s: &str, max_len: usize) -> String {
    oake_core::one_line(s).chars().take(max_len).collect()
}

pub fn send_notification(title: &str, body: &str) -> Result<bool, String> {
    let prefs = load_desktop_prefs();
    if !prefs.notifications_enabled {
        return Ok(false);
    }
    let title = clean_notif_text(title, 80);
    let body = clean_notif_text(body, 220);
    if title.is_empty() && body.is_empty() {
        return Ok(false);
    }

    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("osascript")
            .args([
                "-e",
                "on run argv",
                "-e",
                "display notification (item 2 of argv) with title (item 1 of argv)",
                "-e",
                "end run",
                "--",
                &title,
                &body,
            ])
            .spawn();
        Ok(true)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("notify-send")
            .args(["--app-name=OAKe", "--", &title, &body])
            .spawn();
        Ok(true)
    }

    #[cfg(target_os = "windows")]
    {
        // Best-effort silent no-op if toast notification helper isn't needed; UI toasts still appear.
        let _ = (title, body);
        Ok(false)
    }
}

// ============================================================================
// Pending file-association open queue
// ============================================================================

#[derive(Default)]
pub struct PendingOpenPaths {
    pub paths: Mutex<Vec<String>>,
}

impl PendingOpenPaths {
    pub fn push(&self, path: String) {
        if let Ok(mut guard) = self.paths.lock() {
            if !guard.contains(&path) {
                guard.push(path);
            }
        }
    }

    pub fn take_all(&self) -> Vec<String> {
        if let Ok(mut guard) = self.paths.lock() {
            std::mem::take(&mut *guard)
        } else {
            Vec::new()
        }
    }
}

pub fn collect_startup_open_paths() -> Vec<String> {
    let mut out = Vec::new();
    for arg in std::env::args().skip(1) {
        if arg.starts_with('-') {
            continue;
        }
        let p = PathBuf::from(&arg);
        if p.exists() {
            let lower = arg.to_ascii_lowercase();
            if lower.ends_with(".oake-replay")
                || lower.ends_with(".oake.zip")
                || lower.ends_with(".oake")
                || p.is_dir()
            {
                let resolved = fs::canonicalize(&p).unwrap_or(p);
                out.push(resolved.to_string_lossy().to_string());
            }
        }
    }
    out
}

// ============================================================================
// Lightweight debounced stat-only filesystem watcher
// ============================================================================

pub struct FolderWatcherState {
    watched: Arc<Mutex<Vec<String>>>,
}

impl FolderWatcherState {
    pub fn new(app: AppHandle) -> Self {
        let watched: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let watched_bg = Arc::clone(&watched);
        std::thread::spawn(move || watcher_loop(app, watched_bg));
        Self { watched }
    }

    pub fn set_paths(&self, paths: Vec<String>) {
        if let Ok(mut guard) = self.watched.lock() {
            *guard = paths;
        }
    }
}

fn quick_stat_signature(root: &Path) -> Option<u64> {
    if !root.is_dir() {
        return None;
    }
    // Fast FNV-1a 64-bit hash over (rel_path, size, mtime_nanos) skipping ignored dirs.
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
    };
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    let mut budget = 12_000usize;
    while let Some((dir, depth)) = stack.pop() {
        if depth > 24 || budget == 0 {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if budget == 0 {
                break;
            }
            budget -= 1;
            let name = entry.file_name().to_string_lossy().to_string();
            if oake_core::ignore::is_always_ignored_dir(&name)
                || oake_core::ignore::is_default_ignored_dir(&name)
                || oake_core::ignore::is_default_ignored_file(&name)
            {
                continue;
            }
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push((p, depth + 1));
            } else if meta.is_file() {
                let mtime_ns = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos() as u64)
                    .unwrap_or(0);
                mix(name.as_bytes());
                mix(&meta.len().to_le_bytes());
                mix(&mtime_ns.to_le_bytes());
            }
        }
    }
    Some(hash)
}

fn watcher_loop(app: AppHandle, watched: Arc<Mutex<Vec<String>>>) {
    let mut last_sig: HashMap<String, u64> = HashMap::new();
    let mut pending_dirty: HashMap<String, Instant> = HashMap::new();
    let debounce = Duration::from_millis(2500);

    loop {
        std::thread::sleep(Duration::from_secs(3));
        let paths: Vec<String> = match watched.lock() {
            Ok(g) => g.clone(),
            Err(_) => continue,
        };
        let active: HashSet<&str> = paths.iter().map(|s| s.as_str()).collect();
        last_sig.retain(|k, _| active.contains(k.as_str()));
        pending_dirty.retain(|k, _| active.contains(k.as_str()));

        let now = Instant::now();
        for p in &paths {
            let expanded = expand_tilde(p);
            let Some(sig) = quick_stat_signature(&expanded) else {
                continue;
            };
            match last_sig.get(p) {
                None => {
                    last_sig.insert(p.clone(), sig);
                }
                Some(&prev) if prev != sig => {
                    last_sig.insert(p.clone(), sig);
                    pending_dirty.insert(p.clone(), now);
                }
                _ => {
                    // Signature stabilized: if debounce window elapsed, notify frontend!
                    if let Some(&changed_at) = pending_dirty.get(p) {
                        if now.duration_since(changed_at) >= debounce {
                            pending_dirty.remove(p);
                            let _ = app.emit(
                                "oake://folder-changed",
                                serde_json::json!({ "path": p }),
                            );
                        }
                    }
                }
            }
        }
    }
}
