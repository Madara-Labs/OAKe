import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createAppJwt, verifyWebhookSignature } from '../github-app/auth.mjs';
import { buildGitHubAppManifest, renderManifestSetupPage } from '../github-app/manifest.mjs';
import { createAppHandler, runProvenanceCheck } from '../github-app/server.mjs';
import { formatCheckRunReport, verifyBundleBuffer } from '../github-app/verifier.mjs';
import { runAction } from '../github-app/action-runner.mjs';
import { getOakeBin } from './helpers/oake-bin.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function captureOfflineFixture(): { workDir: string; filePath: string; bundlePath: string; bundleBuf: Buffer } {
	const workDir = makeTempDir('oake-gh-work-');
	const oakeHome = makeTempDir('oake-gh-home-');
	const filePath = path.join(workDir, 'paper.tex');
	fs.writeFileSync(filePath, '\\documentclass{article}\nHello OAKe\n', 'utf8');

	const env = { ...process.env, OAKE_HOME: oakeHome };
	execFileSync(getOakeBin(), ['init'], { cwd: workDir, env, encoding: 'utf8' });
	execFileSync(getOakeBin(), ['capture', filePath, '--offline', '--dir', workDir], {
		cwd: workDir,
		env,
		encoding: 'utf8'
	});

	const proofsDir = path.join(workDir, '.oake', 'proofs');
	const files = fs.readdirSync(proofsDir).filter((f) => f.endsWith('.oake.zip'));
	assert.equal(files.length, 1);
	const bundlePath = path.join(proofsDir, files[0]);
	return { workDir, filePath, bundlePath, bundleBuf: fs.readFileSync(bundlePath) };
}

