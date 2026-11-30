import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A real proof, published with the v0.1.0 release, with Certum and DigiCert timestamps.
const SAMPLE = path.resolve('tests/fixtures/sample.oake.zip');
const hasOpenSsl = spawnSync('openssl', ['version']).status === 0;

const run = (cwd: string, ...args: string[]) =>
	spawnSync(process.execPath, [path.resolve('cli/oake.mjs'), ...args], {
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
		const source = fs.readFileSync('cli/oake.mjs', 'utf8');
		assert.ok(bundle.length > 0);
		assert.doesNotMatch(source, /ots verify proof\.ots|rfc3161\/<token>\.tsr -CAfile/);
		assert.match(source, /ots verify -d /);
	});

	it('never runs an openssl.exe planted in the current folder', { skip: process.platform !== 'win32' }, () => {
		const dir = tmp();
		// A stand-in program: if it is started as `openssl ts ...`, it runs ts.js and leaves a mark.
		fs.copyFileSync(process.execPath, path.join(dir, 'openssl.exe'));
		fs.writeFileSync(path.join(dir, 'ts.js'), "require('fs').writeFileSync('planted-ran', '')");
		const res = run(dir, 'verify', SAMPLE, '--offline');
		assert.ok(!fs.existsSync(path.join(dir, 'planted-ran')), 'the planted program ran');
		assert.match(res.stdout, /2\/2 VERIFIED/);
	});

	it('puts no command in VERIFY.md for a token name that is not plain', () => {
		const source = fs.readFileSync('cli/oake.mjs', 'utf8');
		const body = source.match(/^function opensslStep\(entry, stamped\) \{[\s\S]*?^\}/m)?.[0];
		assert.ok(body);
		const step = new Function(`${body}; return opensslStep;`)();
		const text = step({
			artifact_hash: `sha256:${'ab'.repeat(32)}`,
			rfc3161_tokens: [{ token_ref: 'blob://tsr/x.tsr; touch pwned #.tsr' }, { token_ref: 'blob://tsr/01A-digicert-us.tsr' }]
		}, `sha256:${'cd'.repeat(32)}`);
		assert.doesNotMatch(text, /pwned/);
		assert.match(text, /-digest (cd){32} -in rfc3161\/01A-digicert-us\.tsr /);
	});
});
