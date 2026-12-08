#!/usr/bin/env node
// Thin launcher that runs the compiled native `oake` CLI binary (crates/oake-cli -> oake-core).
// Resolution order:
//   1. OAKE_BIN environment variable
//   2. Local Cargo build inside a git checkout (target/release or target/debug)
//   3. Downloaded binary in package vendor/ (installed via npm postinstall)
//   4. Downloaded binary in user cache (~/.cache/oake/bin/v<version>/oake)
//   5. Auto-build via Cargo if inside a git checkout (Cargo.toml present)
//   6. On-demand download + SHA-256 verification from GitHub Releases (when installed via npm/npx)
//   7. `oake` on PATH
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	downloadAndVerifyBinary,
	getCacheBinPath,
	getVendorBinPath
} from './install-bin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = process.platform === 'win32' ? '.exe' : '';

async function resolveBin() {
	if (process.env.OAKE_BIN && fs.existsSync(process.env.OAKE_BIN)) {
		return process.env.OAKE_BIN;
	}
	for (const profile of ['release', 'debug']) {
		const candidate = path.join(root, 'target', profile, `oake${ext}`);
		if (fs.existsSync(candidate)) return candidate;
	}

	const vendorBin = getVendorBinPath();
	if (fs.existsSync(vendorBin)) return vendorBin;

	const cacheBin = getCacheBinPath();
	if (fs.existsSync(cacheBin)) return cacheBin;

	if (fs.existsSync(path.join(root, 'Cargo.toml'))) {
		execFileSync('cargo', ['build', '-p', 'oake-cli'], { cwd: root, stdio: 'inherit' });
		return path.join(root, 'target', 'debug', `oake${ext}`);
	}

	if (process.env.OAKE_SKIP_DOWNLOAD !== '1') {
		try {
			return await downloadAndVerifyBinary({ destPath: cacheBin });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`[oake] Could not download prebuilt binary (${msg}); trying 'oake' on PATH...`);
		}
	}

	return `oake${ext}`;
}

const bin = await resolveBin();
const res = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit' });
if (res.error) {
	console.error(
		`Failed to launch oake binary (${bin}): ${res.error.message}\n` +
			`Install native CLI via Homebrew (brew install madara-labs/tap/oake), Cargo (cargo install oake-cli), or GitHub Releases.`
	);
	process.exit(1);
}
process.exit(res.status ?? 1);
