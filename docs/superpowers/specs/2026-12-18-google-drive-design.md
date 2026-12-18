# Google Drive integration for OAKe Desktop: design

Status: draft for approval. Date: 2026-12-18. Google Cloud project: `oake-518110`.

## Intent

Users can (1) add a Google Drive folder to OAKe and have it protected like any local folder, and
(2) upload an OAKe project (a tracked folder, with its proofs) to their Drive. The point is that
people who keep their work in Drive get the same provenance proofs as people who keep it on disk.

## Goals

- Sign in with Google from the desktop app; sign out and revoke from Settings.
- "Add from Drive": pick a Drive folder; OAKe mirrors it locally and tracks the mirror.
- "Upload to Drive": copy a tracked folder, including `.oake/proofs`, to `OAKe/<project>` in Drive.
- Reuse the existing snapshot, anchor, sync and replay flows unchanged on mirrored folders.

## Non-goals

- Two-way sync. The mirror is read-only from Drive's side; edits happen in Drive, not in the mirror.
- Real-time collaboration, sharing, or permission management.
- Other cloud providers.
- Proving Google-native files (Docs, Sheets, Slides): they have no stable bytes.

## Anti-goals

- Source files must never leave the machine unless the user explicitly runs "Upload to Drive".
- No Google tokens or file contents in logs, proofs, or the public ledger.
- No change to proof formats; a mirrored folder's proofs verify exactly like any other.

## Constraints

- OAKe proves exact bytes (`raw-bytes/v1`), so only real binary/text Drive files are mirrored.
- The UI CSP allows no network; all Google calls run in Rust via `run_on_worker_thread`
  (existing pattern in `desktop/src-tauri/src/lib.rs`), using the `reqwest` blocking client that
  `oake-core` already depends on.
- Offline mode must disable every Drive call, like the other network features.
- `drive.readonly` is a restricted scope: until Google verifies the app, only listed test users
  (max 100) can sign in and they see an "unverified app" screen. Public release needs verification.

## Approaches considered

- **A. Local mirror plus upload (chosen).** Scopes `drive.readonly` and `drive.file`. Does both
  features; the tracked unit stays a local folder, so the Rust kernel needs no changes.
- B. `drive.file` only. Light review, but cannot read the contents of a picked folder, so adding a
  Drive folder does not work.
- C. Rely on the Drive desktop sync folder. No OAuth, but no new capability.

## Design

**Sign-in.** OAuth 2.0 for installed apps: system browser, PKCE (S256), loopback redirect on
`127.0.0.1` with a random port, `state` check. Client type "Desktop app". Scopes:
`drive.readonly`, `drive.file`, plus `openid email` to show which account is connected.
Refresh token stored in the OS keychain (`keyring` crate). Access token kept in memory only.
Settings shows the account email with Disconnect (revokes the token and deletes it from the keychain).

**Add from Drive.** A Rust command lists the user's folders (`files.list`, folders only, paged).
The UI shows a simple folder browser. On choose, OAKe creates
`<OAKE_HOME>/drive/<account-id>/<folder-id>/` and downloads the tree there: regular files via
`files.get?alt=media`, Google-native files skipped and listed in a "not tracked" note (setting to
export them once as .docx/.pdf, labeled "exported copy", is an option, off by default). The folder is then
registered through the existing `add_workspace`, and the flow in UI-COMMANDS.md runs as usual.
Re-sync uses the Drive `changes` API with a stored page token; changed files are rewritten, deleted
files removed, then the normal 60 s snapshot picks up the difference. Verify each download by
size and Drive's `md5Checksum`.

**Upload to Drive.** From the folder menu, "Upload to Drive" creates `OAKe/<folder name>` (a
`drive.file` folder OAKe owns) and uploads files with resumable uploads, mirroring relative paths,
including `.oake/proofs/*.oake.zip` and a README. Re-running uploads only changed files (tracked by a
local map of path to Drive file id and md5). A mirrored folder cannot be uploaded back to its source.

**New Tauri commands** (documented in `desktop/UI-COMMANDS.md`): `drive_status`, `drive_sign_in`,
`drive_sign_out`, `drive_list_folders`, `drive_add_folder`, `drive_resync`, `drive_upload_folder`.
New module `desktop/src-tauri/src/drive.rs`; UI additions in `desktop/ui/app.js` and `index.html`
(Settings section, add-folder screen option, folder menu item). Preview server
(`desktop/dev-mock.mjs`) gets mocks for the new commands.

**Errors.** Expired or revoked token returns a "reconnect Google" state, not a crash. Rate limits
(HTTP 403/429) back off. Quota or network failures keep partial downloads out of the tracked folder
(download to a temp dir, then move into place).

**Tests.** Rust unit tests for PKCE, URL building, change application and upload diffing against a
local fake Drive server; add to the existing desktop tests style in `tests/`.

## Google Cloud setup (done by Claude in the browser after approval)

In project `oake-518110`: confirm Drive API enabled, configure the OAuth consent screen (External,
Testing mode, app name OAKe, support email, add scopes, add the user's account as a test user),
create an OAuth client of type "Desktop app", and put the client ID into the app config. The client
"secret" for a desktop client is not confidential; it ships in the app. Leave the logo, privacy policy
URL and verification submission for release time.

## Left to the builder

Exact UI copy and layout, folder-browser pagination, retry numbers, and the module layout inside
`drive.rs`.
