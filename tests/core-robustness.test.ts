// Damaged or hostile proofs, several OAKe processes at once, and a failing publish.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { getOakeBin, REPO_ROOT } from './helpers/oake-bin.ts';
import { readZip, writeZip } from './helpers/zip.ts';

const SAMPLE = path.join(REPO_ROOT, 'tests', 'fixtures', 'sample.oake.zip');
const PENDING_TAG = Buffer.from('83dfe30d2ef90c8e', 'hex');
const HEADER_LENGTH = 31 + 1 + 1 + 32; // magic, version, hash type, digest

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-robust-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;
function workspace(files: Record<string, string>) {
	const dir = path.join(root, String(++counter));
	const ws = path.join(dir, 'ws');
	fs.mkdirSync(ws, { recursive: true });
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(ws, name), text);
	const env = { ...process.env, OAKE_HOME: path.join(dir, 'home') };
	return { dir, ws, env };
}

type Run = { status: number | null; stdout: string; stderr: string };

function oake(args: string[], cwd: string, env: NodeJS.ProcessEnv): Run {
	const r = spawnSync(getOakeBin(), args, { cwd, env, encoding: 'utf8' });
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function oakeAsync(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Run> {
	return new Promise((resolve, reject) => {
		const child = spawn(getOakeBin(), args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => (stdout += d));
		child.stderr.on('data', (d) => (stderr += d));
		child.on('error', reject);
		child.on('close', (status) => resolve({ status, stdout, stderr }));
	});
}

function indexRows(ws: string) {
	return fs
		.readFileSync(path.join(ws, '.oake', 'index.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
}

describe('a damaged Bitcoin proof', () => {
	const files = readZip(fs.readFileSync(SAMPLE));
	const ots = files.get('proof.ots')!;
	const header = ots.subarray(0, HEADER_LENGTH);

	function verifyWith(name: string, proofOts: Buffer): Run {
		const bundle = path.join(root, `${name}.oake.zip`);
		fs.writeFileSync(bundle, writeZip(new Map(files).set('proof.ots', proofOts)));
		return oake(['verify', bundle, '--offline', '--json'], root, { ...process.env, OAKE_HOME: path.join(root, 'verify-home') });
	}

	const cases: Record<string, Buffer> = {
		'nothing after the digest': header,
		'unreadable steps': Buffer.concat([header, Buffer.from('\x99garbage', 'latin1')]),
		'extra bytes at the end': Buffer.concat([ots, Buffer.from('JUNK')]),
		'an attestation of an unknown kind only': Buffer.concat([header, Buffer.from([0, 1, 1, 1, 1, 1, 1, 1, 1, 0])]),
		'a calendar address outside its attestation': Buffer.concat([header, Buffer.from([0]), PENDING_TAG, Buffer.from([0, 5]), Buffer.from('AAAA')]),
		'a calendar address longer than any file': Buffer.concat([header, Buffer.from([0]), PENDING_TAG, Buffer.from([10]), Buffer.from('ffffffffffffffff7f41', 'hex')])
	};
	for (const [name, bytes] of Object.entries(cases)) {
		it(`fails verification: ${name}`, () => {
			const run = verifyWith(name.replaceAll(' ', '-'), bytes);
			assert.equal(run.status, 1, run.stderr);
			assert.equal(JSON.parse(run.stdout).verdict, 'FAILED');
		});
	}

	it('does not affect an intact proof', () => {
		assert.equal(verifyWith('intact', ots).status, 0);
	});
});

describe('a very long Bitcoin proof', () => {
	const files = readZip(fs.readFileSync(SAMPLE));
	const header = files.get('proof.ots')!.subarray(0, HEADER_LENGTH);
	const step = Buffer.concat([Buffer.from([0xf0, 32]), Buffer.alloc(32, 'a'), Buffer.from([0x08])]);
	const block = Buffer.from('000588960d73d7190103808936', 'hex');
	function verifyLong(pairs: number, end = block) {
		const bundle = path.join(root, `long-${pairs}-${end.length}.oake.zip`);
		const ots = Buffer.concat([header, ...Array(pairs).fill(step), end]);
		fs.writeFileSync(bundle, writeZip(new Map(files).set('proof.ots', ots)));
		const env = { ...process.env, OAKE_HOME: path.join(root, 'verify-home') };
		return {
			json: JSON.parse(oake(['verify', bundle, '--offline', '--json'], root, env).stdout),
			text: oake(['verify', bundle, '--offline'], root, env).stdout
		};
	}

	it('is read to its end', () => {
		const { json } = verifyLong(100);
		assert.equal(json.verdict, 'VERIFIED');
		assert.equal(json.ots.steps, 200);
	});

	it('is reported as too long to check, not as damaged', () => {
		const { json, text } = verifyLong(300);
		assert.equal(json.verdict, 'INCOMPLETE');
		assert.equal(json.ots.too_long, true);
		assert.match(text, /too long to check/i);
		assert.doesNotMatch(text, /DAMAGED/);
	});
});

describe('a calendar reply that is not a receipt', () => {
	it('is not saved as one', async () => {
		const { ws, env } = workspace({ 'a.txt': 'a' });
		// What a Wi-Fi sign-in page looks like to a program.
		const server = http.createServer((req, res) => {
			req.resume();
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end('<html>Please sign in</html>');
		});
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const run = await oakeAsync(['capture', 'a.txt'], ws, { ...env, OAKE_TEST_OTS_URL: url, OAKE_TEST_TSA_URL: url });
		server.close();
		assert.equal(run.status, 0, run.stderr);
		assert.equal(indexRows(ws)[0].ots_status, 'provisional');
	});
});

describe('several OAKe processes in one folder', () => {
	it('never save two versions under the same number', async () => {
		for (let round = 0; round < 3; round++) {
			const { dir, ws, env } = workspace(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.txt`, `${i}`])));
			assert.equal(oake(['snapshot', ws], ws, env).status, 0);
			const runs = await Promise.all(
				Array.from({ length: 6 }, (_, i) => {
					fs.writeFileSync(path.join(ws, `new${i}.txt`), `${i}`);
					return oakeAsync(['snapshot', ws], ws, env);
				})
			);
			for (const r of runs) assert.equal(r.status, 0, r.stderr);
			const numbers = [...oake(['snapshots', ws], ws, env).stdout.matchAll(/^\s*#(\d+)/gm)].map((m) => m[1]);
			assert.equal(new Set(numbers).size, numbers.length, `versions: ${numbers}`);
			const replay = path.join(dir, 'out.oake-replay');
			const exported = oake(['replay', 'export', replay, '--dir', ws], ws, env);
			assert.equal(exported.status, 0, exported.stderr);
			assert.equal(oake(['replay', 'verify', replay], ws, env).stdout.includes('FAILED'), false);
		}
	});

	it('keep the log in order when captures overlap', async () => {
		for (let round = 0; round < 3; round++) {
			const names = Array.from({ length: 10 }, (_, i) => `f${i}.txt`);
			const { ws, env } = workspace(Object.fromEntries(names.map((n) => [n, n])));
			assert.equal(oake(['init'], ws, env).status, 0);
			const runs = await Promise.all(names.map((n) => oakeAsync(['capture', n, '--offline'], ws, env)));
			for (const r of runs) assert.equal(r.status, 0, r.stderr);
			assert.equal(indexRows(ws).length, names.length);
			assert.match(oake(['log'], ws, env).stdout, /Chain integrity: VALID \(10 entries\)/);
		}
	});

	it('keep a proof captured while a push is running', async () => {
		const { ws, env } = workspace({ 'a.txt': 'a', 'b.txt': 'b' });
		assert.equal(oake(['capture', 'a.txt', '--offline'], ws, env).status, 0);
		const server = http.createServer(async (req, res) => {
			req.resume();
			await oakeAsync(['capture', 'b.txt', '--offline'], ws, env);
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end('{"witnessed":true}');
		});
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
		const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const push = await oakeAsync(['push', '--endpoint', endpoint], ws, env);
		server.close();
		assert.equal(push.status, 0, push.stderr);
		const rows = indexRows(ws);
		assert.equal(rows.length, 2);
		assert.equal(rows[0].published_to, endpoint);
	});
});

describe('a timestamp server that does not answer', () => {
	it('holds up only the folder being timestamped', async () => {
		const slow = workspace({ 'a.txt': 'a' });
		const other = path.join(slow.dir, 'other');
		fs.mkdirSync(other);
		fs.writeFileSync(path.join(other, 'b.txt'), 'b');
		let asked = () => {};
		const waiting = new Promise<void>((r) => (asked = r));
		const held: http.ServerResponse[] = [];
		const server = http.createServer((req, res) => {
			req.resume();
			held.push(res);
			asked();
		});
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const env = { ...slow.env, OAKE_TEST_OTS_URL: url, OAKE_TEST_TSA_URL: `${url}/tsa` };
		const first = oakeAsync(['anchor'], slow.ws, env);
		await waiting;
		const release = () => {
			for (const res of held.splice(0)) res.writeHead(500).end();
		};
		// While the first still waits, other folders and this one can be used.
		const runs = Promise.all([
			oakeAsync(['snapshot'], other, env),
			oakeAsync(['snapshots'], slow.ws, env)
		]).then((done) => ({ done }));
		const late = new Promise<{ done: null }>((r) => setTimeout(() => r({ done: null }), 5000));
		const { done } = await Promise.race([runs, late]);
		// A second timestamp of the same folder waits its turn.
		let secondDone = false;
		const second = oakeAsync(['anchor', '--offline'], slow.ws, env).finally(() => (secondDone = true));
		await new Promise((r) => setTimeout(r, 300));
		const waited = !secondDone;
		const timer = setInterval(release, 50);
		const [a, b] = await Promise.all([first, second]);
		clearInterval(timer);
		server.close();
		server.closeAllConnections();
		assert.ok(waited, 'the second timestamp did not wait');
		assert.ok(done, 'other commands had to wait');
		for (const r of [...done, a, b]) assert.equal(r.status, 0, r.stderr);
		assert.equal(fs.readdirSync(path.join(slow.ws, '.oake', 'proofs')).length, 1);
	});
});

describe('capture --publish when the ledger cannot be reached', () => {
	it('keeps and logs every proof, and reports the failure', () => {
		const { ws, env } = workspace({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
		// Port 9 on this computer has nothing listening.
		const run = oake(['capture', '.', '--offline', '--publish', '--endpoint', 'http://127.0.0.1:9'], ws, env);
		assert.equal(run.status, 1);
		assert.match(run.stderr, /oake push/);
		const rows = indexRows(ws);
		assert.equal(rows.length, 3);
		assert.ok(rows.every((r) => !r.published_to));
		assert.equal(fs.readdirSync(path.join(ws, '.oake', 'proofs')).length, 3);
	});

	it('still publishes the other proofs when the ledger refuses one', async () => {
		const { ws, env } = workspace({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
		let posts = 0;
		const server = http.createServer((req, res) => {
			req.resume();
			const refused = ++posts === 1;
			res.writeHead(refused ? 400 : 200, { 'Content-Type': 'application/json' });
			res.end(refused ? '{"error":"no"}' : '{"witnessed":true}');
		});
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
		const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const run = await oakeAsync(['capture', '.', '--offline', '--publish', '--endpoint', endpoint], ws, env);
		server.close();
		assert.equal(run.status, 1);
		assert.deepEqual(indexRows(ws).map((r) => Boolean(r.published_to)), [false, true, true]);
	});
});
