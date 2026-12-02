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

use crate::oake_core::{
    anchor_prepared, clean_path_string, expand_user_path, format_iso_millis, generate_ulid_at,
    get_oake_home, load_or_create_identity_internal, normalize_rel_path, now_iso, now_ms,
    read_limited, serialize_canonical_json, sha256_prefixed, sign_artifact_payload,
    verify_bundle, PreparedFilePayload,
};
use git2::{ObjectType, Oid, Repository, Signature};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, Once};
use std::time::UNIX_EPOCH;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const MANIFEST_CANON: &str = "manifest/v1";
const MANIFEST_VERSION: &str = "oake-manifest/v1";
const REPLAY_VERSION: &str = "oake-replay/v1";
const GENESIS: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
/// Files larger than this are listed in the manifest as skipped, not stored.
const MAX_SNAPSHOT_FILE_BYTES: u64 = 100 * 1024 * 1024;
/// A file changed this recently is always re-read, so the stat cache cannot miss an edit.
const CACHE_TRUST_AFTER_NS: u64 = 2_000_000_000;
const MAX_TREE_DEPTH: usize = 64;
const MAX_JSON_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PACK_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_PROOF_BYTES: u64 = 24 * 1024 * 1024;

static STORE_LOCK: Mutex<()> = Mutex::new(());
static GIT_ISOLATION: Once = Once::new();

// ============================================================================
// DTOs (JSON contract for the UI)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofInfo {
    /// "saved" | "timestamped" | "confirmed"
    pub state: String,
    pub anchor_entry_id: Option<String>,
    pub anchored_at: Option<String>,
    pub tsa_count: usize,
    pub btc_block: Option<u64>,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotResult {
    pub created: bool,
    pub snapshot: Option<SnapshotSummary>,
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

/// Writes through a new temporary file, then renames it into place. The temporary file
/// gets a fresh name and must not exist yet, so a planted file or symlink there is never
/// written through, and the rename replaces a symlink at `path` rather than its target.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp-{}", generate_ulid_at(now_ms()).to_ascii_lowercase()));
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut f| f.write_all(bytes));
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to write {}: {}", tmp.display(), e));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to write {}: {}", path.display(), e)
    })
}

fn read_repo_id(root: &Path) -> Option<String> {
    let id = fs::read_to_string(root.join(".oake").join("repo-id")).ok()?;
    let id = id.trim();
    valid_repo_id(id).then(|| id.to_string())
}

