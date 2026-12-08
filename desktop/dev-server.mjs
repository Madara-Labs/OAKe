#!/usr/bin/env node
/**
 * OAKe Desktop — Local Dev & Preview Bridge
 *
 * Serves `desktop/ui/` on http://127.0.0.1:3410 (or PORT env var) and forwards
 * `/api/<cmd>` requests directly to the single Rust kernel via `oake rpc <cmd>`
 * (with in-memory UI mocks from `dev-mock.mjs` for snapshot preview screens).
 */

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wrapMocks } from './dev-mock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_DIR = path.join(__dirname, 'ui');
const REPO_ROOT = path.resolve(__dirname, '..');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3410);

const MIME_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.mjs': 'application/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon'
};

function getOakeHome() {
	return process.env.OAKE_HOME || path.join(os.homedir(), '.config', 'oake');
}

function resolveOakeBin() {
	if (process.env.OAKE_BIN && fs.existsSync(process.env.OAKE_BIN)) {
		return process.env.OAKE_BIN;
	}
	const ext = process.platform === 'win32' ? '.exe' : '';
	for (const profile of ['debug', 'release']) {
		const candidate = path.join(REPO_ROOT, 'target', profile, `oake${ext}`);
		if (fs.existsSync(candidate)) return candidate;
	}
	execFileSync('cargo', ['build', '-p', 'oake-cli'], { cwd: REPO_ROOT, stdio: 'inherit' });
	return path.join(REPO_ROOT, 'target', 'debug', `oake${ext}`);
}

const OAKE_BIN = resolveOakeBin();

function runRpc(cmd, args) {
	return new Promise((resolve, reject) => {
		const child = execFile(
			OAKE_BIN,
			['rpc', cmd],
			{ cwd: REPO_ROOT, env: process.env, maxBuffer: 32 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					const msg = (stderr || err.message || 'RPC command failed').trim().replace(/^oake error:\s*/i, '');
					reject(new Error(msg));
					return;
				}
				try {
					resolve(JSON.parse(stdout));
				} catch (parseErr) {
					reject(new Error(`Invalid RPC JSON from oake: ${parseErr.message}`));
				}
			}
		);
		child.stdin.end(JSON.stringify(args || {}));
	});
}

function expandUserPath(inputPath) {
	if (typeof inputPath !== 'string') return '';
	const trimmed = inputPath.trim();
	if (trimmed === '~') return os.homedir();
	if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	return trimmed;
}

async function handleBrowseDirectory(args) {
	const raw = args.path ? expandUserPath(args.path) : os.homedir();
	const resolved = path.resolve(raw);
	if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
		throw new Error(`Directory not found: ${raw}`);
	}
	const entries = fs.readdirSync(resolved, { withFileTypes: true });
	const dirs = entries
		.filter((e) => e.isDirectory() && !e.name.startsWith('.'))
		.map((e) => ({
			name: e.name,
			path: path.join(resolved, e.name),
			has_oake: fs.existsSync(path.join(resolved, e.name, '.oake'))
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
	const parent = path.dirname(resolved);
	return {
		current: resolved,
		parent: parent !== resolved ? parent : null,
		has_oake: fs.existsSync(path.join(resolved, '.oake')),
		directories: dirs
	};
}

const RPC_COMMANDS = [
	'get_identity',
	'list_workspaces',
	'add_workspace',
	'remove_workspace',
	'scan_workspace',
	'anchor_files',
	'verify_bundle',
	'push_workspace'
];

const COMMAND_MAP = {
	...Object.fromEntries(RPC_COMMANDS.map((cmd) => [cmd, (args) => runRpc(cmd, args)])),
	browse_directory: handleBrowseDirectory,
	// Snapshot / proof / replay commands (and the folder list they hang off) are mocked in memory.
	...wrapMocks()
};

async function readJsonBody(req) {
	const chunks = [];
	for await (const chunk of req) {
		chunks.push(chunk);
	}
	const raw = Buffer.concat(chunks).toString('utf8').trim();
	if (!raw) return {};
	return JSON.parse(raw);
}

function sendJson(res, status, data) {
	const body = Buffer.from(`${JSON.stringify(data)}\n`, 'utf8');
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': body.length,
		'Cache-Control': 'no-store'
	});
	res.end(body);
}

function serveStatic(reqPath, res) {
	const cleanPath = reqPath === '/' ? '/index.html' : reqPath.split('?')[0];
	const resolved = path.resolve(UI_DIR, `.${cleanPath}`);
	if (!resolved.startsWith(UI_DIR + path.sep) && resolved !== path.join(UI_DIR, 'index.html')) {
		res.writeHead(403);
		res.end('Forbidden');
		return;
	}
	if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
		res.writeHead(404);
		res.end('Not found');
		return;
	}
	const ext = path.extname(resolved).toLowerCase();
	const content = fs.readFileSync(resolved);
	res.writeHead(200, {
		'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
		'Content-Length': content.length,
		'Cache-Control': 'no-store'
	});
	res.end(content);
}

// This server can read and sign local files, so it only answers its own page.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

function rejectReason(req, isApi) {
	// A foreign Host header means another domain was pointed at this machine.
	if (!ALLOWED_HOSTS.has(req.headers.host)) return [403, 'Host not allowed'];
	if (!isApi) return null;
	const origin = req.headers.origin;
	if (origin && origin !== `http://${req.headers.host}`) return [403, 'Origin not allowed'];
	if (req.method !== 'POST') return [405, 'Use POST'];
	// Other sites cannot send this content type without a preflight, which fails here.
	if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return [415, 'Use application/json'];
	return null;
}

const server = http.createServer(async (req, res) => {
	const rejected = rejectReason(req, (req.url || '').includes('/api/'));
	if (rejected) {
		sendJson(res, rejected[0], { error: rejected[1] });
		return;
	}
	const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

	if (url.pathname.startsWith('/api/')) {
		const cmd = decodeURIComponent(url.pathname.slice('/api/'.length));
		const handler = COMMAND_MAP[cmd];
		if (!handler) {
			sendJson(res, 404, { error: `Unknown IPC command: ${cmd}` });
			return;
		}
		try {
			const args = await readJsonBody(req);
			const result = await handler(args);
			sendJson(res, 200, result);
		} catch (err) {
			sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
		}
		return;
	}

	serveStatic(url.pathname, res);
});

server.listen(PORT, HOST, () => {
	console.log(`OAKe Desktop dev bridge running at http://${HOST}:${PORT}`);
	console.log(`Serving UI from ${UI_DIR}`);
	console.log(`OAKE_HOME=${getOakeHome()}`);
});
