//! OAKe Command-Line Interface — thin frontend over `oake-core`.
//!
//! All cryptography, canonicalization, chain hashing, RFC 3161 timestamping,
//! OpenTimestamps batching/upgrading, snapshots, replays, and key succession
//! live in `oake-core`.

use oake_core::cli_ops::{self, CaptureOptions, CaptureOutcome};
use oake_core::snapshot;
use oake_core::succession::{self, RotateKeyOptions};
use oake_core::{one_line, verify_bundle_with_options};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const OAKE_PROTOCOL_VERSION: &str = "OAKe-v0.1";

#[derive(Debug, Default)]
struct ParsedArgs {
    positionals: Vec<String>,
    flags: HashMap<String, FlagVal>,
}

#[derive(Debug, Clone)]
enum FlagVal {
    Bool(bool),
    Str(String),
}

impl ParsedArgs {
    fn has(&self, key: &str) -> bool {
        match self.flags.get(key) {
            Some(FlagVal::Bool(b)) => *b,
            Some(FlagVal::Str(_)) => true,
            None => false,
        }
    }

    fn str(&self, key: &str) -> Option<&str> {
        match self.flags.get(key) {
            Some(FlagVal::Str(s)) => Some(s.as_str()),
            _ => None,
        }
    }
}

const VALUE_FLAGS: &[&str] = &[
    "canon",
    "source",
    "repo",
    "commit",
    "dir",
    "endpoint",
    "file",
    "ca-file",
    "to",
    "from",
    "note",
    "o",
    "output",
];

fn parse_args(tokens: &[String]) -> ParsedArgs {
    let mut parsed = ParsedArgs::default();
    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        if tok == "--" {
            parsed.positionals.extend_from_slice(&tokens[i + 1..]);
            break;
        }
        if let Some(rest) = tok.strip_prefix("--") {
            if let Some(eq) = rest.find('=') {
                let k = rest[..eq].to_string();
                let v = rest[eq + 1..].to_string();
                parsed.flags.insert(k, FlagVal::Str(v));
            } else if VALUE_FLAGS.contains(&rest) {
                if let Some(next) = tokens.get(i + 1) {
                    if !next.starts_with('-') {
                        parsed
                            .flags
                            .insert(rest.to_string(), FlagVal::Str(next.clone()));
                        i += 2;
                        continue;
                    }
                }
                parsed.flags.insert(rest.to_string(), FlagVal::Bool(true));
            } else {
                parsed.flags.insert(rest.to_string(), FlagVal::Bool(true));
            }
        } else if tok == "-h" {
            parsed.flags.insert("help".to_string(), FlagVal::Bool(true));
        } else if tok == "-o" {
            if let Some(next) = tokens.get(i + 1) {
                parsed
                    .flags
                    .insert("o".to_string(), FlagVal::Str(next.clone()));
                i += 2;
                continue;
            }
            parsed.flags.insert("o".to_string(), FlagVal::Bool(true));
        } else if let Some(val) = tok.strip_prefix("-o=") {
            parsed
                .flags
                .insert("o".to_string(), FlagVal::Str(val.to_string()));
        } else {
            parsed.positionals.push(tok.clone());
        }
        i += 1;
    }
    parsed
}

fn print_usage() {
    println!(
        "OAKe Local-First Provenance CLI ({OAKE_PROTOCOL_VERSION})

Usage:
  oake init [--force]
  oake keygen [--force]
  oake hash <file> [--canon raw-bytes/v1|text-normalized/v1|ipynb-cells/v1]
  oake capture <file_or_dir> [--canon ...] [--source cli|git-hook|jupyter|overleaf|editor|manual]
                             [--repo <name>] [--commit <sha>] [--plain-paths] [--dir <project_dir>]
                             [--offline] [--publish] [--remote-only] [--endpoint <url>] [--dry-run]
  oake log [--dir <project_dir>]
  oake push [bundle_or_dir] [--endpoint <url>] [--dir <project_dir>]
  oake upgrade [bundle_or_dir] [--dir <project_dir>]
  oake proof <entry_id> [-o <path.oake.zip>] [--endpoint <url>]
  oake verify <bundle.zip | sha256_or_entry_id> [--file <original_artifact>] [--canon ...] [--offline] [--online] [--endpoint <url>] [--json]
                  [--ca-file <roots.pem>]   trust these timestamp roots instead of the built-in ones
  oake rotate-key --to <folder of the new key> [--offline] [--publish] [--endpoint <url>]
  oake settle [--poll] [--simulate] [--restamp] [--force] [--endpoint <url>]
  oake status [--dir <project_dir>] [--endpoint <url>] [--offline]
  oake install --git [--dir <repo_dir>]

Workspace snapshots & replays (shared with OAKe Desktop):
  oake snapshot [dir]
  oake snapshots [dir]
  oake anchor [dir] [--offline]
  oake restore <snapshot_id> --to <destination> [--dir <workspace>]
  oake sync [dir] [--offline]
  oake replay export <out.oake-replay> [--dir <workspace>] [--from <id>] [--to <id>]
  oake replay verify <file.oake-replay>"
    );
}

fn resolve_dir(explicit: Option<&str>, cwd: &Path) -> PathBuf {
    match explicit {
        Some(d) => {
            let p = PathBuf::from(d);
            if p.is_absolute() {
                p
            } else {
                cwd.join(p)
            }
        }
        None => cwd.to_path_buf(),
    }
}

fn cmd_init(args: &ParsedArgs) -> Result<i32, String> {
    let res = cli_ops::init_identity(args.has("force"))?;
    println!("Initialized OAKe identity:");
    println!("  Public key : {}", res.pubkey);
    println!("  Key file   : {} (0600)", res.key_path);
    println!("  Config file: {}", res.config_path);
    if let Some(old) = res.old_key_path {
        println!("  Old key    : {}", old);
        println!("Proofs you already made stay valid under the old key. To link the two keys, copy the old key into");
        println!("a folder of its own as id_ed25519.json, then run: OAKE_HOME=<that folder> oake rotate-key --to <folder of the new key>");
    }
    Ok(0)
}

