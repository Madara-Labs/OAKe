mod desktop_ops;
mod updates;

use desktop_ops::{DesktopPrefs, FolderWatcherState, PendingOpenPaths};
use oake_core::snapshot::replay::{
    ReplayFileInspection, ReplayRehashResult, ReplaySessionInfo, ReplayStateDetail,
};
use oake_core::snapshot::storage::{
    FolderStorageInfo, PrunePreview, PruneResult, StorageOverview,
};
use oake_core::snapshot::{
    self, FolderIgnoreInfo, FolderPriorProofs, FolderSettings, ReplayExportResult,
    ReplayVerifyResult, RestoreResult, SnapshotAnchorResult, SnapshotChanges, SnapshotResult,
    SnapshotSummary, SyncResult,
};
use oake_core::succession::RotateKeyResult;
use oake_core::{
    AnchorBatchResult, BundleVerifyResult, IdentityInfo, PushSummary, WorkspaceScanResult,
    WorkspaceSummary,
};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent, State, WindowEvent};

/// Run blocking/network OAKe work on a dedicated OS thread outside the Tokio runtime
/// so `reqwest::blocking::Client` never collides with Tauri's async runtime.
async fn run_on_worker_thread<F, T>(work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let (tx, mut rx) = tauri::async_runtime::channel::<Result<T, String>>(1);
    std::thread::spawn(move || {
        let _ = tx.blocking_send(work());
    });
    rx.recv()
        .await
        .ok_or_else(|| "Worker thread cancelled".to_string())?
}

#[tauri::command]
async fn get_identity() -> Result<IdentityInfo, String> {
    run_on_worker_thread(oake_core::get_identity).await
}

#[tauri::command]
async fn export_key_backup(destination_file: String) -> Result<String, String> {
    run_on_worker_thread(move || oake_core::export_key_backup(destination_file)).await
}

#[tauri::command]
async fn rotate_key_desktop(
    successor_dir: String,
    create_if_missing: bool,
    offline: bool,
    publish: bool,
) -> Result<RotateKeyResult, String> {
    run_on_worker_thread(move || {
        oake_core::rotate_key_desktop(successor_dir, create_if_missing, offline, publish)
    })
    .await
}

#[tauri::command]
async fn list_workspaces() -> Result<Vec<WorkspaceSummary>, String> {
    run_on_worker_thread(oake_core::list_workspaces).await
}

#[tauri::command]
async fn add_workspace(path: String) -> Result<WorkspaceSummary, String> {
    run_on_worker_thread(move || oake_core::add_workspace(path)).await
}

#[tauri::command]
async fn remove_workspace(path: String) -> Result<(), String> {
    run_on_worker_thread(move || oake_core::remove_workspace(path)).await
}

#[tauri::command]
async fn relink_workspace(old_path: String, new_path: String) -> Result<WorkspaceSummary, String> {
    run_on_worker_thread(move || snapshot::relink_workspace(old_path, new_path)).await
}

#[tauri::command]
async fn scan_workspace(path: String) -> Result<WorkspaceScanResult, String> {
    run_on_worker_thread(move || oake_core::scan_workspace(path)).await
}

#[tauri::command]
async fn anchor_files(
    workspace_path: String,
    relative_paths: Vec<String>,
    canon_override: Option<String>,
    note: Option<String>,
    offline: bool,
) -> Result<AnchorBatchResult, String> {
    run_on_worker_thread(move || {
        oake_core::anchor_files(workspace_path, relative_paths, canon_override, note, offline)
    })
    .await
}

#[tauri::command]
async fn verify_bundle(
    bundle_path: String,
    original_file_path: Option<String>,
) -> Result<BundleVerifyResult, String> {
    run_on_worker_thread(move || oake_core::verify_bundle(bundle_path, original_file_path)).await
}

#[tauri::command]
async fn push_workspace(workspace_path: String, endpoint: String) -> Result<PushSummary, String> {
    run_on_worker_thread(move || oake_core::push_workspace(workspace_path, endpoint)).await
}

