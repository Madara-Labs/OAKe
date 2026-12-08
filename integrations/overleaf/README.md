# OAKe for Overleaf (LaTeX Manuscripts)

Overleaf includes built-in **GitHub Sync** (Overleaf Menu → Sync → GitHub) and **Git Clone** support.

## Option A — Automatic GitHub Action (Zero Local Setup)

1. Link your Overleaf project to a GitHub repository (private or public).
2. Copy [`oake-overleaf.yml`](./oake-overleaf.yml) into `.github/workflows/oake-overleaf.yml` in that repository.
3. Every time you push from Overleaf to GitHub, OAKe timestamps your `.tex` and `.bib` files using `text-normalized/v1` canonicalization against dual RFC 3161 TSAs + OpenTimestamps and saves the verifiable `.oake.zip` proofs as downloadable artifacts.

## Option B — Local Git Clone + OAKe Desktop

1. Clone your Overleaf project locally (`git clone https://git.overleaf.com/<project-id>`).
2. Add that folder to **OAKe Desktop** (or run `oake install --git`) for local-first signing with your personal Ed25519 key.
