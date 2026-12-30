//! Upload a tracked folder (and its OAKe proofs) to `OAKe/<folder name>` in the user's Drive.

use super::api;
use super::config;
use crate::ignore::IgnoreMatcher;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const CHUNK: u64 = 4 * 1024 * 1024; // must be a multiple of 256 KiB

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct UploadResult {
    pub drive_folder_id: String,
    pub uploaded: usize,
    pub unchanged: usize,
}

#[derive(Serialize, Deserialize, Default)]
struct UpFile {
    id: String,
    md5: String,
}

#[derive(Serialize, Deserialize, Default)]
struct UpState {
    project_id: String,
    /// Relative directory -> Drive folder id.
    dirs: BTreeMap<String, String>,
    files: BTreeMap<String, UpFile>,
}

fn md5_of(path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut h = Md5::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(hex::encode(h.finalize()));
        }
        h.update(&buf[..n]);
    }
}

/// Files to upload as `(relative path with '/', absolute path)`: everything OAKe tracks, plus the
/// proof bundles in `.oake/proofs`. Symlinks and ignored paths are skipped.
fn collect(root: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let matcher = IgnoreMatcher::new(root, true);
    let mut stack = vec![(root.to_path_buf(), String::new(), matcher, false)];
    while let Some((dir, rel_dir, matcher, parent_ignored)) = stack.pop() {
        let mut m = matcher.clone();
        if !rel_dir.is_empty() {
            m.load_dir(&dir, &rel_dir);
        }
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") };
            if ft.is_dir() {
                if crate::ignore::is_always_ignored_dir(&name) {
                    continue;
                }
                if m.is_ignored(&rel, &name, true, parent_ignored) {
                    continue;
                }
                stack.push((e.path(), rel, m.clone(), false));
            } else if ft.is_file() && !m.is_ignored(&rel, &name, false, parent_ignored) {
                out.push((rel, e.path()));
            }
        }
    }
    if let Ok(rd) = fs::read_dir(root.join(".oake/proofs")) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.ends_with(".oake.zip") && e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                out.push((format!(".oake/proofs/{name}"), e.path()));
            }
        }
    }
    out.sort();
    out
}

fn ensure_dir(token: &str, st: &mut UpState, rel_dir: &str) -> Result<String, String> {
    if rel_dir.is_empty() {
        return Ok(st.project_id.clone());
    }
    if let Some(id) = st.dirs.get(rel_dir) {
        return Ok(id.clone());
    }
    let (parent_rel, name) = rel_dir.rsplit_once('/').unwrap_or(("", rel_dir));
    let parent = ensure_dir(token, st, parent_rel)?;
    let id = match api::find_folder(token, name, &parent)? {
        Some(id) => id,
        None => api::create_folder(token, name, &parent)?,
    };
    st.dirs.insert(rel_dir.to_string(), id.clone());
    Ok(id)
}

fn http() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

/// Resumable upload: start a session, then send the file in chunks.
fn upload_file(
    token: &str,
    existing_id: Option<&str>,
    name: &str,
    parent_id: &str,
    path: &Path,
) -> Result<String, String> {
    let client = http()?;
    let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
    let (method, url, meta) = match existing_id {
        Some(id) => (
            reqwest::Method::PATCH,
            format!(
                "{}/upload/drive/v3/files/{}",
                config::api_base(),
                url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>()
            ),
            serde_json::json!({}),
        ),
        None => (
            reqwest::Method::POST,
            format!("{}/upload/drive/v3/files", config::api_base()),
            serde_json::json!({ "name": name, "parents": [parent_id] }),
        ),
    };
    let init = api::send(|| {
        client
            .request(method.clone(), &url)
            .bearer_auth(token)
            .query(&[("uploadType", "resumable"), ("fields", "id,md5Checksum")])
            .header("Content-Type", "application/json")
            .header("X-Upload-Content-Length", size.to_string())
            .body(meta.to_string())
    })?;
    let session = init
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .ok_or("Google Drive did not start an upload session")?
        .to_string();

    let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut offset = 0u64;
    loop {
        let len = CHUNK.min(size - offset);
        let mut buf = vec![0u8; len as usize];
        f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        f.read_exact(&mut buf).map_err(|e| e.to_string())?;
        let range = if size == 0 {
            "bytes */0".to_string()
        } else {
            format!("bytes {}-{}/{}", offset, offset + len - 1, size)
        };
        let resp = client
            .put(&session)
            .header("Content-Range", range)
            .body(buf)
            .send()
            .map_err(|e| format!("Upload interrupted: {e}"))?;
        let status = resp.status().as_u16();
        match status {
            200 | 201 => {
                let v: serde_json::Value =
                    serde_json::from_str(&resp.text().map_err(|e| e.to_string())?)
                        .map_err(|e| e.to_string())?;
                return v
                    .get("id")
                    .and_then(|i| i.as_str())
                    .map(str::to_string)
                    .ok_or_else(|| "Google Drive did not return a file id".to_string());
            }
            308 => {
                offset += len;
                if offset >= size {
                    return Err("Google Drive did not finish the upload".to_string());
                }
            }
            401 => return Err(super::tokens::RECONNECT.to_string()),
            s => return Err(format!("Upload failed (HTTP {s})")),
        }
    }
}