fn cmd_hash(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let Some(file) = args.positionals.first() else {
        return Err(
            "Usage: oake hash <file> [--canon raw-bytes/v1|text-normalized/v1|ipynb-cells/v1]"
                .to_string(),
        );
    };
    let path = resolve_dir(Some(file), cwd);
    let res = cli_ops::hash_file(&path, args.str("canon"))?;
    println!("{}", res.artifact_hash);
    Ok(0)
}

fn cmd_capture(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let target_str = match args.positionals.first() {
        Some(t) => t.as_str(),
        None if args.has("commit") => ".",
        None => return Err("Usage: oake capture <file_or_dir> [options]".to_string()),
    };
    let commit = match args.str("commit").map(str::trim) {
        Some(rev) if !rev.is_empty() => Some(rev.to_string()),
        _ if args.has("commit") => {
            return Err("--commit needs a commit, for example: oake capture --commit HEAD".to_string())
        }
        _ => None,
    };
    let target = resolve_dir(Some(target_str), cwd);
    let opts = CaptureOptions {
        target,
        commit,
        canon_override: args.str("canon").map(String::from),
        capture_source: args.str("source").unwrap_or("cli").to_string(),
        repo_name: args.str("repo").map(String::from),
        plain_paths: args.has("plain-paths"),
        project_dir: args.str("dir").map(|d| resolve_dir(Some(d), cwd)),
        cwd: cwd.to_path_buf(),
        offline: args.has("offline"),
        publish: args.has("publish"),
        remote_only: args.has("remote-only"),
        dry_run: args.has("dry-run"),
        endpoint: args.str("endpoint").map(String::from),
        note: args.str("note").map(String::from),
    };

    match cli_ops::capture_target(opts)? {
        CaptureOutcome::Empty => {
            println!("No eligible files found to capture.");
        }
        CaptureOutcome::DryRun {
            payloads,
            empty_files,
            warnings,
        } => {
            for w in warnings {
                eprintln!("Warning: {}", w);
            }
            for name in empty_files {
                eprintln!(
                    "Warning: {} is empty. Its proof shows nothing about your work.",
                    one_line(&name)
                );
            }
            let out = if payloads.len() == 1 {
                serde_json::to_string_pretty(&payloads[0]).map_err(|e| e.to_string())?
            } else {
                serde_json::to_string_pretty(&payloads).map_err(|e| e.to_string())?
            };
            println!("{}", out);
        }
        CaptureOutcome::RemoteOnly { items, empty_files, warnings } => {
            for w in warnings {
                eprintln!("Warning: {}", w);
            }
            for name in empty_files {
                eprintln!(
                    "Warning: {} is empty. Its proof shows nothing about your work.",
                    one_line(&name)
                );
            }
            for item in items {
                println!(
                    "Captured {} -> entry_id={} ots={} batch={}",
                    item.artifact_hash,
                    item.entry_id,
                    item.ots_status.as_deref().unwrap_or("unknown"),
                    item.batch_id.as_deref().unwrap_or("unknown")
                );
            }
        }
        CaptureOutcome::Local {
            items,
            empty_files,
            warnings,
            ots_rate_limited_secs,
            publish_error,
        } => {
            for name in empty_files {
                eprintln!(
                    "Warning: {} is empty. Its proof shows nothing about your work.",
                    one_line(&name)
                );
            }
            if let Some(secs) = ots_rate_limited_secs {
                println!(
                    "OTS calendar cooldown active ({}s remaining) — storing provisional .ots locally.",
                    secs
                );
            }
            for w in warnings {
                eprintln!("Warning: {}", w);
            }
            for item in items {
                let pub_suffix = match item.published_to {
                    Some(ref ep) => format!(" published={}", ep),
                    None => String::new(),
                };
                println!(
                    "Captured {} -> entry_id={} seq=#{} tsas={} ots={} bundle={}{}",
                    item.artifact_hash,
                    item.entry_id,
                    item.sequence,
                    item.tsa_count,
                    item.ots_status,
                    item.bundle_path,
                    pub_suffix
                );
            }
            if let Some(err) = publish_error {
                eprintln!("oake error: {}", one_line(&err));
                return Ok(1);
            }
        }
    }
    Ok(0)
}

fn cmd_log(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let project_root = resolve_dir(args.str("dir"), cwd);
    let res = cli_ops::read_repo_log(&project_root)?;
    if res.entries.is_empty() {
        println!(
            "No local OAKe provenance entries in {}",
            project_root.join(".oake").display()
        );
        return Ok(0);
    }
    println!(
        "OAKe Local Provenance Log ({}/.oake/index.jsonl):",
        one_line(&res.project_root)
    );
    // The log can come with a folder from someone else.
    for row in &res.entries {
        let published = one_line(row.published_to.as_deref().unwrap_or("local-only"));
        println!(
            "  #{}  {}  {}  ots={}  tsas={}  published_to={}",
            row.sequence,
            one_line(&row.entry_id),
            one_line(&row.artifact_hash),
            one_line(&row.ots_status),
            row.tsa_count,
            published
        );
    }
    println!(
        "Chain integrity: {} ({} entries)",
        if res.chain_valid { "VALID" } else { "BROKEN" },
        res.entries.len()
    );
    Ok(0)
}

