//! Key succession (`OAKe-succession/v1`): an old Ed25519 key hands over to a new one.
//! Both keys sign, and the pair is timestamped against RFC 3161 TSAs and OpenTimestamps.

use super::*;

pub const SUCCESSION_TYPE: &str = "OAKe-succession/v1";
pub const SUCCESSION_STAMP: &str = "OAKe-succession-stamp/v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SuccessionRecord {
    #[serde(rename = "type")]
    pub kind: String,
    pub entry_id: String,
    pub from_pubkey: String,
    pub to_pubkey: String,
    pub created_ts: String,
    pub from_signature: String,
    pub to_signature: String,
    pub stamp: String,
}

#[derive(Debug, Clone)]
pub struct RotateKeyOptions {
    pub successor_home: PathBuf,
    pub offline: bool,
    pub publish: bool,
    pub endpoint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RotateKeyResult {
    pub from_pubkey: String,
    pub to_pubkey: String,
    pub entry_id: String,
    pub bundle_path: String,
    pub tsa_count: usize,
    pub ots_status: String,
    pub published_to: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SuccessionVerifyResult {
    #[serde(rename = "type")]
    pub kind: String,
    pub bundle: String,
    pub entry_id: Option<String>,
    pub from_pubkey: Option<String>,
    pub to_pubkey: Option<String>,
    pub claimed_ts: Option<String>,
    pub verified_time: Option<String>,
    pub time_ok: bool,
    pub time_note: String,
    pub handover_signature_valid: bool,
    pub acceptance_signature_valid: bool,
    pub ots_present: bool,
    pub ots_valid_header: bool,
    pub ots_digest_matches: bool,
    /// False when proof.ots is cut short, unreadable or has extra bytes.
    #[serde(default)]
    pub ots_well_formed: bool,
    pub ots_too_long: bool,
    pub tsa_verified_count: usize,
    pub tsa_failed: Vec<String>,
    pub tsa_timestamps: Vec<String>,
    pub verdict: String,
    pub exit_code: i32,
}

pub fn succession_text(role: &str, from: &str, to: &str, created_ts: &str) -> String {
    format!("{} {}|{}|{}|{}", SUCCESSION_TYPE, role, from, to, created_ts)
}

pub fn succession_digest_hex(
    from_pubkey: &str,
    to_pubkey: &str,
    created_ts: &str,
    from_signature: &str,
    to_signature: &str,
) -> String {
    let text = format!(
        "{}\n{}|{}|{}|{}|{}",
        SUCCESSION_STAMP, from_pubkey, to_pubkey, created_ts, from_signature, to_signature
    );
    hex::encode(sha256_bytes(text.as_bytes()))
}

fn sign_text(signing_key: &SigningKey, text: &str) -> String {
    let sig: Signature = signing_key.sign(text.as_bytes());
    format!("ed25519:{}", hex::encode(sig.to_bytes()))
}

fn verify_ed25519_text(pubkey: &str, signature: &str, text: &str) -> bool {
    let Some(pub_hex) = pubkey.strip_prefix("ed25519:") else {
        return false;
    };
    let Some(sig_hex) = signature.strip_prefix("ed25519:") else {
        return false;
    };
    if pub_hex.len() != 64 || sig_hex.len() != 128 {
        return false;
    }
    let Ok(pub_bytes) = hex::decode(pub_hex) else {
        return false;
    };
    let Ok(sig_bytes) = hex::decode(sig_hex) else {
        return false;
    };
    let Ok(pub_arr): Result<[u8; 32], _> = pub_bytes.try_into() else {
        return false;
    };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&pub_arr) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    verifying_key.verify(text.as_bytes(), &sig).is_ok()
}

fn load_existing_identity_at(home: &Path) -> Result<(StoredIdentityFile, SigningKey), String> {
    let key_path = home.join("id_ed25519.json");
    if !key_path.is_file() {
        return Err(format!("No key found in {}.", home.display()));
    }
    let raw = fs::read_to_string(&key_path)
        .map_err(|e| format!("Failed to read {}: {}", key_path.display(), e))?;
    let stored: StoredIdentityFile = serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse {}: {}", key_path.display(), e))?;
    let seed = decode_pkcs8_pem_seed(&stored.private_key_pem)?;
    let signing_key = SigningKey::from_bytes(&seed);
    Ok((stored, signing_key))
}

fn build_succession_zip(
    succession: &SuccessionRecord,
    tsr_blobs: &[(String, Vec<u8>)],
    ots_blob: &[u8],
) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        let json_str = format!(
            "{}\n",
            serde_json::to_string_pretty(succession).map_err(|e| e.to_string())?
        );
        zip.start_file("succession.json", deflated)
            .map_err(|e| e.to_string())?;
        zip.write_all(json_str.as_bytes())
            .map_err(|e| e.to_string())?;

