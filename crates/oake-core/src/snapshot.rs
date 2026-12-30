//! Snapshots: git as a replay machine, OAKe's chain and proofs as the trust layer.
//!
//! * Every snapshot is a commit in a private bare git repository kept outside the user's
//!   folder (`<OAKE_HOME>/repos/<repo-id>/git`). Git only stores bytes. It is never trusted.
//! * Each snapshot also has a manifest: sorted (path, SHA-256, size) rows plus the previous
//!   manifest's hash. The SHA-256 of the manifest is what OAKe signs, timestamps and anchors
//!   (canonicalization `manifest/v1`). Anchoring snapshot N therefore covers snapshots 1..N,
//!   because each manifest commits to its parent.
//! * A replay is one local file (zip) with the git history, the manifests and the proofs.
//!   Verifying it recomputes every hash from the bytes git returns, never from git's own ids.
//! * Append-only: nothing here rewrites history. If a user edits the store by hand, the
//!   hashes no longer match and replay fails, by design.

use crate::ignore::IgnoreMatcher;
use crate::oake_core::ledger::{self, LedgerProblem, LedgerRecord, UpgradeResult};
use crate::oake_core::{
    anchor_prepared, clean_path_string, ensure_real_dir, expand_user_path, format_iso_millis, generate_ulid_at, lock_home_file,
    get_oake_home, load_or_create_identity_internal, normalize_rel_path, now_iso, now_ms, one_line,
    read_existing_pubkey, read_limited, serialize_canonical_json, sha256_prefixed,
    sign_artifact_payload, verify_bundle, write_atomic, PreparedFilePayload,
};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use git2::{ObjectType, Oid, Repository, Signature};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, Once};
use std::time::UNIX_EPOCH;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

#[path = "replay.rs"]
pub mod replay;
#[path = "storage.rs"]
pub mod storage;

pub const MANIFEST_CANON: &str = "manifest/v1";
const MANIFEST_VERSION: &str = "oake-manifest/v1";
const REPLAY_VERSION: &str = "oake-replay/v1";
const GENESIS: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
/// Files larger than this are listed in the manifest as skipped, not stored.
const MAX_SNAPSHOT_FILE_BYTES: u64 = 100 * 1024 * 1024;
/// Why a file or folder is in the manifest's `skipped` list: it is there but couldn't be read.
const UNREADABLE: &str = "unreadable";
/// A file changed this recently is always re-read, so the stat cache cannot miss an edit.
const CACHE_TRUST_AFTER_NS: u64 = 2_000_000_000;
const MAX_TREE_DEPTH: usize = 64;
const MAX_JSON_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PACK_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_PROOF_BYTES: u64 = 24 * 1024 * 1024;

static STORE_LOCK: Mutex<()> = Mutex::new(());

struct StoreGuard {
    // Fields drop in this order: other processes may go on before this one's other threads.
    _file: fs::File,
    _thread: std::sync::MutexGuard<'static, ()>,
}

/// Only one thread of one OAKe process at a time may use the snapshot stores. Two at once
/// would both read the same last version and save the next one under the same number.
fn lock_store() -> Result<StoreGuard, String> {
    // The lock guards files, not memory, so a thread that crashed holding it left nothing
    // half-changed here that later callers must be kept from.
    let thread = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = lock_home_file(&get_oake_home()?, "store.lock")?;
    Ok(StoreGuard { _file: file, _thread: thread })
}
static GIT_ISOLATION: Once = Once::new();