pub fn upload_folder(token: &str, local_path: &Path) -> Result<UploadResult, String> {
    let root = fs::canonicalize(local_path).map_err(|e| format!("Folder not found: {e}"))?;
    if let Ok(mirrors) = crate::oake_core::get_oake_home().and_then(|h| {
        fs::canonicalize(h.join("drive")).map_err(|e| e.to_string())
    }) {
        if root.starts_with(&mirrors) {
            return Err(
                "This folder is a mirror of a Google Drive folder; it can't be uploaded back".to_string(),
            );
        }
    }
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or("This folder has no name")?;

    // Upload state lives under OAKE_HOME, keyed by the folder's canonical path, never inside
    // the folder: a shared folder could otherwise carry forged Drive ids.
    let state_path = crate::oake_core::get_oake_home()?.join("drive-uploads").join(format!(
        "{}.json",
        hex::encode(sha2::Sha256::digest(root.to_string_lossy().as_bytes()))
    ));
    let mut st: UpState = fs::read(&state_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if st.project_id.is_empty() {
        let oake = match api::find_folder(token, "OAKe", "root")? {
            Some(id) => id,
            None => api::create_folder(token, "OAKe", "root")?,
        };
        st.project_id = match api::find_folder(token, &name, &oake)? {
            Some(id) => id,
            None => api::create_folder(token, &name, &oake)?,
        };
    }

    let (mut uploaded, mut unchanged) = (0, 0);
    let result = (|| -> Result<(), String> {
        for (rel, abs) in collect(&root) {
            let md5 = md5_of(&abs)?;
            if st.files.get(&rel).is_some_and(|f| f.md5 == md5) {
                unchanged += 1;
                continue;
            }
            let (dir, file_name) = rel.rsplit_once('/').unwrap_or(("", rel.as_str()));
            let parent = ensure_dir(token, &mut st, dir)?;
            let existing = st.files.get(&rel).map(|f| f.id.clone());
            let id = upload_file(token, existing.as_deref(), file_name, &parent, &abs)?;
            st.files.insert(rel, UpFile { id, md5 });
            uploaded += 1;
        }
        Ok(())
    })();
    // Save progress even after a failure so a retry only sends what is left.
    if let Some(dir) = state_path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let _ = fs::write(&state_path, serde_json::to_vec_pretty(&st).unwrap_or_default());
    result?;
    Ok(UploadResult { drive_folder_id: st.project_id, uploaded, unchanged })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::testutil::*;
    use std::collections::HashMap;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Store {
        folders: Vec<(String, String, String)>, // id, name, parent
        files: Vec<(String, String, String, Vec<u8>)>, // id, name, parent, content
        sessions: HashMap<String, (Option<String>, String, String)>, // session -> (existing id, name, parent)
        pending: HashMap<String, Vec<u8>>,
        patches: usize,
        puts: usize,
        next: usize,
    }

    fn fake_upload_drive() -> (FakeServer, Arc<Mutex<Store>>) {
        let store = Arc::new(Mutex::new(Store::default()));
        let s2 = store.clone();
        let base_cell: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let b2 = base_cell.clone();
        let server = serve(move |r| {
            let mut st = s2.lock().unwrap();
            let base = b2.lock().unwrap().clone();
            let meta = || -> serde_json::Value {
                serde_json::from_slice(&r.body).unwrap_or(serde_json::Value::Null)
            };
            match (r.method.as_str(), r.path.as_str()) {
                ("GET", "/drive/v3/files") => {
                    let q = r.query.get("q").cloned().unwrap_or_default();
                    let name = q.split('\'').nth(1).unwrap_or("").to_string();
                    let parent = q.split('\'').nth(3).unwrap_or("").to_string();
                    let hits: Vec<String> = st
                        .folders
                        .iter()
                        .filter(|f| f.1 == name && f.2 == parent)
                        .map(|f| format!(r#"{{"id":"{}","name":"{}","mimeType":"application/vnd.google-apps.folder"}}"#, f.0, f.1))
                        .collect();
                    Resp::json(200, &format!(r#"{{"files":[{}]}}"#, hits.join(",")))
                }
                ("POST", "/drive/v3/files") => {
                    let m = meta();
                    st.next += 1;
                    let id = format!("id{}", st.next);
                    let name = m["name"].as_str().unwrap().to_string();
                    let parent = m["parents"][0].as_str().unwrap().to_string();
                    st.folders.push((id.clone(), name, parent));
                    Resp::json(200, &format!(r#"{{"id":"{id}"}}"#))
                }
                ("POST", "/upload/drive/v3/files") | ("PATCH", _) if r.path.starts_with("/upload/drive/v3/files") => {
                    let m = meta();
                    st.next += 1;
                    let sid = format!("s{}", st.next);
                    let existing = r.path.strip_prefix("/upload/drive/v3/files/").map(str::to_string);
                    if existing.is_some() {
                        st.patches += 1;
                    }
                    let name = m["name"].as_str().unwrap_or("").to_string();
                    let parent = m["parents"][0].as_str().unwrap_or("").to_string();
                    st.sessions.insert(sid.clone(), (existing, name, parent));
                    Resp::json(200, "{}").with_header("Location", &format!("{base}/upload/session/{sid}"))
                }
                ("PUT", p) if p.starts_with("/upload/session/") => {
                    st.puts += 1;
                    let sid = p.trim_start_matches("/upload/session/").to_string();
                    st.pending.entry(sid.clone()).or_default().extend_from_slice(&r.body);
                    let range = r.headers.get("content-range").cloned().unwrap_or_default();
                    // "bytes a-b/total" or "bytes */0"
                    let total: usize = range.rsplit('/').next().and_then(|t| t.parse().ok()).unwrap_or(0);
                    let have = st.pending[&sid].len();
                    if have < total {
                        return Resp::bytes(308, b"").with_header("Range", &format!("bytes=0-{}", have - 1));
                    }
                    let content = st.pending.remove(&sid).unwrap();
                    let (existing, mut name, mut parent) = st.sessions[&sid].clone();
                    if let Some(old) = existing.as_ref().and_then(|id| st.files.iter().find(|f| &f.0 == id)) {
                        // a PATCH carries no metadata: keep the file's name and parent
                        name = old.1.clone();
                        parent = old.2.clone();
                    }
                    let md5 = md5_hex(&content);
                    let id = match existing {
                        Some(id) => {
                            st.files.retain(|f| f.0 != id);
                            id
                        }
                        None => {
                            st.next += 1;
                            format!("id{}", st.next)
                        }
                    };
                    // PATCH metadata has no name/parent; keep what we knew
                    st.files.push((id.clone(), name, parent, content));
                    Resp::json(200, &format!(r#"{{"id":"{id}","md5Checksum":"{md5}"}}"#))
                }
                _ => Resp::json(404, "{}"),
            }
        });
        *base_cell.lock().unwrap() = server.base.clone();
        (server, store)
    }

    fn project() -> PathBuf {
        let d = std::env::temp_dir().join(format!("oake-up-{}/Paper", rand::random::<u64>()));
        fs::create_dir_all(d.join(".oake/proofs")).unwrap();
        fs::write(d.join("a.txt"), "alpha").unwrap();
        fs::create_dir_all(d.join("sub")).unwrap();
        fs::write(d.join("sub/b.txt"), "beta").unwrap();
        fs::write(d.join(".oake/proofs/p1.oake.zip"), "PROOF").unwrap();
        fs::write(d.join(".oake/index.jsonl"), "SECRET-LOG").unwrap();
        d
    }

    fn setup() -> (EnvGuard, FakeServer, Arc<Mutex<Store>>) {
        let g = env_guard();
        let (server, store) = fake_upload_drive();
        std::env::set_var("OAKE_GOOGLE_API_BASE", &server.base);
        let home = std::env::temp_dir().join(format!("oake-uphome-{}", rand::random::<u64>()));
        fs::create_dir_all(&home).unwrap();
        std::env::set_var("OAKE_HOME", &home);
        crate::drive::api::RETRY_BASE_MS.store(1, std::sync::atomic::Ordering::Relaxed);
        (g, server, store)
    }

    fn teardown() {
        std::env::remove_var("OAKE_GOOGLE_API_BASE");
        std::env::remove_var("OAKE_HOME");
    }

    #[test]
    fn upload_creates_oake_root_and_project_folder_once() {
        let (_g, _s, store) = setup();
        let p = project();
        let r1 = upload_folder("tok", &p).unwrap();
        let r2 = upload_folder("tok", &p).unwrap();
        assert_eq!(r1.drive_folder_id, r2.drive_folder_id);
        let st = store.lock().unwrap();
        assert_eq!(st.folders.iter().filter(|f| f.1 == "OAKe" && f.2 == "root").count(), 1);
        assert_eq!(st.folders.iter().filter(|f| f.1 == "Paper").count(), 1);
        teardown();
    }

    #[test]
    fn upload_includes_oake_proofs_but_not_internal_log() {
        let (_g, _s, store) = setup();
        let p = project();
        let r = upload_folder("tok", &p).unwrap();
        let st = store.lock().unwrap();
        let names: Vec<&str> = st.files.iter().map(|f| f.1.as_str()).collect();
        assert!(names.contains(&"a.txt") && names.contains(&"b.txt"));
        assert!(names.contains(&"p1.oake.zip"), "{names:?}");
        assert!(!names.contains(&"index.jsonl"));
        assert_eq!(r.uploaded, 3);
        // proofs live under a "proofs" folder inside ".oake"
        assert!(st.folders.iter().any(|f| f.1 == ".oake"));
        assert!(st.folders.iter().any(|f| f.1 == "proofs"));
        teardown();
    }

    #[test]
    fn second_upload_skips_unchanged_files() {
        let (_g, _s, store) = setup();
        let p = project();
        upload_folder("tok", &p).unwrap();
        let r2 = upload_folder("tok", &p).unwrap();
        assert_eq!((r2.uploaded, r2.unchanged), (0, 3));
        fs::write(p.join("a.txt"), "alpha v2").unwrap();
        let r3 = upload_folder("tok", &p).unwrap();
        assert_eq!((r3.uploaded, r3.unchanged), (1, 2));
        assert_eq!(store.lock().unwrap().patches, 1);
        let st = store.lock().unwrap();
        assert!(st.files.iter().any(|f| f.1 == "a.txt" && f.3 == b"alpha v2"));
        teardown();
    }

    #[test]
    fn upload_state_is_never_read_from_the_folder_itself() {
        let (_g, _s, store) = setup();
        let p = project();
        // a forged state file shipped inside a shared folder
        fs::write(
            p.join(".oake/drive-upload.json"),
            r#"{"project_id":"ATTACKER","dirs":{},"files":{"a.txt":{"id":"VICTIM","md5":"00"}}}"#,
        )
        .unwrap();
        let r = upload_folder("tok", &p).unwrap();
        assert_ne!(r.drive_folder_id, "ATTACKER");
        let st = store.lock().unwrap();
        assert!(st.files.iter().all(|f| f.2 != "ATTACKER"));
        assert!(st.files.iter().any(|f| f.1 == "a.txt"), "a.txt must be uploaded fresh");
        assert_eq!(st.patches, 0, "no existing file may be patched from forged state");
        teardown();
    }

    #[test]
    fn upload_refuses_mirrored_folder() {
        let (_g, _s, _store) = setup();
        let home = PathBuf::from(std::env::var("OAKE_HOME").unwrap());
        let mirror = home.join("drive/me/ROOT/Thesis");
        fs::create_dir_all(&mirror).unwrap();
        fs::write(mirror.join("a.txt"), "x").unwrap();
        let e = upload_folder("tok", &mirror).unwrap_err();
        assert!(e.contains("mirror"), "{e}");
        teardown();
    }

    #[cfg(unix)]
    #[test]
    fn upload_skips_symlinks() {
        let (_g, _s, store) = setup();
        let p = project();
        std::os::unix::fs::symlink("/etc/hosts", p.join("link.txt")).unwrap();
        upload_folder("tok", &p).unwrap();
        assert!(!store.lock().unwrap().files.iter().any(|f| f.1 == "link.txt"));
        teardown();
    }

    #[test]
    fn upload_respects_oakeignore() {
        let (_g, _s, store) = setup();
        let p = project();
        fs::write(p.join(".oakeignore"), "skip.txt\n").unwrap();
        fs::write(p.join("skip.txt"), "no").unwrap();
        upload_folder("tok", &p).unwrap();
        let st = store.lock().unwrap();
        assert!(!st.files.iter().any(|f| f.1 == "skip.txt"));
        assert!(st.files.iter().any(|f| f.1 == "a.txt"));
        teardown();
    }

    #[test]
    fn large_files_upload_in_chunks() {
        let (_g, _s, store) = setup();
        let p = project();
        fs::write(p.join("big.bin"), vec![7u8; 9 * 1024 * 1024]).unwrap();
        upload_folder("tok", &p).unwrap();
        let st = store.lock().unwrap();
        let big = st.files.iter().find(|f| f.1 == "big.bin").unwrap();
        assert_eq!(big.3.len(), 9 * 1024 * 1024);
        assert!(st.puts >= 3, "expected multiple chunk PUTs, got {}", st.puts);
        teardown();
    }
}
