# OAKe Provenance Plugin for Obsidian

Local-first cryptographic timestamping and proof generation for Obsidian vaults (ideal for authors, researchers, PhD students, and writers).

## Quick Install (Manual)

1. Ensure the `oake` CLI is installed and on your `PATH` (or run `npm link` inside the OAKe repository).
2. Copy `manifest.json` and `main.js` into `<your-vault>/.obsidian/plugins/oake-provenance/`.
3. Enable **OAKe Provenance** in Obsidian **Settings → Community plugins**.
4. Open the Command Palette (`Cmd/Ctrl + P`) and run:
   - **OAKe Provenance: Prove current note**
   - **OAKe Provenance: Prove entire vault**
   - **OAKe Provenance: Show OAKe provenance status**

Proof bundles are stored privately in `<your-vault>/.oake/proofs/`.
