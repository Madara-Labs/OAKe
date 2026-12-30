import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PORT = 3000 + Math.floor(Math.random() * 20000) + 20000;
const HOST = `127.0.0.1:${PORT}`;

function call(cmd: string, args: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
	return new Promise((resolve, reject) => {
		const data = JSON.stringify(args);
		const req = http.request(
			{
				host: '127.0.0.1',
				port: PORT,
				path: `/api/${cmd}`,
				method: 'POST',
				headers: { 'content-type': 'application/json', host: HOST, origin: `http://${HOST}`, 'content-length': Buffer.byteLength(data) }
			},
			(res) => {
				let raw = '';
				res.on('data', (c) => (raw += c));
				res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
			}
		);
		req.on('error', reject);
		req.end(data);
	});
}

describe('Desktop Google Drive commands (preview server)', () => {
	let server: ChildProcess;
	before(async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-drive-ui-'));
		server = spawn(process.execPath, ['desktop/dev-server.mjs'], {
			env: { ...process.env, OAKE_HOME: home, PORT: String(PORT) },
			stdio: ['ignore', 'pipe', 'inherit']
		});
		await new Promise((resolve) => server.stdout!.once('data', resolve));
	});
	after(() => server.kill());

	it('starts disconnected and configured', async () => {
		const r = await call('drive_status');
		assert.equal(r.status, 200);
		assert.deepEqual(r.body, { configured: true, connected: false, email: null });
	});

	it('refuses Drive work while disconnected, and offline', async () => {
		const a = await call('drive_list_folders', { parent_id: null, offline: false });
		assert.equal(a.status, 400);
		assert.equal(a.body.error, 'reconnect_google');
		const b = await call('drive_list_folders', { parent_id: null, offline: true });
		assert.equal(b.status, 400);
		assert.match(b.body.error, /Offline mode/);
	});

	it('signs in, lists folders, and adding one registers a protected workspace', async () => {
		const s = await call('drive_sign_in');
		assert.equal(s.body.connected, true);
		assert.ok(s.body.email);
		const f = await call('drive_list_folders', { parent_id: null, offline: false });
		assert.ok(f.body.length >= 1);
		const first = f.body[0];
		const added = await call('drive_add_folder', { folder_id: first.id, folder_name: first.name, export_native: false, offline: false });
		assert.equal(added.status, 200);
		assert.ok(added.body.files > 0);
		const ws = await call('list_workspaces');
		assert.ok(ws.body.some((w: any) => w.path === added.body.path));
		const again = await call('drive_resync', { path: added.body.path, offline: false });
		assert.equal(again.status, 200);
	});

	it('uploads a folder, but never a Drive mirror back to its source', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-drive-up-'));
		await call('add_workspace', { path: dir });
		const up = await call('drive_upload_folder', { path: dir, offline: false });
		assert.equal(up.status, 200);
		assert.ok(up.body.uploaded > 0);
		const ws = await call('list_workspaces');
		const mirror = ws.body.find((w: any) => String(w.path).includes('/drive/'));
		const bad = await call('drive_upload_folder', { path: mirror.path, offline: false });
		assert.equal(bad.status, 400);
		assert.match(bad.body.error, /mirror/);
	});

	it('signs out', async () => {
		await call('drive_sign_out');
		const r = await call('drive_status');
		assert.equal(r.body.connected, false);
	});
});

describe('Desktop UI keeps Google traffic in Rust', () => {
	it('never talks to Google from the page', () => {
		const ui = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.ok(!ui.includes('googleapis.com'));
		assert.ok(!ui.includes('accounts.google.com'));
	});
});

describe('Desktop messages about what was saved', () => {
	const ui = fs.readFileSync('desktop/ui/app.js', 'utf8');
	/** One function of the app, run with stand-ins for what it uses. */
	function load(name: string, deps: Record<string, unknown>) {
		const source = ui.match(new RegExp(`^\\t(async )?function ${name}\\([\\s\\S]*?^\\t}$`, 'm'))![0];
		return new Function(...Object.keys(deps), `${source}\nreturn ${name};`)(...Object.values(deps));
	}

	it('does not call a Drive folder protected when protecting it failed', async () => {
		for (const fails of [true, false]) {
			const shown: string[] = [];
			const add = load('runDriveAdd', {
				state: { driveAdds: new Set(), publishDefault: false },
				pendingToast: () => ({ done() {} }),
				driveCall: async () => ({ path: '/x', skipped_native: ['Notes'] }),
				offlineNow: () => false,
				rememberDriveMirror() {},
				protectInBackground: async () => { if (fails) throw new Error('disk full'); },
				plural: (n: number, what: string) => `${n} ${what}`,
				toast: (text: string) => shown.push(text)
			});
			await add({ id: '1', name: 'Thesis' }, false);
			assert.equal(shown.some((t) => /is protected/.test(t)), !fails);
			assert.equal(shown.includes('disk full'), fails);
			assert.ok(shown.some((t) => /left out/.test(t)));
		}
	});

	it('says which files a version leaves out, until the user has seen it', async () => {
		const info: any = {};
		let unreadable = ['sub', '<b>.txt'];
		const state = { busy: new Set(), saving: new Set(), folder: { path: '/x', notice: null as string | null } };
		const deps = {
			state,
			infoOf: () => info,
			call: async () => ({ created: false, unreadable }),
			refreshSnaps: async () => {},
			refreshHead() {},
			setPhase() {}
		};
		const save = load('saveQuiet', deps);
		const esc = (t: unknown) => String(t).replaceAll('<', '&lt;');
		const html = () => load('unreadableHtml', { esc })(info);
		await save('/x');
		assert.match(html(), /sub/);
		assert.match(html(), /&lt;b>\.txt/);
		info.unreadableSeen = info.unreadable.join('\n');
		await save('/x');
		assert.equal(html(), '');
		unreadable = ['other.txt'];
		await save('/x');
		assert.match(html(), /other\.txt/);
		unreadable = [];
		await save('/x');
		assert.equal(html(), '');
	});
});
