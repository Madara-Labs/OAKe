//! The public ledger (madaralabs.cc): publishing a proof, reading its record back, and
//! upgrading a proof's Bitcoin (OpenTimestamps) part so the ledger can confirm it.
//!
//! Privacy: only the public part of a proof ever leaves the computer. `public_bundle`
//! rebuilds the upload from scratch with the fingerprint, the signature, the chain
//! position, the timestamp tokens and the `.ots` file. The folder's name, size, notes and
//! `VERIFY.md` stay local.

use super::*;
use reqwest::redirect::Policy;

/// Where proofs are published unless `OAKE_LEDGER` says otherwise (used for the preview site).
pub const DEFAULT_LEDGER: &str = "https://madaralabs.cc";
const USER_AGENT_LEDGER: &str = "OAKe-Desktop/0.1 (ledger-client)";
const USER_AGENT_OTS_POLL: &str = "OAKe-Desktop/0.1 (calendar-upgrade-poll; max-1req-per-5min)";
const LEDGER_TIMEOUT_SECS: u64 = 20;
/// The ledger refuses larger uploads.
const MAX_PUBLIC_BUNDLE_BYTES: usize = 256 * 1024;
const MAX_PUBLIC_TOKENS: usize = 4;
const MAX_TOKEN_BYTES: u64 = 16 * 1024;
const MAX_OTS_BYTES: u64 = 64 * 1024;
const MAX_RESPONSE_BYTES: u64 = 512 * 1024;
const OTS_MIN_POLL_INTERVAL_MS: u64 = 300_000;

/// The ledger's address. `OAKE_LEDGER` must be https, or http on this computer (tests).
pub fn ledger_endpoint() -> Result<String, String> {
    let raw = std::env::var("OAKE_LEDGER").unwrap_or_else(|_| DEFAULT_LEDGER.to_string());
    let url = raw.trim().trim_end_matches('/').to_string();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| {
            url.strip_prefix("http://")
                .filter(|r| r.starts_with("127.0.0.1") || r.starts_with("localhost"))
        })
        .ok_or_else(|| format!("The ledger address must start with https:// (got {})", url))?;
    let host_ok = !rest.is_empty()
        && rest
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'));
    if !host_ok {
        return Err(format!("The ledger address is not a plain host name (got {})", url));
    }
    Ok(url)
}

/// The public page for one record.
pub fn record_url(endpoint: &str, seq: u64) -> String {
    format!("{}/records/view?seq={}", endpoint, seq)
}

pub(crate) fn http_client() -> Result<Client, String> {
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(LEDGER_TIMEOUT_SECS))
        .redirect(Policy::none());
    if std::env::var("OAKE_LEDGER")
        .ok()
        .is_some_and(|v| v.trim().starts_with("http://127.0.0.1") || v.trim().starts_with("http://localhost"))
    {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))
}

/// Why publishing or reading the ledger didn't work, in a form the UI can explain.
/// `kind`: "offline" | "busy" | "limit" | "full" | "refused".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LedgerProblem {
    pub kind: String,
    pub message: String,
    pub retry_after_secs: Option<u64>,
}

impl LedgerProblem {
    fn new(kind: &str, message: impl Into<String>, retry_after_secs: Option<u64>) -> Self {
        LedgerProblem { kind: kind.to_string(), message: message.into(), retry_after_secs }
    }
}

// ============================================================================
// Reading a proof file
// ============================================================================

pub(crate) struct BundleParts {
    pub(crate) entry: LedgerEntry,
    /// (file name inside `rfc3161/`, bytes)
    pub(crate) tokens: Vec<(String, Vec<u8>)>,
    pub(crate) ots: Option<Vec<u8>>,
}

impl BundleParts {
    pub(crate) fn entry_ots_status(&self) -> String {
        self.entry.ots.status.clone()
    }

    /// Whether this proof file is the proof of `entry_id` for `artifact_hash` in `canonicalization`.
    /// Proof files sit in the user's folder, so each one is checked against what this computer recorded.
    pub(crate) fn is_proof_of(&self, entry_id: &str, artifact_hash: &str, canonicalization: &str) -> bool {
        self.entry.entry_id == entry_id
            && self.entry.artifact_hash.eq_ignore_ascii_case(artifact_hash)
            && self.entry.canonicalization == canonicalization
    }
}