/// Which store a folder uses. The folder's own `.oake/repo-id` is only a hint, since
/// anyone can write it and copying a folder copies it. Each store records the folder
/// it belongs to (`<store>/root`), and the hint is used only when:
/// - this computer made that store, and
/// - the store belongs to this folder, or its folder has moved here (the old place
///   no longer names this store).
/// Otherwise, for example for a copy of a protected folder, the folder gets a new store.
fn open_store(root: &Path) -> Result<Store, String> {
    isolate_git();
    let oake_dir = root.join(".oake");
    // A .oake that points elsewhere would make OAKe write outside the folder.
    if fs::symlink_metadata(&oake_dir).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!("{} is a link to another place. Remove it and try again.", oake_dir.display()));
    }
    fs::create_dir_all(&oake_dir)
        .map_err(|e| format!("Failed to create {}: {}", oake_dir.display(), e))?;
    let id_path = oake_dir.join("repo-id");
    let repos = get_oake_home()?.join("repos");
    let root_str = root.to_string_lossy().to_string();
    let reuse = read_repo_id(root).filter(|id| match fs::read_to_string(repos.join(id).join("root")) {
        Ok(owner) => owner == root_str || read_repo_id(Path::new(&owner)).as_deref() != Some(id.as_str()),
        Err(_) => false,
    });
    let repo_id = match reuse {
        Some(id) => id,
        None => {
            let fresh = generate_ulid_at(now_ms()).to_ascii_lowercase();
            write_atomic(&id_path, format!("{}\n", fresh).as_bytes())?;
            fresh
        }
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

fn read_rows(store: &Store) -> Result<Vec<SnapshotRow>, String> {
    let path = rows_path(store);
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

fn read_trusted_anchors(store: &Store) -> Result<HashMap<String, TrustedAnchor>, String> {
    let path = store.dir.join("anchors.jsonl");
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

fn is_junk_dir(name: &str) -> bool {
    matches!(name, ".git" | ".oake" | "node_modules" | "__pycache__" | ".venv")
}

fn is_junk_file(name: &str) -> bool {
    name == ".DS_Store"
        || name == "Thumbs.db"
        || name.starts_with("~$")
        || name.starts_with(".~lock.")
        || name.ends_with(".tmp")
}

fn mtime_ns(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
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

fn scan_folder(
    store: &Store,
    root: &Path,
) -> Result<(Vec<ScannedFile>, Vec<SkippedFile>), String> {
    let mut cache = load_cache(store);
    let mut fresh_cache: HashMap<String, CacheEntry> = HashMap::new();
    let odb = store.repo.odb().map_err(ge)?;
    let now_ns = now_ms().saturating_mul(1_000_000);
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.filter_map(|e| e.ok()) {
            let Ok(file_type) = entry.file_type() else { continue };
            let name = entry.file_name().to_string_lossy().to_string();
            let abs = entry.path();
            if file_type.is_dir() {
                if !is_junk_dir(&name) {
                    stack.push(abs);
                }
                continue;
            }
            if !file_type.is_file() || is_junk_file(&name) {
                continue;
            }
            let rel = normalize_rel_path(abs.strip_prefix(root).unwrap_or(&abs));
            let Ok(meta) = entry.metadata() else {
                skipped.push(SkippedFile { path: rel, size: 0, reason: "unreadable".into() });
                continue;
            };
            let size = meta.len();
            if size > MAX_SNAPSHOT_FILE_BYTES {
                skipped.push(SkippedFile { path: rel, size, reason: "too-large".into() });
                continue;
            }
            let mtime = mtime_ns(&meta);
            if let Some(hit) = cache.remove(&rel) {
                let trusted = mtime != 0 && mtime + CACHE_TRUST_AFTER_NS < now_ns;
                if trusted && hit.size == size && hit.mtime_ns == mtime {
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
            let bytes = match fs::read(&abs) {
                Ok(b) => b,
                Err(_) => {
                    skipped.push(SkippedFile { path: rel, size, reason: "unreadable".into() });
                    continue;
                }
            };
            let sha = sha256_prefixed(&bytes);
            let oid = store.repo.blob(&bytes).map_err(ge)?;
            fresh_cache.insert(
                rel.clone(),
                CacheEntry { size: bytes.len() as u64, mtime_ns: mtime, sha256: sha.clone(), oid: oid.to_string() },
            );
            files.push(ScannedFile { path: rel, sha256: sha, size: bytes.len() as u64, oid });
        }
    }
    save_cache(store, &fresh_cache);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    skipped.sort_by(|a, b| a.path.cmp(&b.path));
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

/// Only a timestamp token this computer received counts. "confirmed" (Bitcoin) is never
/// reported: nothing here checks a block header, so it would be an unchecked claim.
fn proof_state_of(anchor: &TrustedAnchor) -> &'static str {
    if anchor.tsa_count > 0 {
        "timestamped"
    } else {
        "saved"
    }
}

/// Each snapshot is covered by the first anchored snapshot at or after it.
fn proof_infos(
    rows: &[SnapshotRow],
    anchors: &HashMap<String, TrustedAnchor>,
) -> HashMap<u64, ProofInfo> {
    let mut out = HashMap::new();
    let mut cover: Option<&TrustedAnchor> = None;
    for row in rows.iter().rev() {
        if let Some(a) = anchors.get(&row.manifest_hash.to_ascii_lowercase()) {
            cover = Some(a);
        }
        let info = match cover {
            Some(a) if proof_state_of(a) != "saved" => ProofInfo {
                state: proof_state_of(a).to_string(),
                anchor_entry_id: Some(a.entry_id.clone()),
                anchored_at: Some(a.captured_ts.clone()),
                tsa_count: a.tsa_count,
                btc_block: None,
            },
            _ => saved_proof(),
        };
        out.insert(row.sequence, info);
    }
    out
}

fn summarize(row: &SnapshotRow, proof: ProofInfo) -> SnapshotSummary {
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
    }
}

fn saved_proof() -> ProofInfo {
    ProofInfo { state: "saved".into(), anchor_entry_id: None, anchored_at: None, tsa_count: 0, btc_block: None }
}

// ============================================================================
// Commands
// ============================================================================

pub fn snapshot_workspace(path: String) -> Result<SnapshotResult, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "Snapshot lock poisoned".to_string())?;
    snapshot_locked(&path)
}

fn diff_manifests(prev: Option<&Manifest>, now: &[ManifestFile]) -> (Vec<String>, Vec<String>, Vec<String>) {
    let before: HashMap<&str, &str> = prev
        .map(|m| m.files.iter().map(|f| (f.path.as_str(), f.sha256.as_str())).collect())
        .unwrap_or_default();
    let after: HashMap<&str, &str> = now.iter().map(|f| (f.path.as_str(), f.sha256.as_str())).collect();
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
        if !after.contains_key(p) {
            removed.push((*p).to_string());
        }
    }
    added.sort();
    modified.sort();
    removed.sort();
    (added, modified, removed)
}

fn snapshot_locked(path: &str) -> Result<SnapshotResult, String> {
    let root = workspace_root(path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let prev = rows.last();

    let (files, skipped) = scan_folder(&store, &root)?;
    if files.is_empty() && prev.is_none() {
        return Ok(SnapshotResult { created: false, snapshot: None });
    }
    let tree_oid = build_tree(&store.repo, &files)?;
    if let Some(p) = prev {
        if p.tree_id == tree_oid.to_string() {
            return Ok(SnapshotResult { created: false, snapshot: None });
        }
    }

    let sequence = prev.map(|p| p.sequence + 1).unwrap_or(1);
    let manifest_files: Vec<ManifestFile> = files
        .iter()
        .map(|f| ManifestFile { path: f.path.clone(), sha256: f.sha256.clone(), size: f.size })
        .collect();
    let prev_manifest = match prev {
        Some(p) => Some(load_manifest(&store, p.sequence)?),
        None => None,
    };
    let (added, modified, removed) = diff_manifests(prev_manifest.as_ref(), &manifest_files);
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
    Ok(SnapshotResult { created: true, snapshot: Some(summarize(&row, saved_proof())) })
}

pub fn list_snapshots(path: String) -> Result<Vec<SnapshotSummary>, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "Snapshot lock poisoned".to_string())?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let mut proofs = proof_infos(&rows, &read_trusted_anchors(&store)?);
    Ok(rows
        .iter()
        .rev()
        .map(|r| summarize(r, proofs.remove(&r.sequence).unwrap_or_else(saved_proof)))
        .collect())
}

