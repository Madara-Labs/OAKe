# `oake-cli`

Native command-line frontend (`oake` binary) for the **OAKe — Open Attestation Kernel**.

`oake-cli` is intentionally a thin shell over [`crates/oake-core`](../oake-core). It contains **no** cryptographic, hashing, ZIP, timestamping, or ledger logic of its own—every trust decision and protocol rule is shared with [`desktop/src-tauri`](../../desktop/src-tauri) through the single `oake-core` crate.

---

## Architecture

```text
                        ┌─────────────────────────────┐
                        │       crates/oake-core      │
                        │  Single Rust Kernel Library │
                        │  • Ed25519 identity & sign  │
                        │  • Canonical hashing (3x)   │
                        │  • OAKe-stamp/v3 & chains   │
                        │  • RFC 3161 TSA + roots     │
                        │  • OpenTimestamps & upgrade │
                        │  • Key succession (v1)      │
                        │  • Snapshots & git2 replays │
                        └──────────────┬──────────────┘
                                       │
              ┌────────────────────────┴────────────────────────┐
              ▼                                                 ▼
┌───────────────────────────┐                     ┌───────────────────────────┐
│      crates/oake-cli      │                     │     desktop/src-tauri     │
│   Thin `oake` binary      │                     │    Thin Tauri v2 shell    │
│   • Arg parsing           │                     │    • IPC commands         │
│   • Terminal / JSON out   │                     │    • Signed auto-updater  │
│   • Exit codes (0/1/2)    │                     └───────────────────────────┘
│   • Git hook installer    │
│   • `oake rpc` bridge ────┼──▶ desktop/dev-server.mjs (UI preview)
│   • `--json` CLI output ──┼──▶ github-app/, action.yml, integrations/
└───────────────────────────┘
```

### Responsibilities of `crates/oake-cli`

Everything in this crate lives in [`src/main.rs`](src/main.rs) with only three dependencies (`oake-core`, `serde`, `serde_json`):

- **Argument parsing:** Lightweight, zero-dependency flag parser (`parse_args`) supporting interleaved flags (`--flag value`, `--flag=value`, `-o`, `-h`, `--`).
- **Command dispatch:** Maps subcommands directly to `oake_core::cli_ops`, `oake_core::succession`, `oake_core::snapshot`, and `oake_core::verify_bundle_with_options`.
- **Safe terminal & JSON formatting:** Sanitizes untrusted strings from proof bundles with `oake_core::one_line` so bundle metadata can never forge output lines or verdicts.
- **Git hook installation:** `oake install --git` writes an executable `.git/hooks/post-commit` wrapper pointing at `oake`. It never overwrites a hook it didn't write; it prints the lines to add instead.
- **Internal JSON RPC bridge (`oake rpc <method>`):** Reads a JSON payload from `stdin`, invokes the corresponding `oake-core` function, and prints JSON to `stdout`. Used by [`desktop/dev-server.mjs`](../../desktop/dev-server.mjs) so local UI preview runs against the exact same Rust core.

---

## Building & Running

From the repository root:

```bash
# Debug build
cargo build -p oake-cli
./target/debug/oake --help

# Release build
cargo build --release -p oake-cli
./target/release/oake --help

# Via npm launcher (builds on demand if missing)
npm run oake -- --help
```

Or install on macOS via the Homebrew formula in [`packaging/homebrew/oake.rb`](../../packaging/homebrew/oake.rb).

---

## Commands

### Provenance & Proofs (`oake_core::cli_ops`, `oake_core::succession`)

| Command | Description |
| --- | --- |
| `oake init [--force]` / `oake keygen [--force]` | Create Ed25519 identity (`--force` replaces it and keeps the old key next to it as `id_ed25519.old-….json`) in `$OAKE_HOME/id_ed25519.json` (`0600`) and default `config.yaml`. |
| `oake hash <file> [--canon ...]` | Compute canonical SHA-256 digest (`raw-bytes/v1`, `text-normalized/v1`, or `ipynb-cells/v1`). |
| `oake capture <file_or_dir> [flags]` | Sign, stamp against dual RFC 3161 TSAs + OpenTimestamps, and write `.oake/proofs/<entry_id>.oake.zip` + hash-chained `.oake/index.jsonl`. Supports `--canon`, `--source`, `--repo`, `--commit`, `--plain-paths`, `--dir`, `--offline`, `--publish`, `--remote-only`, `--endpoint`, `--dry-run`, `--note`. With `--commit <sha>` it records the files as they are in that commit (Git LFS files by their real content), whatever is in the folder now. |
| `oake log [--dir <dir>]` | Print local `.oake/index.jsonl` entries and verify hash-chain integrity. |
| `oake push [bundle_or_dir] [--endpoint <url>] [--dir <dir>]` | Witness one bundle or all unpublished local bundles to a ledger endpoint (`POST /v1/witness`). |
| `oake upgrade [bundle_or_dir] [--dir <dir>]` | Flush `provisional` bundles to OpenTimestamps calendars and poll `pending` bundles (strictly against the built-in known-calendar allowlist, redirects disabled) for Bitcoin confirmation. |
| `oake proof <entry_id> [-o <out.oake.zip>] [--dir <dir>] [--endpoint <url>]` | Copy a local proof bundle or download it from a witness endpoint. |
| `oake verify <bundle.zip \| hash \| entry_id> [flags]` | Verify a `.oake.zip` proof or `.oake-succession.zip` key handover offline (default) or online. Supports `--file`, `--canon`, `--offline`, `--online`, `--endpoint`, `--ca-file`, `--json`, `--dir`. |
| `oake rotate-key --to <new_home> [--offline] [--publish] [--endpoint <url>]` | Create a dual-signed, timestamped `OAKe-succession/v1` key handover bundle. |
| `oake settle [--poll \| --simulate \| --restamp] [--force] [--endpoint <url>]` | Trigger settlement actions on a remote witness server. |
| `oake status [--dir <dir>] [--endpoint <url>] [--offline]` | Display local identity, repo summary, and optional remote witness status. |
| `oake install --git [--dir <repo>]` | Install a non-blocking `.git/hooks/post-commit` capture hook. Leaves an existing hook alone and shows the lines to add to it. |