fn cmd_push(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let target = args.positionals.first().map(PathBuf::from);
    let project_dir = args.str("dir").map(PathBuf::from);
    let endpoint = cli_ops::resolve_endpoint(args.str("endpoint"));
    let summary = cli_ops::push_target(
        target.as_deref(),
        project_dir.as_deref(),
        cwd,
        &endpoint,
    )?;
    if summary.total_bundles == 0 {
        println!("No local .oake.zip proof bundles found to push.");
        return Ok(0);
    }
    for item in &summary.results {
        if let Some(ref err) = item.error {
            eprintln!("Failed to push {}: {}", one_line(&item.entry_id), one_line(err));
        } else {
            println!(
                "Pushed {} -> {}/v1/witness (witnessed={}, deduplicated={})",
                one_line(&item.entry_id), summary.endpoint, item.witnessed, item.deduplicated
            );
        }
    }
    if summary.pushed_count == 0 && summary.failed_count == 0 {
        println!(
            "All local proof bundles are already published to {}.",
            summary.endpoint
        );
    }
    Ok(if summary.failed_count > 0 { 1 } else { 0 })
}

fn cmd_upgrade(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let target = args.positionals.first().map(PathBuf::from);
    let project_dir = args.str("dir").map(PathBuf::from);
    let res = cli_ops::upgrade_target(target.as_deref(), project_dir.as_deref(), cwd)?;
    for msg in res.messages {
        println!("{}", one_line(&msg));
    }
    for failure in &res.failures {
        eprintln!("{}", one_line(failure));
    }
    Ok(if res.failures.is_empty() { 0 } else { 1 })
}

fn cmd_proof(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let Some(entry_id) = args.positionals.first() else {
        return Err(
            "Usage: oake proof <entry_id> [-o <path.oake.zip>] [--endpoint <url>]".to_string(),
        );
    };
    let out = args.str("o").or_else(|| args.str("output")).map(PathBuf::from);
    let dir = args.str("dir").map(PathBuf::from);
    let endpoint = cli_ops::resolve_endpoint(args.str("endpoint"));
    let res = cli_ops::fetch_or_copy_proof(
        entry_id,
        out.as_deref(),
        dir.as_deref(),
        cwd,
        &endpoint,
    )?;
    if res.from_local {
        println!(
            "Copied local proof bundle ({} bytes) to {}",
            res.byte_len, res.out_path
        );
    } else {
        println!(
            "Saved proof bundle ({} bytes) to {}",
            res.byte_len, res.out_path
        );
    }
    Ok(0)
}

fn cmd_rotate_key(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let Some(to) = args.str("to") else {
        return Err(
            "Usage: oake rotate-key --to <folder of the new key> [--offline] [--publish] [--endpoint <url>]\nMake the new key first with: OAKE_HOME=<folder> oake init".to_string(),
        );
    };
    let successor_home = resolve_dir(Some(to), cwd);
    let res = succession::rotate_key(RotateKeyOptions {
        successor_home,
        offline: args.has("offline"),
        publish: args.has("publish"),
        endpoint: args.str("endpoint").map(String::from),
    })?;
    for w in &res.warnings {
        eprintln!("Warning: {}", w);
    }
    println!(
        "Key handover recorded: {} -> {}",
        res.from_pubkey, res.to_pubkey
    );
    println!("  saved       : {}", res.bundle_path);
    println!(
        "  timestamps  : {} RFC 3161, ots={}",
        res.tsa_count, res.ots_status
    );
    if let Some(ref ep) = res.published_to {
        println!("  published   : {}", ep);
    }
    Ok(0)
}

