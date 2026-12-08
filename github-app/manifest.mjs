/**
 * GitHub App Manifest builder & one-click setup HTML page for OAKe.
 * See: https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */

export function buildGitHubAppManifest({
	baseUrl = 'https://oake-app.example.com',
	name = 'OAKe Provenance',
	publicApp = true
} = {}) {
	const cleanBase = String(baseUrl).replace(/\/+$/, '');
	return {
		name,
		url: 'https://github.com/Madara-Labs/OAKe',
		hook_attributes: {
			url: `${cleanBase}/webhooks/github`,
			active: true
		},
		redirect_url: `${cleanBase}/setup/callback`,
		callback_urls: [`${cleanBase}/setup/callback`],
		public: Boolean(publicApp),
		default_permissions: {
			checks: 'write',
			contents: 'read',
			pull_requests: 'read',
			metadata: 'read'
		},
		default_events: ['push', 'pull_request', 'check_suite', 'release']
	};
}

function escapeHtml(str) {
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

export function renderManifestSetupPage({ baseUrl, org } = {}) {
	const manifest = buildGitHubAppManifest({ baseUrl });
	const manifestJson = JSON.stringify(manifest);
	const actionUrl = org
		? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
		: 'https://github.com/settings/apps/new';

	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OAKe GitHub App Setup</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 720px; margin: 3rem auto; padding: 0 1.25rem; color: #1f2328; line-height: 1.5; }
    code, pre { background: #f6f8fa; border-radius: 6px; padding: 0.15rem 0.35rem; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.9rem; }
    pre { padding: 1rem; overflow-x: auto; }
    button { background: #1f883d; color: #fff; border: 0; border-radius: 6px; padding: 0.65rem 1.2rem; font-size: 1rem; font-weight: 600; cursor: pointer; }
    button:hover { background: #1a7f37; }
    .card { border: 1px solid #d0d7de; border-radius: 8px; padding: 1.25rem; margin-top: 1.25rem; }
  </style>
</head>
<body>
  <h1>OAKe Provenance — GitHub App</h1>
  <p>Verifies <code>.oake/proofs/*.oake.zip</code> bundles on pull requests and pushes, posting cryptographic Ed25519 + RFC 3161 timestamp verdicts directly as GitHub Check Runs.</p>
  <div class="card">
    <h2>One-Click GitHub App Registration</h2>
    <p>Register a new OAKe GitHub App using the GitHub App Manifest flow:</p>
    <form method="post" action="${escapeHtml(actionUrl)}">
      <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}">
      <button type="submit">Register OAKe GitHub App on GitHub</button>
    </form>
  </div>
  <div class="card">
    <h2>Manifest Preview</h2>
    <pre>${escapeHtml(JSON.stringify(manifest, null, 2))}</pre>
  </div>
</body>
</html>
`;
}

export function renderManifestCallbackPage({ appId, slug, htmlUrl, webhookSecret, pem } = {}) {
	const envSnippet = [
		`GITHUB_APP_ID=${appId ?? ''}`,
		`GITHUB_WEBHOOK_SECRET=${webhookSecret ?? ''}`,
		`# Save the PEM below to oake-app.private-key.pem (chmod 600) or set GITHUB_PRIVATE_KEY`
	].join('\n');

	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OAKe GitHub App Registered</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 3rem auto; padding: 0 1.25rem; color: #1f2328; line-height: 1.5; }
    code, pre { background: #f6f8fa; border-radius: 6px; padding: 0.15rem 0.35rem; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.85rem; }
    pre { padding: 1rem; overflow-x: auto; }
    .warn { background: #fff8c5; border: 1px solid #d4a72c; border-radius: 8px; padding: 0.9rem 1rem; margin: 1rem 0; }
    .card { border: 1px solid #d0d7de; border-radius: 8px; padding: 1.25rem; margin-top: 1.25rem; }
  </style>
</head>
<body>
  <h1>OAKe GitHub App Created</h1>
  <p>Registered app <strong>${escapeHtml(slug || 'oake-provenance')}</strong> (App ID: <code>${escapeHtml(appId ?? '')}</code>)${htmlUrl ? ` — <a href="${escapeHtml(htmlUrl)}" rel="noopener noreferrer">Open on GitHub</a>` : ''}.</p>
  <div class="warn"><strong>Save these credentials now.</strong> GitHub only sends the webhook secret and private key once during manifest conversion.</div>
  <div class="card">
    <h2>Environment Variables</h2>
    <pre>${escapeHtml(envSnippet)}</pre>
  </div>
  <div class="card">
    <h2>Private Key (PEM)</h2>
    <pre>${escapeHtml(pem || '')}</pre>
  </div>
</body>
</html>
`;
}
