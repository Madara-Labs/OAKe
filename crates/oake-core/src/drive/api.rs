//! Minimal Google Drive v3 REST client (blocking).

use serde::Serialize;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct DriveItem {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub md5: Option<String>,
    pub size: Option<u64>,
    pub parents: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChangeSet {
    pub changed: Vec<DriveItem>,
    pub removed: Vec<String>,
    pub new_start_token: String,
}

/// Base delay for 403/429 retries (1 s, 2 s, 4 s); tests lower it.
pub(crate) static RETRY_BASE_MS: AtomicU64 = AtomicU64::new(1000);

pub const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
pub const NATIVE_PREFIX: &str = "application/vnd.google-apps.";

use super::config;
use md5::{Digest, Md5};
use reqwest::blocking::{Client, RequestBuilder, Response};
use serde_json::Value;
use std::io::{Read, Write};
use std::time::Duration;

trait JsonBody {
    fn json_body(self, v: &Value) -> Self;
}
impl JsonBody for RequestBuilder {
    /// The `reqwest` `json` feature is not enabled in this crate, so set the body by hand.
    fn json_body(self, v: &Value) -> Self {
        self.header("Content-Type", "application/json").body(v.to_string())
    }
}

const FILE_FIELDS: &str = "id,name,mimeType,md5Checksum,size,parents,trashed";

fn escape_q(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\'', "\\'")
}

pub(crate) fn get(client: &Client, token: &str, path: &str) -> RequestBuilder {
    client
        .get(format!("{}{}", config::api_base(), path))
        .bearer_auth(token)
}

/// Send with retries on rate limiting (HTTP 429, or 403 with a rate-limit reason).
/// Google exports documents up to 10 MB only.
pub(crate) const TOO_LARGE_TO_EXPORT: &str = "This Google document is too large to export";

pub(crate) fn send(build: impl Fn() -> RequestBuilder) -> Result<Response, String> {
    let base = RETRY_BASE_MS.load(Ordering::Relaxed);
    for attempt in 0..=3u32 {
        let resp = build()
            .send()
            .map_err(|e| format!("Could not reach Google Drive: {e}"))?;
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        if status.as_u16() == 401 {
            return Err(super::tokens::RECONNECT.to_string());
        }
        let body = resp.text().unwrap_or_default();
        let limited = status.as_u16() == 429
            || (status.as_u16() == 403 && body.contains("ateLimitExceeded"));
        if limited && attempt < 3 {
            std::thread::sleep(Duration::from_millis(base << attempt));
            continue;
        }
        if body.contains("exportSizeLimitExceeded") {
            return Err(TOO_LARGE_TO_EXPORT.to_string());
        }
        return Err(format!("Google Drive error (HTTP {})", status.as_u16()));
    }
    Err("Google Drive is rate limiting requests; try again shortly".to_string())
}

fn json_of(resp: Response) -> Result<Value, String> {
    let text = resp.text().map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("Unexpected response from Google Drive: {e}"))
}