// ============================================================================
// DTOs (JSON contract for the UI)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofInfo {
    /// "saved" | "timestamped" | "confirmed".
    /// "timestamped": a timestamp token's signature was checked, here or by the ledger.
    /// "confirmed": the public ledger's own Bitcoin check passed. Never set otherwise.
    pub state: String,
    pub anchor_entry_id: Option<String>,
    pub anchored_at: Option<String>,
    pub tsa_count: usize,
    pub btc_block: Option<u64>,
    #[serde(default)]
    pub btc_time: Option<String>,
    /// The public record of this proof, when it was published to the current ledger.
    #[serde(default)]
    pub public_seq: Option<u64>,
    #[serde(default)]
    pub public_url: Option<String>,
    /// Bitcoin OpenTimestamps status: "provisional" | "pending" | "upgraded".
    #[serde(default)]
    pub ots_status: Option<String>,
    /// Why OTS is still provisional: "offline" | "cooldown" | "calendar_backoff" | "calendar_unreachable".
    #[serde(default)]
    pub ots_reason: Option<String>,
    /// Epoch milliseconds when OTS cooldown or calendar backoff ends.
    #[serde(default)]
    pub ots_retry_until_ms: Option<u64>,
    /// Last OTS submission error when `ots_reason == "calendar_unreachable"`.
    #[serde(default)]
    pub ots_error: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FolderSettings {
    /// `None` until the user chooses. Undecided folders are never published.
    pub publish: Option<bool>,
    /// Whether `.gitignore` rules are respected when snapshotting (default: true).
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    /// Optional per-folder proof interval override in hours (`None` = use global setting; `Some(0)` = manual only).
    #[serde(default)]
    pub proof_interval_hours: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncResult {
    pub publish: Option<bool>,
    /// Proofs published (or published again with a newer Bitcoin proof) by this call.
    pub published: usize,
    /// Timestamped proofs that are not on the public ledger yet.
    pub unpublished: usize,
    /// Why publishing stopped, if it did. The rest is retried on the next call.
    pub problem: Option<LedgerProblem>,
    pub ledger: String,
    /// Provisional proofs that were submitted to an OTS calendar during this call.
    #[serde(default)]
    pub ots_submitted: usize,
    /// Timestamped proofs still provisional (not yet sent to any OTS calendar).
    #[serde(default)]
    pub provisional: usize,
    /// Why a provisional OTS submission was skipped/blocked, if any.
    #[serde(default)]
    pub ots_reason: Option<String>,
    #[serde(default)]
    pub ots_retry_after_secs: Option<u64>,
    #[serde(default)]
    pub ots_retry_until_ms: Option<u64>,
    #[serde(default)]
    pub ots_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotSummary {
    pub id: String,
    pub sequence: u64,
    pub taken_at: String,
    pub parent_id: Option<String>,
    pub manifest_hash: String,
    pub file_count: usize,
    pub added: usize,
    pub modified: usize,
    pub removed: usize,
    pub total_bytes: u64,
    pub proof: ProofInfo,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SnapshotMeta {
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderIgnoreInfo {
    pub respect_gitignore: bool,
    pub has_gitignore: bool,
    pub oakeignore_exists: bool,
    pub oakeignore_content: String,
    pub default_ignored_dirs: Vec<String>,
    pub default_ignored_files: Vec<String>,
    pub sample_ignored_paths: Vec<String>,
    pub ignored_count: usize,
    pub tracked_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotResult {
    pub created: bool,
    pub snapshot: Option<SnapshotSummary>,
    /// Files and folders that couldn't be read, so this version doesn't include them.
    #[serde(default)]
    pub unreadable: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotChanges {
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotAnchorResult {
    pub anchored: bool,
    pub entry_id: Option<String>,
    pub snapshot_id: Option<String>,
    pub covers_snapshots: usize,
    pub ots_status: String,
    pub tsas: Vec<String>,
    #[serde(default)]
    pub ots_reason: Option<String>,
    #[serde(default)]
    pub ots_rate_limited: bool,
    #[serde(default)]
    pub ots_retry_after_secs: Option<u64>,
    #[serde(default)]
    pub ots_retry_until_ms: Option<u64>,
    #[serde(default)]
    pub ots_error: Option<String>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreResult {
    pub destination: String,
    pub files_restored: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayExportResult {
    pub path: String,
    pub snapshots: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplaySnapshotCheck {
    pub id: String,
    pub sequence: u64,
    pub ok: bool,
    pub reason: Option<String>,
    pub proof_state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayVerifyResult {
    pub ok: bool,
    pub snapshots: Vec<ReplaySnapshotCheck>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PriorProofEntry {
    pub entry_id: String,
    /// "snapshot" (manifest/v1 folder proof) or "file" (single-file proof).
    pub kind: String,
    pub captured_at: String,
    pub artifact_hash: String,
    pub signed_by_this_device: bool,
    pub tsa_verified_count: usize,
    /// "timestamped" when at least one RFC 3161 TSA token checked out; otherwise "saved".
    /// Never "confirmed" from a local proof file.
    pub proof_state: String,
    pub in_current_store: bool,
    pub bundle_file: String,
    pub bundle_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderPriorProofs {
    pub found: bool,
    pub verified_count: usize,
    pub earlier_count: usize,
    pub snapshot_proof_count: usize,
    pub file_proof_count: usize,
    pub owned_by_this_device: bool,
    pub other_key_count: usize,
    pub unverified_count: usize,
    pub earliest_at: Option<String>,
    pub latest_at: Option<String>,
    pub has_local_store: bool,
    pub proofs: Vec<PriorProofEntry>,
}

// ============================================================================
// Stored shapes
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SnapshotRow {
    sequence: u64,
    id: String,
    parent_id: Option<String>,
    taken_at: String,
    manifest_hash: String,
    tree_id: String,
    file_count: usize,
    added: usize,
    modified: usize,
    removed: usize,
    total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct ManifestFile {
    path: String,
    sha256: String,
    size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SkippedFile {
    path: String,
    size: u64,
    reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Manifest {
    v: String,
    parent: String,
    files: Vec<ManifestFile>,
    skipped: Vec<SkippedFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheEntry {
    size: u64,
    mtime_ns: u64,
    #[serde(default)]
    ctime_ns: i64,
    sha256: String,
    oid: String,
}

/// An anchor this computer made itself. The folder's own `.oake/index.jsonl` can be
/// edited or handed over by someone else, so proof state is never read from it.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct TrustedAnchor {
    manifest_hash: String,
    entry_id: String,
    bundle_path: String,
    captured_ts: String,
    tsa_count: usize,
    ots_status: String,
    /// Tokens whose signature was checked. `None` for anchors made before this was recorded.
    #[serde(default)]
    tsa_checked: Option<usize>,
    /// Why OTS is still provisional: "offline" | "cooldown" | "calendar_backoff" | "calendar_unreachable".
    #[serde(default)]
    ots_reason: Option<String>,
    /// Epoch ms when cooldown or calendar backoff ends.
    #[serde(default)]
    ots_retry_until_ms: Option<u64>,
    /// Last OTS submission error when `ots_reason == "calendar_unreachable"`.
    #[serde(default)]
    ots_error: Option<String>,
}

/// A proof published to a ledger, as this computer recorded it. The last line per
/// (entry, ledger) wins. `ledger` is what the ledger last reported for the record.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PublishedProof {
    entry_id: String,
    endpoint: String,
    seq: u64,
    #[serde(default)]
    user_pubkey: String,
    published_at: String,
    sent_ots_status: String,
    #[serde(default)]
    ledger: Option<LedgerRecord>,
    #[serde(default)]
    checked_at_ms: u64,
}

struct Store {
    dir: PathBuf,
    repo: Repository,
}

// ============================================================================
// Store plumbing
// ============================================================================

fn ge(e: git2::Error) -> String {
    format!("Snapshot store error: {}", e.message())
}

/// OAKe must behave the same on every computer, so the user's own git settings are ignored.
fn isolate_git() {
    GIT_ISOLATION.call_once(|| {
        use git2::ConfigLevel;
        for level in [
            ConfigLevel::ProgramData,
            ConfigLevel::System,
            ConfigLevel::XDG,
            ConfigLevel::Global,
        ] {
            // SAFETY: called once, before any repository is opened by OAKe.
            let _ = unsafe { git2::opts::set_search_path(level, "") };
        }
    });
}

fn valid_repo_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn read_repo_id(root: &Path) -> Option<String> {
    let path = root.join(".oake").join("repo-id");
    // Only a small regular file counts; a link or device there is ignored and replaced.
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 1024 {
        return None;
    }
    let id = fs::read_to_string(&path).ok()?;
    let id = id.trim();
    valid_repo_id(id).then(|| id.to_string())
}

fn find_store_by_root(repos: &Path, root_str: &str) -> Option<String> {
    let entries = fs::read_dir(repos).ok()?;
    let mut matches: Vec<(usize, String)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !valid_repo_id(&name) {
            continue;
        }
        let dir = entry.path();
        if fs::read_to_string(dir.join("root")).ok().as_deref() == Some(root_str) {
            let count = fs::read_to_string(dir.join("snapshots.jsonl"))
                .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
                .unwrap_or(0);
            matches.push((count, name));
        }
    }
    matches.sort();
    matches.pop().map(|(_, id)| id)
}

/// Which store a folder uses. The folder's own `.oake/repo-id` is only a hint, since
/// anyone can write it and copying a folder copies it. Each store records the folder
/// it belongs to (`<store>/root`), and the hint is used only when:
/// - this computer made that store, and
/// - the store belongs to this folder, or its folder has moved here (the old place
///   no longer names this store).
/// If the hint doesn't match a store in this `OAKE_HOME` (for example `.oake/repo-id`
/// was deleted or overwritten while testing with another `OAKE_HOME`), we still
/// reconnect to an existing store in this `OAKE_HOME` whose `root` is this exact path.
/// Otherwise, for example for a copy of a protected folder, the folder gets a new store.
fn open_store(root: &Path) -> Result<Store, String> {
    isolate_git();
    let oake_dir = root.join(".oake");
    // A .oake that points elsewhere would make OAKe write outside the folder.
    ensure_real_dir(&oake_dir)?;
    let id_path = oake_dir.join("repo-id");
    let repos = get_oake_home()?.join("repos");
    let root_str = root.to_string_lossy().to_string();
    let reuse = read_repo_id(root).filter(|id| match fs::read_to_string(repos.join(id).join("root")) {
        Ok(owner) => owner == root_str || read_repo_id(Path::new(&owner)).as_deref() != Some(id.as_str()),
        Err(_) => false,
    });
    let repo_id = match reuse {
        Some(id) => id,
        None => match find_store_by_root(&repos, &root_str) {
            Some(existing) => {
                write_atomic(&id_path, format!("{}\n", existing).as_bytes())?;
                existing
            }
            None => {
                let fresh = generate_ulid_at(now_ms()).to_ascii_lowercase();
                write_atomic(&id_path, format!("{}\n", fresh).as_bytes())?;
                fresh
            }
        },
    };
    let dir = repos.join(&repo_id);
    fs::create_dir_all(dir.join("manifests"))
        .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    let root_file = dir.join("root");
    if fs::read_to_string(&root_file).ok().as_deref() != Some(root_str.as_str()) {
        write_atomic(&root_file, root_str.as_bytes())?;
    }
    let git_dir = dir.join("git");
    let repo = if git_dir.exists() {
        Repository::open_bare(&git_dir)
    } else {
        Repository::init_bare(&git_dir)
    }
    .map_err(ge)?;
    Ok(Store { dir, repo })
}

fn workspace_root(path: &str) -> Result<PathBuf, String> {
    let raw = expand_user_path(path, dirs::home_dir().as_deref());
    if !raw.is_dir() {
        return Err(format!("Folder not found: {}", path));
    }
    fs::canonicalize(&raw).map_err(|e| format!("Failed to resolve {}: {}", raw.display(), e))
}

fn rows_path(store: &Store) -> PathBuf {
    store.dir.join("snapshots.jsonl")
}

fn read_rows_from_dir(store_dir: &Path) -> Result<Vec<SnapshotRow>, String> {
    let path = store_dir.join("snapshots.jsonl");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    raw.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            serde_json::from_str::<SnapshotRow>(l)
                .map_err(|e| format!("Damaged snapshot list {}: {}", path.display(), e))
        })
        .collect()
}

fn read_rows(store: &Store) -> Result<Vec<SnapshotRow>, String> {
    read_rows_from_dir(&store.dir)
}

fn append_row(store: &Store, row: &SnapshotRow) -> Result<(), String> {
    let path = rows_path(store);
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("Failed to open {}: {}", path.display(), e))?;
    let line = format!("{}\n", serde_json::to_string(row).map_err(|e| e.to_string())?);
    file.write_all(line.as_bytes())
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

fn read_trusted_anchors_from_dir(store_dir: &Path) -> Result<HashMap<String, TrustedAnchor>, String> {
    let path = store_dir.join("anchors.jsonl");
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    let mut out = HashMap::new();
    for line in raw.lines().filter(|l| !l.trim().is_empty()) {
        let a: TrustedAnchor = serde_json::from_str(line)
            .map_err(|e| format!("Damaged anchor list {}: {}", path.display(), e))?;
        // A later line for the same snapshot (a retry) replaces the earlier one.
        out.insert(a.manifest_hash.to_ascii_lowercase(), a);
    }
    Ok(out)
}

fn read_trusted_anchors(store: &Store) -> Result<HashMap<String, TrustedAnchor>, String> {
    read_trusted_anchors_from_dir(&store.dir)
}

fn read_snapshot_notes_from_dir(store_dir: &Path) -> HashMap<String, SnapshotMeta> {
    let path = store_dir.join("notes.json");
    let Ok(bytes) = fs::read(&path) else {
        return HashMap::new();
    };
    serde_json::from_slice::<HashMap<String, SnapshotMeta>>(&bytes).unwrap_or_default()
}

fn read_snapshot_notes(store: &Store) -> HashMap<String, SnapshotMeta> {
    read_snapshot_notes_from_dir(&store.dir)
}

fn write_snapshot_notes(
    store: &Store,
    notes: &HashMap<String, SnapshotMeta>,
) -> Result<(), String> {
    let json = serde_json::to_string_pretty(notes).map_err(|e| e.to_string())?;
    write_atomic(&store.dir.join("notes.json"), json.as_bytes())
}

/// Verifies cryptographic manifest hash-chain continuity between `prev_seq` and `cur_seq`.
/// When `cur_seq == prev_seq + 1`, checks direct equality `cur_parent == prev_hash`.
/// When unproven intermediate snapshots were pruned (`cur_seq > prev_seq + 1`), walks each
/// preserved bridge manifest backwards (`cur_seq - 1 ..= prev_seq + 1`), verifying every
/// SHA-256 hash and `parent` link all the way back to `prev_hash`.
pub(super) fn verify_manifest_bridge<F>(
    prev_seq: u64,
    prev_hash: &str,
    cur_seq: u64,
    cur_parent: &str,
    mut load_bridge_raw: F,
) -> Result<u64, String>
where
    F: FnMut(u64) -> Result<Vec<u8>, String>,
{
    if cur_seq <= prev_seq {
        return Err("the chain of versions is broken here".to_string());
    }
    if cur_seq == prev_seq + 1 {
        if cur_parent.eq_ignore_ascii_case(prev_hash) {
            return Ok(0);
        }
        return Err("the chain of versions is broken here".to_string());
    }
    let mut expected_hash = cur_parent.to_string();
    let mut seq = cur_seq - 1;
    let mut bridged = 0u64;
    while seq > prev_seq {
        let raw = load_bridge_raw(seq)
            .map_err(|_| "a version is missing from the history".to_string())?;
        if !sha256_prefixed(&raw).eq_ignore_ascii_case(&expected_hash) {
            return Err("the chain of versions is broken here".to_string());
        }
        let m: Manifest = serde_json::from_slice(&raw)
            .map_err(|_| "the chain of versions is broken here".to_string())?;
        expected_hash = m.parent;
        bridged += 1;
        seq -= 1;
    }
    if !expected_hash.eq_ignore_ascii_case(prev_hash) {
        return Err("the chain of versions is broken here".to_string());
    }
    Ok(bridged)
}

fn append_trusted_anchor(store: &Store, anchor: &TrustedAnchor) -> Result<(), String> {
    let path = store.dir.join("anchors.jsonl");
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("Failed to open {}: {}", path.display(), e))?;
    let line = format!("{}\n", serde_json::to_string(anchor).map_err(|e| e.to_string())?);
    file.write_all(line.as_bytes())
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

fn append_jsonl<T: Serialize>(store: &Store, name: &str, value: &T) -> Result<(), String> {
    let path = store.dir.join(name);
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("Failed to open {}: {}", path.display(), e))?;
    let line = format!("{}\n", serde_json::to_string(value).map_err(|e| e.to_string())?);
    file.write_all(line.as_bytes())
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

/// Published proofs for one ledger, by entry id.
fn read_published(store: &Store, endpoint: &str) -> HashMap<String, PublishedProof> {
    let mut out = HashMap::new();
    let Ok(raw) = fs::read_to_string(store.dir.join("published.jsonl")) else { return out };
    for line in raw.lines() {
        // A damaged line only means that proof is published again; the ledger deduplicates.
        if let Ok(p) = serde_json::from_str::<PublishedProof>(line) {
            if p.endpoint == endpoint {
                out.insert(p.entry_id.clone(), p);
            }
        }
    }
    out
}

fn read_settings(store: &Store) -> FolderSettings {
    fs::read(store.dir.join("settings.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(FolderSettings {
            publish: None,
            respect_gitignore: true,
            proof_interval_hours: None,
        })
}

fn manifest_path(store: &Store, sequence: u64) -> PathBuf {
    store.dir.join("manifests").join(manifest_file_name(sequence))
}

fn manifest_file_name(sequence: u64) -> String {
    format!("{:08}.json", sequence)
}

fn load_manifest(store: &Store, sequence: u64) -> Result<Manifest, String> {
    let path = manifest_path(store, sequence);
    let bytes = fs::read(&path).map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("Damaged manifest {}: {}", path.display(), e))
}

fn find_row<'a>(rows: &'a [SnapshotRow], id: &str) -> Result<&'a SnapshotRow, String> {
    let id = id.trim();
    if let Some(row) = rows.iter().find(|r| r.id == id) {
        return Ok(row);
    }
    if id.len() >= 7 {
        let matches: Vec<&SnapshotRow> = rows.iter().filter(|r| r.id.starts_with(id)).collect();
        if matches.len() == 1 {
            return Ok(matches[0]);
        }
    }
    Err(format!("Snapshot not found: {}", id))
}

// ============================================================================
// Scanning the folder
// ============================================================================

struct ScannedFile {
    path: String,
    sha256: String,
    size: u64,
    oid: Oid,
}

fn is_already_compressed(rel: &str) -> bool {
    let ext = Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "gif"
            | "avif"
            | "heic"
            | "mp4"
            | "mov"
            | "mkv"
            | "webm"
            | "mp3"
            | "aac"
            | "ogg"
            | "flac"
            | "zip"
            | "gz"
            | "tgz"
            | "bz2"
            | "xz"
            | "zst"
            | "7z"
            | "rar"
            | "br"
            | "pdf"
            | "rlib"
            | "rmeta"
            | "crate"
            | "wasm"
            | "jar"
            | "whl"
            | "parquet"
            | "dmg"
            | "pkg"
            | "ico"
            | "icns"
            | "woff"
            | "woff2"
            | "safetensors"
            | "onnx"
            | "pt"
            | "pth"
            | "ckpt"
            | "sqlite"
            | "db"
    )
}

static LOOSE_TMP_SEQ: AtomicUsize = AtomicUsize::new(0);

/// Writes a standard git loose blob (`blob <len>\0<bytes>`) using adaptive zlib compression:
/// level 0 (store) for already-compressed/binary formats and level 1 (fast deflate) for text.
/// Safe to invoke concurrently across worker threads; deduplicates by content OID.
fn write_loose_blob_adaptive(
    git_dir: &Path,
    data: &[u8],
    rel: &str,
    seen_oids: &Mutex<HashSet<Oid>>,
) -> Result<Oid, String> {
    let oid = Oid::hash_object(ObjectType::Blob, data).map_err(ge)?;
    {
        let mut seen = seen_oids.lock().unwrap_or_else(|e| e.into_inner());
        if !seen.insert(oid) {
            return Ok(oid);
        }
    }

    let hex_oid = oid.to_string();
    let obj_dir = git_dir.join("objects").join(&hex_oid[..2]);
    let obj_path = obj_dir.join(&hex_oid[2..]);
    if obj_path.exists() {
        return Ok(oid);
    }

    fs::create_dir_all(&obj_dir)
        .map_err(|e| format!("Failed to create {}: {}", obj_dir.display(), e))?;

    let level = if is_already_compressed(rel) {
        Compression::none()
    } else {
        Compression::fast()
    };
    let header = format!("blob {}\0", data.len());
    let mut enc = ZlibEncoder::new(Vec::with_capacity(data.len().min(65_536) + 32), level);
    enc.write_all(header.as_bytes())
        .map_err(|e| format!("Snapshot compression error: {}", e))?;
    enc.write_all(data)
        .map_err(|e| format!("Snapshot compression error: {}", e))?;
    let compressed = enc
        .finish()
        .map_err(|e| format!("Snapshot compression error: {}", e))?;

    let seq = LOOSE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = obj_dir.join(format!("tmp_oake_{}_{}", seq, &hex_oid[2..]));
    fs::write(&tmp, &compressed)
        .map_err(|e| format!("Failed to write snapshot object {}: {}", tmp.display(), e))?;
    if let Err(e) = fs::rename(&tmp, &obj_path) {
        let _ = fs::remove_file(&tmp);
        if !obj_path.exists() {
            return Err(format!("Failed to store snapshot object {}: {}", obj_path.display(), e));
        }
    }
    Ok(oid)
}

fn mtime_ns(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// When the file was last changed in any way. Unlike the modified time, programs can't set
/// it, so it shows an edit that put the old modified time back. Windows doesn't offer it here.
fn ctime_ns(meta: &fs::Metadata) -> i64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.ctime().saturating_mul(1_000_000_000).saturating_add(meta.ctime_nsec())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        0
    }
}

fn load_cache(store: &Store) -> HashMap<String, CacheEntry> {
    fs::read(store.dir.join("statcache.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_cache(store: &Store, cache: &HashMap<String, CacheEntry>) {
    if let Ok(bytes) = serde_json::to_vec(cache) {
        let _ = write_atomic(&store.dir.join("statcache.json"), &bytes);
    }
}

struct PendingFile {
    abs: PathBuf,
    rel: String,
    size: u64,
    mtime: u64,
    ctime: i64,
}

fn ingest_pending_file(
    git_dir: &Path,
    pending: &PendingFile,
    seen_oids: &Mutex<HashSet<Oid>>,
) -> Result<Result<(ScannedFile, CacheEntry), SkippedFile>, String> {
    let bytes = match fs::read(&pending.abs) {
        Ok(b) => b,
        Err(_) => {
            return Ok(Err(SkippedFile {
                path: pending.rel.clone(),
                size: pending.size,
                reason: UNREADABLE.into(),
            }));
        }
    };
    let sha = sha256_prefixed(&bytes);
    let oid = write_loose_blob_adaptive(git_dir, &bytes, &pending.rel, seen_oids)?;
    let byte_len = bytes.len() as u64;
    let entry = CacheEntry {
        size: byte_len,
        mtime_ns: pending.mtime,
        ctime_ns: pending.ctime,
        sha256: sha.clone(),
        oid: oid.to_string(),
    };
    let file = ScannedFile {
        path: pending.rel.clone(),
        sha256: sha,
        size: byte_len,
        oid,
    };
    Ok(Ok((file, entry)))
}

fn unreadable(root: &Path, path: &Path) -> SkippedFile {
    SkippedFile {
        path: normalize_rel_path(path.strip_prefix(root).unwrap_or(path)),
        size: 0,
        reason: UNREADABLE.into(),
    }
}

fn scan_folder(
    store: &Store,
    root: &Path,
) -> Result<(Vec<ScannedFile>, Vec<SkippedFile>), String> {
    let settings = read_settings(store);
    let mut matcher = IgnoreMatcher::new(root, settings.respect_gitignore);
    let mut cache = load_cache(store);
    let mut fresh_cache: HashMap<String, CacheEntry> = HashMap::with_capacity(cache.len());
    let odb = store.repo.odb().map_err(ge)?;
    let git_dir = store.dir.join("git");
    let now_ns = now_ms().saturating_mul(1_000_000);
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let mut pending = Vec::new();
    let mut stack: Vec<(PathBuf, bool)> = vec![(root.to_path_buf(), false)];

    while let Some((dir, ancestor_ignored)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            // Going on would record every file as removed.
            Err(e) if dir == root => return Err(format!("Failed to read {}: {}", root.display(), e)),
            Err(_) => {
                skipped.push(unreadable(root, &dir));
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                if dir == root {
                    return Err(format!("Failed to read all of {}", root.display()));
                }
                skipped.push(unreadable(root, &dir));
                continue;
            };
            let abs = entry.path();
            let Ok(file_type) = entry.file_type() else {
                skipped.push(unreadable(root, &abs));
                continue;
            };
            let name = entry.file_name().to_string_lossy().to_string();
            let rel = normalize_rel_path(abs.strip_prefix(root).unwrap_or(&abs));
            if file_type.is_dir() {
                let dir_ignored = matcher.is_ignored(&rel, &name, true, ancestor_ignored);
                if dir_ignored && matcher.can_prune_dir(&rel, &name) {
                    continue;
                }
                matcher.load_dir(&abs, &rel);
                stack.push((abs, dir_ignored));
                continue;
            }
            if !file_type.is_file() || matcher.is_ignored(&rel, &name, false, ancestor_ignored) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                skipped.push(SkippedFile { path: rel, size: 0, reason: UNREADABLE.into() });
                continue;
            };
            let size = meta.len();
            if size > MAX_SNAPSHOT_FILE_BYTES {
                skipped.push(SkippedFile { path: rel, size, reason: "too-large".into() });
                continue;
            }
            let mtime = mtime_ns(&meta);
            let ctime = ctime_ns(&meta);
            if let Some(hit) = cache.remove(&rel) {
                let still = |t: u64| t.saturating_add(CACHE_TRUST_AFTER_NS) < now_ns;
                let trusted = mtime != 0 && still(mtime) && still(ctime.max(0) as u64);
                if trusted && hit.size == size && hit.mtime_ns == mtime && hit.ctime_ns == ctime {
                    if let Ok(oid) = Oid::from_str(&hit.oid) {
                        if odb.exists(oid) {
                            files.push(ScannedFile {
                                path: rel.clone(),
                                sha256: hit.sha256.clone(),
                                size,
                                oid,
                            });
                            fresh_cache.insert(rel, hit);
                            continue;
                        }
                    }
                }
            }
            pending.push(PendingFile { abs, rel, size, mtime, ctime });
        }
    }

    let mut cache_dirty = !cache.is_empty();
    if !pending.is_empty() {
        cache_dirty = true;
        let seen_oids = Mutex::new(HashSet::with_capacity(pending.len()));
        if pending.len() == 1 {
            match ingest_pending_file(&git_dir, &pending[0], &seen_oids)? {
                Ok((file, entry)) => {
                    fresh_cache.insert(file.path.clone(), entry);
                    files.push(file);
                }
                Err(skip) => skipped.push(skip),
            }
        } else {
            let num_threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .clamp(1, 8)
                .min(pending.len());
            let next_idx = AtomicUsize::new(0);
            let collected_files: Mutex<Vec<(ScannedFile, CacheEntry)>> =
                Mutex::new(Vec::with_capacity(pending.len()));
            let collected_skipped: Mutex<Vec<SkippedFile>> = Mutex::new(Vec::new());
            let first_err: Mutex<Option<String>> = Mutex::new(None);

            std::thread::scope(|s| {
                for _ in 0..num_threads {
                    let pending = &pending;
                    let git_dir = &git_dir;
                    let seen_oids = &seen_oids;
                    let next_idx = &next_idx;
                    let collected_files = &collected_files;
                    let collected_skipped = &collected_skipped;
                    let first_err = &first_err;
                    s.spawn(move || {
                        let mut local_files = Vec::new();
                        let mut local_skipped = Vec::new();
                        loop {
                            if first_err.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
                                break;
                            }
                            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                            if idx >= pending.len() {
                                break;
                            }
                            match ingest_pending_file(git_dir, &pending[idx], seen_oids) {
                                Ok(Ok(pair)) => local_files.push(pair),
                                Ok(Err(skip)) => local_skipped.push(skip),
                                Err(err) => {
                                    let mut slot =
                                        first_err.lock().unwrap_or_else(|e| e.into_inner());
                                    if slot.is_none() {
                                        *slot = Some(err);
                                    }
                                    break;
                                }
                            }
                        }
                        if !local_files.is_empty() {
                            collected_files
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .extend(local_files);
                        }
                        if !local_skipped.is_empty() {
                            collected_skipped
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .extend(local_skipped);
                        }
                    });
                }
            });

            if let Some(err) = first_err.into_inner().unwrap_or_else(|e| e.into_inner()) {
                return Err(err);
            }
            for (file, entry) in collected_files.into_inner().unwrap_or_else(|e| e.into_inner()) {
                fresh_cache.insert(file.path.clone(), entry);
                files.push(file);
            }
            skipped.extend(collected_skipped.into_inner().unwrap_or_else(|e| e.into_inner()));
        }
    }

    if cache_dirty {
        save_cache(store, &fresh_cache);
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    // What was deleted while the folder was being read isn't unreadable, just gone.
    skipped.retain(|s| {
        s.reason != UNREADABLE
            || !matches!(fs::symlink_metadata(root.join(&s.path)), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    });
    skipped.sort_by(|a, b| a.path.cmp(&b.path));
    skipped.dedup_by(|a, b| a.path == b.path);
    Ok((files, skipped))
}

enum Node {
    File(Oid),
    Dir(BTreeMap<String, Node>),
}

fn insert_node(map: &mut BTreeMap<String, Node>, parts: &[&str], oid: Oid) {
    match parts {
        [] => {}
        [name] => {
            map.insert((*name).to_string(), Node::File(oid));
        }
        [dir, rest @ ..] => {
            let node = map.entry((*dir).to_string()).or_insert_with(|| Node::Dir(BTreeMap::new()));
            if let Node::Dir(child) = node {
                insert_node(child, rest, oid);
            }
        }
    }
}

fn write_tree(repo: &Repository, map: &BTreeMap<String, Node>) -> Result<Oid, String> {
    let mut builder = repo.treebuilder(None).map_err(ge)?;
    for (name, node) in map {
        match node {
            Node::File(oid) => {
                builder.insert(name, *oid, 0o100644).map_err(ge)?;
            }
            Node::Dir(children) => {
                let sub = write_tree(repo, children)?;
                builder.insert(name, sub, 0o040000).map_err(ge)?;
            }
        }
    }
    builder.write().map_err(ge)
}

fn build_tree(repo: &Repository, files: &[ScannedFile]) -> Result<Oid, String> {
    let mut root = BTreeMap::new();
    for f in files {
        let parts: Vec<&str> = f.path.split('/').collect();
        insert_node(&mut root, &parts, f.oid);
    }
    write_tree(repo, &root)
}

// ============================================================================
// Proof state
// ============================================================================

/// `index.jsonl` lives in the user's folder, so its paths and ids are untrusted.
/// A proof must be a regular file directly inside `<folder>/.oake/proofs`.
fn confined_proof_path(root: &Path, entry_id: &str, bundle_path: &str) -> Result<PathBuf, String> {
    let id_ok = !entry_id.is_empty()
        && entry_id.len() <= 64
        && entry_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !id_ok {
        return Err("A proof in this folder has an invalid id.".to_string());
    }
    let rel = Path::new(bundle_path);
    let normal_only = rel.components().all(|c| matches!(c, std::path::Component::Normal(_)));
    if rel.is_absolute() || !normal_only {
        return Err("A proof in this folder points outside it.".to_string());
    }
    // Nothing under the untrusted folder may redirect where proofs are read from.
    let is_real_dir = |p: &Path| {
        fs::symlink_metadata(p).map(|m| m.file_type().is_dir()).unwrap_or(false)
    };
    let oake_dir = root.join(".oake");
    let proofs_dir = oake_dir.join("proofs");
    if !is_real_dir(&oake_dir) || !is_real_dir(&proofs_dir) {
        return Err("A proof in this folder points outside it.".to_string());
    }
    let canon_root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let expected_dir = canon_root.join(".oake").join("proofs");
    let canon_dir = fs::canonicalize(&proofs_dir).map_err(|e| e.to_string())?;
    let file = root.join(rel);
    let file_is_regular = fs::symlink_metadata(&file)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false);
    let resolved = fs::canonicalize(&file)
        .map_err(|e| format!("Failed to read proof {}: {}", bundle_path, e))?;
    if canon_dir != expected_dir || !file_is_regular || resolved.parent() != Some(expected_dir.as_path()) {
        return Err("A proof in this folder points outside it.".to_string());
    }
    Ok(resolved)
}

/// "timestamped" needs a token whose signature was checked, here or by the ledger (which
/// stores only tokens that pass the same check). "confirmed" needs the ledger's own Bitcoin
/// check; this computer never claims it from its own files.
fn proof_state_of(anchor: &TrustedAnchor, published: Option<&PublishedProof>) -> &'static str {
    let ledger = published.and_then(|p| p.ledger.as_ref());
    let ledger_checked = ledger.is_some_and(|r| !r.timestamps.is_empty());
    if !(anchor.tsa_checked.unwrap_or(0) > 0 || ledger_checked) {
        return "saved";
    }
    if ledger.is_some_and(|r| r.ots_status.as_deref() == Some("upgraded") && r.btc_block.is_some()) {
        "confirmed"
    } else {
        "timestamped"
    }
}

/// Whether an anchor made a proof worth retrying or publishing: any token arrived.
fn has_tokens(anchor: &TrustedAnchor) -> bool {
    anchor.tsa_count > 0
}

/// Each snapshot is covered by the first anchored snapshot at or after it.
fn proof_infos(
    rows: &[SnapshotRow],
    anchors: &HashMap<String, TrustedAnchor>,
    published: &HashMap<String, PublishedProof>,
    endpoint: Option<&str>,
) -> HashMap<u64, ProofInfo> {
    let mut out = HashMap::new();
    let mut cover: Option<&TrustedAnchor> = None;
    for row in rows.iter().rev() {
        if let Some(a) = anchors.get(&row.manifest_hash.to_ascii_lowercase()) {
            // Only a proven anchor covers earlier snapshots; a failed one doesn't hide a good later one.
            if proof_state_of(a, published.get(&a.entry_id)) != "saved" {
                cover = Some(a);
            }
        }
        let info = match cover {
            Some(a) => {
                let p = published.get(&a.entry_id);
                let state = proof_state_of(a, p);
                let confirmed = state == "confirmed";
                let ledger = p.and_then(|p| p.ledger.as_ref());
                let effective_ots = if confirmed {
                    "upgraded".to_string()
                } else {
                    let mut best = a.ots_status.as_str();
                    if let Some(sent) = p.map(|p| p.sent_ots_status.as_str()) {
                        if ots_rank(sent) > ots_rank(best) {
                            best = sent;
                        }
                    }
                    if let Some(led) = ledger.and_then(|r| r.ots_status.as_deref()) {
                        if ots_rank(led) > ots_rank(best) {
                            best = led;
                        }
                    }
                    if best == "upgraded" {
                        "pending".to_string()
                    } else if best.is_empty() {
                        "provisional".to_string()
                    } else {
                        best.to_string()
                    }
                };
                let is_provisional = effective_ots == "provisional";
                ProofInfo {
                    state: state.to_string(),
                    anchor_entry_id: Some(a.entry_id.clone()),
                    anchored_at: Some(a.captured_ts.clone()),
                    tsa_count: a.tsa_checked.unwrap_or(0).max(ledger.map_or(0, |r| r.timestamps.len())),
                    btc_block: if confirmed { ledger.and_then(|r| r.btc_block) } else { None },
                    btc_time: if confirmed { ledger.and_then(|r| r.btc_time.clone()) } else { None },
                    public_seq: p.map(|p| p.seq),
                    public_url: match (p, endpoint) {
                        (Some(p), Some(e)) => Some(ledger::record_url(e, p.seq)),
                        _ => None,
                    },
                    ots_status: Some(effective_ots),
                    ots_reason: if is_provisional { a.ots_reason.clone() } else { None },
                    ots_retry_until_ms: if is_provisional { a.ots_retry_until_ms } else { None },
                    ots_error: if is_provisional { a.ots_error.clone() } else { None },
                }
            }
            None => saved_proof(),
        };
        out.insert(row.sequence, info);
    }
    out
}

fn summarize(row: &SnapshotRow, proof: ProofInfo, meta: Option<&SnapshotMeta>) -> SnapshotSummary {
    SnapshotSummary {
        id: row.id.clone(),
        sequence: row.sequence,
        taken_at: row.taken_at.clone(),
        parent_id: row.parent_id.clone(),
        manifest_hash: row.manifest_hash.clone(),
        file_count: row.file_count,
        added: row.added,
        modified: row.modified,
        removed: row.removed,
        total_bytes: row.total_bytes,
        proof,
        note: meta.and_then(|m| m.note.clone()),
        pinned: meta.is_some_and(|m| m.pinned),
    }
}

fn saved_proof() -> ProofInfo {
    ProofInfo {
        state: "saved".into(),
        anchor_entry_id: None,
        anchored_at: None,
        tsa_count: 0,
        btc_block: None,
        btc_time: None,
        public_seq: None,
        public_url: None,
        ots_status: None,
        ots_reason: None,
        ots_retry_until_ms: None,
        ots_error: None,
    }
}

// ============================================================================
// Commands
// ============================================================================

pub fn snapshot_workspace(path: String) -> Result<SnapshotResult, String> {
    let _guard = lock_store()?;
    snapshot_locked(&path)
}

/// `skipped` are the files and folders the newer version has but couldn't include. What
/// they held isn't known to be removed.
fn diff_manifests(prev: Option<&Manifest>, now: &[ManifestFile], skipped: &[SkippedFile]) -> (Vec<String>, Vec<String>, Vec<String>) {
    let before: HashMap<&str, &str> = prev
        .map(|m| m.files.iter().map(|f| (f.path.as_str(), f.sha256.as_str())).collect())
        .unwrap_or_default();
    let after: HashMap<&str, &str> = now.iter().map(|f| (f.path.as_str(), f.sha256.as_str())).collect();
    let skipped: HashSet<&str> = skipped.iter().map(|s| s.path.as_str()).collect();
    let was_skipped = |p: &str| {
        skipped.contains(p) || p.match_indices('/').any(|(i, _)| skipped.contains(&p[..i]))
    };
    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut removed = Vec::new();
    for (p, h) in &after {
        match before.get(p) {
            None => added.push((*p).to_string()),
            Some(old) if old != h => modified.push((*p).to_string()),
            _ => {}
        }
    }
    for p in before.keys() {
        if !after.contains_key(p) && !was_skipped(p) {
            removed.push((*p).to_string());
        }
    }
    added.sort();
    modified.sort();
    removed.sort();
    (added, modified, removed)
}

/// `prev` with the last known content of what it skipped but `skipped` doesn't, so that what was
/// deleted while it couldn't be read is noticed. `earlier` are the versions before it, newest first.
fn with_last_known(prev: Manifest, skipped: &[SkippedFile], mut earlier: impl Iterator<Item = Manifest>) -> Manifest {
    fn holds(outer: &str, p: &str) -> bool {
        p == outer || outer.is_empty() || p.strip_prefix(outer).is_some_and(|rest| rest.starts_with('/'))
    }
    let again: Vec<&SkippedFile> =
        prev.skipped.iter().filter(|s| !skipped.iter().any(|now| holds(&now.path, &s.path))).collect();
    let mut unknown: Vec<String> = again.iter().map(|s| s.path.clone()).collect();
    let mut known: BTreeMap<String, ManifestFile> = BTreeMap::new();
    while !unknown.is_empty() {
        let Some(m) = earlier.next() else { break };
        for f in m.files {
            if unknown.iter().any(|u| holds(u, &f.path)) {
                known.entry(f.path.clone()).or_insert(f);
            }
        }
        // What that version skipped too is looked for further back.
        unknown = m
            .skipped
            .iter()
            .flat_map(|s| {
                unknown.iter().filter_map(|u| {
                    if holds(u, &s.path) {
                        Some(s.path.clone())
                    } else {
                        holds(&s.path, u).then(|| u.clone())
                    }
                })
            })
            .collect();
    }
    // A file that was always too large was still there.
    for s in again.iter().filter(|s| s.reason != UNREADABLE) {
        known
            .entry(s.path.clone())
            .or_insert_with(|| ManifestFile { path: s.path.clone(), sha256: String::new(), size: s.size });
    }
    let mut prev = prev;
    let listed: HashSet<String> = prev.files.iter().map(|f| f.path.clone()).collect();
    prev.files.extend(known.into_values().filter(|f| !listed.contains(&f.path)));
    prev
}

/// The version at `rows`' end as the next one is compared with it.
fn comparable_manifest<R: std::borrow::Borrow<SnapshotRow>>(
    store: &Store,
    rows: &[R],
    skipped: &[SkippedFile],
) -> Result<Option<Manifest>, String> {
    let Some((last, before)) = rows.split_last() else { return Ok(None) };
    let earlier = before.iter().rev().map_while(|r| load_manifest(store, r.borrow().sequence).ok());
    Ok(Some(with_last_known(load_manifest(store, last.borrow().sequence)?, skipped, earlier)))
}

fn snapshot_locked(path: &str) -> Result<SnapshotResult, String> {
    let root = workspace_root(path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let prev = rows.last();

    let (files, skipped) = scan_folder(&store, &root)?;
    let unreadable: Vec<String> =
        skipped.iter().filter(|s| s.reason == UNREADABLE).map(|s| s.path.clone()).collect();
    if files.is_empty() && prev.is_none() {
        return Ok(SnapshotResult { created: false, snapshot: None, unreadable });
    }
    let tree_oid = build_tree(&store.repo, &files)?;
    let sequence = prev.map(|p| p.sequence + 1).unwrap_or(1);
    let manifest_files: Vec<ManifestFile> = files
        .iter()
        .map(|f| ManifestFile { path: f.path.clone(), sha256: f.sha256.clone(), size: f.size })
        .collect();
    let prev_manifest = comparable_manifest(&store, &rows, &skipped)?;
    let (added, modified, removed) = diff_manifests(prev_manifest.as_ref(), &manifest_files, &skipped);
    // The same files as before can still mean that others, unreadable until now, are gone.
    if prev.is_some_and(|p| p.tree_id == tree_oid.to_string()) && removed.is_empty() {
        return Ok(SnapshotResult { created: false, snapshot: None, unreadable });
    }
    let manifest = Manifest {
        v: MANIFEST_VERSION.to_string(),
        parent: prev.map(|p| p.manifest_hash.clone()).unwrap_or_else(|| GENESIS.to_string()),
        files: manifest_files,
        skipped,
    };
    let manifest_json = serialize_canonical_json(&serde_json::to_value(&manifest).map_err(|e| e.to_string())?);
    let manifest_hash = sha256_prefixed(manifest_json.as_bytes());

    let taken_at = now_iso();
    let sig = Signature::now("OAKe", "snapshots@oake.local").map_err(ge)?;
    let tree = store.repo.find_tree(tree_oid).map_err(ge)?;
    let parent_commit = match prev {
        Some(p) => Some(store.repo.find_commit(Oid::from_str(&p.id).map_err(ge)?).map_err(ge)?),
        None => None,
    };
    let parents: Vec<&git2::Commit> = parent_commit.iter().collect();
    let message = format!("OAKe snapshot {}\n\nmanifest {}\n", sequence, manifest_hash);
    let commit_oid = store.repo.commit(None, &sig, &sig, &message, &tree, &parents).map_err(ge)?;
    store
        .repo
        .reference("refs/heads/main", commit_oid, true, "oake snapshot")
        .map_err(ge)?;

    // The manifest is written before the row: the row is what makes the snapshot exist.
    write_atomic(&manifest_path(&store, sequence), manifest_json.as_bytes())?;
    let row = SnapshotRow {
        sequence,
        id: commit_oid.to_string(),
        parent_id: prev.map(|p| p.id.clone()),
        taken_at,
        manifest_hash,
        tree_id: tree_oid.to_string(),
        file_count: manifest.files.len(),
        added: added.len(),
        modified: modified.len(),
        removed: removed.len(),
        total_bytes: manifest.files.iter().map(|f| f.size).sum(),
    };
    append_row(&store, &row)?;
    Ok(SnapshotResult { created: true, snapshot: Some(summarize(&row, saved_proof(), None)), unreadable })
}

pub fn list_snapshots(path: String) -> Result<Vec<SnapshotSummary>, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let notes = read_snapshot_notes(&store);
    let endpoint = ledger::ledger_endpoint().ok();
    let published = endpoint.as_deref().map(|e| read_published(&store, e)).unwrap_or_default();
    let mut proofs = proof_infos(&rows, &read_trusted_anchors(&store)?, &published, endpoint.as_deref());
    Ok(rows
        .iter()
        .rev()
        .map(|r| {
            let meta = notes.get(&r.manifest_hash.to_ascii_lowercase());
            summarize(r, proofs.remove(&r.sequence).unwrap_or_else(saved_proof), meta)
        })
        .collect())
}

pub fn snapshot_changes(path: String, snapshot_id: String) -> Result<SnapshotChanges, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let row = find_row(&rows, &snapshot_id)?;
    let idx = rows
        .iter()
        .position(|r| r.id == row.id)
        .ok_or_else(|| format!("Snapshot not found: {}", snapshot_id))?;
    let manifest = load_manifest(&store, row.sequence)?;
    let prev = comparable_manifest(&store, &rows[..idx], &manifest.skipped)?;
    let (added, modified, removed) = diff_manifests(prev.as_ref(), &manifest.files, &manifest.skipped);
    Ok(SnapshotChanges { added, modified, removed })
}

pub fn anchor_workspace(path: String, offline: bool) -> Result<SnapshotAnchorResult, String> {
    // Timestamp servers can be slow, so while they are asked only this folder is held, and only
    // against being timestamped twice.
    let folder = sha256_prefixed(workspace_root(&path)?.to_string_lossy().as_bytes()).replace(':', "-");
    let _folder = lock_home_file(&get_oake_home()?.join("anchor-locks"), &format!("{folder}.lock"))?;
    let guard = lock_store()?;
    // Anchor the folder as it is now, not as it was at the last timer tick.
    snapshot_locked(&path)?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let Some(head) = rows.last() else {
        return Err("Nothing to timestamp yet: the folder has no files.".to_string());
    };
    let anchors = read_trusted_anchors(&store)?;
    let anchored_already = |hash: &str| anchors.get(&hash.to_ascii_lowercase()).map(has_tokens);
    // A save that got no timestamp is retried, unless the user chose offline mode.
    let head_anchor = anchors.get(&head.manifest_hash.to_ascii_lowercase());
    let head_done = match anchored_already(&head.manifest_hash) {
        Some(true) => offline || !head_anchor.is_some_and(|a| all_tokens_refused(&root, a)),
        Some(false) => offline,
        None => false,
    };
    if head_done {
        return Ok(SnapshotAnchorResult {
            anchored: false,
            entry_id: None,
            snapshot_id: Some(head.id.clone()),
            covers_snapshots: 0,
            ots_status: String::new(),
            tsas: Vec::new(),
            ots_reason: None,
            ots_rate_limited: false,
            ots_retry_after_secs: None,
            ots_retry_until_ms: None,
            ots_error: None,
            warnings: Vec::new(),
        });
    }
    let last_anchored_seq = rows
        .iter()
        .filter(|r| anchored_already(&r.manifest_hash) == Some(true))
        .map(|r| r.sequence)
        .max()
        .unwrap_or(0);
    let covers = rows.iter().filter(|r| r.sequence > last_anchored_seq).count();

    let (_, signing_key, _) = load_or_create_identity_internal()?;
    let client_ts = now_iso();
    let payload = PreparedFilePayload {
        relative_path: format!("snapshot-{:08}", head.sequence),
        artifact_hash: head.manifest_hash.clone(),
        canonicalization: MANIFEST_CANON.to_string(),
        signature: sign_artifact_payload(&signing_key, &head.manifest_hash, MANIFEST_CANON, &client_ts),
        client_ts,
        artifact_kind: "snapshot".to_string(),
        byte_size: head.total_bytes,
    };
    let repo_name = root.file_name().map(|s| s.to_string_lossy().to_string());
    let note = format!("snapshot #{} ({})", head.sequence, &head.id[..12.min(head.id.len())]);
    drop(store);
    drop(guard);
    let batch = anchor_prepared(&root, clean_path_string(&root), repo_name, vec![payload], Some(note), offline)?;
    let entry = batch.entries.first();
    if let Some(e) = entry {
        let is_provisional = e.ots_status == "provisional";
        let mut anchor = TrustedAnchor {
            manifest_hash: head.manifest_hash.clone(),
            entry_id: e.entry_id.clone(),
            bundle_path: e.bundle_path.clone(),
            captured_ts: e.captured_ts.clone(),
            tsa_count: e.tsa_count,
            ots_status: e.ots_status.clone(),
            tsa_checked: None,
            ots_reason: if is_provisional { batch.ots_reason.clone() } else { None },
            ots_retry_until_ms: if is_provisional { batch.ots_retry_until_ms } else { None },
            ots_error: if is_provisional { batch.ots_error.clone() } else { None },
        };
        anchor.tsa_checked = Some(checked_tokens(&root, &anchor));
        let _guard = lock_store()?;
        append_trusted_anchor(&open_store(&root)?, &anchor)?;
    }
    Ok(SnapshotAnchorResult {
        anchored: entry.is_some(),
        entry_id: entry.map(|e| e.entry_id.clone()),
        snapshot_id: Some(head.id.clone()),
        covers_snapshots: covers,
        ots_status: entry.map(|e| e.ots_status.clone()).unwrap_or_default(),
        tsas: entry.map(|e| e.tsas.clone()).unwrap_or_default(),
        ots_reason: batch.ots_reason,
        ots_rate_limited: batch.ots_rate_limited,
        ots_retry_after_secs: batch.ots_retry_after_secs,
        ots_retry_until_ms: batch.ots_retry_until_ms,
        ots_error: batch.ots_error,
        warnings: batch.warnings,
    })
}

/// The proof file of an anchor, read from the user's folder, or `None` unless it really is
/// that anchor's proof (same entry, same fingerprint, snapshot format).
fn anchor_bundle(root: &Path, a: &TrustedAnchor) -> Option<(PathBuf, ledger::BundleParts)> {
    let path = confined_proof_path(root, &a.entry_id, &a.bundle_path).ok()?;
    let parts = ledger::read_bundle(&fs::read(&path).ok()?).ok()?;
    parts.is_proof_of(&a.entry_id, &a.manifest_hash, MANIFEST_CANON).then_some((path, parts))
}

/// Whether every timestamp of an anchor fails its check, so it needs a new one. Older versions
/// saved such timestamps. One that this computer can't check isn't refused.
fn all_tokens_refused(root: &Path, a: &TrustedAnchor) -> bool {
    a.tsa_checked == Some(0)
        && anchor_bundle(root, a).is_some_and(|(_, parts)| ledger::all_tokens_refused(&parts))
}

/// Tokens in an anchor's proof file whose signature checks out. 0 if the file isn't its proof.
fn checked_tokens(root: &Path, a: &TrustedAnchor) -> usize {
    anchor_bundle(root, a).map(|(_, parts)| ledger::checked_token_count(&parts)).unwrap_or(0)
}

pub fn folder_settings(path: String) -> Result<FolderSettings, String> {
    let _guard = lock_store()?;
    let store = open_store(&workspace_root(&path)?)?;
    Ok(read_settings(&store))
}

pub fn set_folder_publish(path: String, publish: bool) -> Result<FolderSettings, String> {
    let _guard = lock_store()?;
    let store = open_store(&workspace_root(&path)?)?;
    let mut settings = read_settings(&store);
    settings.publish = Some(publish);
    write_atomic(
        &store.dir.join("settings.json"),
        serde_json::to_string(&settings).map_err(|e| e.to_string())?.as_bytes(),
    )?;
    Ok(settings)
}

pub fn set_folder_respect_gitignore(
    path: String,
    respect_gitignore: bool,
) -> Result<FolderSettings, String> {
    let _guard = lock_store()?;
    let store = open_store(&workspace_root(&path)?)?;
    let mut settings = read_settings(&store);
    settings.respect_gitignore = respect_gitignore;
    write_atomic(
        &store.dir.join("settings.json"),
        serde_json::to_string(&settings).map_err(|e| e.to_string())?.as_bytes(),
    )?;
    Ok(settings)
}

const MAX_PRIOR_PROOF_FILES: usize = 500;

/// Read-only lookup for an existing store belonging to `root` in `OAKE_HOME` without creating
/// any files or directories.
fn existing_store_dir(root: &Path) -> Option<PathBuf> {
    let repos = get_oake_home().ok()?.join("repos");
    if !repos.is_dir() {
        return None;
    }
    let root_str = root.to_string_lossy().to_string();
    if let Some(id) = read_repo_id(root) {
        let dir = repos.join(&id);
        if let Ok(owner) = fs::read_to_string(dir.join("root")) {
            if owner == root_str
                || read_repo_id(Path::new(&owner)).as_deref() != Some(id.as_str())
            {
                return Some(dir);
            }
        }
    }
    find_store_by_root(&repos, &root_str).map(|id| repos.join(id))
}

/// Cryptographically inspects `.oake/proofs/*.oake.zip` inside a folder without trusting
/// `.oake/index.jsonl` and without mutating the folder or `OAKE_HOME`.
///
/// Only bundles whose Ed25519 signature checks out (and whose verdict is not "failed") are
/// reported as verified proofs. Timestamp state is strictly "timestamped" (when at least one
/// RFC 3161 TSA token passes signature & digest verification) or "saved" — Bitcoin confirmation
/// is never claimed from a local file.
pub fn inspect_folder_proofs(path: String) -> Result<FolderPriorProofs, String> {
    let root = workspace_root(&path)?;

    // Read current store's known anchor entry IDs (read-only, under STORE_LOCK briefly).
    let (has_local_store, current_entry_ids) = {
        let _guard = lock_store()?;
        if let Some(store_dir) = existing_store_dir(&root) {
            let has_snaps = store_dir.join("snapshots.jsonl").is_file();
            let mut ids = HashSet::new();
            if let Ok(raw) = fs::read_to_string(store_dir.join("anchors.jsonl")) {
                for line in raw.lines().filter(|l| !l.trim().is_empty()) {
                    if let Ok(a) = serde_json::from_str::<TrustedAnchor>(line) {
                        ids.insert(a.entry_id);
                    }
                }
            }
            (has_snaps, ids)
        } else {
            (false, HashSet::new())
        }
    };

    let empty = FolderPriorProofs {
        found: false,
        verified_count: 0,
        earlier_count: 0,
        snapshot_proof_count: 0,
        file_proof_count: 0,
        owned_by_this_device: false,
        other_key_count: 0,
        unverified_count: 0,
        earliest_at: None,
        latest_at: None,
        has_local_store,
        proofs: Vec::new(),
    };

    // Symlink-confined check of `<root>/.oake/proofs`.
    let oake_dir = root.join(".oake");
    let proofs_dir = oake_dir.join("proofs");
    let is_real_dir = |p: &Path| {
        fs::symlink_metadata(p)
            .map(|m| m.file_type().is_dir())
            .unwrap_or(false)
    };
    if !is_real_dir(&oake_dir) || !is_real_dir(&proofs_dir) {
        return Ok(empty);
    }
    let expected_dir = root.join(".oake").join("proofs");
    let Ok(canon_proofs_dir) = fs::canonicalize(&proofs_dir) else {
        return Ok(empty);
    };
    if canon_proofs_dir != expected_dir {
        return Ok(empty);
    }

    let Ok(entries) = fs::read_dir(&proofs_dir) else {
        return Ok(empty);
    };
    let mut bundle_files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".oake.zip") {
            continue;
        }
        let abs = entry.path();
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > MAX_PROOF_BYTES {
            continue;
        }
        let Ok(resolved) = fs::canonicalize(&abs) else {
            continue;
        };
        if resolved.parent() != Some(expected_dir.as_path()) {
            continue;
        }
        bundle_files.push((name, resolved));
        if bundle_files.len() >= MAX_PRIOR_PROOF_FILES {
            break;
        }
    }
    bundle_files.sort_by(|a, b| a.0.cmp(&b.0));

    let local_pubkey = read_existing_pubkey();
    let mut proofs: Vec<PriorProofEntry> = Vec::new();
    let mut unverified_count = 0usize;

    for (bundle_file, abs_path) in bundle_files {
        let abs_str = clean_path_string(&abs_path);
        match verify_bundle(abs_str.clone(), None) {
            Ok(res) if res.signature_valid && res.verdict != "failed" => {
                let tsa_verified_count = res
                    .tsa_tokens
                    .iter()
                    .filter(|t| t.openssl_verified == Some(true) && t.digest_matches)
                    .count();
                let verified_tsa_time = res
                    .tsa_tokens
                    .iter()
                    .filter(|t| t.openssl_verified == Some(true) && t.digest_matches)
                    .filter_map(|t| t.gen_time.as_deref())
                    .map(one_line)
                    .filter(|s| !s.is_empty())
                    .min();
                let captured_at = verified_tsa_time.unwrap_or_else(|| {
                    let c = one_line(&res.client_ts);
                    if c.is_empty() {
                        one_line(&res.received_ts)
                    } else {
                        c
                    }
                });
                let kind = if res.canonicalization == MANIFEST_CANON {
                    "snapshot".to_string()
                } else {
                    "file".to_string()
                };
                let signed_by_this_device = local_pubkey
                    .as_deref()
                    .is_some_and(|pk| pk.eq_ignore_ascii_case(&res.user_pubkey));
                let proof_state = if tsa_verified_count > 0 {
                    "timestamped".to_string()
                } else {
                    "saved".to_string()
                };
                let entry_id = one_line(&res.entry_id);
                let in_current_store = current_entry_ids.contains(&entry_id);
                proofs.push(PriorProofEntry {
                    entry_id,
                    kind,
                    captured_at,
                    artifact_hash: one_line(&res.artifact_hash),
                    signed_by_this_device,
                    tsa_verified_count,
                    proof_state,
                    in_current_store,
                    bundle_file: one_line(&bundle_file),
                    bundle_path: abs_str,
                });
            }
            _ => {
                unverified_count += 1;
            }
        }
    }

    // Sort newest first by captured_at, with entry_id as deterministic tie-breaker.
    proofs.sort_by(|a, b| {
        b.captured_at
            .cmp(&a.captured_at)
            .then_with(|| b.entry_id.cmp(&a.entry_id))
    });

    let verified_count = proofs.len();
    let earlier_count = proofs.iter().filter(|p| !p.in_current_store).count();
    let snapshot_proof_count = proofs.iter().filter(|p| p.kind == "snapshot").count();
    let file_proof_count = proofs.iter().filter(|p| p.kind == "file").count();
    let owned_by_this_device = proofs.iter().any(|p| p.signed_by_this_device);
    let other_key_count = proofs.iter().filter(|p| !p.signed_by_this_device).count();
    let earliest_at = proofs.last().map(|p| p.captured_at.clone());
    let latest_at = proofs.first().map(|p| p.captured_at.clone());

    Ok(FolderPriorProofs {
        found: verified_count > 0,
        verified_count,
        earlier_count,
        snapshot_proof_count,
        file_proof_count,
        owned_by_this_device,
        other_key_count,
        unverified_count,
        earliest_at,
        latest_at,
        has_local_store,
        proofs,
    })
}

/// Most proofs published in one call, so a backlog can't use the key's daily allowance at once.
const MAX_PUBLISH_PER_SYNC: usize = 10;
/// How often a published proof's record is read back while Bitcoin is pending.
const RECORD_RECHECK_MS: u64 = 60 * 60 * 1000;

fn ots_rank(status: &str) -> u8 {
    match status {
        "provisional" => 1,
        "pending" => 2,
        "upgraded" => 3,
        _ => 0,
    }
}

/// Publishes this folder's timestamped proofs and moves their Bitcoin confirmation forward.
/// Does nothing over the network when `offline` is set or the folder isn't set to publish.
/// Network work happens outside the store lock so saving isn't held up.
pub fn sync_proofs(path: String, offline: bool) -> Result<SyncResult, String> {
    let endpoint = ledger::ledger_endpoint()?;
    let root = workspace_root(&path)?;
    let (anchors, mut published, settings) = {
        let _guard = lock_store()?;
        let store = open_store(&root)?;
        (read_trusted_anchors(&store)?, read_published(&store, &endpoint), read_settings(&store))
    };
    let mut anchors: Vec<TrustedAnchor> = anchors.into_values().collect();
    anchors.sort_by(|a, b| a.captured_ts.cmp(&b.captured_ts));

    // Anchors made before signatures were checked get checked once.
    let mut new_anchor_lines = Vec::new();
    for a in anchors.iter_mut().filter(|a| a.tsa_checked.is_none() && has_tokens(a)) {
        a.tsa_checked = Some(checked_tokens(&root, a));
        new_anchor_lines.push(a.clone());
    }

    let mut result = SyncResult {
        publish: settings.publish,
        published: 0,
        unpublished: 0,
        problem: None,
        ledger: endpoint.clone(),
        ots_submitted: 0,
        provisional: 0,
        ots_reason: None,
        ots_retry_after_secs: None,
        ots_retry_until_ms: None,
        ots_error: None,
    };
    let mut new_published = Vec::new();
    let candidate_indices: Vec<usize> = anchors
        .iter()
        .enumerate()
        .filter(|(_, a)| a.tsa_checked.unwrap_or(0) > 0)
        .map(|(i, _)| i)
        .collect();

    if !offline {
        let client = ledger::http_client()?;
        let now = now_ms();

        // Phase 1: Submit provisional proofs to an OTS calendar once cooldown/backoff clears.
        // Works for both published and private folders; stops on the first rate-limit/backoff.
        let mut ots_blocked = false;
        for &idx in &candidate_indices {
            if ots_blocked {
                break;
            }
            let a = &mut anchors[idx];
            let Some((bundle, parts)) = anchor_bundle(&root, a) else { continue };
            let current_ots = parts.entry_ots_status();
            if current_ots != "provisional" {
                if a.ots_status == "provisional" && ots_rank(&current_ots) > ots_rank(&a.ots_status) {
                    a.ots_status = current_ots;
                    a.ots_reason = None;
                    a.ots_retry_until_ms = None;
                    a.ots_error = None;
                    new_anchor_lines.push(a.clone());
                }
                continue;
            }
            match ledger::upgrade_bundle(&client, &bundle, (&a.entry_id, &a.manifest_hash, MANIFEST_CANON)) {
                Ok(UpgradeResult::Rewritten(status)) => {
                    result.ots_submitted += 1;
                    a.ots_status = status;
                    a.ots_reason = None;
                    a.ots_retry_until_ms = None;
                    a.ots_error = None;
                    new_anchor_lines.push(a.clone());
                }
                Ok(UpgradeResult::Blocked {
                    reason,
                    retry_after_secs,
                    retry_until_ms,
                    error,
                }) => {
                    let changed = a.ots_reason.as_deref() != Some(reason.as_str())
                        || a.ots_retry_until_ms != retry_until_ms
                        || a.ots_error != error;
                    a.ots_reason = Some(reason.clone());
                    a.ots_retry_until_ms = retry_until_ms;
                    a.ots_error = error.clone();
                    if changed {
                        new_anchor_lines.push(a.clone());
                    }
                    result.ots_reason = Some(reason);
                    result.ots_retry_after_secs = retry_after_secs;
                    result.ots_retry_until_ms = retry_until_ms;
                    result.ots_error = error;
                    ots_blocked = true;
                }
                Ok(UpgradeResult::Unchanged) | Err(_) => {}
            }
        }

        // Phase 2: Publish timestamped proofs to the ledger and poll pending proofs for Bitcoin confirmation.
        if settings.publish == Some(true) {
            for &idx in &candidate_indices {
                let a = &mut anchors[idx];
                // A proof file that isn't this anchor's proof is never upgraded or published.
                let Some((bundle, parts)) = anchor_bundle(&root, a) else { continue };
                let known = published.get(&a.entry_id).cloned();
                if known.as_ref().and_then(|p| p.ledger.as_ref()).and_then(|r| r.ots_status.as_deref()) == Some("upgraded") {
                    continue;
                }
                let mut current_ots = parts.entry_ots_status();
                if known.is_some() && current_ots == "pending" {
                    if let Ok(UpgradeResult::Rewritten(status)) = ledger::upgrade_bundle(&client, &bundle, (&a.entry_id, &a.manifest_hash, MANIFEST_CANON)) {
                        current_ots = status.clone();
                        if ots_rank(&status) > ots_rank(&a.ots_status) {
                            a.ots_status = status;
                            a.ots_reason = None;
                            a.ots_retry_until_ms = None;
                            a.ots_error = None;
                            new_anchor_lines.push(a.clone());
                        }
                    }
                }
                // Post when unpublished OR whenever local OTS progressed (e.g. provisional -> pending -> upgraded)
                // so the ledger deduplicates the same entry_id and upgrades its stored OTS record.
                let needs_post = match &known {
                    None => true,
                    Some(p) => ots_rank(&current_ots) > ots_rank(&p.sent_ots_status),
                };
                let mut record = known.clone();
                if needs_post {
                    if result.published >= MAX_PUBLISH_PER_SYNC {
                        break;
                    }
                    // Read again: an upgrade may have just rewritten it.
                    let Some((_, parts)) = anchor_bundle(&root, a) else { continue };
                    let proof = ledger::public_bundle(&parts)?;
                    match ledger::post_witness(&client, &endpoint, &proof) {
                        Ok(reply) => {
                            result.published += 1;
                            record = Some(PublishedProof {
                                entry_id: a.entry_id.clone(),
                                endpoint: endpoint.clone(),
                                seq: reply.seq,
                                user_pubkey: proof.user_pubkey.clone(),
                                published_at: now_iso(),
                                sent_ots_status: parts.entry_ots_status(),
                                ledger: known.as_ref().and_then(|p| p.ledger.clone()),
                                checked_at_ms: 0,
                            });
                        }
                        Err(problem) => {
                            result.problem = Some(problem);
                            break;
                        }
                    }
                }
                // Read the record back when something changed, or now and then while Bitcoin is pending.
                if let Some(mut rec) = record {
                    if needs_post || now.saturating_sub(rec.checked_at_ms) >= RECORD_RECHECK_MS {
                        match ledger::fetch_record(&client, &endpoint, rec.seq) {
                            Ok(found) => {
                                // Trust the record only if it is this proof, signed by this key.
                                rec.ledger = found.filter(|r| {
                                    r.entry_id == a.entry_id
                                        && r.public_key == rec.user_pubkey
                                        && r.artifact_hash.eq_ignore_ascii_case(&a.manifest_hash)
                                });
                                rec.checked_at_ms = now;
                            }
                            Err(problem) => {
                                if !needs_post {
                                    result.problem.get_or_insert(problem);
                                }
                            }
                        }
                        published.insert(rec.entry_id.clone(), rec.clone());
                        new_published.push(rec);
                    }
                }
            }
        }
    }
    result.unpublished = candidate_indices.iter().filter(|&&i| !published.contains_key(&anchors[i].entry_id)).count();
    result.provisional = candidate_indices
        .iter()
        .filter(|&&i| {
            let a = &anchors[i];
            let sent = published.get(&a.entry_id).map(|p| p.sent_ots_status.as_str()).unwrap_or("");
            ots_rank(&a.ots_status).max(ots_rank(sent)) <= ots_rank("provisional")
        })
        .count();

    if !new_anchor_lines.is_empty() || !new_published.is_empty() {
        let _guard = lock_store()?;
        let store = open_store(&root)?;
        for a in &new_anchor_lines {
            append_trusted_anchor(&store, a)?;
        }
        for p in &new_published {
            append_jsonl(&store, "published.jsonl", p)?;
        }
    }
    Ok(result)
}

fn safe_component(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && !name.contains(':')
}

fn write_out(
    repo: &Repository,
    tree: &git2::Tree,
    dest: &Path,
    prefix: &str,
    expected: &HashMap<&str, &str>,
    depth: usize,
    count: &mut usize,
) -> Result<(), String> {
    if depth > MAX_TREE_DEPTH {
        return Err("Snapshot folder structure is too deep.".to_string());
    }
    for entry in tree.iter() {
        let name = entry.name().ok_or("A file name in this snapshot is not valid text.")?;
        if !safe_component(name) {
            return Err(format!("Refusing to restore unsafe file name: {}", name));
        }
        let rel = if prefix.is_empty() { name.to_string() } else { format!("{}/{}", prefix, name) };
        match entry.kind() {
            Some(ObjectType::Blob) => {
                let blob = repo.find_blob(entry.id()).map_err(ge)?;
                let sha = sha256_prefixed(blob.content());
                if expected.get(rel.as_str()) != Some(&sha.as_str()) {
                    return Err(format!("Stored copy of {} no longer matches its snapshot.", rel));
                }
                fs::write(dest.join(name), blob.content())
                    .map_err(|e| format!("Failed to write {}: {}", rel, e))?;
                *count += 1;
            }
            Some(ObjectType::Tree) => {
                let sub = repo.find_tree(entry.id()).map_err(ge)?;
                let sub_dir = dest.join(name);
                fs::create_dir_all(&sub_dir)
                    .map_err(|e| format!("Failed to create {}: {}", rel, e))?;
                write_out(repo, &sub, &sub_dir, &rel, expected, depth + 1, count)?;
            }
            _ => {}
        }
    }
    Ok(())
}

/// Always restores into a new folder. The user's own folder is never overwritten.
pub fn restore_snapshot(
    path: String,
    snapshot_id: String,
    destination: String,
) -> Result<RestoreResult, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let row = find_row(&rows, &snapshot_id)?;
    let manifest = load_manifest(&store, row.sequence)?;

    let dest = expand_user_path(&destination, dirs::home_dir().as_deref());
    if dest.exists() {
        let empty = dest.is_dir() && fs::read_dir(&dest).map(|mut d| d.next().is_none()).unwrap_or(false);
        if !empty {
            return Err("Choose a new or empty folder to restore into.".to_string());
        }
    }
    fs::create_dir_all(&dest).map_err(|e| format!("Failed to create {}: {}", dest.display(), e))?;
    let dest_canon = fs::canonicalize(&dest).map_err(|e| e.to_string())?;
    if dest_canon.starts_with(&root) {
        let _ = fs::remove_dir(&dest_canon);
        return Err("Restore into a folder outside the protected folder.".to_string());
    }

    let commit = store.repo.find_commit(Oid::from_str(&row.id).map_err(ge)?).map_err(ge)?;
    let tree = commit.tree().map_err(ge)?;
    let expected: HashMap<&str, &str> =
        manifest.files.iter().map(|f| (f.path.as_str(), f.sha256.as_str())).collect();
    let mut count = 0usize;
    write_out(&store.repo, &tree, &dest_canon, "", &expected, 0, &mut count)?;
    if count != manifest.files.len() {
        return Err("The stored snapshot is missing files.".to_string());
    }
    Ok(RestoreResult { destination: clean_path_string(&dest_canon), files_restored: count })
}

// ============================================================================
// Replay export and verification
// ============================================================================

fn zip_add(zip: &mut ZipWriter<fs::File>, name: &str, bytes: &[u8], store_raw: bool) -> Result<(), String> {
    let method = if store_raw { CompressionMethod::Stored } else { CompressionMethod::Deflated };
    zip.start_file(name, SimpleFileOptions::default().compression_method(method))
        .map_err(|e| format!("Failed to write replay: {}", e))?;
    zip.write_all(bytes).map_err(|e| format!("Failed to write replay: {}", e))
}

pub fn export_replay(
    path: String,
    from_snapshot_id: Option<String>,
    to_snapshot_id: Option<String>,
    destination_file: String,
) -> Result<ReplayExportResult, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    if rows.is_empty() {
        return Err("There are no snapshots to replay yet.".to_string());
    }
    let from_idx = match from_snapshot_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => {
            let row = find_row(&rows, id)?;
            rows.iter()
                .position(|r| r.id == row.id)
                .ok_or_else(|| format!("Snapshot not found: {}", id))?
        }
        None => 0,
    };
    let to_idx = match to_snapshot_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => {
            let row = find_row(&rows, id)?;
            rows.iter()
                .position(|r| r.id == row.id)
                .ok_or_else(|| format!("Snapshot not found: {}", id))?
        }
        None => rows.len() - 1,
    };
    if from_idx > to_idx {
        return Err("The replay range ends before it starts.".to_string());
    }
    let selected = &rows[from_idx..=to_idx];

    let dest = expand_user_path(&destination_file, dirs::home_dir().as_deref());
    if dest.exists() {
        return Err("A file with that name already exists. Choose another name.".to_string());
    }

    // Git history for the range.
    let mut walk = store.repo.revwalk().map_err(ge)?;
    walk.push(Oid::from_str(&selected[selected.len() - 1].id).map_err(ge)?).map_err(ge)?;
    if let Some(parent) = selected[0].parent_id.as_deref() {
        walk.hide(Oid::from_str(parent).map_err(ge)?).map_err(ge)?;
    }
    let mut builder = store.repo.packbuilder().map_err(ge)?;
    builder.insert_walk(&mut walk).map_err(ge)?;
    let mut pack = git2::Buf::new();
    builder.write_buf(&mut pack).map_err(ge)?;

    // Proofs whose anchored snapshot is inside the range.
    let anchors = read_trusted_anchors(&store)?;
    let mut proofs: Vec<(String, String, Vec<u8>)> = Vec::new();
    for row in selected {
        if let Some(a) = anchors.get(&row.manifest_hash.to_ascii_lowercase()) {
            let bytes = fs::read(confined_proof_path(&root, &a.entry_id, &a.bundle_path)?)
                .map_err(|e| format!("Failed to read proof {}: {}", a.entry_id, e))?;
            proofs.push((a.entry_id.clone(), a.manifest_hash.clone(), bytes));
        }
    }

    let snapshots_json: Vec<serde_json::Value> = selected
        .iter()
        .map(|r| {
            json!({
                "sequence": r.sequence, "id": r.id, "parent_id": r.parent_id,
                "taken_at": r.taken_at, "manifest_hash": r.manifest_hash,
                "tree_id": r.tree_id, "manifest_file": format!("manifests/{}", manifest_file_name(r.sequence)),
            })
        })
        .collect();
    let anchors_json: Vec<serde_json::Value> = proofs
        .iter()
        .map(|(id, hash, _)| json!({ "entry_id": id, "artifact_hash": hash, "file": format!("proofs/{}.oake.zip", id) }))
        .collect();
    // Collect any bridge manifests spanning pruned intermediate snapshots inside `selected`.
    let mut bridge_seqs: Vec<u64> = Vec::new();
    for pair in selected.windows(2) {
        if pair[1].sequence > pair[0].sequence + 1 {
            for seq in (pair[0].sequence + 1)..pair[1].sequence {
                bridge_seqs.push(seq);
            }
        }
    }
    let bridge_json: Vec<serde_json::Value> = bridge_seqs
        .iter()
        .map(|&seq| json!({ "sequence": seq, "manifest_file": format!("manifests/{}", manifest_file_name(seq)) }))
        .collect();

    let mut replay_obj = json!({
        "version": REPLAY_VERSION,
        "workspace": root.file_name().map(|s| s.to_string_lossy().to_string()),
        "created_at": format_iso_millis(chrono::Utc::now()),
        "snapshots": snapshots_json,
        "anchors": anchors_json,
    });
    if !bridge_json.is_empty() {
        replay_obj["bridge_manifests"] = serde_json::Value::Array(bridge_json);
    }
    let replay_json = replay_obj;

    let tmp = dest.with_extension("partial");
    let file = fs::File::create(&tmp).map_err(|e| format!("Failed to create {}: {}", tmp.display(), e))?;
    let mut zip = ZipWriter::new(file);
    zip_add(&mut zip, "replay.json", serde_json::to_string_pretty(&replay_json).map_err(|e| e.to_string())?.as_bytes(), false)?;
    zip_add(&mut zip, "history.pack", &pack, true)?;
    for r in selected {
        let bytes = fs::read(manifest_path(&store, r.sequence))
            .map_err(|e| format!("Failed to read manifest {}: {}", r.sequence, e))?;
        zip_add(&mut zip, &format!("manifests/{}", manifest_file_name(r.sequence)), &bytes, false)?;
    }
    for seq in &bridge_seqs {
        let bytes = fs::read(manifest_path(&store, *seq))
            .map_err(|e| format!("Failed to read bridge manifest {}: {}", seq, e))?;
        zip_add(&mut zip, &format!("manifests/{}", manifest_file_name(*seq)), &bytes, false)?;
    }
    for (id, _, bytes) in &proofs {
        zip_add(&mut zip, &format!("proofs/{}.oake.zip", id), bytes, true)?;
    }
    zip.finish().map_err(|e| format!("Failed to finish replay: {}", e))?;
    fs::rename(&tmp, &dest).map_err(|e| format!("Failed to save replay: {}", e))?;
    let bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    Ok(ReplayExportResult { path: clean_path_string(&dest), snapshots: selected.len(), bytes })
}

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Most bytes one replay may unpack in all: the history plus 2 GiB for manifests and proofs.
const MAX_REPLAY_UNPACKED_BYTES: u64 = MAX_PACK_BYTES + 2 * 1024 * 1024 * 1024;