pub fn snapshot_changes(path: String, snapshot_id: String) -> Result<SnapshotChanges, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "Snapshot lock poisoned".to_string())?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let row = find_row(&rows, &snapshot_id)?;
    let manifest = load_manifest(&store, row.sequence)?;
    let prev = if row.sequence > 1 { Some(load_manifest(&store, row.sequence - 1)?) } else { None };
    let (added, modified, removed) = diff_manifests(prev.as_ref(), &manifest.files);
    Ok(SnapshotChanges { added, modified, removed })
}

pub fn anchor_workspace(path: String, offline: bool) -> Result<SnapshotAnchorResult, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "Snapshot lock poisoned".to_string())?;
    // Anchor the folder as it is now, not as it was at the last timer tick.
    snapshot_locked(&path)?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let Some(head) = rows.last() else {
        return Err("Nothing to timestamp yet: the folder has no files.".to_string());
    };
    let anchors = read_trusted_anchors(&store)?;
    let anchored_already = |hash: &str| {
        anchors.get(&hash.to_ascii_lowercase()).map(|a| proof_state_of(a) != "saved")
    };
    // A save that got no timestamp is retried, unless the user chose offline mode.
    let head_done = match anchored_already(&head.manifest_hash) {
        Some(true) => true,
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
    let batch = anchor_prepared(&root, clean_path_string(&root), repo_name, vec![payload], Some(note), offline)?;
    let entry = batch.entries.first();
    if let Some(e) = entry {
        append_trusted_anchor(
            &store,
            &TrustedAnchor {
                manifest_hash: head.manifest_hash.clone(),
                entry_id: e.entry_id.clone(),
                bundle_path: e.bundle_path.clone(),
                captured_ts: e.captured_ts.clone(),
                tsa_count: e.tsa_count,
                ots_status: e.ots_status.clone(),
            },
        )?;
    }
    Ok(SnapshotAnchorResult {
        anchored: entry.is_some(),
        entry_id: entry.map(|e| e.entry_id.clone()),
        snapshot_id: Some(head.id.clone()),
        covers_snapshots: covers,
        ots_status: entry.map(|e| e.ots_status.clone()).unwrap_or_default(),
        tsas: entry.map(|e| e.tsas.clone()).unwrap_or_default(),
    })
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
    let _guard = STORE_LOCK.lock().map_err(|_| "Snapshot lock poisoned".to_string())?;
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
    let _guard = STORE_LOCK.lock().map_err(|_| "Snapshot lock poisoned".to_string())?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    if rows.is_empty() {
        return Err("There are no snapshots to replay yet.".to_string());
    }
    let from_idx = match from_snapshot_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => find_row(&rows, id)?.sequence as usize - 1,
        None => 0,
    };
    let to_idx = match to_snapshot_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(id) => find_row(&rows, id)?.sequence as usize - 1,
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
    let replay_json = json!({
        "version": REPLAY_VERSION,
        "workspace": root.file_name().map(|s| s.to_string_lossy().to_string()),
        "created_at": format_iso_millis(chrono::Utc::now()),
        "snapshots": snapshots_json,
        "anchors": anchors_json,
    });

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
struct ReplayFile {
    version: String,
    snapshots: Vec<ReplaySnapshotRef>,
    anchors: Vec<ReplayAnchorRef>,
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

    let mut checks = Vec::with_capacity(ordered.len());
    let mut prev: Option<&ReplaySnapshotRef> = None;
    for s in &ordered {
        let mut problem: Option<String> = None;
        let result = (|| -> Result<(), String> {
            if let Some(p) = prev {
                if s.sequence != p.sequence + 1 {
                    return Err("a snapshot is missing from the replay".to_string());
                }
            }
            if !s.manifest_file.starts_with("manifests/") {
                return Err("the replay is damaged".to_string());
            }
            let raw = archive.read(&s.manifest_file, MAX_JSON_BYTES)?;
            if !sha256_prefixed(&raw).eq_ignore_ascii_case(&s.manifest_hash) {
                return Err("the manifest was changed after it was recorded".to_string());
            }
            let manifest: Manifest = serde_json::from_slice(&raw).map_err(|_| "the manifest is damaged".to_string())?;
            if let Some(p) = prev {
                if !manifest.parent.eq_ignore_ascii_case(&p.manifest_hash) {
                    return Err("the chain of snapshots is broken here".to_string());
                }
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
