import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTsa, reply } from './helpers/local-tsa.mjs';
import { startFakeNetwork } from './helpers/test-servers.mjs';
import { getOakeBin } from './helpers/oake-bin.ts';
import { readZip, writeZip } from './helpers/zip.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-succession-'));
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const serversToClose: Array<{ close: () => Promise<void> }> = [];

after(async () => {
	for (const s of serversToClose) await s.close();
	fs.rmSync(root, { recursive: true, force: true });
});

/** Checks an Ed25519 signature with Node's crypto, so the tool cannot check its own work. */
function signedBy(pubkey: string, signature: string, text: string) {
	const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(pubkey.slice(8), 'hex')]), format: 'der', type: 'spki' });
	return crypto.verify(null, Buffer.from(text), key, Buffer.from(signature.slice(8), 'hex'));
}

/** Two keys made by the tool, a local timestamp authority, and a runner for the command line. */
async function world() {
	const dir = fs.mkdtempSync(path.join(root, 'w-'));
	const tsa = createTsa(path.join(dir, 'tsa'));
	const net = await startFakeNetwork(tsa.dir);
	serversToClose.push(net);
	const env = {
		...process.env,
		OAKE_TEST_TSA_URL: net.tsaUrl,
		OAKE_TEST_OTS_URL: net.otsUrl,
		OAKE_TEST_TSA_ROOTS: tsa.rootFile
	};
	const oldHome = path.join(dir, 'old');
	const newHome = path.join(dir, 'new');
	const run = (home: string, ...args: string[]) =>
		spawnSync(getOakeBin(), args, { cwd: dir, env: { ...env, OAKE_HOME: home }, encoding: 'utf8' });
	assert.equal(run(oldHome, 'init').status, 0);
	assert.equal(run(newHome, 'init').status, 0);
	const pubkey = (home: string) => JSON.parse(fs.readFileSync(path.join(home, 'id_ed25519.json'), 'utf8')).pubkey as string;
	return { dir, tsa, oldHome, newHome, run, pubkey };
}

function rotate(w: Awaited<ReturnType<typeof world>>, ...extra: string[]) {
	const res = w.run(w.oldHome, 'rotate-key', '--to', w.newHome, ...extra);
	assert.equal(res.status, 0, res.stdout + res.stderr);
	return res.stdout.match(/saved\s+: (.+)/)![1].trim();
}

function changeFile(bundle: string, name: string, change: (json: any) => void, out: string) {
	const files = readZip(fs.readFileSync(bundle));
	const json = JSON.parse(files.get(name)!.toString());
	change(json);
	files.set(name, Buffer.from(JSON.stringify(json)));
	fs.writeFileSync(out, writeZip(files));
	return out;
}

