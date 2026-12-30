use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, TimeZone, Utc};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use rand::{rngs::OsRng, RngCore};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
#[cfg(not(windows))]
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const GENESIS_PREV_HASH: &str =
    "sha256:0000000000000000000000000000000000000000000000000000000000000000";

const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PKCS8_ED25519_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];
/// Marks proofs whose timestamps cover the signing key, the signature and the chain position.
const STAMP_VERSION: &str = "OAKe-stamp/v3";
/// Covers the signing key and signature but not the chain position. Still verified.
const STAMP_VERSION_V2: &str = "OAKe-stamp/v2";
/// Roots the timestamp authorities lead to. Same list as the website and the command-line tool.
const TSA_ROOTS_PEM: &str = include_str!("../tsa-roots.pem");
const SHA256_OID_BYTES: [u8; 9] = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];

const OTS_MAGIC: [u8; 31] = [
    0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00,
    0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94,
];
const OTS_VERSION: u8 = 0x01;
const OP_ATTESTATION: u8 = 0x00;
const OP_SHA1: u8 = 0x02;
const OP_RIPEMD160: u8 = 0x03;
const OP_SHA256: u8 = 0x08;
const OP_APPEND: u8 = 0xf0;
const OP_PREPEND: u8 = 0xf1;
const OP_FORK: u8 = 0xff;
const TAG_PENDING_ATTESTATION: [u8; 8] = [0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e];
const TAG_BITCOIN_ATTESTATION: [u8; 8] = [0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x1b, 0x45];
const TAG_BITCOIN_ATTESTATION_ALT: [u8; 8] = [0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01];
const OAKE_TRAILER_MARKER: &[u8] = b"\x00OAKE_ANCHOR_META\x00";
const MAX_OTS_OPERAND_LENGTH: usize = 4096;
const MAX_OTS_TREE_DEPTH: usize = 256;
const OTS_TOO_LONG: &str = "OTS proof has too many steps to check";

const OTS_MIN_SUBMIT_INTERVAL_MS: u64 = 60_000;
const OTS_CIRCUIT_BREAKER_MS: u64 = 600_000;
const HTTP_TIMEOUT_SECS: u64 = 8;

const USER_AGENT_TSA: &str = "OAKe-Desktop/0.1 (standalone-rfc3161-client)";
const USER_AGENT_OTS_SUBMIT: &str =
    "OAKe-Desktop/0.1 (batched-merkle-aggregator; max-1req-per-min)";

struct TsaAuthorityDesc<'a> {
    tsa: &'a str,
    url: &'a str,
    jurisdiction: &'a str,
}

const PRIMARY_TSA_EU: TsaAuthorityDesc<'static> = TsaAuthorityDesc {
    tsa: "certum-eu",
    url: "http://time.certum.pl",
    jurisdiction: "EU / Poland (Asseco Certum)",
};

const SECONDARY_TSA_US: TsaAuthorityDesc<'static> = TsaAuthorityDesc {
    tsa: "digicert-us",
    url: "http://timestamp.digicert.com",
    jurisdiction: "US (DigiCert)",
};

const SECONDARY_TSA_FAILOVER_UK: TsaAuthorityDesc<'static> = TsaAuthorityDesc {
    tsa: "sectigo-uk",
    url: "http://timestamp.sectigo.com",
    jurisdiction: "UK (Sectigo)",
};

const OTS_CALENDARS: &[(&str, &str)] = &[
    (
        "https://alice.btc.calendar.opentimestamps.org",
        "alice.btc.calendar.opentimestamps.org",
    ),
    (
        "https://finney.calendar.eternitywall.com",
        "finney.calendar.eternitywall.com",
    ),
    (
        "https://bob.btc.calendar.opentimestamps.org",
        "bob.btc.calendar.opentimestamps.org",
    ),
];

#[path = "ledger.rs"]
pub mod ledger;
#[path = "succession.rs"]
pub mod succession;
#[path = "cli_ops.rs"]
pub mod cli_ops;

static ULID_STATE: Mutex<(u64, [u8; 10])> = Mutex::new((0, [0u8; 10]));
static KEY_CHAIN_LOCK: Mutex<()> = Mutex::new(());

/// Tests that set OAKE_HOME share one process-wide variable, so every one of them
/// (here and in `snapshot`) takes this lock for its whole run.
#[cfg(test)]
pub(crate) static HOME_LOCK: Mutex<()> = Mutex::new(());