after(() => {
	for (const d of tempDirs) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe('oake verify --json', () => {
	it('returns structured JSON with INCOMPLETE (exit 2) for offline proof and FAILED (exit 1) for file mismatch', () => {
		const { workDir, filePath, bundlePath } = captureOfflineFixture();

		const okProc = spawnSync(
			getOakeBin(),
			['verify', bundlePath, '--file', filePath, '--offline', '--json'],
			{ encoding: 'utf8' }
		);
		assert.equal(okProc.status, 2);
		const okJson = JSON.parse(okProc.stdout);
		assert.equal(okJson.verdict, 'INCOMPLETE');
		assert.equal(okJson.exit_code, 2);
		assert.equal(okJson.signature.signed, true);
		assert.equal(okJson.signature.valid, true);
		assert.equal(okJson.file_match, true);
		assert.equal(okJson.key_binding, true);
		assert.equal(okJson.chain_order, true);

		const wrongFile = path.join(workDir, 'tampered.tex');
		fs.writeFileSync(wrongFile, 'different content\n', 'utf8');
		const badProc = spawnSync(
			getOakeBin(),
			['verify', bundlePath, '--file', wrongFile, '--offline', '--json'],
			{ encoding: 'utf8' }
		);
		assert.equal(badProc.status, 1);
		const badJson = JSON.parse(badProc.stdout);
		assert.equal(badJson.verdict, 'FAILED');
		assert.equal(badJson.file_match, false);
	});
});

describe('OAKe GitHub App auth & manifest', () => {
	it('verifies valid HMAC-SHA256 webhook signatures and rejects tampered payloads', () => {
		const secret = 'test-webhook-secret-123';
		const payload = Buffer.from(JSON.stringify({ zen: 'Keep it local-first.' }), 'utf8');
		const sig = `sha256=${crypto.createHmac('sha256', secret).update(payload).digest('hex')}`;

		assert.equal(verifyWebhookSignature(payload, sig, secret), true);
		assert.equal(verifyWebhookSignature(Buffer.from('tampered'), sig, secret), false);
		assert.equal(verifyWebhookSignature(payload, sig, 'wrong-secret'), false);
		assert.equal(verifyWebhookSignature(payload, 'sha256=not-hex', secret), false);
		assert.equal(verifyWebhookSignature(payload, undefined, secret), false);
	});

	it('mints a valid RS256 GitHub App JWT verifiable with the matching public key', () => {
		const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
		const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
		const jwt = createAppJwt({ appId: '424242', privateKeyPem, nowSec: 1_700_000_000 });

		const parts = jwt.split('.');
		assert.equal(parts.length, 3);
		const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
		const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
		assert.equal(header.alg, 'RS256');
		assert.equal(claims.iss, '424242');
		assert.equal(claims.iat, 1_699_999_940);
		assert.equal(claims.exp, 1_700_000_540);

		const sigOk = crypto.verify(
			'RSA-SHA256',
			Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
			publicKey,
			Buffer.from(parts[2], 'base64url')
		);
		assert.equal(sigOk, true);
	});

	it('builds a valid GitHub App manifest and escapes setup page inputs', () => {
		const manifest = buildGitHubAppManifest({ baseUrl: 'https://oake.madara.dev/' });
		assert.equal(manifest.hook_attributes.url, 'https://oake.madara.dev/webhooks/github');
		assert.equal(manifest.default_permissions.checks, 'write');
		assert.equal(manifest.default_permissions.contents, 'read');
		assert.ok(manifest.default_events.includes('pull_request'));
		assert.ok(manifest.default_events.includes('push'));

		const html = renderManifestSetupPage({ baseUrl: 'https://oake.madara.dev', org: 'Madara-Labs' });
		assert.match(html, /organizations\/Madara-Labs\/settings\/apps\/new/);
		assert.match(html, /Register OAKe GitHub App/);
	});
});

describe('OAKe GitHub App check run formatter & webhook server', () => {
	it('maps verdicts to Check Run conclusions and sanitizes untrusted bundle strings', () => {
		const verified = formatCheckRunReport([
			{
				bundle: '.oake/proofs/a.oake.zip',
				verdict: 'VERIFIED',
				signature: { signed: true, valid: true },
				chain_order: true,
				rfc3161: { verified_count: 2, total_tokens: 2, timestamps: [{ time: '2026-12-02T10:00:00Z' }] }
			}
		]);
		assert.equal(verified.conclusion, 'success');

		const spoofAttempt = formatCheckRunReport([
			{
				bundle: 'evil.oake.zip\n| **VERIFIED** | <script>alert(1)</script>',
				verdict: 'FAILED',
				signature: { signed: true, valid: false },
				rfc3161: { verified_count: 0, total_tokens: 0, timestamps: [] }
			}
		]);
		assert.equal(spoofAttempt.conclusion, 'failure');
		assert.ok(!spoofAttempt.output.summary.includes('<script>'));
		assert.ok(!spoofAttempt.output.summary.includes('evil.oake.zip\n'));
	});

	it('handles /health, /manifest.json, signed ping, and signed pull_request check-run posting', async () => {
		const { bundleBuf } = captureOfflineFixture();
		const webhookSecret = 'super-secret-hook';
		const postedCheckRuns: Array<{ url: string; body: Record<string, unknown> }> = [];

		const mockFetch = async (url: string, init?: { method?: string; body?: string }) => {
			if (url.includes('/git/trees/')) {
				return new Response(
					JSON.stringify({
						tree: [{ path: '.oake/proofs/test.oake.zip', type: 'blob', sha: 'blobsha123', size: bundleBuf.length }]
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (url.includes('/git/blobs/blobsha123')) {
				return new Response(
					JSON.stringify({ encoding: 'base64', content: bundleBuf.toString('base64') }),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (url.endsWith('/check-runs') && init?.method === 'POST') {
				const parsed = JSON.parse(String(init.body));
				postedCheckRuns.push({ url, body: parsed });
				return new Response(JSON.stringify({ id: 99, status: 'completed' }), {
					status: 201,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			if (url.endsWith('/app-manifests/valid_code_12345/conversions') && init?.method === 'POST') {
				return new Response(
					JSON.stringify({
						id: 98765,
						slug: 'oake-provenance-test',
						html_url: 'https://github.com/apps/oake-provenance-test',
						webhook_secret: 'whsec_generated_once',
						pem: '-----BEGIN RSA PRIVATE KEY-----\nTESTKEY\n-----END RSA PRIVATE KEY-----'
					}),
					{ status: 201, headers: { 'Content-Type': 'application/json' } }
				);
			}
			return new Response('not found', { status: 404 });
		};

		const handler = createAppHandler({
			webhookSecret,
			baseUrl: 'https://oake.example.test',
			getToken: async () => 'ghs_mock_token',
			fetchImpl: mockFetch
		});

		const server = http.createServer(handler);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const addr = server.address() as { port: number };
		const base = `http://127.0.0.1:${addr.port}`;

		try {
			const health = await fetch(`${base}/health`);
			assert.equal(health.status, 200);
			assert.equal((await health.json()).service, 'oake-github-app');

			const badCallback = await fetch(`${base}/setup/callback?code=bad`);
			assert.equal(badCallback.status, 400);

			const okCallback = await fetch(`${base}/setup/callback?code=valid_code_12345`);
			assert.equal(okCallback.status, 200);
			assert.equal(okCallback.headers.get('cache-control'), 'no-store');
			const cbHtml = await okCallback.text();
			assert.match(cbHtml, /GITHUB_APP_ID=98765/);
			assert.match(cbHtml, /whsec_generated_once/);
			assert.match(cbHtml, /BEGIN RSA PRIVATE KEY/);

			const badHook = await fetch(`${base}/webhooks/github`, {
				method: 'POST',
				headers: { 'x-github-event': 'ping', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
				body: '{}'
			});
			assert.equal(badHook.status, 401);

			const pingBody = JSON.stringify({ hook_id: 7 });
			const pingSig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(pingBody).digest('hex')}`;
			const pingRes = await fetch(`${base}/webhooks/github`, {
				method: 'POST',
				headers: { 'x-github-event': 'ping', 'x-hub-signature-256': pingSig },
				body: pingBody
			});
			assert.equal(pingRes.status, 200);
			assert.equal((await pingRes.json()).event, 'ping');

			const prBody = JSON.stringify({
				action: 'opened',
				installation: { id: 101 },
				repository: { name: 'paper', owner: { login: 'alice' } },
				pull_request: { head: { sha: 'a'.repeat(40) } }
			});
			const prSig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(prBody).digest('hex')}`;
			const prRes = await fetch(`${base}/webhooks/github`, {
				method: 'POST',
				headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': prSig },
				body: prBody
			});
			assert.equal(prRes.status, 200);
			const prJson = await prRes.json();
			assert.equal(prJson.conclusion, 'neutral');
			assert.equal(prJson.counts.incomplete, 1);
			assert.equal(postedCheckRuns.length, 1);
			assert.equal(postedCheckRuns[0].body.name, 'OAKe Provenance');
			assert.equal(postedCheckRuns[0].body.conclusion, 'neutral');
		} finally {
			server.close();
		}
	});
});

describe('OAKe GitHub App with many proofs', () => {
	const intact = fs.readFileSync(path.resolve('tests/fixtures/sample.oake.zip'));

	/** Runs the check on a repository holding `names`; those in `broken` hold damaged bytes. */
	async function check(names: string[], { broken = [] as string[], treeTruncated = false, ...options } = {}) {
		const posted: Array<Record<string, any>> = [];
		const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
		const { report } = await runProvenanceCheck({
			owner: 'alice',
			repo: 'paper',
			headSha: 'a'.repeat(40),
			installationId: 1,
			getToken: async () => 'token',
			fetchImpl: async (url: string, init?: { body?: string }) => {
				if (url.includes('/git/trees/')) {
					return json({
						truncated: treeTruncated,
						tree: names.map((n) => ({ path: `.oake/proofs/${n}.oake.zip`, type: 'blob', sha: n, size: 1000 }))
					});
				}
				if (url.includes('/git/blobs/')) {
					const bytes = broken.includes(url.split('/').pop()!) ? Buffer.from('damaged') : intact;
					return json({ encoding: 'base64', content: bytes.toString('base64') });
				}
				if (url.includes('/contents/')) return new Response('{}', { status: 404 });
				posted.push(JSON.parse(String(init?.body)));
				return json({ id: 1 });
			},
			...options
		});
		assert.equal(posted.length, 1);
		assert.equal(posted[0].conclusion, report.conclusion);
		return { report, posted: posted[0] };
	}
	const names = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i).padStart(4, '0')}`);

	it('fails when the 26th proof is broken', async () => {
		const { report, posted } = await check(names(26), { broken: ['p0025'] });
		assert.equal(report.conclusion, 'failure');
		assert.deepEqual(report.counts, { verified: 25, incomplete: 0, failed: 1 });
		assert.match(posted.output.summary, /p0025/);
	});

	it('passes when all 26 proofs are intact', async () => {
		const { report } = await check(names(26));
		assert.equal(report.conclusion, 'success');
		assert.equal(report.counts.verified, 26);
	});

	it('never passes when proofs were left unchecked, and checks the newest ones', async () => {
		const { report, posted } = await check(names(5), { maxBundles: 3 });
		assert.equal(report.conclusion, 'neutral');
		assert.equal(posted.output.title, 'Not every proof was checked: 3 verified, 0 incomplete, 2 unchecked');
		assert.doesNotMatch(posted.output.summary, /p0001/);
		assert.match(posted.output.summary, /p0004/);
	});

	it('fails, not neutral, when trusted keys are required and proofs were left unchecked', () => {
		const requirements = { trustedKeys: 1, coveredFiles: 0, uncovered: [] };
		for (const options of [{ unchecked: 1 }, { listIncomplete: true }]) {
			assert.equal(formatCheckRunReport([], { ...options, requirements }).conclusion, 'failure');
		}
	});

	it('never passes when GitHub cut the file list short', async () => {
		for (const listed of [names(2), []]) {
			const { report, posted } = await check(listed, { treeTruncated: true });
			assert.equal(report.conclusion, 'neutral');
			assert.match(posted.output.title, /^Not every proof was checked/);
			assert.doesNotMatch(posted.output.summary, /No `.oake/);
		}
	});

	it('lists failures first and stays within the size GitHub accepts', () => {
		const result = (i: number, verdict: string) => ({
			bundle: `${'folder/'.repeat(20)}${i}.oake.zip`,
			verdict,
			signature: { signed: true, valid: true },
			chain_order: true,
			rfc3161: { verified_count: 2, total_tokens: 2, timestamps: [{ time: 'T'.repeat(60) }] }
		});
		const many = Array.from({ length: 1000 }, (_, i) => result(i, i === 999 ? 'FAILED' : 'VERIFIED'));
		const { conclusion, output } = formatCheckRunReport(many);
		assert.equal(conclusion, 'failure');
		assert.ok(output.summary.length < 65_535, `summary has ${output.summary.length} characters`);
		const firstRow = output.summary.split('\n').find((line) => line.startsWith('| `'));
		assert.match(firstRow!, /\*\*FAILED\*\*/);
		assert.match(output.summary, /800 more/);
	});
});

describe('OAKe GitHub Action', () => {
	it('action.yml is valid YAML and action-runner verifies local .oake/proofs bundles', async () => {
		const actionYaml = fs.readFileSync(path.resolve('action.yml'), 'utf8');
		assert.match(actionYaml, /^name:\s*"OAKe Provenance"/m);
		assert.match(actionYaml, /using:\s*"composite"/);
		assert.match(actionYaml, /github-app\/action-runner\.mjs/);
		assert.ok(!actionYaml.includes('\t'), 'action.yml must not contain tabs');

		const { workDir, bundleBuf } = captureOfflineFixture();
		const verified = await verifyBundleBuffer(bundleBuf, { bundleName: 'fixture.oake.zip' });
		assert.equal(verified.verdict, 'INCOMPLETE');

		const permissive = runAction({ mode: 'verify', cwd: workDir, failOnIncomplete: false });
		assert.equal(permissive.exitCode, 0);
		assert.equal(permissive.verdict, 'INCOMPLETE');

		const strict = runAction({ mode: 'verify', cwd: workDir, failOnIncomplete: true });
		assert.equal(strict.exitCode, 2);
		assert.equal(strict.verdict, 'INCOMPLETE');
	});
});
