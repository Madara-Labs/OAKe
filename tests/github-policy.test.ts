// What a repository can require of its proofs: whose key signed them, and which files they cover.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runAction } from '../github-app/action-runner.mjs';
import { runProvenanceCheck } from '../github-app/server.mjs';
import { fingerprintFile } from '../github-app/verifier.mjs';
import { createTsa } from './helpers/local-tsa.mjs';
import { startFakeNetwork } from './helpers/test-servers.mjs';
import { getOakeBin } from './helpers/oake-bin.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-policy-'));
const ws = path.join(root, 'repo');
const OTHER_KEY = `ed25519:${'ab'.repeat(32)}`;
let net: Awaited<ReturnType<typeof startFakeNetwork>>;
let caFile: string;
let key: string;

before(async () => {
	const tsa = createTsa(path.join(root, 'tsa'));
	caFile = tsa.rootFile;
	net = await startFakeNetwork(tsa.dir);
	fs.mkdirSync(ws);
	fs.writeFileSync(path.join(ws, 'paper.tex'), 'first  \n');
	fs.writeFileSync(path.join(ws, 'notes.md'), 'notes  \n');
	fs.writeFileSync(path.join(ws, 'unproven.txt'), 'x');
	const env = {
		...process.env,
		OAKE_HOME: path.join(root, 'home'),
		OAKE_TEST_TSA_URL: net.tsaUrl,
		OAKE_TEST_OTS_URL: net.otsUrl,
		OAKE_TEST_TSA_ROOTS: caFile
	};
	const oake = (...args: string[]) => {
		const r = spawnSync(getOakeBin(), args, { cwd: ws, env, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
	};
	oake('capture', 'paper.tex');
	oake('capture', 'notes.md', '--canon', 'text-normalized/v1');
	key = JSON.parse(fs.readFileSync(path.join(root, 'home', 'id_ed25519.json'), 'utf8')).pubkey;
});
after(async () => {
	await net.close();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('GitHub Action requirements', () => {
	const run = (options = {}) => runAction({ mode: 'verify', cwd: ws, caFile, ...options });

	it('says whose key signed, and that nobody checked it, when nothing is required', () => {
		const res = run();
		assert.equal(res.exitCode, 0);
		assert.equal(res.verdict, 'VERIFIED');
		assert.match(res.report.output.summary, new RegExp(key.slice(8, 24)));
		assert.match(res.report.output.summary, /anyone's key/);
	});

	it('passes proofs by a trusted key and fails the rest', () => {
		assert.equal(run({ trustedKeys: `${OTHER_KEY}\n${key}` }).exitCode, 0);
		const refused = run({ trustedKeys: OTHER_KEY });
		assert.equal(refused.exitCode, 1);
		assert.equal(refused.verdict, 'FAILED');
		assert.match(refused.report.output.summary, /not a trusted key/);
	});

	it('refuses a trusted key it cannot read', () => {
		assert.throws(() => run({ trustedKeys: 'ed25519:abc' }), /trusted key/i);
	});

	it('requires a proof of the current content of each covered file', () => {
		assert.equal(run({ coveredFiles: 'paper.tex\nnotes.md' }).exitCode, 0);
		for (const file of ['unproven.txt', 'missing.txt']) {
			const res = run({ coveredFiles: `paper.tex\n${file}` });
			assert.equal(res.exitCode, 1, file);
			assert.match(res.report.output.summary, new RegExp(file));
		}
		fs.writeFileSync(path.join(ws, 'paper.tex'), 'changed');
		assert.equal(run({ coveredFiles: 'paper.tex' }).exitCode, 1);
		fs.writeFileSync(path.join(ws, 'paper.tex'), 'first  \n');
	});

	it('does not count a proof by an untrusted key as cover', () => {
		const res = run({ coveredFiles: 'paper.tex', trustedKeys: OTHER_KEY });
		assert.match(res.report.output.title, /paper|covered/i);
	});

	it('fails when the given path holds no proofs', () => {
		fs.mkdirSync(path.join(ws, 'empty'), { recursive: true });
		for (const targetPath of ['.oake/prooofs', 'empty', 'paper.tex']) {
			assert.throws(() => run({ targetPath }), /No proof/i, targetPath);
		}
		assert.equal(run({ targetPath: '.oake' }).exitCode, 0);
		assert.equal(runAction({ mode: 'verify', cwd: path.join(ws, 'empty') }).verdict, 'NONE');
	});
});

describe('GitHub App requirements', () => {
	let blobReads = 0;
	/** `settings` is `.github/oake.json` on the default branch; undefined means there is none. */
	async function check(settings?: string, headFiles: Record<string, string> = {}, { hideFromList = false, size = 0, ...options }: any = {}) {
		const proofs = path.join(ws, '.oake', 'proofs');
		const blobs = new Map<string, Buffer>();
		const tree: any[] = [];
		const add = (name: string, bytes: Buffer) => {
			const sha = `sha${blobs.size}`;
			blobs.set(sha, bytes);
			tree.push({ path: name, type: 'blob', sha, size: size || bytes.length });
		};
		for (const f of fs.readdirSync(proofs)) add(`.oake/proofs/${f}`, fs.readFileSync(path.join(proofs, f)));
		const files = { 'paper.tex': 'first  \n', 'notes.md': 'notes  \n', ...headFiles };
		for (const [name, text] of Object.entries(files)) add(name, Buffer.from(text));
		const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
		const { report } = await runProvenanceCheck({
			owner: 'alice',
			repo: 'paper',
			headSha: 'a'.repeat(40),
			installationId: 1,
			getToken: async () => 'token',
			caFile,
			...options,
			fetchImpl: async (url: string) => {
				if (url.includes('/git/trees/')) {
					if (!hideFromList) return json({ tree });
					// GitHub cut the full list short. One folder at a time still works.
					if (url.includes('recursive')) return json({ tree: [], truncated: true });
					const dir = decodeURIComponent(url.split('/').pop()!).replace(/^a{40}$/, '');
					const inside = tree.filter((n) => n.path.startsWith(dir)).map((n) => ({ ...n, path: n.path.slice(dir.length) }));
					const folders = new Set(inside.filter((n) => n.path.includes('/')).map((n) => n.path.split('/')[0]));
					return json({
						tree: [
							...inside.filter((n) => !n.path.includes('/')),
							...[...folders].map((f) => ({ path: f, type: 'tree', sha: `${dir}${f}/` }))
						]
					});
				}
				if (url.includes('/git/blobs/')) blobReads++;
				if (url.includes('/git/blobs/')) return json({ content: blobs.get(url.split('/').pop()!)!.toString('base64') });
				if (url.includes('/contents/')) {
					// Asking for the pull request's own version would let it choose its own rules.
					assert.ok(url.endsWith('/contents/.github/oake.json'), url);
					return settings === undefined
						? json({ message: 'Not Found' }, 404)
						: json({ encoding: 'base64', content: Buffer.from(settings).toString('base64') });
				}
				return json({ id: 1 });
			}
		});
		return report;
	}

	it('passes without settings and says nobody checked the key', async () => {
		const report = await check();
		assert.equal(report.conclusion, 'success');
		assert.match(report.output.summary, /anyone's key/);
	});

	it('enforces trusted keys', async () => {
		assert.equal((await check(JSON.stringify({ trusted_keys: [key] }))).conclusion, 'success');
		assert.equal((await check(JSON.stringify({ trusted_keys: [OTHER_KEY] }))).conclusion, 'failure');
	});

	it('enforces covered files', async () => {
		const settings = JSON.stringify({ covered_files: ['paper.tex', 'notes.md'] });
		assert.equal((await check(settings)).conclusion, 'success');
		const changed = await check(settings, { 'paper.tex': 'changed' });
		assert.equal(changed.conclusion, 'failure');
		assert.match(changed.output.summary, /paper\.tex/);
	});

	it('finds the proof of a covered file among older proofs', async () => {
		const settings = JSON.stringify({ covered_files: ['paper.tex'] });
		const found = await check(settings, {}, { maxBundles: 1 });
		assert.equal(found.conclusion, 'success', found.output.title);
		const gaveUp = await check(settings, { 'paper.tex': 'unproven' }, { maxBundles: 1, maxSearched: 1 });
		assert.equal(gaveUp.conclusion, 'failure');
		assert.match(gaveUp.output.summary, /newest proofs/);
	});

	it('looks up covered files and proofs that GitHub left out of its list', async () => {
		const at = (files: string[]) =>
			check(JSON.stringify({ covered_files: files }), { 'src/deep/a.tex': 'first  \n' }, { hideFromList: true });
		const report = await at(['paper.tex', 'src/deep/a.tex']);
		assert.equal(report.conclusion, 'neutral', report.output.title);
		assert.match(report.output.summary, /2 of 2 match/);
		const missing = await at(['src/none.tex']);
		assert.equal(missing.conclusion, 'failure');
		assert.match(missing.output.summary, /missing/);
	});

	it('accepts a raw proof of a file kept in Git LFS, and says when it has none', async () => {
		const pointer = (text: string) =>
			`version https://git-lfs.github.com/spec/v1\noid sha256:${crypto.createHash('sha256').update(text).digest('hex')}\nsize ${text.length}\n`;
		const settings = JSON.stringify({ covered_files: ['paper.tex'] });
		assert.equal((await check(settings, { 'paper.tex': pointer('first  \n') })).conclusion, 'success');
		const other = await check(settings, { 'paper.tex': pointer('notes  \n') });
		assert.equal(other.conclusion, 'failure');
		assert.match(other.output.summary, /Git LFS/);
	});

	it('does not count a file that only starts like a Git LFS pointer', async () => {
		const oid = crypto.createHash('sha256').update('first  \n').digest('hex');
		const disguised = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 8\nanything else\n`;
		const report = await check(JSON.stringify({ covered_files: ['paper.tex'] }), { 'paper.tex': disguised });
		assert.equal(report.conclusion, 'failure');
	});

	it('stops downloading covered files at a total size', async () => {
		const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.bin`, `${i}`]));
		blobReads = 0;
		// Proofs count as big too here, but under their own limit.
		const report = await check(JSON.stringify({ covered_files: Object.keys(files) }), files, { size: 3.9 * 1024 * 1024, maxCoveredBytes: 40 * 1024 * 1024 });
		assert.equal(blobReads, 2 + 10);
		assert.match(report.output.summary, /total/);
	});

	// The stand-in for OAKe is a shell script.
	it('answers other requests while it fingerprints a file, and only the formats OAKe has', { skip: process.platform === 'win32' }, async () => {
		const log = path.join(root, 'hash.log');
		const cliPath = path.join(root, 'slow-oake');
		fs.writeFileSync(cliPath, `#!/bin/sh\necho "$4" >> "${log}"\nsleep 0.3\necho "sha256:$4"\n`, { mode: 0o755 });
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		const { prints } = await fingerprintFile(Buffer.from('x'), { cliPath });
		clearInterval(timer);
		assert.ok(ticks > 5, `${ticks}`);
		assert.equal(prints.length, 3);
		assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').sort(), ['ipynb-cells/v1', 'text-normalized/v1']);
	});

	it('fails when the settings cannot be read', async () => {
		for (const bad of ['{', '[]', '{"trusted_keys":"x"}', '{"trusted_keys":["x"]}', '{"trusted_key":[]}']) {
			const report = await check(bad);
			assert.equal(report.conclusion, 'failure', bad);
			assert.match(report.output.title, /oake\.json/);
		}
	});
});
