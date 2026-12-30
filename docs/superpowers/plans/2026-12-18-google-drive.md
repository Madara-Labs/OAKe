# Google Drive Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let OAKe Desktop users add a Google Drive folder as a protected folder (local mirror) and upload a tracked folder, with its proofs, to their Drive.

**Architecture:** All Google logic lives in a new `drive` module of `oake-core` (blocking `reqwest`, already a dependency; testable against a fake local HTTP server). The Tauri shell exposes thin commands, as it does for every other feature. A mirrored Drive folder is an ordinary local folder registered through `add_workspace`, so snapshots, proofs and replay are untouched.

**Tech Stack:** Rust (`oake-core`, Tauri v2 shell), `reqwest` blocking, `keyring` (OS keychain), `sha2`/`rand` (PKCE), plain-JS UI, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-18-google-drive-design.md`. One change from the spec: the module is `crates/oake-core/src/drive/` instead of `desktop/src-tauri/src/drive.rs`, so it can be unit-tested without building Tauri. The Tauri commands stay in `desktop/src-tauri/src/lib.rs`.

## Global Constraints

- OAuth: installed-app flow, system browser, PKCE `S256`, loopback redirect on `127.0.0.1` with a random port, `state` verified.
- Scopes exactly: `https://www.googleapis.com/auth/drive.readonly`, `https://www.googleapis.com/auth/drive.file`, `openid`, `email`.
- Refresh token only in the OS keychain; access token in memory only; no tokens or file contents in logs, proofs or the ledger.
- Google-native files (`application/vnd.google-apps.*`) are skipped by default; optional one-time export is labeled "exported copy".
- Mirror is one-way (Drive to local). Mirror path: `<OAKE_HOME>/drive/<account-id>/<folder-id>/`.
- Upload target: `OAKe/<folder name>` in the user's Drive, including `.oake/proofs/*.oake.zip`.
- Every network call is disabled in offline mode. Downloads go to a temp dir, then are moved into place.
- No change to proof formats. Command names: `drive_status`, `drive_sign_in`, `drive_sign_out`, `drive_list_folders`, `drive_add_folder`, `drive_resync`, `drive_upload_folder`.
- Google base URLs are overridable by env (`OAKE_GOOGLE_API_BASE`, `OAKE_GOOGLE_AUTH_BASE`, `OAKE_GOOGLE_TOKEN_URL`) so tests use a fake server.

## Review Focus

- Drive file names containing `/`, `\`, `..`, or a leading `/`: must never write outside the mirror root.
- Two Drive items with the same name in one folder: both kept (second gets ` (2)` suffix), none overwritten.
- Shortcuts and trashed items: ignored, not downloaded.
- Token revoked or expired mid-sync: returns "reconnect Google", leaves the existing mirror intact.
- Download interrupted or checksum mismatch: mirror unchanged, temp dir removed.
- User closes the browser during sign-in: loopback wait times out (120 s) with a clear error; wrong `state` is rejected.
- Upload skips symlinks and does not re-upload unchanged files; a mirrored folder refuses upload to its own source.

---

### Task 1: PKCE and sign-in flow

**Files:**
- Create: `crates/oake-core/src/drive/mod.rs`, `crates/oake-core/src/drive/auth.rs`, `crates/oake-core/src/drive/config.rs`
- Modify: `crates/oake-core/src/lib.rs` (add `pub mod drive;`), `crates/oake-core/Cargo.toml` (add `url = "2"`, `base64 = "0.22"`)

**Interfaces:**
- Produces in `config.rs`: `pub fn client_id() -> String`, `pub fn client_secret() -> String` (from `option_env!("OAKE_GOOGLE_CLIENT_ID")`/`..._SECRET`, empty string if unset), `pub fn api_base() -> String`, `pub fn auth_base() -> String`, `pub fn token_url() -> String` (env overrides above, else Google's production URLs).
- Produces in `auth.rs`:
  - `pub struct Pkce { pub verifier: String, pub challenge: String }` and `pub fn new_pkce() -> Pkce`
  - `pub fn build_auth_url(client_id: &str, redirect_uri: &str, state: &str, challenge: &str) -> String`
  - `pub fn parse_redirect(request_line: &str, expected_state: &str) -> Result<String, String>` (returns the code)
  - `pub struct Tokens { pub access_token: String, pub refresh_token: Option<String>, pub expires_at_ms: u64, pub email: Option<String> }`
  - `pub fn sign_in(open_browser: &dyn Fn(&str) -> Result<(), String>) -> Result<Tokens, String>`

- [ ] **Step 1: Write failing tests** in `auth.rs` `#[cfg(test)]`: `pkce_challenge_is_s256_of_verifier` (RFC 7636 appendix B vector: verifier `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` gives challenge `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`; expose helper `challenge_for(verifier)`), `auth_url_has_all_scopes_and_pkce_params`, `redirect_with_wrong_state_is_rejected`, `redirect_with_error_param_is_rejected`, `sign_in_exchanges_code_against_fake_token_server` (fake server on a random port set via `OAKE_GOOGLE_TOKEN_URL`; the `open_browser` closure issues the loopback GET itself with the right state and a code; assert returned `Tokens.access_token`).
- [ ] **Step 2: Run** `cargo test -p oake-core drive::auth` and confirm they fail (functions undefined).
- [ ] **Step 3: Implement** the functions above. `sign_in` binds `TcpListener` on `127.0.0.1:0`, builds the redirect `http://127.0.0.1:<port>`, calls `open_browser`, waits up to 120 s for one request, replies with a short "You can close this tab" HTML page, then POSTs the code and `code_verifier` to `token_url()`. Email comes from decoding the `id_token` payload (no signature check needed; it came over TLS from the token endpoint).
- [ ] **Step 4: Run** `cargo test -p oake-core drive::auth`; all pass.
- [ ] **Step 5: Commit** `feat(drive): PKCE sign-in flow`

