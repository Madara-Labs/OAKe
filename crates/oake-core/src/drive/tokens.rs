//! Refresh token in the OS keychain, access token in memory only.

use super::auth::{tokens_from_response, Tokens};
use super::config;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

pub const RECONNECT: &str = "reconnect_google";

pub trait SecretStore {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, value: &str) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

pub struct KeychainStore;

impl KeychainStore {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new("cc.madaralabs.oake", "google-drive").map_err(|e| e.to_string())
    }
}

impl SecretStore for KeychainStore {
    fn get(&self) -> Result<Option<String>, String> {
        match Self::entry()?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("Could not read the system keychain: {e}")),
        }
    }
    fn set(&self, value: &str) -> Result<(), String> {
        Self::entry()?
            .set_password(value)
            .map_err(|e| format!("Could not write to the system keychain: {e}"))
    }
    fn delete(&self) -> Result<(), String> {
        match Self::entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("Could not clear the system keychain entry: {e}")),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Stored {
    refresh_token: String,
    email: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct DriveStatus {
    pub configured: bool,
    pub connected: bool,
    pub email: Option<String>,
}

fn load(store: &dyn SecretStore) -> Result<Option<Stored>, String> {
    Ok(store
        .get()?
        .and_then(|raw| serde_json::from_str::<Stored>(&raw).ok()))
}

/// Persist the refresh token and account email after a successful sign-in.
pub fn save_sign_in(store: &dyn SecretStore, tokens: &Tokens) -> Result<(), String> {
    let refresh = tokens
        .refresh_token
        .clone()
        .ok_or("Google did not return a refresh token; try connecting again")?;
    let raw = serde_json::to_string(&Stored { refresh_token: refresh, email: tokens.email.clone() })
        .map_err(|e| e.to_string())?;
    store.set(&raw)
}

pub fn status(store: &dyn SecretStore) -> DriveStatus {
    let stored = load(store).ok().flatten();
    DriveStatus {
        configured: !config::client_id().is_empty(),
        connected: stored.is_some(),
        email: stored.and_then(|s| s.email),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Default)]
pub struct Session {
    access_token: Option<String>,
    expires_at_ms: u64,
}

impl Session {
    pub fn seed(&mut self, t: &Tokens) {
        self.access_token = Some(t.access_token.clone());
        self.expires_at_ms = t.expires_at_ms;
    }

    /// A valid access token, refreshing it (60 s early) when needed.
    pub fn access_token(&mut self, store: &dyn SecretStore) -> Result<String, String> {
        if let Some(t) = &self.access_token {
            if now_ms() + 60_000 < self.expires_at_ms {
                return Ok(t.clone());
            }
        }
        let stored = load(store)?.ok_or_else(|| RECONNECT.to_string())?;
        let mut form = vec![
            ("client_id", config::client_id()),
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", stored.refresh_token.clone()),
        ];
        let secret = config::client_secret();
        if !secret.is_empty() {
            form.push(("client_secret", secret));
        }
        let resp = reqwest::blocking::Client::new()
            .post(config::token_url())
            .form(&form)
            .send()
            .map_err(|e| format!("Could not reach Google: {e}"))?;
        let status = resp.status();
        let text = resp.text().map_err(|e| e.to_string())?;
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        if !status.is_success() {
            if v.get("error").and_then(|e| e.as_str()) == Some("invalid_grant") {
                self.access_token = None;
                let _ = store.delete();
                return Err(RECONNECT.to_string());
            }
            return Err(format!("Google refused to refresh the sign-in (HTTP {status})"));
        }
        let t = tokens_from_response(&v)?;
        self.seed(&t);
        Ok(t.access_token)
    }
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

/// Process-wide cached access token for desktop commands.
pub fn current_access_token(store: &dyn SecretStore) -> Result<String, String> {
    let mut guard = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    guard.get_or_insert_with(Session::default).access_token(store)
}

/// Remember the tokens of a fresh sign-in in the process-wide session.
pub fn remember_sign_in(t: &Tokens) {
    let mut guard = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    guard.get_or_insert_with(Session::default).seed(t);
}

/// Revoke at Google (best effort), drop the in-memory token, delete the keychain entry.
pub fn disconnect(store: &dyn SecretStore) -> Result<(), String> {
    if let Some(stored) = load(store)? {
        let _ = reqwest::blocking::Client::new()
            .post(config::revoke_url())
            .form(&[("token", stored.refresh_token.as_str())])
            .send();
    }
    *SESSION.lock().unwrap_or_else(|e| e.into_inner()) = None;
    store.delete()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::testutil::*;
    use std::cell::RefCell;

    struct MemStore(RefCell<Option<String>>);
    impl SecretStore for MemStore {
        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.borrow().clone())
        }
        fn set(&self, v: &str) -> Result<(), String> {
            *self.0.borrow_mut() = Some(v.to_string());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.0.borrow_mut() = None;
            Ok(())
        }
    }

    fn signed_in_store() -> MemStore {
        let s = MemStore(RefCell::new(None));
        save_sign_in(
            &s,
            &Tokens {
                access_token: "x".into(),
                refresh_token: Some("RT1".into()),
                expires_at_ms: 0,
                email: Some("a@b.c".into()),
            },
        )
        .unwrap();
        s
    }

    #[test]
    fn refresh_uses_stored_refresh_token() {
        let _g = env_guard();
        let server = serve(|_| Resp::json(200, r#"{"access_token":"NEW","expires_in":3600}"#));
        std::env::set_var("OAKE_GOOGLE_TOKEN_URL", format!("{}/token", server.base));
        let store = signed_in_store();
        let mut session = Session::default();
        assert_eq!(session.access_token(&store).unwrap(), "NEW");
        // cached: a second call makes no request
        assert_eq!(session.access_token(&store).unwrap(), "NEW");
        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        let form = String::from_utf8(seen[0].body.clone()).unwrap();
        assert!(form.contains("refresh_token=RT1") && form.contains("grant_type=refresh_token"));
        std::env::remove_var("OAKE_GOOGLE_TOKEN_URL");
    }

    #[test]
    fn invalid_grant_maps_to_reconnect_google_and_keeps_nothing_stale() {
        let _g = env_guard();
        let server = serve(|_| Resp::json(400, r#"{"error":"invalid_grant"}"#));
        std::env::set_var("OAKE_GOOGLE_TOKEN_URL", format!("{}/token", server.base));
        let store = signed_in_store();
        let mut session = Session::default();
        assert_eq!(session.access_token(&store).unwrap_err(), "reconnect_google");
        assert!(store.get().unwrap().is_none());
        std::env::remove_var("OAKE_GOOGLE_TOKEN_URL");
    }

    #[test]
    fn disconnect_deletes_secret_and_calls_revoke() {
        let _g = env_guard();
        let server = serve(|_| Resp::json(200, "{}"));
        std::env::set_var("OAKE_GOOGLE_REVOKE_URL", format!("{}/revoke", server.base));
        let store = signed_in_store();
        disconnect(&store).unwrap();
        assert!(store.get().unwrap().is_none());
        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        assert!(String::from_utf8(seen[0].body.clone()).unwrap().contains("token=RT1"));
        std::env::remove_var("OAKE_GOOGLE_REVOKE_URL");
    }

    #[test]
    fn status_is_not_connected_without_secret() {
        let s = status(&MemStore(RefCell::new(None)));
        assert!(!s.connected);
        assert_eq!(s.email, None);
        let s = status(&signed_in_store());
        assert!(s.connected);
        assert_eq!(s.email.as_deref(), Some("a@b.c"));
    }
}