fn print_succession_verify(res: &succession::SuccessionVerifyResult, json_mode: bool) -> Result<i32, String> {
    if json_mode {
        let out = json!({
            "type": res.kind,
            "bundle": res.bundle,
            "entry_id": res.entry_id,
            "from_pubkey": res.from_pubkey,
            "to_pubkey": res.to_pubkey,
            "claimed_ts": res.claimed_ts,
            "verified_time": res.verified_time,
            "time_ok": res.time_ok,
            "time_note": res.time_note,
            "handover_signature_valid": res.handover_signature_valid,
            "acceptance_signature_valid": res.acceptance_signature_valid,
            "ots": if res.ots_present {
                json!({
                    "valid_header": res.ots_valid_header,
                    "digest_matches": res.ots_digest_matches,
                    "well_formed": res.ots_well_formed,
                    "too_long": res.ots_too_long,
                })
            } else {
                Value::Null
            },
            "rfc3161": {
                "verified_count": res.tsa_verified_count,
                "failed": res.tsa_failed,
                "timestamps": res.tsa_timestamps,
            },
            "verdict": res.verdict,
            "exit_code": res.exit_code,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?
        );
        return Ok(res.exit_code);
    }

    let row = |label: &str, value: &str| {
        println!("  {:<19} : {}", label, value);
    };
    println!("Key handover bundle ({}):", one_line(&res.bundle));
    row("from", &one_line(res.from_pubkey.as_deref().unwrap_or("")));
    row("to", &one_line(res.to_pubkey.as_deref().unwrap_or("")));
    let vt = match res.verified_time {
        Some(ref t) => format!("{} (from the timestamp)", t),
        None => "none verified".to_string(),
    };
    row("verified time", &vt);
    row(
        "claimed time",
        &format!(
            "{} (written by the signer)",
            one_line(res.claimed_ts.as_deref().unwrap_or(""))
        ),
    );
    row("time check", &res.time_note);
    row(
        "handover signature",
        if res.handover_signature_valid {
            "VALID (old key)"
        } else {
            "INVALID"
        },
    );
    row(
        "acceptance signature",
        if res.acceptance_signature_valid {
            "VALID (new key)"
        } else {
            "INVALID"
        },
    );
    let ots_str = if !res.ots_present {
        "MISSING".to_string()
    } else if res.ots_valid_header {
        format!(
            "header OK, digest {}",
            if !res.ots_digest_matches {
                "MISMATCH"
            } else if res.ots_too_long {
                "OK, too long to check"
            } else if !res.ots_well_formed {
                "OK, contents DAMAGED"
            } else {
                "OK"
            }
        )
    } else {
        "INVALID OTS header".to_string()
    };
    row("proof.ots", &ots_str);
    let ts_str = if res.tsa_failed.is_empty() {
        format!("{} verified", res.tsa_verified_count)
    } else {
        format!(
            "{} verified, {} failed",
            res.tsa_verified_count,
            res.tsa_failed.len()
        )
    };
    row("timestamps", &ts_str);
    row("verdict", &res.verdict);
    Ok(res.exit_code)
}

fn cmd_verify(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let Some(target) = args.positionals.first() else {
        return Err(
            "Usage: oake verify <bundle.zip | sha256_or_entry_id> [--file <original_artifact>] [--canon ...] [--offline] [--online]".to_string(),
        );
    };

    let endpoint = cli_ops::resolve_endpoint(args.str("endpoint"));
    let offline = args.has("offline");
    let online = args.has("online");
    let json_mode = args.has("json");
    let file_flag = args.str("file").map(|f| resolve_dir(Some(f), cwd));
    let canon_flag = args.str("canon");
    let ca_file = args.str("ca-file").map(|f| resolve_dir(Some(f), cwd));

    let candidate_path = resolve_dir(Some(target), cwd);
    let mut bundle_path = candidate_path.clone();
    let mut is_zip_file = target.ends_with(".zip") || candidate_path.is_file();
    if !is_zip_file && !online {
        let project_root = resolve_dir(args.str("dir"), cwd);
        let local_candidate = project_root
            .join(".oake")
            .join("proofs")
            .join(format!("{}.oake.zip", target));
        if local_candidate.is_file() {
            bundle_path = local_candidate;
            is_zip_file = true;
        }
    }

    if is_zip_file {
        if cli_ops::is_succession_bundle(&bundle_path)? {
            let res = succession::verify_succession_bundle(&bundle_path, ca_file.as_deref())?;
            return print_succession_verify(&res, json_mode);
        }

        let res = verify_bundle_with_options(
            &bundle_path,
            file_flag.as_deref(),
            canon_flag,
            ca_file.as_deref(),
        )?;

        let mut remote_result: Option<Value> = None;
        let mut remote_failed = false;
        if online && !offline {
            let hash_q = if res.file_checked {
                Some(res.artifact_hash.as_str())
            } else {
                None
            };
            let remote = cli_ops::verify_remote_bundle(&endpoint, &bundle_path, hash_q)?;
            if let Some(v) = remote.get("verdict").and_then(|v| v.as_str()) {
                if v == "failed" {
                    remote_failed = true;
                }
            } else if !remote.get("valid").and_then(|v| v.as_bool()).unwrap_or(false) {
                remote_failed = true;
            }
            remote_result = Some(remote);
        }

        let cms_failures: Vec<String> = res
            .tsa_tokens
            .iter()
            .filter(|t| t.openssl_verified == Some(false) || (t.der_valid && !t.digest_matches))
            .map(|t| format!("{}: {}", t.filename, t.detail))
            .collect();

        let verdict_upper = if remote_failed || res.verdict == "failed" {
            "FAILED"
        } else if res.verdict == "verified" {
            "VERIFIED"
        } else {
            "INCOMPLETE"
        };
        let why = match verdict_upper {
            "FAILED" => "a check did not pass".to_string(),
            "VERIFIED" => format!(
                "signature and timestamp token checked{}; Bitcoin is not checked here (use `ots verify`)",
                if res.key_bound {
                    ""
                } else {
                    "; the timestamp covers the file only"
                }
            ),
            _ => {
                if !res.signature_signed {
                    "the proof is not signed".to_string()
                } else {
                    "no timestamp token could be verified, so this does not show when the file existed".to_string()
                }
            }
        };
        let exit_code = match verdict_upper {
            "VERIFIED" => 0,
            "INCOMPLETE" => 2,
            _ => 1,
        };

        if json_mode {
            let timestamps: Vec<Value> = res
                .tsa_tokens
                .iter()
                .filter(|t| t.openssl_verified == Some(true))
                .filter_map(|t| {
                    let time = t.gen_time.as_deref()?;
                    let token = Path::new(&t.filename)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| t.filename.clone());
                    Some(json!({ "token": token, "time": time }))
                })
                .collect();
            let ots_status_label = if res.ots_btc_block.is_some() {
                "upgraded"
            } else if res.ots_pending_uri.is_some() {
                if res.ots_status == "provisional" {
                    "provisional"
                } else {
                    "pending"
                }
            } else {
                "none"
            };
            let out = json!({
                "bundle": res.bundle_path,
                "entry_id": res.entry_id,
                "artifact_hash": res.artifact_hash,
                "canonicalization": res.canonicalization,
                "user_pubkey": res.user_pubkey,
                "client_ts": res.client_ts,
                "stamp": res.stamp,
                "key_binding": res.key_bound,
                "chain_order": res.chain_bound,
                "signature": { "signed": res.signature_signed, "valid": res.signature_valid },
                "file_match": res.file_matches,
                "ots": {
                    "present": res.ots_present,
                    "valid_header": res.ots_header_valid,
                    "digest_matches": res.ots_digest_matches,
                    "well_formed": res.ots_well_formed,
                    "too_long": res.ots_too_long,
                    "steps": res.ots_steps,
                    "status": ots_status_label,
                    "btc_block": res.ots_btc_block,
                    "calendar_uri": res.ots_pending_uri,
                },
                "rfc3161": {
                    "openssl_available": res.openssl_available,
                    "total_tokens": res.tsa_tokens.len(),
                    "cms_tokens": res.cms_token_count,
                    "verified_count": res.verified_token_count,
                    "failed": cms_failures,
                    "timestamps": timestamps,
                },
                "verify_md": res.verify_md_present,
                "remote": remote_result,
                "verdict": verdict_upper,
                "reason": why,
                "exit_code": exit_code,
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?
            );
            return Ok(exit_code);
        }

        println!("Local bundle inspection ({}):", one_line(&res.bundle_path));
        println!("  entry_id      : {}", one_line(&res.entry_id));
        println!(
            "  artifact_hash : {} ({})",
            one_line(&res.artifact_hash),
            one_line(&res.canonicalization)
        );
        println!(
            "  signature     : {}",
            if res.signature_signed {
                if res.signature_valid {
                    "VALID (Ed25519)"
                } else {
                    "INVALID"
                }
            } else {
                "anonymous"
            }
        );
        if let Some(matched) = res.file_matches {
            println!(
                "  local --file  : {}",
                if matched { "MATCHES" } else { "MISMATCH" }
            );
        }
        if res.canonicalization == "ipynb-cells/v1" {
            println!(
                "  note          : only cell types and text are fingerprinted; outputs are not covered"
            );
        }
        println!(
            "  key binding   : {}",
            if res.key_bound {
                "timestamps cover the signing key and signature"
            } else {
                "NONE (older proof: timestamps date the file only, not who had it)"
            }
        );
        if res.chain_bound {
            println!(
                "  chain order    : timestamps cover the sequence and previous entry"
            );
        }
        let ots_line = if !res.ots_present {
            "MISSING".to_string()
        } else if res.ots_header_valid {
            format!(
                "header OK, digest {}, steps={}",
                if !res.ots_digest_matches {
                    "MISMATCH"
                } else if res.ots_too_long {
                    "OK, too long to check"
                } else if !res.ots_well_formed {
                    "OK, contents DAMAGED"
                } else {
                    "OK"
                },
                res.ots_steps
            )
        } else {
            "INVALID OTS header".to_string()
        };
        println!("  proof.ots     : {}", ots_line);

        if let Some(block) = res.ots_btc_block {
            let root_prefix: String = res
                .ots_btc_root
                .as_deref()
                .unwrap_or("")
                .chars()
                .take(16)
                .collect();
            println!(
                "  ots_status    : upgraded (Bitcoin block #{}, root=sha256:{}... {})",
                block,
                root_prefix,
                if res.ots_root_matches_entry {
                    "OK"
                } else {
                    "MISMATCH"
                }
            );
        } else if let Some(ref uri) = res.ots_pending_uri {
            let status_label = if res.ots_status == "provisional" {
                "provisional"
            } else {
                "pending"
            };
            if uri.is_empty() {
                println!("  ots_status    : {} (calendar pending)", status_label);
            } else {
                println!(
                    "  ots_status    : {} (calendar {})",
                    status_label,
                    one_line(uri)
                );
            }
        }

        if res.openssl_available && res.cms_token_count > 0 {
            let roots_label = if ca_file.is_some() {
                "the roots in --ca-file"
            } else {
                "the built-in timestamp roots"
            };
            let problems = if cms_failures.is_empty() {
                String::new()
            } else {
                format!(" (FAILED: {})", one_line(&cms_failures.join("; ")))
            };
            println!(
                "  rfc3161/*.tsr : {}/{} VERIFIED with OpenSSL against {}{}",
                res.verified_token_count, res.cms_token_count, roots_label, problems
            );
        } else {
            let note = if res.cms_token_count > 0 {
                " (not checked: needs OpenSSL; the LibreSSL that macOS ships cannot do this)"
            } else {
                ""
            };
            println!(
                "  rfc3161/*.tsr : {} token(s){}",
                res.tsa_tokens.len(),
                note
            );
        }

        if verdict_upper != "FAILED" {
            for t in &res.tsa_tokens {
                if t.openssl_verified == Some(true) {
                    if let Some(ref gen_time) = t.gen_time {
                        let base = Path::new(&t.filename)
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_else(|| t.filename.clone());
                        println!("  timestamped   : {} ({})", gen_time, one_line(&base));
                    }
                }
            }
        }
        println!(
            "  VERIFY.md     : {}",
            if res.verify_md_present {
                "present"
            } else {
                "missing"
            }
        );

        if let Some(ref remote) = remote_result {
            println!(
                "Server verification: {} — {}",
                one_line(remote.get("verdict").and_then(|v| v.as_str()).unwrap_or("unknown")),
                one_line(remote.get("conclusion").and_then(|v| v.as_str()).unwrap_or(""))
            );
        }
        println!("  verdict       : {} ({})", verdict_upper, why);
        return Ok(exit_code);
    }

    if offline {
        return Err("--offline requires a local .oake.zip bundle file".to_string());
    }

    let data = cli_ops::verify_remote_lookup(&endpoint, target)?;
    if let (Some(orig), Some(expected_hash)) = (
        file_flag.as_deref(),
        data.get("artifact_hash").and_then(|v| v.as_str()),
    ) {
        let canon = canon_flag.or_else(|| data.get("canonicalization").and_then(|v| v.as_str()));
        let hashed = cli_ops::hash_file(orig, canon)?;
        if !hashed.artifact_hash.eq_ignore_ascii_case(expected_hash) {
            eprintln!(
                "Local file hash mismatch: got {}, expected {}",
                hashed.artifact_hash, expected_hash
            );
            return Ok(1);
        }
    }

    println!(
        "{}",
        serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?
    );
    if !data.get("valid").and_then(|v| v.as_bool()).unwrap_or(false) {
        let code = if data.get("verdict").and_then(|v| v.as_str()) == Some("incomplete") {
            2
        } else {
            1
        };
        return Ok(code);
    }
    Ok(0)
}

fn cmd_settle(args: &ParsedArgs) -> Result<i32, String> {
    let endpoint = cli_ops::resolve_endpoint(args.str("endpoint"));
    let modes = [args.has("restamp"), args.has("poll"), args.has("simulate")]
        .into_iter()
        .filter(|b| *b)
        .count();
    if modes > 1 {
        return Err("Use at most one of --poll, --simulate, or --restamp".to_string());
    }
    let action = if args.has("restamp") {
        "restamp"
    } else if args.has("poll") {
        "poll_live"
    } else if args.has("simulate") {
        "simulate_block"
    } else {
        "flush_live"
    };
    let data = cli_ops::settle_remote(&endpoint, action, args.has("force"))?;
    println!(
        "{}",
        serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?
    );
    Ok(0)
}

fn cmd_status(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let project_root = resolve_dir(args.str("dir"), cwd);
    let endpoint = cli_ops::resolve_endpoint(args.str("endpoint"));
    let info = cli_ops::status_info(&project_root, &endpoint, args.has("offline"))?;

    println!("OAKe Local Identity:");
    println!("  OAKE_HOME : {}", info.oake_home);
    match info.pubkey {
        Some(ref pk) => println!("  Pubkey    : {}", pk),
        None => println!("  Pubkey    : (not initialized — run 'oake init')"),
    }
    println!(
        "  Config    : {}",
        info.config_path.as_deref().unwrap_or("(not created)")
    );
    println!(
        "  Local Repo: {} ({} entries)",
        info.local_repo_dir, info.local_entry_count
    );
    println!("  Endpoint  : {}", info.endpoint);

    if let Some(status) = info.remote_status {
        println!(
            "Witness Server Status ({}, {}):",
            status
                .get("calendar_node")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown"),
            status
                .get("protocol")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
        );
        println!(
            "  Ledger     : total={}, upgraded={}, provisional={}, chain_valid={}",
            status.pointer("/ledger/total_entries").unwrap_or(&Value::Null),
            status
                .pointer("/ledger/upgraded_entries")
                .unwrap_or(&Value::Null),
            status
                .pointer("/ledger/provisional_entries")
                .unwrap_or(&Value::Null),
            status.pointer("/ledger/chain_valid").unwrap_or(&Value::Null),
        );
        println!(
            "  Aggregator : batch={}, pending_k={}, settled={}",
            status
                .pointer("/aggregator/active_batch_id")
                .unwrap_or(&Value::Null),
            status
                .pointer("/aggregator/pending_leaves_k")
                .unwrap_or(&Value::Null),
            status
                .pointer("/aggregator/settled_batches_count")
                .unwrap_or(&Value::Null),
        );
    } else if let Some(err) = info.remote_error {
        println!("Witness Status: unreachable ({})", err);
    }
    Ok(0)
}

const HOOK_CAPTURE: &str = "capture --source git-hook --commit";
const HOOK_EXE_PREFIX: &str = "  OAKE_BIN=\"";

/// A hook without the line that says where OAKe was when it was installed, so OAKe
/// recognises its own hook after it has moved.
fn without_exe_line(hook: &str) -> Vec<&str> {
    hook.lines().filter(|l| !l.starts_with(HOOK_EXE_PREFIX)).collect()
}

fn cmd_install(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    if !args.has("git") {
        return Err("Usage: oake install --git [--dir <repo_dir>]".to_string());
    }
    let repo_dir = resolve_dir(args.str("dir"), cwd);
    let git_dir = repo_dir.join(".git");
    if !git_dir.is_dir() {
        return Err(format!(
            "Not a git repository (missing .git directory): {}",
            repo_dir.display()
        ));
    }
    let hooks_dir = git_dir.join("hooks");
    fs::create_dir_all(&hooks_dir)
        .map_err(|e| format!("Failed to create {}: {}", hooks_dir.display(), e))?;
    let hook_path = hooks_dir.join("post-commit");
    let exe_path = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "oake".to_string());

    let commands = format!(
        "OAKE_BIN=\"oake\"\n\
if ! command -v oake >/dev/null 2>&1; then\n\
{HOOK_EXE_PREFIX}{exe_path}\"\n\
fi\n\
(\"$OAKE_BIN\" {HOOK_CAPTURE} \"$(git rev-parse HEAD)\" \\\n\
             --repo \"$(basename \"$(git rev-parse --show-toplevel)\")\" >/dev/null 2>&1 &)\n"
    );
    let hook_content = format!(
        "#!/usr/bin/env bash\n\
# OAKe post-commit hook (installed by: oake install --git)\n\
# Hash tracked files at this commit locally; anchor standalone.\n\
{commands}"
    );

    // Another tool's hook, or one the user changed, is never overwritten.
    if fs::symlink_metadata(&hook_path).is_ok() {
        let existing = fs::read(&hook_path).unwrap_or_default();
        let existing = String::from_utf8_lossy(&existing);
        if without_exe_line(&existing) != without_exe_line(&hook_content) {
            if existing.contains(HOOK_CAPTURE) {
                println!(
                    "The post-commit hook already runs OAKe and has other changes, so it was left as it is: {}",
                    hook_path.display()
                );
                return Ok(0);
            }
            return Err(format!(
                "There is already a post-commit hook, so nothing was changed: {}\n\
If it is a shell script, add these lines to it, before any `exit` or `exec`:\n\n{}",
                hook_path.display(),
                commands
            ));
        }
    }

    fs::write(&hook_path, hook_content)
        .map_err(|e| format!("Failed to write {}: {}", hook_path.display(), e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("Failed to chmod {}: {}", hook_path.display(), e))?;
    }
    println!(
        "Installed non-blocking OAKe post-commit hook at {}",
        hook_path.display()
    );
    // The hook runs unseen, so say now if it can't work here.
    if let Err(e) = cli_ops::check_commit_access(&repo_dir) {
        eprintln!("Warning: the hook can't capture commits in this repository. {}", one_line(&e));
    }
    Ok(0)
}

