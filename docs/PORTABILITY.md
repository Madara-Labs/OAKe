# OAKe Platform Portability Matrix & Quick-Win Roadmap

OAKe's core design — local-first Ed25519 keys, deterministic SHA-256 canonicalization, self-contained `.oake.zip` proof bundles, and offline verification — makes it portable across almost every environment where authors, writers, scientists, university staff, and software engineers work.

---

## Quick Wins Ready Today (Initialized in This Repo)

| Audience | Platform / Workflow | Integration | How to Use |
| --- | --- | --- | --- |
| **Coders, Maintainers, Overleaf→GitHub Scientists** | **GitHub (Zero-Server CI)** | [`action.yml`](../action.yml) | Add `uses: Madara-Labs/OAKe@main` to verify `.oake/proofs/*.oake.zip` or stamp release/paper artifacts |
| **Coders, Research Labs, Orgs** | **GitHub App (1-Click Check Runs)** | [`github-app/`](../github-app/README.md), [`Dockerfile`](../github-app/Dockerfile), [`fly.toml`](../github-app/fly.toml), [`render.yaml`](../render.yaml) | Deploy with Docker / Fly.io / Render, register via `/` → `/setup/callback` manifest flow, get automatic `OAKe Provenance` Check Runs |
| **Authors, Editors, Professors, Graders, Reviewers, Lawyers** | **Any Browser (Zero Install, Offline + GitHub Pages)** | [`integrations/web-verifier/index.html`](../integrations/web-verifier/index.html) & [`.github/workflows/pages-verifier.yml`](../.github/workflows/pages-verifier.yml) | Open locally or auto-deploy via GitHub Pages; drag-and-drop `.oake.zip` + original `.docx`/`.pdf`/`.tex`/`.md`/`.ipynb` without uploading files |
| **LaTeX Scientists & Academics** | **Overleaf → GitHub Sync** | [`integrations/overleaf/`](../integrations/overleaf/README.md) | Copy `oake-overleaf.yml` into your Overleaf-linked GitHub repo to auto-timestamp every `.tex`/`.bib` push |
| **Scientists, Data Scientists, Students** | **JupyterLab, Jupyter Notebook, Google Colab** | [`integrations/jupyter/`](../integrations/jupyter/README.md) (`pyproject.toml` PyPI-ready) | `pip install ./integrations/jupyter` → `%load_ext oake_magic` → `%oake hash`, `%oake capture`, `%oake verify` |
| **Coders, Academics, CLI Users** | **npm, crates.io, Homebrew & curl Installer** | [`.github/workflows/publish-npm.yml`](../.github/workflows/publish-npm.yml), [`.github/workflows/publish-crates.yml`](../.github/workflows/publish-crates.yml), [`.github/workflows/publish-homebrew.yml`](../.github/workflows/publish-homebrew.yml), [`scripts/install.sh`](../scripts/install.sh) | `npx @madara-labs/oake` (auto-downloads SHA-256-verified release binary), `cargo install oake-cli`, `brew install madara-labs/tap/oake`, or `curl -fsSL .../scripts/install.sh \| sh` |
| **Writers, Academics, PhD Students** | **Obsidian** | [`integrations/obsidian/`](../integrations/obsidian/README.md) & [`.github/workflows/publish-obsidian.yml`](../.github/workflows/publish-obsidian.yml) | Auto-packaged `oake-obsidian-plugin.zip` attached to every GitHub Release; drop into `.obsidian/plugins/oake-provenance/` |
| **Coders, LaTeX Workshop & Markdown Authors, R/Python Scientists** | **VS Code, Cursor, Positron, Codespaces** | [`integrations/vscode/`](../integrations/vscode/README.md) & [`.github/workflows/publish-vscode.yml`](../.github/workflows/publish-vscode.yml) | Auto-packaged `.vsix` attached to every GitHub Release + automated publish to VS Code Marketplace (`VSCE_PAT`) & Open VSX (`OVSX_PAT`) |
| **Coders, Research Software Engineers** | **`pre-commit` Framework** | [`.pre-commit-hooks.yaml`](../.pre-commit-hooks.yaml) | Add `repo: https://github.com/Madara-Labs/OAKe` + `id: oake-verify` to `.pre-commit-config.yaml` |
| **University Staff, Writers, Office Users** | **Google Drive, OneDrive/Word, Dropbox, iCloud, Zotero, Overleaf Git Sync** | **OAKe Desktop App** (`desktop/`) | Point OAKe Desktop at the local synced folder (e.g. `~/OneDrive/Manuscript`, `~/Google Drive/My Drive/Papers`, or an Overleaf Git clone) for automatic scheduled proofs. For Google Drive without the Drive desktop client, use **Add a folder from Google Drive** (a local copy OAKe protects) and **Upload to Google Drive** (sends a folder and its proofs to `OAKe/<name>`); see the README |

---

## Automated Release Fan-Out (On Every Published GitHub Release)

Every merge to `main` bumps versions across all manifests via [`scripts/set-version.mjs`](../scripts/set-version.mjs) and publishes a GitHub Release containing 3-OS Desktop installers, cross-platform `oake-cli` binary archives, `SHA256SUMS.txt`, and an `.oake.zip` provenance bundle. Publishing a release automatically fans out across every channel:

