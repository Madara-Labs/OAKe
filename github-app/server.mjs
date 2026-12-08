#!/usr/bin/env node
/**
 * OAKe GitHub App Webhook Server (zero external dependencies, Node.js >= 22).
 *
 * Environment variables:
 *   PORT                    Listening port (default: 3000)
 *   GITHUB_APP_ID           Numeric GitHub App ID
 *   GITHUB_PRIVATE_KEY      PEM private key (or GITHUB_PRIVATE_KEY_PATH)
 *   GITHUB_WEBHOOK_SECRET   Webhook HMAC-SHA256 secret
 *   OAKE_APP_BASE_URL       Public base URL for manifest generation (optional)
 *   GITHUB_API_URL          GitHub API base URL (default: https://api.github.com)
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInstallationTokenProvider, verifyWebhookSignature } from './auth.mjs';
import { buildGitHubAppManifest, renderManifestCallbackPage, renderManifestSetupPage } from './manifest.mjs';
import { formatCheckRunReport, verifyBundleBuffer } from './verifier.mjs';

const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_BUNDLES_PER_CHECK = 25;
const MAX_BLOB_BYTES = 4 * 1024 * 1024;

function readRequestBody(req, limitBytes) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		req.on('data', (chunk) => {
			total += chunk.length;
			if (total > limitBytes) {
				req.destroy();
				reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

function sendJson(res, statusCode, body) {
	const json = JSON.stringify(body);
	res.writeHead(statusCode, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(json),
		'X-Content-Type-Options': 'nosniff'
	});
	res.end(json);
}

/**
 * Extracts `{ owner, repo, headSha, installationId }` from supported GitHub webhook payloads.
 */
export function extractCheckTarget(eventName, payload) {
	const installationId = payload?.installation?.id;
	const owner = payload?.repository?.owner?.login;
	const repo = payload?.repository?.name;
	if (!installationId || !owner || !repo) return null;

	if (eventName === 'pull_request') {
		const action = payload.action;
		if (!['opened', 'synchronize', 'reopened'].includes(action)) return null;
		const headSha = payload?.pull_request?.head?.sha;
		return headSha ? { owner, repo, headSha, installationId } : null;
	}

	if (eventName === 'push') {
		if (payload.deleted) return null;
		const headSha = payload?.after;
		if (!headSha || /^0+$/.test(headSha)) return null;
		return { owner, repo, headSha, installationId };
	}

	if (eventName === 'check_suite') {
		if (!['requested', 'rerequested'].includes(payload.action)) return null;
		const headSha = payload?.check_suite?.head_sha;
		return headSha ? { owner, repo, headSha, installationId } : null;
	}

	return null;
}

async function githubApiRequest({ apiBaseUrl, token, method = 'GET', endpoint, body, fetchImpl }) {
	const url = `${apiBaseUrl.replace(/\/+$/, '')}${endpoint}`;
	const headers = {
		Accept: 'application/vnd.github+json',
		Authorization: `Bearer ${token}`,
		'User-Agent': 'OAKe-GitHub-App/0.1',
		'X-GitHub-Api-Version': '2022-11-28'
	};
	const init = { method, headers };
	if (body !== undefined) {
		headers['Content-Type'] = 'application/json';
		init.body = JSON.stringify(body);
	}
	const res = await fetchImpl(url, init);
	if (!res.ok) {
		const text = await res.text().catch(() => '');
		throw new Error(`GitHub API ${method} ${endpoint} failed (${res.status}): ${text.slice(0, 200)}`);
	}
	return res.json();
}

/**
 * Discovers `.oake/proofs/*.oake.zip` bundles at `headSha`, verifies each offline,
 * and posts a GitHub Check Run (`OAKe Provenance`).
 */