pub(crate) fn read_bundle(bytes: &[u8]) -> Result<BundleParts, String> {
    let mut archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|_| "The proof file is not readable".to_string())?;
    if archive.len() > 64 {
        return Err("The proof file has too many parts".to_string());
    }
    let entry: LedgerEntry = {
        let f = archive.by_name("entry.json").map_err(|_| "The proof file has no entry".to_string())?;
        serde_json::from_slice(&read_limited(f, MAX_ENTRY_BYTES)?)
            .map_err(|_| "The proof file's entry is damaged".to_string())?
    };
    let prefix = format!("rfc3161/{}-", entry.entry_id);
    let names: Vec<String> = archive.file_names().map(|n| n.to_string()).collect();
    let mut tokens = Vec::new();
    for name in names {
        let Some(tsa) = name.strip_prefix(&prefix).and_then(|r| r.strip_suffix(".tsr")) else {
            continue;
        };
        let tsa_ok = !tsa.is_empty()
            && tsa.len() <= 32
            && tsa.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        if !tsa_ok || tokens.len() >= MAX_PUBLIC_TOKENS {
            continue;
        }
        let f = archive.by_name(&name).map_err(|e| e.to_string())?;
        tokens.push((name.trim_start_matches("rfc3161/").to_string(), read_limited(f, MAX_TOKEN_BYTES)?));
    }
    let ots = match archive.by_name("proof.ots") {
        Ok(f) => Some(read_limited(f, MAX_OTS_BYTES)?),
        Err(_) => None,
    };
    Ok(BundleParts { entry, tokens, ots })
}

/// How many of the proof's timestamp tokens have a valid signature leading to a trusted
/// root and cover this proof's stamped digest. Tokens that can't be checked don't count.
pub(crate) fn checked_token_count(parts: &BundleParts) -> usize {
    let Ok(digest) = stamped_digest(&parts.entry) else { return 0 };
    let digest_hex = digest.trim_start_matches("sha256:");
    parts
        .tokens
        .iter()
        .filter(|(_, data)| matches!(verify_tsr_signature(digest_hex, data, None), Some((true, _))))
        .count()
}

/// Whether the proof has timestamp tokens and every one was checked and refused.
pub(crate) fn all_tokens_refused(parts: &BundleParts) -> bool {
    let Ok(digest) = stamped_digest(&parts.entry) else { return false };
    let digest_hex = digest.trim_start_matches("sha256:");
    !parts.tokens.is_empty()
        && parts
            .tokens
            .iter()
            .all(|(_, data)| matches!(verify_tsr_signature(digest_hex, data, None), Some((false, _))))
}

// ============================================================================
// Publishing
// ============================================================================

pub(crate) struct PublicProof {
    pub(crate) entry_id: String,
    pub(crate) user_pubkey: String,
    pub(crate) zip: Vec<u8>,
}

/// The upload: the public fields of the entry, its timestamp tokens and its `.ots` file. Nothing else.
pub(crate) fn public_bundle(parts: &BundleParts) -> Result<PublicProof, String> {
    let e = &parts.entry;
    let mut entry = Map::new();
    entry.insert("entry_id".into(), json!(e.entry_id));
    entry.insert("user_pubkey".into(), json!(e.user_pubkey));
    entry.insert("artifact_hash".into(), json!(e.artifact_hash));
    entry.insert("canonicalization".into(), json!(e.canonicalization));
    entry.insert("signature".into(), json!(e.signature));
    entry.insert("client_ts".into(), json!(e.client_ts));
    if let Some(stamp) = &e.stamp {
        entry.insert("stamp".into(), json!(stamp));
    }
    entry.insert(
        "chain".into(),
        json!({ "sequence": e.chain.sequence, "prev_entry_hash": e.chain.prev_entry_hash }),
    );
    entry.insert("ots".into(), json!({ "status": e.ots.status }));

    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let mut add = |name: &str, data: &[u8]| -> Result<(), String> {
            zip.start_file(name, options).map_err(|e| format!("ZIP write error: {}", e))?;
            zip.write_all(data).map_err(|e| format!("ZIP write error: {}", e))
        };
        add("entry.json", serde_json::to_string(&Value::Object(entry)).map_err(|e| e.to_string())?.as_bytes())?;
        for (name, data) in &parts.tokens {
            add(&format!("rfc3161/{}", name), data)?;
        }
        if let Some(ots) = &parts.ots {
            add("proof.ots", ots)?;
        }
        zip.finish().map_err(|e| format!("ZIP finalize error: {}", e))?;
    }
    let zip = cursor.into_inner();
    if zip.len() > MAX_PUBLIC_BUNDLE_BYTES {
        return Err("This proof is too large for the public ledger".to_string());
    }
    Ok(PublicProof {
        entry_id: e.entry_id.clone(),
        user_pubkey: e.user_pubkey.clone(),
        zip,
    })
}

