//! Tiny in-process HTTP server for tests. Tests that change environment variables must hold
//! `ENV_LOCK` for their whole body.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

pub static ENV_LOCK: Mutex<()> = Mutex::new(());

/// Holds both our env lock and the crate-wide `OAKE_HOME` lock used by the other tests.
pub struct EnvGuard {
    _env: std::sync::MutexGuard<'static, ()>,
    _home: std::sync::MutexGuard<'static, ()>,
}

pub fn env_guard() -> EnvGuard {
    let env = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let home = crate::oake_core::HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    EnvGuard { _env: env, _home: home }
}

#[derive(Clone, Debug)]
pub struct Req {
    pub method: String,
    pub path: String,
    pub query: HashMap<String, String>,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

pub struct Resp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Resp {
    pub fn json(status: u16, body: &str) -> Resp {
        Resp {
            status,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: body.as_bytes().to_vec(),
        }
    }
    pub fn bytes(status: u16, body: &[u8]) -> Resp {
        Resp { status, headers: vec![], body: body.to_vec() }
    }
    pub fn with_header(mut self, k: &str, v: &str) -> Resp {
        self.headers.push((k.into(), v.into()));
        self
    }
}

pub struct FakeServer {
    pub base: String,
    pub requests: Arc<Mutex<Vec<Req>>>,
}

impl FakeServer {
    pub fn seen(&self) -> Vec<Req> {
        self.requests.lock().unwrap().clone()
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

pub fn serve<F>(handler: F) -> FakeServer
where
    F: Fn(&Req) -> Resp + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let requests: Arc<Mutex<Vec<Req>>> = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(handler);
    let log = requests.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let handler = handler.clone();
            let log = log.clone();
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                let head_end = loop {
                    if let Some(i) = find_header_end(&buf) {
                        break i;
                    }
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.split("\r\n");
                let first = lines.next().unwrap_or("");
                let mut parts = first.split(' ');
                let method = parts.next().unwrap_or("").to_string();
                let target = parts.next().unwrap_or("/").to_string();
                let mut headers = HashMap::new();
                for l in lines {
                    if let Some((k, v)) = l.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
                let len: usize = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let mut body = buf[head_end + 4..].to_vec();
                while body.len() < len {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => body.extend_from_slice(&chunk[..n]),
                    }
                }
                let (path, qs) = target.split_once('?').unwrap_or((target.as_str(), ""));
                let query: HashMap<String, String> =
                    url::form_urlencoded::parse(qs.as_bytes()).into_owned().collect();
                let req = Req { method, path: path.to_string(), query, headers, body };
                log.lock().unwrap().push(req.clone());
                let resp = handler(&req);
                let mut out = format!("HTTP/1.1 {} X\r\n", resp.status);
                for (k, v) in &resp.headers {
                    out.push_str(&format!("{k}: {v}\r\n"));
                }
                out.push_str(&format!(
                    "Content-Length: {}\r\nConnection: close\r\n\r\n",
                    resp.body.len()
                ));
                let _ = stream.write_all(out.as_bytes());
                let _ = stream.write_all(&resp.body);
                let _ = stream.flush();
            });
        }
    });
    FakeServer { base, requests }
}

// ---------------------------------------------------------------------------
// A small in-memory Drive for mirror/upload tests.
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct FakeNode {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub parent: String,
    pub content: Vec<u8>,
    /// Report a wrong md5Checksum so downloads fail verification.
    pub corrupt: bool,
}

pub fn file(id: &str, name: &str, parent: &str, content: &str) -> FakeNode {
    FakeNode {
        id: id.into(),
        name: name.into(),
        mime: "text/plain".into(),
        parent: parent.into(),
        content: content.as_bytes().to_vec(),
        corrupt: false,
    }
}

pub fn folder(id: &str, name: &str, parent: &str) -> FakeNode {
    FakeNode {
        id: id.into(),
        name: name.into(),
        mime: "application/vnd.google-apps.folder".into(),
        parent: parent.into(),
        content: vec![],
        corrupt: false,
    }
}

pub struct FakeDrive {
    pub nodes: Arc<Mutex<Vec<FakeNode>>>,
    /// (status, body) returned by GET /drive/v3/changes.
    pub changes: Arc<Mutex<(u16, String)>>,
}

pub fn md5_hex(bytes: &[u8]) -> String {
    use md5::{Digest, Md5};
    hex::encode(Md5::digest(bytes))
}

pub fn fake_drive(nodes: Vec<FakeNode>) -> (FakeServer, FakeDrive) {
    let nodes = Arc::new(Mutex::new(nodes));
    let changes = Arc::new(Mutex::new((200u16, r#"{"newStartPageToken":"s2","changes":[]}"#.to_string())));
    let (n2, c2) = (nodes.clone(), changes.clone());
    let server = serve(move |r| {
        let nodes = n2.lock().unwrap();
        let p = r.path.as_str();
        if p == "/drive/v3/files" {
            let q = r.query.get("q").cloned().unwrap_or_default();
            let parent = q.split('\'').nth(1).unwrap_or("").to_string();
            let files: Vec<String> = nodes
                .iter()
                .filter(|n| n.parent == parent)
                .map(|n| {
                    let md5 = if n.corrupt { "0".repeat(32) } else { md5_hex(&n.content) };
                    let is_dir = n.mime == "application/vnd.google-apps.folder";
                    let md5_field = if is_dir || n.mime.starts_with("application/vnd.google-apps.") {
                        String::new()
                    } else {
                        format!(r#","md5Checksum":"{md5}","size":"{}""#, n.content.len())
                    };
                    format!(
                        r#"{{"id":"{}","name":{},"mimeType":"{}","parents":["{}"]{md5_field}}}"#,
                        n.id,
                        serde_json::to_string(&n.name).unwrap(),
                        n.mime,
                        n.parent
                    )
                })
                .collect();
            return Resp::json(200, &format!(r#"{{"files":[{}]}}"#, files.join(",")));
        }
        if p == "/drive/v3/changes/startPageToken" {
            return Resp::json(200, r#"{"startPageToken":"s1"}"#);
        }
        if p == "/drive/v3/changes" {
            let c = c2.lock().unwrap();
            return Resp::json(c.0, &c.1);
        }
        if let Some(rest) = p.strip_prefix("/drive/v3/files/") {
            if let Some(id) = rest.strip_suffix("/export") {
                let node = nodes.iter().find(|n| n.id == id);
                if node.is_some_and(|n| n.corrupt) {
                    return Resp::json(403, r#"{"error":{"errors":[{"reason":"exportSizeLimitExceeded"}],"code":403}}"#);
                }
                let content = node.map(|n| n.content.clone()).unwrap_or_default();
                return Resp::bytes(200, if content.is_empty() { b"EXPORTED" } else { &content });
            }
            if let Some(n) = nodes.iter().find(|n| n.id == rest) {
                return Resp::bytes(200, &n.content);
            }
        }
        Resp::json(404, "{}")
    });
    (server, FakeDrive { nodes, changes })
}