#[tauri::command]
async fn snapshot_workspace(path: String) -> Result<SnapshotResult, String> {
    run_on_worker_thread(move || snapshot::snapshot_workspace(path)).await
}

#[tauri::command]
async fn list_snapshots(path: String) -> Result<Vec<SnapshotSummary>, String> {
    run_on_worker_thread(move || snapshot::list_snapshots(path)).await
}

#[tauri::command]
async fn list_folder_files(path: String) -> Result<snapshot::FolderListing, String> {
    run_on_worker_thread(move || snapshot::list_folder_files(path)).await
}

#[tauri::command]
async fn snapshot_changes(path: String, snapshot_id: String) -> Result<SnapshotChanges, String> {
    run_on_worker_thread(move || snapshot::snapshot_changes(path, snapshot_id)).await
}

#[tauri::command]
async fn set_snapshot_meta(
    path: String,
    snapshot_id: String,
    note: Option<String>,
    pinned: Option<bool>,
) -> Result<SnapshotSummary, String> {
    run_on_worker_thread(move || snapshot::set_snapshot_meta(path, snapshot_id, note, pinned)).await
}

#[tauri::command]
async fn anchor_workspace(path: String, offline: bool) -> Result<SnapshotAnchorResult, String> {
    run_on_worker_thread(move || snapshot::anchor_workspace(path, offline)).await
}

#[tauri::command]
async fn restore_snapshot(
    path: String,
    snapshot_id: String,
    destination: String,
) -> Result<RestoreResult, String> {
    run_on_worker_thread(move || snapshot::restore_snapshot(path, snapshot_id, destination)).await
}

#[tauri::command]
async fn export_replay(
    path: String,
    from_snapshot_id: Option<String>,
    to_snapshot_id: Option<String>,
    destination_file: String,
) -> Result<ReplayExportResult, String> {
    run_on_worker_thread(move || {
        snapshot::export_replay(path, from_snapshot_id, to_snapshot_id, destination_file)
    })
    .await
}

#[tauri::command]
async fn export_proof_bundle(
    path: String,
    snapshot_id: String,
    destination_file: String,
) -> Result<String, String> {
    run_on_worker_thread(move || {
        snapshot::export_proof_bundle(path, snapshot_id, destination_file)
    })
    .await
}

#[tauri::command]
async fn export_proof_certificate(
    path: String,
    snapshot_id: String,
    destination_file: String,
) -> Result<String, String> {
    run_on_worker_thread(move || {
        snapshot::export_proof_certificate(path, snapshot_id, destination_file)
    })
    .await
}

#[tauri::command]
async fn verify_replay(replay_path: String) -> Result<ReplayVerifyResult, String> {
    run_on_worker_thread(move || snapshot::verify_replay(replay_path)).await
}

#[tauri::command]
async fn open_replay(source_kind: String, path: String) -> Result<ReplaySessionInfo, String> {
    run_on_worker_thread(move || snapshot::replay::open_replay(source_kind, path)).await
}

#[tauri::command]
async fn close_replay(session_id: String) -> Result<(), String> {
    run_on_worker_thread(move || snapshot::replay::close_replay(session_id)).await
}

#[tauri::command]
async fn replay_rehash(
    session_id: String,
    sequence: Option<u64>,
) -> Result<ReplayRehashResult, String> {
    run_on_worker_thread(move || snapshot::replay::replay_rehash(session_id, sequence)).await
}

#[tauri::command]
async fn replay_state(
    session_id: String,
    sequence: u64,
    compare_sequence: Option<u64>,
) -> Result<ReplayStateDetail, String> {
    run_on_worker_thread(move || {
        snapshot::replay::replay_state_compared(session_id, sequence, compare_sequence)
    })
    .await
}

#[tauri::command]
async fn replay_file_diff(
    session_id: String,
    sequence: u64,
    file_path: String,
    compare_sequence: Option<u64>,
) -> Result<ReplayFileInspection, String> {
    run_on_worker_thread(move || {
        snapshot::replay::replay_file_diff_compared(
            session_id,
            sequence,
            file_path,
            compare_sequence,
        )
    })
    .await
}

