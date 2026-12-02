import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTsa } from './helpers/local-tsa.mjs';
import { changeEntry, readZip } from './helpers/zip.ts';

const CLI = path.resolve('cli/oake.mjs');
const NETWORK = pathToFileURL(path.resolve('tests/helpers/fake-network.mjs')).href;
const SAMPLE = path.resolve('tests/fixtures/sample.oake.zip');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-binding-'));

/** The digest a version 3 proof timestamps, written out here so the tool cannot define it for us. */
const stamped = (e: any) =>
	crypto
		.createHash('sha256')
		.update(
			`OAKe-stamp/v3\n${e.artifact_hash}|${e.canonicalization}|${e.client_ts}|${e.user_pubkey}|${e.signature}|${e.chain.sequence}|${e.chain.prev_entry_hash}`
		)
		.digest('hex');

function resign(entry: any) {
	const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
	entry.user_pubkey = `ed25519:${publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')}`;
	entry.client_ts = '2001-01-01T00:00:00.000Z';
	const payload = `${entry.artifact_hash}|${entry.canonicalization}|${entry.client_ts}`;
	entry.signature = `ed25519:${crypto.sign(null, Buffer.from(payload), privateKey).toString('hex')}`;
}

function workspace(tsaOptions = {}) {
	const dir = fs.mkdtempSync(path.join(root, 'ws-'));
	const tsa = createTsa(path.join(dir, 'tsa'), tsaOptions);
	const env = { ...process.env, OAKE_HOME: path.join(dir, 'home'), TEST_TSA_DIR: tsa.dir };
	const run = (...args: string[]) => spawnSync(process.execPath, ['--import', NETWORK, CLI, ...args], { cwd: dir, env, encoding: 'utf8' });
	const capture = (name: string, text: string, ...flags: string[]) => {
		fs.writeFileSync(path.join(dir, name), text);
		const res = run('capture', name, '--dir', dir, ...flags);
		assert.equal(res.status, 0, res.stdout + res.stderr);
		const id = res.stdout.match(/entry_id=(\w+)/)![1];
		const bundle = path.join(dir, '.oake', 'proofs', `${id}.oake.zip`);
		return { bundle, files: () => readZip(fs.readFileSync(bundle)) };
	};
	const save = (name: string, bytes: Buffer) => {
		fs.writeFileSync(path.join(dir, name), bytes);
		return path.join(dir, name);
	};
	return { dir, tsa, run, capture, save };
}

const entryOf = (files: Map<string, Buffer>) => JSON.parse(files.get('entry.json')!.toString());
const otsDigest = (files: Map<string, Buffer>) => files.get('proof.ots')!.subarray(33, 65).toString('hex');

after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('timestamps cover the signing key', () => {
	let ws: ReturnType<typeof workspace>;
	let proof: ReturnType<ReturnType<typeof workspace>['capture']>;
	before(() => {
		ws = workspace();
		proof = ws.capture('paper.tex', 'draft');
	});
	const verify = (bundle: string) => ws.run('verify', bundle, '--offline', '--ca-file', ws.tsa.rootFile);

	it('stamps a digest of the fingerprint, key and signature', () => {
		const files = proof.files();
		const entry = entryOf(files);
		assert.equal(entry.stamp, 'OAKe-stamp/v3');
		assert.equal(otsDigest(files), stamped(entry));
		assert.match(files.get('VERIFY.md')!.toString(), new RegExp(`-digest ${stamped(entry)} `));
		assert.match(files.get('VERIFY.md')!.toString(), new RegExp(`ots verify -d ${stamped(entry)} proof\\.ots`));
	});

	it('verifies, says what is covered and prints the timestamped time', () => {
		const res = verify(proof.bundle);
		assert.equal(res.status, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /key binding\s+: timestamps cover the signing key/);
		assert.match(res.stdout, /timestamped\s+: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
	});

	it('fails a proof re-signed with another key', () => {
		const res = verify(ws.save('resigned.oake.zip', changeEntry(fs.readFileSync(proof.bundle), resign)));
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /verdict\s+: FAILED/);
		assert.doesNotMatch(res.stdout, /timestamped\s+:/);
	});

	it('fails a proof whose chain position was changed', () => {
		const res = verify(ws.save('moved.oake.zip', changeEntry(fs.readFileSync(proof.bundle), (e) => (e.chain.sequence += 1))));
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /verdict\s+: FAILED/);
	});

	it('fails a proof whose previous entry hash was changed', () => {
		const other = `sha256:${'ab'.repeat(32)}`;
		const res = verify(ws.save('relinked.oake.zip', changeEntry(fs.readFileSync(proof.bundle), (e) => (e.chain.prev_entry_hash = other))));
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /verdict\s+: FAILED/);
	});

	it('says that the timestamps cover the chain position', () => {
		const res = verify(proof.bundle);
		assert.match(res.stdout, /chain order\s+: timestamps cover the sequence and previous entry/);
	});

	it('fails a proof with the version marker removed', () => {
		const res = verify(ws.save('stripped.oake.zip', changeEntry(fs.readFileSync(proof.bundle), (e) => delete e.stamp)));
		assert.equal(res.status, 1, res.stdout);
	});

	it('refuses a version it does not know', () => {
		const res = verify(ws.save('future.oake.zip', changeEntry(fs.readFileSync(proof.bundle), (e) => (e.stamp = 'OAKe-stamp/v9'))));
		assert.equal(res.status, 1);
		assert.match(res.stderr, /newer version of OAKe/);
	});

	it('keeps the stamped digest when an offline proof is sent to a calendar later', () => {
		const later = workspace();
		const saved = later.capture('notes.md', 'offline', '--offline');
		const res = later.run('upgrade', saved.bundle);
		assert.equal(res.status, 0, res.stdout + res.stderr);
		const files = saved.files();
		assert.equal(entryOf(files).ots.status, 'pending', res.stdout);
		assert.equal(otsDigest(files), stamped(entryOf(files)));
	});
});

