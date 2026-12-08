# OAKe Provenance Extension for VS Code, Cursor & Positron

Zero-dependency extension for coders, LaTeX Workshop authors, Markdown writers, and data scientists (VS Code, Cursor, Windsurf, Positron, and GitHub Codespaces).

## Quick Start

1. Ensure the `oake` CLI is on your `PATH` (or configure `oake.cliPath` in Settings).
2. Test locally by opening `integrations/vscode/` in VS Code and pressing `F5`, or package with:
   ```bash
   npx @vscode/vsce package
   ```
3. Commands available in the Command Palette (`Cmd/Ctrl + Shift + P`) and Explorer right-click menu:
   - **OAKe: Capture Proof for Active File**
   - **OAKe: Capture Proofs for Workspace**
   - **OAKe: Verify Proof Bundle (.oake.zip)**
   - **OAKe: Show Provenance Log**