#[tauri::command]
async fn replay_restore(
    session_id: String,
    sequence: u64,
    destination: String,
) -> Result<RestoreResult, String> {
    run_on_worker_thread(move || snapshot::replay::replay_restore(session_id, sequence, destination))
        .await
}

#[tauri::command]
async fn replay_restore_file(
    session_id: String,
    sequence: u64,
    file_path: String,
    destination_file: String,
) -> Result<RestoreResult, String> {
    run_on_worker_thread(move || {
        snapshot::replay::replay_restore_file(session_id, sequence, file_path, destination_file)
    })
    .await
}

#[tauri::command]
async fn folder_settings(path: String) -> Result<FolderSettings, String> {
    run_on_worker_thread(move || snapshot::folder_settings(path)).await
}

#[tauri::command]
async fn set_folder_publish(path: String, publish: bool) -> Result<FolderSettings, String> {
    run_on_worker_thread(move || snapshot::set_folder_publish(path, publish)).await
}

#[tauri::command]
async fn set_folder_interval(path: String, hours: Option<u32>) -> Result<FolderSettings, String> {
    run_on_worker_thread(move || snapshot::set_folder_interval(path, hours)).await
}

#[tauri::command]
async fn get_folder_ignore_rules(path: String) -> Result<FolderIgnoreInfo, String> {
    run_on_worker_thread(move || snapshot::get_folder_ignore_rules(path)).await
}

#[tauri::command]
async fn save_folder_ignore_rules(
    path: String,
    oakeignore_content: String,
    respect_gitignore: bool,
) -> Result<FolderIgnoreInfo, String> {
    run_on_worker_thread(move || {
        snapshot::save_folder_ignore_rules(path, oakeignore_content, respect_gitignore)
    })
    .await
}

#[tauri::command]
async fn inspect_folder_proofs(path: String) -> Result<FolderPriorProofs, String> {
    run_on_worker_thread(move || snapshot::inspect_folder_proofs(path)).await
}

#[tauri::command]
async fn sync_proofs(path: String, offline: bool) -> Result<SyncResult, String> {
    run_on_worker_thread(move || snapshot::sync_proofs(path, offline)).await
}

// ----- Storage footprint, lossless compaction, and safe pruning -------------

#[tauri::command]
async fn folder_storage_info(path: String) -> Result<FolderStorageInfo, String> {
    run_on_worker_thread(move || snapshot::storage::folder_storage_info(path)).await
}

#[tauri::command]
async fn all_storage_info() -> Result<StorageOverview, String> {
    run_on_worker_thread(snapshot::storage::all_storage_info).await
}

#[tauri::command]
async fn preview_prune_storage(path: String, policy: String) -> Result<PrunePreview, String> {
    run_on_worker_thread(move || snapshot::storage::preview_prune_storage(path, policy)).await
}

#[tauri::command]
async fn compact_folder_storage(path: String) -> Result<PruneResult, String> {
    run_on_worker_thread(move || snapshot::storage::compact_folder_storage(path)).await
}

#[tauri::command]
async fn prune_folder_storage(path: String, policy: String) -> Result<PruneResult, String> {
    run_on_worker_thread(move || snapshot::storage::prune_folder_storage(path, policy)).await
}

// ----- Native desktop OS commands -------------------------------------------

#[tauri::command]
async fn reveal_in_file_manager(path: String) -> Result<(), String> {
    run_on_worker_thread(move || desktop_ops::reveal_path(&path)).await
}

#[tauri::command]
async fn get_desktop_prefs() -> Result<DesktopPrefs, String> {
    run_on_worker_thread(|| Ok(desktop_ops::load_desktop_prefs())).await
}

