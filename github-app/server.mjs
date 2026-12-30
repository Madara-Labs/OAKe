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
import { applyRequirements, fingerprintFile, formatCheckRunReport, parseTrustedKeys, sanitizeMarkdownCell, verifyBundleBuffer } from './verifier.mjs';

const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_BUNDLES_PER_CHECK = 200;
/** How far back older proofs are searched for those of covered files. */
const MAX_BUNDLES_SEARCHED = 1000;
const PARALLEL_VERIFICATIONS = 4;
const MAX_BLOB_BYTES = 4 * 1024 * 1024;
const MAX_COVERED_FILES = 50;
const MAX_COVERED_FILE_BYTES = 20 * 1024 * 1024;
const MAX_COVERED_BYTES = 200 * 1024 * 1024;
const SETTINGS_FILE = '.github/oake.json';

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
		throw Object.assign(
			new Error(`GitHub API ${method} ${endpoint} failed (${res.status}): ${text.slice(0, 200)}`),
			{ status: res.status }
		);
	}
	return res.json();
}

const decodeBase64 = (content) => Buffer.from(String(content || '').replace(/\s+/g, ''), 'base64');

function parseSettings(text) {
	const settings = JSON.parse(text);
	if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
		throw new Error('expected an object');
	}
	const { trusted_keys: keys = [], covered_files: files = [], ...unknown } = settings;
	const [extra] = Object.keys(unknown);
	if (extra !== undefined) throw new Error(`unknown setting "${extra}"`);
	if (!Array.isArray(keys)) throw new Error('trusted_keys must be a list');
	if (!Array.isArray(files) || !files.every((f) => typeof f === 'string' && f !== '')) {
		throw new Error('covered_files must be a list of paths');
	}
	if (files.length > MAX_COVERED_FILES) throw new Error(`covered_files can list ${MAX_COVERED_FILES} files at most`);
	return { trustedKeys: parseTrustedKeys(keys), coveredFiles: files };
}

/**
 * Discovers `.oake/proofs/*.oake.zip` bundles at `headSha`, verifies each offline,
 * and posts a GitHub Check Run (`OAKe Provenance`). Past `maxBundles` only the newest are
 * checked, and up to `maxSearched` more while a covered file still lacks its proof. If any stay
 * unchecked, the check never passes. `.github/oake.json` on the default branch can
 * require trusted keys and covered files.
 */