### Workspace Snapshots & Replays (`oake_core::snapshot`)

Shared directly with OAKe Desktop:

| Command | Description |
| --- | --- |
| `oake snapshot [dir] [--json]` | Record a content-addressed workspace snapshot in the local bare `git2` store. |
| `oake snapshots [dir] [--json]` | List workspace snapshots and their proof states. |
| `oake anchor [dir] [--offline] [--json]` | Snapshot and timestamp the workspace manifest. |
| `oake restore <snapshot_id> --to <dest> [--dir <dir>] [--json]` | Reconstruct a snapshot cleanly into a destination directory. |
| `oake sync [dir] [--offline] [--json]` | Upgrade pending proofs and sync published folders with the public ledger. |
| `oake replay export <out.oake-replay> [--dir <dir>] [--from <id>] [--to <id>] [--json]` | Export a verifiable `.oake-replay` archive. |
| `oake replay verify <file.oake-replay> [--json]` | Rehash and verify all manifests, files, and proofs in a replay archive. |

### Internal JSON RPC Bridge (`oake rpc <method>`)

Reads a JSON object from `stdin` and writes a JSON response to `stdout`. Supported methods:
`get_identity`, `list_workspaces`, `add_workspace`, `remove_workspace`, `scan_workspace`, `anchor_files`, `verify_bundle`, `push_workspace`, `snapshot_workspace`, `list_snapshots`, `snapshot_changes`, `anchor_workspace`, `restore_snapshot`, `export_replay`, `verify_replay`, `folder_settings`, `set_folder_publish`, `sync_proofs`, and `tsa_roots`.

---

## Exit Codes (`oake verify`)

| Code | Verdict | Meaning |
| --- | --- | --- |
| `0` | `VERIFIED` | Signature and timestamp token(s) checked against trusted roots. (Bitcoin anchoring is verified separately with `ots verify`.) |
| `1` | `FAILED` | A cryptographic check, file hash, chain binding, time check, or bundle limit failed (or command error). |
| `2` | `INCOMPLETE` | Nothing failed, but the proof is unsigned or no timestamp token could be verified on this machine. |

---

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `OAKE_HOME` | Directory storing `id_ed25519.json`, `config.yaml`, `successions/`, and rate-guard state (default: `~/.config/oake`). |
| `OAKE_OPENSSL` | Explicit OpenSSL binary path on macOS/Linux (macOS's default LibreSSL cannot verify RFC 3161 tokens with `-attime`; Windows uses native CryptoAPI via `oake_core::win_tsr`). |
| `OAKE_ENDPOINT` | Default remote witness endpoint for `push`, `proof`, `verify --online`, `settle`, and `status`. |
| `OAKE_LEDGER` | Public ledger base URL for `sync` (`https://` required, except `http://127.0.0.1` / `localhost` in tests). |
| `OAKE_BIN` | Override binary path used by helper scripts (`scripts/oake-bin.mjs`, `desktop/dev-server.mjs`, `github-app/verifier.mjs`, `integrations/jupyter/oake_magic.py`). |
| `OAKE_TEST_TSA_URL` / `OAKE_TEST_OTS_URL` | Loopback-only (`http://127.0.0.1:<port>`) overrides for local black-box integration tests; non-loopback values are ignored by `oake-core`. |
| `OAKE_TEST_TSA_ROOTS` | Trusted roots for the timestamps of `OAKE_TEST_TSA_URL`. Ignored without it, and never used by `verify`. |

---

## Testing

```bash
# Rust workspace unit tests (oake-core + oake-desktop)
cargo test --workspace

# Black-box CLI, security, preview, GitHub App/Action, and portability tests
npm test
```