#[tauri::command]
async fn set_desktop_prefs(
    keep_in_tray: Option<bool>,
    notifications_enabled: Option<bool>,
) -> Result<DesktopPrefs, String> {
    run_on_worker_thread(move || {
        let mut prefs = desktop_ops::load_desktop_prefs();
        if let Some(v) = keep_in_tray {
            prefs.keep_in_tray = v;
        }
        if let Some(v) = notifications_enabled {
            prefs.notifications_enabled = v;
        }
        desktop_ops::save_desktop_prefs(&prefs)?;
        Ok(prefs)
    })
    .await
}

#[tauri::command]
async fn get_autostart() -> Result<bool, String> {
    run_on_worker_thread(desktop_ops::is_autostart_enabled).await
}

#[tauri::command]
async fn set_autostart(enabled: bool) -> Result<bool, String> {
    run_on_worker_thread(move || desktop_ops::set_autostart_enabled(enabled)).await
}

#[tauri::command]
async fn send_desktop_notification(title: String, body: String) -> Result<bool, String> {
    run_on_worker_thread(move || desktop_ops::send_notification(&title, &body)).await
}

#[tauri::command]
fn sync_watched_folders(paths: Vec<String>, watcher: State<'_, FolderWatcherState>) {
    watcher.set_paths(paths);
}

#[tauri::command]
fn get_pending_open_paths(pending: State<'_, PendingOpenPaths>) -> Vec<String> {
    pending.take_all()
}

#[tauri::command]
fn set_tray_status(app: tauri::AppHandle, tooltip: String) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let clean = oake_core::one_line(&tooltip);
        let _ = tray.set_tooltip(Some(clean));
    }
}

/// Opens one public record page in the default browser. The address is built here from the
/// ledger and a record number, so the page can't ask to open anything else.
#[tauri::command]
async fn open_public_record(seq: u64) -> Result<(), String> {
    let url = oake_core::ledger::record_url(&oake_core::ledger::ledger_endpoint()?, seq);
    run_on_worker_thread(move || open_in_browser(&url)).await
}

fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Couldn't open the browser: {}", e))
}

// ---------------------------------------------------------------------------
// Google Drive: sign-in, folder browsing, mirrors, uploads. All network work runs in
// `oake_core::drive` on a worker thread; the page never talks to Google.
// ---------------------------------------------------------------------------

use oake_core::drive::{self, api::DriveItem, mirror::MirrorResult, tokens, upload::UploadResult};

fn drive_token() -> Result<String, String> {
    tokens::current_access_token(&tokens::KeychainStore)
}

fn drive_account() -> String {
    tokens::status(&tokens::KeychainStore)
        .email
        .unwrap_or_else(|| "account".to_string())
}

#[tauri::command]
async fn drive_status() -> Result<tokens::DriveStatus, String> {
    run_on_worker_thread(|| Ok(tokens::status(&tokens::KeychainStore))).await
}

#[tauri::command]
async fn drive_sign_in() -> Result<tokens::DriveStatus, String> {
    run_on_worker_thread(|| {
        let t = drive::auth::sign_in(&open_in_browser)?;
        tokens::save_sign_in(&tokens::KeychainStore, &t)?;
        tokens::remember_sign_in(&t);
        Ok(tokens::status(&tokens::KeychainStore))
    })
    .await
}

#[tauri::command]
async fn drive_sign_out() -> Result<(), String> {
    run_on_worker_thread(|| tokens::disconnect(&tokens::KeychainStore)).await
}

#[tauri::command]
async fn drive_list_folders(
    parent_id: Option<String>,
    offline: bool,
) -> Result<Vec<DriveItem>, String> {
    run_on_worker_thread(move || {
        drive::require_online(offline)?;
        drive::api::list_folders(&drive_token()?, parent_id.as_deref())
    })
    .await
}

/// Mirror a Drive folder locally and protect the mirror like any other folder.
#[tauri::command]
async fn drive_add_folder(
    folder_id: String,
    folder_name: String,
    export_native: bool,
    offline: bool,
) -> Result<MirrorResult, String> {
    run_on_worker_thread(move || {
        drive::require_online(offline)?;
        let result = drive::mirror::mirror_folder(
            &drive_token()?,
            &drive_account(),
            &folder_id,
            &folder_name,
            export_native,
        )?;
        oake_core::add_workspace(result.path.clone())?;
        Ok(result)
    })
    .await
}