// ============================================================================
// Public DTOs (JSON contracts for Tauri UI)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdentityInfo {
    pub pubkey: String,
    pub short_fingerprint: String,
    pub key_path: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSummary {
    pub path: String,
    pub name: String,
    pub exists: bool,
    pub added_at: String,
    pub total_files: usize,
    pub anchored_count: usize,
    pub modified_count: usize,
    pub untracked_count: usize,
    pub commit_count: usize,
    pub chain_valid: bool,
    pub last_anchored_ts: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceFileEntry {
    pub relative_path: String,
    pub name: String,
    pub artifact_kind: String,
    pub canonicalization: String,
    pub artifact_hash: String,
    pub byte_size: u64,
    pub modified_ts: String,
    pub status: String, // "untracked" | "modified" | "anchored"
    pub latest_entry_id: Option<String>,
    pub latest_anchored_ts: Option<String>,
    pub ots_status: Option<String>,
    pub tsa_count: usize,
    pub published_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProvenanceCommit {
    pub sequence: u64,
    pub entry_id: String,
    pub artifact_hash: String,
    pub canonicalization: String,
    pub ots_status: String,
    pub tsa_count: usize,
    pub published_to: Option<String>,
    pub bundle_path: String,
    pub captured_ts: String,
    pub prev_entry_hash: String,
    pub entry_hash: String,
    pub path_hint: Option<String>,
    pub file_label: Option<String>,
    pub note: Option<String>,
    pub tsa_names: Vec<String>,
    pub tsa_ids: Vec<String>,
    pub ots_calendar: String,
    pub btc_block: Option<u64>,
    /// The digest this proof's timestamps cover.
    pub stamp_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceCounts {
    pub total: usize,
    pub untracked: usize,
    pub modified: usize,
    pub anchored: usize,
    pub commits: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceScanResult {
    pub workspace_path: String,
    pub workspace_name: String,
    pub files: Vec<WorkspaceFileEntry>,
    pub commits: Vec<ProvenanceCommit>,
    pub chain_valid: bool,
    pub counts: WorkspaceCounts,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnchoredEntryResult {
    pub relative_path: String,
    pub entry_id: String,
    pub sequence: u64,
    pub artifact_hash: String,
    pub canonicalization: String,
    pub ots_status: String,
    pub tsa_count: usize,
    pub tsas: Vec<String>,
    pub bundle_path: String,
    pub captured_ts: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnchorBatchResult {
    pub workspace_path: String,
    pub batch_id: String,
    pub merkle_root: String,
    pub ots_mode: String, // "pending" | "provisional" | "offline"
    pub ots_calendar: String,
    pub ots_rate_limited: bool,
    pub ots_retry_after_secs: Option<u64>,
    #[serde(default)]
    pub ots_reason: Option<String>, // "offline" | "cooldown" | "calendar_backoff" | "calendar_unreachable"
    #[serde(default)]
    pub ots_retry_until_ms: Option<u64>,
    #[serde(default)]
    pub ots_error: Option<String>,
    pub anchored_count: usize,
    pub warnings: Vec<String>,
    /// Saved files that had no content, so their proofs show nothing about the work.
    pub empty_files: Vec<String>,
    pub entries: Vec<AnchoredEntryResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TsrCheckSummary {
    pub filename: String,
    pub tsa: Option<String>,
    pub der_valid: bool,
    pub digest_matches: bool,
    pub gen_time: Option<String>,
    pub serial_number: Option<String>,
    pub openssl_verified: Option<bool>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleVerifyResult {
    /// True only when `verdict` is "verified".
    pub valid: bool,
    /// "verified" | "incomplete" | "failed"
    pub verdict: String,
    pub bundle_path: String,
    pub entry_id: String,
    pub artifact_hash: String,
    pub canonicalization: String,
    pub user_pubkey: String,
    pub client_ts: String,
    pub received_ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stamp: Option<String>,
    pub signature_signed: bool,
    pub signature_valid: bool,
    /// True when the timestamps cover the signing key and signature.
    pub key_bound: bool,
    /// True when the timestamps cover the chain position (OAKe-stamp/v3).
    pub chain_bound: bool,
    pub stamp_digest: String,
    pub file_checked: bool,
    pub file_matches: Option<bool>,
    pub ots_present: bool,
    pub ots_header_valid: bool,
    pub ots_digest_matches: bool,
    /// False when proof.ots is cut short, unreadable or has extra bytes.
    #[serde(default)]
    pub ots_well_formed: bool,
    /// It has too many steps to check here, which is not the same as damaged.
    pub ots_too_long: bool,
    pub ots_root_matches_entry: bool,
    pub ots_status: String,
    pub ots_steps: usize,
    pub ots_btc_block: Option<u64>,
    pub ots_btc_root: Option<String>,
    pub ots_calendar: Option<String>,
    pub ots_pending_uri: Option<String>,
    pub openssl_available: bool,
    pub cms_token_count: usize,
    pub verified_token_count: usize,
    pub tsa_tokens: Vec<TsrCheckSummary>,
    pub verify_md_present: bool,
    pub conclusion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushItemResult {
    pub entry_id: String,
    pub bundle_path: String,
    pub witnessed: bool,
    pub deduplicated: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushSummary {
    pub workspace_path: String,
    pub endpoint: String,
    pub total_bundles: usize,
    pub pushed_count: usize,
    pub deduplicated_count: usize,
    pub already_published_count: usize,
    pub failed_count: usize,
    pub results: Vec<PushItemResult>,
}

// ============================================================================
// Internal Protocol & Storage Structs
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct StoredIdentityFile {
    pubkey: String,
    #[serde(rename = "privateKeyPem")]
    private_key_pem: String,
    #[serde(rename = "createdAt")]
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct StoredWorkspaceRecord {
    pub(crate) path: String,
    pub(crate) added_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LocalIndexRow {
    pub(crate) sequence: u64,
    pub(crate) prev_entry_hash: String,
    pub(crate) entry_hash: String,
    pub(crate) entry_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) user_pubkey: Option<String>,
    pub(crate) artifact_hash: String,
    pub(crate) canonicalization: String,
    pub(crate) ots_status: String,
    pub(crate) tsa_count: usize,
    pub(crate) published_to: Option<String>,
    pub(crate) bundle_path: String,
    pub(crate) captured_ts: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Rfc3161TokenRecord {
    tsa: String,
    token_ref: String,
    gen_time: String,
    serial_number: String,
    cert_not_after: String,
    restamped_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signer_subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    policy_oid: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct OtsRecord {
    #[serde(default)]
    status: String,
    #[serde(default)]
    proof_ref: String,
    #[serde(default)]
    calendar: String,
    #[serde(default)]
    batch_id: String,
    #[serde(default)]
    btc_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    btc_block_time: Option<String>,
    #[serde(default)]
    btc_merkle_root: Option<String>,
    #[serde(default)]
    upgraded_ts: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct EntryMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    byte_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ChainRecord {
    #[serde(default)]
    sequence: u64,
    #[serde(default)]
    prev_entry_hash: String,
    #[serde(default)]
    entry_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LedgerEntry {
    entry_id: String,
    #[serde(default)]
    user_pubkey: String,
    artifact_hash: String,
    #[serde(default = "default_canon_method")]
    canonicalization: String,
    #[serde(default)]
    signature: String,
    #[serde(default)]
    client_ts: String,
    #[serde(default)]
    received_ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stamp: Option<String>,
    #[serde(default)]
    rfc3161_tokens: Vec<Rfc3161TokenRecord>,
    #[serde(default)]
    ots: OtsRecord,
    #[serde(default)]
    capture_source: String,
    #[serde(default)]
    metadata: EntryMetadata,
    #[serde(default)]
    chain: ChainRecord,
}

fn default_canon_method() -> String {
    "raw-bytes/v1".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct HostBackoffState {
    backoff_until_ms: u64,
    last_status: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OtsRateGuardState {
    last_submit_ms: Option<u64>,
    #[serde(default)]
    last_poll_by_commitment: HashMap<String, u64>,
    #[serde(default)]
    host_backoffs: HashMap<String, HostBackoffState>,
    #[serde(default)]
    total_http_posts: u64,
    #[serde(default)]
    total_http_gets: u64,
    #[serde(default)]
    blocked_submit_floods: u64,
    #[serde(default)]
    blocked_poll_floods: u64,
    last_calendar_used: Option<String>,
}

// ============================================================================
// Paths, Time, Base64, ULID & Canonical JSON
// ============================================================================

pub fn tsa_roots_pem() -> &'static str {
    TSA_ROOTS_PEM
}

pub fn get_oake_home_dir() -> Result<PathBuf, String> {
    get_oake_home()
}

/// Proof files are untrusted: no value from one may start a new line of output.
pub fn one_line(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_ctrl = false;
    for ch in value.chars() {
        let is_ctrl = ch.is_control() || ch == '\u{2028}' || ch == '\u{2029}';
        if is_ctrl {
            if !in_ctrl {
                out.push(' ');
                in_ctrl = true;
            }
        } else {
            out.push(ch);
            in_ctrl = false;
        }
    }
    out
}

/// Loopback-only test override for TSA/OTS endpoints. Non-loopback URLs are ignored.
fn loopback_test_url(var_name: &str) -> Option<String> {
    let raw = std::env::var(var_name).ok()?;
    let trimmed = raw.trim().trim_end_matches('/').to_string();
    if trimmed.starts_with("http://127.0.0.1:") {
        Some(trimmed)
    } else {
        None
    }
}

/// The roots of the local test authority. Ignored unless timestamps come from
/// `OAKE_TEST_TSA_URL`, which is loopback-only, and never used by `verify`.
fn test_tsa_roots() -> Option<PathBuf> {
    loopback_test_url("OAKE_TEST_TSA_URL")?;
    std::env::var_os("OAKE_TEST_TSA_ROOTS").map(PathBuf::from)
}

fn build_http_client(timeout_secs: u64, no_redirects: bool) -> Result<Client, String> {
    let mut builder = Client::builder().timeout(Duration::from_secs(timeout_secs));
    if no_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    if loopback_test_url("OAKE_TEST_TSA_URL").is_some()
        || loopback_test_url("OAKE_TEST_OTS_URL").is_some()
    {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {}", e))
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn format_iso_millis(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn now_iso() -> String {
    format_iso_millis(Utc::now())
}

pub(crate) fn get_oake_home() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("OAKE_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    if let Some(home) = dirs::home_dir() {
        return Ok(home.join(".config").join("oake"));
    }
    if let Some(cfg) = dirs::config_dir() {
        return Ok(cfg.join("oake"));
    }
    Err("Could not determine home directory for ~/.config/oake".to_string())
}

/// Resolve a path typed by a person: trims it and expands a leading `~`.
pub(crate) fn expand_user_path(input: &str, home: Option<&Path>) -> PathBuf {
    let trimmed = input.trim();
    if let Some(home) = home {
        if trimmed == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub(crate) fn clean_path_string(p: &Path) -> String {
    let raw = p.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw
}

pub(crate) fn normalize_rel_path(rel: &Path) -> String {
    rel.components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn resolve_safe_workspace_file(workspace_root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let normalized = relative_path.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(format!("Invalid relative file path: {}", relative_path));
    }
    let rel = Path::new(trimmed);
    for comp in rel.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err(format!("Unsafe relative file path: {}", relative_path)),
        }
    }
    let abs = workspace_root.join(rel);
    if !abs.is_file() {
        return Err(format!("File does not exist: {}", abs.display()));
    }
    Ok(abs)
}

pub(crate) fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub(crate) fn sha256_prefixed(data: &[u8]) -> String {
    format!("sha256:{}", hex::encode(sha256_bytes(data)))
}

fn encode_40bits_base32(bytes: &[u8], offset: usize) -> String {
    let val: u64 = ((bytes[offset] as u64) << 32)
        | ((bytes[offset + 1] as u64) << 24)
        | ((bytes[offset + 2] as u64) << 16)
        | ((bytes[offset + 3] as u64) << 8)
        | (bytes[offset + 4] as u64);
    let mut out = String::with_capacity(8);
    for shift in (0..=35).rev().step_by(5) {
        let idx = ((val >> shift) & 0x1f) as usize;
        out.push(CROCKFORD_ALPHABET[idx] as char);
    }
    out
}

pub(crate) fn generate_ulid_at(ts_ms: u64) -> String {
    let mut guard = ULID_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let (ref mut last_ts, ref mut last_rand) = *guard;

    let ts = if ts_ms <= *last_ts && *last_ts > 0 {
        let mut carry: u16 = 1;
        for i in (0..10).rev() {
            let next = last_rand[i] as u16 + carry;
            last_rand[i] = (next & 0xff) as u8;
            carry = next >> 8;
            if carry == 0 {
                break;
            }
        }
        if carry > 0 {
            *last_ts += 1;
            *last_rand = [0u8; 10];
        }
        *last_ts
    } else {
        *last_ts = ts_ms;
        OsRng.fill_bytes(last_rand);
        ts_ms
    };

    let mut time_chars = ['0'; 10];
    let mut t = ts;
    for i in (0..10).rev() {
        time_chars[i] = CROCKFORD_ALPHABET[(t % 32) as usize] as char;
        t /= 32;
    }

    let mut ulid = String::with_capacity(26);
    for c in time_chars {
        ulid.push(c);
    }
    ulid.push_str(&encode_40bits_base32(last_rand, 0));
    ulid.push_str(&encode_40bits_base32(last_rand, 5));
    ulid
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
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.len() % 4 != 0 || cleaned.is_empty() {
        return Err("Invalid base64 length in PEM key".to_string());
    }

    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.chunks(4) {
        let a = val(chunk[0]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        let c = if pad2 {
            0
        } else {
            val(chunk[2]).ok_or_else(|| "Invalid base64 character".to_string())?
        };
        let d = if pad3 {
            0
        } else {
            val(chunk[3]).ok_or_else(|| "Invalid base64 character".to_string())?
        };

        let triple = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((triple >> 16) & 0xff) as u8);
        if !pad2 {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if !pad3 {
            out.push((triple & 0xff) as u8);
        }
    }
    Ok(out)
}

pub(crate) fn serialize_canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(serialize_canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut parts = Vec::with_capacity(keys.len());
            for k in keys {
                if let Some(v) = map.get(k) {
                    let key_json =
                        serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string());
                    parts.push(format!("{}:{}", key_json, serialize_canonical_json(v)));
                }
            }
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn compute_entry_chain_hash(entry_core: &Value) -> String {
    let canonical = serialize_canonical_json(entry_core);
    sha256_prefixed(canonical.as_bytes())
}

// ============================================================================
// Identity (Ed25519 PKCS#8 PEM Compatible with OAKe CLI)
// ============================================================================

fn encode_pkcs8_pem(seed: &[u8; 32]) -> String {
    let mut der = Vec::with_capacity(48);
    der.extend_from_slice(&PKCS8_ED25519_PREFIX);
    der.extend_from_slice(seed);
    let b64 = base64_encode(&der);
    format!(
        "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
        b64
    )
}

fn decode_pkcs8_pem_seed(pem: &str) -> Result<[u8; 32], String> {
    let body: String = pem
        .lines()
        .filter(|line| {
            let t = line.trim();
            !t.is_empty() && !t.starts_with("-----BEGIN") && !t.starts_with("-----END")
        })
        .collect::<Vec<_>>()
        .join("");

    let der = base64_decode(&body)?;
    if der.len() == 48 && der[..16] == PKCS8_ED25519_PREFIX {
        let mut seed = [0u8; 32];
        seed.copy_from_slice(&der[16..48]);
        return Ok(seed);
    }

    // Fallback: locate inner OCTET STRING `04 20 <32 bytes>` in PKCS#8 Ed25519 DER
    if der.len() >= 34 {
        let has_oid = der.windows(5).any(|w| w == [0x06, 0x03, 0x2b, 0x65, 0x70]);
        if has_oid && der[der.len() - 34] == 0x04 && der[der.len() - 33] == 0x20 {
            let mut seed = [0u8; 32];
            seed.copy_from_slice(&der[der.len() - 32..]);
            return Ok(seed);
        }
    }

    Err("Unsupported or malformed Ed25519 PKCS#8 PEM key".to_string())
}

/// Creates a file only its owner can read, with that permission from the first
/// moment it exists. Never overwrites: an existing signing key must survive.
fn write_new_private_file(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    std::io::Write::write_all(&mut options.open(path)?, contents)
}

/// Reads this computer's existing public key without creating an identity file if absent.
pub(crate) fn read_existing_pubkey() -> Option<String> {
    let key_path = get_oake_home().ok()?.join("id_ed25519.json");
    let raw = fs::read_to_string(&key_path).ok()?;
    let stored = serde_json::from_str::<StoredIdentityFile>(&raw).ok()?;
    Some(stored.pubkey)
}

pub(crate) fn load_or_create_identity_internal() -> Result<(StoredIdentityFile, SigningKey, PathBuf), String> {
    let oake_home = get_oake_home()?;
    fs::create_dir_all(&oake_home)
        .map_err(|e| format!("Failed to create {}: {}", oake_home.display(), e))?;

    let key_path = oake_home.join("id_ed25519.json");
    let config_path = oake_home.join("config.yaml");

    let stored = if key_path.exists() {
        let raw = fs::read_to_string(&key_path)
            .map_err(|e| format!("Failed to read {}: {}", key_path.display(), e))?;
        serde_json::from_str::<StoredIdentityFile>(&raw)
            .map_err(|e| format!("Failed to parse {}: {}", key_path.display(), e))?
    } else {
        let mut seed = [0u8; 32];
        OsRng.fill_bytes(&mut seed);
        let signing_key = SigningKey::from_bytes(&seed);
        let pubkey = format!(
            "ed25519:{}",
            hex::encode(signing_key.verifying_key().to_bytes())
        );
        let created = StoredIdentityFile {
            pubkey,
            private_key_pem: encode_pkcs8_pem(&seed),
            created_at: now_iso(),
        };
        let serialized = format!(
            "{}\n",
            serde_json::to_string_pretty(&created).map_err(|e| e.to_string())?
        );
        write_new_private_file(&key_path, serialized.as_bytes())
            .map_err(|e| format!("Failed to write {}: {}", key_path.display(), e))?;
        created
    };

    if !config_path.exists() {
        let sample_config = format!(
            "# ~/.config/oake/config.yaml — OAKe Provenance Micro-Utility\nidentity:\n  keyfile: {}\nservice:\n  endpoint: http://localhost:3000\ncapture:\n  git_hook: true\n  snapshot_interval: 24h\n  ignore: [ \"*.log\", \"*.aux\", \"*.pdf\", \".git/**\", \"**/node_modules/**\", \"**/target/**\" ]\nprivacy:\n  hash_paths: true\n",
            key_path.display()
        );
        let _ = fs::write(&config_path, sample_config);
    }

    let seed = decode_pkcs8_pem_seed(&stored.private_key_pem)?;
    let signing_key = SigningKey::from_bytes(&seed);

    Ok((stored, signing_key, key_path))
}

pub fn get_identity() -> Result<IdentityInfo, String> {
    let (stored, _, key_path) = load_or_create_identity_internal()?;
    let hex_part = stored
        .pubkey
        .strip_prefix("ed25519:")
        .unwrap_or(&stored.pubkey);
    let short_fingerprint: String = hex_part.chars().take(16).collect();
    Ok(IdentityInfo {
        pubkey: stored.pubkey,
        short_fingerprint,
        key_path: clean_path_string(&key_path),
        created_at: stored.created_at,
    })
}

/// Safely exports a private backup copy of `id_ed25519.json` with owner-only permissions (0600 on Unix).
/// Never overwrites an existing file.
pub fn export_key_backup(destination_file: String) -> Result<String, String> {
    let (_, _, key_path) = load_or_create_identity_internal()?;
    let raw = fs::read(&key_path)
        .map_err(|e| format!("Failed to read signing key {}: {}", key_path.display(), e))?;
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
    write_new_private_file(&dest, &raw)
        .map_err(|e| format!("Failed to write key backup {}: {}", dest.display(), e))?;
    let canon = fs::canonicalize(&dest).unwrap_or(dest);
    Ok(clean_path_string(&canon))
}

/// Guided key handover for desktop users (`OAKe-succession/v1`).
/// If `create_if_missing` is true and `successor_dir` has no `id_ed25519.json`, generates a fresh
/// Ed25519 signing key there (owner-only 0600 permissions) before signing & timestamping the handover.
pub fn rotate_key_desktop(
    successor_dir: String,
    create_if_missing: bool,
    offline: bool,
    publish: bool,
) -> Result<succession::RotateKeyResult, String> {
    let _ = load_or_create_identity_internal()?;
    let target = expand_user_path(&successor_dir, dirs::home_dir().as_deref());
    if !target.exists() {
        fs::create_dir_all(&target)
            .map_err(|e| format!("Failed to create {}: {}", target.display(), e))?;
    }
    if !target.is_dir() {
        return Err("Choose a folder for the new key.".to_string());
    }
    let key_file = target.join("id_ed25519.json");
    if !key_file.exists() {
        if !create_if_missing {
            return Err(format!("No key found in {}.", target.display()));
        }
        let mut seed = [0u8; 32];
        OsRng.fill_bytes(&mut seed);
        let signing_key = SigningKey::from_bytes(&seed);
        let pubkey = format!(
            "ed25519:{}",
            hex::encode(signing_key.verifying_key().to_bytes())
        );
        let created = StoredIdentityFile {
            pubkey,
            private_key_pem: encode_pkcs8_pem(&seed),
            created_at: now_iso(),
        };
        let serialized = format!(
            "{}\n",
            serde_json::to_string_pretty(&created).map_err(|e| e.to_string())?
        );
        write_new_private_file(&key_file, serialized.as_bytes())
            .map_err(|e| format!("Failed to create new key {}: {}", key_file.display(), e))?;
    }
    succession::rotate_key(succession::RotateKeyOptions {
        successor_home: target,
        offline,
        publish,
        endpoint: None,
    })
}

pub(crate) fn sign_artifact_payload(
    signing_key: &SigningKey,
    artifact_hash: &str,
    canon: &str,
    client_ts: &str,
) -> String {
    let payload = format!("{}|{}|{}", artifact_hash, canon, client_ts);
    let sig: Signature = signing_key.sign(payload.as_bytes());
    format!("ed25519:{}", hex::encode(sig.to_bytes()))
}

fn verify_ed25519_signature(
    user_pubkey: &str,
    signature: &str,
    artifact_hash: &str,
    canon: &str,
    client_ts: &str,
) -> (bool, bool) {
    if user_pubkey == "anonymous" {
        return (false, signature == "none");
    }
    let Some(pub_hex) = user_pubkey.strip_prefix("ed25519:") else {
        return (true, false);
    };
    let Some(sig_hex) = signature.strip_prefix("ed25519:") else {
        return (true, false);
    };
    let Ok(pub_vec) = hex::decode(pub_hex) else {
        return (true, false);
    };
    let Ok(sig_vec) = hex::decode(sig_hex) else {
        return (true, false);
    };
    let Ok(pub_arr): Result<[u8; 32], _> = pub_vec.try_into() else {
        return (true, false);
    };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_vec.try_into() else {
        return (true, false);
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&pub_arr) else {
        return (true, false);
    };
    let sig = Signature::from_bytes(&sig_arr);
    let payload = format!("{}|{}|{}", artifact_hash, canon, client_ts);
    (true, verifying_key.verify(payload.as_bytes(), &sig).is_ok())
}

// ============================================================================
// Canonicalization & File Classification
// ============================================================================

/// The text that gets timestamped. Version 3 adds the chain position: sequence and previous entry hash.
fn stamp_payload(
    stamp: &str,
    hash: &str,
    canon: &str,
    client_ts: &str,
    pubkey: &str,
    signature: &str,
    chain: Option<(u64, &str)>,
) -> String {
    let base = format!("{hash}|{canon}|{client_ts}|{pubkey}|{signature}");
    match chain {
        Some((sequence, prev)) => format!("{stamp}\n{base}|{sequence}|{prev}"),
        None => format!("{stamp}\n{base}"),
    }
}

pub(crate) fn is_sha256_prefixed(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// Validates that a v3 chain position has a positive sequence and 64-hex sha256 previous hash.
fn chain_position_is_valid(sequence: u64, prev_entry_hash: &str) -> bool {
    sequence >= 1 && is_sha256_prefixed(prev_entry_hash)
}

/// The text a record's timestamps cover, for the stamp versions this tool knows.
fn stamp_text(entry: &LedgerEntry) -> Result<String, String> {
    let (hash, canon, ts, pubkey, sig) = (
        &entry.artifact_hash,
        &entry.canonicalization,
        &entry.client_ts,
        &entry.user_pubkey,
        &entry.signature,
    );
    match entry.stamp.as_deref() {
        Some(STAMP_VERSION_V2) => Ok(stamp_payload(STAMP_VERSION_V2, hash, canon, ts, pubkey, sig, None)),
        Some(STAMP_VERSION) => {
            let chain = &entry.chain;
            if !chain_position_is_valid(chain.sequence, &chain.prev_entry_hash) {
                return Err("This proof is missing its chain position".to_string());
            }
            Ok(stamp_payload(
                STAMP_VERSION,
                hash,
                canon,
                ts,
                pubkey,
                sig,
                Some((chain.sequence, chain.prev_entry_hash.as_str())),
            ))
        }
        _ => Err("This proof needs a newer version of OAKe (unknown timestamp version)".to_string()),
    }
}

/// The digest that gets timestamped. Proofs without a version stamped the file fingerprint alone.
fn stamped_digest(entry: &LedgerEntry) -> Result<String, String> {
    if entry.stamp.is_none() {
        return Ok(entry.artifact_hash.clone());
    }
    Ok(sha256_prefixed(stamp_text(entry)?.as_bytes()))
}

fn validate_canon_method(method: &str) -> Result<(), String> {
    match method {
        "raw-bytes/v1" | "text-normalized/v1" | "ipynb-cells/v1" => Ok(()),
        _ => Err(format!(
            "Unsupported canonicalization method \"{}\". Allowed: raw-bytes/v1, text-normalized/v1, ipynb-cells/v1",
            method
        )),
    }
}

fn infer_default_canon(override_canon: Option<&str>) -> Result<String, String> {
    if let Some(explicit) = override_canon {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            validate_canon_method(trimmed)?;
            return Ok(trimmed.to_string());
        }
    }
    Ok("raw-bytes/v1".to_string())
}

fn infer_artifact_kind(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "tex" | "bib" => "latex",
        "ipynb" => "notebook",
        "py" | "ts" | "tsx" | "js" | "mjs" | "rs" | "go" | "c" | "cpp" | "h" | "hpp" => "code",
        "md" | "txt" | "rst" => "text",
        "csv" | "json" | "parquet" | "tsv" => "dataset",
        _ => "file",
    }
}

fn canonicalize_and_hash(file_path: &Path, canon_method: &str) -> Result<(String, u64), String> {
    if canon_method == crate::snapshot::MANIFEST_CANON {
        return Err("This proof covers a snapshot of a whole folder, not one file. Check it with a replay.".to_string());
    }
    validate_canon_method(canon_method)?;
    let raw_bytes = fs::read(file_path)
        .map_err(|e| format!("Failed to read {}: {}", file_path.display(), e))?;
    canonicalize_and_hash_bytes(&raw_bytes, file_path, canon_method)
}

/// Same as `canonicalize_and_hash`, for content already read. `file_path` only names it in errors.
fn canonicalize_and_hash_bytes(
    raw_bytes: &[u8],
    file_path: &Path,
    canon_method: &str,
) -> Result<(String, u64), String> {
    let byte_size = raw_bytes.len() as u64;

    match canon_method {
        "raw-bytes/v1" => Ok((sha256_prefixed(raw_bytes), byte_size)),
        "text-normalized/v1" => {
            let raw_text = String::from_utf8_lossy(raw_bytes);
            let normalized_cr = raw_text.replace("\r\n", "\n").replace('\r', "\n");
            let normalized = normalized_cr
                .split('\n')
                .map(|line| line.trim_end_matches(&[' ', '\t'][..]))
                .collect::<Vec<_>>()
                .join("\n");
            Ok((sha256_prefixed(normalized.as_bytes()), byte_size))
        }
        "ipynb-cells/v1" => {
            let raw_text = String::from_utf8_lossy(raw_bytes);
            let parsed: Value = serde_json::from_str(&raw_text).map_err(|e| {
                format!("Invalid .ipynb JSON in {}: {}", file_path.display(), e)
            })?;
            let cells = parsed
                .get("cells")
                .and_then(|v| v.as_array())
                .map(|v| v.as_slice())
                .unwrap_or(&[]);
            let mut combined = Vec::with_capacity(cells.len() * 32);
            for cell in cells {
                let cell_type = cell
                    .get("cell_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                let source_text = match cell.get("source") {
                    Some(Value::Array(arr)) => arr
                        .iter()
                        .map(|part| match part {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .collect::<Vec<_>>()
                        .join(""),
                    Some(Value::String(s)) => s.clone(),
                    _ => String::new(),
                };
                let cell_input = format!("{}\n{}", cell_type, source_text);
                combined.extend_from_slice(&sha256_bytes(cell_input.as_bytes()));
            }
            Ok((sha256_prefixed(&combined), byte_size))
        }
        _ => Err(format!("Unsupported canonicalization method: {}", canon_method)),
    }
}

fn should_skip_file(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(ext.as_str(), "log" | "aux" | "pdf")
}

fn collect_workspace_files(root: &Path) -> Result<Vec<PathBuf>, String> {
    if !root.is_dir() {
        return Err(format!("Workspace path is not a directory: {}", root.display()));
    }
    let mut matcher = crate::ignore::IgnoreMatcher::new(root, true);
    let mut collected = Vec::new();
    fn walk(
        root: &Path,
        dir: &Path,
        ancestor_ignored: bool,
        matcher: &mut crate::ignore::IgnoreMatcher,
        out: &mut Vec<PathBuf>,
    ) -> Result<(), String> {
        let mut entries: Vec<fs::DirEntry> = fs::read_dir(dir)
            .map_err(|e| format!("Failed to read directory {}: {}", dir.display(), e))?
            .filter_map(|res| res.ok())
            .collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let rel = normalize_rel_path(path.strip_prefix(root).unwrap_or(&path));
            if file_type.is_dir() {
                let dir_ignored = matcher.is_ignored(&rel, &name, true, ancestor_ignored);
                if dir_ignored && matcher.can_prune_dir(&rel, &name) {
                    continue;
                }
                matcher.load_dir(&path, &rel);
                walk(root, &path, dir_ignored, matcher, out)?;
            } else if file_type.is_file() {
                if matcher.is_ignored(&rel, &name, false, ancestor_ignored) || should_skip_file(&path)
                {
                    continue;
                }
                out.push(path);
            }
        }
        Ok(())
    }
    walk(root, root, false, &mut matcher, &mut collected)?;
    Ok(collected)
}

// ============================================================================
// Local .oake/index.jsonl & Bundle Reading/Writing
// ============================================================================

// A folder's .oake can come from someone else (a shared or downloaded folder), so OAKe
// never follows a link in it: a planted link could make OAKe read a device that never
// ends, or append to or overwrite one of the user's files elsewhere.

/// Creates `dir` if it is missing. Refuses it if it is a link or not a folder. The parent
/// must already be checked, since this does not create missing parents.
pub(crate) fn ensure_real_dir(dir: &Path) -> Result<(), String> {
    match fs::symlink_metadata(dir) {
        Ok(m) if m.file_type().is_symlink() => {
            Err(format!("{} is a link to another place. Remove it and try again.", dir.display()))
        }
        Ok(m) if !m.is_dir() => Err(format!("{} is not a folder. Remove it and try again.", dir.display())),
        Ok(_) => Ok(()),
        Err(_) => match fs::create_dir(dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => ensure_real_dir(dir),
            Err(e) => Err(format!("Failed to create {}: {}", dir.display(), e)),
        },
    }
}

/// Creates `<root>/.oake` and `<root>/.oake/proofs`, refusing either if it is a link.
pub(crate) fn ensure_local_repo_dirs(root: &Path) -> Result<(), String> {
    let oake_dir = root.join(".oake");
    ensure_real_dir(&oake_dir)?;
    ensure_real_dir(&oake_dir.join("proofs"))
}

/// Refuses `path` if it exists and is a link or anything other than a regular file.
pub(crate) fn refuse_link(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => {
            Err(format!("{} is a link to another place. Remove it and try again.", path.display()))
        }
        Ok(m) if !m.is_file() => Err(format!("{} is not a regular file. Remove it and try again.", path.display())),
        _ => Ok(()),
    }
}

/// Writes through a new temporary file, then renames it into place. The temporary file
/// gets a fresh name and must not exist yet, so a planted file or link there is never
/// written through, and the rename replaces a link at `path` rather than its target.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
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

/// Writes a file that must not exist yet. Never follows a link.
fn write_new_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

pub(crate) fn read_local_index(index_path: &Path) -> Result<Vec<LocalIndexRow>, String> {
    if let Some(dir) = index_path.parent() {
        if fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(format!("{} is a link to another place. Remove it and try again.", dir.display()));
        }
    }
    refuse_link(index_path)?;
    if !index_path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(index_path)
        .map_err(|e| format!("Failed to read {}: {}", index_path.display(), e))?;
    let mut rows = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let row: LocalIndexRow = serde_json::from_str(trimmed).map_err(|e| {
            format!(
                "Invalid JSON in {} line {}: {}",
                index_path.display(),
                idx + 1,
                e
            )
        })?;
        rows.push(row);
    }
    Ok(rows)
}

fn write_local_index(index_path: &Path, rows: &[LocalIndexRow]) -> Result<(), String> {
    if let Some(dir) = index_path.parent() {
        ensure_real_dir(dir)?;
    }
    let mut content = String::new();
    for row in rows {
        content.push_str(&serde_json::to_string(row).map_err(|e| e.to_string())?);
        content.push('\n');
    }
    write_atomic(index_path, content.as_bytes())
}

/// Changes the log as it is now, not as it was when the caller last read it, so rows other
/// processes added meanwhile are kept. `change` says whether it changed anything.
fn update_local_index(
    oake_home: &Path,
    index_path: &Path,
    change: impl FnOnce(&mut Vec<LocalIndexRow>) -> bool,
) -> Result<(), String> {
    let _lock = lock_home_file(oake_home, "index.lock")?;
    let mut rows = read_local_index(index_path)?;
    if change(&mut rows) {
        write_local_index(index_path, &rows)?;
    }
    Ok(())
}

/// Records in the log that these proofs were published to `endpoint`.
fn mark_published(
    oake_home: &Path,
    index_path: &Path,
    entry_ids: &HashSet<String>,
    endpoint: &str,
) -> Result<(), String> {
    update_local_index(oake_home, index_path, |rows| {
        let mut changed = false;
        for row in rows.iter_mut().filter(|r| entry_ids.contains(&r.entry_id)) {
            row.published_to = Some(endpoint.to_string());
            changed = true;
        }
        changed
    })
}

/// The last row of an open log, or `None` if it is empty or its end can't be read as a row.
fn last_index_row(file: &mut fs::File) -> Option<LocalIndexRow> {
    use std::io::{Seek, SeekFrom};
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(16 * 1024))).ok()?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail).ok()?;
    // Without its line break the last row may be incomplete.
    let rows = tail.strip_suffix(b"\n")?;
    serde_json::from_slice(rows.rsplit(|b| *b == b'\n').next()?).ok()
}

/// Adds a row to the log. Rows of one key stay in sequence order even when captures that
/// reserved their numbers in one order finish in another.
fn append_local_index_row(oake_home: &Path, index_path: &Path, row: &LocalIndexRow) -> Result<(), String> {
    if let Some(dir) = index_path.parent() {
        ensure_real_dir(dir)?;
    }
    let _lock = lock_home_file(oake_home, "index.lock")?;
    refuse_link(index_path)?;
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).append(true);
    // The check above can race with a link being swapped in, so the open itself refuses one.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options
        .open(index_path)
        .map_err(|e| format!("Failed to open {}: {}", index_path.display(), e))?;
    match file.metadata() {
        Ok(m) if m.is_file() => {}
        _ => return Err(format!("{} is not a regular file. Remove it and try again.", index_path.display())),
    }
    // Usually the last row is this key's previous one. Only otherwise is the whole log read.
    let follows_last = last_index_row(&mut file)
        .is_some_and(|last| last.user_pubkey == row.user_pubkey && last.sequence < row.sequence);
    if !follows_last {
        let mut rows = read_local_index(index_path)?;
        if let Some(at) = rows
            .iter()
            .position(|r| r.user_pubkey == row.user_pubkey && r.sequence > row.sequence)
        {
            rows.insert(at, row.clone());
            return write_local_index(index_path, &rows);
        }
    }
    let line = format!(
        "{}\n",
        serde_json::to_string(row).map_err(|e| e.to_string())?
    );
    file.write_all(line.as_bytes())
        .map_err(|e| format!("Failed to append {}: {}", index_path.display(), e))
}

fn default_key_chain_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KeyChainHead {
    sequence: u64,
    entry_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    entry_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KeyChainStore {
    #[serde(default = "default_key_chain_version")]
    version: u32,
    #[serde(default)]
    keys: BTreeMap<String, KeyChainHead>,
}

impl Default for KeyChainStore {
    fn default() -> Self {
        Self {
            version: default_key_chain_version(),
            keys: BTreeMap::new(),
        }
    }
}

/// Waits for, then holds, a lock that every OAKe process using `oake_home` respects. It is
/// released when the returned file is dropped, also if the process dies.
///
/// Order when more than one is needed: one in `anchor-locks`, then `store.lock`, then `key-chains.lock`, then `index.lock`.
pub(crate) fn lock_home_file(oake_home: &Path, name: &str) -> Result<fs::File, String> {
    fs::create_dir_all(oake_home)
        .map_err(|e| format!("Failed to create {}: {}", oake_home.display(), e))?;
    let lock_path = oake_home.join(name);
    refuse_link(&lock_path)?;
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(&lock_path)
        .map_err(|e| format!("Failed to open {}: {}", lock_path.display(), e))?;
    file.lock()
        .map_err(|e| format!("Failed to lock {}: {}", lock_path.display(), e))?;
    Ok(file)
}

fn load_key_chain_store(oake_home: &Path) -> Result<KeyChainStore, String> {
    let path = oake_home.join("key-chains.json");
    refuse_link(&path)?;
    if !path.exists() {
        return Ok(KeyChainStore::default());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    let store: KeyChainStore = serde_json::from_str(&raw).map_err(|e| {
        format!(
            "Failed to parse {} (refusing to reset key chain sequence): {}",
            path.display(),
            e
        )
    })?;
    Ok(store)
}

fn save_key_chain_store(oake_home: &Path, store: &KeyChainStore) -> Result<(), String> {
    let path = oake_home.join("key-chains.json");
    refuse_link(&path)?;
    let serialized = format!(
        "{}\n",
        serde_json::to_string_pretty(store).map_err(|e| e.to_string())?
    );
    write_atomic(&path, serialized.as_bytes())
}

fn read_verified_key_head_in_workspace(
    workspace: &Path,
    pubkey: &str,
    min_seq: u64,
) -> Option<(u64, String, String)> {
    let oake_dir = workspace.join(".oake");
    let proofs_dir = oake_dir.join("proofs");
    if fs::symlink_metadata(&oake_dir).ok()?.file_type().is_symlink() {
        return None;
    }
    if fs::symlink_metadata(&proofs_dir).ok()?.file_type().is_symlink() {
        return None;
    }
    let rows = read_local_index(&oake_dir.join("index.jsonl")).ok()?;
    let mut best: Option<(u64, String, String)> = None;
    let mut best_seq = min_seq;

    for row in rows.iter().rev() {
        if row.sequence <= best_seq || !is_sha256_prefixed(&row.entry_hash) {
            continue;
        }
        if let Some(ref row_pk) = row.user_pubkey {
            if row_pk != pubkey {
                continue;
            }
        }
        if row.entry_id.is_empty() || !row.entry_id.chars().all(|c| c.is_ascii_alphanumeric()) {
            continue;
        }
        let bundle_path = proofs_dir.join(format!("{}.oake.zip", row.entry_id));
        if refuse_link(&bundle_path).is_err() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&bundle_path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_TOTAL_BYTES {
            continue;
        }
        let Some(entry) = read_entry_from_bundle_file(&bundle_path) else {
            continue;
        };
        if entry.user_pubkey != pubkey {
            continue;
        }
        if entry.entry_id != row.entry_id
            || entry.chain.sequence != row.sequence
            || entry.chain.entry_hash != row.entry_hash
            || !chain_position_is_valid(entry.chain.sequence, &entry.chain.prev_entry_hash)
            || !is_sha256_prefixed(&entry.chain.entry_hash)
        {
            continue;
        }
        let (signed, sig_ok) = verify_ed25519_signature(
            &entry.user_pubkey,
            &entry.signature,
            &entry.artifact_hash,
            &entry.canonicalization,
            &entry.client_ts,
        );
        if !signed || !sig_ok {
            continue;
        }
        best_seq = row.sequence;
        best = Some((row.sequence, row.entry_hash.clone(), row.entry_id.clone()));
    }
    best
}

/// One-time migration when `key-chains.json` does not yet have an entry for `pubkey`:
/// scans the current workspace and registered Desktop workspaces for the highest
/// cryptographically signed proof made by `pubkey` so upgrading never resets to sequence 1.
fn seed_key_chain_head_from_workspaces(
    oake_home: &Path,
    pubkey: &str,
    current_workspace: &Path,
) -> Option<(u64, String, String)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    let mut push_ws = |p: PathBuf| {
        let key = fs::canonicalize(&p).unwrap_or(p);
        if seen.insert(key.clone()) {
            candidates.push(key);
        }
    };

    push_ws(current_workspace.to_path_buf());

    let reg_path = oake_home.join("desktop-workspaces.json");
    if refuse_link(&reg_path).is_ok() {
        if let Ok(raw) = fs::read_to_string(&reg_path) {
            if let Ok(records) = serde_json::from_str::<Vec<StoredWorkspaceRecord>>(&raw) {
                for rec in records {
                    push_ws(PathBuf::from(rec.path));
                }
            }
        }
    }

    let mut best: Option<(u64, String, String)> = None;
    for ws in candidates {
        let min_seq = best.as_ref().map(|(s, _, _)| *s).unwrap_or(0);
        if let Some(found) = read_verified_key_head_in_workspace(&ws, pubkey, min_seq) {
            best = Some(found);
        }
    }
    best
}

/// Reserves monotonic `(sequence, prev_entry_hash)` chain positions for `pubkey` in
/// `OAKE_HOME/key-chains.json` under both an in-process mutex and an advisory file lock.
///
/// The chain head is persisted atomically before any network timestamp requests start so
/// concurrent captures (across folders or processes) and mid-request crashes can never
/// reuse a sequence number and fork the signing key's public history.
pub(crate) fn with_key_chain_reservation<T, F>(
    oake_home: &Path,
    pubkey: &str,
    current_workspace: &Path,
    build: F,
) -> Result<T, String>
where
    F: FnOnce(u64, &str) -> Result<(T, Option<(u64, String, String)>), String>,
{
    fs::create_dir_all(oake_home)
        .map_err(|e| format!("Failed to create {}: {}", oake_home.display(), e))?;
    let _mem_guard = KEY_CHAIN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _file_lock = lock_home_file(oake_home, "key-chains.lock")?;

    let mut store = load_key_chain_store(oake_home)?;
    let (head_seq, head_hash) = match store.keys.get(pubkey) {
        Some(head) => {
            if head.sequence == 0 || !is_sha256_prefixed(&head.entry_hash) {
                return Err(format!(
                    "Invalid key chain head for {} in {}",
                    pubkey,
                    oake_home.join("key-chains.json").display()
                ));
            }
            (head.sequence, head.entry_hash.clone())
        }
        None => match seed_key_chain_head_from_workspaces(oake_home, pubkey, current_workspace) {
            Some((seq, hash, _)) => (seq, hash),
            None => (0, GENESIS_PREV_HASH.to_string()),
        },
    };

    let (result, next_head) = build(head_seq, &head_hash)?;
    if let Some((new_seq, new_hash, last_entry_id)) = next_head {
        store.keys.insert(
            pubkey.to_string(),
            KeyChainHead {
                sequence: new_seq,
                entry_hash: new_hash,
                entry_id: Some(last_entry_id),
                updated_at: Some(now_iso()),
            },
        );
        save_key_chain_store(oake_home, &store)?;
    }

    Ok(result)
}

/// Verifies a folder's `.oake/index.jsonl`.
///
/// Because one signing key shares a single monotonic chain across all folders on a machine,
/// a single folder's index is a subsequence of its signing key's chain:
/// - Every row must have valid sha256 hashes and a positive sequence.
/// - Sequence 1 must link to `GENESIS_PREV_HASH`; sequences > 1 must not.
/// - Within each key, sequences must strictly increase, and consecutive entries
///   (`sequence == prev_sequence + 1`) must link directly (`prev_entry_hash == prev.entry_hash`).
fn verify_index_chain(rows: &[LocalIndexRow]) -> bool {
    let mut last_by_key: HashMap<&str, (u64, &str)> = HashMap::new();
    for row in rows {
        if row.sequence == 0
            || !is_sha256_prefixed(&row.prev_entry_hash)
            || !is_sha256_prefixed(&row.entry_hash)
        {
            return false;
        }
        if row.sequence == 1 {
            if row.prev_entry_hash != GENESIS_PREV_HASH {
                return false;
            }
        } else if row.prev_entry_hash == GENESIS_PREV_HASH {
            return false;
        }
        let key = row.user_pubkey.as_deref().unwrap_or("");
        if let Some(&(prev_seq, prev_hash)) = last_by_key.get(key) {
            if row.sequence <= prev_seq {
                return false;
            }
            if row.sequence == prev_seq + 1 && row.prev_entry_hash != prev_hash {
                return false;
            }
        }
        last_by_key.insert(key, (row.sequence, row.entry_hash.as_str()));
    }
    true
}

// Limits for proof bundles, which may come from anyone. Real ones are a few small files.
const MAX_ZIP_ENTRIES: usize = 64;
const MAX_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 24 * 1024 * 1024;

/// Reads at most `limit` bytes, whatever size the archive claims.
pub(crate) fn read_limited(reader: impl Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    reader
        .take(limit + 1)
        .read_to_end(&mut data)
        .map_err(|e| format!("Failed to read ZIP entry: {}", e))?;
    if data.len() as u64 > limit {
        return Err("Proof bundle is too large to unpack safely".to_string());
    }
    Ok(data)
}

pub(crate) fn read_entry_from_bundle_file(bundle_path: &Path) -> Option<LedgerEntry> {
    let bytes = fs::read(bundle_path).ok()?;
    let mut archive = ZipArchive::new(Cursor::new(bytes)).ok()?;
    let entry_file = archive.by_name("entry.json").ok()?;
    let buf = read_limited(entry_file, MAX_ENTRY_BYTES).ok()?;
    serde_json::from_slice::<LedgerEntry>(&buf).ok()
}

/// Timestamp authorities, Bitcoin calendar and block recorded in a proof, for display.
pub(crate) fn proof_summary(entry: Option<&LedgerEntry>) -> (Vec<String>, String, Option<u64>) {
    let Some(entry) = entry else {
        return (Vec::new(), String::new(), None);
    };
    let tsas = entry.rfc3161_tokens.iter().map(|t| t.tsa.clone()).collect();
    (tsas, entry.ots.calendar.clone(), entry.ots.btc_block)
}

/// The bundle path of a token, or `None` unless its name is safe to paste into a shell.
/// Entry files can come from other people.
fn token_file(token_ref: &str) -> Option<String> {
    let name = token_ref.strip_prefix("blob://tsr/")?;
    let stem = name.strip_suffix(".tsr")?;
    let plain = !stem.is_empty() && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    plain.then(|| format!("rfc3161/{name}"))
}

/// An extended key usage extension that is critical and lists timestamping only (RFC 3161, 2.3).
#[cfg(any(windows, test))]
pub(crate) fn is_timestamping_only(critical: bool, value: &[u8]) -> bool {
    const ONLY: [u8; 12] = [0x30, 0x0a, 0x06, 0x08, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x08];
    critical && value == ONLY
}

fn generate_verify_markdown(entry: &LedgerEntry) -> String {
    let btc_block_display = entry
        .ots
        .btc_block
        .map(|b| b.to_string())
        .unwrap_or_else(|| "pending".to_string());
    let btc_root_display = entry
        .ots
        .btc_merkle_root
        .as_deref()
        .unwrap_or("pending");

    let tsa_list = if entry.rfc3161_tokens.is_empty() {
        "- _(none recorded — offline capture or TSA unreachable)_".to_string()
    } else {
        entry
            .rfc3161_tokens
            .iter()
            .map(|t| {
                let rel = t.token_ref.replace("blob://tsr/", "rfc3161/");
                let fmt = t.format.as_deref().unwrap_or("rfc3161-cms-der");
                format!(
                    "- `{}` — TSA: `{}`, format: `{}`, serial: `{}`, gen_time: `{}`",
                    rel, t.tsa, fmt, t.serial_number, t.gen_time
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    let digest = stamped_digest(entry).unwrap_or_else(|_| entry.artifact_hash.clone());
    let digest_hex = digest.strip_prefix("sha256:").unwrap_or(&digest);
    let explanation = if entry.stamp.is_none() {
        "The timestamps cover the file fingerprint only. They do not show which key had the file: anyone can sign the same fingerprint with another key.".to_string()
    } else {
        let covered = if entry.stamp.as_deref() == Some(STAMP_VERSION) {
            "the fingerprint, signing key, signature and chain position (sequence and previous entry hash)"
        } else {
            "the fingerprint, signing key and signature"
        };
        format!(
            "The timestamps cover {}: SHA-256 of these two lines, with no final newline.\n\n```text\n{}\n```\n\nResult: `{}`",
            covered,
            stamp_text(entry).unwrap_or_default(),
            digest
        )
    };

    let openssl_commands = entry
        .rfc3161_tokens
        .iter()
        .filter_map(|t| token_file(&t.token_ref))
        .map(|file| format!("openssl ts -verify -digest {digest_hex} -in {file} -CAfile /etc/ssl/cert.pem"))
        .collect::<Vec<_>>()
        .join("\n");
    let openssl_step = if openssl_commands.is_empty() {
        "This proof has no timestamp token to check.".to_string()
    } else {
        format!(
            "Needs OpenSSL.\n\n```bash\n{}\n```\n\n\
On many Linux systems the certificate file is `/etc/ssl/certs/ca-certificates.crt`. On Windows, use PowerShell \
and give `-CAfile` the path of the `ca-bundle.crt` file inside the Git for Windows folder.\n\n\
`-CAfile` names the roots you trust. Once a certificate has expired, add `-attime <Unix seconds of gen_time>` \
to check as of the signing time. This does not check whether a certificate was revoked.",
            openssl_commands
        )
    };

    format!(
        "# OAKe Independent Proof Verification Guide\n\n\
This bundle (`application/oake-bundle+zip`) is 100% self-contained. You do **not** need Madara Labs or any OAKe server to verify it.\n\n\
## Artifact Summary\n\n\
| Field | Value |\n\
| --- | --- |\n\
| `entry_id` | `{}` |\n\
| `artifact_hash` | `{}` |\n\
| `canonicalization` | `{}` |\n\
| `user_pubkey` | `{}` |\n\
| `client_ts` | `{}` |\n\
| `received_ts` | `{}` |\n\
| `ots.status` | `{}` |\n\
| `ots.calendar` | `{}` |\n\
| `ots.btc_block` | `{}` |\n\
| `ots.btc_merkle_root` | `{}` |\n\n\
## Step 1: Verify Ed25519 Signature\n\n\
Signed payload:\n\
```text\n\
{}|{}|{}\n\
```\n\n\
## Step 2: Compute the timestamped digest\n\n\
{}\n\n\
## Step 3: Verify `rfc3161/*.tsr` with OpenSSL\n\n\
{}\n\n\
{}\n\n\
## Step 4: Verify `proof.ots` Against Bitcoin\n\n\
Needs the OpenTimestamps client (`pip install opentimestamps-client`) and a local Bitcoin node.\n\n\
```bash\n\
ots verify -d {} proof.ots\n\
```\n",
        entry.entry_id,
        entry.artifact_hash,
        entry.canonicalization,
        entry.user_pubkey,
        entry.client_ts,
        entry.received_ts,
        entry.ots.status,
        entry.ots.calendar,
        btc_block_display,
        btc_root_display,
        entry.artifact_hash,
        entry.canonicalization,
        entry.client_ts,
        explanation,
        tsa_list,
        openssl_step,
        digest_hex
    )
}

fn build_bundle_zip_bytes(
    entry: &LedgerEntry,
    tsr_blobs: &[(String, Vec<u8>)],
    ots_blob: &[u8],
) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        let entry_json = format!(
            "{}\n",
            serde_json::to_string_pretty(entry).map_err(|e| e.to_string())?
        );
        zip.start_file("entry.json", options)
            .map_err(|e| format!("ZIP write error: {}", e))?;
        zip.write_all(entry_json.as_bytes())
            .map_err(|e| format!("ZIP write error: {}", e))?;

        for (filename, data) in tsr_blobs {
            let clean = filename
                .trim_start_matches("rfc3161/")
                .trim_start_matches('/');
            zip.start_file(format!("rfc3161/{}", clean), options)
                .map_err(|e| format!("ZIP write error: {}", e))?;
            zip.write_all(data)
                .map_err(|e| format!("ZIP write error: {}", e))?;
        }

        zip.start_file("proof.ots", options)
            .map_err(|e| format!("ZIP write error: {}", e))?;
        zip.write_all(ots_blob)
            .map_err(|e| format!("ZIP write error: {}", e))?;

        let verify_md = generate_verify_markdown(entry);
        zip.start_file("VERIFY.md", options)
            .map_err(|e| format!("ZIP write error: {}", e))?;
        zip.write_all(verify_md.as_bytes())
            .map_err(|e| format!("ZIP write error: {}", e))?;

        zip.finish()
            .map_err(|e| format!("ZIP finalize error: {}", e))?;
    }
    Ok(cursor.into_inner())
}

// ============================================================================
// ASN.1 DER & Direct RFC 3161 External TSA Client
// ============================================================================

fn encode_der_length(len: usize) -> Vec<u8> {
    if len < 0x80 {
        return vec![len as u8];
    }
    let mut bytes = Vec::new();
    let mut rem = len;
    while rem > 0 {
        bytes.push((rem & 0xff) as u8);
        rem >>= 8;
    }
    bytes.reverse();
    let mut out = Vec::with_capacity(1 + bytes.len());
    out.push(0x80 | (bytes.len() as u8));
    out.extend_from_slice(&bytes);
    out
}

fn encode_der_tlv(tag: u8, value: &[u8]) -> Vec<u8> {
    let len_bytes = encode_der_length(value.len());
    let mut out = Vec::with_capacity(1 + len_bytes.len() + value.len());
    out.push(tag);
    out.extend_from_slice(&len_bytes);
    out.extend_from_slice(value);
    out
}

fn encode_der_u64(value: u64) -> Vec<u8> {
    if value == 0 {
        return encode_der_tlv(0x02, &[0x00]);
    }
    let be = value.to_be_bytes();
    let first_non_zero = be.iter().position(|&b| b != 0).unwrap_or(7);
    let slice = &be[first_non_zero..];
    if (slice[0] & 0x80) != 0 {
        let mut padded = Vec::with_capacity(slice.len() + 1);
        padded.push(0x00);
        padded.extend_from_slice(slice);
        encode_der_tlv(0x02, &padded)
    } else {
        encode_der_tlv(0x02, slice)
    }
}

fn build_rfc3161_timestamp_req(digest32: &[u8; 32]) -> Vec<u8> {
    let mut rand_bytes = [0u8; 8];
    OsRng.fill_bytes(&mut rand_bytes);
    let nonce = u64::from_be_bytes(rand_bytes) & ((1u64 << 63) - 1);

    let version_der = encode_der_tlv(0x02, &[0x01]);
    let oid_der = encode_der_tlv(0x06, &SHA256_OID_BYTES);
    let null_der = encode_der_tlv(0x05, &[]);
    let mut alg_inner = Vec::with_capacity(oid_der.len() + null_der.len());
    alg_inner.extend_from_slice(&oid_der);
    alg_inner.extend_from_slice(&null_der);
    let hash_alg_der = encode_der_tlv(0x30, &alg_inner);

    let hashed_msg_der = encode_der_tlv(0x04, digest32);
    let mut imprint_inner = Vec::with_capacity(hash_alg_der.len() + hashed_msg_der.len());
    imprint_inner.extend_from_slice(&hash_alg_der);
    imprint_inner.extend_from_slice(&hashed_msg_der);
    let message_imprint_der = encode_der_tlv(0x30, &imprint_inner);

    let nonce_der = encode_der_u64(nonce);
    let cert_req_der = encode_der_tlv(0x01, &[0xff]);

    let mut req_inner = Vec::new();
    req_inner.extend_from_slice(&version_der);
    req_inner.extend_from_slice(&message_imprint_der);
    req_inner.extend_from_slice(&nonce_der);
    req_inner.extend_from_slice(&cert_req_der);
    encode_der_tlv(0x30, &req_inner)
}

struct DerTlv<'a> {
    tag: u8,
    value: &'a [u8],
    next_offset: usize,
}

fn read_der_tlv<'a>(bytes: &'a [u8], offset: usize) -> Result<DerTlv<'a>, String> {
    if offset >= bytes.len() {
        return Err(format!("Unexpected end of DER input at offset {}", offset));
    }
    let tag = bytes[offset];
    if offset + 1 >= bytes.len() {
        return Err(format!("Truncated DER length at offset {}", offset + 1));
    }
    let first_len = bytes[offset + 1];
    let (len, value_start) = if (first_len & 0x80) == 0 {
        (first_len as usize, offset + 2)
    } else {
        let num_bytes = (first_len & 0x7f) as usize;
        if num_bytes == 0 || num_bytes > 4 || offset + 2 + num_bytes > bytes.len() {
            return Err(format!("Invalid DER length encoding at offset {}", offset + 1));
        }
        let mut l: usize = 0;
        for i in 0..num_bytes {
            l = (l << 8) | (bytes[offset + 2 + i] as usize);
        }
        (l, offset + 2 + num_bytes)
    };
    let next_offset = value_start
        .checked_add(len)
        .ok_or_else(|| "DER length overflow".to_string())?;
    if next_offset > bytes.len() {
        return Err("DER value extends beyond buffer".to_string());
    }
    Ok(DerTlv {
        tag,
        value: &bytes[value_start..next_offset],
        next_offset,
    })
}

fn decode_der_oid(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let first = bytes[0];
    let mut parts = vec![(first / 40) as u64, (first % 40) as u64];
    let mut val: u64 = 0;
    for &b in &bytes[1..] {
        val = (val << 7) | ((b & 0x7f) as u64);
        if (b & 0x80) == 0 {
            parts.push(val);
            val = 0;
        }
    }
    parts
        .into_iter()
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(".")
}

fn parse_asn1_time(tag: u8, bytes: &[u8]) -> Option<String> {
    let raw = std::str::from_utf8(bytes).ok()?;
    if tag == 0x18 {
        // GeneralizedTime: YYYYMMDDHHMMSS[.fff]Z
        let body = raw.strip_suffix('Z')?;
        let (main, frac) = match body.split_once('.') {
            Some((m, f)) => (m, Some(f)),
            None => (body, None),
        };
        if main.len() != 14 || !main.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let ms = match frac {
            Some(f) if f.bytes().all(|b| b.is_ascii_digit()) => {
                let mut padded = f.chars().take(3).collect::<String>();
                while padded.len() < 3 {
                    padded.push('0');
                }
                format!(".{}", padded)
            }
            Some(_) => return None,
            None => ".000".to_string(),
        };
        Some(format!(
            "{}-{}-{}T{}:{}:{}{}Z",
            &main[0..4],
            &main[4..6],
            &main[6..8],
            &main[8..10],
            &main[10..12],
            &main[12..14],
            ms
        ))
    } else if tag == 0x17 {
        // UTCTime: YYMMDDHHMMSSZ
        let main = raw.strip_suffix('Z')?;
        if main.len() != 12 || !main.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let yy: u32 = main[0..2].parse().ok()?;
        let yyyy = if yy >= 50 { 1900 + yy } else { 2000 + yy };
        Some(format!(
            "{}-{}-{}T{}:{}:{}.000Z",
            yyyy,
            &main[2..4],
            &main[4..6],
            &main[6..8],
            &main[8..10],
            &main[10..12]
        ))
    } else {
        None
    }
}

struct ParsedTsrInfo {
    gen_time: Option<String>,
    serial_number: String,
    cert_not_after: String,
    policy_oid: Option<String>,
    digest_matches: bool,
}

fn parse_rfc3161_timestamp_resp(
    der_bytes: &[u8],
    expected_digest32: &[u8; 32],
) -> Result<ParsedTsrInfo, String> {
    let root = read_der_tlv(der_bytes, 0)?;
    if root.tag != 0x30 {
        return Err("TimeStampResp is not a DER SEQUENCE".to_string());
    }
    let status_info = read_der_tlv(root.value, 0)?;
    if status_info.tag != 0x30 {
        return Err("TimeStampResp missing PKIStatusInfo SEQUENCE".to_string());
    }
    let status_val = read_der_tlv(status_info.value, 0)?;
    if status_val.tag != 0x02 || status_val.value.is_empty() {
        return Err("PKIStatusInfo missing status INTEGER".to_string());
    }
    let pki_status = status_val.value[status_val.value.len() - 1];
    if pki_status != 0 && pki_status != 1 {
        return Err(format!(
            "TSA rejected timestamp request (PKIStatus={})",
            pki_status
        ));
    }
    if status_info.next_offset >= root.value.len() {
        return Err("TimeStampResp missing timeStampToken".to_string());
    }

    let mut rand_serial = [0u8; 12];
    OsRng.fill_bytes(&mut rand_serial);
    let mut gen_time = None;
    let mut serial_number = hex::encode_upper(rand_serial);
    let mut policy_oid: Option<String> = None;
    let mut cert_not_after = format_iso_millis(Utc::now() + ChronoDuration::days(365));
    let mut digest_matches = false;

    let token_info = read_der_tlv(root.value, status_info.next_offset)?;
    let content_type = read_der_tlv(token_info.value, 0)?;
    let content_wrap = read_der_tlv(token_info.value, content_type.next_offset)?;
    let signed_data = read_der_tlv(content_wrap.value, 0)?;
    let sd_ver = read_der_tlv(signed_data.value, 0)?;
    let digest_algs = read_der_tlv(signed_data.value, sd_ver.next_offset)?;
    let encap_content = read_der_tlv(signed_data.value, digest_algs.next_offset)?;
    let e_content_type = read_der_tlv(encap_content.value, 0)?;

    if e_content_type.next_offset < encap_content.value.len() {
        let e_content_wrap = read_der_tlv(encap_content.value, e_content_type.next_offset)?;
        let e_content_octet = read_der_tlv(e_content_wrap.value, 0)?;
        let tst_info = read_der_tlv(e_content_octet.value, 0)?;
        let tst_ver = read_der_tlv(tst_info.value, 0)?;
        let policy_tlv = read_der_tlv(tst_info.value, tst_ver.next_offset)?;
        if policy_tlv.tag == 0x06 {
            policy_oid = Some(decode_der_oid(policy_tlv.value));
        }
        let imprint_tlv = read_der_tlv(tst_info.value, policy_tlv.next_offset)?;
        let alg_tlv = read_der_tlv(imprint_tlv.value, 0)?;
        let hashed_msg_tlv = read_der_tlv(imprint_tlv.value, alg_tlv.next_offset)?;
        if hashed_msg_tlv.tag == 0x04 {
            if hashed_msg_tlv.value != expected_digest32 {
                return Err("TSA response digest mismatch".to_string());
            }
            digest_matches = true;
        }
        let serial_tlv = read_der_tlv(tst_info.value, imprint_tlv.next_offset)?;
        if serial_tlv.tag == 0x02 && !serial_tlv.value.is_empty() {
            serial_number = hex::encode_upper(serial_tlv.value);
        }
        let gen_time_tlv = read_der_tlv(tst_info.value, serial_tlv.next_offset)?;
        if let Some(parsed_gen) = parse_asn1_time(gen_time_tlv.tag, gen_time_tlv.value) {
            gen_time = Some(parsed_gen);
        }
    }

    if encap_content.next_offset < signed_data.value.len() {
        if let Ok(next_tlv) = read_der_tlv(signed_data.value, encap_content.next_offset) {
            if next_tlv.tag == 0xa0 {
                if let Ok(cert_tlv) = read_der_tlv(next_tlv.value, 0) {
                    if cert_tlv.tag == 0x30 {
                        if let Ok(tbs) = read_der_tlv(cert_tlv.value, 0) {
                            if let Ok(mut cur) = read_der_tlv(tbs.value, 0) {
                                if cur.tag == 0xa0 {
                                    if let Ok(serial_c) = read_der_tlv(tbs.value, cur.next_offset) {
                                        cur = serial_c;
                                    }
                                }
                                if let Ok(sig_alg) = read_der_tlv(tbs.value, cur.next_offset) {
                                    if let Ok(issuer) =
                                        read_der_tlv(tbs.value, sig_alg.next_offset)
                                    {
                                        if let Ok(validity) =
                                            read_der_tlv(tbs.value, issuer.next_offset)
                                        {
                                            if validity.tag == 0x30 {
                                                if let Ok(not_before) =
                                                    read_der_tlv(validity.value, 0)
                                                {
                                                    if let Ok(not_after) = read_der_tlv(
                                                        validity.value,
                                                        not_before.next_offset,
                                                    ) {
                                                        if let Some(parsed_na) = parse_asn1_time(
                                                            not_after.tag,
                                                            not_after.value,
                                                        ) {
                                                            cert_not_after = parsed_na;
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(ParsedTsrInfo {
        gen_time,
        serial_number,
        cert_not_after,
        policy_oid,
        digest_matches,
    })
}

fn request_external_rfc3161_token(
    client: &Client,
    tsa: &TsaAuthorityDesc,
    digest32: &[u8; 32],
    entry_id: &str,
) -> Result<(Rfc3161TokenRecord, String, Vec<u8>), String> {
    let req_der = build_rfc3161_timestamp_req(digest32);
    let resp = client
        .post(tsa.url)
        .header("Content-Type", "application/timestamp-query")
        .header("Accept", "application/timestamp-reply")
        .header("User-Agent", USER_AGENT_TSA)
        .body(req_der)
        .send()
        .map_err(|e| format!("TSA {} request failed: {}", tsa.tsa, e))?;

    if !resp.status().is_success() {
        return Err(format!("TSA {} HTTP {}", tsa.tsa, resp.status()));
    }
    let resp_bytes = resp
        .bytes()
        .map_err(|e| format!("TSA {} read failed: {}", tsa.tsa, e))?
        .to_vec();
    if resp_bytes.len() < 16 || resp_bytes[0] != 0x30 {
        return Err(format!("TSA {} returned invalid DER response", tsa.tsa));
    }

    let parsed = parse_rfc3161_timestamp_resp(&resp_bytes, digest32)?;
    // Verifying would refuse a bad token later, when the moment to get a good one has passed.
    // One that can't be checked here (no OpenSSL) is kept.
    let checked = verify_tsr_signature(&hex::encode(digest32), &resp_bytes, test_tsa_roots().as_deref());
    if let Some((false, why)) = checked {
        return Err(format!("TSA {}: its timestamp failed its check: {}", tsa.tsa, one_line(&why)));
    }
    let filename = format!("{}-{}.tsr", entry_id, tsa.tsa);
    let record = Rfc3161TokenRecord {
        tsa: tsa.tsa.to_string(),
        token_ref: format!("blob://tsr/{}", filename),
        gen_time: parsed.gen_time.unwrap_or_else(now_iso),
        serial_number: parsed.serial_number,
        cert_not_after: parsed.cert_not_after,
        restamped_from: None,
        format: Some("rfc3161-cms-der".to_string()),
        signer_subject: Some(tsa.jurisdiction.to_string()),
        policy_oid: parsed.policy_oid,
    };

    Ok((record, filename, resp_bytes))
}

fn stamp_digest_external_tsas(
    client: &Client,
    entry_id: &str,
    stamp_digest: &str,
) -> (Vec<(Rfc3161TokenRecord, String, Vec<u8>)>, Vec<String>) {
    let hex_part = stamp_digest.strip_prefix("sha256:").unwrap_or(stamp_digest);
    let Ok(bytes) = hex::decode(hex_part) else {
        return (Vec::new(), vec!["Invalid sha256 digest".to_string()]);
    };
    let Ok(digest32): Result<[u8; 32], _> = bytes.try_into() else {
        return (Vec::new(), vec!["Digest is not 32 bytes".to_string()]);
    };

    let mut results = Vec::new();
    let mut errors = Vec::new();

    if let Some(test_url) = loopback_test_url("OAKE_TEST_TSA_URL") {
        let desc = TsaAuthorityDesc {
            tsa: "certum-eu",
            url: &test_url,
            jurisdiction: "Local Test TSA",
        };
        match request_external_rfc3161_token(client, &desc, &digest32, entry_id) {
            Ok(tok) => results.push(tok),
            Err(e) => errors.push(e),
        }
        return (results, errors);
    }

    match request_external_rfc3161_token(client, &PRIMARY_TSA_EU, &digest32, entry_id) {
        Ok(tok) => results.push(tok),
        Err(e) => errors.push(e),
    }

    match request_external_rfc3161_token(client, &SECONDARY_TSA_US, &digest32, entry_id) {
        Ok(tok) => results.push(tok),
        Err(e1) => {
            match request_external_rfc3161_token(
                client,
                &SECONDARY_TSA_FAILOVER_UK,
                &digest32,
                entry_id,
            ) {
                Ok(tok) => results.push(tok),
                Err(e2) => errors.push(format!("{}; {}", e1, e2)),
            }
        }
    }

    (results, errors)
}

// ============================================================================
// OpenTimestamps Binary Format, Merkle Batch & Polite Rate Guard
// ============================================================================

#[derive(Debug, Clone)]
struct MerkleStep {
    is_right: bool,
    sibling: [u8; 32],
}

#[derive(Debug, Clone)]
struct MerkleNode {
    hash: [u8; 32],
    members: Vec<String>,
}

fn encode_varint(mut value: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while value >= 0x80 {
        out.push(((value % 128) as u8) | 0x80);
        value /= 128;
    }
    out.push(value as u8);
    out
}

fn decode_varint_safe(buf: &[u8], offset: usize) -> Option<(usize, usize)> {
    let mut result: usize = 0;
    let mut multiplier: usize = 1;
    let mut pos = offset;
    while pos < buf.len() {
        let byte = buf[pos];
        pos += 1;
        let term = ((byte & 0x7f) as usize).checked_mul(multiplier)?;
        result = result.checked_add(term)?;
        if (byte & 0x80) == 0 {
            return Some((result, pos));
        }
        multiplier = multiplier.checked_mul(128)?;
    }
    None
}

fn build_merkle_batch(
    leaf_hashes: &[String],
) -> Result<(String, HashMap<String, Vec<MerkleStep>>), String> {
    let mut unique: Vec<String> = leaf_hashes
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    unique.sort();

    if unique.is_empty() {
        return Err("Cannot build Merkle batch with zero leaves".to_string());
    }

    let mut paths: HashMap<String, Vec<MerkleStep>> = HashMap::new();
    for leaf in &unique {
        paths.insert(leaf.clone(), Vec::new());
    }

    let mut level: Vec<MerkleNode> = unique
        .iter()
        .map(|leaf| {
            let hex_part = leaf.strip_prefix("sha256:").unwrap_or(leaf);
            let bytes = hex::decode(hex_part).map_err(|e| e.to_string())?;
            let arr: [u8; 32] = bytes
                .try_into()
                .map_err(|_| format!("Invalid 32-byte leaf hash: {}", leaf))?;
            Ok(MerkleNode {
                hash: arr,
                members: vec![leaf.clone()],
            })
        })
        .collect::<Result<Vec<_>, String>>()?;

    if level.len() == 1 {
        let only = &level[0];
        if let Some(steps) = paths.get_mut(&only.members[0]) {
            steps.push(MerkleStep {
                is_right: true,
                sibling: only.hash,
            });
        }
        let mut combined = Vec::with_capacity(64);
        combined.extend_from_slice(&only.hash);
        combined.extend_from_slice(&only.hash);
        let root_hash = sha256_prefixed(&combined);
        return Ok((root_hash, paths));
    }

    while level.len() > 1 {
        let mut next_level = Vec::new();
        let mut i = 0;
        while i < level.len() {
            let left = &level[i];
            let has_right = i + 1 < level.len();
            if has_right {
                let right = &level[i + 1];
                for m in &left.members {
                    if let Some(steps) = paths.get_mut(m) {
                        steps.push(MerkleStep {
                            is_right: true,
                            sibling: right.hash,
                        });
                    }
                }
                for m in &right.members {
                    if let Some(steps) = paths.get_mut(m) {
                        steps.push(MerkleStep {
                            is_right: false,
                            sibling: left.hash,
                        });
                    }
                }
                let mut combined = Vec::with_capacity(64);
                combined.extend_from_slice(&left.hash);
                combined.extend_from_slice(&right.hash);
                let mut members = left.members.clone();
                members.extend(right.members.iter().cloned());
                next_level.push(MerkleNode {
                    hash: sha256_bytes(&combined),
                    members,
                });
            } else {
                for m in &left.members {
                    if let Some(steps) = paths.get_mut(m) {
                        steps.push(MerkleStep {
                            is_right: true,
                            sibling: left.hash,
                        });
                    }
                }
                let mut combined = Vec::with_capacity(64);
                combined.extend_from_slice(&left.hash);
                combined.extend_from_slice(&left.hash);
                next_level.push(MerkleNode {
                    hash: sha256_bytes(&combined),
                    members: left.members.clone(),
                });
            }
            i += 2;
        }
        level = next_level;
    }

    let root_hash = format!("sha256:{}", hex::encode(level[0].hash));
    Ok((root_hash, paths))
}

fn build_merkle_and_nonce_ops(
    artifact_hash: &str,
    merkle_path: &[MerkleStep],
    batch_nonce16: &[u8; 16],
) -> Result<Vec<u8>, String> {
    let hex_part = artifact_hash
        .strip_prefix("sha256:")
        .unwrap_or(artifact_hash);
    let digest = hex::decode(hex_part).map_err(|e| e.to_string())?;
    if digest.len() != 32 {
        return Err("Artifact hash must be 32 bytes".to_string());
    }

    let mut out = Vec::new();
    out.extend_from_slice(&OTS_MAGIC);
    out.push(OTS_VERSION);
    out.push(OP_SHA256);
    out.extend_from_slice(&digest);

    for step in merkle_path {
        out.push(if step.is_right { OP_APPEND } else { OP_PREPEND });
        out.push(0x20);
        out.extend_from_slice(&step.sibling);
        out.push(OP_SHA256);
    }

    out.push(OP_APPEND);
    out.push(0x10);
    out.extend_from_slice(batch_nonce16);
    out.push(OP_SHA256);
    Ok(out)
}

fn compose_provisional_ots_bytes(
    artifact_hash: &str,
    merkle_path: &[MerkleStep],
    batch_nonce16: &[u8; 16],
    calendar_uri: &str,
) -> Result<Vec<u8>, String> {
    let mut out = build_merkle_and_nonce_ops(artifact_hash, merkle_path, batch_nonce16)?;
    let uri_bytes = calendar_uri.as_bytes();
    let mut payload = encode_varint(uri_bytes.len());
    payload.extend_from_slice(uri_bytes);

    out.push(OP_ATTESTATION);
    out.extend_from_slice(&TAG_PENDING_ATTESTATION);
    out.extend_from_slice(&encode_varint(payload.len()));
    out.extend_from_slice(&payload);
    Ok(out)
}

fn compose_live_calendar_ots_bytes(
    artifact_hash: &str,
    merkle_path: &[MerkleStep],
    batch_nonce16: &[u8; 16],
    calendar_response: &[u8],
) -> Result<Vec<u8>, String> {
    let mut out = build_merkle_and_nonce_ops(artifact_hash, merkle_path, batch_nonce16)?;
    out.extend_from_slice(calendar_response);
    Ok(out)
}

#[derive(Debug, Clone)]
struct OtsPendingAttestation {
    uri: String,
    commitment_hex: String,
    merkle_steps: usize,
    /// Byte range of the whole attestation (opcode, tag, payload), so a calendar's
    /// upgrade can replace exactly this attestation.
    att_start: usize,
    att_end: usize,
}

#[derive(Debug, Clone)]
struct OtsBitcoinAttestation {
    btc_block: u64,
    #[allow(dead_code)] // retained for future block-header cross-checks against a Bitcoin node
    root_hex: String,
    merkle_steps: usize,
}

struct OtsTreeParseResult {
    next_offset: usize,
    pending: Vec<OtsPendingAttestation>,
    bitcoin: Vec<OtsBitcoinAttestation>,
    error: Option<String>,
}

fn parse_single_branch(
    buf: &[u8],
    mut offset: usize,
    current: &[u8],
    merkle_steps: usize,
    depth: usize,
) -> OtsTreeParseResult {
    if offset >= buf.len() {
        return OtsTreeParseResult {
            next_offset: offset,
            pending: Vec::new(),
            bitcoin: Vec::new(),
            error: Some("OTS proof truncated".to_string()),
        };
    }

    let op_start = offset;
    let op = buf[offset];
    offset += 1;

    if op == OP_FORK {
        return parse_timestamp_tree(buf, offset - 1, current, merkle_steps, depth + 1);
    }

    if op == OP_APPEND || op == OP_PREPEND {
        let Some((len, next_off)) = decode_varint_safe(buf, offset) else {
            return OtsTreeParseResult {
                next_offset: offset,
                pending: Vec::new(),
                bitcoin: Vec::new(),
                error: Some("Invalid OTS operand length".to_string()),
            };
        };
        offset = next_off;
        if len < 1 || len > MAX_OTS_OPERAND_LENGTH || offset + len > buf.len() {
            return OtsTreeParseResult {
                next_offset: offset,
                pending: Vec::new(),
                bitcoin: Vec::new(),
                error: Some("Truncated or invalid OTS operand".to_string()),
            };
        }
        let operand = &buf[offset..offset + len];
        offset += len;
        let mut next_current = Vec::with_capacity(current.len() + operand.len());
        if op == OP_APPEND {
            next_current.extend_from_slice(current);
            next_current.extend_from_slice(operand);
        } else {
            next_current.extend_from_slice(operand);
            next_current.extend_from_slice(current);
        }
        return parse_timestamp_tree(buf, offset, &next_current, merkle_steps + 1, depth + 1);
    }

    if op == OP_SHA256 {
        let next_current = sha256_bytes(current);
        return parse_timestamp_tree(buf, offset, &next_current, merkle_steps + 1, depth + 1);
    }

    if op == OP_SHA1 || op == OP_RIPEMD160 {
        // Rare legacy opcodes in external calendars; treat step length cleanly as opaque 20-byte transition
        let next_current = [0u8; 20];
        return parse_timestamp_tree(buf, offset, &next_current, merkle_steps, depth + 1);
    }

    if op == OP_ATTESTATION {
        if offset + 8 > buf.len() {
            return OtsTreeParseResult {
                next_offset: offset,
                pending: Vec::new(),
                bitcoin: Vec::new(),
                error: Some("Truncated OTS attestation tag".to_string()),
            };
        }
        let tag = &buf[offset..offset + 8];
        offset += 8;
        let Some((payload_len, next_off)) = decode_varint_safe(buf, offset) else {
            return OtsTreeParseResult {
                next_offset: offset,
                pending: Vec::new(),
                bitcoin: Vec::new(),
                error: Some("Malformed OTS payload length".to_string()),
            };
        };
        offset = next_off;
        let payload_end = offset.saturating_add(payload_len);
        if payload_end > buf.len() {
            return OtsTreeParseResult {
                next_offset: offset,
                pending: Vec::new(),
                bitcoin: Vec::new(),
                error: Some("OTS payload past EOF".to_string()),
            };
        }

        if tag == TAG_PENDING_ATTESTATION {
            // The address must fill the payload exactly; its length is read from inside the
            // payload, never from the bytes after it.
            let payload = &buf[..payload_end];
            let uri = match decode_varint_safe(payload, offset) {
                Some((uri_len, uri_off)) if uri_len == payload_end - uri_off => {
                    String::from_utf8_lossy(&payload[uri_off..]).to_string()
                }
                _ => {
                    return OtsTreeParseResult {
                        next_offset: offset,
                        pending: Vec::new(),
                        bitcoin: Vec::new(),
                        error: Some("Malformed pending attestation".to_string()),
                    };
                }
            };
            return OtsTreeParseResult {
                next_offset: payload_end,
                pending: vec![OtsPendingAttestation {
                    uri,
                    commitment_hex: hex::encode(current),
                    merkle_steps,
                    att_start: op_start,
                    att_end: payload_end,
                }],
                bitcoin: Vec::new(),
                error: None,
            };
        }

        if tag == TAG_BITCOIN_ATTESTATION || tag == TAG_BITCOIN_ATTESTATION_ALT {
            let Some((btc_block, _)) = decode_varint_safe(&buf[..payload_end], offset) else {
                return OtsTreeParseResult {
                    next_offset: offset,
                    pending: Vec::new(),
                    bitcoin: Vec::new(),
                    error: Some("Malformed Bitcoin attestation".to_string()),
                };
            };
            let mut next_offset = payload_end;
            if buf.len() - payload_end >= OAKE_TRAILER_MARKER.len()
                && &buf[payload_end..payload_end + OAKE_TRAILER_MARKER.len()]
                    == OAKE_TRAILER_MARKER
            {
                next_offset = buf.len();
            }
            return OtsTreeParseResult {
                next_offset,
                pending: Vec::new(),
                bitcoin: vec![OtsBitcoinAttestation {
                    btc_block: btc_block as u64,
                    root_hex: hex::encode(current),
                    merkle_steps,
                }],
                error: None,
            };
        }

        return OtsTreeParseResult {
            next_offset: payload_end,
            pending: Vec::new(),
            bitcoin: Vec::new(),
            error: None,
        };
    }

    OtsTreeParseResult {
        next_offset: offset,
        pending: Vec::new(),
        bitcoin: Vec::new(),
        error: Some(format!("Unexpected OTS opcode 0x{:02x}", op)),
    }
}

/// Parses a whole timestamp tree on a thread with room for `MAX_OTS_TREE_DEPTH` levels of
/// recursion. The main thread on Windows has 1 MB of stack, which a long proof overflows.
fn parse_timestamp_tree_on_own_stack(
    buf: &[u8],
    offset: usize,
    current: &[u8],
) -> OtsTreeParseResult {
    let failed = || OtsTreeParseResult {
        next_offset: offset,
        pending: Vec::new(),
        bitcoin: Vec::new(),
        error: Some("Could not check the OTS proof".to_string()),
    };
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .stack_size(8 * 1024 * 1024)
            .spawn_scoped(scope, || parse_timestamp_tree(buf, offset, current, 0, 0))
            .ok()
            .and_then(|thread| thread.join().ok())
            .unwrap_or_else(failed)
    })
}

fn parse_timestamp_tree(
    buf: &[u8],
    offset: usize,
    current: &[u8],
    merkle_steps: usize,
    depth: usize,
) -> OtsTreeParseResult {
    if depth > MAX_OTS_TREE_DEPTH {
        return OtsTreeParseResult {
            next_offset: offset,
            pending: Vec::new(),
            bitcoin: Vec::new(),
            error: Some(OTS_TOO_LONG.to_string()),
        };
    }

    let mut pending = Vec::new();
    let mut bitcoin = Vec::new();
    let mut pos = offset;

    while pos < buf.len() && buf[pos] == OP_FORK {
        pos += 1;
        let branch = parse_single_branch(buf, pos, current, merkle_steps, depth);
        if branch.error.is_some() {
            return branch;
        }
        pending.extend(branch.pending);
        bitcoin.extend(branch.bitcoin);
        pos = branch.next_offset;
    }

    let final_res = parse_single_branch(buf, pos, current, merkle_steps, depth);
    if final_res.error.is_some() {
        return final_res;
    }
    pending.extend(final_res.pending);
    bitcoin.extend(final_res.bitcoin);

    OtsTreeParseResult {
        next_offset: final_res.next_offset,
        pending,
        bitcoin,
        error: None,
    }
}

fn extract_pending_from_continuation(
    calendar_digest32: &[u8; 32],
    continuation_bytes: &[u8],
) -> Vec<OtsPendingAttestation> {
    let tree = parse_timestamp_tree_on_own_stack(continuation_bytes, 0, calendar_digest32);
    if tree.error.is_some() || tree.next_offset != continuation_bytes.len() {
        return Vec::new();
    }
    tree.pending
}

struct OtsInspection {
    valid_header: bool,
    digest_matches: bool,
    /// The whole file reads as OpenTimestamps steps that end in a calendar or Bitcoin
    /// attestation, with nothing left over.
    well_formed: bool,
    /// It has more steps than are followed here, so its contents weren't checked.
    too_long: bool,
    steps: usize,
    pending: Vec<OtsPendingAttestation>,
    bitcoin: Vec<OtsBitcoinAttestation>,
}

fn inspect_ots_proof(ots_bytes: &[u8], expected_artifact_hash: &str) -> OtsInspection {
    if ots_bytes.len() < OTS_MAGIC.len() + 2 || ots_bytes[..OTS_MAGIC.len()] != OTS_MAGIC {
        return OtsInspection {
            valid_header: false,
            digest_matches: false,
            well_formed: false,
            too_long: false,
            steps: 0,
            pending: Vec::new(),
            bitcoin: Vec::new(),
        };
    }

    let Some((version, pos)) = decode_varint_safe(ots_bytes, OTS_MAGIC.len()) else {
        return OtsInspection {
            valid_header: true,
            digest_matches: false,
            well_formed: false,
            too_long: false,
            steps: 0,
            pending: Vec::new(),
            bitcoin: Vec::new(),
        };
    };
    if pos >= ots_bytes.len() {
        return OtsInspection {
            valid_header: true,
            digest_matches: false,
            well_formed: false,
            too_long: false,
            steps: 0,
            pending: Vec::new(),
            bitcoin: Vec::new(),
        };
    }
    let hash_op = ots_bytes[pos];
    let digest_start = pos + 1;
    if version != 1 || hash_op != OP_SHA256 || digest_start + 32 > ots_bytes.len() {
        return OtsInspection {
            valid_header: true,
            digest_matches: false,
            well_formed: false,
            too_long: false,
            steps: 0,
            pending: Vec::new(),
            bitcoin: Vec::new(),
        };
    }

    let initial_digest = &ots_bytes[digest_start..digest_start + 32];
    let expected_hex = expected_artifact_hash
        .strip_prefix("sha256:")
        .unwrap_or(expected_artifact_hash)
        .to_ascii_lowercase();
    let digest_matches = hex::encode(initial_digest) == expected_hex;

    let tree = parse_timestamp_tree_on_own_stack(ots_bytes, digest_start + 32, initial_digest);
    let well_formed = tree.error.is_none()
        && tree.next_offset == ots_bytes.len()
        && !(tree.pending.is_empty() && tree.bitcoin.is_empty());
    let steps = tree
        .bitcoin
        .first()
        .map(|b| b.merkle_steps)
        .or_else(|| tree.pending.first().map(|p| p.merkle_steps))
        .unwrap_or(0);

    OtsInspection {
        valid_header: true,
        digest_matches,
        well_formed,
        too_long: tree.error.as_deref() == Some(OTS_TOO_LONG),
        steps,
        pending: tree.pending,
        bitcoin: tree.bitcoin,
    }
}

fn load_ots_rate_guard(oake_home: &Path) -> OtsRateGuardState {
    let path = oake_home.join("ots-rate-guard.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<OtsRateGuardState>(&raw) {
            return parsed;
        }
    }
    OtsRateGuardState::default()
}

fn save_ots_rate_guard(oake_home: &Path, state: &OtsRateGuardState) {
    let _ = fs::create_dir_all(oake_home);
    let path = oake_home.join("ots-rate-guard.json");
    if let Ok(json_str) = serde_json::to_string_pretty(state) {
        let _ = fs::write(path, format!("{}\n", json_str));
    }
}

enum OtsSubmitOutcome {
    Success {
        calendar_host: String,
        commitment_hex: Option<String>,
        response_bytes: Vec<u8>,
    },
    RateLimited {
        retry_after_ms: u64,
        retry_until_ms: u64,
    },
    CalendarBackoff {
        retry_after_ms: u64,
        retry_until_ms: u64,
    },
    Failed {
        error: String,
        retry_until_ms: Option<u64>,
    },
}

fn submit_blinded_digest_to_calendars(
    client: &Client,
    oake_home: &Path,
    calendar_digest32: &[u8; 32],
) -> OtsSubmitOutcome {
    let mut guard = load_ots_rate_guard(oake_home);
    let now = now_ms();

    if let Some(last_submit) = guard.last_submit_ms {
        let elapsed = now.saturating_sub(last_submit);
        if elapsed < OTS_MIN_SUBMIT_INTERVAL_MS {
            guard.blocked_submit_floods += 1;
            save_ots_rate_guard(oake_home, &guard);
            let retry_after_ms = OTS_MIN_SUBMIT_INTERVAL_MS - elapsed;
            return OtsSubmitOutcome::RateLimited {
                retry_after_ms,
                retry_until_ms: last_submit.saturating_add(OTS_MIN_SUBMIT_INTERVAL_MS),
            };
        }
    }

    let mut last_error = "All OTS calendars are currently in circuit-breaker backoff".to_string();
    let mut tried_any = false;
    let mut earliest_backoff: Option<u64> = None;

    let test_override = loopback_test_url("OAKE_TEST_OTS_URL");
    let calendars: Vec<(String, String)> = if let Some(ref base) = test_override {
        vec![(
            base.clone(),
            "alice.btc.calendar.opentimestamps.org".to_string(),
        )]
    } else {
        OTS_CALENDARS
            .iter()
            .map(|(u, h)| ((*u).to_string(), (*h).to_string()))
            .collect()
    };

    for (base_url, host) in &calendars {
        let host_state = guard
            .host_backoffs
            .get(base_url.as_str())
            .cloned()
            .unwrap_or_default();
        if host_state.backoff_until_ms > now {
            earliest_backoff = Some(
                earliest_backoff
                    .map(|e| e.min(host_state.backoff_until_ms))
                    .unwrap_or(host_state.backoff_until_ms),
            );
            continue;
        }
        tried_any = true;

        guard.total_http_posts += 1;
        let endpoint = format!("{}/digest", base_url);
        match client
            .post(&endpoint)
            .header("Accept", "application/vnd.opentimestamps.v1")
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("User-Agent", USER_AGENT_OTS_SUBMIT)
            .body(calendar_digest32.to_vec())
            .send()
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 200 {
                    match resp.bytes() {
                        // Anything that isn't a receipt (such as a Wi-Fi sign-in page) would
                        // make a damaged proof, so it counts as a failed calendar.
                        Ok(bytes)
                            if !extract_pending_from_continuation(calendar_digest32, &bytes)
                                .is_empty() =>
                        {
                            let resp_vec = bytes.to_vec();
                            let pending = extract_pending_from_continuation(
                                calendar_digest32,
                                &resp_vec,
                            );
                            let commitment_hex =
                                pending.first().map(|p| p.commitment_hex.clone());

                            guard.last_submit_ms = Some(now);
                            guard.last_calendar_used = Some(base_url.clone());
                            guard.host_backoffs.insert(
                                base_url.clone(),
                                HostBackoffState {
                                    backoff_until_ms: 0,
                                    last_status: Some(200),
                                },
                            );
                            save_ots_rate_guard(oake_home, &guard);

                            return OtsSubmitOutcome::Success {
                                calendar_host: host.clone(),
                                commitment_hex,
                                response_bytes: resp_vec,
                            };
                        }
                        _ => {
                            guard.host_backoffs.insert(
                                base_url.clone(),
                                HostBackoffState {
                                    backoff_until_ms: now + OTS_CIRCUIT_BREAKER_MS,
                                    last_status: Some(200),
                                },
                            );
                            last_error = format!("No timestamp receipt in the response from {}", base_url);
                            save_ots_rate_guard(oake_home, &guard);
                        }
                    }
                } else {
                    guard.host_backoffs.insert(
                        base_url.clone(),
                        HostBackoffState {
                            backoff_until_ms: now + OTS_CIRCUIT_BREAKER_MS,
                            last_status: Some(status),
                        },
                    );
                    last_error = format!("HTTP {} from {}", status, base_url);
                    save_ots_rate_guard(oake_home, &guard);
                }
            }
            Err(e) => {
                guard.host_backoffs.insert(
                    base_url.clone(),
                    HostBackoffState {
                        backoff_until_ms: now + OTS_CIRCUIT_BREAKER_MS,
                        last_status: None,
                    },
                );
                last_error = e.to_string();
                save_ots_rate_guard(oake_home, &guard);
            }
        }
    }

    if !tried_any {
        if let Some(until) = earliest_backoff {
            return OtsSubmitOutcome::CalendarBackoff {
                retry_after_ms: until.saturating_sub(now),
                retry_until_ms: until,
            };
        }
    }

    let next_until = calendars
        .iter()
        .filter_map(|(u, _)| guard.host_backoffs.get(u.as_str()).map(|s| s.backoff_until_ms))
        .filter(|&u| u > now)
        .min();

    OtsSubmitOutcome::Failed {
        error: last_error,
        retry_until_ms: next_until,
    }
}

// ============================================================================
// Workspace Registry & Scanning
// ============================================================================

pub(crate) fn load_workspace_records() -> Result<Vec<StoredWorkspaceRecord>, String> {
    let oake_home = get_oake_home()?;
    let reg_path = oake_home.join("desktop-workspaces.json");
    if !reg_path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&reg_path)
        .map_err(|e| format!("Failed to read {}: {}", reg_path.display(), e))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str::<Vec<StoredWorkspaceRecord>>(&raw)
        .map_err(|e| format!("Failed to parse {}: {}", reg_path.display(), e))
}

pub(crate) fn save_workspace_records(records: &[StoredWorkspaceRecord]) -> Result<(), String> {
    let oake_home = get_oake_home()?;
    fs::create_dir_all(&oake_home)
        .map_err(|e| format!("Failed to create {}: {}", oake_home.display(), e))?;
    let reg_path = oake_home.join("desktop-workspaces.json");
    let serialized = format!(
        "{}\n",
        serde_json::to_string_pretty(records).map_err(|e| e.to_string())?
    );
    fs::write(&reg_path, serialized)
        .map_err(|e| format!("Failed to write {}: {}", reg_path.display(), e))
}

pub(crate) fn build_workspace_summary(rec: &StoredWorkspaceRecord) -> WorkspaceSummary {
    let root = Path::new(&rec.path);
    let name = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| rec.path.clone());

    if !root.is_dir() {
        return WorkspaceSummary {
            path: rec.path.clone(),
            name,
            exists: false,
            added_at: rec.added_at.clone(),
            total_files: 0,
            anchored_count: 0,
            modified_count: 0,
            untracked_count: 0,
            commit_count: 0,
            chain_valid: true,
            last_anchored_ts: None,
        };
    }

    // Metadata-only summary: avoid walking/hashing the entire workspace during `add_workspace`
    // and `list_workspaces` (snapshots maintain their own stat-cached tree and the Desktop UI
    // only reads `path`, `name`, and `exists` here).
    let root_canon = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let workspace_path = clean_path_string(&root_canon);
    let workspace_name = root_canon
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or(name);
    let index_path = root_canon.join(".oake").join("index.jsonl");
    let (commit_count, chain_valid, last_anchored_ts) = match read_local_index(&index_path) {
        Ok(rows) => {
            let valid = verify_index_chain(&rows);
            let last_ts = rows.last().map(|r| r.captured_ts.clone());
            (rows.len(), valid, last_ts)
        }
        Err(_) => (0, true, None),
    };

    WorkspaceSummary {
        path: workspace_path,
        name: workspace_name,
        exists: true,
        added_at: rec.added_at.clone(),
        total_files: 0,
        anchored_count: 0,
        modified_count: 0,
        untracked_count: 0,
        commit_count,
        chain_valid,
        last_anchored_ts,
    }
}

pub fn list_workspaces() -> Result<Vec<WorkspaceSummary>, String> {
    let records = load_workspace_records()?;
    Ok(records.iter().map(build_workspace_summary).collect())
}

pub fn add_workspace(path: String) -> Result<WorkspaceSummary, String> {
    let raw_path = expand_user_path(&path, dirs::home_dir().as_deref());
    if !raw_path.exists() || !raw_path.is_dir() {
        return Err(format!("Directory does not exist: {}", path));
    }
    let canonical = fs::canonicalize(&raw_path)
        .map_err(|e| format!("Failed to resolve {}: {}", raw_path.display(), e))?;
    let clean = clean_path_string(&canonical);

    let mut records = load_workspace_records()?;
    if let Some(existing) = records.iter().find(|r| r.path == clean) {
        return Ok(build_workspace_summary(existing));
    }

    let record = StoredWorkspaceRecord {
        path: clean,
        added_at: now_iso(),
    };
    records.push(record.clone());
    save_workspace_records(&records)?;
    Ok(build_workspace_summary(&record))
}

pub fn remove_workspace(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    let canonical_target = fs::canonicalize(trimmed)
        .map(|p| clean_path_string(&p))
        .unwrap_or_else(|_| trimmed.to_string());

    let mut records = load_workspace_records()?;
    records.retain(|r| r.path != trimmed && r.path != canonical_target);
    save_workspace_records(&records)
}

pub fn scan_workspace(path: String) -> Result<WorkspaceScanResult, String> {
    scan_workspace_ref(&path)
}

fn scan_workspace_ref(path: &str) -> Result<WorkspaceScanResult, String> {
    let root = PathBuf::from(path.trim());
    if !root.is_dir() {
        return Err(format!("Workspace directory not found: {}", path));
    }
    let root_canon = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let workspace_path = clean_path_string(&root_canon);
    let workspace_name = root_canon
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| workspace_path.clone());

    let index_path = root_canon.join(".oake").join("index.jsonl");
    let rows = read_local_index(&index_path)?;
    let chain_valid = verify_index_chain(&rows);

    // Map path_hint (both plain rel_path and sha256(rel_path)) -> latest LocalIndexRow,
    // and artifact_hash -> latest LocalIndexRow.
    let mut by_path_hint: HashMap<String, (&LocalIndexRow, Option<String>, Option<String>)> =
        HashMap::new();
    let mut by_hash: HashMap<String, &LocalIndexRow> = HashMap::new();
    let mut commits = Vec::with_capacity(rows.len());

    for row in &rows {
        by_hash.insert(row.artifact_hash.to_ascii_lowercase(), row);
        let bundle_abs = root_canon.join(&row.bundle_path);
        let entry_opt = read_entry_from_bundle_file(&bundle_abs);
        let path_hint = entry_opt
            .as_ref()
            .and_then(|e| e.metadata.path_hint.clone());
        let note = entry_opt.as_ref().and_then(|e| e.metadata.note.clone());

        if let Some(ref hint) = path_hint {
            by_path_hint.insert(hint.clone(), (row, path_hint.clone(), note.clone()));
        }

        let (tsa_ids, ots_calendar, btc_block) = proof_summary(entry_opt.as_ref());
        let stamp_digest = entry_opt
            .as_ref()
            .and_then(|e| stamped_digest(e).ok())
            .unwrap_or_else(|| row.artifact_hash.clone());

        commits.push(ProvenanceCommit {
            sequence: row.sequence,
            entry_id: row.entry_id.clone(),
            artifact_hash: row.artifact_hash.clone(),
            canonicalization: row.canonicalization.clone(),
            ots_status: row.ots_status.clone(),
            tsa_count: row.tsa_count,
            published_to: row.published_to.clone(),
            bundle_path: row.bundle_path.clone(),
            captured_ts: row.captured_ts.clone(),
            prev_entry_hash: row.prev_entry_hash.clone(),
            entry_hash: row.entry_hash.clone(),
            path_hint,
            file_label: None,
            note,
            tsa_names: tsa_ids.clone(),
            tsa_ids,
            ots_calendar,
            btc_block,
            stamp_digest,
        });
    }

    let abs_files = collect_workspace_files(&root_canon)?;
    let mut rel_to_hint_match: HashMap<String, String> = HashMap::new();
    let mut files = Vec::with_capacity(abs_files.len());

    let mut anchored_count = 0usize;
    let mut modified_count = 0usize;
    let mut untracked_count = 0usize;

    for abs in abs_files {
        let rel = abs.strip_prefix(&root_canon).unwrap_or(&abs);
        let rel_str = normalize_rel_path(rel);
        let hashed_hint = sha256_prefixed(rel_str.as_bytes());
        rel_to_hint_match.insert(rel_str.clone(), rel_str.clone());
        rel_to_hint_match.insert(hashed_hint.clone(), rel_str.clone());

        let matched_by_hint = by_path_hint
            .get(&rel_str)
            .or_else(|| by_path_hint.get(&hashed_hint))
            .map(|(row, _, _)| *row);

        let canon = if let Some(row) = matched_by_hint {
            row.canonicalization.clone()
        } else {
            infer_default_canon(None)?
        };

        let (artifact_hash, byte_size) = canonicalize_and_hash(&abs, &canon)?;
        let modified_ts = fs::metadata(&abs)
            .and_then(|m| m.modified())
            .map(|t| format_iso_millis(DateTime::<Utc>::from(t)))
            .unwrap_or_else(|_| now_iso());

        let (status, latest_row) = if let Some(row) = matched_by_hint {
            if row.artifact_hash.eq_ignore_ascii_case(&artifact_hash) {
                anchored_count += 1;
                ("anchored".to_string(), Some(row))
            } else {
                modified_count += 1;
                ("modified".to_string(), Some(row))
            }
        } else if let Some(row) = by_hash.get(&artifact_hash.to_ascii_lowercase()) {
            anchored_count += 1;
            ("anchored".to_string(), Some(*row))
        } else {
            untracked_count += 1;
            ("untracked".to_string(), None)
        };

        let name = abs
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| rel_str.clone());

        files.push(WorkspaceFileEntry {
            relative_path: rel_str,
            name,
            artifact_kind: infer_artifact_kind(&abs).to_string(),
            canonicalization: canon,
            artifact_hash,
            byte_size,
            modified_ts,
            status,
            latest_entry_id: latest_row.map(|r| r.entry_id.clone()),
            latest_anchored_ts: latest_row.map(|r| r.captured_ts.clone()),
            ots_status: latest_row.map(|r| r.ots_status.clone()),
            tsa_count: latest_row.map(|r| r.tsa_count).unwrap_or(0),
            published_to: latest_row.and_then(|r| r.published_to.clone()),
        });
    }

    for commit in &mut commits {
        if let Some(ref hint) = commit.path_hint {
            if let Some(rel) = rel_to_hint_match.get(hint) {
                commit.file_label = Some(rel.clone());
            }
        }
    }
    commits.reverse();

    let counts = WorkspaceCounts {
        total: files.len(),
        untracked: untracked_count,
        modified: modified_count,
        anchored: anchored_count,
        commits: commits.len(),
    };

    Ok(WorkspaceScanResult {
        workspace_path,
        workspace_name,
        files,
        commits,
        chain_valid,
        counts,
    })
}

// ============================================================================
// Anchor Files (Local Ed25519 + RFC 3161 TSAs + Batched OTS + .oake.zip)
// ============================================================================

pub(crate) struct PreparedFilePayload {
    pub(crate) relative_path: String,
    pub(crate) artifact_hash: String,
    pub(crate) canonicalization: String,
    pub(crate) client_ts: String,
    pub(crate) signature: String,
    pub(crate) artifact_kind: String,
    pub(crate) byte_size: u64,
}

/// Where one captured file sits in the chain. Fixed before its timestamps are requested,
/// because version 3 timestamps cover the sequence and previous entry hash.
struct ChainPlan {
    entry_id: String,
    received_ts: String,
    sequence: u64,
    prev_entry_hash: String,
    entry_hash: String,
    metadata: EntryMetadata,
    stamp_digest: String,
}

pub fn anchor_files(
    workspace_path: String,
    relative_paths: Vec<String>,
    canon_override: Option<String>,
    note: Option<String>,
    offline: bool,
) -> Result<AnchorBatchResult, String> {
    if relative_paths.is_empty() {
        return Err("Select at least one file to anchor.".to_string());
    }

    let root = PathBuf::from(workspace_path.trim());
    if !root.is_dir() {
        return Err(format!("Workspace directory not found: {}", workspace_path));
    }
    let root_canon = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let clean_workspace = clean_path_string(&root_canon);
    let repo_name = root_canon
        .file_name()
        .map(|s| s.to_string_lossy().to_string());

    if let Some(ref c) = canon_override {
        if !c.trim().is_empty() {
            validate_canon_method(c.trim())?;
        }
    }

    let (_, signing_key, _) = load_or_create_identity_internal()?;

    let mut prepared = Vec::with_capacity(relative_paths.len());
    let mut seen_rel = HashSet::new();
    for rel_raw in relative_paths {
        let abs = resolve_safe_workspace_file(&root_canon, &rel_raw)?;
        let rel = normalize_rel_path(abs.strip_prefix(&root_canon).unwrap_or(&abs));
        if !seen_rel.insert(rel.clone()) {
            continue;
        }
        let canon = infer_default_canon(canon_override.as_deref())?;
        let (artifact_hash, byte_size) = canonicalize_and_hash(&abs, &canon)?;
        let client_ts = now_iso();
        let signature = sign_artifact_payload(&signing_key, &artifact_hash, &canon, &client_ts);
        let artifact_kind = infer_artifact_kind(&abs).to_string();

        prepared.push(PreparedFilePayload {
            relative_path: rel,
            artifact_hash,
            canonicalization: canon,
            client_ts,
            signature,
            artifact_kind,
            byte_size,
        });
    }

    anchor_prepared(&root_canon, clean_workspace, repo_name, prepared, note, offline)
}

/// Signs, timestamps and records already hashed payloads in the workspace's chain.
/// Shared by file anchoring and snapshot anchoring.
pub(crate) fn anchor_prepared(
    root_canon: &Path,
    clean_workspace: String,
    repo_name: Option<String>,
    prepared: Vec<PreparedFilePayload>,
    note: Option<String>,
    offline: bool,
) -> Result<AnchorBatchResult, String> {
    let oake_home = get_oake_home()?;
    let (identity, _signing_key, _) = load_or_create_identity_internal()?;
    let empty_files: Vec<String> = prepared
        .iter()
        .filter(|p| p.byte_size == 0)
        .map(|p| p.relative_path.clone())
        .collect();

    // Each file's place in the signing key's chain is fixed before any timestamp is requested,
    // because version 3 timestamps cover the sequence and previous entry hash.
    let oake_dir = root_canon.join(".oake");
    let proofs_dir = oake_dir.join("proofs");
    let index_path = oake_dir.join("index.jsonl");
    ensure_local_repo_dirs(root_canon)?;
    // Validate `.oake/index.jsonl` (refusing symlinks or corrupt JSON) before advancing the key chain.
    let _ = read_local_index(&index_path)?;

    let clean_note = note
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty());

    let chain_plans = with_key_chain_reservation(
        &oake_home,
        &identity.pubkey,
        root_canon,
        |mut head_seq, head_hash_init| {
            let mut head_hash = head_hash_init.to_string();
            let mut last_entry_id: Option<String> = None;
            let mut plans: Vec<ChainPlan> = Vec::with_capacity(prepared.len());
            for item in &prepared {
                let ts_ms = now_ms();
                let received_ts = Utc
                    .timestamp_millis_opt(ts_ms as i64)
                    .single()
                    .map(format_iso_millis)
                    .unwrap_or_else(now_iso);
                let entry_id = generate_ulid_at(ts_ms);
                let sequence = head_seq + 1;
                let prev_entry_hash = head_hash.clone();
                let path_hint = sha256_prefixed(item.relative_path.as_bytes());
                let metadata = EntryMetadata {
                    repo: repo_name.clone(),
                    path_hint: Some(path_hint),
                    artifact_kind: Some(item.artifact_kind.clone()),
                    byte_size: Some(item.byte_size),
                    origin: Some("standalone-cli".to_string()),
                    note: clean_note.clone(),
                };

                let mut core_map = Map::new();
                core_map.insert("entry_id".to_string(), json!(entry_id));
                core_map.insert("sequence".to_string(), json!(sequence));
                core_map.insert("prev_entry_hash".to_string(), json!(prev_entry_hash));
                core_map.insert("user_pubkey".to_string(), json!(identity.pubkey));
                core_map.insert("artifact_hash".to_string(), json!(item.artifact_hash));
                core_map.insert(
                    "canonicalization".to_string(),
                    json!(item.canonicalization),
                );
                core_map.insert("signature".to_string(), json!(item.signature));
                core_map.insert("client_ts".to_string(), json!(item.client_ts));
                core_map.insert("received_ts".to_string(), json!(received_ts));
                core_map.insert("capture_source".to_string(), json!("manual"));
                core_map.insert(
                    "metadata".to_string(),
                    serde_json::to_value(&metadata).map_err(|e| e.to_string())?,
                );
                let entry_hash = compute_entry_chain_hash(&Value::Object(core_map));
                let stamp_digest = sha256_prefixed(
                    stamp_payload(
                        STAMP_VERSION,
                        &item.artifact_hash,
                        &item.canonicalization,
                        &item.client_ts,
                        &identity.pubkey,
                        &item.signature,
                        Some((sequence, prev_entry_hash.as_str())),
                    )
                    .as_bytes(),
                );
                head_seq = sequence;
                head_hash = entry_hash.clone();
                last_entry_id = Some(entry_id.clone());
                plans.push(ChainPlan {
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

    let leaf_hashes: Vec<String> = chain_plans.iter().map(|p| p.stamp_digest.clone()).collect();
    let (merkle_root, merkle_paths) = build_merkle_batch(&leaf_hashes)?;

    let mut batch_nonce16 = [0u8; 16];
    OsRng.fill_bytes(&mut batch_nonce16);
    let batch_id = format!("local-{}", generate_ulid_at(now_ms()));

    let root_hex = merkle_root.strip_prefix("sha256:").unwrap_or(&merkle_root);
    let root_bytes = hex::decode(root_hex).map_err(|e| e.to_string())?;
    let mut cal_input = Vec::with_capacity(48);
    cal_input.extend_from_slice(&root_bytes);
    cal_input.extend_from_slice(&batch_nonce16);
    let calendar_digest32 = sha256_bytes(&cal_input);

    let client = if offline {
        None
    } else {
        Some(build_http_client(HTTP_TIMEOUT_SECS, false)?)
    };

    let mut warnings = Vec::new();
    let mut ots_rate_limited = false;
    let mut ots_retry_after_secs = None;
    let mut ots_reason: Option<String> = if offline { Some("offline".to_string()) } else { None };
    let mut ots_retry_until_ms: Option<u64> = None;
    let mut ots_error: Option<String> = None;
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
            OtsSubmitOutcome::RateLimited {
                retry_after_ms,
                retry_until_ms,
            } => {
                ots_rate_limited = true;
                let secs = retry_after_ms.div_ceil(1000);
                ots_retry_after_secs = Some(secs);
                ots_retry_until_ms = Some(retry_until_ms);
                ots_reason = Some("cooldown".to_string());
                warnings.push(format!(
                    "OTS calendar cooldown active ({}s remaining) — stored provisional .ots locally.",
                    secs
                ));
            }
            OtsSubmitOutcome::CalendarBackoff {
                retry_after_ms,
                retry_until_ms,
            } => {
                ots_rate_limited = true;
                let secs = retry_after_ms.div_ceil(1000);
                ots_retry_after_secs = Some(secs);
                ots_retry_until_ms = Some(retry_until_ms);
                ots_reason = Some("calendar_backoff".to_string());
                warnings.push(format!(
                    "OTS calendars temporarily in backoff ({}s remaining) — stored provisional .ots locally.",
                    secs
                ));
            }
            OtsSubmitOutcome::Failed {
                error,
                retry_until_ms,
            } => {
                ots_reason = Some("calendar_unreachable".to_string());
                ots_retry_until_ms = retry_until_ms;
                ots_retry_after_secs =
                    retry_until_ms.map(|u| u.saturating_sub(now_ms()).div_ceil(1000));
                ots_error = Some(error.clone());
                warnings.push(format!(
                    "OTS calendar unreachable ({}) — stored provisional .ots locally.",
                    error
                ));
            }
        }
    }

    let mut anchored_entries = Vec::with_capacity(prepared.len());

    for (item, plan) in prepared.iter().zip(chain_plans) {
        let ChainPlan {
            entry_id,
            received_ts,
            sequence,
            prev_entry_hash,
            entry_hash,
            metadata,
            stamp_digest,
        } = plan;

        let tsr_results = if let Some(ref http) = client {
            let (tokens, tsa_errs) =
                stamp_digest_external_tsas(http, &entry_id, &stamp_digest);
            if tokens.is_empty() && !tsa_errs.is_empty() {
                warnings.push(format!(
                    "No timestamp from the external RFC 3161 TSAs for {}: {}",
                    item.relative_path,
                    tsa_errs.join("; ")
                ));
            }
            tokens
        } else {
            Vec::new()
        };

        let merkle_path = merkle_paths
            .get(&stamp_digest)
            .map(|v| v.as_slice())
            .unwrap_or(&[]);

        let (ots_blob, ots_record) = if let Some((ref host, ref commitment, ref resp_bytes)) =
            live_ots_result
        {
            let blob = compose_live_calendar_ots_bytes(
                &stamp_digest,
                merkle_path,
                &batch_nonce16,
                resp_bytes,
            )?;
            let rec = OtsRecord {
                status: "pending".to_string(),
                proof_ref: format!("blob://ots/{}.ots", entry_id),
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
                &stamp_digest,
                merkle_path,
                &batch_nonce16,
                &provisional_uri,
            )?;
            let rec = OtsRecord {
                status: "provisional".to_string(),
                proof_ref: format!("blob://ots/{}.ots", entry_id),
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
        let tsa_names: Vec<String> = rfc3161_records.iter().map(|r| r.tsa.clone()).collect();

        let entry = LedgerEntry {
            entry_id: entry_id.clone(),
            user_pubkey: identity.pubkey.clone(),
            artifact_hash: item.artifact_hash.clone(),
            canonicalization: item.canonicalization.clone(),
            signature: item.signature.clone(),
            client_ts: item.client_ts.clone(),
            received_ts: received_ts.clone(),
            stamp: Some(STAMP_VERSION.to_string()),
            rfc3161_tokens: rfc3161_records,
            ots: ots_record.clone(),
            capture_source: "manual".to_string(),
            metadata,
            chain: ChainRecord {
                sequence,
                prev_entry_hash: prev_entry_hash.clone(),
                entry_hash: entry_hash.clone(),
            },
        };

        let zip_bytes = build_bundle_zip_bytes(&entry, &tsr_blobs, &ots_blob)?;
        let bundle_filename = format!("{}.oake.zip", entry_id);
        let bundle_abs = proofs_dir.join(&bundle_filename);
        write_new_file(&bundle_abs, &zip_bytes)?;

        let rel_bundle_path = format!(".oake/proofs/{}", bundle_filename);
        let index_row = LocalIndexRow {
            sequence,
            prev_entry_hash,
            entry_hash: entry_hash.clone(),
            entry_id: entry_id.clone(),
            user_pubkey: Some(identity.pubkey.clone()),
            artifact_hash: item.artifact_hash.clone(),
            canonicalization: item.canonicalization.clone(),
            ots_status: ots_record.status.clone(),
            tsa_count: tsa_names.len(),
            published_to: None,
            bundle_path: rel_bundle_path.clone(),
            captured_ts: received_ts.clone(),
        };
        append_local_index_row(&oake_home, &index_path, &index_row)?;

        anchored_entries.push(AnchoredEntryResult {
            relative_path: item.relative_path.clone(),
            entry_id,
            sequence,
            artifact_hash: item.artifact_hash.clone(),
            canonicalization: item.canonicalization.clone(),
            ots_status: ots_record.status,
            tsa_count: tsa_names.len(),
            tsas: tsa_names,
            bundle_path: rel_bundle_path,
            captured_ts: received_ts,
        });
    }

    let (ots_mode, ots_calendar) = if let Some((host, _, _)) = live_ots_result {
        ("pending".to_string(), host)
    } else if offline {
        (
            "offline".to_string(),
            "alice.btc.calendar.opentimestamps.org".to_string(),
        )
    } else {
        (
            "provisional".to_string(),
            "alice.btc.calendar.opentimestamps.org".to_string(),
        )
    };

    Ok(AnchorBatchResult {
        workspace_path: clean_workspace,
        batch_id,
        merkle_root,
        ots_mode,
        ots_calendar,
        ots_rate_limited,
        ots_retry_after_secs,
        ots_reason,
        ots_retry_until_ms,
        ots_error,
        anchored_count: anchored_entries.len(),
        warnings,
        empty_files,
        entries: anchored_entries,
    })
}

// ============================================================================
// Offline/Local Proof Bundle Verification
// ============================================================================

/// Checks that a timestamp token is for this digest, signed by a timestamp certificate that leads to
/// a trusted root, as of the time written in it. `roots` replaces the shipped roots.
/// `None` means this computer could not check it.
fn verify_tsr_signature(digest_hex: &str, tsr_bytes: &[u8], roots: Option<&Path>) -> Option<(bool, String)> {
    let digest: [u8; 32] = hex::decode(digest_hex).ok()?.try_into().ok()?;
    let parsed = match parse_rfc3161_timestamp_resp(tsr_bytes, &digest) {
        Ok(parsed) if parsed.digest_matches => parsed,
        Ok(_) => return Some((false, "The timestamp is for a different digest".to_string())),
        Err(e) => return Some((false, e)),
    };
    let signed_at = parsed
        .gen_time
        .and_then(|time| DateTime::parse_from_rfc3339(&time).ok());
    let Some(signed_at) = signed_at else {
        return Some((false, "The timestamp has no readable time".to_string()));
    };
    let roots_pem = match roots {
        Some(path) => fs::read_to_string(path).ok()?,
        None => TSA_ROOTS_PEM.to_string(),
    };
    check_token(digest_hex, &digest, tsr_bytes, signed_at.timestamp(), &roots_pem)
}

/// Windows has no OpenSSL of its own, so its built-in cryptography is used.
#[cfg(windows)]
fn check_token(_digest_hex: &str, digest: &[u8], tsr_bytes: &[u8], signed_at: i64, roots_pem: &str) -> Option<(bool, String)> {
    let roots = pem_certificates(roots_pem)?;
    crate::win_tsr::verify(digest, timestamp_token_der(tsr_bytes)?, signed_at, &roots)
}

#[cfg(windows)]
fn pem_certificates(pem: &str) -> Option<Vec<Vec<u8>>> {
    pem.split("-----BEGIN CERTIFICATE-----")
        .skip(1)
        .map(|block| {
            let body = block.split("-----END CERTIFICATE-----").next()?;
            base64_decode(&body.split_whitespace().collect::<String>()).ok()
        })
        .collect()
}

/// The signed token inside a TimeStampResp.
#[cfg(windows)]
fn timestamp_token_der(response: &[u8]) -> Option<&[u8]> {
    let root = read_der_tlv(response, 0).ok()?;
    let status = read_der_tlv(root.value, 0).ok()?;
    let token = read_der_tlv(root.value, status.next_offset).ok()?;
    root.value.get(status.next_offset..token.next_offset)
}

#[cfg(not(windows))]
/// LibreSSL, which macOS ships, cannot check certificates as of the signing time and cannot follow
/// these chains, so it is not used. Neither is OpenSSL before 1.1.0, which has no `-attime` here.
/// `OAKE_OPENSSL` names a program to use instead.
fn find_openssl() -> Option<String> {
    let candidates = match std::env::var("OAKE_OPENSSL") {
        Ok(explicit) => vec![explicit],
        Err(_) => ["/opt/homebrew/bin/openssl", "/usr/local/bin/openssl", "openssl"]
            .map(String::from)
            .to_vec(),
    };
    candidates.into_iter().find(|bin| {
        Command::new(bin)
            .arg("version")
            .output()
            .is_ok_and(|out| out.status.success() && checks_at_signing_time(&String::from_utf8_lossy(&out.stdout)))
    })
}

#[cfg(not(windows))]
fn checks_at_signing_time(version: &str) -> bool {
    let Some(number) = version.strip_prefix("OpenSSL ") else { return false };
    let mut parts = number.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0)) >= (1, 1)
}

#[cfg(not(windows))]
fn check_token(digest_hex: &str, _digest: &[u8], tsr_bytes: &[u8], signed_at: i64, roots_pem: &str) -> Option<(bool, String)> {
    let bin = find_openssl()?;
    let at_time = signed_at.to_string();

    let tmp_dir = std::env::temp_dir().join(format!("oake-tsr-{}", generate_ulid_at(now_ms())));
    fs::create_dir_all(&tmp_dir).ok()?;
    let tmp_tsr = tmp_dir.join("token.tsr");
    let ca_file = tmp_dir.join("roots.pem");
    let res = if fs::write(&tmp_tsr, tsr_bytes).is_ok() && fs::write(&ca_file, roots_pem).is_ok() {
        Command::new(bin)
            .args(["ts", "-verify", "-digest", digest_hex, "-in"])
            .arg(&tmp_tsr)
            .arg("-CAfile")
            .arg(&ca_file)
            .args(["-attime", &at_time])
            .output()
            .ok()
            .and_then(|output| {
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let ok = output.status.success() && stdout.contains("Verification: OK");
                // Without this line it never got to checking the token, so it says nothing about it.
                if !ok && !stdout.contains("Verification: FAILED") && !stderr.contains("Verification: FAILED") {
                    return None;
                }
                let msg = if ok {
                    "Verification: OK".to_string()
                } else if !stderr.is_empty() {
                    stderr
                } else {
                    stdout
                };
                Some((ok, msg))
            })
    } else {
        None
    };
    let _ = fs::remove_dir_all(&tmp_dir);
    res
}

/// Decide what a bundle actually proves. Anything that could not be checked
/// counts as missing, never as passed.
fn assess_bundle(
    signature_signed: bool,
    signature_valid: bool,
    key_bound: bool,
    file_matches: Option<bool>,
    ots_ok: bool,
    token_error: bool,
    tokens: &[TsrCheckSummary],
    btc_block: Option<u64>,
) -> (&'static str, String) {
    let failure = if signature_signed && !signature_valid {
        Some("The author signature is invalid.")
    } else if file_matches == Some(false) {
        Some("The original file does not match this proof.")
    } else if !ots_ok {
        Some("proof.ots is missing, damaged, or for a different file.")
    } else if token_error || tokens.iter().any(|t| t.openssl_verified == Some(false)) {
        Some("A timestamp token failed verification.")
    } else {
        None
    };
    if let Some(reason) = failure {
        return ("failed", reason.to_string());
    }

    let checked = tokens.iter().filter(|t| t.openssl_verified == Some(true)).count();
    let mut notes = Vec::new();
    notes.push(if signature_signed {
        "Signature: valid.".to_string()
    } else {
        "Signature: none.".to_string()
    });
    notes.push(
        if key_bound {
            "Key: covered by the timestamps."
        } else {
            "Key: not covered by the timestamps (older proof), so they date the file only."
        }
        .to_string(),
    );
    notes.push(match file_matches {
        Some(_) => "File: matches.".to_string(),
        None => "File: not checked.".to_string(),
    });
    let all_checked = checked > 0 && checked == tokens.len();
    notes.push(if all_checked {
        format!("Timestamp: {} token(s) verified.", checked)
    } else if checked > 0 {
        format!(
            "Timestamp: {} of {} token(s) verified; the rest could not be checked on this computer.",
            checked,
            tokens.len()
        )
    } else if tokens.is_empty() {
        "Timestamp: no token in this proof.".to_string()
    } else {
        "Timestamp: token signature could not be verified on this computer.".to_string()
    });
    for token in tokens.iter().filter(|t| t.openssl_verified == Some(true)) {
        if let Some(ref time) = token.gen_time {
            let tsa = token.tsa.as_deref().unwrap_or(&token.filename);
            notes.push(format!("Timestamped: {time} ({tsa})."));
        }
    }
    notes.push(match btc_block {
        Some(block) => format!(
            "Bitcoin: block {} is claimed but not checked against Bitcoin (use `ots verify`).",
            block
        ),
        None => "Bitcoin: no confirmed block.".to_string(),
    });

    let verdict = if signature_signed && all_checked {
        "verified"
    } else {
        "incomplete"
    };
    (verdict, notes.join("\n"))
}

pub fn verify_bundle(
    bundle_path: String,
    original_file_path: Option<String>,
) -> Result<BundleVerifyResult, String> {
    verify_bundle_with_options(
        Path::new(&bundle_path),
        original_file_path.as_deref().map(Path::new),
        None,
        None,
    )
}

/// `roots` replaces the shipped timestamp roots.
#[cfg(test)]
fn verify_bundle_with_roots(
    bundle_path: String,
    original_file_path: Option<String>,
    roots: Option<&Path>,
) -> Result<BundleVerifyResult, String> {
    verify_bundle_with_options(
        Path::new(&bundle_path),
        original_file_path.as_deref().map(Path::new),
        None,
        roots,
    )
}

/// Verifies a `.oake.zip` proof bundle with optional file check, canonicalization override,
/// and custom timestamp CA root file (`--ca-file`).
pub fn verify_bundle_with_options(
    bundle_path: &Path,
    original_file_path: Option<&Path>,
    canon_override: Option<&str>,
    roots: Option<&Path>,
) -> Result<BundleVerifyResult, String> {
    let bundle_path_str = bundle_path.to_string_lossy().to_string();
    let abs_bundle = expand_user_path(&bundle_path_str, dirs::home_dir().as_deref());
    if !abs_bundle.is_file() {
        return Err(format!("Proof bundle not found: {}", bundle_path.display()));
    }
    if let Some(ca_path) = roots {
        if !ca_path.is_file() {
            return Err(format!("Root file not found: {}", ca_path.display()));
        }
    }
    let zip_bytes = fs::read(&abs_bundle)
        .map_err(|e| format!("Failed to read {}: {}", abs_bundle.display(), e))?;
    let files = read_zip_entries_limited(&zip_bytes, &bundle_path_str)?;

    let entry_raw = files
        .get("entry.json")
        .ok_or_else(|| "Invalid proof bundle: missing entry.json".to_string())?;
    let entry: LedgerEntry = serde_json::from_slice(entry_raw)
        .map_err(|e| format!("Invalid entry.json in bundle: {}", e))?;

    let stamp_digest = stamped_digest(&entry)?;
    let key_bound = matches!(
        entry.stamp.as_deref(),
        Some(STAMP_VERSION_V2) | Some(STAMP_VERSION)
    );
    let chain_bound = entry.stamp.as_deref() == Some(STAMP_VERSION);

    let (signature_signed, signature_valid) = verify_ed25519_signature(
        &entry.user_pubkey,
        &entry.signature,
        &entry.artifact_hash,
        &entry.canonicalization,
        &entry.client_ts,
    );

    let (file_checked, file_matches) = match original_file_path {
        Some(orig) if !orig.to_string_lossy().trim().is_empty() => {
            let orig_str = orig.to_string_lossy().to_string();
            let orig_path = expand_user_path(&orig_str, dirs::home_dir().as_deref());
            if !orig_path.is_file() {
                return Err(format!("Original file not found: {}", orig.display()));
            }
            let canon = match canon_override {
                Some(c) if !c.trim().is_empty() => {
                    validate_canon_method(c.trim())?;
                    c.trim().to_string()
                }
                _ => {
                    if entry.canonicalization.is_empty() {
                        "raw-bytes/v1".to_string()
                    } else {
                        entry.canonicalization.clone()
                    }
                }
            };
            let (computed_hash, _) = canonicalize_and_hash(&orig_path, &canon)?;
            (
                true,
                Some(computed_hash.eq_ignore_ascii_case(&entry.artifact_hash)),
            )
        }
        _ => (false, None),
    };

    let ots_present = files.contains_key("proof.ots");
    let (
        ots_header_valid,
        ots_digest_matches,
        ots_well_formed,
        ots_too_long,
        ots_steps,
        ots_btc_block,
        ots_btc_root,
        ots_calendar,
        ots_pending_uri,
    ) = if let Some(ots_bytes) = files.get("proof.ots") {
        let check = inspect_ots_proof(ots_bytes, &stamp_digest);
        let btc_att = check.bitcoin.first();
        let btc = btc_att.map(|b| b.btc_block);
        let btc_root = btc_att.map(|b| b.root_hex.clone());
        let pending_uri = check.pending.first().map(|p| p.uri.clone());
        let cal = pending_uri.clone().or_else(|| {
            if entry.ots.calendar.is_empty() {
                None
            } else {
                Some(entry.ots.calendar.clone())
            }
        });
        (
            check.valid_header,
            check.digest_matches,
            check.well_formed,
            check.too_long,
            check.steps,
            btc,
            btc_root,
            cal,
            pending_uri,
        )
    } else {
        (false, false, false, false, 0, None, None, None, None)
    };

    let ots_root_matches_entry = match (&ots_btc_root, &entry.ots.btc_merkle_root) {
        (Some(actual), Some(expected)) => {
            format!("sha256:{}", actual).eq_ignore_ascii_case(expected)
        }
        _ => true,
    };

    let digest_hex = stamp_digest
        .strip_prefix("sha256:")
        .unwrap_or(&stamp_digest)
        .to_ascii_lowercase();
    let expected_digest_arr: Option<[u8; 32]> = hex::decode(&digest_hex)
        .ok()
        .and_then(|v| v.try_into().ok());

    #[cfg(windows)]
    let openssl_available = true;
    #[cfg(not(windows))]
    let openssl_available = find_openssl().is_some();

    let mut tsa_tokens = Vec::new();
    let mut all_tsrs_ok = true;
    let mut cms_token_count = 0usize;
    let mut verified_token_count = 0usize;
    for (name, data) in &files {
        if !name.starts_with("rfc3161/") || !name.ends_with(".tsr") {
            continue;
        }
        let matching_rec = entry
            .rfc3161_tokens
            .iter()
            .find(|t| t.token_ref.replace("blob://tsr/", "rfc3161/") == *name);
        let tsa_name = matching_rec.map(|r| r.tsa.clone());

        if data.first() == Some(&0x30) {
            cms_token_count += 1;
            if let Some(ref exp32) = expected_digest_arr {
                match parse_rfc3161_timestamp_resp(data, exp32) {
                    Ok(parsed) => {
                        let openssl_res = verify_tsr_signature(&digest_hex, data, roots);
                        let (openssl_verified, detail) = match openssl_res {
                            Some((ok, msg)) => {
                                if ok {
                                    verified_token_count += 1;
                                } else {
                                    all_tsrs_ok = false;
                                }
                                (Some(ok), msg)
                            }
                            None => (None, "DER structure & digest imprint verified".to_string()),
                        };
                        tsa_tokens.push(TsrCheckSummary {
                            filename: name.clone(),
                            tsa: tsa_name,
                            der_valid: true,
                            digest_matches: parsed.digest_matches,
                            gen_time: parsed.gen_time,
                            serial_number: Some(parsed.serial_number),
                            openssl_verified,
                            detail,
                        });
                        if !parsed.digest_matches {
                            all_tsrs_ok = false;
                        }
                    }
                    Err(e) => {
                        all_tsrs_ok = false;
                        tsa_tokens.push(TsrCheckSummary {
                            filename: name.clone(),
                            tsa: tsa_name,
                            der_valid: false,
                            digest_matches: false,
                            gen_time: None,
                            serial_number: None,
                            openssl_verified: None,
                            detail: e,
                        });
                    }
                }
            }
        } else {
            tsa_tokens.push(TsrCheckSummary {
                filename: name.clone(),
                tsa: tsa_name,
                der_valid: false,
                digest_matches: false,
                gen_time: matching_rec.map(|r| r.gen_time.clone()),
                serial_number: matching_rec.map(|r| r.serial_number.clone()),
                openssl_verified: None,
                detail: "Non-DER token format".to_string(),
            });
        }
    }

    let verify_md_present = files.contains_key("VERIFY.md");
    let (mut verdict, mut conclusion) = assess_bundle(
        signature_signed,
        signature_valid,
        key_bound,
        file_matches,
        ots_present
            && ots_header_valid
            && ots_digest_matches
            && (ots_well_formed || ots_too_long)
            && ots_root_matches_entry,
        !all_tsrs_ok,
        &tsa_tokens,
        ots_btc_block,
    );
    if ots_too_long && verdict != "failed" {
        verdict = "incomplete";
        conclusion.push_str("\nproof.ots is too long to check here.");
    }

    Ok(BundleVerifyResult {
        valid: verdict == "verified",
        verdict: verdict.to_string(),
        bundle_path: clean_path_string(&abs_bundle),
        entry_id: entry.entry_id,
        artifact_hash: entry.artifact_hash,
        canonicalization: entry.canonicalization,
        user_pubkey: entry.user_pubkey,
        client_ts: entry.client_ts,
        received_ts: entry.received_ts,
        stamp: entry.stamp,
        signature_signed,
        signature_valid,
        key_bound,
        chain_bound,
        stamp_digest,
        file_checked,
        file_matches,
        ots_present,
        ots_header_valid,
        ots_digest_matches,
        ots_well_formed,
        ots_too_long,
        ots_root_matches_entry,
        ots_status: entry.ots.status,
        ots_steps,
        ots_btc_block,
        ots_btc_root,
        ots_calendar,
        ots_pending_uri,
        openssl_available,
        cms_token_count,
        verified_token_count,
        tsa_tokens,
        verify_md_present,
        conclusion,
    })
}

pub(crate) fn read_zip_entries_limited(
    zip_bytes: &[u8],
    label: &str,
) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| format!("Invalid ZIP archive {}: {}", label, e))?;

    if archive.len() > MAX_ZIP_ENTRIES {
        return Err("Proof bundle is too large: too many files".to_string());
    }

    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut total_bytes = 0u64;
    for i in 0..archive.len() {
        let mut f = archive
            .by_index(i)
            .map_err(|e| format!("Corrupt ZIP entry: {}", e))?;
        if f.is_dir() {
            continue;
        }
        let name = f.name().to_string();
        let limit = MAX_ENTRY_BYTES.min(MAX_TOTAL_BYTES - total_bytes);
        let data = read_limited(&mut f, limit)?;
        total_bytes += data.len() as u64;
        files.insert(name, data);
    }
    Ok(files)
}

// ============================================================================
// Publish (.oake.zip -> POST /v1/witness)
// ============================================================================

#[derive(Debug, Deserialize)]
struct WitnessEndpointResponse {
    #[serde(default)]
    witnessed: bool,
    #[serde(default)]
    deduplicated: bool,
    #[serde(default)]
    error: Option<String>,
}

pub fn push_workspace(workspace_path: String, endpoint: String) -> Result<PushSummary, String> {
    let root = PathBuf::from(workspace_path.trim());
    if !root.is_dir() {
        return Err(format!("Workspace directory not found: {}", workspace_path));
    }
    let root_canon = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let clean_workspace = clean_path_string(&root_canon);

    let normalized_endpoint = endpoint.trim().trim_end_matches('/').to_string();
    if !normalized_endpoint.starts_with("http://") && !normalized_endpoint.starts_with("https://")
    {
        return Err(format!(
            "Endpoint must start with http:// or https:// (got: {})",
            endpoint
        ));
    }

    let proofs_dir = root_canon.join(".oake").join("proofs");
    let index_path = root_canon.join(".oake").join("index.jsonl");
    let rows = read_local_index(&index_path)?;

    let mut bundle_paths = Vec::new();
    if fs::symlink_metadata(root_canon.join(".oake")).is_ok_and(|m| m.file_type().is_symlink())
        || fs::symlink_metadata(&proofs_dir).is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err(format!("{} is a link to another place. Remove it and try again.", proofs_dir.display()));
    }
    if proofs_dir.is_dir() {
        let mut names: Vec<String> = fs::read_dir(&proofs_dir)
            .map_err(|e| format!("Failed to read {}: {}", proofs_dir.display(), e))?
            .filter_map(|e| e.ok())
            // A linked proof could be any file of the user's; only real files are sent.
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                if name.ends_with(".oake.zip") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        names.sort();
        for name in names {
            bundle_paths.push(proofs_dir.join(name));
        }
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let witness_url = format!("{}/v1/witness", normalized_endpoint);
    let total_bundles = bundle_paths.len();
    let mut pushed_count = 0usize;
    let mut deduplicated_count = 0usize;
    let mut already_published_count = 0usize;
    let mut failed_count = 0usize;
    let mut results = Vec::new();
    let mut published_ids: HashSet<String> = HashSet::new();

    for bundle_abs in bundle_paths {
        let entry_opt = read_entry_from_bundle_file(&bundle_abs);
        let Some(entry) = entry_opt else {
            failed_count += 1;
            results.push(PushItemResult {
                entry_id: "unknown".to_string(),
                bundle_path: clean_path_string(&bundle_abs),
                witnessed: false,
                deduplicated: false,
                error: Some("Invalid bundle: missing or unreadable entry.json".to_string()),
            });
            continue;
        };

        if rows.iter().any(|r| {
            r.entry_id == entry.entry_id
                && r.published_to.as_deref() == Some(normalized_endpoint.as_str())
        }) {
            already_published_count += 1;
            continue;
        }

        let zip_bytes = match fs::read(&bundle_abs) {
            Ok(b) => b,
            Err(e) => {
                failed_count += 1;
                results.push(PushItemResult {
                    entry_id: entry.entry_id,
                    bundle_path: clean_path_string(&bundle_abs),
                    witnessed: false,
                    deduplicated: false,
                    error: Some(format!("Failed to read bundle: {}", e)),
                });
                continue;
            }
        };

        match client
            .post(&witness_url)
            .header("Content-Type", "application/oake-bundle+zip")
            .body(zip_bytes)
            .send()
        {
            Ok(resp) => {
                let status = resp.status();
                let parsed: Option<WitnessEndpointResponse> = resp
                    .text()
                    .ok()
                    .and_then(|body| serde_json::from_str(&body).ok());
                if status.is_success() {
                    let witnessed = parsed.as_ref().map(|p| p.witnessed).unwrap_or(true);
                    let deduplicated = parsed.as_ref().map(|p| p.deduplicated).unwrap_or(false);
                    published_ids.insert(entry.entry_id.clone());
                    pushed_count += 1;
                    if deduplicated {
                        deduplicated_count += 1;
                    }
                    results.push(PushItemResult {
                        entry_id: entry.entry_id,
                        bundle_path: clean_path_string(&bundle_abs),
                        witnessed,
                        deduplicated,
                        error: None,
                    });
                } else {
                    failed_count += 1;
                    let msg = parsed
                        .and_then(|p| p.error)
                        .unwrap_or_else(|| format!("HTTP {}", status));
                    results.push(PushItemResult {
                        entry_id: entry.entry_id,
                        bundle_path: clean_path_string(&bundle_abs),
                        witnessed: false,
                        deduplicated: false,
                        error: Some(msg),
                    });
                }
            }
            Err(e) => {
                failed_count += 1;
                results.push(PushItemResult {
                    entry_id: entry.entry_id,
                    bundle_path: clean_path_string(&bundle_abs),
                    witnessed: false,
                    deduplicated: false,
                    error: Some(e.to_string()),
                });
            }
        }
    }

    if !published_ids.is_empty() && index_path.exists() {
        mark_published(&get_oake_home()?, &index_path, &published_ids, &normalized_endpoint)?;
    }

    Ok(PushSummary {
        workspace_path: clean_workspace,
        endpoint: normalized_endpoint,
        total_bundles,
        pushed_count,
        deduplicated_count,
        already_published_count,
        failed_count,
        results,
    })
}


#[cfg(test)]
mod verdict_tests {
    use super::*;

    fn token(openssl_verified: Option<bool>) -> TsrCheckSummary {
        TsrCheckSummary {
            filename: "rfc3161/x.tsr".to_string(),
            tsa: None,
            der_valid: true,
            digest_matches: true,
            gen_time: None,
            serial_number: None,
            openssl_verified,
            detail: String::new(),
        }
    }

    fn verdict(signed: bool, sig_ok: bool, file: Option<bool>, ots_ok: bool, tokens: &[TsrCheckSummary]) -> &'static str {
        assess_bundle(signed, sig_ok, true, file, ots_ok, false, tokens, None).0
    }

    #[test]
    fn verified_needs_a_signature_and_a_checked_timestamp() {
        assert_eq!(verdict(true, true, None, true, &[token(Some(true))]), "verified");
        assert_eq!(verdict(true, true, None, true, &[]), "incomplete");
        assert_eq!(verdict(true, true, None, true, &[token(None)]), "incomplete");
        assert_eq!(verdict(true, true, None, true, &[token(Some(true)), token(None)]), "incomplete");
        assert_eq!(verdict(false, false, None, true, &[token(Some(true))]), "incomplete");
    }

    #[test]
    fn any_failed_check_fails_the_bundle() {
        let good = [token(Some(true))];
        assert_eq!(verdict(true, false, None, true, &good), "failed");
        assert_eq!(verdict(true, true, Some(false), true, &good), "failed");
        assert_eq!(verdict(true, true, None, false, &good), "failed");
        assert_eq!(verdict(true, true, None, true, &[token(Some(true)), token(Some(false))]), "failed");
        assert_eq!(assess_bundle(true, true, true, None, true, true, &good, None).0, "failed");
    }

    #[test]
    fn bitcoin_attestation_is_reported_as_unchecked() {
        let (v, text) = assess_bundle(true, true, true, None, true, false, &[], Some(900_000));
        assert_eq!(v, "incomplete");
        assert!(text.contains("not checked against Bitcoin"), "{text}");
    }

    #[test]
    fn offline_save_is_not_reported_as_verified() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("oake-verdict-{}", generate_ulid_at(now_ms())));
        let ws = tmp.join("ws");
        fs::create_dir_all(&ws).unwrap();
        std::env::set_var("OAKE_HOME", tmp.join("home"));
        fs::write(ws.join("paper.tex"), "draft").unwrap();
        let ws_str = ws.to_string_lossy().to_string();
        let saved = anchor_files(ws_str, vec!["paper.tex".to_string()], None, None, true).unwrap();
        let bundle = ws.join(&saved.entries[0].bundle_path);
        let res = verify_bundle(bundle.to_string_lossy().to_string(), None).unwrap();
        let _ = fs::remove_dir_all(&tmp);
        assert!(!res.valid);
        assert_eq!(res.verdict, "incomplete");
    }

    #[cfg(unix)]
    #[test]
    fn links_planted_in_dot_oake_are_never_followed() {
        use std::os::unix::fs::symlink;
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));
        let victim = tmp.path().join("victim.txt");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let save = |ws: &Path| {
            fs::write(ws.join("paper.tex"), "draft").unwrap();
            anchor_files(ws.to_string_lossy().to_string(), vec!["paper.tex".to_string()], None, None, true)
        };

        // index.jsonl linked to another file: refused, and the file is untouched.
        fs::write(&victim, "keep me").unwrap();
        let ws = tmp.path().join("index-link");
        fs::create_dir_all(ws.join(".oake/proofs")).unwrap();
        symlink(&victim, ws.join(".oake/index.jsonl")).unwrap();
        assert!(save(&ws).is_err());
        assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me");

        // index.jsonl linked to a device that never ends: refused at once.
        let ws = tmp.path().join("index-device");
        fs::create_dir_all(ws.join(".oake")).unwrap();
        symlink("/dev/zero", ws.join(".oake/index.jsonl")).unwrap();
        assert!(read_local_index(&ws.join(".oake/index.jsonl")).is_err());

        // .oake or .oake/proofs linked to another folder: refused, nothing written there.
        for (name, link) in [("oake-link", ".oake"), ("proofs-link", ".oake/proofs")] {
            let ws = tmp.path().join(name);
            fs::create_dir_all(&ws).unwrap();
            if link == ".oake/proofs" {
                fs::create_dir_all(ws.join(".oake")).unwrap();
            }
            symlink(&outside, ws.join(link)).unwrap();
            assert!(save(&ws).is_err(), "{}", link);
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 0, "{}", link);
        }

        // A normal folder still works, and rewriting the index replaces a link
        // instead of writing through it.
        let ws = tmp.path().join("normal");
        fs::create_dir_all(&ws).unwrap();
        save(&ws).unwrap();
        let index = ws.join(".oake/index.jsonl");
        let rows = read_local_index(&index).unwrap();
        assert_eq!(rows.len(), 1);
        fs::remove_file(&index).unwrap();
        symlink(&victim, &index).unwrap();
        write_local_index(&index, &rows).unwrap();
        assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me");
        assert!(!fs::symlink_metadata(&index).unwrap().file_type().is_symlink());

        // Appending refuses a link too, also in the open itself (see the race note there).
        fs::remove_file(&index).unwrap();
        symlink(&victim, &index).unwrap();
        assert!(append_local_index_row(tmp.path(), &index, &rows[0]).is_err());
        assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me");
    }
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn typed_paths_may_start_with_a_tilde() {
        let home = Path::new("/home/u");
        assert_eq!(expand_user_path(" ~/research/paper ", Some(home)), home.join("research/paper"));
        assert_eq!(expand_user_path("~", Some(home)), home);
        assert_eq!(expand_user_path("/abs/~/x", Some(home)), PathBuf::from("/abs/~/x"));
        assert_eq!(expand_user_path("~other/x", Some(home)), PathBuf::from("~other/x"));
    }
}

#[cfg(test)]
mod key_file_tests {
    use super::*;

    #[test]
    fn private_files_are_owner_only_and_never_overwritten() {
        let path = std::env::temp_dir().join(format!("oake-key-test-{}", std::process::id()));
        let _ = fs::remove_file(&path);
        write_new_private_file(&path, b"first").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(write_new_private_file(&path, b"second").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"first");
        fs::remove_file(&path).unwrap();
    }
}

#[cfg(test)]
mod bundle_limit_tests {
    use super::*;

    #[test]
    fn reads_up_to_the_limit_and_no_further() {
        assert_eq!(read_limited(&[7u8; 16][..], 16).unwrap().len(), 16);
        assert!(read_limited(&[7u8; 17][..], 16).is_err());
        assert!(read_limited(std::io::repeat(0), 1024).is_err());
    }

    #[test]
    fn refuses_a_bundle_that_unpacks_too_large() {
        let path = std::env::temp_dir().join(format!("oake-bomb-{}.oake.zip", std::process::id()));
        let mut zip = ZipWriter::new(fs::File::create(&path).unwrap());
        zip.start_file("entry.json", SimpleFileOptions::default()).unwrap();
        zip.write_all(&vec![b' '; MAX_ENTRY_BYTES as usize + 1]).unwrap();
        zip.finish().unwrap();
        let result = verify_bundle(path.to_string_lossy().into_owned(), None);
        let _ = fs::remove_file(&path);
        assert!(result.err().unwrap().contains("too large"));
    }
}

#[cfg(test)]
mod history_summary_tests {
    use super::*;

    #[test]
    fn history_names_the_timestamp_authorities_and_calendar() {
        let entry: LedgerEntry = serde_json::from_value(json!({
            "entry_id": "A", "user_pubkey": "anonymous", "artifact_hash": "sha256:00",
            "canonicalization": "raw-bytes/v1", "signature": "none",
            "client_ts": "2026-01-01T00:00:00Z", "received_ts": "2026-01-01T00:00:00Z",
            "rfc3161_tokens": [{"tsa": "digicert-us", "token_ref": "x", "gen_time": "2026-01-01T00:00:00Z",
                "serial_number": "1", "cert_not_after": "2036-01-01T00:00:00Z", "restamped_from": null,
                "format": "rfc3161-cms-der", "signer_subject": "s", "policy_oid": "1"}],
            "ots": {"status": "pending", "proof_ref": "x", "calendar": "alice.example", "batch_id": "b",
                "btc_block": null, "btc_block_time": null, "btc_merkle_root": null, "upgraded_ts": null},
            "capture_source": "manual", "metadata": {},
            "chain": {"sequence": 1, "prev_entry_hash": "0", "entry_hash": "1"}
        }))
        .unwrap();
        let (tsas, calendar, block) = proof_summary(Some(&entry));
        assert_eq!(tsas, vec!["digicert-us".to_string()]);
        assert_eq!(calendar, "alice.example");
        assert_eq!(block, None);
    }
}

#[cfg(test)]
mod timestamp_signature_tests {
    use super::*;

    /// A real proof with Certum and DigiCert timestamps.
    const SAMPLE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/sample.oake.zip");
    const DIGEST: &str = "70d3c73df89626b20313e951a989ec8dfd41ac2009885cf692639f40ef3734a2";

    fn sample_tokens() -> Vec<Vec<u8>> {
        let mut zip = ZipArchive::new(fs::File::open(SAMPLE).unwrap()).unwrap();
        let names: Vec<String> = zip.file_names().filter(|n| n.ends_with(".tsr")).map(String::from).collect();
        assert_eq!(names.len(), 2);
        names.iter().map(|n| read_limited(zip.by_name(n).unwrap(), 1 << 20).unwrap()).collect()
    }

    #[test]
    fn a_real_proof_is_verified_on_this_system() {
        let res = verify_bundle(SAMPLE.to_string(), None).unwrap();
        assert_eq!(res.verdict, "verified", "{:?}", res.tsa_tokens);
        assert!(res.tsa_tokens.iter().all(|t| t.openssl_verified == Some(true)), "{:?}", res.tsa_tokens);
    }

    #[test]
    fn a_token_for_another_digest_is_rejected() {
        let other = "00".repeat(32);
        for token in sample_tokens() {
            let res = verify_tsr_signature(&other, &token, None);
            assert_eq!(res.as_ref().map(|r| r.0), Some(false), "{res:?}");
        }
    }

    #[test]
    fn a_changed_signature_is_rejected() {
        for mut token in sample_tokens() {
            let at = token.len() - 20;
            token[at] ^= 1;
            let res = verify_tsr_signature(DIGEST, &token, None);
            assert_eq!(res.as_ref().map(|r| r.0), Some(false), "{res:?}");
        }
    }

    #[test]
    fn changed_signed_content_is_rejected() {
        let digest = hex::decode(DIGEST).unwrap();
        for mut token in sample_tokens() {
            let at = token.windows(32).position(|w| w == digest.as_slice()).unwrap();
            token[at] ^= 1;
            let mut changed = digest.clone();
            changed[0] ^= 1;
            let res = verify_tsr_signature(&hex::encode(changed), &token, None);
            assert_eq!(res.as_ref().map(|r| r.0), Some(false), "{res:?}");
        }
    }
}

#[cfg(test)]
mod empty_file_and_guide_tests {
    use super::*;

    #[test]
    fn saving_an_empty_file_is_reported_and_the_guide_names_real_files() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("oake-empty-{}", generate_ulid_at(now_ms())));
        let ws = tmp.join("ws");
        fs::create_dir_all(&ws).unwrap();
        std::env::set_var("OAKE_HOME", tmp.join("home"));
        fs::write(ws.join("empty.txt"), "").unwrap();
        fs::write(ws.join("full.txt"), "draft").unwrap();
        let files = vec!["empty.txt".to_string(), "full.txt".to_string()];
        let saved = anchor_files(ws.to_string_lossy().to_string(), files, None, None, true).unwrap();
        assert_eq!(saved.empty_files, vec!["empty.txt".to_string()]);

        let bundle = ws.join(&saved.entries[0].bundle_path);
        let mut entry = read_entry_from_bundle_file(&bundle).unwrap();
        let mut zip = ZipArchive::new(fs::File::open(SAMPLE_BUNDLE).unwrap()).unwrap();
        let sample: LedgerEntry =
            serde_json::from_slice(&read_limited(zip.by_name("entry.json").unwrap(), 1 << 20).unwrap()).unwrap();
        entry.rfc3161_tokens = sample.rfc3161_tokens;
        let guide = generate_verify_markdown(&entry);
        let _ = fs::remove_dir_all(&tmp);

        let stamped = stamped_digest(&entry).unwrap();
        let digest = stamped.trim_start_matches("sha256:");
        assert!(guide.contains(&format!("ots verify -d {digest} proof.ots")), "{guide}");
        assert!(guide.contains(&format!("openssl ts -verify -digest {digest} -in rfc3161/")), "{guide}");
        assert!(guide.contains("-in rfc3161/01M8ENMY3ZCSSKVNAR6649QPMV-certum-eu.tsr"), "{guide}");
        assert!(guide.contains("-in rfc3161/01M8ENMY3ZCSSKVNAR6649QPMV-digicert-us.tsr"), "{guide}");
        assert!(!guide.contains("<token>"), "{guide}");
    }

    const SAMPLE_BUNDLE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/sample.oake.zip");
}

#[cfg(test)]
mod untrusted_input_tests {
    use super::*;

    #[test]
    fn a_signer_must_be_for_timestamping_and_nothing_else() {
        let only = [0x30, 0x0a, 0x06, 0x08, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x08];
        let and_email = [
            0x30, 0x14, 0x06, 0x08, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x08, 0x06, 0x08, 0x2b, 0x06, 0x01,
            0x05, 0x05, 0x07, 0x03, 0x04,
        ];
        assert!(is_timestamping_only(true, &only));
        assert!(!is_timestamping_only(false, &only));
        assert!(!is_timestamping_only(true, &and_email));
        assert!(!is_timestamping_only(true, &[]));
    }

    #[test]
    fn a_token_name_that_is_not_plain_never_reaches_a_command() {
        assert_eq!(token_file("blob://tsr/01A-digicert-us.tsr").as_deref(), Some("rfc3161/01A-digicert-us.tsr"));
        for bad in ["blob://tsr/x.tsr; rm -rf ~ #.tsr", "blob://tsr/$(id).tsr", "blob://tsr/a/../b.tsr", "x.tsr", "blob://tsr/.tsr"] {
            assert_eq!(token_file(bad), None, "{bad}");
        }
    }
}

#[cfg(test)]
mod stamp_tests {
    use super::*;


    // Made by the command-line tool, so these also check that the two agree.
    fn testdata(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata").join(name)
    }

    fn can_check_tokens() -> bool {
        #[cfg(windows)]
        return true;
        #[cfg(not(windows))]
        return find_openssl().is_some();
    }

    fn verify(bundle: &Path, roots: Option<&Path>) -> BundleVerifyResult {
        verify_bundle_with_roots(bundle.to_string_lossy().into_owned(), None, roots).unwrap()
    }

    /// Copies a proof, changing its entry.json.
    fn changed(source: &Path, change: impl Fn(&mut Value)) -> PathBuf {
        let out = std::env::temp_dir().join(format!("oake-changed-{}.oake.zip", generate_ulid_at(now_ms())));
        let mut input = ZipArchive::new(fs::File::open(source).unwrap()).unwrap();
        let mut output = ZipWriter::new(fs::File::create(&out).unwrap());
        for i in 0..input.len() {
            let mut file = input.by_index(i).unwrap();
            let name = file.name().to_string();
            let mut data = Vec::new();
            file.read_to_end(&mut data).unwrap();
            if name == "entry.json" {
                let mut entry: Value = serde_json::from_slice(&data).unwrap();
                change(&mut entry);
                data = serde_json::to_vec(&entry).unwrap();
            }
            output.start_file(name, SimpleFileOptions::default()).unwrap();
            output.write_all(&data).unwrap();
        }
        output.finish().unwrap();
        out
    }

    fn resign(entry: &mut Value) {
        let key = SigningKey::from_bytes(&[9u8; 32]);
        let pubkey = format!("ed25519:{}", hex::encode(key.verifying_key().to_bytes()));
        let signature = sign_artifact_payload(
            &key,
            entry["artifact_hash"].as_str().unwrap(),
            entry["canonicalization"].as_str().unwrap(),
            entry["client_ts"].as_str().unwrap(),
        );
        entry["user_pubkey"] = json!(pubkey);
        entry["signature"] = json!(signature);
    }

    #[test]
    fn verifies_a_proof_whose_timestamps_cover_the_key() {
        if !can_check_tokens() {
            return;
        }
        let res = verify(&testdata("v2.oake.zip"), Some(&testdata("test-root.pem")));
        assert_eq!(res.verdict, "verified", "{}", res.conclusion);
        assert!(res.key_bound);
        assert!(res.conclusion.contains("Timestamped: 20"), "{}", res.conclusion);
    }

    #[test]
    fn a_proof_signed_again_with_another_key_fails() {
        if !can_check_tokens() {
            return;
        }
        let forged = changed(&testdata("v2.oake.zip"), resign);
        let res = verify(&forged, Some(&testdata("test-root.pem")));
        let _ = fs::remove_file(&forged);
        assert!(res.signature_valid);
        assert_eq!(res.verdict, "failed", "{}", res.conclusion);
    }

    #[test]
    fn an_unknown_timestamp_version_is_refused() {
        let future = changed(&testdata("v2.oake.zip"), |e| e["stamp"] = json!("OAKe-stamp/v9"));
        let result = verify_bundle(future.to_string_lossy().into_owned(), None);
        let _ = fs::remove_file(&future);
        assert!(result.err().unwrap().contains("newer version of OAKe"));
    }

    #[test]
    fn older_proofs_verify_against_the_shipped_roots_and_say_the_key_is_not_covered() {
        if !can_check_tokens() {
            return;
        }
        let res = verify(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/sample.oake.zip"), None);
        assert_eq!(res.verdict, "verified", "{}", res.conclusion);
        assert!(!res.key_bound);
        assert!(res.conclusion.contains("Key: not covered"), "{}", res.conclusion);
        assert!(res.conclusion.contains("Timestamped: 2026-11-27T14:13:18"), "{}", res.conclusion);
    }

    #[test]
    fn saving_stamps_the_key_and_covers_notebook_outputs() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("oake-stamp-{}", generate_ulid_at(now_ms())));
        let ws = tmp.join("ws");
        fs::create_dir_all(&ws).unwrap();
        std::env::set_var("OAKE_HOME", tmp.join("home"));
        fs::write(ws.join("run.ipynb"), r#"{"cells":[]}"#).unwrap();
        let saved = anchor_files(ws.to_string_lossy().into_owned(), vec!["run.ipynb".to_string()], None, None, true).unwrap();
        assert_eq!(saved.entries[0].canonicalization, "raw-bytes/v1");
        let bundle = ws.join(&saved.entries[0].bundle_path);
        let entry = read_entry_from_bundle_file(&bundle).unwrap();
        let res = verify(&bundle, None);
        let history = scan_workspace(ws.to_string_lossy().into_owned()).unwrap();
        let _ = fs::remove_dir_all(&tmp);
        assert_eq!(entry.stamp.as_deref(), Some(STAMP_VERSION));
        assert!(res.ots_digest_matches && res.key_bound);
        assert_ne!(res.stamp_digest, res.artifact_hash);
        assert_eq!(history.commits[0].stamp_digest, res.stamp_digest);
    }

    #[test]
    fn a_saved_proof_fails_when_its_chain_position_is_changed() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("oake-chain-{}", generate_ulid_at(now_ms())));
        let ws = tmp.join("ws");
        fs::create_dir_all(&ws).unwrap();
        std::env::set_var("OAKE_HOME", tmp.join("home"));
        fs::write(ws.join("paper.tex"), "draft").unwrap();
        let saved = anchor_files(ws.to_string_lossy().into_owned(), vec!["paper.tex".to_string()], None, None, true).unwrap();
        let bundle = ws.join(&saved.entries[0].bundle_path);
        assert!(verify(&bundle, None).ots_digest_matches);
        let sequence = saved.entries[0].sequence;
        let moved = changed(&bundle, |e| e["chain"]["sequence"] = json!(sequence + 1));
        let relinked = changed(&bundle, |e| e["chain"]["prev_entry_hash"] = json!(format!("sha256:{}", "ab".repeat(32))));
        let moved_res = verify(&moved, None);
        let relinked_res = verify(&relinked, None);
        let _ = fs::remove_dir_all(&tmp);
        assert!(!moved_res.ots_digest_matches);
        assert!(!relinked_res.ots_digest_matches);
    }
}

#[cfg(test)]
mod key_chain_tests {
    use super::*;

    fn make_ws(parent: &Path, name: &str, file: &str, content: &str) -> PathBuf {
        let ws = parent.join(name);
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join(file), content).unwrap();
        ws
    }

    #[test]
    fn multiple_folders_share_one_monotonic_chain_per_signing_key() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));

        let ws_a = make_ws(tmp.path(), "folder-a", "a.txt", "alpha");
        let ws_b = make_ws(tmp.path(), "folder-b", "b.txt", "beta");

        let a1 = anchor_files(ws_a.to_string_lossy().into_owned(), vec!["a.txt".into()], None, None, true).unwrap();
        let b1 = anchor_files(ws_b.to_string_lossy().into_owned(), vec!["b.txt".into()], None, None, true).unwrap();
        fs::write(ws_a.join("a.txt"), "alpha-v2").unwrap();
        let a2 = anchor_files(ws_a.to_string_lossy().into_owned(), vec!["a.txt".into()], None, None, true).unwrap();

        assert_eq!(a1.entries[0].sequence, 1);
        assert_eq!(b1.entries[0].sequence, 2);
        assert_eq!(a2.entries[0].sequence, 3);

        let e_a1 = read_entry_from_bundle_file(&ws_a.join(&a1.entries[0].bundle_path)).unwrap();
        let e_b1 = read_entry_from_bundle_file(&ws_b.join(&b1.entries[0].bundle_path)).unwrap();
        let e_a2 = read_entry_from_bundle_file(&ws_a.join(&a2.entries[0].bundle_path)).unwrap();

        assert_eq!(e_a1.chain.prev_entry_hash, GENESIS_PREV_HASH);
        assert_eq!(e_b1.chain.prev_entry_hash, e_a1.chain.entry_hash);
        assert_eq!(e_a2.chain.prev_entry_hash, e_b1.chain.entry_hash);

        assert!(scan_workspace(ws_a.to_string_lossy().into_owned()).unwrap().chain_valid);
        assert!(scan_workspace(ws_b.to_string_lossy().into_owned()).unwrap().chain_valid);
        assert!(cli_ops::read_repo_log(&ws_a).unwrap().chain_valid);
        assert!(cli_ops::read_repo_log(&ws_b).unwrap().chain_valid);
    }

    #[test]
    fn deleting_dot_oake_continues_the_key_chain_without_forking() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));

        let ws = make_ws(tmp.path(), "ws", "paper.tex", "v1");
        let first = anchor_files(ws.to_string_lossy().into_owned(), vec!["paper.tex".into()], None, None, true).unwrap();
        let e1 = read_entry_from_bundle_file(&ws.join(&first.entries[0].bundle_path)).unwrap();
        assert_eq!(e1.chain.sequence, 1);

        fs::remove_dir_all(ws.join(".oake")).unwrap();
        fs::write(ws.join("paper.tex"), "v2").unwrap();

        let second = anchor_files(ws.to_string_lossy().into_owned(), vec!["paper.tex".into()], None, None, true).unwrap();
        let e2 = read_entry_from_bundle_file(&ws.join(&second.entries[0].bundle_path)).unwrap();
        assert_eq!(e2.chain.sequence, 2);
        assert_eq!(e2.chain.prev_entry_hash, e1.chain.entry_hash);
        assert!(cli_ops::read_repo_log(&ws).unwrap().chain_valid);
    }

    #[test]
    fn migrates_existing_key_head_from_registered_workspaces_without_forking() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::env::set_var("OAKE_HOME", &home);

        let ws_old = make_ws(tmp.path(), "existing", "draft.md", "v1");
        add_workspace(ws_old.to_string_lossy().into_owned()).unwrap();
        anchor_files(ws_old.to_string_lossy().into_owned(), vec!["draft.md".into()], None, None, true).unwrap();
        fs::write(ws_old.join("draft.md"), "v2").unwrap();
        let prev = anchor_files(ws_old.to_string_lossy().into_owned(), vec!["draft.md".into()], None, None, true).unwrap();
        let e_prev = read_entry_from_bundle_file(&ws_old.join(&prev.entries[0].bundle_path)).unwrap();
        assert_eq!(e_prev.chain.sequence, 2);

        // Simulate upgrading from an older version that did not have key-chains.json yet.
        fs::remove_file(home.join("key-chains.json")).unwrap();

        let ws_new = make_ws(tmp.path(), "brand-new", "notes.md", "hello");
        let next = anchor_files(ws_new.to_string_lossy().into_owned(), vec!["notes.md".into()], None, None, true).unwrap();
        let e_next = read_entry_from_bundle_file(&ws_new.join(&next.entries[0].bundle_path)).unwrap();
        assert_eq!(e_next.chain.sequence, 3);
        assert_eq!(e_next.chain.prev_entry_hash, e_prev.chain.entry_hash);
    }

    #[test]
    fn foreign_or_forged_dot_oake_index_cannot_hijack_key_chain_seeding() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let home_other = tmp.path().join("home-other");
        let home_me = tmp.path().join("home-me");

        // Another user creates a proof at sequence 1 in a shared folder.
        std::env::set_var("OAKE_HOME", &home_other);
        let ws = make_ws(tmp.path(), "shared", "paper.tex", "their-draft");
        let theirs = anchor_files(ws.to_string_lossy().into_owned(), vec!["paper.tex".into()], None, None, true).unwrap();
        assert_eq!(theirs.entries[0].sequence, 1);

        // Now switch to a brand-new key in a fresh OAKE_HOME and capture in the same folder.
        std::env::set_var("OAKE_HOME", &home_me);
        fs::write(ws.join("paper.tex"), "my-draft").unwrap();
        let mine = anchor_files(ws.to_string_lossy().into_owned(), vec!["paper.tex".into()], None, None, true).unwrap();
        let e_mine = read_entry_from_bundle_file(&ws.join(&mine.entries[0].bundle_path)).unwrap();

        assert_eq!(e_mine.chain.sequence, 1);
        assert_eq!(e_mine.chain.prev_entry_hash, GENESIS_PREV_HASH);
        assert!(cli_ops::read_repo_log(&ws).unwrap().chain_valid);
    }

    #[test]
    fn key_rotation_starts_new_key_at_sequence_1_and_keeps_folder_log_valid() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("OAKE_HOME", tmp.path().join("home"));

        let ws = make_ws(tmp.path(), "ws", "doc.txt", "v1");
        let r1 = anchor_files(ws.to_string_lossy().into_owned(), vec!["doc.txt".into()], None, None, true).unwrap();
        assert_eq!(r1.entries[0].sequence, 1);
        fs::write(ws.join("doc.txt"), "v2").unwrap();
        let r2 = anchor_files(ws.to_string_lossy().into_owned(), vec!["doc.txt".into()], None, None, true).unwrap();
        assert_eq!(r2.entries[0].sequence, 2);

        // Rotate identity in place inside the same OAKE_HOME (same key-chains.json).
        cli_ops::init_identity(true).unwrap();

        fs::write(ws.join("doc.txt"), "v3").unwrap();
        let r3 = anchor_files(ws.to_string_lossy().into_owned(), vec!["doc.txt".into()], None, None, true).unwrap();
        let e3 = read_entry_from_bundle_file(&ws.join(&r3.entries[0].bundle_path)).unwrap();

        assert_eq!(e3.chain.sequence, 1);
        assert_eq!(e3.chain.prev_entry_hash, GENESIS_PREV_HASH);
        assert!(cli_ops::read_repo_log(&ws).unwrap().chain_valid);
    }

    #[test]
    fn corrupt_key_chain_store_refuses_to_silently_reset_to_genesis() {
        let _home = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        std::env::set_var("OAKE_HOME", &home);
        fs::write(home.join("key-chains.json"), "{not valid json").unwrap();

        let ws = make_ws(tmp.path(), "ws", "doc.txt", "v1");
        let err = anchor_files(ws.to_string_lossy().into_owned(), vec!["doc.txt".into()], None, None, true)
            .unwrap_err();
        assert!(err.contains("key-chains.json"), "unexpected error: {}", err);
    }

    #[test]
    fn rows_added_out_of_turn_are_put_in_sequence_order() {
        let tmp = tempfile::tempdir().unwrap();
        let index = tmp.path().join(".oake/index.jsonl");
        let hash = |n: u64| format!("sha256:{:064x}", n);
        let row = |key: &str, seq: u64| LocalIndexRow {
            sequence: seq,
            prev_entry_hash: if seq == 1 { GENESIS_PREV_HASH.to_string() } else { hash(seq - 1) },
            entry_hash: hash(seq),
            entry_id: format!("{key}{seq}"),
            user_pubkey: Some(key.to_string()),
            artifact_hash: hash(0),
            canonicalization: "raw-bytes/v1".to_string(),
            ots_status: "provisional".to_string(),
            tsa_count: 0,
            published_to: None,
            bundle_path: String::new(),
            captured_ts: String::new(),
        };
        for r in [row("a", 1), row("a", 3), row("b", 2), row("a", 2), row("a", 4), row("b", 1)] {
            append_local_index_row(tmp.path(), &index, &r).unwrap();
        }
        let rows = read_local_index(&index).unwrap();
        let ids: Vec<&str> = rows.iter().map(|r| r.entry_id.as_str()).collect();
        assert_eq!(ids, ["a1", "a2", "a3", "b1", "b2", "a4"]);
        assert!(verify_index_chain(&rows));
    }

    #[test]
    fn verify_index_chain_rejects_broken_links_duplicates_and_bad_genesis() {
        let h1 = format!("sha256:{}", "11".repeat(32));
        let h2 = format!("sha256:{}", "22".repeat(32));
        let h3 = format!("sha256:{}", "33".repeat(32));
        let row = |seq: u64, prev: &str, hash: &str| LocalIndexRow {
            sequence: seq,
            prev_entry_hash: prev.to_string(),
            entry_hash: hash.to_string(),
            entry_id: format!("ENTRY{:021}", seq),
            user_pubkey: Some("ed25519:aa".to_string()),
            artifact_hash: h1.clone(),
            canonicalization: "raw-bytes/v1".to_string(),
            ots_status: "provisional".to_string(),
            tsa_count: 0,
            published_to: None,
            bundle_path: ".oake/proofs/x.oake.zip".to_string(),
            captured_ts: "2026-12-10T00:00:00.000Z".to_string(),
        };

        // Valid contiguous chain
        assert!(verify_index_chain(&[row(1, GENESIS_PREV_HASH, &h1), row(2, &h1, &h2)]));
        // Valid subsequence with gap from another folder
        assert!(verify_index_chain(&[row(1, GENESIS_PREV_HASH, &h1), row(3, &h2, &h3)]));
        // Broken consecutive link
        assert!(!verify_index_chain(&[row(1, GENESIS_PREV_HASH, &h1), row(2, &h3, &h2)]));
        // Duplicate sequence
        assert!(!verify_index_chain(&[row(1, GENESIS_PREV_HASH, &h1), row(1, GENESIS_PREV_HASH, &h2)]));
        // Non-genesis at sequence 1
        assert!(!verify_index_chain(&[row(1, &h1, &h2)]));
        // Genesis at sequence > 1
        assert!(!verify_index_chain(&[row(2, GENESIS_PREV_HASH, &h2)]));
    }
}