/// Reads a replay's entries. Each entry is read at most once and all of them together
/// unpack to at most MAX_REPLAY_UNPACKED_BYTES, so a replay.json that names the same
/// entry many times, or entries that unpack to far more than they take up, can't run away.
struct ReplayReader {
    archive: ZipArchive<Cursor<Vec<u8>>>,
    seen: HashSet<String>,
    left: u64,
}

impl ReplayReader {
    fn new(archive: ZipArchive<Cursor<Vec<u8>>>) -> Self {
        ReplayReader { archive, seen: HashSet::new(), left: MAX_REPLAY_UNPACKED_BYTES }
    }

    fn read(&mut self, name: &str, limit: u64) -> Result<Vec<u8>, String> {
        if !self.seen.insert(name.to_string()) {
            return Err("the replay is damaged: it names the same file twice".to_string());
        }
        if self.left == 0 {
            return Err("the replay unpacks to more than OAKe will check".to_string());
        }
        let file = self.archive.by_name(name).map_err(|_| format!("The replay is missing {}.", name))?;
        let data = read_limited(file, limit.min(self.left))?;
        self.left = self.left.saturating_sub(data.len() as u64);
        Ok(data)
    }
}

fn collect_tree(
    repo: &Repository,
    tree: &git2::Tree,
    prefix: &str,
    depth: usize,
    out: &mut Vec<ManifestFile>,
    budget: &mut usize,
) -> Result<(), String> {
    if depth > MAX_TREE_DEPTH {
        return Err("folder structure is too deep".to_string());
    }
    for entry in tree.iter() {
        // A tree can point at the same subtree many times, so depth alone does not bound
        // the walk. The manifest says how many files there should be; allow only that much.
        if *budget == 0 {
            return Err("the history holds more entries than the manifest lists".to_string());
        }
        *budget -= 1;
        let name = entry.name().ok_or("a file name is not valid text")?;
        let rel = if prefix.is_empty() { name.to_string() } else { format!("{}/{}", prefix, name) };
        match entry.kind() {
            Some(ObjectType::Blob) => {
                let blob = repo.find_blob(entry.id()).map_err(|_| format!("{} is missing from the history", rel))?;
                out.push(ManifestFile { path: rel, sha256: sha256_prefixed(blob.content()), size: blob.size() as u64 });
            }
            Some(ObjectType::Tree) => {
                let sub = repo.find_tree(entry.id()).map_err(|_| format!("{} is missing from the history", rel))?;
                collect_tree(repo, &sub, &rel, depth + 1, out, budget)?;
            }
            _ => {}
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct ReplaySnapshotRef {
    sequence: u64,
    id: String,
    manifest_hash: String,
    manifest_file: String,
}

#[derive(Deserialize)]
struct ReplayAnchorRef {
    artifact_hash: String,
    file: String,
}

#[derive(Deserialize)]
struct ReplayBridgeRef {
    sequence: u64,
    manifest_file: String,
}

#[derive(Deserialize)]
struct ReplayFile {
    version: String,
    snapshots: Vec<ReplaySnapshotRef>,
    anchors: Vec<ReplayAnchorRef>,
    #[serde(default)]
    bridge_manifests: Vec<ReplayBridgeRef>,
}

pub fn verify_replay(replay_path: String) -> Result<ReplayVerifyResult, String> {
    isolate_git();
    let abs = expand_user_path(&replay_path, dirs::home_dir().as_deref());
    if !abs.is_file() {
        return Err(format!("Replay file not found: {}", replay_path));
    }
    let bytes = fs::read(&abs).map_err(|e| format!("Failed to read {}: {}", abs.display(), e))?;
    let archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| "This is not a replay file.".to_string())?;
    let mut archive = ReplayReader::new(archive);
    let replay: ReplayFile = serde_json::from_slice(&archive.read("replay.json", MAX_JSON_BYTES)?)
        .map_err(|_| "The replay file is damaged.".to_string())?;
    if replay.version != REPLAY_VERSION {
        return Err("This replay was made by a newer version of OAKe.".to_string());
    }
    if replay.snapshots.is_empty() {
        return Err("The replay contains no snapshots.".to_string());
    }
    // Each anchor covers a different snapshot, so there can't be more anchors than snapshots.
    if replay.anchors.len() > replay.snapshots.len() {
        return Err("The replay file is damaged.".to_string());
    }

    let tmp = TempDir(std::env::temp_dir().join(format!("oake-replay-{}", generate_ulid_at(now_ms()).to_ascii_lowercase())));
    fs::create_dir_all(&tmp.0).map_err(|e| e.to_string())?;
    let repo = Repository::init_bare(tmp.0.join("git")).map_err(ge)?;
    let pack = archive.read("history.pack", MAX_PACK_BYTES)?;
    {
        let odb = repo.odb().map_err(ge)?;
        let mut writer = odb.packwriter().map_err(ge)?;
        writer.write_all(&pack).map_err(|e| format!("The history in this replay is damaged: {}", e))?;
        writer.commit().map_err(|_| "The history in this replay is damaged.".to_string())?;
    }

    // Which anchor proofs exist, keyed by the manifest hash they cover.
    let mut anchor_by_hash: HashMap<String, &ReplayAnchorRef> = HashMap::new();
    for a in &replay.anchors {
        if anchor_by_hash.insert(a.artifact_hash.to_ascii_lowercase(), a).is_some() {
            return Err("The replay file is damaged.".to_string());
        }
    }

    // Verify each anchor bundle once.
    struct AnchorCheck {
        failed: Option<String>,
        state: &'static str,
    }
    let mut anchor_checks: HashMap<String, AnchorCheck> = HashMap::new();
    for (i, a) in replay.anchors.iter().enumerate() {
        let check = match archive.read(&a.file, MAX_PROOF_BYTES) {
            Err(e) => AnchorCheck { failed: Some(e), state: "saved" },
            Ok(data) => {
                let p = tmp.0.join(format!("proof-{}.oake.zip", i));
                fs::write(&p, &data).map_err(|e| e.to_string())?;
                drop(data);
                let verified = verify_bundle(p.to_string_lossy().to_string(), None);
                let _ = fs::remove_file(&p);
                match verified {
                    Err(e) => AnchorCheck { failed: Some(e), state: "saved" },
                    Ok(res) if res.verdict == "failed" => {
                        AnchorCheck { failed: Some(format!("timestamp proof failed: {}", res.conclusion)), state: "saved" }
                    }
                    Ok(res) if !res.artifact_hash.eq_ignore_ascii_case(&a.artifact_hash) || res.canonicalization != MANIFEST_CANON => {
                        AnchorCheck { failed: Some("a timestamp proof does not belong to this snapshot".to_string()), state: "saved" }
                    }
                    Ok(res) => {
                        // Only a token whose signature was checked counts, and a Bitcoin
                        // attestation is never reported: it is not checked against a block.
                        let checked = res
                            .tsa_tokens
                            .iter()
                            .any(|t| t.openssl_verified == Some(true) && t.digest_matches);
                        let state = if checked { "timestamped" } else { "saved" };
                        AnchorCheck { failed: None, state }
                    }
                }
            }
        };
        anchor_checks.insert(a.artifact_hash.to_ascii_lowercase(), check);
    }

    // Walk snapshots newest to oldest to find each one's covering anchor.
    let mut ordered: Vec<&ReplaySnapshotRef> = replay.snapshots.iter().collect();
    ordered.sort_by_key(|s| s.sequence);
    let mut cover_for: HashMap<u64, String> = HashMap::new();
    let mut cover: Option<String> = None;
    for s in ordered.iter().rev() {
        let key = s.manifest_hash.to_ascii_lowercase();
        if anchor_by_hash.contains_key(&key) {
            cover = Some(key);
        }
        if let Some(c) = &cover {
            cover_for.insert(s.sequence, c.clone());
        }
    }

    let mut bridge_raws: HashMap<u64, Vec<u8>> = HashMap::new();
    for b in &replay.bridge_manifests {
        if !b.manifest_file.starts_with("manifests/") {
            return Err("The replay file is damaged.".to_string());
        }
        let raw = archive.read(&b.manifest_file, MAX_JSON_BYTES)?;
        if bridge_raws.insert(b.sequence, raw).is_some() {
            return Err("The replay file is damaged.".to_string());
        }
    }

    let mut checks = Vec::with_capacity(ordered.len());
    let mut prev: Option<&ReplaySnapshotRef> = None;
    for s in &ordered {
        let mut problem: Option<String> = None;
        let result = (|| -> Result<(), String> {
            if !s.manifest_file.starts_with("manifests/") {
                return Err("the replay is damaged".to_string());
            }
            let raw = archive.read(&s.manifest_file, MAX_JSON_BYTES)?;
            if !sha256_prefixed(&raw).eq_ignore_ascii_case(&s.manifest_hash) {
                return Err("the manifest was changed after it was recorded".to_string());
            }
            let manifest: Manifest = serde_json::from_slice(&raw).map_err(|_| "the manifest is damaged".to_string())?;
            if let Some(p) = prev {
                verify_manifest_bridge(
                    p.sequence,
                    &p.manifest_hash,
                    s.sequence,
                    &manifest.parent,
                    |seq| {
                        bridge_raws
                            .get(&seq)
                            .cloned()
                            .ok_or_else(|| "a snapshot is missing from the replay".to_string())
                    },
                )?;
            }
            let oid = Oid::from_str(&s.id).map_err(|_| "the history is damaged".to_string())?;
            let commit = repo.find_commit(oid).map_err(|_| "this snapshot is missing from the history".to_string())?;
            let tree = commit.tree().map_err(|_| "this snapshot is missing from the history".to_string())?;
            let mut actual = Vec::new();
            let mut budget = manifest.files.len().saturating_mul(2).saturating_add(16);
            collect_tree(&repo, &tree, "", 0, &mut actual, &mut budget)?;
            actual.sort_by(|a, b| a.path.cmp(&b.path));
            let mut expected = manifest.files.clone();
            expected.sort_by(|a, b| a.path.cmp(&b.path));
            if actual.len() != expected.len() {
                return Err("the saved files do not match the manifest".to_string());
            }
            for (a, e) in actual.iter().zip(expected.iter()) {
                if a != e {
                    return Err(format!("{} does not match what was recorded", e.path));
                }
            }
            Ok(())
        })();
        if let Err(e) = result {
            problem = Some(e);
        }
        let mut state = "saved";
        if problem.is_none() {
            if let Some(c) = cover_for.get(&s.sequence).and_then(|k| anchor_checks.get(k)) {
                match &c.failed {
                    Some(reason) => problem = Some(reason.clone()),
                    None => state = c.state,
                }
            }
        }
        checks.push(ReplaySnapshotCheck {
            id: s.id.clone(),
            sequence: s.sequence,
            ok: problem.is_none(),
            reason: problem,
            proof_state: state.to_string(),
        });
        prev = Some(s);
    }

    let total = checks.len();
    let good = checks.iter().filter(|c| c.ok).count();
    let covered = checks.iter().filter(|c| c.ok && c.proof_state != "saved").count();
    let ok = good == total;
    let summary = if ok {
        format!(
            "All {} snapshots match what was recorded. {} {} covered by a timestamp.",
            total,
            covered,
            if covered == 1 { "is" } else { "are" }
        )
    } else {
        format!("{} of {} snapshots could not be verified.", total - good, total)
    };
    Ok(ReplayVerifyResult { ok, snapshots: checks, summary })
}

// ============================================================================
// Desktop companion helpers: cadence, notes/pins, ignore rules, exports, relink
// ============================================================================

/// Sets an optional per-folder proof interval override in hours (`None` = use global schedule,
/// `Some(0)` = manual only, or `Some(1 | 6 | 12 | 24)`).
pub fn set_folder_interval(path: String, hours: Option<u32>) -> Result<FolderSettings, String> {
    if let Some(h) = hours {
        if !matches!(h, 0 | 1 | 6 | 12 | 24) {
            return Err("Proof interval must be off (0) or 1, 6, 12, or 24 hours.".to_string());
        }
    }
    let _guard = lock_store()?;
    let store = open_store(&workspace_root(&path)?)?;
    let mut settings = read_settings(&store);
    settings.proof_interval_hours = hours;
    write_atomic(
        &store.dir.join("settings.json"),
        serde_json::to_string(&settings).map_err(|e| e.to_string())?.as_bytes(),
    )?;
    Ok(settings)
}

/// Attaches a user note and/or pin bookmark to a version. Pinned and noted versions are never pruned.
pub fn set_snapshot_meta(
    path: String,
    snapshot_id: String,
    note: Option<String>,
    pinned: Option<bool>,
) -> Result<SnapshotSummary, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let row = find_row(&rows, &snapshot_id)?;
    let mut notes = read_snapshot_notes(&store);
    let key = row.manifest_hash.to_ascii_lowercase();
    let entry = notes.entry(key.clone()).or_default();
    if let Some(raw_note) = note {
        let cleaned: String = raw_note
            .trim()
            .chars()
            .filter(|&c| c != '\0' && (c >= ' ' || c == '\t'))
            .take(240)
            .collect();
        entry.note = if cleaned.is_empty() { None } else { Some(cleaned) };
    }
    if let Some(pin) = pinned {
        entry.pinned = pin;
    }
    let updated_meta = entry.clone();
    if !updated_meta.pinned && updated_meta.note.is_none() {
        notes.remove(&key);
    }
    write_snapshot_notes(&store, &notes)?;

    let endpoint = ledger::ledger_endpoint().ok();
    let published = endpoint.as_deref().map(|e| read_published(&store, e)).unwrap_or_default();
    let mut proofs = proof_infos(&rows, &read_trusted_anchors(&store)?, &published, endpoint.as_deref());
    Ok(summarize(
        row,
        proofs.remove(&row.sequence).unwrap_or_else(saved_proof),
        notes.get(&key),
    ))
}

fn preview_ignore_walk(
    root: &Path,
    dir: &Path,
    rel_dir: &str,
    matcher: &IgnoreMatcher,
    depth: usize,
    tracked: &mut usize,
    ignored: &mut usize,
    samples: &mut Vec<String>,
    budget: &mut usize,
) {
    if depth > MAX_TREE_DEPTH || *budget == 0 {
        return;
    }
    let mut local_matcher = matcher.clone();
    if !rel_dir.is_empty() {
        local_matcher.load_dir(dir, rel_dir);
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        let name = entry.file_name().to_string_lossy().to_string();
        if crate::ignore::is_always_ignored_dir(&name) {
            continue;
        }
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        let rel = if rel_dir.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", rel_dir, name)
        };
        if meta.is_dir() {
            if local_matcher.is_ignored(&rel, &name, true, false) {
                *ignored += 1;
                if samples.len() < 40 {
                    samples.push(format!("{}/", rel));
                }
            } else {
                preview_ignore_walk(root, &p, &rel, &local_matcher, depth + 1, tracked, ignored, samples, budget);
            }
        } else if meta.is_file() {
            if local_matcher.is_ignored(&rel, &name, false, false) {
                *ignored += 1;
                if samples.len() < 40 {
                    samples.push(rel);
                }
            } else {
                *tracked += 1;
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderEntry {
    /// Path relative to the folder, `/` separated.
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderListing {
    pub entries: Vec<FolderEntry>,
    /// True when the folder had more entries than the listing cap.
    pub truncated: bool,
}

const LIST_FILES_CAP: usize = 5000;

fn list_files_walk(dir: &Path, rel_dir: &str, matcher: &IgnoreMatcher, depth: usize, out: &mut Vec<FolderEntry>, truncated: &mut bool) {
    if depth > MAX_TREE_DEPTH || *truncated {
        return;
    }
    let mut local = matcher.clone();
    if !rel_dir.is_empty() {
        local.load_dir(dir, rel_dir);
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if crate::ignore::is_always_ignored_dir(&name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") };
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            continue;
        }
        if local.is_ignored(&rel, &name, is_dir, false) {
            continue;
        }
        if out.len() >= LIST_FILES_CAP {
            *truncated = true;
            return;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(FolderEntry { path: rel.clone(), name, is_dir, size: if is_dir { 0 } else { meta.len() }, modified_ms });
        if is_dir {
            list_files_walk(&entry.path(), &rel, &local, depth + 1, out, truncated);
        }
    }
}

/// The files OAKe tracks in a protected folder (ignore rules applied), for the folder view.
pub fn list_folder_files(path: String) -> Result<FolderListing, String> {
    let root = workspace_root(&path)?;
    let respect = {
        let _guard = lock_store()?;
        read_settings(&open_store(&root)?).respect_gitignore
    };
    let matcher = IgnoreMatcher::new(&root, respect);
    let mut entries = Vec::new();
    let mut truncated = false;
    list_files_walk(&root, "", &matcher, 0, &mut entries, &mut truncated);
    Ok(FolderListing { entries, truncated })
}

pub fn get_folder_ignore_rules(path: String) -> Result<FolderIgnoreInfo, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let settings = read_settings(&store);
    let oakeignore_path = root.join(".oakeignore");
    let oakeignore_exists = fs::symlink_metadata(&oakeignore_path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false);
    let oakeignore_content = if oakeignore_exists {
        fs::read_to_string(&oakeignore_path).unwrap_or_default()
    } else {
        String::new()
    };
    let has_gitignore = fs::symlink_metadata(root.join(".gitignore"))
        .map(|m| m.file_type().is_file())
        .unwrap_or(false);

    let matcher = IgnoreMatcher::new(&root, settings.respect_gitignore);
    let mut tracked_count = 0usize;
    let mut ignored_count = 0usize;
    let mut sample_ignored_paths = Vec::new();
    let mut budget = 6000usize;
    preview_ignore_walk(
        &root,
        &root,
        "",
        &matcher,
        0,
        &mut tracked_count,
        &mut ignored_count,
        &mut sample_ignored_paths,
        &mut budget,
    );

    Ok(FolderIgnoreInfo {
        respect_gitignore: settings.respect_gitignore,
        has_gitignore,
        oakeignore_exists,
        oakeignore_content,
        default_ignored_dirs: vec![
            "node_modules".into(), "target".into(), "dist".into(), "build".into(),
            ".venv".into(), "venv".into(), "__pycache__".into(), ".next".into(),
            ".cache".into(), "DerivedData".into(), "Pods".into(), ".gradle".into(),
            "coverage".into(), ".idea".into(),
        ],
        default_ignored_files: vec![
            ".DS_Store".into(), "Thumbs.db".into(), "~$*".into(), ".~lock.*".into(),
            "*.tmp".into(), "*.swp".into(), "*.pyc".into(),
        ],
        sample_ignored_paths,
        ignored_count,
        tracked_count,
    })
}

pub fn save_folder_ignore_rules(
    path: String,
    oakeignore_content: String,
    respect_gitignore: bool,
) -> Result<FolderIgnoreInfo, String> {
    {
        let _guard = lock_store()?;
        let root = workspace_root(&path)?;
        let store = open_store(&root)?;
        let mut settings = read_settings(&store);
        settings.respect_gitignore = respect_gitignore;
        write_atomic(
            &store.dir.join("settings.json"),
            serde_json::to_string(&settings).map_err(|e| e.to_string())?.as_bytes(),
        )?;

        let oakeignore_path = root.join(".oakeignore");
        if let Ok(meta) = fs::symlink_metadata(&oakeignore_path) {
            if meta.file_type().is_symlink() {
                return Err("Refusing to overwrite symlinked .oakeignore file.".to_string());
            }
        }
        let normalized = oakeignore_content.replace("\r\n", "\n");
        if normalized.trim().is_empty() {
            if oakeignore_path.exists() {
                fs::remove_file(&oakeignore_path)
                    .map_err(|e| format!("Failed to remove .oakeignore: {}", e))?;
            }
        } else {
            let final_text = if normalized.ends_with('\n') {
                normalized
            } else {
                format!("{}\n", normalized)
            };
            write_atomic(&oakeignore_path, final_text.as_bytes())?;
        }
    }
    get_folder_ignore_rules(path)
}

/// Copies the verified `.oake.zip` proof bundle covering `snapshot_id` to `destination_file`
/// (privacy-preserving: contains only the proof bundle, never source files).
pub fn export_proof_bundle(
    path: String,
    snapshot_id: String,
    destination_file: String,
) -> Result<String, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let row = find_row(&rows, &snapshot_id)?;
    let anchors = read_trusted_anchors(&store)?;
    let endpoint = ledger::ledger_endpoint().ok();
    let published = endpoint.as_deref().map(|e| read_published(&store, e)).unwrap_or_default();
    let proofs = proof_infos(&rows, &anchors, &published, endpoint.as_deref());
    let proof = proofs
        .get(&row.sequence)
        .ok_or_else(|| "This version has not been proven yet.".to_string())?;
    let entry_id = proof
        .anchor_entry_id
        .as_deref()
        .ok_or_else(|| "This version has not been proven yet.".to_string())?;
    let anchor = anchors
        .values()
        .find(|a| a.entry_id == entry_id)
        .ok_or_else(|| "The proof record for this version was not found.".to_string())?;
    let (bundle_path, _) = anchor_bundle(&root, anchor)
        .ok_or_else(|| "The proof file inside this folder is missing or could not be verified.".to_string())?;

    let dest = expand_user_path(&destination_file, dirs::home_dir().as_deref());
    if dest.exists() {
        return Err("A file with that name already exists. Choose another name.".to_string());
    }
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        }
    }
    let bytes = fs::read(&bundle_path)
        .map_err(|e| format!("Failed to read proof bundle: {}", e))?;
    write_atomic(&dest, &bytes)?;
    let canon = fs::canonicalize(&dest).unwrap_or(dest);
    Ok(clean_path_string(&canon))
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Generates a self-contained, print-ready HTML Provenance Certificate for a proven version.
pub fn export_proof_certificate(
    path: String,
    snapshot_id: String,
    destination_file: String,
) -> Result<String, String> {
    let _guard = lock_store()?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let row = find_row(&rows, &snapshot_id)?;
    let anchors = read_trusted_anchors(&store)?;
    let endpoint = ledger::ledger_endpoint().ok();
    let published = endpoint.as_deref().map(|e| read_published(&store, e)).unwrap_or_default();
    let proofs = proof_infos(&rows, &anchors, &published, endpoint.as_deref());
    let proof = proofs
        .get(&row.sequence)
        .ok_or_else(|| "This version has not been proven yet.".to_string())?;
    if proof.state == "saved" {
        return Err("This version has not been proven yet.".to_string());
    }
    let notes = read_snapshot_notes(&store);
    let note_text = notes
        .get(&row.manifest_hash.to_ascii_lowercase())
        .and_then(|m| m.note.clone());
    let folder_name = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Protected folder".to_string());
    let pubkey = read_existing_pubkey().unwrap_or_else(|| "Unknown".to_string());
    let entry_id = proof.anchor_entry_id.as_deref().unwrap_or("Unknown");
    let anchored_at = proof.anchored_at.as_deref().unwrap_or(&row.taken_at);
    let status_label = if proof.state == "confirmed" {
        "Proven &amp; Confirmed on Bitcoin"
    } else {
        "Proven with Independent Timestamp Authorities"
    };
    let btc_row = if let Some(block) = proof.btc_block {
        format!(
            "<tr><th>Bitcoin Confirmation</th><td>Block #{} ({}) — verified by public ledger</td></tr>",
            block,
            escape_html(proof.btc_time.as_deref().unwrap_or("confirmed"))
        )
    } else {
        format!(
            "<tr><th>Bitcoin Anchor</th><td>{}</td></tr>",
            escape_html(proof.ots_status.as_deref().unwrap_or("pending"))
        )
    };
    let public_row = if let (Some(seq), Some(url)) = (proof.public_seq, proof.public_url.as_deref()) {
        format!(
            "<tr><th>Public Record</th><td>Record #{} — <code>{}</code></td></tr>",
            seq,
            escape_html(url)
        )
    } else {
        "<tr><th>Public Record</th><td>Kept private on local computer</td></tr>".to_string()
    };
    let note_row = note_text
        .as_deref()
        .map(|n| format!("<tr><th>Version Note</th><td>{}</td></tr>", escape_html(n)))
        .unwrap_or_default();

    let html = format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OAKe Provenance Certificate — {title}</title>
<style>
  :root {{ --ink:#171c22; --muted:#576270; --line:#d8dee6; --bg:#f8f9fb; --accent:#236647; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; padding:32px 20px; background:var(--bg); color:var(--ink); font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }}
  .cert {{ max-width:760px; margin:0 auto; background:#fff; border:1px solid var(--line); border-radius:14px; padding:36px 40px; box-shadow:0 8px 28px rgba(15,23,42,.06); }}
  .eyebrow {{ text-transform:uppercase; letter-spacing:.08em; font-size:11px; font-weight:700; color:var(--accent); }}
  h1 {{ margin:6px 0 4px; font-size:24px; line-height:1.25; }}
  .sub {{ margin:0 0 24px; color:var(--muted); }}
  .badge {{ display:inline-block; padding:4px 10px; border-radius:999px; background:#e8f5ee; color:var(--accent); font-weight:600; font-size:12px; margin-bottom:20px; }}
  table {{ width:100%; border-collapse:collapse; margin:8px 0 24px; }}
  th, td {{ text-align:left; padding:10px 12px; border-top:1px solid var(--line); vertical-align:top; }}
  th {{ width:210px; color:var(--muted); font-weight:600; font-size:13px; }}
  code {{ font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; word-break:break-all; background:#f3f5f8; padding:2px 5px; border-radius:4px; }}
  .verify {{ background:#f8fafc; border:1px solid var(--line); border-radius:10px; padding:16px 18px; }}
  .verify h2 {{ margin:0 0 8px; font-size:14px; }}
  .verify pre {{ margin:8px 0 0; padding:10px 12px; background:#0f172a; color:#e2e8f0; border-radius:8px; overflow:auto; font-size:12px; }}
  .foot {{ margin-top:22px; font-size:12px; color:var(--muted); display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; }}
  @media print {{ body {{ background:#fff; padding:0; }} .cert {{ box-shadow:none; border:none; padding:0; }} }}
</style>
</head>
<body>
  <article class="cert">
    <div class="eyebrow">OAKe — Open Attestation Kernel</div>
    <h1>Cryptographic Provenance Certificate</h1>
    <p class="sub">Verifiable proof of existence for <strong>{title}</strong> (version #{seq}).</p>
    <div class="badge">{status_label}</div>
    <table>
      <tr><th>Proven By (UTC)</th><td><strong>{anchored_at}</strong></td></tr>
      <tr><th>Version Saved</th><td>{taken_at} ({file_count} files, {total_bytes} bytes)</td></tr>
      {note_row}
      <tr><th>Version Fingerprint</th><td><code>{manifest_hash}</code></td></tr>
      <tr><th>Canonicalization</th><td><code>{canon}</code></td></tr>
      <tr><th>Proof Entry ID</th><td><code>{entry_id}</code></td></tr>
      <tr><th>Signing Public Key</th><td><code>{pubkey}</code></td></tr>
      <tr><th>Timestamp Services</th><td>{tsa_count} independent RFC 3161 TSA token(s) verified</td></tr>
      {btc_row}
      {public_row}
    </table>
    <section class="verify">
      <h2>How to verify this proof independently</h2>
      <p style="margin:0;color:var(--muted)">This certificate is a human-readable summary. Independent cryptographic verification requires the accompanying <code>.oake.zip</code> proof file (or <code>.oake-replay</code> archive) and can be performed offline:</p>
      <pre>oake verify {entry_id}.oake.zip --offline</pre>
    </section>
    <div class="foot">
      <span>Generated by OAKe Desktop on {generated_at}</span>
      <span>What this proves: the holder of the signing key possessed this exact fingerprint by the proven time.</span>
    </div>
  </article>
</body>
</html>
"#,
        title = escape_html(&folder_name),
        seq = row.sequence,
        status_label = status_label,
        anchored_at = escape_html(anchored_at),
        taken_at = escape_html(&row.taken_at),
        file_count = row.file_count,
        total_bytes = row.total_bytes,
        note_row = note_row,
        manifest_hash = escape_html(&row.manifest_hash),
        canon = MANIFEST_CANON,
        entry_id = escape_html(entry_id),
        pubkey = escape_html(&pubkey),
        tsa_count = proof.tsa_count,
        btc_row = btc_row,
        public_row = public_row,
        generated_at = escape_html(&now_iso()),
    );

    let dest = expand_user_path(&destination_file, dirs::home_dir().as_deref());
    if dest.exists() {
        return Err("A file with that name already exists. Choose another name.".to_string());
    }
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        }
    }
    write_atomic(&dest, html.as_bytes())?;
    let canon = fs::canonicalize(&dest).unwrap_or(dest);
    Ok(clean_path_string(&canon))
}

/// Relinks a moved or renamed protected folder to its new path while preserving its snapshot
/// store, proofs, notes, and settings.
pub fn relink_workspace(
    old_path: String,
    new_path: String,
) -> Result<crate::oake_core::WorkspaceSummary, String> {
    let _guard = lock_store()?;
    let new_root = workspace_root(&new_path)?;
    let new_clean = clean_path_string(&new_root);

    let repos = get_oake_home()?.join("repos");
    let old_expanded = expand_user_path(&old_path, dirs::home_dir().as_deref());
    let old_str = old_expanded.to_string_lossy().to_string();

    // Find the old folder's store (via repo-id already in moved folder OR by previous root path).
    let existing_id = read_repo_id(&new_root)
        .filter(|id| repos.join(id).is_dir())
        .or_else(|| find_store_by_root(&repos, &old_str))
        .or_else(|| find_store_by_root(&repos, old_path.trim()));

    if let Some(repo_id) = existing_id {
        let store_dir = repos.join(&repo_id);
        let oake_dir = new_root.join(".oake");
        ensure_real_dir(&oake_dir)?;
        write_atomic(&oake_dir.join("repo-id"), format!("{}\n", repo_id).as_bytes())?;
        write_atomic(&store_dir.join("root"), new_root.to_string_lossy().as_bytes())?;
    }

    let mut records = crate::oake_core::load_workspace_records()?;
    let trimmed_old = old_path.trim();
    let mut updated = None;
    let mut already_new = false;
    for rec in records.iter_mut() {
        if rec.path == new_clean {
            already_new = true;
        }
        if rec.path == trimmed_old || rec.path == old_str {
            rec.path = new_clean.clone();
            updated = Some(rec.clone());
        }
    }
    // Deduplicate if new_clean was also already registered.
    if already_new && updated.is_some() {
        let mut seen = false;
        records.retain(|r| {
            if r.path == new_clean {
                if seen {
                    return false;
                }
                seen = true;
            }
            true
        });
    }
    let final_rec = match updated {
        Some(r) => r,
        None => {
            let r = crate::oake_core::StoredWorkspaceRecord {
                path: new_clean.clone(),
                added_at: now_iso(),
            };
            if !already_new {
                records.push(r.clone());
            }
            r
        }
    };
    crate::oake_core::save_workspace_records(&records)?;
    Ok(crate::oake_core::build_workspace_summary(&final_rec))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::oake_core::HOME_LOCK;

    fn rewrite_zip(src: &Path, dst: &Path, name: &str, replace: &[u8]) {
        let mut archive = ZipArchive::new(Cursor::new(fs::read(src).unwrap())).unwrap();
        let mut out = ZipWriter::new(fs::File::create(dst).unwrap());
        for i in 0..archive.len() {
            let mut f = archive.by_index(i).unwrap();
            let n = f.name().to_string();
            let mut data = Vec::new();
            std::io::Read::read_to_end(&mut f, &mut data).unwrap();
            if n == name {
                data = replace.to_vec();
            }
            out.start_file(n, SimpleFileOptions::default().compression_method(CompressionMethod::Stored)).unwrap();
            out.write_all(&data).unwrap();
        }
        out.finish().unwrap();
    }

    /// A ledger on 127.0.0.1 that answers `/v1/witness` and `/v1/records` and keeps what it was sent.
    struct FakeLedger {
        url: String,
        bodies: std::sync::Arc<Mutex<Vec<Vec<u8>>>>,
    }

    /// `witness`: (status, body) for each POST. `record`: the JSON for each GET of a record.
    fn fake_ledger(witness: (u16, String), record: String) -> FakeLedger {
        use std::io::{BufRead, BufReader, Read as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let bodies = std::sync::Arc::new(Mutex::new(Vec::new()));
        let seen = bodies.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0u8; len];
                reader.read_exact(&mut body).unwrap();
                let (status, reply) = if first.starts_with("POST /v1/witness") {
                    seen.lock().unwrap().push(body);
                    witness.clone()
                } else if first.starts_with("GET /v1/records?seq=") {
                    (200, record.clone())
                } else {
                    (404, "{}".to_string())
                };
                let extra = if status == 429 { "retry-after: 120\r\n" } else { "" };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {} X\r\ncontent-type: application/json\r\n{}content-length: {}\r\nconnection: close\r\n\r\n{}",
                    status, extra, reply.len(), reply
                );
            }
        });
        FakeLedger { url, bodies }
    }

    /// A folder with one snapshot, anchored offline, and then marked as if one token checked out.
    fn proven_folder(tmp: &Path) -> (String, TrustedAnchor) {
        std::env::set_var("OAKE_HOME", tmp.join("home"));
        let ws = tmp.join("Secret Merger Plans");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("a.txt"), "draft").unwrap();
        let wss = ws.to_string_lossy().to_string();
        anchor_workspace(wss.clone(), true).unwrap();
        let store = open_store(&fs::canonicalize(&ws).unwrap()).unwrap();
        let mut a = read_trusted_anchors(&store).unwrap().into_values().next().unwrap();
        a.tsa_count = 1;
        a.tsa_checked = Some(1);
        append_trusted_anchor(&store, &a).unwrap();
        (wss, a)
    }

    #[test]
    fn a_folder_with_a_checked_timestamp_is_not_stamped_again() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let (wss, _) = proven_folder(tmp.path());
        assert!(!anchor_workspace(wss, false).unwrap().anchored);
    }

    fn record_json(a: &TrustedAnchor, pubkey: &str, ots: &str, block: Option<u64>) -> String {
        json!({ "records": [{
            "seq": 41, "entry_id": a.entry_id, "public_key": pubkey, "artifact_hash": a.manifest_hash,
            "ots_status": ots, "btc_block": block, "btc_time": block.map(|_| "2026-12-03T10:00:00Z"),
            "timestamps": ["certum-eu"]
        }], "next": null, "total": 1 })
        .to_string()
    }

    fn entry_pubkey(wss: &str, a: &TrustedAnchor) -> String {
        let p = confined_proof_path(Path::new(wss), &a.entry_id, &a.bundle_path).unwrap();
        let parts = ledger::read_bundle(&fs::read(p).unwrap()).unwrap();
        ledger::public_bundle(&parts).unwrap().user_pubkey
    }

    #[test]
    fn publishing_sends_only_the_public_part_and_only_when_chosen() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let (wss, a) = proven_folder(tmp.path());
        let key = entry_pubkey(&wss, &a);
        let ok = (201, json!({"witnessed": true, "entry_id": a.entry_id, "seq": 41}).to_string());
        let fake = fake_ledger(ok, record_json(&a, &key, "pending", None));
        std::env::set_var("OAKE_LEDGER", &fake.url);

        // Undecided, off, or offline: nothing is sent.
        assert_eq!(folder_settings(wss.clone()).unwrap().publish, None);
        assert_eq!(sync_proofs(wss.clone(), false).unwrap().unpublished, 1);
        set_folder_publish(wss.clone(), false).unwrap();
        sync_proofs(wss.clone(), false).unwrap();
        set_folder_publish(wss.clone(), true).unwrap();
        sync_proofs(wss.clone(), true).unwrap();
        assert!(fake.bodies.lock().unwrap().is_empty());

        let r = sync_proofs(wss.clone(), false).unwrap();
        assert_eq!((r.published, r.unpublished, r.problem), (1, 0, None));
        let body = fake.bodies.lock().unwrap()[0].clone();
        let mut zip = ZipArchive::new(Cursor::new(body)).unwrap();
        let mut names: Vec<String> = zip.file_names().map(String::from).collect();
        names.sort();
        assert_eq!(names, vec!["entry.json", "proof.ots"]);
        let mut entry = String::new();
        std::io::Read::read_to_string(&mut zip.by_name("entry.json").unwrap(), &mut entry).unwrap();
        assert!(!entry.contains("Secret") && !entry.contains("metadata") && !entry.contains("byte_size"), "{}", entry);
        assert!(entry.contains("manifest/v1"));

        let listed = list_snapshots(wss.clone()).unwrap();
        assert_eq!(listed[0].proof.state, "timestamped");
        assert_eq!(listed[0].proof.public_seq, Some(41));
        assert_eq!(listed[0].proof.public_url.as_deref(), Some(format!("{}/records/view?seq=41", fake.url).as_str()));
        std::env::remove_var("OAKE_LEDGER");
    }

    #[test]
    fn bitcoin_is_confirmed_only_by_the_ledgers_record_for_this_proof() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        for (pubkey_matches, block, expect) in [
            (true, Some(925_000), "confirmed"),
            (true, None, "timestamped"),
            (false, Some(925_000), "timestamped"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let (wss, a) = proven_folder(tmp.path());
            let key = if pubkey_matches { entry_pubkey(&wss, &a) } else { format!("ed25519:{}", "ab".repeat(32)) };
            let ok = (201, json!({"witnessed": true, "entry_id": a.entry_id, "seq": 41}).to_string());
            let fake = fake_ledger(ok, record_json(&a, &key, "upgraded", block));
            std::env::set_var("OAKE_LEDGER", &fake.url);
            set_folder_publish(wss.clone(), true).unwrap();
            sync_proofs(wss.clone(), false).unwrap();
            let proof = &list_snapshots(wss.clone()).unwrap()[0].proof;
            assert_eq!(proof.state, expect, "key matches: {}, block: {:?}", pubkey_matches, block);
            assert_eq!(proof.btc_block, if expect == "confirmed" { block } else { None });
        }
        std::env::remove_var("OAKE_LEDGER");
    }

    #[test]
    fn a_refused_publish_is_reported_and_retried_later() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let (wss, _a) = proven_folder(tmp.path());
        let limit = (429, json!({"witnessed": false, "error": "Daily limit for this signing key reached."}).to_string());
        let fake = fake_ledger(limit, "{}".to_string());
        std::env::set_var("OAKE_LEDGER", &fake.url);
        set_folder_publish(wss.clone(), true).unwrap();
        let r = sync_proofs(wss.clone(), false).unwrap();
        let problem = r.problem.unwrap();
        assert_eq!((problem.kind.as_str(), problem.retry_after_secs, r.unpublished), ("limit", Some(120), 1));
        assert_eq!(list_snapshots(wss.clone()).unwrap()[0].proof.public_seq, None);
        assert_eq!(fake.bodies.lock().unwrap().len(), 1);
        std::env::remove_var("OAKE_LEDGER");
    }

    #[test]
    fn a_proof_file_swapped_for_another_is_never_counted_or_published() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        // Another folder's genuine proof, copied over this folder's proof file.
        let (other, other_anchor) = proven_folder(&tmp.path().join("other"));
        let (wss, mut a) = proven_folder(&tmp.path().join("mine"));
        let theirs = confined_proof_path(Path::new(&other), &other_anchor.entry_id, &other_anchor.bundle_path).unwrap();
        let mine = confined_proof_path(Path::new(&wss), &a.entry_id, &a.bundle_path).unwrap();
        fs::copy(&theirs, &mine).unwrap();
        assert!(anchor_bundle(Path::new(&wss), &a).is_none());
        assert_eq!(checked_tokens(Path::new(&wss), &a), 0);

        // Even an anchor still waiting for its check stays unproven, and nothing is sent.
        let store = open_store(&fs::canonicalize(&wss).unwrap()).unwrap();
        a.tsa_checked = None;
        append_trusted_anchor(&store, &a).unwrap();
        let ok = (201, json!({"witnessed": true, "entry_id": a.entry_id, "seq": 41}).to_string());
        let fake = fake_ledger(ok, "{}".to_string());
        std::env::set_var("OAKE_LEDGER", &fake.url);
        set_folder_publish(wss.clone(), true).unwrap();
        let r = sync_proofs(wss.clone(), false).unwrap();
        assert_eq!((r.published, r.unpublished), (0, 0));
        assert!(fake.bodies.lock().unwrap().is_empty());
        assert_eq!(list_snapshots(wss.clone()).unwrap()[0].proof.state, "saved");
        std::env::remove_var("OAKE_LEDGER");
    }

    #[test]
    fn a_token_that_was_not_checked_never_reads_as_timestamped() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let (wss, mut a) = proven_folder(tmp.path());
        let store = open_store(&fs::canonicalize(&wss).unwrap()).unwrap();
        a.tsa_checked = Some(0);
        append_trusted_anchor(&store, &a).unwrap();
        assert_eq!(list_snapshots(wss.clone()).unwrap()[0].proof.state, "saved");
    }

    /// A minimal local OTS calendar on 127.0.0.1 that answers `POST /digest` with a valid
    /// pending attestation continuation for the submitted 32-byte digest.
    fn fake_ots_calendar() -> String {
        use std::io::{BufRead, BufReader, Read as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).is_err() {
                    continue;
                }
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; len];
                let _ = reader.read_exact(&mut body);
                // Return OP_ATTESTATION + PendingAttestation tag (8 bytes) + varuint payload len + varuint uri len + uri
                let uri = b"https://alice.btc.calendar.opentimestamps.org";
                let mut payload = Vec::new();
                payload.push(uri.len() as u8);
                payload.extend_from_slice(uri);
                let mut resp = Vec::new();
                resp.push(0x00); // OP_ATTESTATION
                resp.extend_from_slice(&[0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e]); // pending tag
                resp.push(payload.len() as u8);
                resp.extend_from_slice(&payload);
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/vnd.opentimestamps.v1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    resp.len()
                );
                let _ = stream.write_all(&resp);
            }
        });
        url
    }

    #[test]
    fn provisional_proof_upgrades_to_pending_and_republishes_once_cooldown_clears() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let (wss, a) = proven_folder(tmp.path());
        let home = tmp.path().join("home");
        let ots_url = fake_ots_calendar();
        let key = entry_pubkey(&wss, &a);
        let ok = (201, json!({"witnessed": true, "entry_id": a.entry_id, "seq": 6}).to_string());
        let fake = fake_ledger(ok, record_json(&a, &key, "provisional", None));
        std::env::set_var("OAKE_LEDGER", &fake.url);
        std::env::set_var("OAKE_TEST_OTS_URL", &ots_url);
        set_folder_publish(wss.clone(), true).unwrap();

        // 1. Seed a recent OTS submission so the 60s cooldown blocks OTS calendar submission.
        let now = now_ms();
        fs::write(
            home.join("ots-rate-guard.json"),
            json!({
                "lastSubmitMs": now.saturating_sub(30_000),
                "totalHttpPosts": 1,
                "blockedSubmitFloods": 0,
                "hostBackoffs": {}
            })
            .to_string(),
        )
        .unwrap();

        let first = sync_proofs(wss.clone(), false).unwrap();
        assert_eq!(first.ots_submitted, 0);
        assert_eq!(first.provisional, 1);
        assert_eq!(first.ots_reason.as_deref(), Some("cooldown"));
        assert!(first.ots_retry_after_secs.unwrap_or(0) > 0);
        assert!(first.ots_retry_until_ms.unwrap_or(0) > now);
        assert_eq!(first.published, 1);

        let snap_while_cool = &list_snapshots(wss.clone()).unwrap()[0].proof;
        assert_eq!(snap_while_cool.ots_status.as_deref(), Some("provisional"));
        assert_eq!(snap_while_cool.ots_reason.as_deref(), Some("cooldown"));

        // 2. Simulate calendar circuit-breaker backoff after cooldown expires.
        fs::write(
            home.join("ots-rate-guard.json"),
            json!({
                "lastSubmitMs": now.saturating_sub(120_000),
                "totalHttpPosts": 1,
                "blockedSubmitFloods": 1,
                "hostBackoffs": {
                    ots_url.clone(): { "backoffUntilMs": now + 300_000, "lastStatus": 503 }
                }
            })
            .to_string(),
        )
        .unwrap();

        let backed_off = sync_proofs(wss.clone(), false).unwrap();
        assert_eq!(backed_off.ots_submitted, 0);
        assert_eq!(backed_off.provisional, 1);
        assert_eq!(backed_off.ots_reason.as_deref(), Some("calendar_backoff"));
        assert!(backed_off.ots_retry_until_ms.unwrap_or(0) > now);

        let snap_backoff = &list_snapshots(wss.clone()).unwrap()[0].proof;
        assert_eq!(snap_backoff.ots_status.as_deref(), Some("provisional"));
        assert_eq!(snap_backoff.ots_reason.as_deref(), Some("calendar_backoff"));

        // 3. Clear cooldown & backoff -> sync_proofs submits to calendar, upgrades bundle to pending,
        // and re-POSTs the same bundle to the ledger so the public record upgrades provisional -> pending.
        fs::write(
            home.join("ots-rate-guard.json"),
            json!({
                "lastSubmitMs": now.saturating_sub(120_000),
                "totalHttpPosts": 1,
                "blockedSubmitFloods": 1,
                "hostBackoffs": {}
            })
            .to_string(),
        )
        .unwrap();

        let upgraded = sync_proofs(wss.clone(), false).unwrap();
        assert_eq!(upgraded.ots_submitted, 1);
        assert_eq!(upgraded.provisional, 0);
        assert_eq!(upgraded.ots_reason, None);
        assert_eq!(upgraded.published, 1, "must re-POST upgraded bundle to ledger");

        let bodies = fake.bodies.lock().unwrap();
        assert_eq!(bodies.len(), 2, "expected initial provisional POST + upgraded pending re-POST");
        let mut zip2 = ZipArchive::new(Cursor::new(bodies[1].clone())).unwrap();
        let mut entry2 = String::new();
        std::io::Read::read_to_string(&mut zip2.by_name("entry.json").unwrap(), &mut entry2).unwrap();
        assert!(entry2.contains("\"status\":\"pending\""), "re-posted bundle must have ots.status = pending: {}", entry2);

        let snap_after = &list_snapshots(wss.clone()).unwrap()[0].proof;
        assert_eq!(snap_after.ots_status.as_deref(), Some("pending"));
        assert_eq!(snap_after.ots_reason, None);
        assert_eq!(snap_after.ots_retry_until_ms, None);

        std::env::remove_var("OAKE_TEST_OTS_URL");
        std::env::remove_var("OAKE_LEDGER");
    }

    /// Real network: timestamp services and the ledger in OAKE_LEDGER (use the preview site).
    /// OAKE_LEDGER=https://preview.madara-labs.pages.dev cargo test publishes_to_a_real_ledger -- --ignored --nocapture
    #[test]
    #[ignore]
    fn publishes_to_a_real_ledger() {
        let endpoint = std::env::var("OAKE_LEDGER").expect("set OAKE_LEDGER to the preview ledger");
        assert!(!endpoint.contains("madaralabs.cc"), "use the preview ledger, not production");
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("private-folder-name");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("a.txt"), format!("OAKe end-to-end check {}", now_iso())).unwrap();
        let wss = ws.to_string_lossy().to_string();
        set_folder_publish(wss.clone(), true).unwrap();
        assert!(anchor_workspace(wss.clone(), false).unwrap().anchored);
        assert_eq!(list_snapshots(wss.clone()).unwrap()[0].proof.state, "timestamped", "a token's signature checked out");
        let r = sync_proofs(wss.clone(), false).unwrap();
        println!("{:?}", r);
        assert_eq!((r.published, r.unpublished), (1, 0), "{:?}", r.problem);
        let proof = list_snapshots(wss).unwrap()[0].proof.clone();
        println!("{:?}", proof);
        assert!(proof.public_url.is_some());
        assert_eq!(proof.state, "timestamped");
    }

    #[test]
    fn snapshot_restore_replay_roundtrip() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("thesis");
        fs::create_dir_all(ws.join("b")).unwrap();
        fs::write(ws.join("a.txt"), "chapter one").unwrap();
        fs::write(ws.join("b/c.txt"), "data").unwrap();
        let wss = ws.to_string_lossy().to_string();

        let s1 = snapshot_workspace(wss.clone()).unwrap();
        assert!(s1.created);
        assert_eq!(s1.snapshot.as_ref().unwrap().sequence, 1);
        assert_eq!(s1.snapshot.as_ref().unwrap().added, 2);
        assert!(!snapshot_workspace(wss.clone()).unwrap().created, "no change, no snapshot");

        fs::write(ws.join("a.txt"), "chapter one, revised").unwrap();
        fs::remove_file(ws.join("b/c.txt")).unwrap();
        fs::write(ws.join("d.txt"), "new").unwrap();
        let s2 = snapshot_workspace(wss.clone()).unwrap().snapshot.unwrap();
        assert_eq!((s2.added, s2.modified, s2.removed), (1, 1, 1));
        let changes = snapshot_changes(wss.clone(), s2.id.clone()).unwrap();
        assert_eq!(changes.added, vec!["d.txt"]);
        assert_eq!(changes.modified, vec!["a.txt"]);
        assert_eq!(changes.removed, vec!["b/c.txt"]);

        let anchored = anchor_workspace(wss.clone(), true).unwrap();
        assert!(anchored.anchored);
        assert_eq!(anchored.covers_snapshots, 2);
        assert!(!anchor_workspace(wss.clone(), true).unwrap().anchored, "already anchored");
        let listed = list_snapshots(wss.clone()).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].sequence, 2, "newest first");

        // Restore the first snapshot, deleted file included.
        let dest = tmp.path().join("restored");
        let restored = restore_snapshot(wss.clone(), s1.snapshot.unwrap().id, dest.to_string_lossy().to_string()).unwrap();
        assert_eq!(restored.files_restored, 2);
        assert_eq!(fs::read_to_string(dest.join("a.txt")).unwrap(), "chapter one");
        assert_eq!(fs::read_to_string(dest.join("b/c.txt")).unwrap(), "data");
        assert!(restore_snapshot(wss.clone(), s2.id.clone(), ws.to_string_lossy().to_string()).is_err());

        // Replay verifies, then fails when a manifest is altered.
        let replay = tmp.path().join("work.oake-replay");
        let exported = export_replay(wss.clone(), None, None, replay.to_string_lossy().to_string()).unwrap();
        assert_eq!(exported.snapshots, 2);
        let ok = verify_replay(replay.to_string_lossy().to_string()).unwrap();
        assert!(ok.ok, "{:?}", ok);
        assert_eq!(ok.snapshots.len(), 2);

        let forged = tmp.path().join("forged.oake-replay");
        rewrite_zip(&replay, &forged, "manifests/00000002.json", b"{\"v\":\"oake-manifest/v1\"}");
        let bad = verify_replay(forged.to_string_lossy().to_string()).unwrap();
        assert!(!bad.ok);
        assert!(!bad.snapshots[1].ok);
    }

    fn read_replay_json(replay: &Path) -> serde_json::Value {
        let mut archive = ZipArchive::new(Cursor::new(fs::read(replay).unwrap())).unwrap();
        let mut f = archive.by_name("replay.json").unwrap();
        let mut raw = Vec::new();
        std::io::Read::read_to_end(&mut f, &mut raw).unwrap();
        serde_json::from_slice(&raw).unwrap()
    }

    #[test]
    fn a_replay_cannot_make_one_entry_be_read_again_and_again() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("work");
        fs::create_dir_all(&ws).unwrap();
        let wss = ws.to_string_lossy().to_string();
        fs::write(ws.join("a.txt"), "one").unwrap();
        snapshot_workspace(wss.clone()).unwrap();
        fs::write(ws.join("a.txt"), "two").unwrap();
        snapshot_workspace(wss.clone()).unwrap();
        assert!(anchor_workspace(wss.clone(), true).unwrap().anchored);
        let replay = tmp.path().join("work.oake-replay");
        export_replay(wss, None, None, replay.to_string_lossy().to_string()).unwrap();
        let original = read_replay_json(&replay);
        assert_eq!(original["anchors"].as_array().unwrap().len(), 1);

        let forge = |name: &str, edit: &dyn Fn(&mut serde_json::Value)| {
            let mut json = original.clone();
            edit(&mut json);
            let out = tmp.path().join(name);
            rewrite_zip(&replay, &out, "replay.json", &serde_json::to_vec(&json).unwrap());
            verify_replay(out.to_string_lossy().to_string())
        };

        // The same proof listed again is refused before any of it is unpacked.
        let repeated = forge("repeat.oake-replay", &|j| {
            let a = j["anchors"][0].clone();
            j["anchors"] = serde_json::Value::Array(vec![a; 2]);
        });
        assert!(repeated.is_err());

        // More anchors than snapshots is refused.
        let many = forge("many.oake-replay", &|j| {
            let a = j["anchors"][0].clone();
            let mut list = Vec::new();
            for i in 0..3 {
                let mut x = a.clone();
                x["artifact_hash"] = serde_json::json!(format!("sha256:{:064x}", i));
                list.push(x);
            }
            j["anchors"] = serde_json::Value::Array(list);
        });
        assert!(many.is_err());

        // Two snapshots naming one manifest: it is not read a second time, and the replay fails.
        let twice = forge("twice.oake-replay", &|j| {
            let first = j["snapshots"][0]["manifest_file"].clone();
            j["snapshots"][1]["manifest_file"] = first;
        })
        .unwrap();
        assert!(!twice.ok);
    }

    fn copy_dir(src: &Path, dst: &Path) {
        fs::create_dir_all(dst).unwrap();
        for e in fs::read_dir(src).unwrap() {
            let e = e.unwrap();
            let to = dst.join(e.file_name());
            if e.file_type().unwrap().is_dir() {
                copy_dir(&e.path(), &to);
            } else {
                fs::copy(e.path(), to).unwrap();
            }
        }
    }

    #[test]
    fn a_copied_folder_gets_its_own_store_and_a_moved_one_keeps_its_history() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let id_of = |p: &Path| read_repo_id(p).unwrap();
        let s = |p: &Path| p.to_string_lossy().to_string();

        let original = tmp.path().join("original");
        fs::create_dir_all(&original).unwrap();
        fs::write(original.join("a.txt"), "one").unwrap();
        snapshot_workspace(s(&original)).unwrap();
        let first_id = id_of(&original);

        // A copy carries .oake/repo-id but must not write into the original's history.
        let copy = tmp.path().join("copy");
        copy_dir(&original, &copy);
        fs::write(copy.join("a.txt"), "changed in the copy").unwrap();
        snapshot_workspace(s(&copy)).unwrap();
        assert_ne!(id_of(&copy), first_id);
        assert_eq!(list_snapshots(s(&original)).unwrap().len(), 1);
        assert_eq!(id_of(&original), first_id);

        // A moved folder keeps its store and history.
        let moved = tmp.path().join("moved");
        fs::rename(&original, &moved).unwrap();
        fs::write(moved.join("a.txt"), "two").unwrap();
        snapshot_workspace(s(&moved)).unwrap();
        assert_eq!(id_of(&moved), first_id);
        assert_eq!(list_snapshots(s(&moved)).unwrap().len(), 2);

        // A folder can't pick a store this computer never made for it.
        let planted = tmp.path().join("planted");
        fs::create_dir_all(planted.join(".oake")).unwrap();
        fs::write(planted.join(".oake/repo-id"), "chosen-by-someone-else\n").unwrap();
        fs::write(planted.join("a.txt"), "x").unwrap();
        snapshot_workspace(s(&planted)).unwrap();
        assert_ne!(id_of(&planted), "chosen-by-someone-else");

        // Re-opening a folder in its original OAKE_HOME recovers its history even if
        // another OAKE_HOME (e.g. a temp test home) overwrote .oake/repo-id in between.
        let main_home = tmp.path().join("home");
        let temp_home = tmp.path().join("temp-home");
        std::env::set_var("OAKE_HOME", &temp_home);
        snapshot_workspace(s(&moved)).unwrap();
        let temp_id = id_of(&moved);
        assert_ne!(temp_id, first_id);

        std::env::set_var("OAKE_HOME", &main_home);
        assert_eq!(list_snapshots(s(&moved)).unwrap().len(), 2);
        assert_eq!(id_of(&moved), first_id);
    }

    #[cfg(unix)]
    #[test]
    fn links_planted_in_dot_oake_are_never_written_through() {
        use std::os::unix::fs::symlink;
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let victim = tmp.path().join("victim.txt");
        fs::write(&victim, "keep me").unwrap();

        // .oake/repo-id and the old fixed temporary name both point at another file.
        let ws = tmp.path().join("received");
        fs::create_dir_all(ws.join(".oake")).unwrap();
        fs::write(ws.join("a.txt"), "x").unwrap();
        symlink(&victim, ws.join(".oake/repo-id")).unwrap();
        symlink(&victim, ws.join(".oake/repo-id.tmp")).unwrap();
        snapshot_workspace(ws.to_string_lossy().to_string()).unwrap();
        assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me");
        assert!(!fs::symlink_metadata(ws.join(".oake/repo-id")).unwrap().file_type().is_symlink());

        // A .oake that is itself a link is refused.
        let other = tmp.path().join("elsewhere");
        fs::create_dir_all(&other).unwrap();
        let ws2 = tmp.path().join("linked");
        fs::create_dir_all(&ws2).unwrap();
        fs::write(ws2.join("a.txt"), "x").unwrap();
        symlink(&other, ws2.join(".oake")).unwrap();
        assert!(snapshot_workspace(ws2.to_string_lossy().to_string()).is_err());
        assert_eq!(fs::read_dir(&other).unwrap().count(), 0);
    }

    #[test]
    fn snapshot_respects_gitignore_defaults_and_oakeignore_negation() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("project");
        fs::create_dir_all(ws.join("src")).unwrap();
        fs::create_dir_all(ws.join("target/debug")).unwrap();
        fs::create_dir_all(ws.join("dist")).unwrap();
        fs::create_dir_all(ws.join("scratch")).unwrap();

        fs::write(ws.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(ws.join("target/debug/huge.rlib"), "build artifact").unwrap();
        fs::write(ws.join("dist/release.zip"), "release bytes").unwrap();
        fs::write(ws.join("dist/junk.map"), "sourcemap").unwrap();
        fs::write(ws.join("paper.pdf"), "%PDF-1.7 draft").unwrap();
        fs::write(ws.join("ignored.log"), "noise").unwrap();
        fs::write(ws.join("scratch/notes.txt"), "temp").unwrap();
        fs::write(ws.join(".gitignore"), "*.log\npaper.pdf\n").unwrap();
        fs::write(ws.join(".oakeignore"), "scratch/\n!paper.pdf\n!dist/release.zip\n").unwrap();

        let wss = ws.to_string_lossy().to_string();
        let s1 = snapshot_workspace(wss.clone()).unwrap().snapshot.unwrap();
        let store = open_store(&fs::canonicalize(&ws).unwrap()).unwrap();
        let m1 = load_manifest(&store, s1.sequence).unwrap();
        let paths: Vec<&str> = m1.files.iter().map(|f| f.path.as_str()).collect();

        assert!(paths.contains(&"src/main.rs"));
        assert!(paths.contains(&"paper.pdf"), "negated in .oakeignore: {:?}", paths);
        assert!(paths.contains(&"dist/release.zip"), "negated inside default-ignored dir: {:?}", paths);
        assert!(!paths.contains(&"target/debug/huge.rlib"));
        assert!(!paths.contains(&"dist/junk.map"));
        assert!(!paths.contains(&"ignored.log"));
        assert!(!paths.contains(&"scratch/notes.txt"));

        // Turning off `.gitignore` includes `ignored.log` while keeping defaults and `.oakeignore`.
        let cfg = set_folder_respect_gitignore(wss.clone(), false).unwrap();
        assert!(!cfg.respect_gitignore);
        let s2 = snapshot_workspace(wss.clone()).unwrap().snapshot.unwrap();
        let m2 = load_manifest(&store, s2.sequence).unwrap();
        let paths2: Vec<&str> = m2.files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths2.contains(&"ignored.log"));
        assert!(!paths2.contains(&"target/debug/huge.rlib"));
        assert!(!paths2.contains(&"scratch/notes.txt"));
    }

    #[test]
    fn parallel_adaptive_snapshot_roundtrips_through_restore_and_replay() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("large_mix");
        fs::create_dir_all(ws.join("src")).unwrap();
        fs::create_dir_all(ws.join("media")).unwrap();

        // Mix of compressible text, incompressible binary extensions, and identical duplicates.
        for i in 0..24 {
            fs::write(
                ws.join(format!("src/mod_{:02}.rs", i)),
                format!("pub fn f{}() -> usize {{ {} }}\n", i, i).repeat(50),
            )
            .unwrap();
        }
        let bin_payload: Vec<u8> = (0u8..=255).cycle().take(8192).collect();
        for i in 0..12 {
            let mut data = bin_payload.clone();
            data[0] = (i % 4) as u8; // intentional duplicates across workers
            fs::write(ws.join(format!("media/img_{:02}.png", i)), &data).unwrap();
        }

        let wss = ws.to_string_lossy().to_string();
        let s1 = snapshot_workspace(wss.clone()).unwrap();
        assert!(s1.created);
        let snap = s1.snapshot.unwrap();
        assert_eq!(snap.file_count, 36);

        // No-op re-scan creates no new snapshot.
        assert!(!snapshot_workspace(wss.clone()).unwrap().created);

        // Restore verifies every parallel-written adaptive loose blob is readable by libgit2.
        let dest = tmp.path().join("restored_mix");
        let restored = restore_snapshot(wss.clone(), snap.id.clone(), dest.to_string_lossy().to_string()).unwrap();
        assert_eq!(restored.files_restored, 36);
        assert_eq!(
            fs::read(dest.join("media/img_05.png")).unwrap(),
            fs::read(ws.join("media/img_05.png")).unwrap()
        );
        assert_eq!(
            fs::read_to_string(dest.join("src/mod_17.rs")).unwrap(),
            fs::read_to_string(ws.join("src/mod_17.rs")).unwrap()
        );

        // Export + verify replay confirms every blob's SHA-256 matches the canonical manifest.
        let replay = tmp.path().join("mix.oake-replay");
        export_replay(wss, None, None, replay.to_string_lossy().to_string()).unwrap();
        let verified = verify_replay(replay.to_string_lossy().to_string()).unwrap();
        assert!(verified.ok, "{:?}", verified);
    }

    #[test]
    fn inspect_folder_proofs_detects_prior_proofs_after_store_deletion_and_rejects_forgeries() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::env::set_var("OAKE_HOME", &home);

        // 1. Inspecting a fresh folder with no `.oake` does not mutate it.
        let ws = tmp.path().join("project");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("draft.txt"), "hello world").unwrap();
        let wss = ws.to_string_lossy().to_string();
        let before = inspect_folder_proofs(wss.clone()).unwrap();
        assert!(!before.found);
        assert!(!ws.join(".oake").exists(), "inspect must be read-only");

        // 2. Anchor once offline, verify it is recognized as in_current_store.
        let anchored = anchor_workspace(wss.clone(), true).unwrap();
        assert!(anchored.anchored);
        let while_active = inspect_folder_proofs(wss.clone()).unwrap();
        assert!(while_active.found);
        assert_eq!(while_active.verified_count, 1);
        assert_eq!(while_active.earlier_count, 0);
        assert_eq!(while_active.snapshot_proof_count, 1);
        assert!(while_active.owned_by_this_device);
        assert!(while_active.has_local_store);
        assert!(while_active.proofs[0].in_current_store);

        // 3. Delete the local snapshot store + repo-id (simulating disk reclaim or new machine)
        //    and plant a forged/corrupt proof bundle alongside the genuine one.
        fs::remove_dir_all(home.join("repos")).unwrap();
        let _ = fs::remove_file(ws.join(".oake/repo-id"));
        fs::write(ws.join(".oake/proofs/FAKE.oake.zip"), b"not a valid zip").unwrap();

        let after_delete = inspect_folder_proofs(wss.clone()).unwrap();
        assert!(after_delete.found);
        assert!(!after_delete.has_local_store);
        assert_eq!(after_delete.verified_count, 1);
        assert_eq!(after_delete.earlier_count, 1);
        assert_eq!(after_delete.unverified_count, 1);
        assert!(after_delete.owned_by_this_device);
        assert!(!after_delete.proofs[0].in_current_store);
        assert_eq!(after_delete.proofs[0].kind, "snapshot");
        assert_eq!(after_delete.proofs[0].proof_state, "saved");

        // 4. Inspecting from a different device identity still verifies the proof,
        //    but reports `owned_by_this_device == false` and `other_key_count == 1`.
        let other_home = tmp.path().join("other_home");
        std::env::set_var("OAKE_HOME", &other_home);
        let _ = load_or_create_identity_internal().unwrap();
        let from_other = inspect_folder_proofs(wss).unwrap();
        assert!(from_other.found);
        assert!(!from_other.owned_by_this_device);
        assert_eq!(from_other.other_key_count, 1);
        assert_eq!(from_other.verified_count, 1);
    }
}

