//! OAuth 2.0 for installed apps: system browser, PKCE (S256), loopback redirect.

#[derive(Clone, Debug)]
pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at_ms: u64,
    pub email: Option<String>,
}

use super::config;
use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;
const LOOPBACK_WAIT: Duration = Duration::from_secs(120);

pub fn challenge_for(verifier: &str) -> String {
    B64.encode(Sha256::digest(verifier.as_bytes()))
}

pub fn new_pkce() -> Pkce {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let verifier = B64.encode(raw);
    let challenge = challenge_for(&verifier);
    Pkce { verifier, challenge }
}

pub fn build_auth_url(client_id: &str, redirect_uri: &str, state: &str, challenge: &str) -> String {
    let mut u = url::Url::parse(&config::auth_base()).expect("valid auth base url");
    u.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &config::SCOPES.join(" "))
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent");
    u.to_string()
}

/// `request_line` is the first line of the browser's request, e.g. `GET /?code=..&state=.. HTTP/1.1`.
pub fn parse_redirect(request_line: &str, expected_state: &str) -> Result<String, String> {
    let target = request_line
        .split_whitespace()
        .nth(1)
        .ok_or("Malformed sign-in redirect")?;
    let parsed = url::Url::parse(&format!("http://127.0.0.1{target}"))
        .map_err(|_| "Malformed sign-in redirect".to_string())?;
    let q: std::collections::HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    if q.get("state").map(String::as_str) != Some(expected_state) {
        return Err("Sign-in was rejected: state mismatch".to_string());
    }
    if let Some(err) = q.get("error") {
        return Err(format!("Google sign-in failed: {err}"));
    }
    q.get("code")
        .cloned()
        .ok_or_else(|| "Google sign-in returned no code".to_string())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn email_from_id_token(id_token: &str) -> Option<String> {
    let payload = id_token.split('.').nth(1)?;
    let bytes = B64.decode(payload).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    v.get("email")?.as_str().map(str::to_string)
}

pub(crate) fn tokens_from_response(v: &serde_json::Value) -> Result<Tokens, String> {
    let access = v
        .get("access_token")
        .and_then(|a| a.as_str())
        .ok_or("Google returned no access token")?;
    let expires_in = v.get("expires_in").and_then(|e| e.as_u64()).unwrap_or(3600);
    Ok(Tokens {
        access_token: access.to_string(),
        refresh_token: v.get("refresh_token").and_then(|r| r.as_str()).map(str::to_string),
        expires_at_ms: now_ms() + expires_in * 1000,
        email: v.get("id_token").and_then(|t| t.as_str()).and_then(email_from_id_token),
    })
}

fn wait_for_redirect(listener: &TcpListener, state: &str) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + LOOPBACK_WAIT;
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = head.lines().next().unwrap_or("").to_string();
                let result = parse_redirect(&line, state);
                let msg = if result.is_ok() {
                    "You are signed in. You can close this tab and return to OAKe."
                } else {
                    "Sign-in did not complete. You can close this tab and try again in OAKe."
                };
                let body = format!("<!doctype html><meta charset=utf-8><title>OAKe</title><p>{msg}</p>");
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                // Ignore stray requests (favicon etc.) that carry no sign-in parameters.
                if result.is_ok() || line.contains("state=") || line.contains("error=") {
                    return result;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() > deadline {
                    return Err("Timed out waiting for Google sign-in".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

pub fn sign_in(open_browser: &dyn Fn(&str) -> Result<(), String>) -> Result<Tokens, String> {
    let client_id = config::client_id();
    if client_id.is_empty() {
        return Err("Google Drive is not set up in this build".to_string());
    }
    let pkce = new_pkce();
    let mut raw = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut raw);
    let state = B64.encode(raw);
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect = format!("http://127.0.0.1:{port}");
    open_browser(&build_auth_url(&client_id, &redirect, &state, &pkce.challenge))?;
    let code = wait_for_redirect(&listener, &state)?;

    let client = reqwest::blocking::Client::new();
    let mut form = vec![
        ("code", code.as_str()),
        ("client_id", client_id.as_str()),
        ("redirect_uri", redirect.as_str()),
        ("grant_type", "authorization_code"),
        ("code_verifier", pkce.verifier.as_str()),
    ];
    let secret = config::client_secret();
    if !secret.is_empty() {
        form.push(("client_secret", secret.as_str()));
    }
    let resp = client
        .post(config::token_url())
        .form(&form)
        .send()
        .map_err(|e| format!("Could not reach Google: {e}"))?;
    let status = resp.status();
    let text = resp.text().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!(
            "Google rejected the sign-in: {}",
            v.get("error").and_then(|e| e.as_str()).unwrap_or("unknown error")
        ));
    }
    tokens_from_response(&v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::testutil::*;
    use base64::Engine;

    #[test]
    fn pkce_challenge_is_s256_of_verifier() {
        // RFC 7636 appendix B vector
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let p = new_pkce();
        assert_eq!(p.challenge, challenge_for(&p.verifier));
        assert!(p.verifier.len() >= 43);
    }

    #[test]
    fn auth_url_has_all_scopes_and_pkce_params() {
        let u = build_auth_url("cid", "http://127.0.0.1:5555", "st", "chal");
        let parsed = url::Url::parse(&u).unwrap();
        let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(q["client_id"], "cid");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:5555");
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["code_challenge"], "chal");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["state"], "st");
        assert_eq!(q["access_type"], "offline");
        for s in crate::drive::config::SCOPES {
            assert!(q["scope"].split(' ').any(|x| x == s), "missing scope {s}");
        }
    }

    #[test]
    fn redirect_with_matching_state_returns_code() {
        let code = parse_redirect("GET /?code=abc%2F1&state=st HTTP/1.1", "st").unwrap();
        assert_eq!(code, "abc/1");
    }

    #[test]
    fn redirect_with_wrong_state_is_rejected() {
        assert!(parse_redirect("GET /?code=abc&state=evil HTTP/1.1", "st").is_err());
    }

    #[test]
    fn redirect_with_error_param_is_rejected() {
        let e = parse_redirect("GET /?error=access_denied&state=st HTTP/1.1", "st").unwrap_err();
        assert!(e.contains("access_denied"));
    }

    #[test]
    fn sign_in_exchanges_code_against_fake_token_server() {
        let _g = env_guard();
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"email":"a@b.c"}"#);
        let id_token = format!("h.{payload}.s");
        let body = format!(
            r#"{{"access_token":"AT","refresh_token":"RT","expires_in":3600,"id_token":"{id_token}"}}"#
        );
        let server = serve(move |_| Resp::json(200, &body));
        std::env::set_var("OAKE_GOOGLE_TOKEN_URL", format!("{}/token", server.base));
        std::env::set_var("OAKE_GOOGLE_CLIENT_ID", "cid");

        let open = |auth_url: &str| -> Result<(), String> {
            let parsed = url::Url::parse(auth_url).map_err(|e| e.to_string())?;
            let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
            let target = format!("{}/?code=thecode&state={}", q["redirect_uri"], q["state"]);
            std::thread::spawn(move || {
                let _ = reqwest::blocking::get(target);
            });
            Ok(())
        };
        let t = sign_in(&open).unwrap();
        assert_eq!(t.access_token, "AT");
        assert_eq!(t.refresh_token.as_deref(), Some("RT"));
        assert_eq!(t.email.as_deref(), Some("a@b.c"));
        let form = String::from_utf8(server.seen()[0].body.clone()).unwrap();
        assert!(form.contains("code=thecode"));
        assert!(form.contains("code_verifier="));
        std::env::remove_var("OAKE_GOOGLE_TOKEN_URL");
        std::env::remove_var("OAKE_GOOGLE_CLIENT_ID");
    }
}
