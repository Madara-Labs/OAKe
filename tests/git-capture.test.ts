import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getOakeBin } from './helpers/oake-bin.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-git-capture-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Only the repository's own settings count, not those of whoever runs the tests.
const env = {
	...process.env,
	OAKE_HOME: path.join(root, 'home'),
	GIT_CONFIG_GLOBAL: path.join(root, 'no-gitconfig'),
	GIT_CONFIG_NOSYSTEM: '1'
};

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

let count = 0;
function makeRepo(files: Record<string, string>) {
	const dir = path.join(root, `repo${count++}`);
	fs.mkdirSync(dir);
	const git = (...args: string[]) =>
		execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'core.autocrlf=false', ...args], {
			cwd: dir,
			env,
			encoding: 'utf8'
		}).trim();
	const write = (name: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	};
	const commit = (changes: Record<string, string>) => {
		for (const [name, text] of Object.entries(changes)) write(name, text);
		git('add', '-A', '-f', ...Object.keys(changes));
		git('commit', '-q', '-m', 'work');
		return git('rev-parse', 'HEAD');
	};
	git('init', '-q');
	const oake = (args: string[], cwd = dir) => spawnSync(getOakeBin(), args, { cwd, env, encoding: 'utf8' });
	return { dir, git, write, commit, oake, first: commit(files) };
}

/** What a capture would record, as { path: file fingerprint }. */
function recorded(proc: { status: number | null; stdout: string; stderr: string }) {
	assert.equal(proc.status, 0, proc.stderr);
	const parsed = JSON.parse(proc.stdout);
	return Object.fromEntries(
		[parsed].flat().map((p: any) => [p.metadata.path_hint, p.artifact_hash.replace('sha256:', '')])
	);
}
const DRY = ['--dry-run', '--plain-paths'];