// ============================================================================
// Workspace snapshot & replay commands (shared with OAKe Desktop via oake-core)
// ============================================================================

fn cmd_snapshot(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let dir = resolve_dir(args.positionals.first().map(String::as_str).or_else(|| args.str("dir")), cwd);
    let res = snapshot::snapshot_workspace(dir.to_string_lossy().to_string())?;
    for path in &res.unreadable {
        eprintln!("Warning: {} couldn't be read, so this version doesn't include it.", one_line(path));
    }
    if args.has("json") {
        println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
    } else if let Some(snap) = res.snapshot {
        if res.created {
            println!(
                "Snapshot {} (#{}): {} files (+{} ~{} -{})",
                snap.id, snap.sequence, snap.file_count, snap.added, snap.modified, snap.removed
            );
        } else {
            println!("No changes since snapshot {} (#{}).", snap.id, snap.sequence);
        }
    } else {
        println!("No files to snapshot.");
    }
    Ok(0)
}

fn cmd_snapshots(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let dir = resolve_dir(args.positionals.first().map(String::as_str).or_else(|| args.str("dir")), cwd);
    let list = snapshot::list_snapshots(dir.to_string_lossy().to_string())?;
    if args.has("json") {
        println!("{}", serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?);
    } else if list.is_empty() {
        println!("No snapshots in {}.", dir.display());
    } else {
        for s in list {
            println!(
                "  #{}  {}  {}  files={}  proof={}",
                s.sequence, s.id, s.taken_at, s.file_count, s.proof.state
            );
        }
    }
    Ok(0)
}

