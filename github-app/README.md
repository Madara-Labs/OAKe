# OAKe GitHub App

Zero-dependency Node.js (>= 22) GitHub App that automatically verifies `.oake/proofs/*.oake.zip` provenance bundles on pull requests and pushes, posting cryptographic Ed25519 + RFC 3161 timestamp verdicts directly as **GitHub Check Runs**.

> **Want zero-server CI right now?** Use the companion [OAKe GitHub Action](../action.yml) (`uses: Madara-Labs/OAKe@main`) in any repository workflow — no server required.

---

## How It Works

1. A user or CI workflow commits `.oake/proofs/<entry_id>.oake.zip` proof bundles (for code, papers, notebooks, datasets, or releases).
2. On `pull_request` (`opened`, `synchronize`, `reopened`), `push`, or `check_suite` (`requested`, `rerequested`), GitHub delivers a signed webhook to `POST /webhooks/github`.
3. `github-app/server.mjs` validates `X-Hub-Signature-256` with `crypto.timingSafeEqual`, mints a short-lived RS256 App JWT, exchanges it for an installation token, fetches `.oake/proofs/*.oake.zip` blobs at `head_sha` (the 200 newest bundles, 4 MiB each), and verifies each offline via `oake verify --offline --json`.
4. The app posts an **OAKe Provenance** Check Run:
   - `success` — All bundles verified (valid Ed25519 signature + at least one verified RFC 3161 timestamp).
   - `neutral` — No bundles found, one or more bundles are `INCOMPLETE` (e.g. offline/unsigned), or not every bundle was checked (more than 200, or more files than GitHub lists at once). The GitHub Action has no such limit.
   - `failure` — One or more bundles failed cryptographic verification, a requirement below isn't met, or trusted keys are required and not every bundle was checked.

### Requiring trusted keys and covered files

By default a pass means every proof is intact, not that you made it or that it matches a file in the repository. To require that, add `.github/oake.json` to the **default branch** (a pull request can't change the rules it is checked by):

```json
{
  "trusted_keys": ["ed25519:<64 hex digits>"],
  "covered_files": ["paper/main.tex"]
}
```

- `trusted_keys`: proofs signed by any other key fail.
- `covered_files`: each file (up to 50, 20 MiB each and 200 MiB in total) must match a verified proof as it is now. If the newest 200 proofs don't include it, up to 1,000 are searched. A file kept in Git LFS needs a `raw-bytes/v1` proof.

A settings file that can't be read fails the check. The GitHub Action has the same rules as its `trusted-keys` and `covered-files` inputs, one value per line. A pull request can edit the workflow that sets them.

---

## Permissions Requested

| Permission | Access | Purpose |
| --- | --- | --- |
| Checks | Read & write | Post `OAKe Provenance` Check Runs on commits & PRs |
| Contents | Read-only | Read `.oake/proofs/*.oake.zip` blobs from the repository tree |
| Pull requests | Read-only | Receive PR webhook events |
| Metadata | Read-only | Mandatory default for GitHub Apps |

---

## 5-Minute Local Setup

1. Start the server:
   ```bash
   OAKE_APP_BASE_URL=https://<your-smee-or-tunnel-url> npm run github-app
   ```
2. Open `http://localhost:3000/` and click **Register OAKe GitHub App on GitHub** (uses the GitHub App Manifest flow — add `?org=Madara-Labs` to register under an organization).
3. Save the generated App ID, Webhook Secret, and Private Key `.pem`, then run:
   ```bash
   GITHUB_APP_ID=123456 \
   GITHUB_WEBHOOK_SECRET=your-secret \
   GITHUB_PRIVATE_KEY_PATH=./oake-app.private-key.pem \
   npm run github-app
   ```
4. For local webhook forwarding, point a [smee.io](https://smee.io) channel at `http://localhost:3000/webhooks/github`.

---

## Deployment & GitHub Marketplace Checklist

- **Docker** (includes Node 22 + OpenSSL 3):
  ```bash
  docker build -f github-app/Dockerfile -t oake-github-app .
  docker run -p 3000:3000 -e OAKE_APP_BASE_URL=https://<host> oake-github-app
  ```
- **Fly.io**:
  ```bash
  fly deploy -c github-app/fly.toml
  fly secrets set OAKE_APP_BASE_URL=https://oake-github-app.fly.dev \
    GITHUB_APP_ID=... GITHUB_WEBHOOK_SECRET=... GITHUB_PRIVATE_KEY="$(cat oake-app.private-key.pem)"
  ```
- **Render**: Connect this repository on Render — [`render.yaml`](../render.yaml) is preconfigured with the Docker build and `/health` check.
- Once deployed, visit `https://<host>/` to complete the one-click GitHub App Manifest registration; GitHub redirects to `/setup/callback`, which converts the manifest code and displays your `GITHUB_APP_ID`, `GITHUB_WEBHOOK_SECRET`, and private key PEM once.
- Add the app icon (`desktop/src-tauri/icons/128x128@2x.png`) and publish a free listing on GitHub Marketplace under **Code Quality** / **Security**.
