import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readZip } from './helpers/zip.ts';

const PORT = 3000 + Math.floor(Math.random() * 20000) + 20000;
const stamped = (e: any) =>
	crypto
		.createHash('sha256')
		.update(`OAKe-stamp/v3\n${e.artifact_hash}|${e.canonicalization}|${e.client_ts}|${e.user_pubkey}|${e.signature}|${e.chain.sequence}|${e.chain.prev_entry_hash}`)
		.digest('hex');

describe('Desktop preview server saves and checks proofs like the other tools', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-preview-'));
	let server: ChildProcess;
	before(async () => {
		server = spawn(process.execPath, ['desktop/dev-server.mjs'], {
			env: { ...process.env, OAKE_HOME: path.join(dir, 'home'), PORT: String(PORT) },
			stdio: ['ignore', 'pipe', 'inherit']
		});
		await new Promise((resolve) => server.stdout!.once('data', resolve));
	});
	after(() => (server.kill(), fs.rmSync(dir, { recursive: true, force: true })));

	const call = async (command: string, args: object) => {
		const res = await fetch(`http://127.0.0.1:${PORT}/api/${command}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
		const body: any = await res.json();
		assert.equal(res.status, 200, JSON.stringify(body));
		return body.result ?? body.data ?? body;
	};

	// Two files go through the server's own code, one file through the command-line tool.
	for (const names of [['a.ipynb', 'b.txt'], ['c.ipynb']]) {
		it(`stamps the key and covers notebook outputs when saving ${names.length} file(s)`, async () => {
			const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
			for (const name of names) fs.writeFileSync(path.join(ws, name), '{"cells":[]}');
			await call('anchor_files', { workspace_path: ws, relative_paths: names, offline: true });
			const proofs = path.join(ws, '.oake', 'proofs');
			const scan = await call('scan_workspace', { path: ws });
			for (const file of fs.readdirSync(proofs)) {
				const bundle = path.join(proofs, file);
				const files = readZip(fs.readFileSync(bundle));
				const entry = JSON.parse(files.get('entry.json')!.toString());
				const digest = stamped(entry);
				assert.equal(entry.stamp, 'OAKe-stamp/v3');
				assert.equal(entry.canonicalization, 'raw-bytes/v1');
				assert.equal(files.get('proof.ots')!.subarray(33, 65).toString('hex'), digest);
				assert.match(files.get('VERIFY.md')!.toString(), new RegExp(`ots verify -d ${digest} proof\\.ots`));
				assert.equal((scan.commits ?? scan.history).find((h: any) => h.entry_id === entry.entry_id).stamp_digest, `sha256:${digest}`);

				const checked = await call('verify_bundle', { bundle_path: bundle });
				assert.equal(checked.verdict, 'incomplete', checked.details);
				assert.equal(checked.stamp_digest, `sha256:${digest}`);
			}
		});
	}
});