### Task 2: Token store and refresh

**Files:**
- Create: `crates/oake-core/src/drive/tokens.rs`
- Modify: `crates/oake-core/Cargo.toml` (add `keyring = "3"`), `drive/mod.rs`

**Interfaces:**
- Consumes: `auth::Tokens`, `config::token_url()`
- Produces: `pub trait SecretStore { fn get(&self) -> Result<Option<String>, String>; fn set(&self, v: &str) -> Result<(), String>; fn delete(&self) -> Result<(), String>; }`, `pub struct KeychainStore` (service `cc.madaralabs.oake`, user `google-drive`), `pub struct Session { ... }` with `pub fn access_token(&mut self, store: &dyn SecretStore) -> Result<String, String>` (refreshes when within 60 s of expiry), `pub fn disconnect(store: &dyn SecretStore) -> Result<(), String>` (revokes at Google, deletes secret), `pub fn status(store: &dyn SecretStore) -> DriveStatus` where `DriveStatus { connected: bool, email: Option<String>, configured: bool }` (`configured` = client id non-empty).
- Error contract: a refresh rejected with `invalid_grant` returns exactly `"reconnect_google"`.

- [ ] **Step 1: Failing tests** with an in-memory `SecretStore`: `refresh_uses_stored_refresh_token`, `invalid_grant_maps_to_reconnect_google_and_keeps_nothing_stale`, `disconnect_deletes_secret_and_calls_revoke`, `status_is_not_connected_without_secret`.
- [ ] **Step 2: Run** `cargo test -p oake-core drive::tokens`; fail.
- [ ] **Step 3: Implement** using the fake server from Task 1 (extract it to `drive/testutil.rs`, `#[cfg(test)]`).
- [ ] **Step 4: Run**; pass.
- [ ] **Step 5: Commit** `feat(drive): keychain token store and refresh`

### Task 3: Drive API client

**Files:**
- Create: `crates/oake-core/src/drive/api.rs`

**Interfaces:**
- Consumes: an access token string.
- Produces: `pub struct DriveItem { pub id: String, pub name: String, pub mime_type: String, pub md5: Option<String>, pub size: Option<u64>, pub parents: Vec<String> }`; `pub fn list_folders(token: &str, parent_id: Option<&str>) -> Result<Vec<DriveItem>, String>` (parent `None` means `root`; follows `nextPageToken`); `pub fn list_children(token: &str, folder_id: &str) -> Result<Vec<DriveItem>, String>` (excludes trashed and shortcuts); `pub fn download(token: &str, id: &str, dest: &Path) -> Result<(), String>`; `pub fn start_page_token(token: &str) -> Result<String, String>`; `pub fn changes(token: &str, page_token: &str) -> Result<ChangeSet, String>` with `ChangeSet { changed: Vec<DriveItem>, removed: Vec<String>, new_start_token: String }`.
- HTTP 401 returns `"reconnect_google"`; 403/429 retries 3 times with 1 s, 2 s, 4 s backoff (constants overridable in tests).

