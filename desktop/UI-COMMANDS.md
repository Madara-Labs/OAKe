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
| `folder_settings` | `path` | Each folder's `publish`: `true`, `false`, or `null` (not chosen: never published; the folder view asks). |
| `set_folder_publish` | `path`, `publish` | Add-folder checkbox, the folder menu, the "Publish proofs of this folder?" notice. Stored in the folder's store under OAKE_HOME, so a moved folder keeps it and a copied folder (new history) has to choose again. |
| `inspect_folder_proofs` | `path` | Read-only cryptographic verification of `.oake/proofs/*.oake.zip` inside a folder (never trusts `.oake/index.jsonl`). Used on the add-folder screen and folder view to surface verified prior proofs even when the local version store was cleared or the folder came from another computer. |
| `snapshot_workspace` | `path` | Saving a version: on add, every 60 s for every folder, and on window focus. |
| `list_snapshots` | `path` | Versions list and the status line. `proof.state` is `saved`, `timestamped` (a timestamp token's signature was checked, here or by the ledger) or `confirmed` (the ledger's own Bitcoin check). `proof.ots_status` is `provisional` (not sent to a Bitcoin calendar yet), `pending` (submitted to a calendar), or `upgraded` (confirmed). When `provisional`, `proof.ots_reason` (`offline` \| `cooldown` \| `calendar_backoff` \| `calendar_unreachable`), `proof.ots_retry_until_ms`, and `proof.ots_error` explain why. `proof.public_seq`, `proof.public_url`, `proof.btc_block`, `proof.btc_time` come from the ledger. |
| `snapshot_changes` | `path`, `snapshot_id` | Row expand. Lists > 100 files are truncated in the UI. |
| `anchor_workspace` | `path`, `offline` | Proof of time: on add, on the schedule (default every 6 hours), on "Prove now" (1-minute UI cooldown), and "Try now" after a timestamp problem. Returns `anchored: false` when nothing changed since the last proof. Also surfaces `ots_status`, `ots_reason`, `ots_rate_limited`, `ots_retry_after_secs`, `ots_retry_until_ms`, `ots_error`, and `warnings`. |
| `sync_proofs` | `path`, `offline` | Submits eligible provisional proofs to an OTS calendar, publishes timestamped proofs to the ledger (re-publishing when a bundle upgrades from `provisional` → `pending` → `upgraded`), and moves Bitcoin confirmation forward. Returns `publish`, `published`, `unpublished`, `ots_submitted`, `provisional`, `ots_reason`, `ots_retry_after_secs`, `ots_retry_until_ms`, `ots_error`, `problem`, `ledger`. |
| `open_public_record` | `seq` | "See the public record". Rust builds `<ledger>/records/view?seq=N` and opens the browser; the page can't open anything else. The preview opens `proof.public_url` with `window.open`. |
| `restore_snapshot` | `path`, `snapshot_id`, `destination` | UI passes `<picked folder>/<name> (restored <date>)`. Backend must create it and refuse if it exists and is not empty. |
| `export_replay` | `path`, `from_snapshot_id`, `to_snapshot_id`, `destination_file` | "Share a replay file". Default file name `<folder>.oake-replay`. |
| `verify_replay` | `replay_path` | Standalone verification of a `.oake-replay` file (kept for compatibility). |
| `open_replay` | `source_kind`, `path` | Opens a `.oake-replay` file (`"file"`) or a protected folder (`"workspace"`) in the `git2` replay machine, verifying and rehashing every saved version. |
| `close_replay` | `session_id` | Closes an open replay session and removes any unpacked temporary directory. |
| `replay_rehash` | `session_id`, `sequence` | Live-rehashes one saved version (`sequence`) or all versions (`null`) directly from `git2` blob bytes, rebuilding canonical manifests and checking proofs. |
| `replay_state` | `session_id`, `sequence` | Loads one saved version's file list, diff statuses, and live per-file SHA-256 rehash results from `git2`. |
| `replay_file_diff` | `session_id`, `sequence`, `file_path` | Reads a file's bytes from `git2`, recomputes its SHA-256 against the manifest, and computes a unified diff against the previous version via `git2::Patch`. |
| `replay_restore` | `session_id`, `sequence`, `destination` | Restores one verified saved version from the replay session into a new empty folder, verifying each blob's SHA-256 on write. |
| `verify_bundle` | `bundle_path` | Dropped/chosen `*.oake.zip`. Reads `verdict`, `valid`, `client_ts`. A file's own Bitcoin claim is never shown as confirmed. |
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
