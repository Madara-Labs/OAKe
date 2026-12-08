import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const REPO_ROOT = process.cwd();

let cachedBin: string | null = null;

export function getOakeBin(): string {
	if (cachedBin && fs.existsSync(cachedBin)) return cachedBin;
	if (process.env.OAKE_BIN && fs.existsSync(process.env.OAKE_BIN)) {
		cachedBin = process.env.OAKE_BIN;
		return cachedBin;
	}
	const ext = process.platform === 'win32' ? '.exe' : '';
	for (const profile of ['debug', 'release']) {
		const candidate = path.join(REPO_ROOT, 'target', profile, `oake${ext}`);
		if (fs.existsSync(candidate)) {
			cachedBin = candidate;
			return cachedBin;
		}
	}
	execFileSync('cargo', ['build', '-p', 'oake-cli'], { cwd: REPO_ROOT, stdio: 'inherit' });
	cachedBin = path.join(REPO_ROOT, 'target', 'debug', `oake${ext}`);
	return cachedBin;
}

export function execOake(
	args: string[],
	options: Partial<ExecFileSyncOptionsWithStringEncoding> = {}
): string {
	return execFileSync(getOakeBin(), args, {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		...options
	});
}

export function spawnOake(
	args: string[],
	options: Partial<SpawnSyncOptionsWithStringEncoding> = {}
) {
	return spawnSync(getOakeBin(), args, {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		...options
	});
}