        for (filename, data) in tsr_blobs {
            let clean = filename.trim_start_matches("rfc3161/");
            zip.start_file(format!("rfc3161/{}", clean), stored)
                .map_err(|e| e.to_string())?;
            zip.write_all(data).map_err(|e| e.to_string())?;
        }

        zip.start_file("proof.ots", stored)
            .map_err(|e| e.to_string())?;
        zip.write_all(ots_blob).map_err(|e| e.to_string())?;

        zip.finish().map_err(|e| e.to_string())?;
    }
    Ok(cursor.into_inner())
}

fn is_strict_utc_iso(ts: &str) -> bool {
    let bytes = ts.as_bytes();
    if bytes.len() < 20 || *bytes.last().unwrap_or(&0) != b'Z' {
        return false;
    }
    let is_d = |i: usize| bytes.get(i).is_some_and(|b| b.is_ascii_digit());
    let is_c = |i: usize, c: u8| bytes.get(i) == Some(&c);
    let base_ok = is_d(0)
        && is_d(1)
        && is_d(2)
        && is_d(3)
        && is_c(4, b'-')
        && is_d(5)
        && is_d(6)
        && is_c(7, b'-')
        && is_d(8)
        && is_d(9)
        && is_c(10, b'T')
        && is_d(11)
        && is_d(12)
        && is_c(13, b':')
        && is_d(14)
        && is_d(15)
        && is_c(16, b':')
        && is_d(17)
        && is_d(18);
    if !base_ok {
        return false;
    }
    if bytes.len() == 20 {
        return true;
    }
    if bytes[19] != b'.' {
        return false;
    }
    let frac = &bytes[20..bytes.len() - 1];
    (1..=9).contains(&frac.len()) && frac.iter().all(|b| b.is_ascii_digit())
}

