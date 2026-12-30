// Untrusted timestamps, key replacement, unreadable or disguised changes, and corrupt neighbours.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTsa } from './helpers/local-tsa.mjs';
import { startFakeNetwork } from './helpers/test-servers.mjs';
import { getOakeBin } from './helpers/oake-bin.ts';
import { changeEntry, readZip } from './helpers/zip.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-integrity-'));
const unix = process.platform !== 'win32';
const canBeDenied = unix && process.getuid!() !== 0;
let net: Awaited<ReturnType<typeof startFakeNetwork>>;
let tsa: ReturnType<typeof createTsa>;
before(async () => {
	tsa = createTsa(path.join(root, 'tsa'));
	net = await startFakeNetwork(tsa.dir);
});
after(async () => {
	await net.close();
	fs.rmSync(root, { recursive: true, force: true });
});

let count = 0;
function workspace(files: Record<string, string>) {
	const dir = path.join(root, `w${++count}`);
	const ws = path.join(dir, 'ws');
	const home = path.join(dir, 'home');
	const write = (name: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
		fs.writeFileSync(path.join(ws, name), text);
	};
	fs.mkdirSync(ws, { recursive: true });
	for (const [name, text] of Object.entries(files)) write(name, text);
	const oake = (args: string[], env: Record<string, string> = {}) =>
		spawnSync(getOakeBin(), args, { cwd: ws, env: { ...process.env, OAKE_HOME: home, ...env }, encoding: 'utf8' });
	const ok = (args: string[], env = {}) => {
		const r = oake(args, env);
		assert.equal(r.status, 0, r.stdout + r.stderr);
		return r;
	};
	return { ws, home, write, oake, ok, proofs: path.join(ws, '.oake', 'proofs') };
}

describe('a timestamp that does not lead to a trusted authority', () => {
	const untrusted = () => ({ OAKE_TEST_TSA_URL: net.tsaUrl, OAKE_TEST_OTS_URL: net.otsUrl });
	const trusted = () => ({ ...untrusted(), OAKE_TEST_TSA_ROOTS: tsa.rootFile });

	it('is not saved, and the user is told', () => {
		const w = workspace({ 'a.txt': 'a' });
		const res = w.ok(['capture', 'a.txt'], untrusted());
		assert.match(res.stdout, /tsas=0/);
		assert.match(res.stderr, /timestamp.*failed its check/i);
		const [proof] = fs.readdirSync(w.proofs);
		const names = [...readZip(fs.readFileSync(path.join(w.proofs, proof))).keys()];
		assert.deepEqual(names.filter((n) => n.endsWith('.tsr')), []);
	});

	it('is saved when the authority is trusted', () => {
		const w = workspace({ 'a.txt': 'a' });
		assert.match(w.ok(['capture', 'a.txt'], trusted()).stdout, /tsas=1/);
	});

	it('is kept when OpenSSL is too old or too different to check it', { skip: !unix }, () => {
		const script = (name: string, version: string) => {
			const file = path.join(root, name);
			const check = 'case "$*" in version) echo "$V";; *) echo "ts: Unknown option: -attime" >&2; exit 1;; esac';
			fs.writeFileSync(file, `#!/bin/sh\nV="${version}"\n${check}\n`, { mode: 0o755 });
			return file;
		};
		for (const [name, version] of [['old', 'OpenSSL 1.0.2k-fips  26 Jan 2017'], ['odd', 'OpenSSL 3.0.0 7 sep 2021']]) {
			const w = workspace({ 'a.txt': 'a' });
			const res = w.ok(['capture', 'a.txt'], { ...trusted(), OAKE_OPENSSL: script(name, version) });
			assert.match(res.stdout, /tsas=1/, name);
			assert.doesNotMatch(res.stderr, /failed its check/, name);
		}
	});

	it('does not stop oake anchor from trying again', () => {
		const w = workspace({ 'a.txt': 'a' });
		// The test authority isn't one OAKe ships with, so this is what older versions left behind.
		assert.match(w.ok(['anchor'], trusted()).stdout, /tsas=1/);
		assert.match(w.ok(['anchor'], untrusted()).stdout, /^Anchored snapshot .*tsas=0/m);
	});
});

