mod updates;

use oake_core::snapshot::{
    self, FolderPriorProofs, FolderSettings, ReplayExportResult, ReplayVerifyResult,
    RestoreResult, SnapshotAnchorResult, SnapshotChanges, SnapshotResult, SnapshotSummary,
    SyncResult,
};
use oake_core::{
    AnchorBatchResult, BundleVerifyResult, IdentityInfo, PushSummary, WorkspaceScanResult,
    WorkspaceSummary,
};
use snapshot::replay::{
    ReplayFileInspection, ReplayRehashResult, ReplaySessionInfo, ReplayStateDetail,
};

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
async fn snapshot_changes(path: String, snapshot_id: String) -> Result<SnapshotChanges, String> {
    run_on_worker_thread(move || snapshot::snapshot_changes(path, snapshot_id)).await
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
async fn replay_state(session_id: String, sequence: u64) -> Result<ReplayStateDetail, String> {
    run_on_worker_thread(move || snapshot::replay::replay_state(session_id, sequence)).await
}

#[tauri::command]
async fn replay_file_diff(
    session_id: String,
    sequence: u64,
    file_path: String,
) -> Result<ReplayFileInspection, String> {
    run_on_worker_thread(move || snapshot::replay::replay_file_diff(session_id, sequence, file_path))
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
async fn folder_settings(path: String) -> Result<FolderSettings, String> {
    run_on_worker_thread(move || snapshot::folder_settings(path)).await
}

#[tauri::command]
async fn set_folder_publish(path: String, publish: bool) -> Result<FolderSettings, String> {
    run_on_worker_thread(move || snapshot::set_folder_publish(path, publish)).await
}

#[tauri::command]
async fn inspect_folder_proofs(path: String) -> Result<FolderPriorProofs, String> {
    run_on_worker_thread(move || snapshot::inspect_folder_proofs(path)).await
}

#[tauri::command]
async fn sync_proofs(path: String, offline: bool) -> Result<SyncResult, String> {
    run_on_worker_thread(move || snapshot::sync_proofs(path, offline)).await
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_identity,
            list_workspaces,
            add_workspace,
            remove_workspace,
            scan_workspace,
            anchor_files,
            verify_bundle,
            push_workspace,
            updates::check_for_update,
            updates::install_update,
            snapshot_workspace,
            list_snapshots,
            snapshot_changes,
            anchor_workspace,
            restore_snapshot,
            export_replay,
            verify_replay,
            open_replay,
            close_replay,
            replay_rehash,
            replay_state,
            replay_file_diff,
            replay_restore,
            folder_settings,
            set_folder_publish,
            inspect_folder_proofs,
            sync_proofs,
            open_public_record,
        ])
        .run(tauri::generate_context!())
        .expect("error while running OAKe Desktop");
}
