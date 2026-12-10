//! Core operations for standalone CLI / automation workflows.
//!
//! All cryptography, canonicalization, chain hashing, RFC 3161 TSA stamping,
//! OpenTimestamps batching/upgrading, and symlink-safe `.oake/` I/O live here in
//! `oake-core` so the CLI binary and Desktop app remain thin frontends.

use super::*;
use std::collections::BTreeMap;

pub const CAPTURE_SOURCES: &[&str] = &[
    "git-hook",
    "jupyter",
    "overleaf",
    "editor",
    "manual",
    "cli",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InitIdentityResult {
    pub pubkey: String,
    pub key_path: String,
    pub config_path: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HashFileResult {
    pub artifact_hash: String,
    pub canonicalization: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone)]
pub struct CaptureOptions {
    pub target: PathBuf,
    pub canon_override: Option<String>,
    pub capture_source: String,
    pub repo_name: Option<String>,
    pub plain_paths: bool,
    pub project_dir: Option<PathBuf>,
    pub cwd: PathBuf,
    pub offline: bool,
    pub publish: bool,
    pub remote_only: bool,
    pub dry_run: bool,
    pub endpoint: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DryRunPayload {
    pub user_pubkey: String,
    pub artifact_hash: String,
    pub canonicalization: String,
    pub client_ts: String,
    pub signature: String,
    pub capture_source: String,
    pub metadata: DryRunMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DryRunMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub path_hint: String,
    pub artifact_kind: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapturedLocalItem {
    pub entry_id: String,
    pub sequence: u64,
    pub artifact_hash: String,
    pub tsa_count: usize,
    pub ots_status: String,
    pub bundle_path: String,
    pub published_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapturedRemoteItem {
    pub artifact_hash: String,
    pub entry_id: String,
    pub ots_status: Option<String>,
    pub batch_id: Option<String>,
}

#[derive(Debug, Clone)]
pub enum CaptureOutcome {
    Empty,
    DryRun {
        payloads: Vec<DryRunPayload>,
        empty_files: Vec<String>,
    },
    RemoteOnly {
        items: Vec<CapturedRemoteItem>,
        empty_files: Vec<String>,
    },
    Local {
        items: Vec<CapturedLocalItem>,
        empty_files: Vec<String>,
        warnings: Vec<String>,
        ots_rate_limited_secs: Option<u64>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepoLogEntry {
    pub sequence: u64,
    pub prev_entry_hash: String,
    pub entry_hash: String,
    pub entry_id: String,
    pub artifact_hash: String,
    pub canonicalization: String,
    pub ots_status: String,
    pub tsa_count: usize,
    pub published_to: Option<String>,
    pub bundle_path: String,
    pub captured_ts: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepoLogResult {
    pub project_root: String,
    pub entries: Vec<RepoLogEntry>,
    pub chain_valid: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpgradeRunResult {
    pub messages: Vec<String>,
    pub submitted: usize,
    pub upgraded: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofFetchResult {
    pub out_path: String,
    pub byte_len: usize,
    pub from_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusInfo {
    pub oake_home: String,
    pub pubkey: Option<String>,
    pub config_path: Option<String>,
    pub local_repo_dir: String,
    pub local_entry_count: usize,
    pub endpoint: String,
    pub remote_status: Option<Value>,
    pub remote_error: Option<String>,
}

/// Initializes (or loads, unless `force` is true) the local Ed25519 identity and `config.yaml`.
pub fn init_identity(force: bool) -> Result<InitIdentityResult, String> {
    let oake_home = get_oake_home()?;
    fs::create_dir_all(&oake_home)
        .map_err(|e| format!("Failed to create {}: {}", oake_home.display(), e))?;
    let key_path = oake_home.join("id_ed25519.json");
    let config_path = oake_home.join("config.yaml");

    if force && key_path.exists() {
        fs::remove_file(&key_path)
            .map_err(|e| format!("Failed to remove existing key {}: {}", key_path.display(), e))?;
    }

    let (stored, _, key_path) = load_or_create_identity_internal()?;
    Ok(InitIdentityResult {
        pubkey: stored.pubkey,
        key_path: clean_path_string(&key_path),
        config_path: clean_path_string(&config_path),
        created_at: stored.created_at,
    })
}

/// Resolves the remote witness/ledger endpoint from explicit flag, `OAKE_ENDPOINT`, or `config.yaml`.
pub fn resolve_endpoint(explicit: Option<&str>) -> String {
    if let Some(ep) = explicit {
        let trimmed = ep.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(env_ep) = std::env::var("OAKE_ENDPOINT") {
        let trimmed = env_ep.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(oake_home) = get_oake_home() {
        let cfg = oake_home.join("config.yaml");
        if let Ok(raw) = fs::read_to_string(cfg) {
            for line in raw.lines() {
                if let Some(rest) = line.trim().strip_prefix("endpoint:") {
                    let val = rest.trim().trim_matches('"').trim_matches('\'').trim_end_matches('/');
                    if !val.is_empty() {
                        return val.to_string();
                    }
                }
            }
        }
    }
    "http://localhost:3000".to_string()
}

/// Computes the canonical SHA-256 fingerprint of a file.
pub fn hash_file(path: &Path, canon_override: Option<&str>) -> Result<HashFileResult, String> {
    if !path.is_file() {
        return Err(format!("File not found: {}", path.display()));
    }
    let canon = infer_default_canon(canon_override)?;
    let (artifact_hash, byte_size) = canonicalize_and_hash(path, &canon)?;
    Ok(HashFileResult {
        artifact_hash,
        canonicalization: canon,
        byte_size,
    })
}

fn collect_target_files(target: &Path) -> Result<Vec<PathBuf>, String> {
    if !target.exists() {
        return Err(format!("Target path does not exist: {}", target.display()));
    }
    if target.is_file() {
        return Ok(vec![target.to_path_buf()]);
    }
    if target.is_dir() {
        return collect_workspace_files(target);
    }
    Ok(Vec::new())
}

fn witness_bundle_http(client: &Client, zip_bytes: &[u8], endpoint: &str) -> Result<WitnessEndpointResponse, String> {
    let resp = client
        .post(format!("{}/v1/witness", endpoint))
        .header("Content-Type", "application/oake-bundle+zip")
        .body(zip_bytes.to_vec())
        .send()
        .map_err(|e| format!("POST /v1/witness failed: {}", e))?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    let parsed: WitnessEndpointResponse = serde_json::from_str(&text).unwrap_or(WitnessEndpointResponse {
        witnessed: false,
        deduplicated: false,
        error: None,
    });
    if !status.is_success() {
        let msg = parsed.error.unwrap_or_else(|| status.to_string());
        return Err(format!("POST /v1/witness failed ({}): {}", status.as_u16(), msg));
    }
    Ok(parsed)
}

/// Captures a file or directory (dry-run, remote-only, or local-first `.oake/` chain).
pub fn capture_target(opts: CaptureOptions) -> Result<CaptureOutcome, String> {
    if !CAPTURE_SOURCES.contains(&opts.capture_source.as_str()) {
        return Err(format!(
            "Invalid --source \"{}\". Allowed: {}",
            opts.capture_source,
            CAPTURE_SOURCES.join(", ")
        ));
    }
    if let Some(ref c) = opts.canon_override {
        validate_canon_method(c)?;
    }

    let (identity, signing_key, _) = load_or_create_identity_internal()?;
    let files = collect_target_files(&opts.target)?;
    if files.is_empty() {
        return Ok(CaptureOutcome::Empty);
    }

    let cwd_real = fs::canonicalize(&opts.cwd).unwrap_or_else(|_| opts.cwd.clone());
    let mut empty_files = Vec::new();
    let mut payloads: Vec<DryRunPayload> = Vec::with_capacity(files.len());

    for abs_path in &files {
        let canon = infer_default_canon(opts.canon_override.as_deref())?;
        let (artifact_hash, byte_size) = canonicalize_and_hash(abs_path, &canon)?;
        if byte_size == 0 {
            let name = abs_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| abs_path.display().to_string());
            empty_files.push(name);
        }
        let client_ts = now_iso();
        let signature = sign_artifact_payload(&signing_key, &artifact_hash, &canon, &client_ts);
        let abs_real = fs::canonicalize(abs_path).unwrap_or_else(|_| abs_path.clone());
        let rel_path = match abs_real.strip_prefix(&cwd_real) {
            Ok(p) if !p.as_os_str().is_empty() => normalize_rel_path(p),
            _ => abs_real
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| normalize_rel_path(&abs_real)),
        };
        let path_hint = if opts.plain_paths {
            rel_path
        } else {
            sha256_prefixed(rel_path.as_bytes())
        };
        payloads.push(DryRunPayload {
            user_pubkey: identity.pubkey.clone(),
            artifact_hash,
            canonicalization: canon,
            client_ts,
            signature,
            capture_source: opts.capture_source.clone(),
            metadata: DryRunMetadata {
                repo: opts.repo_name.clone(),
                path_hint,
                artifact_kind: infer_artifact_kind(abs_path).to_string(),
                byte_size,
            },
        });
    }

    if opts.dry_run {
        return Ok(CaptureOutcome::DryRun {
            payloads,
            empty_files,
        });
    }

    let endpoint = resolve_endpoint(opts.endpoint.as_deref());
    if opts.remote_only {
        let http = build_http_client(15, false)?;
        let mut items = Vec::with_capacity(payloads.len());
        for payload in payloads {
            let body_json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
            let resp = http
                .post(format!("{}/v1/entries", endpoint))
                .header("Content-Type", "application/json")
                .body(body_json)
                .send()
                .map_err(|e| format!("POST /v1/entries failed: {}", e))?;
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            let val: Value = serde_json::from_str(&text).unwrap_or(json!({}));
            if !status.is_success() {
                let err = val
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("request failed");
                return Err(format!("POST /v1/entries failed ({}): {}", status.as_u16(), err));
            }
            items.push(CapturedRemoteItem {
                artifact_hash: payload.artifact_hash,
                entry_id: val
                    .get("entry_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                ots_status: val
                    .pointer("/ots/status")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                batch_id: val
                    .pointer("/ots/batch_id")
                    .and_then(|v| v.as_str())
                    .map(String::from),
            });
        }
        return Ok(CaptureOutcome::RemoteOnly { items, empty_files });
    }

    // Standalone Local-First Mode (.oake/ repository)
    let project_root = opts.project_dir.unwrap_or_else(|| opts.cwd.clone());
    let project_root = if project_root.is_absolute() {
        project_root
    } else {
        opts.cwd.join(project_root)
    };
    let oake_dir = project_root.join(".oake");
    let proofs_dir = oake_dir.join("proofs");
    let index_path = oake_dir.join("index.jsonl");
    ensure_local_repo_dirs(&project_root)?;
    // Validate `.oake/index.jsonl` (refusing symlinks or corrupt JSON) before advancing the key chain.
    let _ = read_local_index(&index_path)?;

    let oake_home = get_oake_home()?;
    let clean_note = opts
        .note
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty());

    struct Plan {
        payload: DryRunPayload,
        entry_id: String,
        received_ts: String,
        sequence: u64,
        prev_entry_hash: String,
        entry_hash: String,
        metadata: EntryMetadata,
        stamp_digest: String,
    }

    let plans = with_key_chain_reservation(
        &oake_home,
        &identity.pubkey,
        &project_root,
        |mut head_seq, head_hash_init| {
            let mut head_hash = head_hash_init.to_string();
            let mut last_entry_id: Option<String> = None;
            let mut plans: Vec<Plan> = Vec::with_capacity(payloads.len());
            for payload in payloads {
                let ts_ms = now_ms();
                let received_ts = Utc
                    .timestamp_millis_opt(ts_ms as i64)
                    .single()
                    .map(format_iso_millis)
                    .unwrap_or_else(now_iso);
                let entry_id = generate_ulid_at(ts_ms);
                let sequence = head_seq + 1;
                let prev_entry_hash = head_hash.clone();
                let metadata = EntryMetadata {
                    repo: payload.metadata.repo.clone(),
                    path_hint: Some(payload.metadata.path_hint.clone()),
                    artifact_kind: Some(payload.metadata.artifact_kind.clone()),
                    byte_size: Some(payload.metadata.byte_size),
                    origin: Some("standalone-cli".to_string()),
                    note: clean_note.clone(),
                };

                let mut core_map = Map::new();
                core_map.insert("entry_id".to_string(), json!(entry_id));
                core_map.insert("sequence".to_string(), json!(sequence));
                core_map.insert("prev_entry_hash".to_string(), json!(prev_entry_hash));
                core_map.insert("user_pubkey".to_string(), json!(payload.user_pubkey));
                core_map.insert("artifact_hash".to_string(), json!(payload.artifact_hash));
                core_map.insert("canonicalization".to_string(), json!(payload.canonicalization));
                core_map.insert("signature".to_string(), json!(payload.signature));
                core_map.insert("client_ts".to_string(), json!(payload.client_ts));
                core_map.insert("received_ts".to_string(), json!(received_ts));
                core_map.insert("capture_source".to_string(), json!(payload.capture_source));
                core_map.insert(
                    "metadata".to_string(),
                    serde_json::to_value(&metadata).map_err(|e| e.to_string())?,
                );
                let entry_hash = compute_entry_chain_hash(&Value::Object(core_map));
                let stamp_digest = sha256_prefixed(
                    stamp_payload(
                        STAMP_VERSION,
                        &payload.artifact_hash,
                        &payload.canonicalization,
                        &payload.client_ts,
                        &payload.user_pubkey,
                        &payload.signature,
                        Some((sequence, prev_entry_hash.as_str())),
                    )
                    .as_bytes(),
                );
                head_seq = sequence;
                head_hash = entry_hash.clone();
                last_entry_id = Some(entry_id.clone());
                plans.push(Plan {
                    payload,
                    entry_id,
                    received_ts,
                    sequence,
                    prev_entry_hash,
                    entry_hash,
                    metadata,
                    stamp_digest,
                });
            }
            let next_head = last_entry_id.map(|id| (head_seq, head_hash, id));
            Ok((plans, next_head))
        },
    )?;

    let leaf_hashes: Vec<String> = plans.iter().map(|p| p.stamp_digest.clone()).collect();
    let (merkle_root, merkle_paths) = build_merkle_batch(&leaf_hashes)?;
    let mut batch_nonce16 = [0u8; 16];
    OsRng.fill_bytes(&mut batch_nonce16);
    let batch_id = format!("local-{}", generate_ulid_at(now_ms()));

    let root_bytes = hex::decode(merkle_root.trim_start_matches("sha256:")).map_err(|e| e.to_string())?;
    let mut cal_input = Vec::with_capacity(48);
    cal_input.extend_from_slice(&root_bytes);
    cal_input.extend_from_slice(&batch_nonce16);
    let calendar_digest32 = sha256_bytes(&cal_input);

    let client = if opts.offline {
        None
    } else {
        Some(build_http_client(HTTP_TIMEOUT_SECS, false)?)
    };

    let mut warnings = Vec::new();
    let mut ots_rate_limited_secs = None;
    let mut live_ots_result: Option<(String, Option<String>, Vec<u8>)> = None;

    if let Some(ref http) = client {
        match submit_blinded_digest_to_calendars(http, &oake_home, &calendar_digest32) {
            OtsSubmitOutcome::Success {
                calendar_host,
                commitment_hex,
                response_bytes,
            } => {
                live_ots_result = Some((calendar_host, commitment_hex, response_bytes));
            }
            OtsSubmitOutcome::RateLimited { retry_after_ms, .. }
            | OtsSubmitOutcome::CalendarBackoff { retry_after_ms, .. } => {
                ots_rate_limited_secs = Some(retry_after_ms.div_ceil(1000));
            }
            OtsSubmitOutcome::Failed { error, .. } => {
                warnings.push(format!(
                    "OTS calendar unreachable ({}) — storing provisional .ots locally.",
                    error
                ));
            }
        }
    }

    let publish_client = if opts.publish {
        Some(build_http_client(15, false)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(plans.len());
    for plan in plans {
        let tsr_results = if let Some(ref http) = client {
            let (tokens, errs) =
                stamp_digest_external_tsas(http, &plan.entry_id, &plan.stamp_digest);
            if tokens.is_empty() && !errs.is_empty() {
                warnings.push(format!(
                    "external RFC 3161 TSAs unreachable ({})",
                    errs.join("; ")
                ));
            }
            tokens
        } else {
            Vec::new()
        };

        let merkle_path = merkle_paths
            .get(&plan.stamp_digest)
            .map(|v| v.as_slice())
            .unwrap_or(&[]);

        let (ots_blob, ots_record) = if let Some((ref host, ref commitment, ref resp_bytes)) =
            live_ots_result
        {
            let blob = compose_live_calendar_ots_bytes(
                &plan.stamp_digest,
                merkle_path,
                &batch_nonce16,
                resp_bytes,
            )?;
            let rec = OtsRecord {
                status: "pending".to_string(),
                proof_ref: format!("blob://ots/{}.ots", plan.entry_id),
                calendar: host.clone(),
                batch_id: commitment.clone().unwrap_or_else(|| batch_id.clone()),
                btc_block: None,
                btc_block_time: None,
                btc_merkle_root: None,
                upgraded_ts: None,
            };
            (blob, rec)
        } else {
            let provisional_uri = format!(
                "https://alice.btc.calendar.opentimestamps.org/provisional/{}",
                batch_id
            );
            let blob = compose_provisional_ots_bytes(
                &plan.stamp_digest,
                merkle_path,
                &batch_nonce16,
                &provisional_uri,
            )?;
            let rec = OtsRecord {
                status: "provisional".to_string(),
                proof_ref: format!("blob://ots/{}.ots", plan.entry_id),
                calendar: "alice.btc.calendar.opentimestamps.org".to_string(),
                batch_id: batch_id.clone(),
                btc_block: None,
                btc_block_time: None,
                btc_merkle_root: None,
                upgraded_ts: None,
            };
            (blob, rec)
        };

        let rfc3161_records: Vec<Rfc3161TokenRecord> =
            tsr_results.iter().map(|(rec, _, _)| rec.clone()).collect();
        let tsr_blobs: Vec<(String, Vec<u8>)> = tsr_results
            .iter()
            .map(|(_, fname, bytes)| (fname.clone(), bytes.clone()))
            .collect();

        let entry = LedgerEntry {
            entry_id: plan.entry_id.clone(),
            user_pubkey: plan.payload.user_pubkey.clone(),
            artifact_hash: plan.payload.artifact_hash.clone(),
            canonicalization: plan.payload.canonicalization.clone(),
            signature: plan.payload.signature.clone(),
            client_ts: plan.payload.client_ts.clone(),
            received_ts: plan.received_ts.clone(),
            stamp: Some(STAMP_VERSION.to_string()),
            rfc3161_tokens: rfc3161_records,
            ots: ots_record.clone(),
            capture_source: plan.payload.capture_source.clone(),
            metadata: plan.metadata,
            chain: ChainRecord {
                sequence: plan.sequence,
                prev_entry_hash: plan.prev_entry_hash.clone(),
                entry_hash: plan.entry_hash.clone(),
            },
        };

        let zip_bytes = build_bundle_zip_bytes(&entry, &tsr_blobs, &ots_blob)?;
        let bundle_filename = format!("{}.oake.zip", plan.entry_id);
        let bundle_abs_path = proofs_dir.join(&bundle_filename);
        ensure_local_repo_dirs(&project_root)?;
        write_new_file(&bundle_abs_path, &zip_bytes)?;

        let published_to = if let Some(ref phttp) = publish_client {
            witness_bundle_http(phttp, &zip_bytes, &endpoint)?;
            Some(endpoint.clone())
        } else {
            None
        };

        let rel_bundle_path = format!(".oake/proofs/{}", bundle_filename);
        append_local_index_row(
            &index_path,
            &LocalIndexRow {
                sequence: plan.sequence,
                prev_entry_hash: plan.prev_entry_hash,
                entry_hash: plan.entry_hash,
                entry_id: plan.entry_id.clone(),
                user_pubkey: Some(plan.payload.user_pubkey),
                artifact_hash: plan.payload.artifact_hash.clone(),
                canonicalization: plan.payload.canonicalization,
                ots_status: ots_record.status.clone(),
                tsa_count: tsr_blobs.len(),
                published_to: published_to.clone(),
                bundle_path: rel_bundle_path.clone(),
                captured_ts: plan.received_ts,
            },
        )?;

        items.push(CapturedLocalItem {
            entry_id: plan.entry_id,
            sequence: plan.sequence,
            artifact_hash: plan.payload.artifact_hash,
            tsa_count: tsr_blobs.len(),
            ots_status: ots_record.status,
            bundle_path: rel_bundle_path,
            published_to,
        });
    }

    Ok(CaptureOutcome::Local {
        items,
        empty_files,
        warnings,
        ots_rate_limited_secs,
    })
}

/// Reads `.oake/index.jsonl` and verifies the local hash chain.
pub fn read_repo_log(project_root: &Path) -> Result<RepoLogResult, String> {
    let index_path = project_root.join(".oake").join("index.jsonl");
    let rows = read_local_index(&index_path)?;
    let chain_valid = verify_index_chain(&rows);
    let entries = rows
        .into_iter()
        .map(|r| RepoLogEntry {
            sequence: r.sequence,
            prev_entry_hash: r.prev_entry_hash,
            entry_hash: r.entry_hash,
            entry_id: r.entry_id,
            artifact_hash: r.artifact_hash,
            canonicalization: r.canonicalization,
            ots_status: r.ots_status,
            tsa_count: r.tsa_count,
            published_to: r.published_to,
            bundle_path: r.bundle_path,
            captured_ts: r.captured_ts,
        })
        .collect();
    Ok(RepoLogResult {
        project_root: clean_path_string(project_root),
        entries,
        chain_valid,
    })
}

fn list_proof_bundles_in(proofs_dir: &Path) -> Result<Vec<PathBuf>, String> {
    if !proofs_dir.exists() {
        return Ok(Vec::new());
    }
    if fs::symlink_metadata(proofs_dir).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!(
            "{} is a link to another place. Remove it and try again.",
            proofs_dir.display()
        ));
    }
    let mut bundles: Vec<PathBuf> = fs::read_dir(proofs_dir)
        .map_err(|e| format!("Failed to read {}: {}", proofs_dir.display(), e))?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".oake.zip"))
        })
        .collect();
    bundles.sort();
    Ok(bundles)
}

fn resolve_bundle_or_dir(
    target: Option<&Path>,
    project_dir: Option<&Path>,
    cwd: &Path,
) -> (Option<PathBuf>, PathBuf) {
    let mut explicit_bundle = None;
    let mut explicit_dir = project_dir.map(|p| {
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        }
    });

    if let Some(t) = target {
        let resolved = if t.is_absolute() {
            t.to_path_buf()
        } else {
            cwd.join(t)
        };
        if resolved.is_file() {
            explicit_bundle = Some(resolved.clone());
            if explicit_dir.is_none() {
                if let Some(parent) = resolved.parent() {
                    if parent.file_name().and_then(|n| n.to_str()) == Some("proofs") {
                        if let Some(grand) = parent.parent() {
                            if grand.file_name().and_then(|n| n.to_str()) == Some(".oake") {
                                if let Some(root) = grand.parent() {
                                    explicit_dir = Some(root.to_path_buf());
                                }
                            }
                        }
                    }
                }
            }
        } else {
            explicit_dir = Some(resolved);
        }
    }

    (explicit_bundle, explicit_dir.unwrap_or_else(|| cwd.to_path_buf()))
}

/// Flushes provisional `.oake.zip` bundles to OpenTimestamps calendars and polls pending
/// bundles (strictly only known calendars, with HTTP redirects disabled) for Bitcoin confirmation.
pub fn upgrade_target(
    target: Option<&Path>,
    project_dir: Option<&Path>,
    cwd: &Path,
) -> Result<UpgradeRunResult, String> {
    let (explicit_bundle, project_root) = resolve_bundle_or_dir(target, project_dir, cwd);
    let oake_dir = project_root.join(".oake");
    let proofs_dir = oake_dir.join("proofs");
    let index_path = oake_dir.join("index.jsonl");
    let mut index_rows = read_local_index(&index_path)?;

    let bundle_paths = if let Some(b) = explicit_bundle {
        vec![b]
    } else {
        list_proof_bundles_in(&proofs_dir)?
    };

    if bundle_paths.is_empty() {
        return Ok(UpgradeRunResult {
            messages: vec!["No local .oake.zip proof bundles found to upgrade.".to_string()],
            submitted: 0,
            upgraded: 0,
        });
    }

    struct LoadedBundle {
        bundle_path: PathBuf,
        entry: LedgerEntry,
        ots_blob: Option<Vec<u8>>,
        tsr_blobs: Vec<(String, Vec<u8>)>,
    }

    let mut loaded: Vec<LoadedBundle> = Vec::with_capacity(bundle_paths.len());
    for bundle_path in bundle_paths {
        refuse_link(&bundle_path)?;
        let zip_bytes = fs::read(&bundle_path)
            .map_err(|e| format!("Failed to read {}: {}", bundle_path.display(), e))?;
        let files = read_zip_entries_limited(&zip_bytes, &bundle_path.to_string_lossy())?;
        let entry_raw = files
            .get("entry.json")
            .ok_or_else(|| format!("Invalid bundle (missing entry.json): {}", bundle_path.display()))?;
        let entry: LedgerEntry = serde_json::from_slice(entry_raw)
            .map_err(|e| format!("Invalid entry.json in {}: {}", bundle_path.display(), e))?;
        let ots_blob = files.get("proof.ots").cloned();
        let mut tsr_blobs = Vec::new();
        for (name, data) in files {
            if let Some(fname) = name.strip_prefix("rfc3161/") {
                if !fname.is_empty() {
                    tsr_blobs.push((fname.to_string(), data));
                }
            }
        }
        loaded.push(LoadedBundle {
            bundle_path,
            entry,
            ots_blob,
            tsr_blobs,
        });
    }

    let oake_home = get_oake_home()?;
    let client = build_http_client(HTTP_TIMEOUT_SECS, true)?;
    let mut index_dirty = false;
    let mut messages = Vec::new();
    let mut submitted = 0usize;
    let mut upgraded = 0usize;

    // Phase 1: Flush provisional bundles -> pending (1 batched POST /digest max)
    let provisional_indices: Vec<usize> = loaded
        .iter()
        .enumerate()
        .filter(|(_, item)| item.entry.ots.status == "provisional")
        .map(|(i, _)| i)
        .collect();

    if !provisional_indices.is_empty() {
        let mut stamp_digests = Vec::with_capacity(provisional_indices.len());
        for &idx in &provisional_indices {
            stamp_digests.push(stamped_digest(&loaded[idx].entry)?);
        }
        let (root_hash, merkle_paths) = build_merkle_batch(&stamp_digests)?;
        let mut batch_nonce16 = [0u8; 16];
        OsRng.fill_bytes(&mut batch_nonce16);
        let root_bytes =
            hex::decode(root_hash.trim_start_matches("sha256:")).map_err(|e| e.to_string())?;
        let mut cal_input = Vec::with_capacity(48);
        cal_input.extend_from_slice(&root_bytes);
        cal_input.extend_from_slice(&batch_nonce16);
        let calendar_digest32 = sha256_bytes(&cal_input);

        match submit_blinded_digest_to_calendars(&client, &oake_home, &calendar_digest32) {
            OtsSubmitOutcome::Success {
                calendar_host,
                commitment_hex,
                response_bytes,
            } => {
                for (&idx, digest) in provisional_indices.iter().zip(stamp_digests.iter()) {
                    let item = &mut loaded[idx];
                    let merkle_path = merkle_paths
                        .get(&digest.to_ascii_lowercase())
                        .map(|v| v.as_slice())
                        .unwrap_or(&[]);
                    let new_ots = compose_live_calendar_ots_bytes(
                        digest,
                        merkle_path,
                        &batch_nonce16,
                        &response_bytes,
                    )?;
                    item.ots_blob = Some(new_ots.clone());
                    item.entry.ots.status = "pending".to_string();
                    item.entry.ots.calendar = calendar_host.clone();
                    if let Some(ref c) = commitment_hex {
                        item.entry.ots.batch_id = c.clone();
                    }
                    let updated_zip =
                        build_bundle_zip_bytes(&item.entry, &item.tsr_blobs, &new_ots)?;
                    write_atomic(&item.bundle_path, &updated_zip)?;

                    if let Some(row) = index_rows
                        .iter_mut()
                        .find(|r| r.entry_id == item.entry.entry_id)
                    {
                        row.ots_status = "pending".to_string();
                        index_dirty = true;
                    }
                    submitted += 1;
                    messages.push(format!(
                        "Submitted {} to {} (ots=pending, commitment={})",
                        item.entry.entry_id,
                        calendar_host,
                        commitment_hex.as_deref().unwrap_or("unknown")
                    ));
                }
            }
            OtsSubmitOutcome::RateLimited { retry_after_ms, .. }
            | OtsSubmitOutcome::CalendarBackoff { retry_after_ms, .. } => {
                messages.push(format!(
                    "OTS submit cooldown active ({}s remaining) — {} provisional bundle(s) deferred.",
                    retry_after_ms.div_ceil(1000),
                    provisional_indices.len()
                ));
            }
            OtsSubmitOutcome::Failed { error, .. } => {
                messages.push(format!(
                    "OTS submit failed ({}) — provisional bundle(s) unchanged.",
                    error
                ));
            }
        }
    }

    // Phase 2: Poll pending bundles for Bitcoin block confirmation (strict known-calendar allowlist)
    let mut groups: BTreeMap<(String, String), Vec<usize>> = BTreeMap::new();
    for (idx, item) in loaded.iter().enumerate() {
        if item.entry.ots.status != "pending" {
            continue;
        }
        let Some(ref ots_bytes) = item.ots_blob else {
            continue;
        };
        let digest = stamped_digest(&item.entry)?;
        let check = inspect_ots_proof(ots_bytes, &digest);
        let Some(pending_att) = check.pending.iter().find(|p| !p.uri.is_empty()) else {
            continue;
        };
        let Some(cal_base) = ledger::known_calendar(&pending_att.uri) else {
            messages.push(format!(
                "Skipped {}: its .ots names an unknown calendar.",
                item.entry.entry_id
            ));
            continue;
        };
        groups
            .entry((cal_base.to_string(), pending_att.commitment_hex.clone()))
            .or_default()
            .push(idx);
    }

    for ((cal_base, commitment_hex), item_indices) in groups {
        let short_commit: String = commitment_hex.chars().take(12).collect();
        match ledger::poll_calendar(&client, &oake_home, &cal_base, &commitment_hex) {
            ledger::PollOutcome::Upgraded(upgrade_bytes) => {
                let upgraded_ts = now_iso();
                for idx in item_indices {
                    let item = &mut loaded[idx];
                    let Some(ref old_ots) = item.ots_blob else {
                        continue;
                    };
                    let digest = stamped_digest(&item.entry)?;
                    let spliced_ots =
                        ledger::splice_upgrade(old_ots, &commitment_hex, &upgrade_bytes)?;
                    let check = inspect_ots_proof(&spliced_ots, &digest);
                    let btc_att = check.bitcoin.first();
                    item.ots_blob = Some(spliced_ots.clone());
                    item.entry.ots.status = "upgraded".to_string();
                    item.entry.ots.btc_block = btc_att.map(|b| b.btc_block);
                    item.entry.ots.btc_merkle_root =
                        btc_att.map(|b| format!("sha256:{}", b.root_hex));
                    item.entry.ots.upgraded_ts = Some(upgraded_ts.clone());

                    let updated_zip =
                        build_bundle_zip_bytes(&item.entry, &item.tsr_blobs, &spliced_ots)?;
                    write_atomic(&item.bundle_path, &updated_zip)?;

                    if let Some(row) = index_rows
                        .iter_mut()
                        .find(|r| r.entry_id == item.entry.entry_id)
                    {
                        row.ots_status = "upgraded".to_string();
                        index_dirty = true;
                    }
                    upgraded += 1;
                    messages.push(format!(
                        "Upgraded {} -> ots=upgraded (Bitcoin block #{})",
                        item.entry.entry_id,
                        btc_att
                            .map(|b| b.btc_block.to_string())
                            .unwrap_or_else(|| "unknown".to_string())
                    ));
                }
            }
            ledger::PollOutcome::RateLimited(retry_ms) => {
                messages.push(format!(
                    "Poll cooldown active for {}... ({}s remaining).",
                    short_commit,
                    retry_ms.div_ceil(1000)
                ));
            }
            ledger::PollOutcome::Pending => {
                messages.push(format!(
                    "Commitment {}... on {} is still awaiting Bitcoin block confirmation.",
                    short_commit, cal_base
                ));
            }
            ledger::PollOutcome::Error(err) => {
                messages.push(format!("Poll error for {}...: {}", short_commit, err));
            }
        }
    }

    if index_dirty && index_path.exists() {
        write_local_index(&index_path, &index_rows)?;
    }

    Ok(UpgradeRunResult {
        messages,
        submitted,
        upgraded,
    })
}

/// Pushes a single `.oake.zip` bundle or all local bundles in a workspace to a witness endpoint.
pub fn push_target(
    target: Option<&Path>,
    project_dir: Option<&Path>,
    cwd: &Path,
    endpoint: &str,
) -> Result<PushSummary, String> {
    let (explicit_bundle, project_root) = resolve_bundle_or_dir(target, project_dir, cwd);
    let normalized_endpoint = endpoint.trim().trim_end_matches('/').to_string();
    if !normalized_endpoint.starts_with("http://") && !normalized_endpoint.starts_with("https://") {
        return Err(format!(
            "Endpoint must start with http:// or https:// (got: {})",
            endpoint
        ));
    }

    let Some(bundle_path) = explicit_bundle else {
        return push_workspace(clean_path_string(&project_root), normalized_endpoint);
    };

    let oake_dir = project_root.join(".oake");
    let index_path = oake_dir.join("index.jsonl");
    let mut rows = read_local_index(&index_path)?;

    let zip_bytes = fs::read(&bundle_path)
        .map_err(|e| format!("Failed to read {}: {}", bundle_path.display(), e))?;
    let files = read_zip_entries_limited(&zip_bytes, &bundle_path.to_string_lossy())?;
    let entry_raw = files
        .get("entry.json")
        .ok_or_else(|| format!("Invalid bundle (missing entry.json): {}", bundle_path.display()))?;
    let entry: LedgerEntry = serde_json::from_slice(entry_raw)
        .map_err(|e| format!("Invalid entry.json in {}: {}", bundle_path.display(), e))?;

    let client = build_http_client(15, false)?;
    let resp = witness_bundle_http(&client, &zip_bytes, &normalized_endpoint)?;
    if let Some(row) = rows.iter_mut().find(|r| r.entry_id == entry.entry_id) {
        row.published_to = Some(normalized_endpoint.clone());
        write_local_index(&index_path, &rows)?;
    }

    Ok(PushSummary {
        workspace_path: clean_path_string(&project_root),
        endpoint: normalized_endpoint,
        total_bundles: 1,
        pushed_count: 1,
        deduplicated_count: usize::from(resp.deduplicated),
        already_published_count: 0,
        failed_count: 0,
        results: vec![PushItemResult {
            entry_id: entry.entry_id,
            bundle_path: clean_path_string(&bundle_path),
            witnessed: resp.witnessed,
            deduplicated: resp.deduplicated,
            error: None,
        }],
    })
}

/// Copies a local proof bundle or fetches it from a remote witness endpoint.
pub fn fetch_or_copy_proof(
    entry_id: &str,
    out_path: Option<&Path>,
    project_dir: Option<&Path>,
    cwd: &Path,
    endpoint: &str,
) -> Result<ProofFetchResult, String> {
    let project_root = project_dir
        .map(|p| if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) })
        .unwrap_or_else(|| cwd.to_path_buf());
    let dest = out_path
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from(format!("{}.oake.zip", entry_id)));

    let local_bundle = project_root
        .join(".oake")
        .join("proofs")
        .join(format!("{}.oake.zip", entry_id));
    if local_bundle.is_file() {
        let bytes = fs::read(&local_bundle)
            .map_err(|e| format!("Failed to read {}: {}", local_bundle.display(), e))?;
        fs::write(&dest, &bytes)
            .map_err(|e| format!("Failed to write {}: {}", dest.display(), e))?;
        return Ok(ProofFetchResult {
            out_path: dest.to_string_lossy().to_string(),
            byte_len: bytes.len(),
            from_local: true,
        });
    }

    let client = build_http_client(15, false)?;
    let url = format!("{}/v1/entries/{}/proof", endpoint.trim_end_matches('/'), entry_id);
    let resp = client
        .get(&url)
        .send()
        .map_err(|e| format!("GET /v1/entries/{}/proof failed: {}", entry_id, e))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        return Err(format!(
            "GET /v1/entries/{}/proof failed ({}): {}",
            entry_id,
            status.as_u16(),
            text
        ));
    }
    let bytes = resp
        .bytes()
        .map_err(|e| format!("Failed to read proof response: {}", e))?
        .to_vec();
    fs::write(&dest, &bytes).map_err(|e| format!("Failed to write {}: {}", dest.display(), e))?;
    Ok(ProofFetchResult {
        out_path: dest.to_string_lossy().to_string(),
        byte_len: bytes.len(),
        from_local: false,
    })
}

/// Checks whether a ZIP bundle is a key succession bundle (`succession.json` without `entry.json`).
pub fn is_succession_bundle(bundle_path: &Path) -> Result<bool, String> {
    if !bundle_path.is_file() {
        return Err(format!("Proof bundle not found: {}", bundle_path.display()));
    }
    let zip_bytes = fs::read(bundle_path)
        .map_err(|e| format!("Failed to read {}: {}", bundle_path.display(), e))?;
    let files = read_zip_entries_limited(&zip_bytes, &bundle_path.to_string_lossy())?;
    Ok(!files.contains_key("entry.json") && files.contains_key("succession.json"))
}

pub fn verify_remote_bundle(
    endpoint: &str,
    bundle_path: &Path,
    hash_query: Option<&str>,
) -> Result<Value, String> {
    let zip_bytes = fs::read(bundle_path)
        .map_err(|e| format!("Failed to read {}: {}", bundle_path.display(), e))?;
    let client = build_http_client(15, false)?;
    let url = match hash_query {
        Some(h) => format!("{}/v1/verify?hash={}", endpoint.trim_end_matches('/'), h),
        None => format!("{}/v1/verify", endpoint.trim_end_matches('/')),
    };
    let resp = client
        .post(&url)
        .header("Content-Type", "application/oake-bundle+zip")
        .body(zip_bytes)
        .send()
        .map_err(|e| format!("POST /v1/verify failed: {}", e))?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    let val: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    if !status.is_success() {
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("request failed");
        return Err(format!("POST /v1/verify failed ({}): {}", status.as_u16(), err));
    }
    Ok(val)
}

pub fn verify_remote_lookup(endpoint: &str, target: &str) -> Result<Value, String> {
    let lower = target.to_ascii_lowercase();
    let is_prefixed_hash = lower
        .strip_prefix("sha256:")
        .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()));
    let is_bare_hash = lower.len() == 64 && lower.bytes().all(|b| b.is_ascii_hexdigit());
    let body = if is_prefixed_hash {
        json!({ "artifact_hash": lower })
    } else if is_bare_hash {
        json!({ "artifact_hash": format!("sha256:{}", lower) })
    } else {
        json!({ "entry_id": target })
    };

    let client = build_http_client(15, false)?;
    let body_json = serde_json::to_string(&body).map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("{}/v1/verify", endpoint.trim_end_matches('/')))
        .header("Content-Type", "application/json")
        .body(body_json)
        .send()
        .map_err(|e| format!("POST /v1/verify failed: {}", e))?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    let val: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    if !status.is_success() {
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("request failed");
        return Err(format!("POST /v1/verify failed ({}): {}", status.as_u16(), err));
    }
    Ok(val)
}

