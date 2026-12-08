import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILES = [
	'package.json',
	'Cargo.toml',
	'crates/oake-cli/Cargo.toml',
	'desktop/src-tauri/tauri.conf.json',
	'Cargo.lock',
	'integrations/jupyter/pyproject.toml',
	'integrations/vscode/package.json',
	'integrations/obsidian/manifest.json',
	'packaging/homebrew/oake.rb'
];
const script = path.resolve('scripts/set-version.mjs');

function copy() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-version-'));
	for (const f of [...FILES, 'scripts/set-version.mjs']) {
		fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
		if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, f));
	}
	const run = (args: string[], input?: string) =>
		spawnSync(process.execPath, [path.join(dir, 'scripts/set-version.mjs'), ...args], {
			encoding: 'utf8',
			input
		});
	return { dir, run, read: (f: string) => fs.readFileSync(path.join(dir, f), 'utf8') };
}

describe('release version', () => {
	it('is the same in every file of this repository', () => {
		const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
	});

	it('is changed in every file at once, leaving dependencies alone', () => {
		const { run, read } = copy();
		const before = FILES.map(read);
		assert.equal(run(['9.8.7']).status, 0);
		assert.equal(run(['--check', '9.8.7']).stdout.trim(), '9.8.7');
		FILES.forEach((f, i) => {
			const changed = read(f).split('\n').filter((line, n) => line !== before[i].split('\n')[n]);
			const expectedChanges = f === 'Cargo.lock' ? 3 : 1;
			assert.equal(changed.length, expectedChanges, `${f}: ${changed.join(' | ')}`);
		});
	});

	it('fails when a tag or one file disagrees, and refuses malformed versions', () => {
		const { dir, run, read } = copy();
		assert.equal(run(['--check', '9.9.9']).status, 1);
		for (const bad of ['v1.0.0', '1.0', '1.0.0; id']) assert.equal(run([bad]).status, 1);
		const conf = 'desktop/src-tauri/tauri.conf.json';
		fs.writeFileSync(path.join(dir, conf), read(conf).replace(/"version": "[^"]+"/, '"version": "7.0.0"'));
		const result = run(['--check']);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /tauri\.conf\.json/);
	});

	it('computes the next release version from existing tags and releases', () => {
		const { run } = copy();
		assert.equal(run(['0.1.2']).status, 0);

		// Already released -> auto-bump patch
		let res = run(['--next'], 'v0.1.0\nv0.1.1\nv0.1.2\n');
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), '0.1.3');

		// Higher existing tags (numeric semver ordering, ignoring non-semver tags) -> bump past highest
		res = run(['--next'], 'nightly\nv0.1.2\nv0.1.9\nv0.1.10\nrefs/tags/v0.1.10^{}\n');
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), '0.1.11');

		// No existing tags -> keep current version
		res = run(['--next'], '');
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), '0.1.2');

		// Version manually bumped in PR -> keep manual version without bumping again
		assert.equal(run(['0.2.0']).status, 0);
		res = run(['--next'], 'v0.1.0\nv0.1.1\nv0.1.2\n');
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), '0.2.0');
	});
});