fn cmd_anchor(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let dir = resolve_dir(args.positionals.first().map(String::as_str).or_else(|| args.str("dir")), cwd);
    let res = snapshot::anchor_workspace(dir.to_string_lossy().to_string(), args.has("offline"))?;
    if args.has("json") {
        println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
    } else if res.anchored {
        println!(
            "Anchored snapshot {} -> entry_id={} tsas={} ots={}",
            res.snapshot_id.as_deref().unwrap_or("none"),
            res.entry_id.as_deref().unwrap_or("none"),
            res.tsas.len(),
            res.ots_status
        );
    } else {
        println!(
            "Workspace unchanged; snapshot {} already anchored.",
            res.snapshot_id.as_deref().unwrap_or("none")
        );
    }
    Ok(0)
}

fn cmd_restore(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let Some(snapshot_id) = args.positionals.first() else {
        return Err("Usage: oake restore <snapshot_id> --to <destination> [--dir <workspace>]".to_string());
    };
    let Some(dest) = args.str("to") else {
        return Err("Missing --to <destination> for oake restore".to_string());
    };
    let dir = resolve_dir(args.str("dir"), cwd);
    let dest_path = resolve_dir(Some(dest), cwd);
    let res = snapshot::restore_snapshot(
        dir.to_string_lossy().to_string(),
        snapshot_id.clone(),
        dest_path.to_string_lossy().to_string(),
    )?;
    if args.has("json") {
        println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
    } else {
        println!(
            "Restored snapshot {} ({} files) to {}",
            snapshot_id, res.files_restored, res.destination
        );
    }
    Ok(0)
}

