#!/usr/bin/env node
// Thin launcher that runs the compiled native `oake` CLI binary (crates/oake-cli -> oake-core).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = process.platform === 'win32' ? '.exe' : '';

function resolveBin() {
	if (process.env.OAKE_BIN && fs.existsSync(process.env.OAKE_BIN)) {
		return process.env.OAKE_BIN;
	}
	for (const profile of ['release', 'debug']) {
		const candidate = path.join(root, 'target', profile, `oake${ext}`);
		if (fs.existsSync(candidate)) return candidate;
	}
	if (fs.existsSync(path.join(root, 'Cargo.toml'))) {
		execFileSync('cargo', ['build', '-p', 'oake-cli'], { cwd: root, stdio: 'inherit' });
		return path.join(root, 'target', 'debug', `oake${ext}`);
	}
	return `oake${ext}`;
}

const res = spawnSync(resolveBin(), process.argv.slice(2), { stdio: 'inherit' });
if (res.error) {
	console.error(`Failed to launch oake binary: ${res.error.message}`);
	process.exit(1);
}
process.exit(res.status ?? 1);
