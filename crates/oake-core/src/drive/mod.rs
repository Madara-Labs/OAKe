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
