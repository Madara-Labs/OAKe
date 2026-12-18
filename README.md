# OAKe — Open Attestation Kernel

<!-- Explainer video: replace this comment with the github.com/user-attachments/assets/... link
     GitHub gives you when you drag video/out/oake-desktop-explainer-1080p.mp4 into the README editor.
     Put the bare URL on its own line so it renders as an inline player. -->

**Local-First Cryptographic Provenance CLI & Cross-Platform Desktop App**  
Licensed under the **Apache License, Version 2.0** (`Copyright 2026 Madara Labs`).

---

## Architecture

OAKe provides verifiable, offline-capable provenance proofs for research artifacts, code, notebooks, and release binaries without requiring a centralized server:

1. **Local-First `.oake/` Repository & Ed25519 Identity**
   - Stores your Ed25519 signing keypair in `~/.config/oake/id_ed25519.json` (`OAKE_HOME`).
   - Appends hash-chained provenance records to `.oake/index.jsonl` and writes self-contained `.oake/proofs/<entry_id>.oake.zip` proof bundles.
   - Fingerprints a file's exact bytes by default (`raw-bytes/v1`). `text-normalized/v1` ignores line endings and trailing spaces; `ipynb-cells/v1` covers only notebook cell types and text, **not outputs**.
   - Path privacy: `sha256:` hashed path hints by default.

2. **Dual RFC 3161 X.509 Trusted Timestamping Authorities (TSAs)**
   - Timestamps cover a SHA-256 digest of the file fingerprint, signing key, signature and the proof's place in its signing key's chain (`OAKe-stamp/v3`), so a proof re-signed with another key, or moved to another position in the chain, fails. The authorities and calendars never receive the file fingerprint itself.
   - **Primary EU TSA**: Asseco Certum (`http://time.certum.pl`).
   - **Secondary US TSA**: DigiCert Assured ID (`http://timestamp.digicert.com`; automatic failover to Sectigo UK `http://timestamp.sectigo.com`).

   - These are the free public endpoints. OAKe does not claim they issue eIDAS *qualified* timestamps; if you need that legal status, use a qualified service and check each provider's terms of use.

3. **OpenTimestamps (OTS) Bitcoin Anchoring**
   - Batches local artifact digests into a Merkle tree with a 16-byte blinding nonce and submits commitments to **OpenTimestamps Alice** (`https://alice.btc.calendar.opentimestamps.org`, with Finney / Bob failover) using built-in anti-spam rate guards.
   - Upgrades pending `.ots` proofs to confirmed Bitcoin block headers via `oake upgrade`.

4. **Unified Rust Kernel (`crates/oake-core`) + Thin Frontends**
   - **`crates/oake-core`**: Single source of truth for identity, canonical hashing, RFC 3161 TSA verification, OpenTimestamps batching/upgrading, key succession, snapshots, and replays.
   - **`crates/oake-cli`**: Thin native CLI binary (`oake`).
   - **`desktop/src-tauri/` + `desktop/ui/`**: Thin Tauri v2 desktop shell for Windows 11, macOS, and Linux.

---

## Local Development & Desktop Builds

### Preview OAKe Desktop UI Locally

```bash
npm run desktop:preview
```

### Google Drive in OAKe Desktop

OAKe Desktop can add a Google Drive folder (it copies the folder to `<OAKE_HOME>/drive/…` and protects the copy; "Update from Google Drive" pulls later changes, one way) and upload a protected folder with its proofs to `OAKe/<name>` in Drive. Google traffic runs in Rust only; the refresh token is kept in the OS keychain.

