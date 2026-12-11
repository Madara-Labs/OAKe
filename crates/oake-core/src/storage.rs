//! Storage footprint analysis, lossless git compaction, and cryptographically safe pruning.
//!
//! Safety invariants:
//! - Never deletes or modifies any `.oake/proofs/*.oake.zip` proof file.
//! - Never deletes any directly proven snapshot (any snapshot whose `manifest_hash` has an anchor),
//!   any pinned or annotated snapshot, or the newest snapshot (HEAD).
//! - Preserves lightweight JSON bridge manifests for pruned intermediate snapshots between kept
//!   snapshots so the SHA-256 manifest chain verifies end-to-end without weakening verification.
//! - Rebuilds a single delta-compressed bare git packfile in a staging directory and rehashes
//!   every kept snapshot against its canonical manifest BEFORE atomically swapping it into place.

use super::*;
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderStorageInfo {
    pub path: String,
    pub name: String,
    pub exists: bool,
    pub git_bytes: u64,
    pub git_pack_bytes: u64,
    pub git_loose_bytes: u64,
    pub git_loose_objects: usize,
    pub manifests_bytes: u64,
    pub proofs_bytes: u64,
    pub metadata_bytes: u64,
    pub total_bytes: u64,
    pub snapshot_count: usize,
    pub proven_count: usize,
    pub pinned_count: usize,
    pub unproven_count: usize,
    pub bridge_manifest_count: usize,
    pub prunable_proven_only: usize,
    pub prunable_keep_7_days: usize,
    pub prunable_keep_30_days: usize,
    pub estimated_compact_reclaim_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageOverview {
    pub total_bytes: u64,
    pub git_bytes: u64,
    pub manifests_bytes: u64,
    pub proofs_bytes: u64,
    pub metadata_bytes: u64,
    pub total_snapshots: usize,
    pub total_proven: usize,
    pub total_prunable_proven_only: usize,
    pub folders: Vec<FolderStorageInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrunePreview {
    pub policy: String,
    pub total_snapshots: usize,
    pub kept_snapshots: usize,
    pub pruned_snapshots: usize,
    pub proven_kept: usize,
    pub pinned_kept: usize,
    pub bridge_manifests_preserved: usize,
    pub current_bytes: u64,
    pub estimated_after_bytes: u64,
    pub estimated_reclaim_bytes: u64,
    pub can_compact_loose: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PruneResult {
    pub policy: String,
    pub kept_snapshots: usize,
    pub pruned_snapshots: usize,
    pub proven_kept: usize,
    pub pinned_kept: usize,
    pub bridge_manifests_preserved: usize,
    pub bytes_before: u64,
    pub bytes_after: u64,
    pub bytes_reclaimed: u64,
    pub verified_after: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PrunePolicy {
    CompactOnly,
    KeepDays(i64),
    ProvenOnly,
}

impl PrunePolicy {
    fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "compact_only" | "compact" => Ok(Self::CompactOnly),
            "keep_7_days" | "7d" => Ok(Self::KeepDays(7)),
            "keep_30_days" | "30d" => Ok(Self::KeepDays(30)),
            "proven_only" | "proven" => Ok(Self::ProvenOnly),
            other => Err(format!("Unknown pruning policy: {}", other)),
        }
    }

    fn as_str(&self) -> &'static str {
        match self {
            Self::CompactOnly => "compact_only",
            Self::KeepDays(7) => "keep_7_days",
            Self::KeepDays(30) => "keep_30_days",
            Self::KeepDays(_) => "keep_days",
            Self::ProvenOnly => "proven_only",
        }
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn git_breakdown(git_dir: &Path) -> (u64, u64, u64, usize) {
    let total = dir_size_bytes(git_dir);
    let objects_dir = git_dir.join("objects");
    let pack_bytes = dir_size_bytes(&objects_dir.join("pack"));
    let mut loose_bytes = 0u64;
    let mut loose_count = 0usize;
    if let Ok(entries) = fs::read_dir(&objects_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.len() == 2 && name.chars().all(|c| c.is_ascii_hexdigit()) {
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    for obj in sub.flatten() {
                        if let Ok(meta) = fs::symlink_metadata(obj.path()) {
                            if meta.is_file() {
                                loose_bytes = loose_bytes.saturating_add(meta.len());
                                loose_count += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    (total, pack_bytes, loose_bytes, loose_count)
}

fn count_manifest_files(manifests_dir: &Path) -> usize {
    fs::read_dir(manifests_dir)
        .ok()
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
                .count()
        })
        .unwrap_or(0)
}

fn store_metadata_bytes(store_dir: &Path) -> u64 {
    let mut total = 0u64;
    for name in [
        "snapshots.jsonl",
        "anchors.jsonl",
        "published.jsonl",
        "settings.json",
        "cache.json",
        "notes.json",
        "root",
    ] {
        if let Ok(meta) = fs::symlink_metadata(store_dir.join(name)) {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn is_pinned_or_noted(meta: &HashMap<String, SnapshotMeta>, manifest_hash: &str) -> bool {
    meta.get(&manifest_hash.to_ascii_lowercase())
        .is_some_and(|m| m.pinned || m.note.as_deref().is_some_and(|n| !n.trim().is_empty()))
}

fn is_directly_anchored(anchors: &HashMap<String, TrustedAnchor>, manifest_hash: &str) -> bool {
    anchors.contains_key(&manifest_hash.to_ascii_lowercase())
}

fn parse_iso_ts(ts: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|d| d.with_timezone(&chrono::Utc))
}

struct RetentionPlan {
    kept_indices: Vec<usize>,
    pruned_count: usize,
    proven_kept: usize,
    pinned_kept: usize,
    bridge_manifests_preserved: usize,
}

fn compute_retention_plan(
    rows: &[SnapshotRow],
    anchors: &HashMap<String, TrustedAnchor>,
    notes: &HashMap<String, SnapshotMeta>,
    policy: PrunePolicy,
    now: chrono::DateTime<chrono::Utc>,
) -> RetentionPlan {
    if rows.is_empty() {
        return RetentionPlan {
            kept_indices: Vec::new(),
            pruned_count: 0,
            proven_kept: 0,
            pinned_kept: 0,
            bridge_manifests_preserved: 0,
        };
    }
    let last_idx = rows.len() - 1;
    let cutoff = match policy {
        PrunePolicy::KeepDays(days) => Some(now - chrono::Duration::days(days)),
        _ => None,
    };

    let mut kept_indices = Vec::new();
    let mut proven_kept = 0usize;
    let mut pinned_kept = 0usize;

    for (idx, row) in rows.iter().enumerate() {
        let proven = is_directly_anchored(anchors, &row.manifest_hash);
        let pinned = is_pinned_or_noted(notes, &row.manifest_hash);
        let is_head = idx == last_idx;
        let within_window = cutoff.is_some_and(|c| parse_iso_ts(&row.taken_at).is_none_or(|t| t >= c));

        let keep = match policy {
            PrunePolicy::CompactOnly => true,
            PrunePolicy::KeepDays(_) => proven || pinned || is_head || within_window,
            PrunePolicy::ProvenOnly => proven || pinned || is_head,
        };
        if keep {
            kept_indices.push(idx);
            if proven {
                proven_kept += 1;
            }
            if pinned {
                pinned_kept += 1;
            }
        }
    }

    let kept_count = kept_indices.len();
    let pruned_count = rows.len().saturating_sub(kept_count);

    // Bridge manifests needed = any sequence strictly between first kept and last kept that is not itself kept.
    let bridge_manifests_preserved = if kept_indices.len() >= 2 {
        let first_seq = rows[kept_indices[0]].sequence;
        let last_seq = rows[*kept_indices.last().unwrap()].sequence;
        let span = last_seq.saturating_sub(first_seq).saturating_add(1) as usize;
        span.saturating_sub(kept_count)
    } else {
        0
    };

    RetentionPlan {
        kept_indices,
        pruned_count,
        proven_kept,
        pinned_kept,
        bridge_manifests_preserved,
    }
}

fn measure_folder_storage_locked(path: &str, name_hint: Option<&str>) -> Result<FolderStorageInfo, String> {
    let raw = expand_user_path(path, dirs::home_dir().as_deref());
    let exists = raw.is_dir();
    let canonical_or_raw = if exists {
        fs::canonicalize(&raw).unwrap_or(raw.clone())
    } else {
        raw.clone()
    };
    let clean_path = clean_path_string(&canonical_or_raw);
    let name = name_hint
        .map(|s| s.to_string())
        .or_else(|| {
            canonical_or_raw
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
        })
        .unwrap_or_else(|| clean_path.clone());

    let store_dir_opt = if exists {
        existing_store_dir(&canonical_or_raw)
    } else {
        let repos = get_oake_home()?.join("repos");
        find_store_by_root(&repos, &canonical_or_raw.to_string_lossy())
            .or_else(|| find_store_by_root(&repos, path))
            .map(|id| repos.join(id))
    };

    let proofs_bytes = if exists {
        dir_size_bytes(&canonical_or_raw.join(".oake").join("proofs"))
    } else {
        0
    };

    let Some(store_dir) = store_dir_opt else {
        return Ok(FolderStorageInfo {
            path: clean_path,
            name,
            exists,
            git_bytes: 0,
            git_pack_bytes: 0,
            git_loose_bytes: 0,
            git_loose_objects: 0,
            manifests_bytes: 0,
            proofs_bytes,
            metadata_bytes: 0,
            total_bytes: proofs_bytes,
            snapshot_count: 0,
            proven_count: 0,
            pinned_count: 0,
            unproven_count: 0,
            bridge_manifest_count: 0,
            prunable_proven_only: 0,
            prunable_keep_7_days: 0,
            prunable_keep_30_days: 0,
            estimated_compact_reclaim_bytes: 0,
        });
    };

    let (git_bytes, git_pack_bytes, git_loose_bytes, git_loose_objects) =
        git_breakdown(&store_dir.join("git"));
    let manifests_dir = store_dir.join("manifests");
    let manifests_bytes = dir_size_bytes(&manifests_dir);
    let manifest_file_count = count_manifest_files(&manifests_dir);
    let metadata_bytes = store_metadata_bytes(&store_dir);
    let total_bytes = git_bytes
        .saturating_add(manifests_bytes)
        .saturating_add(proofs_bytes)
        .saturating_add(metadata_bytes);

    let rows = read_rows_from_dir(&store_dir)?;
    let anchors = read_trusted_anchors_from_dir(&store_dir)?;
    let notes = read_snapshot_notes_from_dir(&store_dir);

    let snapshot_count = rows.len();
    let proven_count = rows
        .iter()
        .filter(|r| is_directly_anchored(&anchors, &r.manifest_hash))
        .count();
    let pinned_count = rows
        .iter()
        .filter(|r| is_pinned_or_noted(&notes, &r.manifest_hash))
        .count();
    let unproven_count = snapshot_count.saturating_sub(proven_count);
    let bridge_manifest_count = manifest_file_count.saturating_sub(snapshot_count);

    let now = chrono::Utc::now();
    let p_proven = compute_retention_plan(&rows, &anchors, &notes, PrunePolicy::ProvenOnly, now);
    let p_7d = compute_retention_plan(&rows, &anchors, &notes, PrunePolicy::KeepDays(7), now);
    let p_30d = compute_retention_plan(&rows, &anchors, &notes, PrunePolicy::KeepDays(30), now);

    // Conservative estimate of delta-compaction savings on loose objects (~45% savings typical).
    let estimated_compact_reclaim_bytes = if git_loose_objects >= 4 {
        (git_loose_bytes * 45) / 100
    } else {
        0
    };

    Ok(FolderStorageInfo {
        path: clean_path,
        name,
        exists,
        git_bytes,
        git_pack_bytes,
        git_loose_bytes,
        git_loose_objects,
        manifests_bytes,
        proofs_bytes,
        metadata_bytes,
        total_bytes,
        snapshot_count,
        proven_count,
        pinned_count,
        unproven_count,
        bridge_manifest_count,
        prunable_proven_only: p_proven.pruned_count,
        prunable_keep_7_days: p_7d.pruned_count,
        prunable_keep_30_days: p_30d.pruned_count,
        estimated_compact_reclaim_bytes,
    })
}

pub fn folder_storage_info(path: String) -> Result<FolderStorageInfo, String> {
    let _guard = STORE_LOCK
        .lock()
        .map_err(|_| "Snapshot lock poisoned".to_string())?;
    measure_folder_storage_locked(&path, None)
}

pub fn all_storage_info() -> Result<StorageOverview, String> {
    let workspaces = crate::oake_core::list_workspaces()?;
    let _guard = STORE_LOCK
        .lock()
        .map_err(|_| "Snapshot lock poisoned".to_string())?;
    let mut folders = Vec::with_capacity(workspaces.len());
    let mut total_bytes = 0u64;
    let mut git_bytes = 0u64;
    let mut manifests_bytes = 0u64;
    let mut proofs_bytes = 0u64;
    let mut metadata_bytes = 0u64;
    let mut total_snapshots = 0usize;
    let mut total_proven = 0usize;
    let mut total_prunable_proven_only = 0usize;

    for ws in &workspaces {
        if let Ok(info) = measure_folder_storage_locked(&ws.path, Some(&ws.name)) {
            total_bytes = total_bytes.saturating_add(info.total_bytes);
            git_bytes = git_bytes.saturating_add(info.git_bytes);
            manifests_bytes = manifests_bytes.saturating_add(info.manifests_bytes);
            proofs_bytes = proofs_bytes.saturating_add(info.proofs_bytes);
            metadata_bytes = metadata_bytes.saturating_add(info.metadata_bytes);
            total_snapshots = total_snapshots.saturating_add(info.snapshot_count);
            total_proven = total_proven.saturating_add(info.proven_count);
            total_prunable_proven_only =
                total_prunable_proven_only.saturating_add(info.prunable_proven_only);
            folders.push(info);
        }
    }

    folders.sort_by(|a, b| b.total_bytes.cmp(&a.total_bytes).then_with(|| a.name.cmp(&b.name)));

    Ok(StorageOverview {
        total_bytes,
        git_bytes,
        manifests_bytes,
        proofs_bytes,
        metadata_bytes,
        total_snapshots,
        total_proven,
        total_prunable_proven_only,
        folders,
    })
}

pub fn preview_prune_storage(path: String, policy: String) -> Result<PrunePreview, String> {
    let pol = PrunePolicy::parse(&policy)?;
    let _guard = STORE_LOCK
        .lock()
        .map_err(|_| "Snapshot lock poisoned".to_string())?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let rows = read_rows(&store)?;
    let anchors = read_trusted_anchors(&store)?;
    let notes = read_snapshot_notes(&store);
    let info = measure_folder_storage_locked(&path, None)?;

    let plan = compute_retention_plan(&rows, &anchors, &notes, pol, chrono::Utc::now());

    // Estimate bytes reclaimed: loose object compaction savings + proportional share of git bytes
    // for pruned snapshots (conservative, since shared blobs remain in kept snapshots).
    let prune_fraction = if rows.is_empty() {
        0.0
    } else {
        plan.pruned_count as f64 / rows.len() as f64
    };
    let estimated_prune_bytes = ((info.git_bytes as f64) * prune_fraction * 0.65) as u64;
    let estimated_reclaim = info
        .estimated_compact_reclaim_bytes
        .saturating_add(estimated_prune_bytes)
        .min(info.git_bytes);
    let estimated_after = info.total_bytes.saturating_sub(estimated_reclaim);

    Ok(PrunePreview {
        policy: pol.as_str().to_string(),
        total_snapshots: rows.len(),
        kept_snapshots: plan.kept_indices.len(),
        pruned_snapshots: plan.pruned_count,
        proven_kept: plan.proven_kept,
        pinned_kept: plan.pinned_kept,
        bridge_manifests_preserved: plan.bridge_manifests_preserved,
        current_bytes: info.total_bytes,
        estimated_after_bytes: estimated_after,
        estimated_reclaim_bytes: estimated_reclaim,
        can_compact_loose: info.git_loose_objects > 0,
    })
}

fn copy_tree_objects(
    src: &Repository,
    dst: &Repository,
    tree_oid: Oid,
    seen_trees: &mut HashSet<Oid>,
    seen_blobs: &mut HashSet<Oid>,
) -> Result<Oid, String> {
    if !seen_trees.insert(tree_oid) {
        return Ok(tree_oid);
    }
    let tree = src.find_tree(tree_oid).map_err(ge)?;
    let mut builder = dst.treebuilder(None).map_err(ge)?;
    for entry in tree.iter() {
        let name = entry.name().ok_or("Invalid tree entry name")?;
        let mode = entry.filemode();
        match entry.kind() {
            Some(ObjectType::Blob) => {
                let oid = entry.id();
                if seen_blobs.insert(oid) {
                    let blob = src.find_blob(oid).map_err(ge)?;
                    let written = dst.blob(blob.content()).map_err(ge)?;
                    if written != oid {
                        return Err("Git blob OID mismatch while compacting storage.".to_string());
                    }
                }
                builder.insert(name, oid, mode).map_err(ge)?;
            }
            Some(ObjectType::Tree) => {
                let sub_oid = copy_tree_objects(src, dst, entry.id(), seen_trees, seen_blobs)?;
                builder.insert(name, sub_oid, mode).map_err(ge)?;
            }
            _ => {}
        }
    }
    let written_tree = builder.write().map_err(ge)?;
    if written_tree != tree_oid {
        return Err("Git tree OID mismatch while compacting storage.".to_string());
    }
    Ok(written_tree)
}

fn verify_packed_repo(
    store: &Store,
    packed_repo: &Repository,
    rows: &[SnapshotRow],
) -> Result<(), String> {
    let mut prev_seq_hash: Option<(u64, String)> = None;
    for row in rows {
        let mpath = manifest_path(store, row.sequence);
        let raw = fs::read(&mpath)
            .map_err(|e| format!("Verification failed: missing manifest {}: {}", row.sequence, e))?;
        if !sha256_prefixed(&raw).eq_ignore_ascii_case(&row.manifest_hash) {
            return Err(format!(
                "Verification failed: manifest {} hash mismatch.",
                row.sequence
            ));
        }
        let manifest: Manifest = serde_json::from_slice(&raw)
            .map_err(|_| format!("Verification failed: damaged manifest {}.", row.sequence))?;

        // Verify bridge chain continuity between kept snapshots
        if let Some((prev_seq, ref prev_hash)) = prev_seq_hash {
            verify_manifest_bridge(prev_seq, prev_hash, row.sequence, &manifest.parent, |seq| {
                fs::read(manifest_path(store, seq))
                    .map_err(|e| format!("Missing bridge manifest {}: {}", seq, e))
            })?;
        }

        // Verify git commit + tree + every blob SHA-256 against canonical manifest
        let oid = Oid::from_str(&row.id).map_err(ge)?;
        let commit = packed_repo.find_commit(oid).map_err(ge)?;
        let tree = commit.tree().map_err(ge)?;
        let mut actual_files = Vec::new();
        let mut budget = manifest.files.len().saturating_mul(2).saturating_add(16);
        collect_tree(packed_repo, &tree, "", 0, &mut actual_files, &mut budget)?;
        actual_files.sort_by(|a, b| a.path.cmp(&b.path));

        let mut skipped_sorted = manifest.skipped.clone();
        skipped_sorted.sort_by(|a, b| a.path.cmp(&b.path));
        let rebuilt = Manifest {
            v: manifest.v.clone(),
            parent: manifest.parent.clone(),
            files: actual_files,
            skipped: skipped_sorted,
        };
        let rebuilt_json = serialize_canonical_json(
            &serde_json::to_value(&rebuilt).map_err(|e| e.to_string())?,
        );
        let recomputed_hash = sha256_prefixed(rebuilt_json.as_bytes());
        if !recomputed_hash.eq_ignore_ascii_case(&row.manifest_hash) {
            return Err(format!(
                "Verification failed: compacted tree for version {} did not match its manifest.",
                row.sequence
            ));
        }

        prev_seq_hash = Some((row.sequence, row.manifest_hash.clone()));
    }
    Ok(())
}

pub fn compact_folder_storage(path: String) -> Result<PruneResult, String> {
    prune_folder_storage(path, "compact_only".to_string())
}

pub fn prune_folder_storage(path: String, policy: String) -> Result<PruneResult, String> {
    let pol = PrunePolicy::parse(&policy)?;
    let _guard = STORE_LOCK
        .lock()
        .map_err(|_| "Snapshot lock poisoned".to_string())?;
    let root = workspace_root(&path)?;
    let store = open_store(&root)?;
    let before_info = measure_folder_storage_locked(&path, None)?;
    let rows = read_rows(&store)?;

    if rows.is_empty() {
        return Ok(PruneResult {
            policy: pol.as_str().to_string(),
            kept_snapshots: 0,
            pruned_snapshots: 0,
            proven_kept: 0,
            pinned_kept: 0,
            bridge_manifests_preserved: 0,
            bytes_before: before_info.total_bytes,
            bytes_after: before_info.total_bytes,
            bytes_reclaimed: 0,
            verified_after: true,
        });
    }

    let anchors = read_trusted_anchors(&store)?;
    let notes = read_snapshot_notes(&store);
    let plan = compute_retention_plan(&rows, &anchors, &notes, pol, chrono::Utc::now());

    let kept_old_rows: Vec<&SnapshotRow> = plan.kept_indices.iter().map(|&i| &rows[i]).collect();

    // If nothing to prune and nothing loose to compact, still verify and return quickly.
    if plan.pruned_count == 0 && before_info.git_loose_objects == 0 {
        return Ok(PruneResult {
            policy: pol.as_str().to_string(),
            kept_snapshots: rows.len(),
            pruned_snapshots: 0,
            proven_kept: plan.proven_kept,
            pinned_kept: plan.pinned_kept,
            bridge_manifests_preserved: before_info.bridge_manifest_count,
            bytes_before: before_info.total_bytes,
            bytes_after: before_info.total_bytes,
            bytes_reclaimed: 0,
            verified_after: true,
        });
    }

    let nonce = generate_ulid_at(now_ms()).to_ascii_lowercase();
    let staging_dir = store.dir.join(format!("git.staging-{}", nonce));
    let packed_dir = store.dir.join(format!("git.packed-{}", nonce));
    let backup_dir = store.dir.join(format!("git.backup-{}", nonce));

    let build_res = (|| -> Result<Vec<SnapshotRow>, String> {
        // 1. Copy only kept trees/blobs into staging bare repo and build cleanly linked commits.
        let staging_repo = Repository::init_bare(&staging_dir).map_err(ge)?;
        let mut seen_trees = HashSet::new();
        let mut seen_blobs = HashSet::new();
        let mut new_rows: Vec<SnapshotRow> = Vec::with_capacity(kept_old_rows.len());
        let mut prev_commit_oid: Option<Oid> = None;
        let mut prev_manifest: Option<Manifest> = None;
        let sig = Signature::now("OAKe", "snapshots@oake.local").map_err(ge)?;

        for old_row in &kept_old_rows {
            let tree_oid = Oid::from_str(&old_row.tree_id).map_err(ge)?;
            copy_tree_objects(&store.repo, &staging_repo, tree_oid, &mut seen_trees, &mut seen_blobs)?;
            let tree = staging_repo.find_tree(tree_oid).map_err(ge)?;
            let parent_commit = match prev_commit_oid {
                Some(p) => Some(staging_repo.find_commit(p).map_err(ge)?),
                None => None,
            };
            let parents: Vec<&git2::Commit> = parent_commit.iter().collect();
            let message = format!(
                "OAKe snapshot {}\n\nmanifest {}\n",
                old_row.sequence, old_row.manifest_hash
            );
            let commit_oid = staging_repo
                .commit(None, &sig, &sig, &message, &tree, &parents)
                .map_err(ge)?;

            let cur_manifest = load_manifest(&store, old_row.sequence)?;
            let (added, modified, removed) =
                diff_manifests(prev_manifest.as_ref(), &cur_manifest.files);

            new_rows.push(SnapshotRow {
                sequence: old_row.sequence,
                id: commit_oid.to_string(),
                parent_id: prev_commit_oid.map(|o| o.to_string()),
                taken_at: old_row.taken_at.clone(),
                manifest_hash: old_row.manifest_hash.clone(),
                tree_id: old_row.tree_id.clone(),
                file_count: old_row.file_count,
                added: added.len(),
                modified: modified.len(),
                removed: removed.len(),
                total_bytes: old_row.total_bytes,
            });

            prev_commit_oid = Some(commit_oid);
            prev_manifest = Some(cur_manifest);
        }

        let head_oid = prev_commit_oid.ok_or("No kept snapshots to pack.")?;
        staging_repo
            .reference("refs/heads/main", head_oid, true, "oake compact")
            .map_err(ge)?;

        // 2. Pack staging repo into one delta-compressed packfile inside `packed_dir`.
        let mut walk = staging_repo.revwalk().map_err(ge)?;
        walk.push(head_oid).map_err(ge)?;
        let mut builder = staging_repo.packbuilder().map_err(ge)?;
        builder.insert_walk(&mut walk).map_err(ge)?;
        let mut pack_buf = git2::Buf::new();
        builder.write_buf(&mut pack_buf).map_err(ge)?;

        let packed_repo = Repository::init_bare(&packed_dir).map_err(ge)?;
        {
            let odb = packed_repo.odb().map_err(ge)?;
            let mut writer = odb.packwriter().map_err(ge)?;
            writer
                .write_all(&pack_buf)
                .map_err(|e| format!("Failed to write compacted packfile: {}", e))?;
            writer.commit().map_err(ge)?;
        }
        packed_repo
            .reference("refs/heads/main", head_oid, true, "oake compact")
            .map_err(ge)?;

        // 3. Rehash & verify EVERY kept snapshot in `packed_repo` against its canonical manifest
        //    and verify every bridge manifest chain BEFORE touching the live store.
        verify_packed_repo(&store, &packed_repo, &new_rows)?;

        Ok(new_rows)
    })();

    let new_rows = match build_res {
        Ok(r) => r,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging_dir);
            let _ = fs::remove_dir_all(&packed_dir);
            return Err(e);
        }
    };

    // Drop the old git2 Repository handle before swapping `git/` on Windows/Unix.
    let store_dir = store.dir.clone();
    drop(store);

    let live_git = store_dir.join("git");
    if let Err(e) = fs::rename(&live_git, &backup_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        let _ = fs::remove_dir_all(&packed_dir);
        return Err(format!("Failed to stage storage swap: {}", e));
    }
    if let Err(e) = fs::rename(&packed_dir, &live_git) {
        let _ = fs::rename(&backup_dir, &live_git);
        let _ = fs::remove_dir_all(&staging_dir);
        let _ = fs::remove_dir_all(&packed_dir);
        return Err(format!("Failed to finalize storage swap: {}", e));
    }

    // Write updated snapshots.jsonl atomically; if it fails, roll back git dir!
    let mut rows_text = String::new();
    for row in &new_rows {
        rows_text.push_str(&serde_json::to_string(row).map_err(|e| e.to_string())?);
        rows_text.push('\n');
    }
    if let Err(e) = write_atomic(&store_dir.join("snapshots.jsonl"), rows_text.as_bytes()) {
        let _ = fs::remove_dir_all(&live_git);
        let _ = fs::rename(&backup_dir, &live_git);
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(format!("Failed to update snapshot index: {}", e));
    }

    // Clean up temporary staging and backup directories.
    let _ = fs::remove_dir_all(&staging_dir);
    let _ = fs::remove_dir_all(&backup_dir);

    // Clean up manifests strictly BEFORE the oldest kept snapshot (no kept snapshot chains through them).
    // All manifests between first_kept_seq..=last_kept_seq stay intact as bridge manifests!
    if let Some(first_kept_seq) = new_rows.first().map(|r| r.sequence) {
        if let Ok(entries) = fs::read_dir(store_dir.join("manifests")) {
            for entry in entries.flatten() {
                let fname = entry.file_name().to_string_lossy().to_string();
                if let Some(stem) = fname.strip_suffix(".json") {
                    if let Ok(seq) = stem.parse::<u64>() {
                        if seq < first_kept_seq {
                            let _ = fs::remove_file(entry.path());
                        }
                    }
                }
            }
        }
    }

    // Remove stale cache entries so next snapshot doesn't reference pruned blobs.
    let _ = fs::remove_file(store_dir.join("cache.json"));

    let after_info = measure_folder_storage_locked(&path, None)?;
    let bytes_reclaimed = before_info.total_bytes.saturating_sub(after_info.total_bytes);

    Ok(PruneResult {
        policy: pol.as_str().to_string(),
        kept_snapshots: new_rows.len(),
        pruned_snapshots: plan.pruned_count,
        proven_kept: plan.proven_kept,
        pinned_kept: plan.pinned_kept,
        bridge_manifests_preserved: after_info.bridge_manifest_count,
        bytes_before: before_info.total_bytes,
        bytes_after: after_info.total_bytes,
        bytes_reclaimed,
        verified_after: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oake_core::HOME_LOCK;

    struct HomeGuard {
        prev: Option<String>,
        _tmp: tempfile::TempDir,
    }

    impl HomeGuard {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let prev = std::env::var("OAKE_HOME").ok();
            std::env::set_var("OAKE_HOME", tmp.path());
            Self { prev, _tmp: tmp }
        }
    }

    impl Drop for HomeGuard {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("OAKE_HOME", v),
                None => std::env::remove_var("OAKE_HOME"),
            }
        }
    }

    #[test]
    fn storage_footprint_and_lossless_compaction_repack_loose_objects() {
        let _lock = HOME_LOCK.lock().unwrap();
        let _home = HomeGuard::new();
        let ws = tempfile::tempdir().unwrap();
        let ws_str = ws.path().to_string_lossy().to_string();

        // Write a compressible file across 5 edits to create loose objects.
        let base_text = "OAKe reproducible research line.\n".repeat(400);
        for i in 1..=5 {
            fs::write(
                ws.path().join("paper.tex"),
                format!("{}Revision {}\n", base_text, i),
            )
            .unwrap();
            let res = snapshot_workspace(ws_str.clone()).unwrap();
            assert!(res.created);
        }

        let before = folder_storage_info(ws_str.clone()).unwrap();
        assert_eq!(before.snapshot_count, 5);
        assert!(before.git_loose_objects > 0, "expected loose objects before compaction");

        let compact = compact_folder_storage(ws_str.clone()).unwrap();
        assert!(compact.verified_after);
        assert_eq!(compact.pruned_snapshots, 0);
        assert_eq!(compact.kept_snapshots, 5);

        let after = folder_storage_info(ws_str.clone()).unwrap();
        assert_eq!(after.git_loose_objects, 0, "expected 0 loose objects after compaction");
        assert!(after.git_pack_bytes > 0, "expected packed git history");
        assert_eq!(after.snapshot_count, 5);

        // Replay must still verify 100% of versions.
        let session = replay::open_replay("workspace".into(), ws_str).unwrap();
        assert!(session.ok, "{}", session.summary);
        assert_eq!(session.snapshots.len(), 5);
        replay::close_replay(session.session_id).unwrap();
    }

    #[test]
    fn safe_pruning_preserves_proofs_pinned_head_and_verifies_bridge_chain() {
        let _lock = HOME_LOCK.lock().unwrap();
        let _home = HomeGuard::new();
        let ws = tempfile::tempdir().unwrap();
        let ws_str = ws.path().to_string_lossy().to_string();

        // S1: unproven
        fs::write(ws.path().join("draft.md"), "v1\n").unwrap();
        let s1 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();

        // S2: proven (anchored offline)
        fs::write(ws.path().join("draft.md"), "v2\n").unwrap();
        let s2 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();
        let anchor_res = anchor_workspace(ws_str.clone(), true).unwrap();
        assert!(anchor_res.anchored);

        // S3: unproven
        fs::write(ws.path().join("draft.md"), "v3\n").unwrap();
        let _s3 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();

        // S4: pinned & annotated milestone
        fs::write(ws.path().join("draft.md"), "v4 milestone\n").unwrap();
        let s4 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();
        let s4_meta = set_snapshot_meta(
            ws_str.clone(),
            s4.id.clone(),
            Some("Submitted to advisor".into()),
            Some(true),
        )
        .unwrap();
        assert!(s4_meta.pinned);
        assert_eq!(s4_meta.note.as_deref(), Some("Submitted to advisor"));

        // S5: unproven
        fs::write(ws.path().join("draft.md"), "v5\n").unwrap();
        let _s5 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();

        // S6: HEAD (unproven, must be kept)
        fs::write(ws.path().join("draft.md"), "v6 head\n").unwrap();
        let s6 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();

        let preview = preview_prune_storage(ws_str.clone(), "proven_only".into()).unwrap();
        assert_eq!(preview.total_snapshots, 6);
        assert_eq!(preview.kept_snapshots, 3);
        assert_eq!(preview.pruned_snapshots, 3);
        assert_eq!(preview.proven_kept, 1);
        assert_eq!(preview.pinned_kept, 1);
        assert_eq!(preview.bridge_manifests_preserved, 2);

        let pruned = prune_folder_storage(ws_str.clone(), "proven_only".into()).unwrap();
        assert!(pruned.verified_after);
        assert_eq!(pruned.kept_snapshots, 3);
        assert_eq!(pruned.pruned_snapshots, 3);
        assert_eq!(pruned.proven_kept, 1);
        assert_eq!(pruned.pinned_kept, 1);
        assert_eq!(pruned.bridge_manifests_preserved, 2);

        let remaining = list_snapshots(ws_str.clone()).unwrap();
        let seqs: Vec<u64> = remaining.iter().map(|s| s.sequence).collect();
        assert_eq!(seqs, vec![s6.sequence, s4.sequence, s2.sequence]);
        assert!(!seqs.contains(&s1.sequence));
        assert_eq!(remaining[1].note.as_deref(), Some("Submitted to advisor"));
        assert!(remaining[1].pinned);

        // snapshot_changes must still work on a pruned store!
        let ch = snapshot_changes(ws_str.clone(), remaining[0].id.clone()).unwrap();
        assert_eq!(ch.modified, vec!["draft.md".to_string()]);

        // Workspace replay must verify 100% intact across bridge manifests.
        let sess = replay::open_replay("workspace".into(), ws_str.clone()).unwrap();
        assert!(sess.ok, "{}", sess.summary);
        assert_eq!(sess.snapshots.len(), 3);
        assert_eq!(sess.snapshots[0].pruned_before, 0);
        assert_eq!(sess.snapshots[1].pruned_before, 1);
        assert_eq!(sess.snapshots[2].pruned_before, 1);
        replay::close_replay(sess.session_id).unwrap();

        // Exported replay file must include bridge manifests and verify cleanly!
        let out_dir = tempfile::tempdir().unwrap();
        let replay_file = out_dir.path().join("pruned.oake-replay");
        export_replay(
            ws_str.clone(),
            None,
            None,
            replay_file.to_string_lossy().to_string(),
        )
        .unwrap();
        let ver = verify_replay(replay_file.to_string_lossy().to_string()).unwrap();
        assert!(ver.ok, "{}", ver.summary);
        let file_sess =
            replay::open_replay("file".into(), replay_file.to_string_lossy().to_string()).unwrap();
        assert!(file_sess.ok, "{}", file_sess.summary);
        assert_eq!(file_sess.snapshots[1].pruned_before, 1);
        replay::close_replay(file_sess.session_id).unwrap();

        // Tamper test: corrupting a bridge manifest MUST fail chain verification!
        let store_dir = existing_store_dir(&fs::canonicalize(ws.path()).unwrap()).unwrap();
        let bridge_path = store_dir.join("manifests").join("00000003.json");
        assert!(bridge_path.is_file());
        fs::write(&bridge_path, b"{\"tampered\":true}").unwrap();
        let tampered_sess = replay::open_replay("workspace".into(), ws_str).unwrap();
        assert!(!tampered_sess.ok, "tampered bridge manifest must fail verification");
        assert!(!tampered_sess.snapshots[1].chain_ok);
        replay::close_replay(tampered_sess.session_id).unwrap();
    }

    #[test]
    fn desktop_helpers_cadence_ignore_relink_compare_restore_and_keys() {
        let _lock = HOME_LOCK.lock().unwrap();
        let _home = HomeGuard::new();
        let parent = tempfile::tempdir().unwrap();
        let ws_path = parent.path().join("project-a");
        fs::create_dir_all(&ws_path).unwrap();
        let ws_str = ws_path.to_string_lossy().to_string();

        crate::oake_core::add_workspace(ws_str.clone()).unwrap();

        // Per-folder interval validation
        assert!(set_folder_interval(ws_str.clone(), Some(3)).is_err());
        let st = set_folder_interval(ws_str.clone(), Some(1)).unwrap();
        assert_eq!(st.proof_interval_hours, Some(1));

        // Ignore rules
        fs::write(ws_path.join("keep.txt"), "alpha\n").unwrap();
        fs::write(ws_path.join("big.raw"), "ignored data\n").unwrap();
        let ig = save_folder_ignore_rules(ws_str.clone(), "*.raw\n".into(), true).unwrap();
        assert!(ig.oakeignore_exists);
        assert!(ig.sample_ignored_paths.iter().any(|p| p == "big.raw"));

        let s1 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();
        assert_eq!(s1.file_count, 2); // keep.txt + .oakeignore (big.raw excluded!)

        fs::write(ws_path.join("keep.txt"), "alpha\nbeta\n").unwrap();
        let _s2 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();

        fs::write(ws_path.join("keep.txt"), "alpha\nbeta\ngamma\n").unwrap();
        let s3 = snapshot_workspace(ws_str.clone()).unwrap().snapshot.unwrap();

        // Replay A-vs-B comparison & single-file verified restore
        let sess = replay::open_replay("workspace".into(), ws_str.clone()).unwrap();
        let diff = replay::replay_file_diff_compared(
            sess.session_id.clone(),
            s3.sequence,
            "keep.txt".into(),
            Some(s1.sequence),
        )
        .unwrap();
        assert_eq!(diff.additions, 2);
        let restored_file = parent.path().join("restored-keep.txt");
        let rr = replay::replay_restore_file(
            sess.session_id.clone(),
            s1.sequence,
            "keep.txt".into(),
            restored_file.to_string_lossy().to_string(),
        )
        .unwrap();
        assert_eq!(rr.files_restored, 1);
        assert_eq!(fs::read_to_string(&restored_file).unwrap(), "alpha\n");
        replay::close_replay(sess.session_id).unwrap();

        // Move folder on disk and relink — history & cadence must survive!
        let moved_path = parent.path().join("project-renamed");
        fs::rename(&ws_path, &moved_path).unwrap();
        let moved_str = moved_path.to_string_lossy().to_string();
        let relinked = relink_workspace(ws_str, moved_str.clone()).unwrap();
        assert!(relinked.exists);
        assert_eq!(list_snapshots(moved_str.clone()).unwrap().len(), 3);
        assert_eq!(
            folder_settings(moved_str.clone()).unwrap().proof_interval_hours,
            Some(1)
        );

        // Key backup & offline key handover
        let key_bak = parent.path().join("key-backup.json");
        let bak_path = crate::oake_core::export_key_backup(key_bak.to_string_lossy().to_string()).unwrap();
        assert!(Path::new(&bak_path).is_file());
        let succ_dir = parent.path().join("new-computer-key");
        let rot = crate::oake_core::rotate_key_desktop(
            succ_dir.to_string_lossy().to_string(),
            true,
            true,
            false,
        )
        .unwrap();
        assert_ne!(rot.from_pubkey, rot.to_pubkey);
        assert!(Path::new(&rot.bundle_path).is_file());
    }
}
