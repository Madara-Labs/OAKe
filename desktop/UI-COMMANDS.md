# Tauri commands called by the UI

Diff this list against `#[tauri::command]` functions in `src-tauri/src/`. JS sends camelCase
(`snapshotId`); the preview server takes snake_case. Results are snake_case.

## The automatic flow

Adding a folder: `add_workspace` → `set_folder_publish` (the choice on the add-folder screen) →
`snapshot_workspace` → `anchor_workspace` → `sync_proofs` (only if the folder publishes).
After that, every 60 s while the app runs, for every folder: `snapshot_workspace`; when the proof
schedule is due, `anchor_workspace` then `sync_proofs`; otherwise `sync_proofs` when a proof is
waiting to be published (after a problem, no sooner than its retry time) or, every 30 min, while
a published proof waits for Bitcoin. "Prove now" in the folder view (and folder menu) runs the same
`anchor_workspace` → `sync_proofs` flow on demand, resets the folder's scheduled interval, and enforces
a 1-minute UI cooldown after any proof (matching the backend's 60 s OpenTimestamps calendar cooldown). Nothing that goes over the network runs in offline mode.

| Command | Args | Used for |
|---|---|---|
| `list_workspaces` | – | Home cards. UI reads only `path`, `name`, `exists`. |
| `add_workspace` | `path` | Add-folder confirm. |
| `remove_workspace` | `path` | Stop protecting. |
| `relink_workspace` | `old_path`, `new_path` | Relink a moved/renamed folder while keeping its snapshot history and settings. |
| `folder_settings` | `path` | Each folder's `publish` (`true` \| `false` \| `null`), `respect_gitignore`, and optional per-folder `proof_interval_hours`. |
| `set_folder_publish` | `path`, `publish` | Add-folder checkbox, the folder menu, the "Publish proofs of this folder?" notice. Stored in the folder's store under OAKE_HOME, so a moved folder keeps it and a copied folder (new history) has to choose again. |
| `set_folder_interval` | `path`, `hours` | Per-folder proof interval override (`null` = use global setting, or `0`/`1`/`6`/`12`/`24`). |
| `get_folder_ignore_rules` | `path` | Read `.oakeignore`, `.gitignore` toggle, built-in defaults, and live ignored/tracked preview counts. |
| `save_folder_ignore_rules` | `path`, `oakeignore_content`, `respect_gitignore` | Save `.oakeignore` and `.gitignore` setting for a folder. |
| `set_snapshot_meta` | `path`, `snapshot_id`, `note`, `pinned` | Attach an optional note and/or pin bookmark to a version (pinned/noted versions are never pruned). |
| `folder_storage_info` | `path` | Exact storage breakdown (git packs, loose objects, manifests, `.oake/proofs`, metadata) and prunable version counts. |
| `all_storage_info` | – | Total storage footprint across all protected folders. |
| `preview_prune_storage` | `path`, `policy` | Dry-run preview for safe pruning (`compact_only` \| `keep_7_days` \| `keep_30_days` \| `proven_only`). |
| `compact_folder_storage` | `path` | Lossless delta-compressed git repack + verified cleanup of redundant loose objects. |
| `prune_folder_storage` | `path`, `policy` | Cryptographically safe pruning: keeps all proven, pinned/noted, and latest versions, preserves bridge manifests so hash chains verify intact, repacks, and rehashes every kept version before swapping. |
| `export_proof_bundle` | `path`, `snapshot_id`, `destination_file` | Copies the verified `.oake.zip` proof bundle covering a version (no source files). |
| `export_proof_certificate` | `path`, `snapshot_id`, `destination_file` | Exports a self-contained, print-ready HTML Provenance Certificate. |
| `get_identity` | – | Signing key public fingerprint, creation date, and local key file path (Settings → Signing key). |
| `export_key_backup` | `destination_file` | Saves a private backup copy of `id_ed25519.json` (0600 on Unix, never overwrites). |
| `rotate_key_desktop` | `successor_dir`, `create_if_missing`, `offline`, `publish` | Guided Ed25519 key handover (`OAKe-succession/v1`). |
| `reveal_in_file_manager` | `path` | Safely opens or selects an existing local file or folder in Finder / Explorer / file manager. |
| `get_desktop_prefs` / `set_desktop_prefs` | `keep_in_tray`, `notifications_enabled` | Persistent desktop shell preferences in `<OAKE_HOME>/desktop-prefs.json`. |
| `get_autostart` / `set_autostart` | `enabled` | Cross-platform Launch at Login toggle. |
| `send_desktop_notification` | `title`, `body` | Calm OS notification for key milestones (respects `notifications_enabled`). |
| `sync_watched_folders` | `paths` | Updates the debounced background filesystem watcher with current protected folder paths. |
| `get_pending_open_paths` | – | Returns any `.oake-replay` / `.oake.zip` paths passed at launch or via macOS file-association open. |
| `set_tray_status` | `tooltip` | Updates the native menu bar / system tray tooltip. |
| `inspect_folder_proofs` | `path` | Read-only cryptographic verification of `.oake/proofs/*.oake.zip` inside a folder (never trusts `.oake/index.jsonl`). Used on the add-folder screen and folder view to surface verified prior proofs even when the local version store was cleared or the folder came from another computer. |
| `snapshot_workspace` | `path` | Saving a version: on add, every 60 s for every folder, and on window focus. |
| `list_snapshots` | `path` | Versions list and the status line. `proof.state` is `saved`, `timestamped` (a timestamp token's signature was checked, here or by the ledger) or `confirmed` (the ledger's own Bitcoin check). `proof.ots_status` is `provisional` (not sent to a Bitcoin calendar yet), `pending` (submitted to a calendar), or `upgraded` (confirmed). When `provisional`, `proof.ots_reason` (`offline` \| `cooldown` \| `calendar_backoff` \| `calendar_unreachable`), `proof.ots_retry_until_ms`, and `proof.ots_error` explain why. `proof.public_seq`, `proof.public_url`, `proof.btc_block`, `proof.btc_time` come from the ledger. |
| `list_folder_files` | `path` | Folder view Files section. Tracked files only (ignore rules applied), capped at 5000 entries (`truncated`). |
| `snapshot_changes` | `path`, `snapshot_id` | Row expand. Lists > 100 files are truncated in the UI. |
| `anchor_workspace` | `path`, `offline` | Proof of time: on add, on the schedule (default every 6 hours), on "Prove now" (1-minute UI cooldown), and "Try now" after a timestamp problem. Returns `anchored: false` when nothing changed since the last proof. Also surfaces `ots_status`, `ots_reason`, `ots_rate_limited`, `ots_retry_after_secs`, `ots_retry_until_ms`, `ots_error`, and `warnings`. |
| `sync_proofs` | `path`, `offline` | Submits eligible provisional proofs to an OTS calendar, publishes timestamped proofs to the ledger (re-publishing when a bundle upgrades from `provisional` → `pending` → `upgraded`), and moves Bitcoin confirmation forward. Returns `publish`, `published`, `unpublished`, `ots_submitted`, `provisional`, `ots_reason`, `ots_retry_after_secs`, `ots_retry_until_ms`, `ots_error`, `problem`, `ledger`. |
| `drive_status` | – | Settings → Google Drive and the add-folder screen. `{ configured, connected, email }`; `configured` is false when this build has no Google client id. |
| `drive_sign_in` | – | Opens the system browser for Google sign-in (PKCE, loopback redirect) and waits up to 2 minutes. Refresh token goes to the OS keychain; returns `drive_status`. |
| `drive_sign_out` | – | Revokes the token at Google (best effort) and deletes the keychain entry. |
| `drive_list_folders` | `parent_id` (`null` = My Drive), `offline` | Folder browser. Items are `{ id, name, mime_type, md5, size, parents }`. Fails with `reconnect_google` when the sign-in expired or was revoked, and with "Offline mode: Google Drive is unavailable" when `offline`. |
| `drive_add_folder` | `folder_id`, `folder_name`, `export_native`, `offline` | Mirrors the Drive folder into `<OAKE_HOME>/drive/<account>/<folder-id>/<name>`, registers it with `add_workspace`, returns `{ path, files, skipped_native }`. Then run the usual add-folder flow (snapshot, anchor). Google Docs/Sheets/Slides are skipped unless `export_native` (then saved once as "<name> (exported copy).docx/xlsx/pptx"). |
| `drive_resync` | `path`, `offline` | Applies Drive changes to a mirror (one-way, Drive to local). Same result shape. |
| `drive_upload_folder` | `path`, `offline` | Copies a tracked folder, with `.oake/proofs`, to `OAKe/<folder name>` in Drive. Only changed files are re-sent. Refuses a Drive mirror. Returns `{ drive_folder_id, uploaded, unchanged }`. |
| `open_public_record` | `seq` | "See the public record". Rust builds `<ledger>/records/view?seq=N` and opens the browser; the page can't open anything else. The preview opens `proof.public_url` with `window.open`. |
| `restore_snapshot` | `path`, `snapshot_id`, `destination` | UI passes `<picked folder>/<name> (restored <date>)`. Backend must create it and refuse if it exists and is not empty. |
| `export_replay` | `path`, `from_snapshot_id`, `to_snapshot_id`, `destination_file` | "Share a replay file". Default file name `<folder>.oake-replay`. |
| `verify_replay` | `replay_path` | Standalone verification of a `.oake-replay` file (kept for compatibility). |
| `open_replay` | `source_kind`, `path` | Opens a `.oake-replay` file (`"file"`) or a protected folder (`"workspace"`) in the `git2` replay machine, verifying and rehashing every saved version. |
| `close_replay` | `session_id` | Closes an open replay session and removes any unpacked temporary directory. |
| `replay_rehash` | `session_id`, `sequence` | Live-rehashes one saved version (`sequence`) or all versions (`null`) directly from `git2` blob bytes, rebuilding canonical manifests and checking proofs. |
| `replay_state` | `session_id`, `sequence`, `compare_sequence?` | Loads one saved version's file list, diff statuses (against previous or chosen comparison version), and live per-file SHA-256 rehash results from `git2`. |
| `replay_file_diff` | `session_id`, `sequence`, `file_path`, `compare_sequence?` | Reads a file's bytes from `git2`, recomputes its SHA-256 against the manifest, and computes a unified diff against the previous (or chosen comparison) version via `git2::Patch`. |
| `replay_restore` | `session_id`, `sequence`, `destination` | Restores one verified saved version from the replay session into a new empty folder, verifying each blob's SHA-256 on write. |
| `replay_restore_file` | `session_id`, `sequence`, `file_path`, `destination_file` | Restores one verified file from a replay version to a new path, verifying its SHA-256 against the manifest. |
| `verify_bundle` | `bundle_path`, `original_file_path?` | Dropped/chosen `*.oake.zip`, optionally checked against an original file. Reads `verdict`, `valid`, `client_ts`, TSA checks, key binding, and fingerprint. A file's own Bitcoin claim is never shown as confirmed. |
| `check_for_update` | – | Settings → Updates, only when asked. Reads `current_version`, `configured`, `available.version`, `available.notes`. |
| `install_update` | `version` | Settings → Updates → Install and restart. |
| `plugin:dialog\|open` / `plugin:dialog\|save` | `options` | Native pickers. |
| `plugin:event\|listen` | `tauri://drag-enter`, `drag-leave`, `drag-drop` | Real paths for dropped items. |

Preview only (`dev-mock.mjs`): `pick_path`. Mock switches: `MOCK_LEDGER=offline|busy|limit|full|refused`,
`MOCK_ANCHOR=unchanged|limit`, `MOCK_FAIL=<command>`, `MOCK_EMPTY=1`, `MOCK_LATENCY=<ms>`.

## The public ledger

- Address: `https://madaralabs.cc`, or `OAKE_LEDGER` (https, or http on 127.0.0.1/localhost) for testing,
  e.g. `OAKE_LEDGER=https://preview.madara-labs.pages.dev`.
- What is sent (`oake_core/ledger.rs`, `public_bundle`): `entry.json` with only `entry_id`, `user_pubkey`,
  `artifact_hash` (the version's fingerprint), `canonicalization` (`manifest/v1`), `signature`, `client_ts`,
  `stamp`, `chain.sequence`, `chain.prev_entry_hash`, `ots.status`; the `rfc3161/*.tsr` tokens; `proof.ots`.
  Never files, file names, the folder's name or size, notes or `VERIFY.md`.
- Bitcoin: `sync_proofs` asks the OpenTimestamps calendar for an upgrade (only calendars from OAKe's own list,
  at most once per 5 min per proof), rewrites `.oake/proofs/<id>.oake.zip`, publishes it again, and reads
  `/v1/records?seq=N`. A record counts only if its entry id, signing key and fingerprint match.

## Things the UI assumes
- A dropped path ending `.oake-replay`, `.oake` or `.zip` is checked; anything else is treated as a folder (JS can't stat).
- `get_identity` and the old `scan_workspace`, `anchor_files`, `push_workspace` are not called. `push_workspace`
  uploads whole proof files including the folder's name, so the UI must not use it.
