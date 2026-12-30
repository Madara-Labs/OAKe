//! Interactive git2 replay machine: verify, rehash, inspect, diff, and restore saved states.
//!
//! Works uniformly on two sources:
//! - A `.oake-replay` file (unpacked into a bounded temporary bare git2 repository).
//! - A protected folder's local bare git2 store (`<OAKE_HOME>/repos/<repo-id>/git`).
//!
//! Trust invariant: git2 only stores and replays bytes. Every file hash and every manifest
//! hash is recomputed from the raw bytes git2 returns, never trusted from git object ids.

use super::*;
use git2::{DiffOptions, Patch};
use std::collections::BTreeSet;
use std::sync::OnceLock;
use std::time::Instant;

const MAX_REPLAY_SESSIONS: usize = 8;
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_DIFF_LINES: usize = 2000;
const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const FALLBACK_TREE_BUDGET: usize = 50_000;

// ============================================================================
// Public DTOs
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayFrameSummary {
    pub sequence: u64,
    pub id: String,
    pub parent_id: Option<String>,
    pub taken_at: String,
    pub recorded_manifest_hash: String,
    pub recomputed_manifest_hash: Option<String>,
    pub parent_manifest_hash: Option<String>,
    pub chain_ok: bool,
    pub manifest_ok: bool,
    pub files_ok: bool,
    pub proof_ok: bool,
    pub ok: bool,
    pub reason: Option<String>,
    pub file_count: usize,
    pub total_bytes: u64,
    pub added: usize,
    pub modified: usize,
    pub removed: usize,
    pub proof: ProofInfo,
    #[serde(default)]
    pub pruned_before: u64,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplaySessionInfo {
    pub session_id: String,
    pub source_kind: String,
    pub title: String,
    pub source_path: String,
    pub created_at: Option<String>,
    pub ok: bool,
    pub summary: String,
    pub rehash_ms: u64,
    pub total_files_rehashed: usize,
    pub total_bytes_rehashed: u64,
    pub snapshots: Vec<ReplayFrameSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayRehashResult {
    pub ok: bool,
    pub rehash_ms: u64,
    pub files_rehashed: usize,
    pub bytes_rehashed: u64,
    pub snapshots: Vec<ReplayFrameSummary>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayFileEntry {
    pub path: String,
    /// "added" | "modified" | "removed" | "unchanged"
    pub status: String,
    pub size: u64,
    pub prev_size: Option<u64>,
    pub recorded_sha256: Option<String>,
    pub recomputed_sha256: Option<String>,
    pub ok: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkippedFileInfo {
    pub path: String,
    pub size: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayStateDetail {
    pub frame: ReplayFrameSummary,
    pub rehash_ms: u64,
    pub files: Vec<ReplayFileEntry>,
    pub skipped: Vec<SkippedFileInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayDiffLine {
    /// "hunk" | "ctx" | "add" | "del"
    pub kind: String,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayFileInspection {
    pub path: String,
    pub status: String,
    pub is_binary: bool,
    pub truncated: bool,
    pub size: u64,
    pub prev_size: Option<u64>,
    pub recorded_sha256: Option<String>,
    pub recomputed_sha256: Option<String>,
    pub hash_ok: bool,
    pub content: Option<String>,
    pub image_data_url: Option<String>,
    pub diff_lines: Vec<ReplayDiffLine>,
    pub additions: usize,
    pub deletions: usize,
}

// ============================================================================
// Session registry
// ============================================================================

#[derive(Clone)]
struct SessionAnchor {
    artifact_hash: String,
    entry_id: String,
    proof_bytes: Option<Vec<u8>>,
    proof_path: Option<PathBuf>,
    captured_ts: Option<String>,
    /// Populated only for local workspace sessions from verified ledger records.
    /// Never populated from a `.oake-replay` file.
    ledger_confirmed_block: Option<u64>,
    ledger_confirmed_time: Option<String>,
    public_seq: Option<u64>,
    public_url: Option<String>,
}

#[derive(Clone)]
struct SessionSnapshot {
    sequence: u64,
    id: String,
    parent_id: Option<String>,
    taken_at: String,
    recorded_manifest_hash: String,
    manifest_raw: Vec<u8>,
    manifest_disk_path: Option<PathBuf>,
    note: Option<String>,
    pinned: bool,
}

struct ReplaySession {
    source_kind: String,
    title: String,
    source_path: String,
    workspace_root: Option<PathBuf>,
    created_at: Option<String>,
    git_dir: PathBuf,
    manifests_dir: Option<PathBuf>,
    bridge_manifests: HashMap<u64, Vec<u8>>,
    _temp_dir: Option<TempDir>,
    snapshots: Vec<SessionSnapshot>,
    anchors: Vec<SessionAnchor>,
    order: u64,
}

struct SessionRegistry {
    next_order: u64,
    sessions: HashMap<String, ReplaySession>,
}

fn registry() -> &'static Mutex<SessionRegistry> {
    static REG: OnceLock<Mutex<SessionRegistry>> = OnceLock::new();
    REG.get_or_init(|| {
        Mutex::new(SessionRegistry {
            next_order: 1,
            sessions: HashMap::new(),
        })
    })
}

fn insert_session(mut session: ReplaySession) -> Result<String, String> {
    let mut reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    let id = generate_ulid_at(now_ms()).to_ascii_lowercase();
    session.order = reg.next_order;
    reg.next_order += 1;
    while reg.sessions.len() >= MAX_REPLAY_SESSIONS {
        if let Some(oldest_key) = reg
            .sessions
            .iter()
            .min_by_key(|(_, s)| s.order)
            .map(|(k, _)| k.clone())
        {
            reg.sessions.remove(&oldest_key);
        } else {
            break;
        }
    }
    reg.sessions.insert(id.clone(), session);
    Ok(id)
}

#[derive(Deserialize)]
struct ExtendedReplaySnapshotRef {
    sequence: u64,
    id: String,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    taken_at: String,
    manifest_hash: String,
    manifest_file: String,
}

#[derive(Deserialize)]
struct ExtendedReplayAnchorRef {
    #[serde(default)]
    entry_id: String,
    artifact_hash: String,
    file: String,
}

#[derive(Deserialize)]
struct ExtendedReplayBridgeRef {
    sequence: u64,
    manifest_file: String,
}

#[derive(Deserialize)]
struct ExtendedReplayFile {
    version: String,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    snapshots: Vec<ExtendedReplaySnapshotRef>,
    anchors: Vec<ExtendedReplayAnchorRef>,
    #[serde(default)]
    bridge_manifests: Vec<ExtendedReplayBridgeRef>,
}

// ============================================================================
// Verification & rehashing core
// ============================================================================

#[derive(Clone)]
struct VerifiedAnchor {
    failed: Option<String>,
    proof: ProofInfo,
}

fn verify_anchor(anchor: &SessionAnchor, allow_ledger_confirmation: bool) -> VerifiedAnchor {
    let bytes = if let Some(ref p) = anchor.proof_path {
        match fs::read(p) {
            Ok(b) => b,
            Err(_) => {
                return VerifiedAnchor {
                    failed: Some("the timestamp proof file is missing or unreadable".to_string()),
                    proof: saved_proof(),
                };
            }
        }
    } else if let Some(ref b) = anchor.proof_bytes {
        b.clone()
    } else {
        return VerifiedAnchor {
            failed: Some("the timestamp proof file is missing".to_string()),
            proof: saved_proof(),
        };
    };

    let tmp_proof = std::env::temp_dir().join(format!(
        "oake-replay-proof-{}.oake.zip",
        generate_ulid_at(now_ms()).to_ascii_lowercase()
    ));
    if let Err(e) = fs::write(&tmp_proof, &bytes) {
        return VerifiedAnchor {
            failed: Some(format!("couldn't inspect proof: {}", e)),
            proof: saved_proof(),
        };
    }
    let verified = verify_bundle(tmp_proof.to_string_lossy().to_string(), None);
    let _ = fs::remove_file(&tmp_proof);

    match verified {
        Err(e) => VerifiedAnchor {
            failed: Some(e),
            proof: saved_proof(),
        },
        Ok(res) if res.verdict == "failed" => VerifiedAnchor {
            failed: Some(format!("timestamp proof failed: {}", res.conclusion)),
            proof: saved_proof(),
        },
        Ok(res)
            if !res.artifact_hash.eq_ignore_ascii_case(&anchor.artifact_hash)
                || res.canonicalization != MANIFEST_CANON =>
        {
            VerifiedAnchor {
                failed: Some("a timestamp proof does not belong to this version".to_string()),
                proof: saved_proof(),
            }
        }
        Ok(res) => {
            let checked = res
                .tsa_tokens
                .iter()
                .filter(|t| t.openssl_verified == Some(true) && t.digest_matches)
                .count();
            let confirmed = allow_ledger_confirmation
                && checked > 0
                && anchor.ledger_confirmed_block.is_some();
            let state = if confirmed {
                "confirmed"
            } else if checked > 0 {
                "timestamped"
            } else {
                "saved"
            };
            let anchored_at = if checked > 0 {
                if !res.client_ts.is_empty() {
                    Some(res.client_ts)
                } else {
                    anchor.captured_ts.clone()
                }
            } else {
                None
            };
            let entry_id = if !res.entry_id.is_empty() {
                res.entry_id
            } else {
                anchor.entry_id.clone()
            };
            VerifiedAnchor {
                failed: None,
                proof: ProofInfo {
                    state: state.to_string(),
                    anchor_entry_id: if checked > 0 { Some(entry_id) } else { None },
                    anchored_at,
                    tsa_count: checked,
                    btc_block: if confirmed { anchor.ledger_confirmed_block } else { None },
                    btc_time: if confirmed { anchor.ledger_confirmed_time.clone() } else { None },
                    public_seq: if allow_ledger_confirmation && checked > 0 {
                        anchor.public_seq
                    } else {
                        None
                    },
                    public_url: if allow_ledger_confirmation && checked > 0 {
                        anchor.public_url.clone()
                    } else {
                        None
                    },
                    ots_status: if confirmed {
                        Some("upgraded".to_string())
                    } else if checked > 0 && !res.ots_status.is_empty() {
                        Some(if res.ots_status == "upgraded" {
                            "pending".to_string()
                        } else {
                            res.ots_status
                        })
                    } else {
                        None
                    },
                    ots_reason: None,
                    ots_retry_until_ms: None,
                    ots_error: None,
                },
            }
        }
    }
}

fn verify_all_anchors(
    snapshots: &[SessionSnapshot],
    anchors: &[SessionAnchor],
    allow_ledger_confirmation: bool,
) -> HashMap<u64, VerifiedAnchor> {
    let mut by_hash: HashMap<String, VerifiedAnchor> = HashMap::new();
    for a in anchors {
        let key = a.artifact_hash.to_ascii_lowercase();
        by_hash.insert(key, verify_anchor(a, allow_ledger_confirmation));
    }

    // Walk newest to oldest: each version is covered by the first anchor at or after it.
    let mut cover_for: HashMap<u64, VerifiedAnchor> = HashMap::new();
    let mut cover: Option<VerifiedAnchor> = None;
    for s in snapshots.iter().rev() {
        let key = s.recorded_manifest_hash.to_ascii_lowercase();
        if let Some(checked) = by_hash.get(&key) {
            if checked.failed.is_some() || checked.proof.state != "saved" {
                cover = Some(checked.clone());
            } else if cover.is_none() {
                cover = Some(checked.clone());
            }
        }
        if let Some(ref c) = cover {
            cover_for.insert(s.sequence, c.clone());
        }
    }
    cover_for
}

fn load_snapshot_manifest_bytes(snap: &SessionSnapshot) -> Result<Vec<u8>, String> {
    if let Some(ref disk) = snap.manifest_disk_path {
        fs::read(disk).map_err(|_| "the manifest file is missing or unreadable".to_string())
    } else {
        Ok(snap.manifest_raw.clone())
    }
}

struct EvaluatedSnapshot {
    frame: ReplayFrameSummary,
    files: Vec<ReplayFileEntry>,
    skipped: Vec<SkippedFileInfo>,
    files_rehashed: usize,
    bytes_rehashed: u64,
    parsed_manifest: Option<Manifest>,
}

fn load_bridge_manifest_bytes(session: &ReplaySession, seq: u64) -> Result<Vec<u8>, String> {
    if let Some(raw) = session.bridge_manifests.get(&seq) {
        return Ok(raw.clone());
    }
    if let Some(ref dir) = session.manifests_dir {
        let p = dir.join(manifest_file_name(seq));
        return fs::read(&p).map_err(|_| "a version is missing from the history".to_string());
    }
    Err("a version is missing from the history".to_string())
}

fn evaluate_snapshot(
    session: &ReplaySession,
    repo: &Repository,
    snap: &SessionSnapshot,
    prev_snap: Option<&SessionSnapshot>,
    compare_manifest: Option<&Manifest>,
    compare_snap: Option<&SessionSnapshot>,
    anchor_cover: Option<&VerifiedAnchor>,
    include_file_entries: bool,
) -> EvaluatedSnapshot {
    let mut first_problem: Option<String> = None;
    let mut set_problem = |msg: String| {
        if first_problem.is_none() {
            first_problem = Some(msg);
        }
    };

    // 1. Read & verify raw manifest bytes
    let raw_result = load_snapshot_manifest_bytes(snap);
    let mut raw_manifest_ok = false;
    let mut parsed_manifest: Option<Manifest> = None;
    match raw_result {
        Err(e) => set_problem(e),
        Ok(raw) => {
            raw_manifest_ok = sha256_prefixed(&raw).eq_ignore_ascii_case(&snap.recorded_manifest_hash);
            if !raw_manifest_ok {
                set_problem("the manifest was changed after it was recorded".to_string());
            }
            match serde_json::from_slice::<Manifest>(&raw) {
                Ok(m) => parsed_manifest = Some(m),
                Err(_) => set_problem("the manifest is damaged".to_string()),
            }
        }
    }

    // 2. Check hash-chain continuity (supporting verified bridge manifests across pruned spans)
    let mut chain_ok = true;
    let mut pruned_before = 0u64;
    if let Some(ref m) = parsed_manifest {
        if let Some(prev) = prev_snap {
            match verify_manifest_bridge(
                prev.sequence,
                &prev.recorded_manifest_hash,
                snap.sequence,
                &m.parent,
                |seq| load_bridge_manifest_bytes(session, seq),
            ) {
                Ok(bridged) => pruned_before = bridged,
                Err(msg) => {
                    chain_ok = false;
                    set_problem(msg);
                }
            }
        } else if snap.sequence == 1 && !m.parent.eq_ignore_ascii_case(GENESIS) {
            chain_ok = false;
            set_problem("the first version does not start a valid chain".to_string());
        }
    } else {
        chain_ok = false;
    }

    // 3. Rehash every blob from git2 directly (never trusting git object ids)
    let mut actual_files: Vec<ManifestFile> = Vec::new();
    let mut git_walk_ok = true;
    let mut budget = parsed_manifest
        .as_ref()
        .map(|m| m.files.len().saturating_mul(2).saturating_add(16))
        .unwrap_or(FALLBACK_TREE_BUDGET);

    match Oid::from_str(&snap.id)
        .map_err(|_| "the saved history is damaged".to_string())
        .and_then(|oid| {
            repo.find_commit(oid)
                .map_err(|_| "this version is missing from the saved history".to_string())
        })
        .and_then(|commit| {
            commit
                .tree()
                .map_err(|_| "this version is missing from the saved history".to_string())
        }) {
        Err(e) => {
            git_walk_ok = false;
            set_problem(e);
        }
        Ok(tree) => {
            if let Err(e) = collect_tree(repo, &tree, "", 0, &mut actual_files, &mut budget) {
                git_walk_ok = false;
                set_problem(e);
            }
        }
    }
    actual_files.sort_by(|a, b| a.path.cmp(&b.path));
    let files_rehashed = actual_files.len();
    let bytes_rehashed: u64 = actual_files.iter().map(|f| f.size).sum();

    // 4. Rebuild canonical manifest from live rehashed git2 blobs and recompute manifest hash
    let recomputed_manifest_hash = if git_walk_ok {
        parsed_manifest.as_ref().map(|m| {
            let mut skipped_sorted = m.skipped.clone();
            skipped_sorted.sort_by(|a, b| a.path.cmp(&b.path));
            let rebuilt = Manifest {
                v: m.v.clone(),
                parent: m.parent.clone(),
                files: actual_files.clone(),
                skipped: skipped_sorted,
            };
            let json = serialize_canonical_json(
                &serde_json::to_value(&rebuilt).unwrap_or(serde_json::Value::Null),
            );
            sha256_prefixed(json.as_bytes())
        })
    } else {
        None
    };

    // 5. Compare actual rehashed files against manifest files
    let mut files_ok = git_walk_ok && parsed_manifest.is_some();
    let mut expected_map: HashMap<&str, &ManifestFile> = HashMap::new();
    let mut actual_map: HashMap<&str, &ManifestFile> = HashMap::new();
    if let Some(ref m) = parsed_manifest {
        for f in &m.files {
            expected_map.insert(f.path.as_str(), f);
        }
    }
    for f in &actual_files {
        actual_map.insert(f.path.as_str(), f);
    }

    if let Some(ref m) = parsed_manifest {
        let mut expected_sorted = m.files.clone();
        expected_sorted.sort_by(|a, b| a.path.cmp(&b.path));
        if git_walk_ok {
            if actual_files.len() != expected_sorted.len() {
                files_ok = false;
                set_problem("the saved files do not match the manifest".to_string());
            } else {
                for (a, e) in actual_files.iter().zip(expected_sorted.iter()) {
                    if a != e {
                        files_ok = false;
                        set_problem(format!("{} does not match what was recorded", e.path));
                        break;
                    }
                }
            }
        }
    }

    let manifest_ok = raw_manifest_ok
        && recomputed_manifest_hash
            .as_deref()
            .is_some_and(|h| h.eq_ignore_ascii_case(&snap.recorded_manifest_hash));
    if raw_manifest_ok && !manifest_ok {
        set_problem("recomputed fingerprint does not match the recorded manifest".to_string());
    }

    // 6. Proof check
    let mut proof_ok = true;
    let mut proof = saved_proof();
    if let Some(cover) = anchor_cover {
        if let Some(ref err) = cover.failed {
            proof_ok = false;
            set_problem(err.clone());
        } else {
            proof = cover.proof.clone();
        }
    }

    // 7. Compute diff counts vs comparison version (previous version by default)
    let current_files_for_diff: &[ManifestFile] = parsed_manifest
        .as_ref()
        .map(|m| m.files.as_slice())
        .unwrap_or(actual_files.as_slice());
    let current_skipped = parsed_manifest.as_ref().map(|m| m.skipped.as_slice()).unwrap_or_default();
    let compare_manifest = compare_manifest.zip(compare_snap).map(|(m, c)| {
        let earlier = session.snapshots.iter().rev().filter(|s| s.sequence < c.sequence);
        with_last_known(
            m.clone(),
            current_skipped,
            earlier.map_while(|s| serde_json::from_slice(&load_snapshot_manifest_bytes(s).ok()?).ok()),
        )
    });
    let compare_manifest = compare_manifest.as_ref();
    let (added_paths, modified_paths, removed_paths) =
        diff_manifests(
            compare_manifest,
            current_files_for_diff,
            current_skipped,
        );

    // 8. Build detailed per-file entries when requested
    let mut file_entries = Vec::new();
    if include_file_entries {
        let prev_map: HashMap<&str, &ManifestFile> = compare_manifest
            .map(|m| m.files.iter().map(|f| (f.path.as_str(), f)).collect())
            .unwrap_or_default();
        let added_set: HashSet<&str> = added_paths.iter().map(|s| s.as_str()).collect();
        let modified_set: HashSet<&str> = modified_paths.iter().map(|s| s.as_str()).collect();
        let removed_set: HashSet<&str> = removed_paths.iter().map(|s| s.as_str()).collect();

        let mut all_paths: BTreeSet<&str> = BTreeSet::new();
        for p in expected_map.keys() {
            all_paths.insert(*p);
        }
        for p in actual_map.keys() {
            all_paths.insert(*p);
        }
        for p in &removed_set {
            all_paths.insert(*p);
        }

        for path in all_paths {
            let exp = expected_map.get(path).copied();
            let act = actual_map.get(path).copied();
            let prev_f = prev_map.get(path).copied();
            let status = if removed_set.contains(path) && exp.is_none() && act.is_none() {
                "removed"
            } else if added_set.contains(path) {
                "added"
            } else if modified_set.contains(path) {
                "modified"
            } else {
                "unchanged"
            };
            let (ok, reason) = if status == "removed" {
                (true, None)
            } else {
                match (exp, act) {
                    (Some(e), Some(a)) => {
                        if e.sha256.eq_ignore_ascii_case(&a.sha256) && e.size == a.size {
                            (true, None)
                        } else if !e.sha256.eq_ignore_ascii_case(&a.sha256) {
                            (false, Some("recomputed hash does not match manifest".to_string()))
                        } else {
                            (false, Some("stored size does not match manifest".to_string()))
                        }
                    }
                    (Some(_), None) => (false, Some("missing from saved history".to_string())),
                    (None, Some(_)) => (false, Some("unexpected file in saved history".to_string())),
                    (None, None) => (true, None),
                }
            };
            file_entries.push(ReplayFileEntry {
                path: path.to_string(),
                status: status.to_string(),
                size: act.or(exp).map(|f| f.size).unwrap_or(0),
                prev_size: prev_f.map(|f| f.size),
                recorded_sha256: exp.map(|f| f.sha256.clone()),
                recomputed_sha256: act.map(|f| f.sha256.clone()),
                ok,
                reason,
            });
        }
    }

    let skipped = parsed_manifest
        .as_ref()
        .map(|m| {
            m.skipped
                .iter()
                .map(|s| SkippedFileInfo {
                    path: s.path.clone(),
                    size: s.size,
                    reason: s.reason.clone(),
                })
                .collect()
        })
        .unwrap_or_default();

    let ok = first_problem.is_none() && chain_ok && manifest_ok && files_ok && proof_ok;
    let frame = ReplayFrameSummary {
        sequence: snap.sequence,
        id: snap.id.clone(),
        parent_id: snap.parent_id.clone(),
        taken_at: snap.taken_at.clone(),
        recorded_manifest_hash: snap.recorded_manifest_hash.clone(),
        recomputed_manifest_hash,
        parent_manifest_hash: parsed_manifest.as_ref().map(|m| m.parent.clone()),
        chain_ok,
        manifest_ok,
        files_ok,
        proof_ok,
        ok,
        reason: first_problem,
        file_count: parsed_manifest
            .as_ref()
            .map(|m| m.files.len())
            .unwrap_or(actual_files.len()),
        total_bytes: parsed_manifest
            .as_ref()
            .map(|m| m.files.iter().map(|f| f.size).sum())
            .unwrap_or(bytes_rehashed),
        added: added_paths.len(),
        modified: modified_paths.len(),
        removed: removed_paths.len(),
        proof,
        pruned_before,
        note: snap.note.clone(),
        pinned: snap.pinned,
    };

    EvaluatedSnapshot {
        frame,
        files: file_entries,
        skipped,
        files_rehashed,
        bytes_rehashed,
        parsed_manifest,
    }
}

fn summarize_verification(frames: &[ReplayFrameSummary]) -> (bool, String) {
    let total = frames.len();
    let good = frames.iter().filter(|f| f.ok).count();
    let proven = frames
        .iter()
        .filter(|f| f.ok && f.proof.state != "saved")
        .count();
    let ok = good == total;
    let summary = if ok {
        format!(
            "All {} {} rehashed and verified. {} {} covered by a proof.",
            total,
            if total == 1 { "version" } else { "versions" },
            proven,
            if proven == 1 { "is" } else { "are" }
        )
    } else {
        format!(
            "{} of {} {} could not be verified.",
            total - good,
            total,
            if total == 1 { "version" } else { "versions" }
        )
    };
    (ok, summary)
}

fn evaluate_all_session_snapshots(
    session: &ReplaySession,
) -> Result<(Vec<ReplayFrameSummary>, usize, u64, u64), String> {
    let started = Instant::now();
    let repo = Repository::open_bare(&session.git_dir).map_err(ge)?;
    let allow_ledger = session.source_kind == "workspace";
    let anchor_covers = verify_all_anchors(&session.snapshots, &session.anchors, allow_ledger);

    let mut frames = Vec::with_capacity(session.snapshots.len());
    let mut total_files = 0usize;
    let mut total_bytes = 0u64;
    let mut prev_snap: Option<&SessionSnapshot> = None;
    let mut prev_manifest: Option<Manifest> = None;

    for snap in &session.snapshots {
        let eval = evaluate_snapshot(
            session,
            &repo,
            snap,
            prev_snap,
            prev_manifest.as_ref(),
            prev_snap,
            anchor_covers.get(&snap.sequence),
            false,
        );
        total_files = total_files.saturating_add(eval.files_rehashed);
        total_bytes = total_bytes.saturating_add(eval.bytes_rehashed);
        frames.push(eval.frame);
        prev_snap = Some(snap);
        prev_manifest = eval.parsed_manifest;
    }

    let elapsed_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    Ok((frames, total_files, total_bytes, elapsed_ms))
}

// ============================================================================
// Loading sessions
// ============================================================================

fn build_file_session(replay_path: &str) -> Result<ReplaySession, String> {
    isolate_git();
    let abs = expand_user_path(replay_path, dirs::home_dir().as_deref());
    if !abs.is_file() {
        return Err(format!("Replay file not found: {}", replay_path));
    }
    let bytes = fs::read(&abs).map_err(|e| format!("Failed to read {}: {}", abs.display(), e))?;
    let archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|_| "This is not a replay file.".to_string())?;
    let mut archive = ReplayReader::new(archive);
    let replay: ExtendedReplayFile =
        serde_json::from_slice(&archive.read("replay.json", MAX_JSON_BYTES)?)
            .map_err(|_| "The replay file is damaged.".to_string())?;
    if replay.version != REPLAY_VERSION {
        return Err("This replay was made by a newer version of OAKe.".to_string());
    }
    if replay.snapshots.is_empty() {
        return Err("The replay contains no versions.".to_string());
    }
    if replay.anchors.len() > replay.snapshots.len() {
        return Err("The replay file is damaged.".to_string());
    }

    let tmp_dir = TempDir(std::env::temp_dir().join(format!(
        "oake-replay-session-{}",
        generate_ulid_at(now_ms()).to_ascii_lowercase()
    )));
    fs::create_dir_all(&tmp_dir.0).map_err(|e| e.to_string())?;
    let git_dir = tmp_dir.0.join("git");
    let repo = Repository::init_bare(&git_dir).map_err(ge)?;
    let pack = archive.read("history.pack", MAX_PACK_BYTES)?;
    {
        let odb = repo.odb().map_err(ge)?;
        let mut writer = odb.packwriter().map_err(ge)?;
        writer
            .write_all(&pack)
            .map_err(|e| format!("The history in this replay is damaged: {}", e))?;
        writer
            .commit()
            .map_err(|_| "The history in this replay is damaged.".to_string())?;
    }

    let mut seen_anchors = HashSet::new();
    let mut anchors = Vec::with_capacity(replay.anchors.len());
    for a in &replay.anchors {
        if !seen_anchors.insert(a.artifact_hash.to_ascii_lowercase()) {
            return Err("The replay file is damaged.".to_string());
        }
        let proof_bytes = archive.read(&a.file, MAX_PROOF_BYTES).ok();
        anchors.push(SessionAnchor {
            artifact_hash: a.artifact_hash.clone(),
            entry_id: a.entry_id.clone(),
            proof_bytes,
            proof_path: None,
            captured_ts: None,
            ledger_confirmed_block: None,
            ledger_confirmed_time: None,
            public_seq: None,
            public_url: None,
        });
    }

    let mut refs = replay.snapshots;
    refs.sort_by_key(|s| s.sequence);
    let mut snapshots = Vec::with_capacity(refs.len());
    for s in refs {
        if !s.manifest_file.starts_with("manifests/") {
            return Err("The replay file is damaged.".to_string());
        }
        let manifest_raw = archive.read(&s.manifest_file, MAX_JSON_BYTES)?;
        snapshots.push(SessionSnapshot {
            sequence: s.sequence,
            id: s.id,
            parent_id: s.parent_id,
            taken_at: s.taken_at,
            recorded_manifest_hash: s.manifest_hash,
            manifest_raw,
            manifest_disk_path: None,
            note: None,
            pinned: false,
        });
    }

    let mut bridge_manifests = HashMap::new();
    for b in &replay.bridge_manifests {
        if !b.manifest_file.starts_with("manifests/") {
            return Err("The replay file is damaged.".to_string());
        }
        let raw = archive.read(&b.manifest_file, MAX_JSON_BYTES)?;
        if bridge_manifests.insert(b.sequence, raw).is_some() {
            return Err("The replay file is damaged.".to_string());
        }
    }

    let title = replay
        .workspace
        .filter(|w| !w.trim().is_empty())
        .or_else(|| abs.file_name().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_else(|| "Replay".to_string());

    Ok(ReplaySession {
        source_kind: "file".to_string(),
        title,
        source_path: clean_path_string(&abs),
        workspace_root: None,
        created_at: replay.created_at,
        git_dir,
        manifests_dir: None,
        bridge_manifests,
        _temp_dir: Some(tmp_dir),
        snapshots,
        anchors,
        order: 0,
    })
}

fn build_workspace_session(path: &str) -> Result<ReplaySession, String> {
    let _guard = lock_store()?;
    let root = workspace_root(path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    if rows.is_empty() {
        return Err("There are no saved versions to replay yet.".to_string());
    }
    let trusted_anchors = read_trusted_anchors(&store)?;
    let endpoint = ledger::ledger_endpoint().ok();
    let published = endpoint
        .as_deref()
        .map(|e| read_published(&store, e))
        .unwrap_or_default();

    let notes = read_snapshot_notes(&store);
    let mut snapshots = Vec::with_capacity(rows.len());
    for row in &rows {
        let mpath = manifest_path(&store, row.sequence);
        let manifest_raw = fs::read(&mpath).unwrap_or_default();
        let meta = notes.get(&row.manifest_hash.to_ascii_lowercase());
        snapshots.push(SessionSnapshot {
            sequence: row.sequence,
            id: row.id.clone(),
            parent_id: row.parent_id.clone(),
            taken_at: row.taken_at.clone(),
            recorded_manifest_hash: row.manifest_hash.clone(),
            manifest_raw,
            manifest_disk_path: Some(mpath),
            note: meta.and_then(|m| m.note.clone()),
            pinned: meta.is_some_and(|m| m.pinned),
        });
    }

    let mut anchors = Vec::new();
    for a in trusted_anchors.values() {
        let proof_path = confined_proof_path(&root, &a.entry_id, &a.bundle_path).ok();
        let pub_rec = published.get(&a.entry_id);
        let ledger_rec = pub_rec.and_then(|p| p.ledger.as_ref());
        let confirmed = ledger_rec
            .is_some_and(|r| r.ots_status.as_deref() == Some("upgraded") && r.btc_block.is_some());
        anchors.push(SessionAnchor {
            artifact_hash: a.manifest_hash.clone(),
            entry_id: a.entry_id.clone(),
            proof_bytes: None,
            proof_path,
            captured_ts: Some(a.captured_ts.clone()),
            ledger_confirmed_block: if confirmed {
                ledger_rec.and_then(|r| r.btc_block)
            } else {
                None
            },
            ledger_confirmed_time: if confirmed {
                ledger_rec.and_then(|r| r.btc_time.clone())
            } else {
                None
            },
            public_seq: pub_rec.map(|p| p.seq),
            public_url: match (pub_rec, endpoint.as_deref()) {
                (Some(p), Some(e)) => Some(ledger::record_url(e, p.seq)),
                _ => None,
            },
        });
    }

    let title = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| clean_path_string(&root));

    Ok(ReplaySession {
        source_kind: "workspace".to_string(),
        title,
        source_path: clean_path_string(&root),
        workspace_root: Some(root),
        created_at: None,
        git_dir: store.dir.join("git"),
        manifests_dir: Some(store.dir.join("manifests")),
        bridge_manifests: HashMap::new(),
        _temp_dir: None,
        snapshots,
        anchors,
        order: 0,
    })
}

// ============================================================================
// Public commands
// ============================================================================

pub fn open_replay(source_kind: String, path: String) -> Result<ReplaySessionInfo, String> {
    let session = match source_kind.as_str() {
        "file" => build_file_session(&path)?,
        "workspace" => build_workspace_session(&path)?,
        _ => return Err(format!("Unknown replay source: {}", source_kind)),
    };

    let (frames, total_files_rehashed, total_bytes_rehashed, rehash_ms) =
        evaluate_all_session_snapshots(&session)?;
    let (ok, summary) = summarize_verification(&frames);

    let title = session.title.clone();
    let source_path = session.source_path.clone();
    let created_at = session.created_at.clone();
    let kind = session.source_kind.clone();
    let session_id = insert_session(session)?;

    Ok(ReplaySessionInfo {
        session_id,
        source_kind: kind,
        title,
        source_path,
        created_at,
        ok,
        summary,
        rehash_ms,
        total_files_rehashed,
        total_bytes_rehashed,
        snapshots: frames,
    })
}

pub fn close_replay(session_id: String) -> Result<(), String> {
    let mut reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    reg.sessions.remove(&session_id);
    Ok(())
}

pub fn replay_rehash(
    session_id: String,
    sequence: Option<u64>,
) -> Result<ReplayRehashResult, String> {
    let reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    let session = reg
        .sessions
        .get(&session_id)
        .ok_or_else(|| "Replay session expired. Open the replay again.".to_string())?;

    if let Some(seq) = sequence {
        let started = Instant::now();
        let idx = session
            .snapshots
            .iter()
            .position(|s| s.sequence == seq)
            .ok_or_else(|| format!("Version {} not found in this replay.", seq))?;
        let repo = Repository::open_bare(&session.git_dir).map_err(ge)?;
        let allow_ledger = session.source_kind == "workspace";
        let anchor_covers = verify_all_anchors(&session.snapshots, &session.anchors, allow_ledger);
        let snap = &session.snapshots[idx];
        let prev_snap = idx.checked_sub(1).map(|i| &session.snapshots[i]);
        let prev_manifest = prev_snap.and_then(|p| {
            load_snapshot_manifest_bytes(p)
                .ok()
                .and_then(|b| serde_json::from_slice::<Manifest>(&b).ok())
        });
        let eval = evaluate_snapshot(
            session,
            &repo,
            snap,
            prev_snap,
            prev_manifest.as_ref(),
            prev_snap,
            anchor_covers.get(&snap.sequence),
            false,
        );
        let rehash_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let ok = eval.frame.ok;
        let summary = if ok {
            format!(
                "Version {} rehashed: {} {} match the recorded fingerprint.",
                seq,
                eval.files_rehashed,
                if eval.files_rehashed == 1 { "file" } else { "files" }
            )
        } else {
            eval.frame
                .reason
                .clone()
                .unwrap_or_else(|| format!("Version {} could not be verified.", seq))
        };
        return Ok(ReplayRehashResult {
            ok,
            rehash_ms,
            files_rehashed: eval.files_rehashed,
            bytes_rehashed: eval.bytes_rehashed,
            snapshots: vec![eval.frame],
            summary,
        });
    }

    let (frames, files_rehashed, bytes_rehashed, rehash_ms) =
        evaluate_all_session_snapshots(session)?;
    let (ok, summary) = summarize_verification(&frames);
    Ok(ReplayRehashResult {
        ok,
        rehash_ms,
        files_rehashed,
        bytes_rehashed,
        snapshots: frames,
        summary,
    })
}

pub fn replay_state(session_id: String, sequence: u64) -> Result<ReplayStateDetail, String> {
    replay_state_compared(session_id, sequence, None)
}

pub fn replay_state_compared(
    session_id: String,
    sequence: u64,
    compare_sequence: Option<u64>,
) -> Result<ReplayStateDetail, String> {
    let reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    let session = reg
        .sessions
        .get(&session_id)
        .ok_or_else(|| "Replay session expired. Open the replay again.".to_string())?;
    let idx = session
        .snapshots
        .iter()
        .position(|s| s.sequence == sequence)
        .ok_or_else(|| format!("Version {} not found in this replay.", sequence))?;

    let started = Instant::now();
    let repo = Repository::open_bare(&session.git_dir).map_err(ge)?;
    let allow_ledger = session.source_kind == "workspace";
    let anchor_covers = verify_all_anchors(&session.snapshots, &session.anchors, allow_ledger);
    let snap = &session.snapshots[idx];
    let prev_snap = idx.checked_sub(1).map(|i| &session.snapshots[i]);
    let compare_snap = match compare_sequence {
        Some(cseq) => Some(
            session
                .snapshots
                .iter()
                .find(|s| s.sequence == cseq)
                .ok_or_else(|| format!("Comparison version {} not found in this replay.", cseq))?,
        ),
        None => prev_snap,
    };
    let compare_manifest = compare_snap.and_then(|p| {
        load_snapshot_manifest_bytes(p)
            .ok()
            .and_then(|b| serde_json::from_slice::<Manifest>(&b).ok())
    });

    let eval = evaluate_snapshot(
        session,
        &repo,
        snap,
        prev_snap,
        compare_manifest.as_ref(),
        compare_snap,
        anchor_covers.get(&snap.sequence),
        true,
    );
    let rehash_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    Ok(ReplayStateDetail {
        frame: eval.frame,
        rehash_ms,
        files: eval.files,
        skipped: eval.skipped,
    })
}

fn validate_rel_file_path(file_path: &str) -> Result<String, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("Invalid file path.".to_string());
    }
    for part in trimmed.split('/') {
        if !safe_component(part) {
            return Err("Invalid file path.".to_string());
        }
    }
    Ok(trimmed.to_string())
}

fn read_blob_at_snapshot(
    repo: &Repository,
    snap: &SessionSnapshot,
    rel_path: &str,
) -> Result<Option<Vec<u8>>, String> {
    let oid = Oid::from_str(&snap.id).map_err(|_| "The saved history is damaged.".to_string())?;
    let commit = repo
        .find_commit(oid)
        .map_err(|_| "This version is missing from the saved history.".to_string())?;
    let tree = commit
        .tree()
        .map_err(|_| "This version is missing from the saved history.".to_string())?;
    match tree.get_path(Path::new(rel_path)) {
        Ok(entry) => {
            if entry.kind() != Some(ObjectType::Blob) {
                return Ok(None);
            }
            let blob = repo
                .find_blob(entry.id())
                .map_err(|_| format!("{} is missing from the saved history.", rel_path))?;
            Ok(Some(blob.content().to_vec()))
        }
        Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(None),
        Err(e) => Err(ge(e)),
    }
}

fn detect_safe_raster_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.len() >= 3 && bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn is_probably_binary(bytes: &[u8]) -> bool {
    let check_len = bytes.len().min(8192);
    if bytes[..check_len].contains(&0) {
        return true;
    }
    std::str::from_utf8(bytes).is_err()
}

fn truncate_utf8(bytes: &[u8], limit: usize) -> (String, bool) {
    if bytes.len() <= limit {
        return (String::from_utf8_lossy(bytes).into_owned(), false);
    }
    let mut end = limit;
    while end > 0 && !std::str::from_utf8(&bytes[..end]).is_ok() {
        end -= 1;
    }
    (String::from_utf8_lossy(&bytes[..end]).into_owned(), true)
}

pub fn replay_file_diff(
    session_id: String,
    sequence: u64,
    file_path: String,
) -> Result<ReplayFileInspection, String> {
    replay_file_diff_compared(session_id, sequence, file_path, None)
}

pub fn replay_file_diff_compared(
    session_id: String,
    sequence: u64,
    file_path: String,
    compare_sequence: Option<u64>,
) -> Result<ReplayFileInspection, String> {
    let rel_path = validate_rel_file_path(&file_path)?;
    let reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    let session = reg
        .sessions
        .get(&session_id)
        .ok_or_else(|| "Replay session expired. Open the replay again.".to_string())?;
    let idx = session
        .snapshots
        .iter()
        .position(|s| s.sequence == sequence)
        .ok_or_else(|| format!("Version {} not found in this replay.", sequence))?;

    let repo = Repository::open_bare(&session.git_dir).map_err(ge)?;
    let snap = &session.snapshots[idx];
    let prev_snap = match compare_sequence {
        Some(cseq) => Some(
            session
                .snapshots
                .iter()
                .find(|s| s.sequence == cseq)
                .ok_or_else(|| format!("Comparison version {} not found in this replay.", cseq))?,
        ),
        None => idx.checked_sub(1).map(|i| &session.snapshots[i]),
    };

    let cur_bytes = read_blob_at_snapshot(&repo, snap, &rel_path)?;
    let prev_bytes = match prev_snap {
        Some(p) => read_blob_at_snapshot(&repo, p, &rel_path)?,
        None => None,
    };

    let manifest = load_snapshot_manifest_bytes(snap)
        .ok()
        .and_then(|b| serde_json::from_slice::<Manifest>(&b).ok());
    let recorded_entry = manifest
        .as_ref()
        .and_then(|m| m.files.iter().find(|f| f.path == rel_path));

    let recomputed_sha256 = cur_bytes.as_deref().map(sha256_prefixed);
    let recorded_sha256 = recorded_entry.map(|f| f.sha256.clone());
    let size = cur_bytes.as_ref().map(|b| b.len() as u64).unwrap_or(0);
    let prev_size = prev_bytes.as_ref().map(|b| b.len() as u64);

    let status = match (&prev_bytes, &cur_bytes) {
        (None, Some(_)) => "added",
        (Some(_), None) => "removed",
        (Some(a), Some(b)) if a != b => "modified",
        (Some(_), Some(_)) => "unchanged",
        (None, None) => "removed",
    };

    let hash_ok = match (&recorded_sha256, &recomputed_sha256, recorded_entry) {
        (Some(rec), Some(recomp), Some(entry)) => {
            rec.eq_ignore_ascii_case(recomp) && entry.size == size
        }
        (None, None, None) => true,
        _ => false,
    };

    let binary_now = cur_bytes.as_deref().is_some_and(is_probably_binary);
    let binary_prev = prev_bytes.as_deref().is_some_and(is_probably_binary);
    let is_binary = binary_now || (cur_bytes.is_none() && binary_prev);

    let mut truncated = false;
    let mut content = None;
    let mut image_data_url = None;
    let mut diff_lines = Vec::new();
    let mut additions = 0usize;
    let mut deletions = 0usize;

    if is_binary {
        if let Some(ref b) = cur_bytes {
            if b.len() <= MAX_IMAGE_BYTES {
                if let Some(mime) = detect_safe_raster_mime(b) {
                    image_data_url = Some(format!("data:{};base64,{}", mime, base64_encode(b)));
                }
            }
        }
    } else {
        if let Some(ref b) = cur_bytes {
            let (text, was_trunc) = truncate_utf8(b, MAX_PREVIEW_BYTES);
            content = Some(text);
            truncated |= was_trunc;
        }
        let old_slice: &[u8] = prev_bytes
            .as_deref()
            .filter(|_| !binary_prev)
            .map(|b| &b[..b.len().min(MAX_PREVIEW_BYTES)])
            .unwrap_or(&[]);
        let new_slice: &[u8] = cur_bytes
            .as_deref()
            .map(|b| &b[..b.len().min(MAX_PREVIEW_BYTES)])
            .unwrap_or(&[]);
        if prev_bytes.as_ref().is_some_and(|b| b.len() > MAX_PREVIEW_BYTES) {
            truncated = true;
        }

        let mut opts = DiffOptions::new();
        opts.context_lines(3);
        let p = Path::new(&rel_path);
        if let Ok(patch) = Patch::from_buffers(old_slice, Some(p), new_slice, Some(p), Some(&mut opts)) {
            if let Ok((_, adds, dels)) = patch.line_stats() {
                additions = adds;
                deletions = dels;
            }
            'outer: for h_idx in 0..patch.num_hunks() {
                if let Ok((hunk, num_lines)) = patch.hunk(h_idx) {
                    if diff_lines.len() >= MAX_DIFF_LINES {
                        truncated = true;
                        break 'outer;
                    }
                    let header = String::from_utf8_lossy(hunk.header())
                        .trim_end_matches(&['\r', '\n'][..])
                        .to_string();
                    diff_lines.push(ReplayDiffLine {
                        kind: "hunk".to_string(),
                        old_line: None,
                        new_line: None,
                        text: header,
                    });
                    for l_idx in 0..num_lines {
                        if diff_lines.len() >= MAX_DIFF_LINES {
                            truncated = true;
                            break 'outer;
                        }
                        if let Ok(line) = patch.line_in_hunk(h_idx, l_idx) {
                            let kind = match line.origin() {
                                '+' => "add",
                                '-' => "del",
                                ' ' => "ctx",
                                _ => continue,
                            };
                            let text = String::from_utf8_lossy(line.content())
                                .trim_end_matches(&['\r', '\n'][..])
                                .to_string();
                            diff_lines.push(ReplayDiffLine {
                                kind: kind.to_string(),
                                old_line: line.old_lineno(),
                                new_line: line.new_lineno(),
                                text,
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(ReplayFileInspection {
        path: rel_path,
        status: status.to_string(),
        is_binary,
        truncated,
        size,
        prev_size,
        recorded_sha256,
        recomputed_sha256,
        hash_ok,
        content,
        image_data_url,
        diff_lines,
        additions,
        deletions,
    })
}

pub fn replay_restore(
    session_id: String,
    sequence: u64,
    destination: String,
) -> Result<RestoreResult, String> {
    let reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    let session = reg
        .sessions
        .get(&session_id)
        .ok_or_else(|| "Replay session expired. Open the replay again.".to_string())?;
    let snap = session
        .snapshots
        .iter()
        .find(|s| s.sequence == sequence)
        .ok_or_else(|| format!("Version {} not found in this replay.", sequence))?;

    let raw = load_snapshot_manifest_bytes(snap)?;
    if !sha256_prefixed(&raw).eq_ignore_ascii_case(&snap.recorded_manifest_hash) {
        return Err("Refusing to restore: this version's manifest does not match its fingerprint.".to_string());
    }
    let manifest: Manifest =
        serde_json::from_slice(&raw).map_err(|_| "The manifest for this version is damaged.".to_string())?;

    let dest = expand_user_path(&destination, dirs::home_dir().as_deref());
    if dest.exists() {
        let empty = dest.is_dir()
            && fs::read_dir(&dest)
                .map(|mut d| d.next().is_none())
                .unwrap_or(false);
        if !empty {
            return Err("Choose a new or empty folder to restore into.".to_string());
        }
    }
    fs::create_dir_all(&dest)
        .map_err(|e| format!("Failed to create {}: {}", dest.display(), e))?;
    let dest_canon = fs::canonicalize(&dest).map_err(|e| e.to_string())?;
    if let Some(ref root) = session.workspace_root {
        if dest_canon.starts_with(root) {
            let _ = fs::remove_dir(&dest_canon);
            return Err("Restore into a folder outside the protected folder.".to_string());
        }
    }

    let repo = Repository::open_bare(&session.git_dir).map_err(ge)?;
    let commit = repo
        .find_commit(Oid::from_str(&snap.id).map_err(ge)?)
        .map_err(ge)?;
    let tree = commit.tree().map_err(ge)?;
    let expected: HashMap<&str, &str> = manifest
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.sha256.as_str()))
        .collect();
    let mut count = 0usize;
    write_out(&repo, &tree, &dest_canon, "", &expected, 0, &mut count)?;
    if count != manifest.files.len() {
        return Err("The saved version is missing files.".to_string());
    }
    Ok(RestoreResult {
        destination: clean_path_string(&dest_canon),
        files_restored: count,
    })
}

/// Restores one verified file from a replay session to a new destination path.
/// Verifies both the version's manifest hash and the file's exact SHA-256 before writing.
pub fn replay_restore_file(
    session_id: String,
    sequence: u64,
    file_path: String,
    destination_file: String,
) -> Result<RestoreResult, String> {
    let rel_path = validate_rel_file_path(&file_path)?;
    let reg = registry()
        .lock()
        .map_err(|_| "Replay session registry poisoned".to_string())?;
    let session = reg
        .sessions
        .get(&session_id)
        .ok_or_else(|| "Replay session expired. Open the replay again.".to_string())?;
    let snap = session
        .snapshots
        .iter()
        .find(|s| s.sequence == sequence)
        .ok_or_else(|| format!("Version {} not found in this replay.", sequence))?;

    let raw = load_snapshot_manifest_bytes(snap)?;
    if !sha256_prefixed(&raw).eq_ignore_ascii_case(&snap.recorded_manifest_hash) {
        return Err("Refusing to restore: this version's manifest does not match its fingerprint.".to_string());
    }
    let manifest: Manifest =
        serde_json::from_slice(&raw).map_err(|_| "The manifest for this version is damaged.".to_string())?;
    let entry = manifest
        .files
        .iter()
        .find(|f| f.path == rel_path)
        .ok_or_else(|| format!("{} is not in this version.", rel_path))?;

    let repo = Repository::open_bare(&session.git_dir).map_err(ge)?;
    let bytes = read_blob_at_snapshot(&repo, snap, &rel_path)?
        .ok_or_else(|| format!("{} is missing from the saved history.", rel_path))?;
    if !sha256_prefixed(&bytes).eq_ignore_ascii_case(&entry.sha256) || bytes.len() as u64 != entry.size {
        return Err(format!("Refusing to restore: {} does not match its recorded fingerprint.", rel_path));
    }

    let dest = expand_user_path(&destination_file, dirs::home_dir().as_deref());
    if dest.exists() {
        return Err("A file with that name already exists. Choose another place or name.".to_string());
    }
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
            if let Some(ref root) = session.workspace_root {
                if let Ok(canon_parent) = fs::canonicalize(parent) {
                    if canon_parent.starts_with(root) {
                        return Err("Restore into a location outside the protected folder.".to_string());
                    }
                }
            }
        }
    }
    write_atomic(&dest, &bytes)?;
    let final_path = fs::canonicalize(&dest).unwrap_or(dest);
    Ok(RestoreResult {
        destination: clean_path_string(&final_path),
        files_restored: 1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oake_core::HOME_LOCK;

    fn rewrite_zip_entry(src: &Path, dst: &Path, name: &str, replace: &[u8]) {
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
            out.start_file(
                n,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .unwrap();
            out.write_all(&data).unwrap();
        }
        out.finish().unwrap();
    }

    #[test]
    fn replay_machine_verifies_rehashes_diffs_and_restores_both_workspace_and_file() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("paper");
        fs::create_dir_all(ws.join("notes")).unwrap();
        fs::write(ws.join("draft.tex"), "Line 1\nLine 2\nLine 3\n").unwrap();
        fs::write(ws.join("notes/todo.md"), "- outline\n").unwrap();
        let wss = ws.to_string_lossy().to_string();

        snapshot_workspace(wss.clone()).unwrap();
        fs::write(ws.join("draft.tex"), "Line 1\nLine 2 revised\nLine 3\nLine 4\n").unwrap();
        fs::remove_file(ws.join("notes/todo.md")).unwrap();
        fs::write(ws.join("results.csv"), "x,y\n1,2\n").unwrap();
        snapshot_workspace(wss.clone()).unwrap();
        anchor_workspace(wss.clone(), true).unwrap();

        // 1. Open protected folder directly in git2 replay machine
        let ws_session = open_replay("workspace".into(), wss.clone()).unwrap();
        assert!(ws_session.ok, "{:?}", ws_session);
        assert_eq!(ws_session.snapshots.len(), 2);
        assert_eq!(ws_session.snapshots[0].sequence, 1);
        assert_eq!(ws_session.snapshots[1].sequence, 2);
        assert!(ws_session.snapshots[1].manifest_ok);
        assert!(ws_session.snapshots[1].files_ok);
        assert!(ws_session.snapshots[1].chain_ok);
        assert_eq!(
            ws_session.snapshots[1].recomputed_manifest_hash.as_deref(),
            Some(ws_session.snapshots[1].recorded_manifest_hash.as_str())
        );
        assert_eq!(
            (
                ws_session.snapshots[1].added,
                ws_session.snapshots[1].modified,
                ws_session.snapshots[1].removed
            ),
            (1, 1, 1)
        );

        // Inspect state 2 and diff draft.tex through git2
        let state2 = replay_state(ws_session.session_id.clone(), 2).unwrap();
        assert!(state2.frame.ok);
        assert!(state2.files.iter().any(|f| f.path == "draft.tex" && f.status == "modified" && f.ok));
        assert!(state2.files.iter().any(|f| f.path == "results.csv" && f.status == "added" && f.ok));
        assert!(state2.files.iter().any(|f| f.path == "notes/todo.md" && f.status == "removed" && f.ok));

        let diff = replay_file_diff(ws_session.session_id.clone(), 2, "draft.tex".into()).unwrap();
        assert!(!diff.is_binary);
        assert!(diff.hash_ok);
        assert_eq!(diff.status, "modified");
        assert_eq!(diff.additions, 2);
        assert_eq!(diff.deletions, 1);
        assert!(diff.diff_lines.iter().any(|l| l.kind == "add" && l.text.contains("Line 2 revised")));
        assert!(diff.diff_lines.iter().any(|l| l.kind == "del" && l.text == "Line 2"));

        // Rehash single version and all versions
        let single = replay_rehash(ws_session.session_id.clone(), Some(2)).unwrap();
        assert!(single.ok);
        assert_eq!(single.files_rehashed, 2);
        let all = replay_rehash(ws_session.session_id.clone(), None).unwrap();
        assert!(all.ok);
        assert_eq!(all.snapshots.len(), 2);
        close_replay(ws_session.session_id).unwrap();

        // 2. Export a .oake-replay file, open it, rehash, diff, and restore version 1
        let replay_path = tmp.path().join("paper.oake-replay");
        export_replay(wss, None, None, replay_path.to_string_lossy().to_string()).unwrap();

        let file_session =
            open_replay("file".into(), replay_path.to_string_lossy().to_string()).unwrap();
        assert!(file_session.ok);
        assert_eq!(file_session.source_kind, "file");
        assert_eq!(file_session.snapshots.len(), 2);

        let restored_dir = tmp.path().join("restored-from-replay");
        let restored = replay_restore(
            file_session.session_id.clone(),
            1,
            restored_dir.to_string_lossy().to_string(),
        )
        .unwrap();
        assert_eq!(restored.files_restored, 2);
        assert_eq!(
            fs::read_to_string(restored_dir.join("draft.tex")).unwrap(),
            "Line 1\nLine 2\nLine 3\n"
        );
        assert_eq!(
            fs::read_to_string(restored_dir.join("notes/todo.md")).unwrap(),
            "- outline\n"
        );
        close_replay(file_session.session_id).unwrap();

        // 3. Tamper with manifest 2 in the replay file -> rehash catches the mismatch
        let tampered = tmp.path().join("tampered.oake-replay");
        let forged_manifest = json!({
            "v": MANIFEST_VERSION,
            "parent": file_session.snapshots[0].recorded_manifest_hash,
            "files": [{
                "path": "draft.tex",
                "sha256": format!("sha256:{}", "ff".repeat(32)),
                "size": 10
            }],
            "skipped": []
        });
        rewrite_zip_entry(
            &replay_path,
            &tampered,
            "manifests/00000002.json",
            serde_json::to_vec(&forged_manifest).unwrap().as_slice(),
        );
        let bad_session =
            open_replay("file".into(), tampered.to_string_lossy().to_string()).unwrap();
        assert!(!bad_session.ok);
        assert!(bad_session.snapshots[0].ok);
        assert!(!bad_session.snapshots[1].ok);
        assert!(!bad_session.snapshots[1].manifest_ok);
        assert!(!bad_session.snapshots[1].files_ok);
        let bad_state = replay_state(bad_session.session_id.clone(), 2).unwrap();
        let bad_file = bad_state.files.iter().find(|f| f.path == "draft.tex").unwrap();
        assert!(!bad_file.ok);
        assert_ne!(bad_file.recorded_sha256, bad_file.recomputed_sha256);
        // Refuses to restore a tampered version
        assert!(replay_restore(
            bad_session.session_id.clone(),
            2,
            tmp.path().join("should-fail").to_string_lossy().to_string()
        )
        .is_err());
        close_replay(bad_session.session_id).unwrap();
    }

    #[test]
    fn rehash_catches_live_store_tampering_on_protected_folder() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("lab");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("a.txt"), "original").unwrap();
        let wss = ws.to_string_lossy().to_string();
        snapshot_workspace(wss.clone()).unwrap();

        let session = open_replay("workspace".into(), wss.clone()).unwrap();
        assert!(session.ok);

        // Tamper with the stored manifest on disk while the replay session is open
        let store = open_store(&fs::canonicalize(&ws).unwrap()).unwrap();
        fs::write(manifest_path(&store, 1), b"{\"v\":\"oake-manifest/v1\",\"parent\":\"x\",\"files\":[],\"skipped\":[]}").unwrap();

        let rehashed = replay_rehash(session.session_id.clone(), Some(1)).unwrap();
        assert!(!rehashed.ok);
        assert!(!rehashed.snapshots[0].manifest_ok);
        assert!(!rehashed.snapshots[0].files_ok);
        close_replay(session.session_id).unwrap();
    }

    #[test]
    fn rehash_catches_git_tree_content_swap_even_when_manifest_is_untouched() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("swap");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("paper.txt"), "honest bytes").unwrap();
        let wss = ws.to_string_lossy().to_string();
        let s1 = snapshot_workspace(wss.clone()).unwrap().snapshot.unwrap();

        // Create a different git commit in the bare store with altered bytes, and point snapshots.jsonl at it
        // while leaving the manifest JSON and recorded manifest_hash untouched.
        let store = open_store(&fs::canonicalize(&ws).unwrap()).unwrap();
        let evil_blob = store.repo.blob(b"altered bytes").unwrap();
        let evil_tree_oid = {
            let mut tb = store.repo.treebuilder(None).unwrap();
            tb.insert("paper.txt", evil_blob, 0o100644).unwrap();
            tb.write().unwrap()
        };
        let evil_tree = store.repo.find_tree(evil_tree_oid).unwrap();
        let sig = Signature::now("OAKe", "snapshots@oake.local").unwrap();
        let evil_commit = store
            .repo
            .commit(None, &sig, &sig, "tampered", &evil_tree, &[])
            .unwrap();
        let rows_raw = fs::read_to_string(rows_path(&store)).unwrap();
        let replaced = rows_raw.replace(&s1.id, &evil_commit.to_string());
        fs::write(rows_path(&store), replaced).unwrap();

        let session = open_replay("workspace".into(), wss).unwrap();
        assert!(!session.ok);
        let f = &session.snapshots[0];
        assert!(!f.files_ok);
        assert!(!f.manifest_ok);
        assert_ne!(
            f.recomputed_manifest_hash.as_deref(),
            Some(f.recorded_manifest_hash.as_str())
        );
        let diff = replay_file_diff(session.session_id.clone(), 1, "paper.txt".into()).unwrap();
        assert!(!diff.hash_ok);
        assert_eq!(diff.recomputed_sha256.as_deref(), Some(sha256_prefixed(b"altered bytes").as_str()));
        assert_eq!(diff.recorded_sha256.as_deref(), Some(sha256_prefixed(b"honest bytes").as_str()));
        close_replay(session.session_id).unwrap();
    }

    #[test]
    fn binary_png_preview_is_allowed_and_unsafe_paths_are_rejected() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let ws = tmp.path().join("assets");
        fs::create_dir_all(&ws).unwrap();
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let bin_bytes = b"\x00\x01\x02\x03not-an-image";
        fs::write(ws.join("plot.png"), png_bytes).unwrap();
        fs::write(ws.join("blob.bin"), bin_bytes).unwrap();
        let wss = ws.to_string_lossy().to_string();
        snapshot_workspace(wss.clone()).unwrap();

        let session = open_replay("workspace".into(), wss).unwrap();
        assert!(session.ok);

        let png = replay_file_diff(session.session_id.clone(), 1, "plot.png".into()).unwrap();
        assert!(png.is_binary);
        assert!(png.hash_ok);
        assert!(png.image_data_url.as_deref().is_some_and(|u| u.starts_with("data:image/png;base64,")));

        let bin = replay_file_diff(session.session_id.clone(), 1, "blob.bin".into()).unwrap();
        assert!(bin.is_binary);
        assert!(bin.image_data_url.is_none());

        assert!(replay_file_diff(session.session_id.clone(), 1, "../secret".into()).is_err());
        assert!(replay_file_diff(session.session_id.clone(), 1, "/etc/passwd".into()).is_err());
        assert!(replay_file_diff(session.session_id.clone(), 1, "a\\b".into()).is_err());
        close_replay(session.session_id).unwrap();
    }
}