#[cfg(test)]
mod confinement_tests {
    use super::*;

    #[test]
    fn proof_paths_cannot_leave_the_proofs_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join(".oake/proofs")).unwrap();
        fs::write(root.join(".oake/proofs/ok.oake.zip"), b"zip").unwrap();
        fs::write(root.join("secret.txt"), b"secret").unwrap();
        assert!(confined_proof_path(root, "ok", ".oake/proofs/ok.oake.zip").is_ok());
        assert!(confined_proof_path(root, "ok", "../secret.txt").is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // A symlinked proof file.
            symlink(root.join("secret.txt"), root.join(".oake/proofs/link.oake.zip")).unwrap();
            assert!(confined_proof_path(root, "ok", ".oake/proofs/link.oake.zip").is_err());
            // A symlinked proofs folder, holding a real file.
            let outside = tempfile::tempdir().unwrap();
            fs::write(outside.path().join("x.oake.zip"), b"zip").unwrap();
            let other = tempfile::tempdir().unwrap();
            fs::create_dir_all(other.path().join(".oake")).unwrap();
            symlink(outside.path(), other.path().join(".oake/proofs")).unwrap();
            assert!(confined_proof_path(other.path(), "ok", ".oake/proofs/x.oake.zip").is_err());
            // A symlinked .oake folder.
            let third = tempfile::tempdir().unwrap();
            let real = tempfile::tempdir().unwrap();
            fs::create_dir_all(real.path().join("proofs")).unwrap();
            fs::write(real.path().join("proofs/y.oake.zip"), b"zip").unwrap();
            symlink(real.path(), third.path().join(".oake")).unwrap();
            assert!(confined_proof_path(third.path(), "ok", ".oake/proofs/y.oake.zip").is_err());
        }
        assert!(confined_proof_path(root, "ok", ".oake/proofs/../../secret.txt").is_err());
        assert!(confined_proof_path(root, "ok", "secret.txt").is_err());
        let abs = root.join("secret.txt").to_string_lossy().to_string();
        assert!(confined_proof_path(root, "ok", &abs).is_err());
        assert!(confined_proof_path(root, "../evil", ".oake/proofs/ok.oake.zip").is_err());
    }
}

