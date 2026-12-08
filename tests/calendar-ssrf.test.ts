import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getOakeBin } from './helpers/oake-bin.ts';
import { readZip, writeZip } from './zip.ts';

const ALICE = 'https://alice.btc.calendar.opentimestamps.org';

/** A pending .ots proof for `digestHex` that asks to be polled at `uri`. */
function pendingOts(digestHex: string, uri: string): Buffer {
	return Buffer.concat([
		Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex'),
		Buffer.from([0x01, 0x08]),
		Buffer.from(digestHex, 'hex'),
		Buffer.from('f0041122334408' + '0083dfe30d2ef90c8e', 'hex'),
		Buffer.from([uri.length + 1, uri.length]),
		Buffer.from(uri)
	]);
}

function stampedDigestHex(e: any): string {
	return crypto
		.createHash('sha256')
		.update(
			`OAKe-stamp/v3\n${e.artifact_hash}|${e.canonicalization}|${e.client_ts}|${e.user_pubkey}|${e.signature}|${e.chain.sequence}|${e.chain.prev_entry_hash}`
		)
		.digest('hex');
}

function runUpgradeFor(uri: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-ssrf-'));
	const env = { ...process.env, OAKE_HOME: path.join(dir, 'home') };
	const bin = getOakeBin();
	fs.writeFileSync(path.join(dir, 'paper.tex'), 'draft');
	execFileSync(bin, ['capture', 'paper.tex', '--offline', '--dir', dir], { cwd: dir, env, stdio: 'pipe' });
	const proofs = path.join(dir, '.oake', 'proofs');
	const bundle = path.join(proofs, fs.readdirSync(proofs)[0]);
	const files = readZip(fs.readFileSync(bundle));
	const entry = JSON.parse(files.get('entry.json')!.toString());
	entry.ots.status = 'pending';
	files.set('entry.json', Buffer.from(JSON.stringify(entry)));
	files.set('proof.ots', pendingOts(stampedDigestHex(entry), uri));
	fs.writeFileSync(bundle, writeZip(files));

	const out = execFileSync(bin, ['upgrade', dir], { env, encoding: 'utf8' });
	fs.rmSync(dir, { recursive: true, force: true });
	return out;
}

describe('`oake upgrade` only contacts known calendars', () => {
	it('sends nothing to a listening loopback trap server', async () => {
		let hits = 0;
		const trap = http.createServer((_req, res) => {
			hits++;
			res.writeHead(200);
			res.end('trapped');
		});
		await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', () => resolve()));
		const { port } = trap.address() as { port: number };
		try {
			const out = runUpgradeFor(`http://127.0.0.1:${port}/admin#`);
			assert.equal(hits, 0, 'must never connect to an untrusted loopback URI');
			assert.match(out, /unknown calendar/i);
		} finally {
			await new Promise<void>((resolve) => trap.close(() => resolve()));
		}
	});

	for (const uri of [
		'http://169.254.169.254/latest/meta-data?',
		`${ALICE}.evil.example`,
		`${ALICE}@evil.example`
	]) {
		it(`refuses untrusted calendar URI ${uri}`, () => {
			const out = runUpgradeFor(uri);
			assert.match(out, /unknown calendar/i);
		});
	}
});