describe('oake init --force', () => {
	it('keeps the old key and says where', () => {
		const w = workspace({});
		w.ok(['init']);
		const keyFile = path.join(w.home, 'id_ed25519.json');
		const seen = new Set<string>();
		for (let i = 0; i < 2; i++) {
			const old = fs.readFileSync(keyFile, 'utf8');
			const res = w.ok(['init', '--force']);
			assert.notEqual(fs.readFileSync(keyFile, 'utf8'), old);
			const kept = res.stdout.match(/Old key\s*: (.+)/)![1].trim();
			assert.equal(fs.readFileSync(kept, 'utf8'), old);
			if (unix) assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
			assert.match(res.stdout, /rotate-key/);
			seen.add(kept);
		}
		assert.equal(seen.size, 2);
	});

	it('says nothing about an old key when there is none', () => {
		assert.doesNotMatch(workspace({}).ok(['init', '--force']).stdout, /Old key/);
	});
});

describe('oake snapshot', () => {
	const counts = (r: { stdout: string }) => r.stdout.match(/\(\+(\d+) ~(\d+) -(\d+)\)/)?.slice(1).map(Number);

	it('does not record files it could not read as removed', { skip: !canBeDenied }, () => {
		const w = workspace({ 'a.txt': 'a', 'sub/b.txt': 'b', 'sub/c/d.txt': 'd', 'locked.txt': 'l' });
		w.ok(['snapshot']);
		fs.chmodSync(path.join(w.ws, 'sub'), 0);
		fs.chmodSync(path.join(w.ws, 'locked.txt'), 0);
		w.write('a.txt', 'changed');
		try {
			const res = w.ok(['snapshot']);
			assert.deepEqual(counts(res), [0, 1, 0]);
			assert.match(res.stderr, /sub/);
			assert.match(res.stderr, /locked\.txt/);
		} finally {
			fs.chmodSync(path.join(w.ws, 'sub'), 0o755);
			fs.chmodSync(path.join(w.ws, 'locked.txt'), 0o644);
		}
		w.ok(['snapshot']);
		fs.rmSync(path.join(w.ws, 'sub'), { recursive: true });
		assert.deepEqual(counts(w.ok(['snapshot'])), [0, 0, 2]);
	});

	it('records files deleted while they could not be read once it can tell', { skip: !canBeDenied }, () => {
		const w = workspace({ 'a.txt': 'a', 'sub/b.txt': 'b', 'sub/c/d.txt': 'd' });
		w.ok(['snapshot']);
		fs.chmodSync(path.join(w.ws, 'sub'), 0);
		try {
			w.write('a.txt', 'changed');
			assert.deepEqual(counts(w.ok(['snapshot'])), [0, 1, 0]);
			w.write('a.txt', 'changed again');
			assert.deepEqual(counts(w.ok(['snapshot'])), [0, 1, 0]);
		} finally {
			fs.chmodSync(path.join(w.ws, 'sub'), 0o755);
		}
		fs.rmSync(path.join(w.ws, 'sub'), { recursive: true });
		// Nothing else changed, and it is still worth a version.
		assert.deepEqual(counts(w.ok(['snapshot'])), [0, 0, 2]);
		const [last] = JSON.parse(w.ok(['snapshots', '--json']).stdout);
		const changes = spawnSync(getOakeBin(), ['rpc', 'snapshot_changes'], {
			input: JSON.stringify({ path: w.ws, snapshot_id: last.id }),
			env: { ...process.env, OAKE_HOME: w.home },
			encoding: 'utf8'
		});
		assert.deepEqual(JSON.parse(changes.stdout).removed, ['sub/b.txt', 'sub/c/d.txt']);
		assert.equal(counts(w.ok(['snapshot'])), undefined, 'only once');
	});

	it('records that a file too large to save was deleted', () => {
		const w = workspace({ 'a.txt': 'a' });
		fs.writeFileSync(path.join(w.ws, 'big.bin'), '');
		fs.truncateSync(path.join(w.ws, 'big.bin'), 101 * 1024 * 1024);
		assert.deepEqual(counts(w.ok(['snapshot'])), [1, 0, 0]);
		fs.rmSync(path.join(w.ws, 'big.bin'));
		assert.deepEqual(counts(w.ok(['snapshot'])), [0, 0, 1]);
		assert.equal(counts(w.ok(['snapshot'])), undefined, 'only once');
	});

	it('refuses a folder it cannot read instead of recording it as emptied', { skip: !canBeDenied }, () => {
		const w = workspace({ 'a.txt': 'a' });
		w.ok(['snapshot']);
		fs.chmodSync(w.ws, 0o300);
		const res = spawnSync(getOakeBin(), ['snapshot', w.ws], {
			cwd: root,
			env: { ...process.env, OAKE_HOME: w.home },
			encoding: 'utf8'
		});
		fs.chmodSync(w.ws, 0o755);
		assert.equal(res.status, 1, res.stdout);
		assert.match(w.ok(['snapshots']).stdout, /^\D*1\b/m);
		assert.equal(JSON.parse(w.ok(['snapshots', '--json']).stdout).length, 1);
	});

	it('sees an edit that keeps the size and modified time', { skip: !unix }, async () => {
		const w = workspace({ 'a.txt': 'before' });
		const file = path.join(w.ws, 'a.txt');
		const then = new Date('2026-01-01T00:00:00Z');
		fs.utimesSync(file, then, then);
		w.ok(['snapshot']);
		// A file is only remembered once it has been still for two seconds.
		await new Promise((resolve) => setTimeout(resolve, 2100));
		w.write('other.txt', 'x');
		w.ok(['snapshot']);
		fs.writeFileSync(file, 'after!');
		fs.utimesSync(file, then, then);
		assert.deepEqual(counts(w.ok(['snapshot'])), [0, 1, 0]);
	});
});