fn cmd_sync(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let dir = resolve_dir(args.positionals.first().map(String::as_str).or_else(|| args.str("dir")), cwd);
    let res = snapshot::sync_proofs(dir.to_string_lossy().to_string(), args.has("offline"))?;
    if args.has("json") {
        println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
    } else {
        println!(
            "Synced {}: published={}, unpublished={}, ots_submitted={}, provisional={}",
            dir.display(),
            res.published,
            res.unpublished,
            res.ots_submitted,
            res.provisional
        );
        if let Some(ref problem) = res.problem {
            eprintln!("Ledger problem ({}): {}", problem.kind, problem.message);
        }
    }
    Ok(0)
}

fn cmd_replay(args: &ParsedArgs, cwd: &Path) -> Result<i32, String> {
    let sub = args.positionals.first().map(String::as_str).unwrap_or("");
    match sub {
        "export" => {
            let Some(out) = args.positionals.get(1) else {
                return Err(
                    "Usage: oake replay export <out.oake-replay> [--dir <workspace>] [--from <id>] [--to <id>]".to_string(),
                );
            };
            let dir = resolve_dir(args.str("dir"), cwd);
            let out_path = resolve_dir(Some(out), cwd);
            let res = snapshot::export_replay(
                dir.to_string_lossy().to_string(),
                args.str("from").map(String::from),
                args.str("to").map(String::from),
                out_path.to_string_lossy().to_string(),
            )?;
            if args.has("json") {
                println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
            } else {
                println!(
                    "Exported {} snapshot(s) ({} bytes) to {}",
                    res.snapshots, res.bytes, res.path
                );
            }
            Ok(0)
        }
        "verify" => {
            let Some(file) = args.positionals.get(1) else {
                return Err("Usage: oake replay verify <file.oake-replay> [--json]".to_string());
            };
            let replay_path = resolve_dir(Some(file), cwd);
            let res = snapshot::verify_replay(replay_path.to_string_lossy().to_string())?;
            if args.has("json") {
                println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
            } else {
                println!(
                    "Replay verification ({}): {}",
                    if res.ok { "OK" } else { "FAILED" },
                    res.summary
                );
            }
            Ok(if res.ok { 0 } else { 1 })
        }
        _ => Err(
            "Usage: oake replay <export|verify> ...".to_string(),
        ),
    }
}

// ============================================================================
// Internal JSON RPC bridge (used by desktop/dev-server.mjs so preview uses oake-core)
// ============================================================================

