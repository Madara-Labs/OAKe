# Tauri commands called by the UI

Diff this list against `#[tauri::command]` functions in `src-tauri/src/`. JS sends camelCase
(`snapshotId`); the preview server takes snake_case. Results are snake_case.

| Command | Args | Used for |
|---|---|---|
| `list_workspaces` | – | Home cards. UI reads only `path`, `name`, `exists`. |
| `add_workspace` | `path` | Choose folder / drop confirm. |
| `remove_workspace` | `path` | Stop protecting. |
| `snapshot_workspace` | `path` | "Snapshot now", plus a 30 s poll and on window focus while a folder is open. |
| `list_snapshots` | `path` | Timeline, and one call per folder for the Home cards (last snapshot, proof chip). |
| `snapshot_changes` | `path`, `snapshot_id` | Row expand. Lists > 100 files are truncated in the UI. |
| `anchor_workspace` | `path`, `offline` | Schedule (checked every 60 s), "Timestamp now". |
| `restore_snapshot` | `path`, `snapshot_id`, `destination` | UI passes `<picked folder>/<name> (restored <date>)`. Backend must create it and refuse if it exists and is not empty. |
| `export_replay` | `path`, `from_snapshot_id`, `to_snapshot_id`, `destination_file` | Default file name `<folder>.oake-replay`. |
| `verify_replay` | `replay_path` | Any dropped/chosen file that is not `*.oake.zip`. |
| `verify_bundle` | `bundle_path` | Dropped/chosen `*.oake.zip`. Reads `verdict`, `valid`, `client_ts`, `ots_status`. |
| `check_for_update` | – | Settings → Updates, only when asked. Reads `current_version`, `configured`, `available.version`, `available.notes`. |
| `install_update` | `version` | Settings → Updates → Install and restart. |
| `plugin:dialog\|open` / `plugin:dialog\|save` | `options` | Native pickers. `dialog:allow-save` was added to `capabilities/default.json`. |
| `plugin:event\|listen` | `tauri://drag-enter`, `drag-leave`, `drag-drop` | Real paths for dropped items. |

Preview only (`dev-mock.mjs`): `pick_path`.

## Things the UI assumes
- A dropped path ending `.oake-replay`, `.oake` or `.zip` is verified; anything else is treated as a folder (JS can't stat).
- `SnapshotSummary.proof` has no TSA names, so the proof drawer shows only `tsa_count`.
- `get_identity` and the old `scan_workspace`, `anchor_files`, `push_workspace` are no longer called.