Build-time configuration: the Google OAuth client (type "Desktop app") comes from `OAKE_GOOGLE_CLIENT_ID` / `OAKE_GOOGLE_CLIENT_SECRET` (GitHub secrets of the same names for releases; a Desktop client's secret is not confidential). Without them the app shows "Google Drive is not set up in this build". Scopes: `drive.readonly`, `drive.file`, `openid`, `email`. `drive.readonly` is a restricted scope, so until Google verifies the app only listed test users can sign in; verification needs a logo, privacy policy URL and a security assessment.

For a local build:

```bash
source .env.drive.local   # exports OAKE_GOOGLE_CLIENT_ID / OAKE_GOOGLE_CLIENT_SECRET, kept out of git
cargo build -p oake-desktop
```

### Validate Cross-Platform Readiness

Generates missing icons (`scripts/generate-icons.mjs`), verifies RGBA PNG / `.ico` / `.icns` formats, validates `desktop/src-tauri/tauri.conf.json`, Cargo/Rust files, and CI workflows:

```bash
npm run desktop:check
```

### Build Native Installers

Build for the current host OS (collects installers into `dist/<platform>/`, writes `SHA256SUMS.txt`, and dogfoods `oake capture` to produce a `.oake.zip` provenance bundle for the installers):

```bash
npm run desktop:build
```

Platform-specific commands:

```bash
# macOS (.dmg + .app; add --universal for universal-apple-darwin)
npm run desktop:build:macos
node scripts/build-desktop.mjs --platform macos --universal

# Windows 11 (.msi + NSIS .exe)
npm run desktop:build:windows

# Linux (.AppImage + .deb + .rpm)
npm run desktop:build:linux
```

### Standalone CLI Usage

Build the native CLI binary (backed by `crates/oake-core`, the same Rust kernel used by OAKe Desktop):

```bash
cargo build --release -p oake-cli
./target/release/oake init
./target/release/oake capture ./paper.tex
./target/release/oake verify .oake/proofs/<entry_id>.oake.zip --file ./paper.tex --offline
./target/release/oake verify .oake/proofs/<entry_id>.oake.zip --offline --json
```

---

## GitHub App, GitHub Action & Platform Portability

OAKe includes ready-to-use integrations for coders, authors, writers, scientists, and university teams (see [`docs/PORTABILITY.md`](docs/PORTABILITY.md) for the full matrix and roadmap):

- **GitHub Action** ([`action.yml`](action.yml)): Verify `.oake/proofs/*.oake.zip` or capture proofs in any repository workflow (`uses: Madara-Labs/OAKe@main`).
- **GitHub App** ([`github-app/`](github-app/README.md)): Zero-dependency webhook server + one-click GitHub App Manifest setup that posts `OAKe Provenance` Check Runs on PRs and pushes (`npm run github-app`).
- **Offline Browser Verifier** ([`integrations/web-verifier/index.html`](integrations/web-verifier/index.html)): Single-file, zero-upload drag-and-drop verifier for manuscripts, PDFs, Word docs, LaTeX, and notebooks.
- **JupyterLab / Colab** ([`integrations/jupyter/`](integrations/jupyter/README.md)): Zero-dependency `%oake` IPython magic and pure-Python canonical hashing.
- **Obsidian** ([`integrations/obsidian/`](integrations/obsidian/README.md)) & **VS Code / Cursor / Positron** ([`integrations/vscode/`](integrations/vscode/README.md)): Editor plugins for proving notes, papers, and code.
- **`pre-commit` Hook** ([`.pre-commit-hooks.yaml`](.pre-commit-hooks.yaml)): Verify committed `.oake.zip` bundles automatically.

---

## 3-OS GitHub Actions Release Pipeline

`.github/workflows/release-desktop.yml` builds native installers across **macOS (`macos-latest`, `universal-apple-darwin`)**, **Windows 11 (`windows-latest`, `x86_64-pc-windows-msvc`)**, and **Linux (`ubuntu-22.04`, `x86_64-unknown-linux-gnu`)**, then runs a `provenance-attestation` job that generates `SHA256SUMS.txt` and stamps it with `./target/release/oake capture` against Certum EU + DigiCert US + OpenTimestamps Alice.

### Triggering a Release or Test Build

- **Merge to `main` (Automatic Release)**: when a pull request is merged into `main` and all 3-OS CI checks pass,
  the **CI** workflow automatically initiates a new release:
  - If the version in the repo was not bumped manually (i.e. `v<version>` already exists), CI auto-bumps the patch
    version (`0.1.2` → `0.1.3`) across all workspace/integration manifests, opens a `release/vX.Y.Z` pull request,
    and auto-merges it once the 3-OS checks pass.
  - To choose a specific version (or release without configuring `RELEASE_TOKEN`), set it in your PR before merging:
    ```bash
    npm run version:set 0.2.0
    ```
  - CI then invokes `.github/workflows/release-desktop.yml` to build all 3-OS installers, generate `SHA256SUMS.txt`
    and an `.oake.zip` provenance proof, attach `latest.json` (when update signing is configured), and publish the
    GitHub Release automatically once every build and attestation job succeeds.
  - Include `[skip release]` in the merge commit message to skip creating a release for a specific merge.
  - Auto-bumping via PR on protected `main` requires a `RELEASE_TOKEN` repository secret (fine-grained PAT or GitHub
    App token with **Contents: Read and write** and **Pull requests: Read and write**) and **Allow auto-merge** enabled
    in repository settings, because `GITHUB_TOKEN` cannot trigger required `pull_request` CI checks.
  - If a build fails, use **Re-run failed jobs** on that run.
- **Manual Tag** (creates a draft release; the tag must match the version in the repository):
  ```bash
  git tag v0.2.0
  git push origin v0.2.0
  ```
- **On-Demand Test Build** (no tag required — downloads directly from GitHub Actions Artifacts):
  Open the **Actions** tab → **Release Desktop** → **Run workflow** (`workflow_dispatch`).

### In-App Updates

Settings → **Check for updates** installs newer published releases on macOS, Windows and Linux (AppImage, `.deb`,
`.rpm`; the Linux packages ask for an administrator password). Drafts and pre-releases are not offered.

Updates must be signed. Set this up once:

```bash
npx @tauri-apps/cli signer generate -w ~/.tauri/oake-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY -R Madara-Labs/OAKe < ~/.tauri/oake-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R Madara-Labs/OAKe
```

Then put the contents of `~/.tauri/oake-updater.key.pub` in `plugins.updater.pubkey` in
`desktop/src-tauri/tauri.conf.json`. Back up the private key and its password: without them, installed copies
can never be updated again.

### Optional Code-Signing Secrets

Configure these repository secrets in `Madara-Labs/OAKe` to enable automatic signing & notarization (builds succeed unsigned if omitted):

| Secret Name | Platform | Purpose |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | macOS | Base64-encoded `.p12` Developer ID Application certificate |
| `APPLE_CERTIFICATE_PASSWORD` | macOS | Password for the `.p12` certificate |
| `APPLE_SIGNING_IDENTITY` | macOS | Certificate identity string (e.g. `Developer ID Application: Madara Labs (...)`) |
| `APPLE_ID` | macOS | Apple ID email for `notarytool` notarization |
| `APPLE_PASSWORD` | macOS | App-specific password for notarization |
| `APPLE_TEAM_ID` | macOS | 10-character Apple Developer Team ID |
| `WINDOWS_CERTIFICATE` *(optional)* | Windows | Base64-encoded Authenticode `.pfx` if custom Windows signing step is added |
| `WINDOWS_CERTIFICATE_PASSWORD` *(optional)* | Windows | Password for the Windows `.pfx` certificate |

## `oake verify` exit codes

| Code | Verdict | Meaning |
|---|---|---|
| 0 | VERIFIED | Signature and at least one timestamp token were checked. Bitcoin is not checked; use `ots verify`. |
| 1 | FAILED | A check did not pass. |
| 2 | INCOMPLETE | Nothing failed, but the proof is unsigned or no timestamp could be verified. |

## What a verified proof shows

The holder of the signing key had this exact fingerprint stamped by the time printed as `timestamped`. It does not show who wrote the file.

Proofs made before `OAKe-stamp/v2` still verify, but their timestamps cover the file fingerprint only: anyone holding such a proof can sign the same fingerprint with another key and keep the timestamps. `verify` reports this as `key binding : NONE`.

Proofs made as `OAKe-stamp/v2` cover the signing key but not the chain position, so their timestamps do not show the order of entries. `verify` prints `chain order` only for `OAKe-stamp/v3` proofs.

Token checks use the timestamp roots built into OAKe, as of the signing time. Revoked certificates are not detected. The command-line tool needs OpenSSL (not the LibreSSL that macOS ships; set `OAKE_OPENSSL` to choose a program) and accepts other roots with `--ca-file`. The desktop app uses Windows' own cryptography on Windows and OpenSSL elsewhere.
