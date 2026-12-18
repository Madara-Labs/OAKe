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

/// Drive commands act only on folders OAKe already protects. Returns the canonical path.
pub fn require_registered_workspace(path: &str) -> Result<std::path::PathBuf, String> {
    let wanted = std::fs::canonicalize(path).map_err(|_| "That folder was not found".to_string())?;
    let known = crate::oake_core::list_workspaces()?;
    let found = known
        .iter()
        .any(|w| std::fs::canonicalize(&w.path).map(|p| p == wanted).unwrap_or(false));
    if found {
        Ok(wanted)
    } else {
        Err("That folder is not one OAKe protects".to_string())
    }
}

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
    fn only_registered_workspaces_pass_the_workspace_check() {
        let _g = testutil::env_guard();
        let home = std::env::temp_dir().join(format!("oake-reg-{}", rand::random::<u64>()));
        let registered = home.join("proj");
        let other = home.join("other");
        std::fs::create_dir_all(&registered).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::env::set_var("OAKE_HOME", home.join("cfg"));
        crate::oake_core::add_workspace(registered.to_string_lossy().to_string()).unwrap();
        assert!(require_registered_workspace(registered.to_str().unwrap()).is_ok());
        assert!(require_registered_workspace(other.to_str().unwrap()).is_err());
        assert!(require_registered_workspace("/definitely/not/here").is_err());
        std::env::remove_var("OAKE_HOME");
    }

    #[test]
    fn offline_mode_blocks_drive_calls() {
        assert_eq!(require_online(true).unwrap_err(), "Offline mode: Google Drive is unavailable");
        assert!(require_online(false).is_ok());
    }
}