#[derive(Debug, Clone)]
pub(crate) struct WitnessReply {
    pub(crate) seq: u64,
}

fn read_body(resp: reqwest::blocking::Response) -> Vec<u8> {
    read_limited(resp, MAX_RESPONSE_BYTES).unwrap_or_default()
}

fn network_problem(e: reqwest::Error) -> LedgerProblem {
    LedgerProblem::new("offline", format!("The public ledger can't be reached: {}", e), None)
}

fn status_problem(status: u16, retry_after: Option<u64>, server_message: Option<String>) -> LedgerProblem {
    let msg = server_message.unwrap_or_else(|| format!("HTTP {}", status));
    match status {
        429 => LedgerProblem::new("limit", msg, retry_after),
        507 => LedgerProblem::new("full", msg, retry_after),
        500..=599 => LedgerProblem::new("busy", msg, retry_after),
        _ => LedgerProblem::new("refused", msg, None),
    }
}

pub(crate) fn post_witness(client: &Client, endpoint: &str, proof: &PublicProof) -> Result<WitnessReply, LedgerProblem> {
    let resp = client
        .post(format!("{}/v1/witness", endpoint))
        .header("Content-Type", "application/oake-bundle+zip")
        .header("User-Agent", USER_AGENT_LEDGER)
        .body(proof.zip.clone())
        .send()
        .map_err(network_problem)?;
    let status = resp.status().as_u16();
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    let body: Value = serde_json::from_slice(&read_body(resp)).unwrap_or(Value::Null);
    if (200..300).contains(&status) && body["witnessed"] == json!(true) {
        if body["entry_id"].as_str() != Some(proof.entry_id.as_str()) {
            return Err(LedgerProblem::new("refused", "The ledger answered for a different proof", None));
        }
        let seq = body["seq"]
            .as_u64()
            .ok_or_else(|| LedgerProblem::new("busy", "The ledger's answer had no record number", None))?;
        return Ok(WitnessReply { seq });
    }
    Err(status_problem(status, retry_after, body["error"].as_str().map(|s| s.to_string())))
}

/// A record as the ledger shows it. `ots_status == "upgraded"` is the ledger's own
/// server-side Bitcoin check (block looked up, merkle root matched).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LedgerRecord {
    pub seq: u64,
    pub entry_id: String,
    pub public_key: String,
    pub artifact_hash: String,
    #[serde(default)]
    pub ots_status: Option<String>,
    #[serde(default)]
    pub btc_block: Option<u64>,
    #[serde(default)]
    pub btc_time: Option<String>,
    #[serde(default)]
    pub timestamps: Vec<String>,
}

/// Reads one record. `None` if the ledger doesn't show it (removed or never stored).
pub(crate) fn fetch_record(client: &Client, endpoint: &str, seq: u64) -> Result<Option<LedgerRecord>, LedgerProblem> {
    let resp = client
        .get(format!("{}/v1/records?seq={}", endpoint, seq))
        .header("User-Agent", USER_AGENT_LEDGER)
        .send()
        .map_err(network_problem)?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(status_problem(status, None, None));
    }
    let body: Value = serde_json::from_slice(&read_body(resp))
        .map_err(|_| LedgerProblem::new("busy", "The ledger's answer was not readable", None))?;
    let records: Vec<LedgerRecord> = serde_json::from_value(body["records"].clone()).unwrap_or_default();
    Ok(records.into_iter().find(|r| r.seq == seq))
}

