#!/usr/bin/env node
// Downloads and SHA-256 verifies the prebuilt native `oake` CLI binary matching the
// current OS/arch from the corresponding GitHub Release of Madara-Labs/OAKe.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REPO = 'Madara-Labs/OAKe';

export function getPackageVersion() {
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
	return String(pkg.version || '').trim();
}

export function resolveTargetTriple(platform = process.platform, arch = process.arch) {
	if (platform === 'darwin' && arch === 'arm64') {
		return { triple: 'aarch64-apple-darwin', archiveExt: 'tar.gz', binName: 'oake' };
	}
	if (platform === 'darwin' && arch === 'x64') {
		return { triple: 'x86_64-apple-darwin', archiveExt: 'tar.gz', binName: 'oake' };
	}
	if (platform === 'linux' && arch === 'x64') {
		return { triple: 'x86_64-unknown-linux-gnu', archiveExt: 'tar.gz', binName: 'oake' };
	}
	if (platform === 'win32' && arch === 'x64') {
		return { triple: 'x86_64-pc-windows-msvc', archiveExt: 'zip', binName: 'oake.exe' };
	}
	return null;
}

export function parseSha256Sums(text) {
	const map = new Map();
	for (const rawLine of String(text || '').split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
		if (match) {
			map.set(match[2].trim(), match[1].toLowerCase());
		}
	}
	return map;
}

export function getCacheBinPath(version = getPackageVersion(), platform = process.platform) {
	const binName = platform === 'win32' ? 'oake.exe' : 'oake';
	const baseCache =
		process.env.OAKE_CACHE_DIR ||
		(platform === 'win32'
			? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'oake')
			: path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'oake'));
	return path.join(baseCache, 'bin', `v${version}`, binName);
}

export function getVendorBinPath(platform = process.platform) {
	const binName = platform === 'win32' ? 'oake.exe' : 'oake';
	return path.join(ROOT, 'vendor', binName);
}

async function fetchBuffer(url, fetchImpl = globalThis.fetch) {
	const res = await fetchImpl(url, {
		redirect: 'follow',
		headers: { 'User-Agent': 'oake-npm-installer' }
	});
	if (!res.ok) {
		throw new Error(`HTTP ${res.status} fetching ${url}`);
	}
	return Buffer.from(await res.arrayBuffer());
}

function extractArchive(archivePath, destDir, archiveExt) {
	if (archiveExt === 'tar.gz') {
		const archiveDir = path.dirname(archivePath);
		const relDest = path.relative(archiveDir, destDir) || '.';
		const proc = spawnSync('tar', ['-xzf', path.basename(archivePath), '-C', relDest], {
			cwd: archiveDir,
			encoding: 'utf8'
		});
		if (proc.status !== 0) {
			throw new Error(`Failed to extract ${archivePath}: ${proc.stderr || proc.error?.message || 'tar error'}`);
		}
		return;
	}
	if (archiveExt === 'zip') {
		const proc = spawnSync(
			'powershell.exe',
			[
				'-NoProfile',
				'-Command',
				`Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
			],
			{ encoding: 'utf8' }
		);
		if (proc.status !== 0) {
			throw new Error(`Failed to extract ${archivePath}: ${proc.stderr || proc.error?.message || 'Expand-Archive error'}`);
		}
		return;
	}
	throw new Error(`Unsupported archive format: ${archiveExt}`);
}

export async function downloadAndVerifyBinary({
	version = getPackageVersion(),
	platform = process.platform,
	arch = process.arch,
	destPath = getVendorBinPath(platform),
	baseUrl = process.env.OAKE_DOWNLOAD_BASE_URL ||
		`https://github.com/${process.env.OAKE_RELEASE_REPO || DEFAULT_REPO}/releases/download/v${version}`,
	fetchImpl = globalThis.fetch
} = {}) {
	const target = resolveTargetTriple(platform, arch);
	if (!target) {
		throw new Error(
			`No prebuilt OAKe binary for ${platform}/${arch}. Build from source with: cargo install oake-cli`
		);
	}

	const assetName = `oake-cli-${target.triple}.${target.archiveExt}`;
	const cleanBase = String(baseUrl).replace(/\/+$/, '');
	const sumsBuf = await fetchBuffer(`${cleanBase}/SHA256SUMS.txt`, fetchImpl);
	const sums = parseSha256Sums(sumsBuf.toString('utf8'));
	const expectedHash = sums.get(assetName);
	if (!expectedHash) {
		throw new Error(`Release SHA256SUMS.txt does not list ${assetName}`);
	}

	const archiveBuf = await fetchBuffer(`${cleanBase}/${assetName}`, fetchImpl);
	const actualHash = crypto.createHash('sha256').update(archiveBuf).digest('hex');
	if (actualHash !== expectedHash) {
		throw new Error(
			`SHA-256 mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}`
		);
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-install-'));
	try {
		const archivePath = path.join(tmpDir, assetName);
		const extractDir = path.join(tmpDir, 'out');
		fs.mkdirSync(extractDir, { recursive: true });
		fs.writeFileSync(archivePath, archiveBuf);
		extractArchive(archivePath, extractDir, target.archiveExt);

		const extractedBin = path.join(extractDir, target.binName);
		if (!fs.existsSync(extractedBin)) {
			throw new Error(`Archive ${assetName} did not contain ${target.binName}`);
		}

		fs.mkdirSync(path.dirname(destPath), { recursive: true });
		const stagePath = `${destPath}.tmp-${process.pid}`;
		fs.copyFileSync(extractedBin, stagePath);
		if (platform !== 'win32') {
			fs.chmodSync(stagePath, 0o755);
		}
		fs.renameSync(stagePath, destPath);
		return destPath;
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const isPostinstall = process.argv.includes('--postinstall');
	if (process.env.OAKE_SKIP_DOWNLOAD === '1') {
		process.exit(0);
	}
	// Inside a local git checkout (with Cargo.toml), developers build via Cargo instead of downloading.
	if (isPostinstall && fs.existsSync(path.join(ROOT, 'Cargo.toml'))) {
		process.exit(0);
	}

	const destPath = isPostinstall ? getVendorBinPath() : getCacheBinPath();
	if (fs.existsSync(destPath)) {
		process.exit(0);
	}

	downloadAndVerifyBinary({ destPath }).catch((err) => {
		const msg = err instanceof Error ? err.message : String(err);
		if (isPostinstall) {
			console.warn(`[oake] Skipping prebuilt binary download (${msg}). Will fall back to PATH or retry on first run.`);
			process.exit(0);
		}
		console.error(`[oake] Binary download failed: ${msg}`);
		process.exit(1);
	});
}
