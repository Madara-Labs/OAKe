//! Client credentials and endpoint URLs. Endpoints are overridable by environment variables
//! so tests can point at a fake local server.

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// OAuth client id: runtime `OAKE_GOOGLE_CLIENT_ID`, else the value baked in at build time.
pub fn client_id() -> String {
    env_nonempty("OAKE_GOOGLE_CLIENT_ID")
        .unwrap_or_else(|| option_env!("OAKE_GOOGLE_CLIENT_ID").unwrap_or("").to_string())
}

/// For a Google "Desktop app" client the secret is not confidential; it ships in the app.
pub fn client_secret() -> String {
    env_nonempty("OAKE_GOOGLE_CLIENT_SECRET")
        .unwrap_or_else(|| option_env!("OAKE_GOOGLE_CLIENT_SECRET").unwrap_or("").to_string())
}

pub fn api_base() -> String {
    env_nonempty("OAKE_GOOGLE_API_BASE").unwrap_or_else(|| "https://www.googleapis.com".to_string())
}

pub fn auth_base() -> String {
    env_nonempty("OAKE_GOOGLE_AUTH_BASE")
        .unwrap_or_else(|| "https://accounts.google.com/o/oauth2/v2/auth".to_string())
}

pub fn token_url() -> String {
    env_nonempty("OAKE_GOOGLE_TOKEN_URL")
        .unwrap_or_else(|| "https://oauth2.googleapis.com/token".to_string())
}

pub fn revoke_url() -> String {
    env_nonempty("OAKE_GOOGLE_REVOKE_URL")
        .unwrap_or_else(|| "https://oauth2.googleapis.com/revoke".to_string())
}

pub const SCOPES: [&str; 4] = [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file",
    "openid",
    "email",
];