fn item_from(v: &Value) -> Option<DriveItem> {
    Some(DriveItem {
        id: v.get("id")?.as_str()?.to_string(),
        name: v.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(),
        mime_type: v.get("mimeType").and_then(|n| n.as_str()).unwrap_or("").to_string(),
        md5: v.get("md5Checksum").and_then(|n| n.as_str()).map(str::to_string),
        size: v
            .get("size")
            .and_then(|n| n.as_str().and_then(|s| s.parse().ok()).or_else(|| n.as_u64())),
        parents: v
            .get("parents")
            .and_then(|p| p.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
    })
}

fn list_query(token: &str, q: &str) -> Result<Vec<DriveItem>, String> {
    let client = Client::new();
    let fields = format!("nextPageToken,files({FILE_FIELDS})");
    let mut out = Vec::new();
    let mut page: Option<String> = None;
    loop {
        let resp = send(|| {
            let mut r = get(&client, token, "/drive/v3/files").query(&[
                ("q", q),
                ("fields", fields.as_str()),
                ("pageSize", "200"),
                ("orderBy", "name"),
            ]);
            if let Some(p) = &page {
                r = r.query(&[("pageToken", p.as_str())]);
            }
            r
        })?;
        let v = json_of(resp)?;
        for f in v.get("files").and_then(|f| f.as_array()).into_iter().flatten() {
            if f.get("trashed").and_then(|t| t.as_bool()) == Some(true) {
                continue;
            }
            if let Some(item) = item_from(f) {
                if item.mime_type == "application/vnd.google-apps.shortcut" {
                    continue;
                }
                out.push(item);
            }
        }
        match v.get("nextPageToken").and_then(|t| t.as_str()) {
            Some(t) => page = Some(t.to_string()),
            None => return Ok(out),
        }
    }
}

pub fn list_folders(token: &str, parent_id: Option<&str>) -> Result<Vec<DriveItem>, String> {
    let parent = escape_q(parent_id.unwrap_or("root"));
    list_query(
        token,
        &format!("'{parent}' in parents and trashed=false and mimeType='{FOLDER_MIME}'"),
    )
}

pub fn list_children(token: &str, folder_id: &str) -> Result<Vec<DriveItem>, String> {
    list_query(
        token,
        &format!(
            "'{}' in parents and trashed=false and mimeType!='application/vnd.google-apps.shortcut'",
            escape_q(folder_id)
        ),
    )
}

/// Download a file's bytes to `dest`. When `expected_md5` is given it must match, else `dest` is removed.
pub fn download(
    token: &str,
    id: &str,
    expected_md5: Option<&str>,
    dest: &Path,
) -> Result<(), String> {
    let client = Client::new();
    let mut resp = send(|| {
        get(&client, token, &format!("/drive/v3/files/{}", url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>()))
            .query(&[("alt", "media")])
    })?;
    let result = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
        let mut hasher = Md5::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = resp.read(&mut buf).map_err(|e| format!("Download interrupted: {e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        file.flush().map_err(|e| e.to_string())?;
        if let Some(expected) = expected_md5 {
            let got = hex::encode(hasher.finalize());
            if !got.eq_ignore_ascii_case(expected) {
                return Err("Downloaded file failed its checksum".to_string());
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(dest);
    }
    result
}

/// Export format for a Google-native file type: `(extension, export mime type)`.
pub fn export_format(native_mime: &str) -> Option<(&'static str, &'static str)> {
    match native_mime {
        "application/vnd.google-apps.document" => Some((
            "docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )),
        "application/vnd.google-apps.spreadsheet" => Some((
            "xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )),
        "application/vnd.google-apps.presentation" => Some((
            "pptx",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        )),
        "application/vnd.google-apps.drawing" => Some(("pdf", "application/pdf")),
        _ => None,
    }
}

/// Export a Google-native file once to `dest`. Returns the extension used.
pub fn export(token: &str, id: &str, native_mime: &str, dest: &Path) -> Result<&'static str, String> {
    let (ext, mime) = export_format(native_mime)
        .ok_or_else(|| "This Google file type cannot be exported".to_string())?;
    let client = Client::new();
    let resp = send(|| {
        get(
            &client,
            token,
            &format!(
                "/drive/v3/files/{}/export",
                url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>()
            ),
        )
        .query(&[("mimeType", mime)])
    })?;
    let bytes = resp.bytes().map_err(|e| format!("Download interrupted: {e}"))?;
    std::fs::write(dest, &bytes).map_err(|e| e.to_string())?;
    Ok(ext)
}

/// A folder named `name` directly inside `parent_id` (`root` for My Drive), if one exists.
pub fn find_folder(token: &str, name: &str, parent_id: &str) -> Result<Option<String>, String> {
    let q = format!(
        "name='{}' and '{}' in parents and trashed=false and mimeType='{FOLDER_MIME}'",
        escape_q(name),
        escape_q(parent_id)
    );
    Ok(list_query(token, &q)?.into_iter().next().map(|i| i.id))
}

pub fn create_folder(token: &str, name: &str, parent_id: &str) -> Result<String, String> {
    let client = Client::new();
    let body = serde_json::json!({ "name": name, "mimeType": FOLDER_MIME, "parents": [parent_id] });
    let resp = send(|| {
        client
            .post(format!("{}/drive/v3/files", config::api_base()))
            .bearer_auth(token)
            .query(&[("fields", "id")])
            .json_body(&body)
    })?;
    json_of(resp)?
        .get("id")
        .and_then(|i| i.as_str())
        .map(str::to_string)
        .ok_or_else(|| "Google Drive did not return a folder id".to_string())
}

pub fn start_page_token(token: &str) -> Result<String, String> {
    let client = Client::new();
    let v = json_of(send(|| get(&client, token, "/drive/v3/changes/startPageToken"))?)?;
    v.get("startPageToken")
        .and_then(|t| t.as_str())
        .map(str::to_string)
        .ok_or_else(|| "Google Drive returned no start token".to_string())
}

pub fn changes(token: &str, page_token: &str) -> Result<ChangeSet, String> {
    let client = Client::new();
    let fields = format!(
        "nextPageToken,newStartPageToken,changes(fileId,removed,file({FILE_FIELDS}))"
    );
    let mut cs = ChangeSet { changed: vec![], removed: vec![], new_start_token: String::new() };
    let mut page = page_token.to_string();
    loop {
        let v = json_of(send(|| {
            get(&client, token, "/drive/v3/changes").query(&[
                ("pageToken", page.as_str()),
                ("fields", fields.as_str()),
                ("includeRemoved", "true"),
                ("pageSize", "500"),
            ])
        })?)?;
        for c in v.get("changes").and_then(|c| c.as_array()).into_iter().flatten() {
            let id = c.get("fileId").and_then(|i| i.as_str()).unwrap_or("").to_string();
            let trashed = c
                .get("file")
                .and_then(|f| f.get("trashed"))
                .and_then(|t| t.as_bool())
                == Some(true);
            if c.get("removed").and_then(|r| r.as_bool()) == Some(true) || trashed {
                cs.removed.push(id);
            } else if let Some(item) = c.get("file").and_then(item_from) {
                cs.changed.push(item);
            }
        }
        if let Some(n) = v.get("nextPageToken").and_then(|t| t.as_str()) {
            page = n.to_string();
        } else {
            cs.new_start_token = v
                .get("newStartPageToken")
                .and_then(|t| t.as_str())
                .unwrap_or(&page)
                .to_string();
            return Ok(cs);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::testutil::*;

    fn point_at(server: &FakeServer) {
        std::env::set_var("OAKE_GOOGLE_API_BASE", &server.base);
        RETRY_BASE_MS.store(1, Ordering::Relaxed);
    }
    fn unpoint() {
        std::env::remove_var("OAKE_GOOGLE_API_BASE");
    }

    #[test]
    fn list_folders_follows_pagination() {
        let _g = env_guard();
        let server = serve(|r| {
            if r.query.get("pageToken").is_none() {
                Resp::json(200, r#"{"nextPageToken":"p2","files":[{"id":"1","name":"A","mimeType":"application/vnd.google-apps.folder"}]}"#)
            } else {
                Resp::json(200, r#"{"files":[{"id":"2","name":"B","mimeType":"application/vnd.google-apps.folder"}]}"#)
            }
        });
        point_at(&server);
        let items = list_folders("tok", None).unwrap();
        assert_eq!(items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["1", "2"]);
        let first = &server.seen()[0];
        assert_eq!(first.headers["authorization"], "Bearer tok");
        assert!(first.query["q"].contains("'root' in parents"));
        unpoint();
    }

    #[test]
    fn list_children_excludes_trashed_and_shortcuts() {
        let _g = env_guard();
        let server = serve(|_| {
            Resp::json(200, r#"{"files":[
              {"id":"1","name":"keep.txt","mimeType":"text/plain","md5Checksum":"abc","size":"5"},
              {"id":"2","name":"link","mimeType":"application/vnd.google-apps.shortcut"},
              {"id":"3","name":"gone.txt","mimeType":"text/plain","trashed":true}]}"#)
        });
        point_at(&server);
        let items = list_children("tok", "F").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "keep.txt");
        assert_eq!(items[0].size, Some(5));
        assert_eq!(items[0].md5.as_deref(), Some("abc"));
        unpoint();
    }

    #[test]
    fn download_writes_file_and_verifies_md5() {
        let _g = env_guard();
        let server = serve(|_| Resp::bytes(200, b"hello"));
        point_at(&server);
        let dir = tempfile_dir();
        let dest = dir.join("f.txt");
        // md5("hello")
        download("tok", "ID", Some("5d41402abc4b2a76b9719d911017c592"), &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello");
        assert_eq!(server.seen()[0].query["alt"], "media");
        unpoint();
    }

    #[test]
    fn download_md5_mismatch_deletes_partial_file_and_errors() {
        let _g = env_guard();
        let server = serve(|_| Resp::bytes(200, b"hello"));
        point_at(&server);
        let dir = tempfile_dir();
        let dest = dir.join("f.txt");
        let err = download("tok", "ID", Some("00000000000000000000000000000000"), &dest).unwrap_err();
        assert!(err.contains("checksum"), "{err}");
        assert!(!dest.exists());
        unpoint();
    }

    #[test]
    fn unauthorized_maps_to_reconnect_google() {
        let _g = env_guard();
        let server = serve(|_| Resp::json(401, r#"{"error":{"code":401}}"#));
        point_at(&server);
        assert_eq!(list_folders("tok", None).unwrap_err(), "reconnect_google");
        unpoint();
    }

    #[test]
    fn rate_limit_retries_then_succeeds() {
        let _g = env_guard();
        let n = std::sync::atomic::AtomicUsize::new(0);
        let server = serve(move |_| {
            if n.fetch_add(1, Ordering::SeqCst) < 2 {
                Resp::json(403, r#"{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}"#)
            } else {
                Resp::json(200, r#"{"files":[]}"#)
            }
        });
        point_at(&server);
        assert!(list_folders("tok", None).unwrap().is_empty());
        assert_eq!(server.seen().len(), 3);
        unpoint();
    }

    #[test]
    fn changes_collects_changed_removed_and_new_token() {
        let _g = env_guard();
        let server = serve(|r| {
            if r.query.get("pageToken").map(String::as_str) == Some("t1") {
                Resp::json(200, r#"{"nextPageToken":"t2","changes":[
                  {"fileId":"1","removed":false,"file":{"id":"1","name":"a.txt","mimeType":"text/plain","parents":["P"]}}]}"#)
            } else {
                Resp::json(200, r#"{"newStartPageToken":"t3","changes":[{"fileId":"2","removed":true}]}"#)
            }
        });
        point_at(&server);
        let cs = changes("tok", "t1").unwrap();
        assert_eq!(cs.changed.len(), 1);
        assert_eq!(cs.changed[0].parents, vec!["P".to_string()]);
        assert_eq!(cs.removed, vec!["2".to_string()]);
        assert_eq!(cs.new_start_token, "t3");
        unpoint();
    }

    #[test]
    fn start_page_token_is_read() {
        let _g = env_guard();
        let server = serve(|_| Resp::json(200, r#"{"startPageToken":"77"}"#));
        point_at(&server);
        assert_eq!(start_page_token("tok").unwrap(), "77");
        unpoint();
    }

    fn tempfile_dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("oake-drive-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}