- [ ] **Step 1: Failing tests** against a fake Drive server: `list_folders_follows_pagination`, `list_children_excludes_trashed_and_shortcuts`, `download_writes_file_and_verifies_md5`, `download_md5_mismatch_deletes_partial_file_and_errors`, `unauthorized_maps_to_reconnect_google`, `rate_limit_retries_then_succeeds`.
- [ ] **Step 2: Run** `cargo test -p oake-core drive::api`; fail.
- [ ] **Step 3: Implement** with `files.list` (`q`, `fields=nextPageToken,files(id,name,mimeType,md5Checksum,size,parents)`), `files.get?alt=media`, and `changes.*`.
- [ ] **Step 4: Run**; pass.
- [ ] **Step 5: Commit** `feat(drive): Drive REST client`

### Task 4: Mirror and resync

**Files:**
- Create: `crates/oake-core/src/drive/mirror.rs`

**Interfaces:**
- Consumes: Task 3 `api::*`.
- Produces: `pub struct MirrorResult { pub path: String, pub files: usize, pub skipped_native: Vec<String> }`; `pub fn mirror_folder(token: &str, account_id: &str, folder_id: &str, export_native: bool) -> Result<MirrorResult, String>`; `pub fn resync(token: &str, mirror_path: &Path) -> Result<MirrorResult, String>`; `pub fn safe_component(name: &str) -> String` (replaces `/`, `\`, NUL, leading dots-only names like `..`; never empty); state file `<mirror>/.oake-drive.json` holding `folder_id`, `start_page_token`, and a map `drive_id -> relative_path` (this file is excluded from OAKe tracking via the default ignore list in `ignore.rs`).
- Duplicate names within a folder get ` (2)`, ` (3)` suffixes.

- [ ] **Step 1: Failing tests** (fake server): `mirror_downloads_nested_tree`, `mirror_skips_google_native_and_reports_them`, `hostile_names_cannot_escape_mirror_root` (names `../../evil`, `/etc/passwd`, `a/b`), `duplicate_names_are_both_kept`, `failed_download_leaves_no_mirror_directory`, `resync_applies_changed_and_removed_files`, `resync_with_revoked_token_keeps_existing_files`.
- [ ] **Step 2: Run** `cargo test -p oake-core drive::mirror`; fail.
- [ ] **Step 3: Implement** `mirror_folder`: build tree into `<OAKE_HOME>/drive/.tmp-<random>`, then `rename` to the final path (replace only if absent). `resync` applies `changes` to the id map in place, writing each file to a sibling temp name then renaming.
- [ ] **Step 4: Run**; pass. Also add `.oake-drive.json` to the built-in ignore defaults and a test in `ignore.rs` that it is ignored.
- [ ] **Step 5: Commit** `feat(drive): mirror Drive folders locally`

### Task 5: Upload

**Files:**
- Create: `crates/oake-core/src/drive/upload.rs`

**Interfaces:**
- Consumes: Task 3 token usage; `oake_core::ignore` for what to skip.
- Produces: `pub struct UploadResult { pub drive_folder_id: String, pub uploaded: usize, pub unchanged: usize }`; `pub fn upload_folder(token: &str, local_path: &Path) -> Result<UploadResult, String>`. Local state `<local>/.oake/drive-upload.json` maps relative path to `{drive_id, md5}`; the root `OAKe` folder and `OAKe/<name>` are found or created with `drive.file` access. Refuses when `<local>` is inside `<OAKE_HOME>/drive/` (mirror). Symlinks are skipped. Files use resumable upload (init request, then single `PUT` for files under 5 MiB, 5 MiB chunks above).

- [ ] **Step 1: Failing tests** (fake server): `upload_creates_oake_root_and_project_folder_once`, `upload_includes_oake_proofs`, `second_upload_skips_unchanged_files`, `upload_refuses_mirrored_folder`, `upload_skips_symlinks`.
- [ ] **Step 2: Run** `cargo test -p oake-core drive::upload`; fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**; pass.
- [ ] **Step 5: Commit** `feat(drive): upload tracked folders to Drive`

### Task 6: Tauri commands

**Files:**
- Modify: `desktop/src-tauri/src/lib.rs` (new commands plus entries in `generate_handler!`), `desktop/UI-COMMANDS.md`

**Interfaces:**
- Consumes: Tasks 1-5.
- Produces (all `async`, via `run_on_worker_thread`): `drive_status() -> DriveStatus`; `drive_sign_in() -> DriveStatus` (opens browser through the shell opener already used by `open_public_record`); `drive_sign_out() -> ()`; `drive_list_folders(parent_id: Option<String>, offline: bool) -> Vec<DriveItem>`; `drive_add_folder(folder_id: String, export_native: bool, offline: bool) -> MirrorResult`; `drive_resync(path: String, offline: bool) -> MirrorResult`; `drive_upload_folder(path: String, offline: bool) -> UploadResult`. Every command with `offline: true` returns `Err("Offline mode: Google Drive is unavailable")`. Derive `Serialize` on result types in `oake-core`.

- [ ] **Step 1: Failing test** in `tests/desktop-drive.test.ts`: the preview server (see Task 7) answers `drive_status` with `{configured, connected:false}` and rejects `drive_list_folders` with `offline:true`. Run `npm test -- --test-name-pattern "Drive"`; fails.
- [ ] **Step 2: Implement** the commands and docs rows in `UI-COMMANDS.md` (same table style).
- [ ] **Step 3: Run** `cargo build -p oake-desktop` (compiles) and `npm run desktop:check`; pass.
- [ ] **Step 4: Commit** `feat(desktop): Drive commands`

### Task 7: UI and preview mocks

**Files:**
- Modify: `desktop/dev-mock.mjs` (mock handlers for the 7 commands), `desktop/ui/app.js` (Settings section "Google Drive" with Connect/Disconnect and account email; "Add from Google Drive" button beside "Add a folder" at `app.js:704` and in the spotlight; a folder-browser modal; "Upload to Google Drive" in the folder menu; "Update from Drive" for mirrored folders), `desktop/ui/index.html`/`styles.css` only if needed.
- Test: `tests/desktop-drive.test.ts`

**Interfaces:**
- Consumes: Task 6 commands (JS sends camelCase, preview server snake_case, as UI-COMMANDS.md states).

- [ ] **Step 1: Failing tests** against `desktop/dev-server.mjs`: `mock drive_add_folder registers a workspace that list_workspaces returns`, `mock drive_upload_folder reports uploaded count`, and a UI string check that `app.js` contains no `fetch(` to `googleapis.com` (all Google traffic stays in Rust).
- [ ] **Step 2: Implement** mocks, then UI. Mirrored folders show a small "from Google Drive" label and the folder menu offers "Update from Drive". Non-connected users see "Connect Google Drive" first; when `configured` is false show "Google Drive is not set up in this build".
- [ ] **Step 3: Run** `npm test`; pass. Open `npm run desktop:preview` in the browser pane and walk through connect, browse, add, upload, with screenshots as evidence.
- [ ] **Step 4: Commit** `feat(desktop): Google Drive UI`

### Task 8: Google Cloud setup and wiring

**Files:**
- Modify: `desktop/src-tauri/tauri.conf.json` (none expected), `.github/workflows/release-desktop.yml` (pass `OAKE_GOOGLE_CLIENT_ID`/`OAKE_GOOGLE_CLIENT_SECRET` as build env from repo secrets), `docs/PORTABILITY.md`, `README.md`

- [ ] **Step 1: In the browser** (project `oake-518110`): confirm Drive API is enabled; create the OAuth consent screen (External, Testing, app name OAKe, user support email, developer contact, add the three scopes, add the owner's Google account as a test user); create OAuth client type "Desktop app" named "OAKe Desktop". Stop and hand the user any step that needs their own login, password or 2FA; never read the secret aloud in chat beyond handing it over for them to store.
- [ ] **Step 2: Wire** the client ID and secret locally through env vars for a dev build (not committed); document GitHub secret names in the workflow and README.
- [ ] **Step 3: Manual end-to-end** with the real client: connect, add a Drive folder, resync after editing a file in Drive, upload a tracked folder, disconnect. Record results.
- [ ] **Step 4: Commit** `docs: Google Drive setup and release wiring`

## Self-review notes

Spec coverage: sign-in/out (T1, T2, T6, T7), add from Drive (T3, T4, T6, T7), resync (T4), upload (T5), commands and docs (T6), mocks and UI (T7), Cloud setup (T8), offline gating (T6), errors (T2, T3, T4), tests (all tasks). Verification submission and logo/privacy policy are release-time work and out of this plan.