describe('rotate-key', () => {
	let w: Awaited<ReturnType<typeof world>>;
	let bundle: string;
	let succ: any;
	before(async () => {
		w = await world();
		bundle = rotate(w);
		succ = JSON.parse(readZip(fs.readFileSync(bundle)).get('succession.json')!.toString());
	});

	it('writes a succession that the old key hands to the new key', () => {
		assert.equal(succ.type, 'OAKe-succession/v1');
		assert.equal(succ.from_pubkey, w.pubkey(w.oldHome));
		assert.equal(succ.to_pubkey, w.pubkey(w.newHome));
		assert.match(succ.created_ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
	});

	it('has both signatures, each made by the key it names', () => {
		assert.ok(signedBy(succ.from_pubkey, succ.from_signature, `OAKe-succession/v1 handover|${succ.from_pubkey}|${succ.to_pubkey}|${succ.created_ts}`));
		assert.ok(signedBy(succ.to_pubkey, succ.to_signature, `OAKe-succession/v1 accept|${succ.from_pubkey}|${succ.to_pubkey}|${succ.created_ts}`));
	});

	it('timestamps the succession like other entries', () => {
		const files = readZip(fs.readFileSync(bundle));
		const digest = crypto
			.createHash('sha256')
			.update(`OAKe-succession-stamp/v1\n${succ.from_pubkey}|${succ.to_pubkey}|${succ.created_ts}|${succ.from_signature}|${succ.to_signature}`)
			.digest('hex');
		assert.equal(files.get('proof.ots')!.subarray(33, 65).toString('hex'), digest);
		assert.ok([...files.keys()].some((k) => k.startsWith('rfc3161/') && k.endsWith('.tsr')));
	});

	it('verifies offline with the timestamp roots', () => {
		const res = w.run(w.oldHome, 'verify', bundle, '--offline', '--ca-file', w.tsa.rootFile);
		assert.equal(res.status, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /handover signature\s+: VALID/);
		assert.match(res.stdout, /acceptance signature\s+: VALID/);
		assert.match(res.stdout, /verdict\s+: VERIFIED/);
		assert.match(res.stdout, /verified time\s+: \d{4}-\d\d-\d\dT/);
		assert.match(res.stdout, /claimed time\s+: .*written by the signer/);
		assert.match(res.stdout, /time check\s+: OK/);
	});

	it('fails a claimed time that is not a valid UTC timestamp', () => {
		const out = changeFile(rotate(w), 'succession.json', (j) => (j.created_ts = 'yesterday afternoon'), path.join(w.dir, 'bad-time.oake-succession.zip'));
		const res = w.run(w.oldHome, 'verify', out, '--offline', '--ca-file', w.tsa.rootFile);
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /time check\s+: MISMATCH: claimed time is not a valid timestamp/);
		assert.match(res.stdout, /verdict\s+: FAILED/);
	});

	it('fails when the claimed time does not match the verified timestamp', () => {
		const honest = rotate(w);
		const files = readZip(fs.readFileSync(honest));
		const succ = JSON.parse(files.get('succession.json')!.toString());
		const created = new Date(Date.parse(succ.created_ts) - 60 * 60 * 1000).toISOString();
		const from = succ.from_pubkey;
		const to = succ.to_pubkey;
		const fromSig = `ed25519:${oldSign(w.oldHome, `OAKe-succession/v1 handover|${from}|${to}|${created}`)}`;
		const toSig = `ed25519:${oldSign(w.newHome, `OAKe-succession/v1 accept|${from}|${to}|${created}`)}`;
		const digest = crypto
			.createHash('sha256')
			.update(`OAKe-succession-stamp/v1\n${from}|${to}|${created}|${fromSig}|${toSig}`)
			.digest('hex');
		const token = reply(w.tsa.dir, execFileSync('openssl', ['ts', '-query', '-digest', digest, '-sha256', '-cert']));
		for (const name of [...files.keys()]) if (name.startsWith('rfc3161/')) files.delete(name);
		files.set('succession.json', Buffer.from(JSON.stringify({ ...succ, created_ts: created, from_signature: fromSig, to_signature: toSig })));
		files.set('rfc3161/forged.tsr', token);
		const out = path.join(w.dir, 'forged-time.oake-succession.zip');
		fs.writeFileSync(out, writeZip(files));
		const res = w.run(w.oldHome, 'verify', out, '--offline', '--ca-file', w.tsa.rootFile);
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /time check\s+: MISMATCH/);
		assert.match(res.stdout, /verdict\s+: FAILED/);
	});

	it("fails when the handover signature is not the old key's", () => {
		const other = crypto.generateKeyPairSync('ed25519');
		const forged = crypto.sign(null, Buffer.from('x'), other.privateKey).toString('hex');
		const out = changeFile(bundle, 'succession.json', (j) => (j.from_signature = `ed25519:${forged}`), path.join(w.dir, 'forged-handover.oake-succession.zip'));
		const res = w.run(w.oldHome, 'verify', out, '--offline', '--ca-file', w.tsa.rootFile);
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /handover signature\s+: INVALID/);
		assert.match(res.stdout, /verdict\s+: FAILED/);
	});

	it("fails when the acceptance signature is not the new key's", () => {
		const out = changeFile(
			bundle,
			'succession.json',
			(j) => {
				const text = `OAKe-succession/v1 accept|${j.from_pubkey}|${j.to_pubkey}|${j.created_ts}`;
				j.to_signature = `ed25519:${oldSign(w.oldHome, text)}`;
			},
			path.join(w.dir, 'forged-accept.oake-succession.zip')
		);
		const res = w.run(w.oldHome, 'verify', out, '--offline', '--ca-file', w.tsa.rootFile);
		assert.equal(res.status, 1, res.stdout);
		assert.match(res.stdout, /acceptance signature\s+: INVALID/);
	});

	it('refuses a missing new key and the same key twice', () => {
		const missing = w.run(w.oldHome, 'rotate-key', '--to', path.join(w.dir, 'nokey'), '--offline');
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /No key found/);
		const same = w.run(w.oldHome, 'rotate-key', '--to', w.oldHome, '--offline');
		assert.equal(same.status, 1);
		assert.match(same.stderr, /same key/);
	});
});

function oldKeyPem(home: string) {
	return JSON.parse(fs.readFileSync(path.join(home, 'id_ed25519.json'), 'utf8')).privateKeyPem as string;
}

function oldSign(home: string, text: string) {
	return crypto.sign(null, Buffer.from(text), crypto.createPrivateKey(oldKeyPem(home))).toString('hex');
}