| Channel | Workflow | Required Repository Secret / Variable |
| --- | --- | --- |
| **Desktop Installers + Native CLI Binaries** | [`release-desktop.yml`](../.github/workflows/release-desktop.yml) | Built-in `GITHUB_TOKEN` (optional `TAURI_SIGNING_*`, `APPLE_*`) |
| **GitHub App Container (`ghcr.io`)** | [`publish-github-app.yml`](../.github/workflows/publish-github-app.yml) | Built-in `GITHUB_TOKEN` |
| **Offline Web Verifier (GitHub Pages)** | [`pages-verifier.yml`](../.github/workflows/pages-verifier.yml) | Enable GitHub Pages → Source: **GitHub Actions** |
| **npm (`@madara-labs/oake`)** | [`publish-npm.yml`](../.github/workflows/publish-npm.yml) | None: npm Trusted Publisher for `ci.yml` and `publish-npm.yml` |
| **PyPI (`oake-jupyter`)** | [`publish-pypi.yml`](../.github/workflows/publish-pypi.yml) | `PYPI_API_TOKEN` (or Trusted Publisher + var `PYPI_TRUSTED_PUBLISHER=true`) |
| **crates.io (`oake-core`, `oake-cli`)** | [`publish-crates.yml`](../.github/workflows/publish-crates.yml) | `CARGO_REGISTRY_TOKEN` |
| **Homebrew Tap (`Madara-Labs/homebrew-tap`)** | [`publish-homebrew.yml`](../.github/workflows/publish-homebrew.yml) | `HOMEBREW_TAP_TOKEN` (PAT with `contents:write` on `Madara-Labs/homebrew-tap`) |
| **VS Code Marketplace & Open VSX** | [`publish-vscode.yml`](../.github/workflows/publish-vscode.yml) | `.vsix` always attached to Release; `VSCE_PAT` (Marketplace) and `OVSX_PAT` (Cursor/Open VSX) |
| **Obsidian Plugin Bundle** | [`publish-obsidian.yml`](../.github/workflows/publish-obsidian.yml) | Built-in `GITHUB_TOKEN` (attaches `oake-obsidian-plugin.zip` to Release) |

---

## Next High-Leverage Quick Wins (Phase 2)

Ordered by effort-to-reach ratio:

1. **Package Distribution (`npm` + Homebrew + PyPI)**
   - Publish `@madara-labs/oake` to npm (`npx @madara-labs/oake capture ...`) — unlocks zero-install CLI for every JS/VS Code/Obsidian/CI user.
   - Add a Homebrew tap (`brew install madara-labs/tap/oake`) for macOS/Linux coders and academics.
   - Package `integrations/jupyter/oake_magic.py` as `oake-jupyter` on PyPI (`pip install oake-jupyter`).
2. **GitHub Pages Hosting for the Offline Web Verifier**
   - Publish `integrations/web-verifier/index.html` to `verify.oake...` / GitHub Pages so anyone receiving a `.oake.zip` in an email, journal submission portal, Canvas/Moodle assignment, or Zenodo record can verify it with one click.
3. **GitHub Marketplace Listing**
   - Deploy `github-app/server.mjs` behind HTTPS (Node 22 + OpenSSL 3) and list **OAKe Provenance** free on GitHub Marketplace.
   - Add optional PR comment summaries + release asset auto-attestation (`release` webhook event).
4. **Scientific Archiving & Reference Managers (Zenodo, OSF, Zotero, Overleaf)**
   - **Overleaf → GitHub template**: 1-file workflow using `action.yml` that automatically timestamps `.tex`/`.bib` manuscripts whenever Overleaf pushes to GitHub.
   - **Zenodo / RO-Crate helper**: emit a `.zenodo.json` / RO-Crate provenance entry linking DOI metadata with `.oake.zip` bundles.
   - **Zotero plugin**: attach `.oake.zip` proofs directly to Zotero items and PDF snapshots.
5. **Cloud Office & Writing Platforms (Google Docs, Microsoft Word, Notion)**
   - **Google Docs Apps Script Add-on**: export deterministic plain-text/DOCX hash from Google Docs and attach proof receipt links.
   - **Microsoft Word / Office.js Add-in**: compute SHA-256 of the open document (`getFileAsync`) and verify/record `.oake.zip` proofs for university and legal workflows.
   - **GitLab CI & Bitbucket Pipes**: thin YAML wrappers calling `oake verify --offline --json` and `oake capture`.

---

## Core Portability Design Principles

- **Zero mandatory server**: every integration reads/writes standard `.oake/proofs/*.oake.zip` bundles that verify completely offline.
- **Machine-readable CLI contract**: `oake verify <bundle> --offline --json` returns structured JSON alongside standard exit codes (`0` = `VERIFIED`, `1` = `FAILED`, `2` = `INCOMPLETE`), so every editor/IDE/CI plugin shares one cryptographic source of truth.
- **Honest verdicts everywhere**: browser and Python-only inspectors never claim RFC 3161 X.509 timestamp verification without actually running OpenSSL / Windows CryptoAPI verification.