/// Hands this key over to the key in another OAKe folder. Both keys sign, and the pair is timestamped.
pub fn rotate_key(opts: RotateKeyOptions) -> Result<RotateKeyResult, String> {
    let oake_home = get_oake_home()?;
    let (old_stored, old_key) = load_existing_identity_at(&oake_home).map_err(|_| {
        format!(
            "No key found in {}. Run oake init first.",
            oake_home.display()
        )
    })?;
    let (new_stored, new_key) = load_existing_identity_at(&opts.successor_home).map_err(|_| {
        format!(
            "No key found in {}. Make it first with: OAKE_HOME={} oake init",
            opts.successor_home.display(),
            opts.successor_home.display()
        )
    })?;

    if old_stored.pubkey == new_stored.pubkey {
        return Err(
            "The new key is the same key as the current one. Choose another key.".to_string(),
        );
    }

    let created_ts = now_iso();
    let entry_id = generate_ulid_at(now_ms());
    let from_signature = sign_text(
        &old_key,
        &succession_text("handover", &old_stored.pubkey, &new_stored.pubkey, &created_ts),
    );
    let to_signature = sign_text(
        &new_key,
        &succession_text("accept", &old_stored.pubkey, &new_stored.pubkey, &created_ts),
    );

    let succession = SuccessionRecord {
        kind: SUCCESSION_TYPE.to_string(),
        entry_id: entry_id.clone(),
        from_pubkey: old_stored.pubkey.clone(),
        to_pubkey: new_stored.pubkey.clone(),
        created_ts,
        from_signature,
        to_signature,
        stamp: SUCCESSION_STAMP.to_string(),
    };

    let digest_hex = succession_digest_hex(
        &succession.from_pubkey,
        &succession.to_pubkey,
        &succession.created_ts,
        &succession.from_signature,
        &succession.to_signature,
    );
    let digest = format!("sha256:{}", digest_hex);

    let client = if opts.offline {
        None
    } else {
        Some(build_http_client(HTTP_TIMEOUT_SECS, false)?)
    };

    let mut warnings = Vec::new();
    let tsr_results = if let Some(ref http) = client {
        let (tokens, errs) = stamp_digest_external_tsas(http, &succession.entry_id, &digest);
        if tokens.is_empty() && !errs.is_empty() {
            warnings.push(format!(
                "no timestamp from the external RFC 3161 TSAs ({})",
                errs.join("; ")
            ));
        }
        tokens
    } else {
        Vec::new()
    };

    let (root_hash, merkle_paths) = build_merkle_batch(std::slice::from_ref(&digest))?;
    let mut batch_nonce16 = [0u8; 16];
    OsRng.fill_bytes(&mut batch_nonce16);
    let batch_id = format!("local-{}", generate_ulid_at(now_ms()));
    let root_bytes = hex::decode(root_hash.trim_start_matches("sha256:")).map_err(|e| e.to_string())?;
    let mut cal_input = Vec::with_capacity(48);
    cal_input.extend_from_slice(&root_bytes);
    cal_input.extend_from_slice(&batch_nonce16);
    let calendar_digest32 = sha256_bytes(&cal_input);

    let live_ots = if let Some(ref http) = client {
        match submit_blinded_digest_to_calendars(http, &oake_home, &calendar_digest32) {
            OtsSubmitOutcome::Success { response_bytes, .. } => Some(response_bytes),
            _ => None,
        }
    } else {
        None
    };

    let merkle_path = merkle_paths
        .get(&digest)
        .map(|v| v.as_slice())
        .unwrap_or(&[]);
    let (ots_blob, ots_status) = if let Some(ref resp_bytes) = live_ots {
        (
            compose_live_calendar_ots_bytes(&digest, merkle_path, &batch_nonce16, resp_bytes)?,
            "pending".to_string(),
        )
    } else {
        let provisional_uri = format!(
            "https://alice.btc.calendar.opentimestamps.org/provisional/{}",
            batch_id
        );
        (
            compose_provisional_ots_bytes(&digest, merkle_path, &batch_nonce16, &provisional_uri)?,
            "provisional".to_string(),
        )
    };

    let tsr_blobs: Vec<(String, Vec<u8>)> = tsr_results
        .iter()
        .map(|(_, fname, bytes)| (fname.clone(), bytes.clone()))
        .collect();
    let zip = build_succession_zip(&succession, &tsr_blobs, &ots_blob)?;

    let out_dir = oake_home.join("successions");
    fs::create_dir_all(&out_dir)
        .map_err(|e| format!("Failed to create {}: {}", out_dir.display(), e))?;
    let out_path = out_dir.join(format!("{}.oake-succession.zip", succession.entry_id));
    write_atomic(&out_path, &zip)?;

    let published_to = if opts.publish {
        let endpoint = cli_ops::resolve_endpoint(opts.endpoint.as_deref());
        let http = build_http_client(15, false)?;
        let resp = http
            .post(format!("{}/v1/successions", endpoint))
            .header("Content-Type", "application/oake-bundle+zip")
            .body(zip)
            .send()
            .map_err(|e| format!("POST /v1/successions failed: {}", e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            return Err(format!("POST /v1/successions failed ({}): {}", status, text));
        }
        Some(endpoint)
    } else {
        None
    };

    Ok(RotateKeyResult {
        from_pubkey: old_stored.pubkey,
        to_pubkey: new_stored.pubkey,
        entry_id,
        bundle_path: clean_path_string(&out_path),
        tsa_count: tsr_blobs.len(),
        ots_status,
        published_to,
        warnings,
    })
}

/// Checks a key handover bundle: both signatures, the timestamped digest, the timestamp tokens,
/// and that the claimed signing time agrees with the verified timestamp.
pub fn verify_succession_bundle(
    bundle_path: &Path,
    ca_file: Option<&Path>,
) -> Result<SuccessionVerifyResult, String> {
    if !bundle_path.is_file() {
        return Err(format!("Proof bundle not found: {}", bundle_path.display()));
    }
    if let Some(ca) = ca_file {
        if !ca.is_file() {
            return Err(format!("Root file not found: {}", ca.display()));
        }
    }
    let zip_bytes = fs::read(bundle_path)
        .map_err(|e| format!("Failed to read {}: {}", bundle_path.display(), e))?;
    let files = read_zip_entries_limited(&zip_bytes, &bundle_path.to_string_lossy())?;

    let raw = files
        .get("succession.json")
        .ok_or_else(|| "Invalid succession bundle: missing succession.json".to_string())?;
    let val: Value = serde_json::from_slice(raw)
        .map_err(|e| format!("Invalid succession.json in bundle: {}", e))?;

    let entry_id = val.get("entry_id").and_then(|v| v.as_str()).map(String::from);
    let from_pubkey = val.get("from_pubkey").and_then(|v| v.as_str()).unwrap_or("");
    let to_pubkey = val.get("to_pubkey").and_then(|v| v.as_str()).unwrap_or("");
    let created_ts = val.get("created_ts").and_then(|v| v.as_str()).unwrap_or("");
    let from_sig = val.get("from_signature").and_then(|v| v.as_str()).unwrap_or("");
    let to_sig = val.get("to_signature").and_then(|v| v.as_str()).unwrap_or("");

    let handover_ok = verify_ed25519_text(
        from_pubkey,
        from_sig,
        &succession_text("handover", from_pubkey, to_pubkey, created_ts),
    );
    let accept_ok = verify_ed25519_text(
        to_pubkey,
        to_sig,
        &succession_text("accept", from_pubkey, to_pubkey, created_ts),
    );

    let digest_hex = succession_digest_hex(from_pubkey, to_pubkey, created_ts, from_sig, to_sig);
    let digest_prefixed = format!("sha256:{}", digest_hex);

    let (ots_present, ots_valid_header, ots_digest_matches, ots_well_formed, ots_too_long) = match files.get("proof.ots") {
        Some(ots_bytes) => {
            let check = inspect_ots_proof(ots_bytes, &digest_prefixed);
            (true, check.valid_header, check.digest_matches, check.well_formed, check.too_long)
        }
        None => (false, false, false, false, false),
    };
    let ots_ok = ots_present && ots_valid_header && ots_digest_matches && (ots_well_formed || ots_too_long);

    let digest32: Option<[u8; 32]> = hex::decode(&digest_hex)
        .ok()
        .and_then(|v| v.try_into().ok());

    let mut verified_times: Vec<String> = Vec::new();
    let mut tsa_failed: Vec<String> = Vec::new();

    for (name, buf) in &files {
        if !name.starts_with("rfc3161/") || !name.ends_with(".tsr") {
            continue;
        }
        if buf.first() != Some(&0x30) {
            continue;
        }
        match verify_tsr_signature(&digest_hex, buf, ca_file) {
            Some((true, _)) => {
                if let Some(ref d32) = digest32 {
                    if let Ok(parsed) = parse_rfc3161_timestamp_resp(buf, d32) {
                        if let Some(gt) = parsed.gen_time {
                            verified_times.push(gt);
                        }
                    }
                }
            }
            Some((false, _)) => {
                tsa_failed.push(name.clone());
            }
            None => {}
        }
    }

    const SKEW_MS: i64 = 10 * 60 * 1000;
    let verified_at_ms: Option<i64> = verified_times
        .iter()
        .filter_map(|t| DateTime::parse_from_rfc3339(t).ok().map(|dt| dt.timestamp_millis()))
        .min();

    let claimed_dt = if is_strict_utc_iso(created_ts) {
        DateTime::parse_from_rfc3339(created_ts).ok()
    } else {
        None
    };

    let (time_ok, time_note) = match (claimed_dt, verified_at_ms) {
        (None, _) => (
            false,
            "MISMATCH: claimed time is not a valid timestamp".to_string(),
        ),
        (Some(cdt), Some(v_ms)) => {
            let claimed_ms = cdt.timestamp() * 1000;
            if claimed_ms > v_ms {
                (
                    false,
                    "MISMATCH: claimed time is after the timestamp".to_string(),
                )
            } else if v_ms - claimed_ms > SKEW_MS {
                (
                    false,
                    "MISMATCH: claimed time is more than 10 minutes before the timestamp"
                        .to_string(),
                )
            } else {
                (
                    true,
                    "OK, the claimed time matches the timestamp".to_string(),
                )
            }
        }
        (Some(_), None) => (true, "not checked (no timestamp verified)".to_string()),
    };

    let signatures_ok = handover_ok && accept_ok;
    let verdict = if !signatures_ok || !ots_ok || !tsa_failed.is_empty() || !time_ok {
        "FAILED"
    } else if verified_times.is_empty() || ots_too_long {
        "INCOMPLETE"
    } else {
        "VERIFIED"
    };
    let exit_code = match verdict {
        "VERIFIED" => 0,
        "INCOMPLETE" => 2,
        _ => 1,
    };

    let verified_time = verified_at_ms.and_then(|ms| {
        Utc.timestamp_millis_opt(ms)
            .single()
            .map(format_iso_millis)
    });

    Ok(SuccessionVerifyResult {
        kind: SUCCESSION_TYPE.to_string(),
        bundle: clean_path_string(bundle_path),
        entry_id,
        from_pubkey: if from_pubkey.is_empty() {
            None
        } else {
            Some(from_pubkey.to_string())
        },
        to_pubkey: if to_pubkey.is_empty() {
            None
        } else {
            Some(to_pubkey.to_string())
        },
        claimed_ts: if created_ts.is_empty() {
            None
        } else {
            Some(created_ts.to_string())
        },
        verified_time,
        time_ok,
        time_note,
        handover_signature_valid: handover_ok,
        acceptance_signature_valid: accept_ok,
        ots_present,
        ots_valid_header,
        ots_digest_matches,
        ots_well_formed,
        ots_too_long,
        tsa_verified_count: verified_times.len(),
        tsa_failed,
        tsa_timestamps: verified_times,
        verdict: verdict.to_string(),
        exit_code,
    })
}