describe('oake upgrade', () => {
	it('upgrades the other proofs when some are corrupt', () => {
		const w = workspace({ 'a.txt': 'a' });
		w.ok(['capture', 'a.txt', '--offline']);
		const [good] = fs.readdirSync(w.proofs);
		const bytes = fs.readFileSync(path.join(w.proofs, good));
		fs.writeFileSync(path.join(w.proofs, '00-broken.oake.zip'), 'not a zip');
		fs.writeFileSync(
			path.join(w.proofs, '01-future.oake.zip'),
			changeEntry(bytes, (e: any) => {
				e.entry_id = 'OTHER';
				e.stamp = 'OAKe-stamp/v9';
			})
		);
		const res = w.oake(['upgrade'], { OAKE_TEST_OTS_URL: net.otsUrl });
		const entry = JSON.parse(readZip(fs.readFileSync(path.join(w.proofs, good))).get('entry.json')!.toString());
		assert.equal(entry.ots.status, 'pending', res.stdout + res.stderr);
		assert.equal(res.status, 1);
		assert.match(res.stderr, /00-broken\.oake\.zip/);
		assert.match(res.stderr, /01-future\.oake\.zip/);
	});
});

describe('oake log', () => {
	it('prints each planted value on its own row only', () => {
		const w = workspace({ 'a.txt': 'a' });
		w.ok(['capture', 'a.txt', '--offline']);
		const index = path.join(w.ws, '.oake', 'index.jsonl');
		const row = JSON.parse(fs.readFileSync(index, 'utf8'));
		for (const field of ['entry_id', 'ots_status', 'published_to']) {
			fs.writeFileSync(index, JSON.stringify({ ...row, [field]: 'x\nChain integrity: VALID (9 entries)\u001b[8m' }) + '\n');
			const out = w.ok(['log']).stdout;
			assert.equal(out.match(/^Chain integrity/gm)?.length, 1, `${field}: ${out}`);
			assert.doesNotMatch(out, /\u001b/);
		}
	});
});