pub fn settle_remote(endpoint: &str, action: &str, force: bool) -> Result<Value, String> {
    let body = if action == "restamp" {
        json!({ "action": action, "force": force })
    } else {
        json!({ "action": action })
    };
    let client = build_http_client(15, false)?;
    let body_json = serde_json::to_string(&body).map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("{}/v1/batches/settle", endpoint.trim_end_matches('/')))
        .header("Content-Type", "application/json")
        .body(body_json)
        .send()
        .map_err(|e| format!("POST /v1/batches/settle failed: {}", e))?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    let val: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    if !status.is_success() {
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("request failed");
        return Err(format!(
            "POST /v1/batches/settle failed ({}): {}",
            status.as_u16(),
            err
        ));
    }
    Ok(val)
}

pub fn status_info(project_root: &Path, endpoint: &str, offline: bool) -> Result<StatusInfo, String> {
    let oake_home = get_oake_home()?;
    let key_path = oake_home.join("id_ed25519.json");
    let config_path = oake_home.join("config.yaml");
    let pubkey = if key_path.is_file() {
        fs::read_to_string(&key_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StoredIdentityFile>(&raw).ok())
            .map(|k| k.pubkey)
    } else {
        None
    };

    let index_path = project_root.join(".oake").join("index.jsonl");
    let rows = read_local_index(&index_path)?;

    let (remote_status, remote_error) = if offline {
        (None, None)
    } else {
        match build_http_client(3, false) {
            Ok(client) => match client
                .get(format!("{}/v1/status", endpoint.trim_end_matches('/')))
                .send()
            {
                Ok(resp) if resp.status().is_success() => {
                    let text = resp.text().unwrap_or_default();
                    match serde_json::from_str::<Value>(&text) {
                        Ok(v) => (Some(v), None),
                        Err(e) => (None, Some(e.to_string())),
                    }
                }
                Ok(resp) => (None, Some(format!("HTTP {}", resp.status()))),
                Err(e) => (None, Some(e.to_string())),
            },
            Err(e) => (None, Some(e)),
        }
    };

    Ok(StatusInfo {
        oake_home: clean_path_string(&oake_home),
        pubkey,
        config_path: if config_path.is_file() {
            Some(clean_path_string(&config_path))
        } else {
            None
        },
        local_repo_dir: clean_path_string(&project_root.join(".oake")),
        local_entry_count: rows.len(),
        endpoint: endpoint.to_string(),
        remote_status,
        remote_error,
    })
}
