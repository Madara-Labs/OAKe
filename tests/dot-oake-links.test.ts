import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A folder's .oake can come from someone else, so the command-line tool must never follow
// a link planted there: not to append to or overwrite another file, not to write proofs
// into another folder, and not to read a device that never ends.

import { getOakeBin } from './helpers/oake-bin.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-links-'));
const home = path.join(root, 'home');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function run(dir: string, ...args: string[]) {
	return spawnSync(getOakeBin(), [...args, '--dir', dir], {
		cwd: dir,
		env: { ...process.env, OAKE_HOME: home },
		encoding: 'utf8',
		timeout: 20_000
	});
}

function folder(name: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'paper.tex'), 'draft');
	return dir;
}

describe('links planted in .oake', { skip: process.platform === 'win32' }, () => {
	it('does not append to a file that index.jsonl links to', () => {
		const victim = path.join(root, 'victim.txt');
		fs.writeFileSync(victim, 'keep me');
		const dir = folder('index-link');
		fs.mkdirSync(path.join(dir, '.oake', 'proofs'), { recursive: true });
		fs.symlinkSync(victim, path.join(dir, '.oake', 'index.jsonl'));
		const res = run(dir, 'capture', 'paper.tex', '--offline');
		assert.notEqual(res.status, 0, res.stdout);
		assert.match(res.stderr, /link to another place/);
		assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me');
	});

	it('does not read a device that index.jsonl links to', () => {
		const dir = folder('index-device');
		fs.mkdirSync(path.join(dir, '.oake'));
		fs.symlinkSync('/dev/zero', path.join(dir, '.oake', 'index.jsonl'));
		const res = run(dir, 'log');
		assert.equal(res.error, undefined, 'finished without being killed');
		assert.notEqual(res.status, 0);
		assert.match(res.stderr, /link to another place/);
	});

	for (const link of ['.oake', '.oake/proofs']) {
		it(`does not write proofs through a linked ${link}`, () => {
			const outside = path.join(root, `outside-${link.replace(/\W/g, '')}`);
			fs.mkdirSync(outside);
			const dir = folder(`linked-${link.replace(/\W/g, '')}`);
			if (link === '.oake/proofs') fs.mkdirSync(path.join(dir, '.oake'));
			fs.symlinkSync(outside, path.join(dir, link));
			const res = run(dir, 'capture', 'paper.tex', '--offline');
			assert.notEqual(res.status, 0, res.stdout);
			assert.deepEqual(fs.readdirSync(outside), []);
		});
	}

	it('still saves in a normal folder', () => {
		const dir = folder('normal');
		const res = run(dir, 'capture', 'paper.tex', '--offline');
		assert.equal(res.status, 0, res.stderr);
		assert.equal(fs.readdirSync(path.join(dir, '.oake', 'proofs')).filter((n) => n.endsWith('.oake.zip')).length, 1);
		assert.equal(fs.readFileSync(path.join(dir, '.oake', 'index.jsonl'), 'utf8').trim().split('\n').length, 1);
	});
});