// ============================================================================
// Bitcoin (OpenTimestamps) upgrade shared by both `oake upgrade` and Desktop sync.
// ============================================================================

/// Addresses inside `.ots` files are untrusted: only calendars from our own list are contacted.
pub(crate) fn known_calendar(uri: &str) -> Option<&'static str> {
    let rest = uri.trim().strip_prefix("https://")?;
    let host = rest.split('/').next()?;
    OTS_CALENDARS.iter().find(|(_, h)| *h == host).map(|(url, _)| *url)
}

pub(crate) enum PollOutcome {
    Upgraded(Vec<u8>),
    Pending,
    RateLimited(u64),
    Error(String),
}

pub(crate) fn poll_calendar(client: &Client, oake_home: &Path, base_url: &str, commitment_hex: &str) -> PollOutcome {
    let mut guard = load_ots_rate_guard(oake_home);
    let now = now_ms();
    let key = commitment_hex.to_ascii_lowercase();
    if let Some(last) = guard.last_poll_by_commitment.get(&key) {
        let elapsed = now.saturating_sub(*last);
        if elapsed < OTS_MIN_POLL_INTERVAL_MS {
            guard.blocked_poll_floods += 1;
            save_ots_rate_guard(oake_home, &guard);
            return PollOutcome::RateLimited(OTS_MIN_POLL_INTERVAL_MS - elapsed);
        }
    }
    let host_state = guard.host_backoffs.get(base_url).cloned().unwrap_or_default();
    if host_state.backoff_until_ms > now {
        return PollOutcome::RateLimited(host_state.backoff_until_ms - now);
    }
    guard.last_poll_by_commitment.insert(key.clone(), now);
    guard.total_http_gets += 1;
    let result = client
        .get(format!("{}/timestamp/{}", base_url, key))
        .header("Accept", "application/vnd.opentimestamps.v1")
        .header("User-Agent", USER_AGENT_OTS_POLL)
        .send();
    let mut state = host_state;
    let outcome = match result {
        Ok(resp) if resp.status().as_u16() == 200 => {
            state.backoff_until_ms = 0;
            state.last_status = Some(200);
            let bytes = read_limited(resp, MAX_OTS_BYTES).unwrap_or_default();
            let commitment = hex::decode(&key).unwrap_or_default();
            let tree = parse_timestamp_tree_on_own_stack(&bytes, 0, &commitment);
            if tree.error.is_none() && tree.next_offset == bytes.len() && !tree.bitcoin.is_empty() {
                PollOutcome::Upgraded(bytes)
            } else {
                PollOutcome::Pending
            }
        }
        Ok(resp) if resp.status().as_u16() == 404 => {
            state.last_status = Some(404);
            PollOutcome::Pending
        }
        Ok(resp) => {
            let status = resp.status().as_u16();
            state.last_status = Some(status);
            state.backoff_until_ms = now + OTS_CIRCUIT_BREAKER_MS;
            PollOutcome::Error(format!("HTTP {}", status))
        }
        Err(e) => {
            state.last_status = None;
            state.backoff_until_ms = now + OTS_CIRCUIT_BREAKER_MS;
            PollOutcome::Error(e.to_string())
        }
    };
    guard.host_backoffs.insert(base_url.to_string(), state);
    save_ots_rate_guard(oake_home, &guard);
    outcome
}

/// Replaces the pending attestation for `commitment_hex` with the calendar's upgrade.
pub(crate) fn splice_upgrade(ots: &[u8], commitment_hex: &str, upgrade: &[u8]) -> Result<Vec<u8>, String> {
    if ots.len() < OTS_MAGIC.len() + 2 + 32 {
        return Err("The .ots file is too short".to_string());
    }
    let start = OTS_MAGIC.len() + 2;
    let tree = parse_timestamp_tree_on_own_stack(ots, start + 32, &ots[start..start + 32]);
    if tree.error.is_some() {
        return Err("The .ots file is damaged".to_string());
    }
    let target = tree
        .pending
        .iter()
        .find(|p| p.commitment_hex.eq_ignore_ascii_case(commitment_hex))
        .ok_or_else(|| "The .ots file has no matching pending attestation".to_string())?;
    let mut out = Vec::with_capacity(ots.len() + upgrade.len());
    out.extend_from_slice(&ots[..target.att_start]);
    out.extend_from_slice(upgrade);
    out.extend_from_slice(&ots[target.att_end..]);
    Ok(out)
}