fn cmd_rpc(args: &ParsedArgs) -> Result<i32, String> {
    let Some(method) = args.positionals.first().map(String::as_str) else {
        return Err("Usage: oake rpc <command> (reads JSON args from stdin)".to_string());
    };
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| format!("Failed to read stdin: {}", e))?;
    let payload: Value = if input.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(&input).map_err(|e| format!("Invalid JSON input: {}", e))?
    };

    let req_str = |key: &str| -> Result<String, String> {
        payload
            .get(key)
            .and_then(|v| v.as_str())
            .map(String::from)
            .ok_or_else(|| format!("Missing string field '{}'", key))
    };
    let opt_str = |key: &str| -> Option<String> {
        payload
            .get(key)
            .and_then(|v| v.as_str())
            .map(String::from)
    };
    let opt_bool = |key: &str| -> bool {
        payload
            .get(key)
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    };

    let result: Value = match method {
        "get_identity" => serde_json::to_value(oake_core::get_identity()?).map_err(|e| e.to_string())?,
        "list_workspaces" => serde_json::to_value(oake_core::list_workspaces()?).map_err(|e| e.to_string())?,
        "add_workspace" => serde_json::to_value(oake_core::add_workspace(req_str("path")?)?).map_err(|e| e.to_string())?,
        "remove_workspace" => {
            oake_core::remove_workspace(req_str("path")?)?;
            json!({ "ok": true })
        }
        "scan_workspace" => serde_json::to_value(oake_core::scan_workspace(req_str("path")?)?).map_err(|e| e.to_string())?,
        "anchor_files" => {
            let workspace_path = req_str("workspace_path")?;
            let relative_paths: Vec<String> = payload
                .get("relative_paths")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let canon_override = opt_str("canon_override");
            let note = opt_str("note");
            let offline = opt_bool("offline");
            serde_json::to_value(oake_core::anchor_files(
                workspace_path,
                relative_paths,
                canon_override,
                note,
                offline,
            )?)
            .map_err(|e| e.to_string())?
        }
        "verify_bundle" => {
            let bundle_path = req_str("bundle_path")?;
            let original_file_path = opt_str("original_file_path");
            serde_json::to_value(oake_core::verify_bundle(bundle_path, original_file_path)?)
                .map_err(|e| e.to_string())?
        }
        "push_workspace" => {
            let workspace_path = req_str("workspace_path")?;
            let endpoint = req_str("endpoint")?;
            serde_json::to_value(oake_core::push_workspace(workspace_path, endpoint)?)
                .map_err(|e| e.to_string())?
        }
        "snapshot_workspace" => serde_json::to_value(snapshot::snapshot_workspace(req_str("path")?)?).map_err(|e| e.to_string())?,
        "list_snapshots" => serde_json::to_value(snapshot::list_snapshots(req_str("path")?)?).map_err(|e| e.to_string())?,
        "snapshot_changes" => serde_json::to_value(snapshot::snapshot_changes(req_str("path")?, req_str("snapshot_id")?)?).map_err(|e| e.to_string())?,
        "anchor_workspace" => serde_json::to_value(snapshot::anchor_workspace(req_str("path")?, opt_bool("offline"))?).map_err(|e| e.to_string())?,
        "restore_snapshot" => serde_json::to_value(snapshot::restore_snapshot(
            req_str("path")?,
            req_str("snapshot_id")?,
            req_str("destination")?,
        )?)
        .map_err(|e| e.to_string())?,
        "export_replay" => serde_json::to_value(snapshot::export_replay(
            req_str("path")?,
            opt_str("from_snapshot_id"),
            opt_str("to_snapshot_id"),
            req_str("destination_file")?,
        )?)
        .map_err(|e| e.to_string())?,
        "verify_replay" => serde_json::to_value(snapshot::verify_replay(req_str("replay_path")?)?).map_err(|e| e.to_string())?,
        "folder_settings" => serde_json::to_value(snapshot::folder_settings(req_str("path")?)?).map_err(|e| e.to_string())?,
        "set_folder_publish" => serde_json::to_value(snapshot::set_folder_publish(req_str("path")?, opt_bool("publish"))?).map_err(|e| e.to_string())?,
        "inspect_folder_proofs" => serde_json::to_value(snapshot::inspect_folder_proofs(req_str("path")?)?).map_err(|e| e.to_string())?,
        "sync_proofs" => serde_json::to_value(snapshot::sync_proofs(req_str("path")?, opt_bool("offline"))?).map_err(|e| e.to_string())?,
        "tsa_roots" => json!({ "pem": oake_core::tsa_roots_pem() }),
        other => return Err(format!("Unknown RPC command: {}", other)),
    };

    println!(
        "{}",
        serde_json::to_string(&result).map_err(|e| e.to_string())?
    );
    Ok(0)
}

fn run() -> Result<i32, String> {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = raw.first().map(String::as_str) else {
        print_usage();
        return Ok(0);
    };
    let parsed = parse_args(&raw[1..]);

    if command == "help" || command == "--help" || command == "-h" || parsed.has("help") {
        print_usage();
        return Ok(0);
    }

    let cwd = std::env::current_dir().map_err(|e| format!("Failed to get cwd: {}", e))?;

    match command {
        "init" | "keygen" => cmd_init(&parsed),
        "hash" => cmd_hash(&parsed, &cwd),
        "capture" => cmd_capture(&parsed, &cwd),
        "log" => cmd_log(&parsed, &cwd),
        "push" => cmd_push(&parsed, &cwd),
        "upgrade" => cmd_upgrade(&parsed, &cwd),
        "proof" => cmd_proof(&parsed, &cwd),
        "verify" => cmd_verify(&parsed, &cwd),
        "rotate-key" => cmd_rotate_key(&parsed, &cwd),
        "settle" => cmd_settle(&parsed),
        "status" => cmd_status(&parsed, &cwd),
        "install" => cmd_install(&parsed, &cwd),
        "snapshot" => cmd_snapshot(&parsed, &cwd),
        "snapshots" => cmd_snapshots(&parsed, &cwd),
        "anchor" => cmd_anchor(&parsed, &cwd),
        "restore" => cmd_restore(&parsed, &cwd),
        "sync" => cmd_sync(&parsed, &cwd),
        "replay" => cmd_replay(&parsed, &cwd),
        "rpc" => cmd_rpc(&parsed),
        _ => Err(format!("Unknown command: {}", command)),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code as u8),
        Err(err) => {
            eprintln!("oake error: {}", err);
            ExitCode::from(1)
        }
    }
}
