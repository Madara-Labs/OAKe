//! Google Drive integration: sign-in, Drive REST client, local mirrors and uploads.
//! All network access is blocking `reqwest`; desktop commands call it from a worker thread.

pub mod api;
pub mod auth;
pub mod config;
pub mod mirror;
pub mod tokens;
pub mod upload;

#[cfg(test)]
pub(crate) mod testutil;

/// Error text for any Drive call made while OAKe is in offline mode.
pub const OFFLINE_MESSAGE: &str = "Offline mode: Google Drive is unavailable";

/// Every Drive command calls this first; nothing reaches the network in offline mode.
pub fn require_online(offline: bool) -> Result<(), String> {
    if offline {
        Err(OFFLINE_MESSAGE.to_string())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_mode_blocks_drive_calls() {
        assert_eq!(require_online(true).unwrap_err(), "Offline mode: Google Drive is unavailable");
        assert!(require_online(false).is_ok());
    }
}
