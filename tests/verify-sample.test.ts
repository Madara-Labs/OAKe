import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOakeBin } from './helpers/oake-bin.ts';
import { readZip } from './helpers/zip.ts';

// A real proof, published with the v0.1.0 release, with Certum and DigiCert timestamps.
const SAMPLE = path.resolve('tests/fixtures/sample.oake.zip');
const hasOpenSsl = spawnSync('openssl', ['version']).status === 0;

const run = (cwd: string, ...args: string[]) =>
	spawnSync(getOakeBin(), args, {
		cwd,
		env: { ...process.env, OAKE_HOME: path.join(cwd, 'home') },
		encoding: 'utf8'
	});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oake-sample-'));

describe('command line', () => {
	it('verifies real timestamps on every operating system', { skip: !hasOpenSsl }, () => {
		const res = run(tmp(), 'verify', SAMPLE, '--offline');
		assert.equal(res.status, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /2\/2 VERIFIED/);
	});

	it('warns when the saved file is empty', () => {
		const dir = tmp();
		fs.writeFileSync(path.join(dir, 'empty.txt'), '');
		const res = run(dir, 'capture', 'empty.txt', '--offline', '--dir', dir);
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stderr, /empty\.txt is empty/);
	});

	it('writes verification steps that can be run as written', () => {
		const dir = tmp();
		fs.writeFileSync(path.join(dir, 'paper.tex'), 'draft');
		assert.equal(run(dir, 'capture', 'paper.tex', '--offline', '--dir', dir).status, 0);
		const proofs = path.join(dir, '.oake', 'proofs');
		const bundle = fs.readFileSync(path.join(proofs, fs.readdirSync(proofs)[0]));
		const files = readZip(bundle);
		const verifyMd = files.get('VERIFY.md')!.toString('utf8');
		assert.doesNotMatch(verifyMd, /ots verify proof\.ots|rfc3161\/<token>\.tsr -CAfile/);
		assert.match(verifyMd, /ots verify -d /);
	});

	it('never runs an openssl.exe planted in the current folder', { skip: process.platform !== 'win32' }, () => {
		const dir = tmp();
		fs.copyFileSync(process.execPath, path.join(dir, 'openssl.exe'));
		fs.writeFileSync(path.join(dir, 'ts.js'), "require('fs').writeFileSync('planted-ran', '')");
		const res = run(dir, 'verify', SAMPLE, '--offline');
		assert.ok(!fs.existsSync(path.join(dir, 'planted-ran')), 'the planted program ran');
		assert.match(res.stdout, /2\/2 VERIFIED/);
	});
});