#[tauri::command]
async fn drive_resync(path: String, offline: bool) -> Result<MirrorResult, String> {
    run_on_worker_thread(move || {
        drive::require_online(offline)?;
        let path = drive::require_registered_workspace(&path)?;
        drive::mirror::resync(&drive_token()?, &path)
    })
    .await
}

#[tauri::command]
async fn drive_upload_folder(path: String, offline: bool) -> Result<UploadResult, String> {
    run_on_worker_thread(move || {
        drive::require_online(offline)?;
        let path = drive::require_registered_workspace(&path)?;
        drive::upload::upload_folder(&drive_token()?, &path)
    })
    .await
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_hidden = std::env::args().any(|a| a == "--background");
    let pending_open = PendingOpenPaths::default();
    for p in desktop_ops::collect_startup_open_paths() {
        pending_open.push(p);
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(pending_open)
        .setup(move |app| {
            let handle = app.handle().clone();
            app.manage(FolderWatcherState::new(handle.clone()));

            // Build native system tray / menu bar icon.
            let open_item = MenuItem::with_id(app, "tray-open", "Open OAKe", true, None::<&str>)?;
            let prove_item = MenuItem::with_id(
                app,
                "tray-prove-all",
                "Prove all folders now",
                true,
                None::<&str>,
            )?;
            let offline_item = MenuItem::with_id(
                app,
                "tray-toggle-offline",
                "Toggle offline mode",
                true,
                None::<&str>,
            )?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "tray-quit", "Quit OAKe", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&open_item, &prove_item, &offline_item, &sep, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("OAKe Desktop")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "tray-open" => show_main_window(app),
                    "tray-prove-all" => {
                        let _ = app.emit("oake://tray-prove-all", ());
                    }
                    "tray-toggle-offline" => {
                        let _ = app.emit("oake://tray-toggle-offline", ());
                    }
                    "tray-quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app);

            if start_hidden && desktop_ops::load_desktop_prefs().keep_in_tray {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if desktop_ops::load_desktop_prefs().keep_in_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_identity,
            export_key_backup,
            rotate_key_desktop,
            list_workspaces,
            add_workspace,
            remove_workspace,
            relink_workspace,
            scan_workspace,
            anchor_files,
            verify_bundle,
            push_workspace,
            updates::check_for_update,
            updates::install_update,
            snapshot_workspace,
            list_snapshots,
            snapshot_changes,
            list_folder_files,
            set_snapshot_meta,
            anchor_workspace,
            restore_snapshot,
            export_replay,
            export_proof_bundle,
            export_proof_certificate,
            verify_replay,
            open_replay,
            close_replay,
            replay_rehash,
            replay_state,
            replay_file_diff,
            replay_restore,
            replay_restore_file,
            folder_settings,
            set_folder_publish,
            set_folder_interval,
            get_folder_ignore_rules,
            save_folder_ignore_rules,
            inspect_folder_proofs,
            sync_proofs,
            folder_storage_info,
            all_storage_info,
            preview_prune_storage,
            compact_folder_storage,
            prune_folder_storage,
            reveal_in_file_manager,
            get_desktop_prefs,
            set_desktop_prefs,
            get_autostart,
            set_autostart,
            send_desktop_notification,
            sync_watched_folders,
            get_pending_open_paths,
            set_tray_status,
            open_public_record,
            drive_status,
            drive_sign_in,
            drive_sign_out,
            drive_list_folders,
            drive_add_folder,
            drive_resync,
            drive_upload_folder,
        ])
        .build(tauri::generate_context!())
        .expect("error while building OAKe Desktop");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Opened { urls } = event {
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    let s = path.to_string_lossy().to_string();
                    if let Some(pending) = app_handle.try_state::<PendingOpenPaths>() {
                        pending.push(s.clone());
                    }
                    show_main_window(app_handle);
                    let _ = app_handle.emit("oake://open-path", serde_json::json!({ "path": s }));
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
}