describe('older proofs', () => {
	const run = (file: string) => spawnSync(process.execPath, [CLI, 'verify', file, '--offline'], { encoding: 'utf8' });

	it('still verify, with a warning that the timestamps date the file only', () => {
		const res = run(SAMPLE);
		assert.equal(res.status, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /key binding\s+: NONE/);
		assert.match(res.stdout, /verdict\s+: VERIFIED .*file only/);
		assert.match(res.stdout, /timestamped\s+: 2026-11-27T14:13:18/);
	});
});

describe('timestamp trust', () => {
	const apple = '/usr/bin/openssl';
	const isLibre = fs.existsSync(apple) && spawnSync(apple, ['version'], { encoding: 'utf8' }).stdout.startsWith('LibreSSL');

	it('reports a genuine proof as incomplete, not failed, when only LibreSSL cannot check it', { skip: !isLibre }, () => {
		const res = spawnSync(process.execPath, [CLI, 'verify', SAMPLE, '--offline'], { env: { ...process.env, OAKE_OPENSSL: apple }, encoding: 'utf8' });
		assert.equal(res.status, 2, res.stdout + res.stderr);
		assert.match(res.stdout, /LibreSSL/);
	});

	it('builds the same roots into the command-line tool and the desktop app', () => {
		const pems = (text: string) => text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!.map((p) => p.replace(/\s/g, ''));
		const shipped = pems(fs.readFileSync('desktop/src-tauri/tsa-roots.pem', 'utf8'));
		assert.ok(shipped.length >= 2);
		assert.deepEqual(pems(fs.readFileSync(CLI, 'utf8')), shipped);
	});

	it('trusts only the shipped roots unless told otherwise', () => {
		const ws = workspace();
		const proof = ws.capture('a.txt', 'a');
		const res = ws.run('verify', proof.bundle, '--offline');
		assert.equal(res.status, 1, res.stdout);
	});

	it('still verifies after the timestamp certificate has expired', async () => {
		const ws = workspace({ lifetimeSeconds: 6 });
		const proof = ws.capture('a.txt', 'a');
		await new Promise((resolve) => setTimeout(resolve, 8000));
		const res = ws.run('verify', proof.bundle, '--offline', '--ca-file', ws.tsa.rootFile);
		assert.equal(res.status, 0, res.stdout + res.stderr);
	});
});

describe('notebooks', () => {
	const notebook = (output: string) => JSON.stringify({ cells: [{ cell_type: 'code', source: ['print(acc)'], outputs: [{ text: output }] }] });

	it('cover their outputs by default', () => {
		const ws = workspace();
		const proof = ws.capture('run.ipynb', notebook('0.51'), '--offline');
		assert.equal(entryOf(proof.files()).canonicalization, 'raw-bytes/v1');
		fs.writeFileSync(path.join(ws.dir, 'run.ipynb'), notebook('0.99'));
		const res = ws.run('verify', proof.bundle, '--offline', '--file', 'run.ipynb');
		assert.match(res.stdout, /local --file\s+: MISMATCH/);
	});

	it('say so when only cell text was covered', () => {
		const ws = workspace();
		const proof = ws.capture('run.ipynb', notebook('0.51'), '--offline', '--canon', 'ipynb-cells/v1');
		const res = ws.run('verify', proof.bundle, '--offline');
		assert.match(res.stdout, /outputs are not covered/);
	});
});