#[cfg(test)]
mod trust_tests {
    use super::*;
    use crate::oake_core::HOME_LOCK;

    #[test]
    fn a_forged_index_row_does_not_make_a_snapshot_look_proven() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("received");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("a.txt"), "x").unwrap();
        let wss = ws.to_string_lossy().to_string();
        let snap = snapshot_workspace(wss.clone()).unwrap().snapshot.unwrap();

        // Someone hands over a folder whose index claims a Bitcoin-confirmed proof.
        let forged = json!({
            "sequence": 1, "prev_entry_hash": "x", "entry_hash": "x", "entry_id": "FAKE",
            "artifact_hash": snap.manifest_hash, "canonicalization": MANIFEST_CANON,
            "ots_status": "upgraded", "tsa_count": 2, "published_to": null,
            "bundle_path": ".oake/proofs/FAKE.oake.zip", "captured_ts": "2020-01-01T00:00:00.000Z"
        });
        fs::write(ws.join(".oake/index.jsonl"), format!("{}\n", forged)).unwrap();

        let listed = list_snapshots(wss.clone()).unwrap();
        assert_eq!(listed[0].proof.state, "saved");
        assert!(listed[0].proof.anchor_entry_id.is_none());
        // And it does not stop a real timestamp from being made.
        assert!(anchor_workspace(wss, true).unwrap().anchored);
    }

    #[test]
    fn a_tree_that_reuses_subtrees_is_cut_off() {
        isolate_git();
        let tmp = tempfile::tempdir().unwrap();
        let repo = Repository::init_bare(tmp.path().join("git")).unwrap();
        let blob = repo.blob(b"x").unwrap();
        let mut node = {
            let mut b = repo.treebuilder(None).unwrap();
            b.insert("f", blob, 0o100644).unwrap();
            b.write().unwrap()
        };
        // 10 levels, each pointing at the level below 10 times: 10^10 paths, ~100 objects.
        for _ in 0..10 {
            let mut b = repo.treebuilder(None).unwrap();
            for name in ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] {
                b.insert(name, node, 0o040000).unwrap();
            }
            node = b.write().unwrap();
        }
        let tree = repo.find_tree(node).unwrap();
        let mut out = Vec::new();
        let mut budget = 2 * 1 + 16; // a manifest listing one file
        let started = std::time::Instant::now();
        assert!(collect_tree(&repo, &tree, "", 0, &mut out, &mut budget).is_err());
        assert!(started.elapsed().as_secs() < 5);
    }
}