describe('oake capture --commit', () => {
	it('records the files of that commit, not the ones in the folder now', () => {
		const repo = makeRepo({ 'paper.tex': 'first', 'src/a.py': 'a', 'removed.txt': 'gone later' });
		repo.git('rm', '-q', 'removed.txt');
		const second = repo.commit({ 'paper.tex': 'second' });
		repo.write('paper.tex', 'not committed');
		repo.write('untracked.txt', 'private');
		repo.write('staged.txt', 'staged');
		repo.git('add', 'staged.txt');

		assert.deepEqual(recorded(repo.oake(['capture', '--commit', second, ...DRY])), {
			'paper.tex': sha256('second'),
			'src/a.py': sha256('a')
		});
		assert.deepEqual(recorded(repo.oake(['capture', '--commit', repo.first.slice(0, 10), ...DRY])), {
			'paper.tex': sha256('first'),
			'src/a.py': sha256('a'),
			'removed.txt': sha256('gone later')
		});
	});

	it('saves proofs that match the committed file', () => {
		const repo = makeRepo({ 'paper.tex': 'committed' });
		repo.write('paper.tex', 'changed since');
		const captured = repo.oake(['capture', '--commit', 'HEAD', '--offline']);
		assert.equal(captured.status, 0, captured.stderr);
		const [proof] = fs.readdirSync(path.join(repo.dir, '.oake', 'proofs'));
		const verify = () =>
			JSON.parse(
				repo.oake(['verify', path.join('.oake', 'proofs', proof), '--file', 'paper.tex', '--offline', '--json']).stdout
			).file_match;
		assert.equal(verify(), false);
		repo.git('checkout', '-q', '--', 'paper.tex');
		assert.equal(verify(), true);
	});

	it('takes one file or folder, also one deleted since', () => {
		const repo = makeRepo({ 'a.txt': 'a', 'sub/b.txt': 'b', 'sub/deep/c.txt': 'c' });
		fs.rmSync(path.join(repo.dir, 'sub'), { recursive: true });
		const at = (target: string) => recorded(repo.oake(['capture', target, '--commit', 'HEAD', ...DRY]));
		assert.deepEqual(at('sub/b.txt'), { 'sub/b.txt': sha256('b') });
		assert.deepEqual(at('sub'), { 'sub/b.txt': sha256('b'), 'sub/deep/c.txt': sha256('c') });
	});

	it('skips what a folder capture skips, by the ignore files of that commit', () => {
		const repo = makeRepo({
			'keep.txt': 'k',
			'notes.log': 'l',
			'.oakeignore': 'secret.txt\n',
			'secret.txt': 's',
			'node_modules/x.js': 'x',
			'.oake/proofs/old.oake.zip': 'z',
			'sub/.oakeignore': 'inner.txt\n',
			'sub/inner.txt': 'i',
			'sub/other.txt': 'o'
		});
		repo.write('.oakeignore', 'keep.txt\n');
		assert.deepEqual(Object.keys(recorded(repo.oake(['capture', '--commit', 'HEAD', ...DRY]))).sort(), [
			'.oakeignore',
			'keep.txt',
			'sub/.oakeignore',
			'sub/other.txt'
		]);
	});

	it('works from a linked worktree', () => {
		const repo = makeRepo({ 'a.txt': 'a' });
		const linked = path.join(root, 'linked');
		repo.git('worktree', 'add', '-q', linked);
		fs.writeFileSync(path.join(linked, 'a.txt'), 'changed');
		assert.deepEqual(recorded(repo.oake(['capture', '--commit', 'HEAD', ...DRY], linked)), { 'a.txt': sha256('a') });
	});

	it('records the real content of Git LFS files, and says so when it is missing', () => {
		const content = 'large file';
		const oid = sha256(content);
		const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`;
		const repo = makeRepo({ 'big.bin': pointer });
		const capture = () => repo.oake(['capture', '--commit', 'HEAD', ...DRY]);

		const missing = capture();
		assert.deepEqual(recorded(missing), { 'big.bin': sha256(pointer) });
		assert.match(missing.stderr, /big\.bin.*Git LFS/);

		const store = path.join(repo.dir, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4));
		fs.mkdirSync(store, { recursive: true });
		fs.writeFileSync(path.join(store, oid), content);
		const present = capture();
		assert.deepEqual(recorded(present), { 'big.bin': oid });
		assert.equal(present.stderr, '');

		fs.writeFileSync(path.join(store, oid), 'damaged');
		assert.deepEqual(recorded(capture()), { 'big.bin': sha256(pointer) });
	});

	it('refuses a commit, file or folder it cannot find, and records nothing', () => {
		const repo = makeRepo({ 'a.txt': 'a' });
		const plain = path.join(root, 'plain');
		fs.mkdirSync(plain);
		fs.writeFileSync(path.join(plain, 'a.txt'), 'a');
		for (const [args, cwd, message] of [
			[['--commit', '0123456789abcdef0123456789abcdef01234567'], repo.dir, /commit/i],
			[['--commit'], repo.dir, /--commit/],
			[['--commit', ''], repo.dir, /--commit/],
			[['missing.txt', '--commit', 'HEAD'], repo.dir, /missing\.txt/],
			[['--commit', 'HEAD'], plain, /git repository/i]
		] as Array<[string[], string, RegExp]>) {
			const proc = repo.oake(['capture', ...args, '--offline'], cwd);
			assert.equal(proc.status, 1, `${args.join(' ')}: ${proc.stdout}`);
			assert.match(proc.stderr, message);
			assert.equal(fs.existsSync(path.join(cwd, '.oake')), false);
		}
	});
});

describe('a repository format only git itself can read', () => {
	const make = (option: string) => {
		const dir = path.join(root, `repo${count++}`);
		const git = (...args: string[]) =>
			spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir, env, encoding: 'utf8' });
		fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
		if (git('init', '-q', option).status !== 0) return null;
		fs.writeFileSync(path.join(dir, 'a.txt'), 'committed');
		fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'b');
		git('add', '-A');
		assert.equal(git('commit', '-q', '-m', 'one').status, 0);
		fs.writeFileSync(path.join(dir, 'a.txt'), 'changed since');
		return { dir, oake: (...args: string[]) => spawnSync(getOakeBin(), args, { cwd: dir, env, encoding: 'utf8' }) };
	};

	it('captures commits of a reftable repository', (t) => {
		const repo = make('--ref-format=reftable');
		if (!repo) return t.skip('this git has no reftable');
		assert.deepEqual(recorded(repo.oake('capture', '--commit', 'HEAD', ...DRY)), {
			'a.txt': sha256('committed'),
			'sub/b.txt': sha256('b')
		});
		assert.deepEqual(recorded(repo.oake('capture', 'sub/b.txt', '--commit', 'HEAD', ...DRY)), { 'sub/b.txt': sha256('b') });
		assert.match(repo.oake('capture', '--commit', 'no-such-commit', ...DRY).stderr, /Can't read commit/);
		const installed = repo.oake('install', '--git');
		assert.equal(installed.status, 0);
		assert.equal(installed.stderr, '');
	});

	it('warns on install when the hook could not capture anything', (t) => {
		const repo = make('--object-format=sha256');
		if (!repo) return t.skip('this git has no sha256');
		assert.equal(repo.oake('capture', '--commit', 'HEAD', ...DRY).status, 1);
		const installed = repo.oake('install', '--git');
		assert.equal(installed.status, 0);
		assert.match(installed.stderr, /Warning: .*commits/);
	});
});

describe('oake install --git', () => {
	const hookOf = (dir: string) => path.join(dir, '.git', 'hooks', 'post-commit');

	it('leaves an existing hook alone and shows the lines to add', () => {
		const repo = makeRepo({ 'a.txt': 'a' });
		const lfs = '#!/bin/sh\ngit lfs post-commit "$@"\n';
		fs.mkdirSync(path.dirname(hookOf(repo.dir)), { recursive: true });
		fs.writeFileSync(hookOf(repo.dir), lfs, { mode: 0o755 });

		const refused = repo.oake(['install', '--git']);
		assert.equal(refused.status, 1);
		assert.equal(fs.readFileSync(hookOf(repo.dir), 'utf8'), lfs);
		assert.match(refused.stderr, /already/);

		// Following the advice works, and a second install then has nothing to do.
		const lines = refused.stderr.slice(refused.stderr.indexOf('OAKE_BIN="oake"'));
		assert.match(lines, /capture --source git-hook --commit/);
		const merged = lfs + lines;
		fs.writeFileSync(hookOf(repo.dir), merged);
		assert.equal(spawnSync('bash', ['-n', hookOf(repo.dir)]).status, 0);
		const again = repo.oake(['install', '--git']);
		assert.equal(again.status, 0, again.stderr);
		assert.equal(fs.readFileSync(hookOf(repo.dir), 'utf8'), merged);
	});

	it('refreshes its own hook but keeps one the user added to', () => {
		const repo = makeRepo({ 'a.txt': 'a' });
		assert.equal(repo.oake(['install', '--git']).status, 0);
		const ours = fs.readFileSync(hookOf(repo.dir), 'utf8');

		fs.writeFileSync(hookOf(repo.dir), ours.replace(/OAKE_BIN="(?!oake")[^"]*"/, 'OAKE_BIN="/old/place/oake"'));
		assert.equal(repo.oake(['install', '--git']).status, 0);
		assert.equal(fs.readFileSync(hookOf(repo.dir), 'utf8'), ours);

		const extended = `${ours}echo mine\n`;
		fs.writeFileSync(hookOf(repo.dir), extended);
		assert.equal(repo.oake(['install', '--git']).status, 0);
		assert.equal(fs.readFileSync(hookOf(repo.dir), 'utf8'), extended);
	});

	it('does not write through a linked hook', { skip: process.platform === 'win32' }, () => {
		const repo = makeRepo({ 'a.txt': 'a' });
		const target = path.join(root, 'shared-hook');
		fs.mkdirSync(path.dirname(hookOf(repo.dir)), { recursive: true });
		fs.symlinkSync(target, hookOf(repo.dir));
		assert.equal(repo.oake(['install', '--git']).status, 1);
		assert.equal(fs.existsSync(target), false);
	});
});