/// What `upgrade_bundle` did to a proof file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum UpgradeResult {
    /// Nothing to do yet (still waiting for Bitcoin confirmation).
    Unchanged,
    /// The proof file was rewritten; carries the new OTS status.
    Rewritten(String),
    /// A provisional proof couldn't be submitted to an OTS calendar yet.
    Blocked {
        reason: String,
        retry_after_secs: Option<u64>,
        retry_until_ms: Option<u64>,
        error: Option<String>,
    },
}

/// Moves a proof's Bitcoin part forward: a provisional proof is sent to a calendar, a
/// pending one is checked for its Bitcoin attestation. The proof file is rewritten in place.
/// Only the stamped digest (already public in the calendar's batch) is sent.
/// `expected` is (entry id, fingerprint, canonicalization): a file that isn't that proof is left alone.
pub(crate) fn upgrade_bundle(
    client: &Client,
    bundle_path: &Path,
    expected: (&str, &str, &str),
) -> Result<UpgradeResult, String> {
    refuse_link(bundle_path)?;
    let bytes = fs::read(bundle_path).map_err(|e| format!("Failed to read proof: {}", e))?;
    let parts = read_bundle(&bytes)?;
    if !parts.is_proof_of(expected.0, expected.1, expected.2) {
        return Err("This proof file belongs to a different proof".to_string());
    }
    let BundleParts { mut entry, tokens, ots } = parts;
    let oake_home = get_oake_home()?;
    let digest = stamped_digest(&entry)?;

    let (new_ots, new_status) = match entry.ots.status.as_str() {
        "provisional" => {
            let (root, paths) = build_merkle_batch(std::slice::from_ref(&digest))?;
            let mut nonce = [0u8; 16];
            OsRng.fill_bytes(&mut nonce);
            let root_bytes = hex::decode(root.trim_start_matches("sha256:")).map_err(|e| e.to_string())?;
            let mut cal_input = root_bytes;
            cal_input.extend_from_slice(&nonce);
            let calendar_digest = sha256_bytes(&cal_input);
            match submit_blinded_digest_to_calendars(client, &oake_home, &calendar_digest) {
                OtsSubmitOutcome::Success { calendar_host, commitment_hex, response_bytes } => {
                    let path = paths.get(&digest.to_ascii_lowercase()).cloned().unwrap_or_default();
                    let blob = compose_live_calendar_ots_bytes(&digest, &path, &nonce, &response_bytes)?;
                    entry.ots.calendar = calendar_host;
                    if let Some(c) = commitment_hex {
                        entry.ots.batch_id = c;
                    }
                    (blob, "pending")
                }
                OtsSubmitOutcome::RateLimited { retry_after_ms, retry_until_ms } => {
                    return Ok(UpgradeResult::Blocked {
                        reason: "cooldown".to_string(),
                        retry_after_secs: Some(retry_after_ms.div_ceil(1000)),
                        retry_until_ms: Some(retry_until_ms),
                        error: None,
                    });
                }
                OtsSubmitOutcome::CalendarBackoff { retry_after_ms, retry_until_ms } => {
                    return Ok(UpgradeResult::Blocked {
                        reason: "calendar_backoff".to_string(),
                        retry_after_secs: Some(retry_after_ms.div_ceil(1000)),
                        retry_until_ms: Some(retry_until_ms),
                        error: None,
                    });
                }
                OtsSubmitOutcome::Failed { error, retry_until_ms } => {
                    return Ok(UpgradeResult::Blocked {
                        reason: "calendar_unreachable".to_string(),
                        retry_after_secs: retry_until_ms.map(|u| u.saturating_sub(now_ms()).div_ceil(1000)),
                        retry_until_ms,
                        error: Some(error),
                    });
                }
            }
        }
        "pending" => {
            let Some(ots) = ots.as_ref() else { return Ok(UpgradeResult::Unchanged) };
            let check = inspect_ots_proof(ots, &digest);
            if !check.digest_matches {
                return Err("The .ots file is for a different proof".to_string());
            }
            let mut upgraded = None;
            for p in &check.pending {
                let Some(base) = known_calendar(&p.uri) else { continue };
                if let PollOutcome::Upgraded(upgrade) = poll_calendar(client, &oake_home, base, &p.commitment_hex) {
                    upgraded = Some(splice_upgrade(ots, &p.commitment_hex, &upgrade)?);
                    break;
                }
            }
            let Some(blob) = upgraded else { return Ok(UpgradeResult::Unchanged) };
            let after = inspect_ots_proof(&blob, &digest);
            let Some(btc) = after.bitcoin.first() else { return Ok(UpgradeResult::Unchanged) };
            entry.ots.btc_block = Some(btc.btc_block);
            entry.ots.btc_merkle_root = Some(format!("sha256:{}", btc.root_hex));
            entry.ots.upgraded_ts = Some(now_iso());
            (blob, "upgraded")
        }
        _ => return Ok(UpgradeResult::Unchanged),
    };
    entry.ots.status = new_status.to_string();
    let zip = build_bundle_zip_bytes(&entry, &tokens, &new_ots)?;
    write_atomic(bundle_path, &zip)?;
    Ok(UpgradeResult::Rewritten(new_status.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ledger_address_must_be_https_or_this_computer() {
        let _g = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        for (value, ok) in [
            ("https://preview.madara-labs.pages.dev/", true),
            ("http://127.0.0.1:8788", true),
            ("http://madaralabs.cc", false),
            ("https://madaralabs.cc/../x?y", false),
            ("file:///etc/passwd", false),
        ] {
            std::env::set_var("OAKE_LEDGER", value);
            assert_eq!(ledger_endpoint().is_ok(), ok, "{}", value);
        }
        std::env::remove_var("OAKE_LEDGER");
        assert_eq!(ledger_endpoint().unwrap(), DEFAULT_LEDGER);
        assert_eq!(record_url(DEFAULT_LEDGER, 12), "https://madaralabs.cc/records/view?seq=12");
    }

    #[test]
    fn only_listed_calendars_are_polled() {
        assert_eq!(known_calendar("https://alice.btc.calendar.opentimestamps.org"), Some("https://alice.btc.calendar.opentimestamps.org"));
        assert_eq!(known_calendar("https://alice.btc.calendar.opentimestamps.org.evil.com/x"), None);
        assert_eq!(known_calendar("http://alice.btc.calendar.opentimestamps.org"), None);
        assert_eq!(known_calendar("https://127.0.0.1"), None);
    }

    #[test]
    fn a_calendar_upgrade_replaces_exactly_the_pending_attestation() {
        // header | digest | append(01) | attestation(pending "https://a") | trailer bytes
        let digest = [7u8; 32];
        let mut ots = OTS_MAGIC.to_vec();
        ots.push(OTS_VERSION);
        ots.push(OP_SHA256);
        ots.extend_from_slice(&digest);
        ots.extend_from_slice(&[OP_APPEND, 1, 0x01]);
        let att_at = ots.len();
        ots.push(OP_ATTESTATION);
        ots.extend_from_slice(&TAG_PENDING_ATTESTATION);
        let uri = b"https://a";
        ots.push((uri.len() + 1) as u8);
        ots.push(uri.len() as u8);
        ots.extend_from_slice(uri);
        let mut commitment = digest.to_vec();
        commitment.push(0x01);
        let commitment_hex = hex::encode(&commitment);

        // upgrade: sha256, then a Bitcoin attestation at block 5
        let mut upgrade = vec![OP_SHA256, OP_ATTESTATION];
        upgrade.extend_from_slice(&TAG_BITCOIN_ATTESTATION);
        upgrade.extend_from_slice(&[1, 5]);

        let spliced = splice_upgrade(&ots, &commitment_hex, &upgrade).unwrap();
        assert_eq!(&spliced[..att_at], &ots[..att_at]);
        assert_eq!(&spliced[att_at..], &upgrade[..]);
        let check = inspect_ots_proof(&spliced, &format!("sha256:{}", hex::encode(digest)));
        assert!(check.digest_matches);
        assert_eq!(check.bitcoin.first().map(|b| b.btc_block), Some(5));
        assert!(check.pending.is_empty());
        assert!(splice_upgrade(&ots, "00", &upgrade).is_err());
    }
}
