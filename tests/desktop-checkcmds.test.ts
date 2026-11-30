import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

await import('../desktop/ui/checkcmds.js');
const C = (globalThis as any).OakeCheckCommands;
const ID = '01M8EFNJMD75WTRD67KZY1BWGX';

describe('"Check it yourself" commands', () => {
	it('the first command unzips the proof from any folder and moves into it', { skip: process.platform === 'win32' }, () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-cmd-'));
		const src = path.join(home, "it's a $(touch pwned) folder");
		fs.mkdirSync(path.join(src, 'rfc3161'), { recursive: true });
		fs.writeFileSync(path.join(src, 'rfc3161', `${ID}-digicert-us.tsr`), 'x');
		execFileSync('zip', ['-qr', `${ID}.oake.zip`, 'rfc3161'], { cwd: src });
		const cmd = C.unzipCommand(path.join(src, `${ID}.oake.zip`), ID, 'MacIntel');
		const out = execFileSync('sh', ['-c', `${cmd} && ls rfc3161`], { cwd: home, env: { ...process.env, HOME: home }, encoding: 'utf8' });
		assert.match(out, new RegExp(`${ID}-digicert-us\\.tsr`));
		assert.ok(!fs.existsSync(path.join(home, 'pwned')));
	});

	it('uses PowerShell on Windows with the path quoted', () => {
		const cmd = C.unzipCommand("C:\\Users\\o'neil\\a.oake.zip", ID, 'Win32');
		assert.match(cmd, /^Expand-Archive -Force -LiteralPath 'C:\\Users\\o''neil\\a\.oake\.zip' /);
	});

	it('names only the timestamp files the proof actually has', () => {
		const cmds = C.timestampCommands('ab'.repeat(32), ID, ['digicert-us'], 'MacIntel');
		assert.equal(cmds.length, 1);
		assert.match(cmds[0], new RegExp(`-in rfc3161/${ID}-digicert-us\\.tsr -CAfile /etc/ssl/cert\\.pem$`));
		assert.match(C.timestampCommands('ab'.repeat(32), ID, ['x'], 'Linux x86_64')[0], /ca-certificates\.crt$/);
	});

	it('builds no command from values that are not plain identifiers', () => {
		assert.deepEqual(C.timestampCommands('ab'.repeat(32), ID, ['x; rm -rf ~'], 'MacIntel'), []);
		assert.deepEqual(C.timestampCommands('$(id)', ID, ['digicert-us'], 'MacIntel'), []);
		assert.equal(C.unzipCommand('/a.oake.zip', '"; id; "', 'MacIntel'), null);
	});

	it('gives Windows an OpenSSL command that uses certificates present on Windows', () => {
		const [cmd] = C.timestampCommands('ab'.repeat(32), ID, ['digicert-us'], 'Win32');
		assert.ok(cmd.startsWith("$env:OPENSSL_CONF='NUL'; "), cmd);
		assert.ok(cmd.includes('; openssl ts -verify '), cmd);
		// Where Git keeps its certificate file differs between versions, so the command searches for it.
		assert.ok(cmd.includes('Get-ChildItem "$env:ProgramFiles\\Git" -Recurse -Filter ca-bundle.crt'), cmd);
		assert.ok(cmd.endsWith('-CAfile $ca'), cmd);
		assert.doesNotMatch(cmd, /\/etc\/ssl\/cert\.pem/);
	});

	it('checks proof.ots against the digest, since the bundle holds no original file', () => {
		assert.equal(C.otsCommand('ab'.repeat(32)), `ots verify -d ${'ab'.repeat(32)} proof.ots`);
		assert.equal(C.otsCommand('$(id)'), null);
	});

	it('reads timestamp file names from the tokens a verification returned', () => {
		const tokens = [{ filename: `rfc3161/${ID}-certum-eu.tsr` }, { token_ref: `blob://tsr/${ID}-digicert-us.tsr` }, { filename: 'rfc3161/other.tsr' }];
		assert.deepEqual(C.tokenIds(tokens, ID), ['certum-eu', 'digicert-us']);
	});

	it('says the checks are optional, what they need, and which Windows shell to use', () => {
		const win = C.helpText('Win32');
		for (const part of [/optional/i, /PowerShell/, /not Command Prompt/, /Git for Windows/, /Bitcoin node/]) assert.match(win, part);
		assert.doesNotMatch(C.helpText('MacIntel'), /PowerShell|Git for Windows/);
	});

	it('Windows: the unpack and timestamp commands pass in Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-cmd-'));
		const id = '01M8ENMY3ZCSSKVNAR6649QPMV';
		const digest = '70d3c73df89626b20313e951a989ec8dfd41ac2009885cf692639f40ef3734a2';
		const script = [
			`Set-Variable -Name HOME -Value '${home}' -Force`,
			C.unzipCommand(path.resolve('tests/fixtures/sample.oake.zip'), id, 'Win32'),
			...C.timestampCommands(digest, id, ['certum-eu', 'digicert-us'], 'Win32')
		].join('\n');
		// CI starts this from PowerShell 7, whose module path would make Windows PowerShell load the wrong modules.
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'));
		const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env, encoding: 'utf8' });
		assert.equal(out.match(/Verification: OK/g)?.length, 2, out);
	});
});