export async function runProvenanceCheck({
	owner,
	repo,
	headSha,
	installationId,
	getToken,
	apiBaseUrl = 'https://api.github.com',
	fetchImpl = globalThis.fetch,
	caFile = null
}) {
	const token = await getToken(installationId);

	const tree = await githubApiRequest({
		apiBaseUrl,
		token,
		endpoint: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(headSha)}?recursive=1`,
		fetchImpl
	});

	const proofNodes = (Array.isArray(tree?.tree) ? tree.tree : []).filter(
		(node) =>
			node.type === 'blob' &&
			typeof node.path === 'string' &&
			/(^|\/)\.oake\/proofs\/[^/]+\.oake\.zip$/.test(node.path)
	);

	const truncated = proofNodes.length > MAX_BUNDLES_PER_CHECK;
	const selected = proofNodes.slice(0, MAX_BUNDLES_PER_CHECK);

	const results = [];
	for (const node of selected) {
		if (typeof node.size === 'number' && node.size > MAX_BLOB_BYTES) {
			results.push({
				bundle: node.path,
				verdict: 'FAILED',
				exit_code: 1,
				reason: `Blob exceeds ${MAX_BLOB_BYTES} byte limit`
			});
			continue;
		}
		const blob = await githubApiRequest({
			apiBaseUrl,
			token,
			endpoint: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(node.sha)}`,
			fetchImpl
		});
		const zipBuffer = Buffer.from(String(blob.content || '').replace(/\s+/g, ''), 'base64');
		const result = verifyBundleBuffer(zipBuffer, { bundleName: node.path, caFile });
		results.push(result);
	}

	const report = formatCheckRunReport(results, { headSha, truncated });
	const checkRun = await githubApiRequest({
		apiBaseUrl,
		token,
		method: 'POST',
		endpoint: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs`,
		body: {
			name: report.name,
			head_sha: headSha,
			status: 'completed',
			conclusion: report.conclusion,
			output: report.output
		},
		fetchImpl
	});

	return { report, checkRun };
}

/**
 * Creates the HTTP request handler for the OAKe GitHub App.
 */
export function createAppHandler(config = {}) {
	const {
		appId = process.env.GITHUB_APP_ID,
		privateKeyPem = process.env.GITHUB_PRIVATE_KEY ||
			(process.env.GITHUB_PRIVATE_KEY_PATH ? fs.readFileSync(process.env.GITHUB_PRIVATE_KEY_PATH, 'utf8') : ''),
		webhookSecret = process.env.GITHUB_WEBHOOK_SECRET || '',
		baseUrl = process.env.OAKE_APP_BASE_URL || 'http://localhost:3000',
		apiBaseUrl = process.env.GITHUB_API_URL || 'https://api.github.com',
		fetchImpl = globalThis.fetch,
		caFile = null,
		getToken: customGetToken = null
	} = config;

	const getToken =
		customGetToken ||
		createInstallationTokenProvider({ appId, privateKeyPem, apiBaseUrl, fetchImpl });

	return async function handleRequest(req, res) {
		const url = new URL(req.url || '/', 'http://localhost');

		if (req.method === 'GET' && url.pathname === '/health') {
			return sendJson(res, 200, { ok: true, service: 'oake-github-app', version: '0.1.0' });
		}

		if (req.method === 'GET' && url.pathname === '/manifest.json') {
			return sendJson(res, 200, buildGitHubAppManifest({ baseUrl }));
		}

		if (req.method === 'GET' && url.pathname === '/') {
			const html = renderManifestSetupPage({
				baseUrl,
				org: url.searchParams.get('org') || undefined
			});
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com",
				'X-Content-Type-Options': 'nosniff'
			});
			res.end(html);
			return;
		}

		if (req.method === 'GET' && url.pathname === '/setup/callback') {
			const code = url.searchParams.get('code') || '';
			if (!/^[A-Za-z0-9_-]{8,128}$/.test(code)) {
				return sendJson(res, 400, { error: 'Missing or invalid GitHub App manifest code' });
			}
			try {
				const convRes = await fetchImpl(
					`${apiBaseUrl.replace(/\/+$/, '')}/app-manifests/${encodeURIComponent(code)}/conversions`,
					{
						method: 'POST',
						headers: {
							Accept: 'application/vnd.github+json',
							'User-Agent': 'OAKe-GitHub-App/0.1',
							'X-GitHub-Api-Version': '2022-11-28'
						}
					}
				);
				if (!convRes.ok) {
					const text = await convRes.text().catch(() => '');
					return sendJson(res, 502, {
						error: `GitHub manifest conversion failed (${convRes.status}): ${text.slice(0, 200)}`
					});
				}
				const created = await convRes.json();
				const html = renderManifestCallbackPage({
					appId: created.id,
					slug: created.slug,
					htmlUrl: typeof created.html_url === 'string' && /^https:\/\/github\.com\//.test(created.html_url) ? created.html_url : '',
					webhookSecret: created.webhook_secret,
					pem: created.pem
				});
				res.writeHead(200, {
					'Content-Type': 'text/html; charset=utf-8',
					'Cache-Control': 'no-store',
					'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
					'X-Content-Type-Options': 'nosniff'
				});
				res.end(html);
				return;
			} catch (err) {
				return sendJson(res, 500, {
					error: err instanceof Error ? err.message : 'Manifest conversion failed'
				});
			}
		}

		if (req.method === 'POST' && url.pathname === '/webhooks/github') {
			let rawBody;
			try {
				rawBody = await readRequestBody(req, MAX_WEBHOOK_BYTES);
			} catch (err) {
				return sendJson(res, err.statusCode || 400, { error: err.message });
			}

			const sig = req.headers['x-hub-signature-256'];
			if (!verifyWebhookSignature(rawBody, sig, webhookSecret)) {
				return sendJson(res, 401, { error: 'Invalid webhook signature' });
			}

			const eventName = String(req.headers['x-github-event'] || '');
			let payload;
			try {
				payload = JSON.parse(rawBody.toString('utf8'));
			} catch {
				return sendJson(res, 400, { error: 'Invalid JSON payload' });
			}

			if (eventName === 'ping') {
				return sendJson(res, 200, { ok: true, event: 'ping', hook_id: payload.hook_id ?? null });
			}

			if (eventName === 'installation') {
				return sendJson(res, 200, {
					ok: true,
					event: 'installation',
					action: payload.action ?? null
				});
			}

			const target = extractCheckTarget(eventName, payload);
			if (!target) {
				return sendJson(res, 202, { ok: true, event: eventName, ignored: true });
			}

			try {
				const { report } = await runProvenanceCheck({
					...target,
					getToken,
					apiBaseUrl,
					fetchImpl,
					caFile
				});
				return sendJson(res, 200, {
					ok: true,
					event: eventName,
					conclusion: report.conclusion,
					counts: report.counts
				});
			} catch (err) {
				return sendJson(res, 500, {
					error: err instanceof Error ? err.message : 'Check run failed'
				});
			}
		}

		return sendJson(res, 404, { error: 'Not found' });
	};
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const port = Number(process.env.PORT || 3000);
	const server = http.createServer(createAppHandler());
	server.listen(port, () => {
		console.log(`OAKe GitHub App listening on http://localhost:${port}`);
		console.log(`  Setup / Manifest : http://localhost:${port}/`);
		console.log(`  Webhook endpoint : http://localhost:${port}/webhooks/github`);
		console.log(`  Health check     : http://localhost:${port}/health`);
	});
}