export async function runProvenanceCheck({
	owner,
	repo,
	headSha,
	installationId,
	getToken,
	apiBaseUrl = 'https://api.github.com',
	fetchImpl = globalThis.fetch,
	caFile = null,
	maxBundles = MAX_BUNDLES_PER_CHECK,
	maxSearched = MAX_BUNDLES_SEARCHED,
	maxCoveredBytes = MAX_COVERED_BYTES
}) {
	const token = await getToken(installationId);
	const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
	const readBlob = async (sha) => {
		const blob = await githubApiRequest({
			apiBaseUrl,
			token,
			endpoint: `${repoPath}/git/blobs/${encodeURIComponent(sha)}`,
			fetchImpl
		});
		return decodeBase64(blob.content);
	};

	// Without a ref GitHub answers from the default branch, so a pull request can't change
	// the rules it is checked by.
	let settings = { trustedKeys: [], coveredFiles: [] };
	let settingsError = '';
	try {
		const file = await githubApiRequest({
			apiBaseUrl,
			token,
			endpoint: `${repoPath}/contents/${SETTINGS_FILE}`,
			fetchImpl
		});
		try {
			settings = parseSettings(decodeBase64(file.content).toString('utf8'));
		} catch (err) {
			settingsError = `Can't read ${SETTINGS_FILE}: ${sanitizeMarkdownCell(err.message, 150)}.`;
		}
	} catch (err) {
		if (err.status !== 404) throw err;
	}

	const tree = await githubApiRequest({
		apiBaseUrl,
		token,
		endpoint: `${repoPath}/git/trees/${encodeURIComponent(headSha)}?recursive=1`,
		fetchImpl
	});
	const nodes = Array.isArray(tree?.tree) ? tree.tree : [];
	const listIncomplete = tree?.truncated === true;

	const folders = new Map();
	const listFolder = (sha) => {
		if (!folders.has(sha)) {
			const endpoint = `${repoPath}/git/trees/${encodeURIComponent(sha)}`;
			folders.set(
				sha,
				githubApiRequest({ apiBaseUrl, token, endpoint, fetchImpl }).then((t) => (Array.isArray(t?.tree) ? t.tree : []))
			);
		}
		return folders.get(sha);
	};
	/** Finds one path, folder by folder if GitHub's full list was cut short. */
	async function findNode(target) {
		const listed = nodes.find((n) => n.path === target);
		if (listed || !listIncomplete) return listed;
		let node = { type: 'tree', sha: headSha };
		for (const name of target.split('/')) {
			if (node?.type !== 'tree') return undefined;
			node = (await listFolder(node.sha)).find((n) => n.path === name);
		}
		return node;
	}
	if (listIncomplete) {
		const proofs = await findNode('.oake/proofs');
		const known = new Set(nodes.map((n) => n.path));
		for (const n of proofs?.type === 'tree' ? await listFolder(proofs.sha) : []) {
			const full = `.oake/proofs/${n.path}`;
			if (!known.has(full)) nodes.push({ ...n, path: full });
		}
	}

	const proofNodes = nodes.filter(
		(node) =>
			node.type === 'blob' &&
			typeof node.path === 'string' &&
			/(^|\/)\.oake\/proofs\/[^/]+\.oake\.zip$/.test(node.path)
	);

	// Proof names start with the time they were made, so the last names are the newest.
	const newestFirst = proofNodes
		.map((node) => ({ node, name: node.path.slice(node.path.lastIndexOf('/') + 1) }))
		.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
		.map(({ node }) => node);

	async function verifyNode(node) {
		if (typeof node.size === 'number' && node.size > MAX_BLOB_BYTES) {
			return {
				bundle: node.path,
				verdict: 'FAILED',
				exit_code: 1,
				reason: `Blob exceeds ${MAX_BLOB_BYTES} byte limit`
			};
		}
		return verifyBundleBuffer(await readBlob(node.sha), { bundleName: node.path, caFile });
	}

	const verified = [];
	let next = 0;
	async function verifyUpTo(end) {
		async function worker() {
			while (next < Math.min(end, newestFirst.length)) {
				const i = next++;
				verified[i] = await verifyNode(newestFirst[i]);
			}
		}
		await Promise.all(Array.from({ length: PARALLEL_VERIFICATIONS }, worker));
	}
	await verifyUpTo(maxBundles);

	// One file at a time, keeping only its fingerprints.
	const coveredFiles = [];
	let coveredBytes = 0;
	for (const file of settings.coveredFiles) {
		const node = await findNode(file);
		let problem = '';
		if (node?.type !== 'blob') problem = 'is missing';
		else if (node.size > MAX_COVERED_FILE_BYTES) problem = 'is too large to check';
		else if (coveredBytes + (node.size ?? 0) > maxCoveredBytes) problem = 'was not checked: the covered files are too large in total';
		if (problem) {
			coveredFiles.push({ path: file, problem });
			continue;
		}
		coveredBytes += node.size ?? 0;
		coveredFiles.push({ path: file, ...(await fingerprintFile(await readBlob(node.sha))) });
	}
	let applied = applyRequirements(verified, { ...settings, coveredFiles });
	const searchEnd = Math.min(maxSearched, newestFirst.length);
	while (next < searchEnd && applied.requirements.uncovered.some((f) => !f.problem)) {
		await verifyUpTo(Math.min(next + 50, searchEnd));
		applied = applyRequirements(verified, { ...settings, coveredFiles });
	}
	const { results, requirements } = applied;

	const report = formatCheckRunReport(results, {
		requirements,
		settingsError,
		headSha,
		unchecked: newestFirst.length - verified.length,
		listIncomplete
	});
	const checkRun = await githubApiRequest({
		apiBaseUrl,
		token,
		method: 'POST',
		endpoint: `${repoPath}/check-runs`,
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
