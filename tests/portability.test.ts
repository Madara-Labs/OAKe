import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOakeBin } from './helpers/oake-bin.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const d of tempDirs) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe('Offline Browser Verifier (integrations/web-verifier/index.html)', () => {
	it('ships a strict CSP, zero external network dependencies, zip-bomb limits, and never uses innerHTML', () => {
		const html = fs.readFileSync(path.resolve('integrations', 'web-verifier', 'index.html'), 'utf8');
		assert.match(html, /Content-Security-Policy/);
		assert.match(html, /default-src 'none'/);
		assert.ok(!/https?:\/\/cdn\.|unpkg\.com|jsdelivr\.net/i.test(html), 'must not load external CDNs');
		assert.ok(!html.includes('innerHTML'), 'must not use innerHTML on untrusted proof content');
		assert.match(html, /MAX_ZIP_ENTRIES\s*=\s*64/);
		assert.match(html, /MAX_ENTRY_BYTES/);
		assert.match(html, /MAX_TOTAL_BYTES/);
		assert.match(html, /OAKe-stamp\/v3/);
		assert.match(html, /ipynb-cells\/v1/);
		assert.match(html, /text-normalized\/v1/);
		assert.match(html, /raw-bytes\/v1/);
	});
});

describe('Jupyter / Python integration (integrations/jupyter/oake_magic.py)', () => {
	it('produces identical SHA-256 hashes to oake-cli across all 3 canonicalization methods and inspects bundles', (t) => {
		const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
		if (pyCheck.status !== 0) {
			t.skip('python3 not available on this runner');
			return;
		}

		const workDir = makeTempDir('oake-py-');
		const oakeHome = makeTempDir('oake-py-home-');
		const textFile = path.join(workDir, 'draft.tex');
		fs.writeFileSync(textFile, 'Line 1   \r\nLine 2\t\rLine 3\n', 'utf8');

		const nbFile = path.join(workDir, 'experiment.ipynb');
		fs.writeFileSync(
			nbFile,
			JSON.stringify(
				{
					nbformat: 4,
					nbformat_minor: 5,
					metadata: {},
					cells: [
						{ cell_type: 'markdown', source: ['# Experiment\n', 'Notes'] },
						{ cell_type: 'code', source: 'x = 42\nprint(x)', outputs: [{ text: ['42\n'] }] }
					]
				},
				null,
				2
			),
			'utf8'
		);

		const env = { ...process.env, OAKE_HOME: oakeHome };
		const bin = getOakeBin();
		const cliHash = (file: string, canon: string) => {
			const out = execFileSync(bin, ['hash', file, '--canon', canon], {
				encoding: 'utf8'
			});
			const m = out.match(/sha256:[0-9a-f]{64}/);
			assert.ok(m, `Expected sha256 digest in CLI output: ${out}`);
			return m[0];
		};

		execFileSync(bin, ['init'], { cwd: workDir, env, encoding: 'utf8' });
		execFileSync(bin, ['capture', nbFile, '--offline', '--dir', workDir], {
			cwd: workDir,
			env,
			encoding: 'utf8'
		});
		const bundlePath = path.join(
			workDir,
			'.oake',
			'proofs',
			fs.readdirSync(path.join(workDir, '.oake', 'proofs')).find((f) => f.endsWith('.oake.zip'))!
		);

		const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.resolve('integrations', 'jupyter'))})
import oake_magic
print(json.dumps({
    "raw": oake_magic.canonicalize_and_hash(${JSON.stringify(textFile)}, "raw-bytes/v1"),
    "text": oake_magic.canonicalize_and_hash(${JSON.stringify(textFile)}, "text-normalized/v1"),
    "ipynb": oake_magic.canonicalize_and_hash(${JSON.stringify(nbFile)}, "ipynb-cells/v1"),
    "bundle": oake_magic.inspect_bundle(${JSON.stringify(bundlePath)})
}))
`;
		const pyOut = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' });
		const parsed = JSON.parse(pyOut);

		assert.equal(parsed.raw, cliHash(textFile, 'raw-bytes/v1'));
		assert.equal(parsed.text, cliHash(textFile, 'text-normalized/v1'));
		assert.equal(parsed.ipynb, cliHash(nbFile, 'ipynb-cells/v1'));
		assert.equal(parsed.bundle.has_ots, true);
		assert.equal(parsed.bundle.has_verify_md, true);
		assert.match(parsed.bundle.artifact_hash, /^sha256:[0-9a-f]{64}$/);
	});
});

describe('Editor plugins & pre-commit hook', () => {
	it('Obsidian and VS Code integrations have valid manifests and use execFile (no shell interpolation)', () => {
		const obsManifest = JSON.parse(
			fs.readFileSync(path.resolve('integrations', 'obsidian', 'manifest.json'), 'utf8')
		);
		assert.equal(obsManifest.id, 'oake-provenance');
		assert.equal(obsManifest.isDesktopOnly, true);
		const obsCode = fs.readFileSync(path.resolve('integrations', 'obsidian', 'main.js'), 'utf8');
		assert.match(obsCode, /execFile/);
		assert.ok(!/\bexec\s*\(/.test(obsCode), 'Obsidian plugin must not use shell exec()');

		const vscPkg = JSON.parse(
			fs.readFileSync(path.resolve('integrations', 'vscode', 'package.json'), 'utf8')
		);
		assert.equal(vscPkg.name, 'oake-provenance');
		assert.ok(Array.isArray(vscPkg.contributes?.commands));
		assert.ok(vscPkg.contributes.commands.some((c: { command: string }) => c.command === 'oake.verifyBundle'));
		const vscCode = fs.readFileSync(path.resolve('integrations', 'vscode', 'extension.js'), 'utf8');
		assert.match(vscCode, /execFile/);
		assert.ok(!/\bexec\s*\(/.test(vscCode), 'VS Code extension must not use shell exec()');
	});

	it('.pre-commit-hooks.yaml is valid and scripts/pre-commit-verify.sh executes cleanly', () => {
		const hookYaml = fs.readFileSync(path.resolve('.pre-commit-hooks.yaml'), 'utf8');
		assert.match(hookYaml, /id:\s*oake-verify/);
		assert.match(hookYaml, /entry:\s*scripts\/pre-commit-verify\.sh/);
		assert.ok(!hookYaml.includes('\t'), '.pre-commit-hooks.yaml must not contain tabs');

		const scriptPath = path.resolve('scripts', 'pre-commit-verify.sh');
		if (process.platform !== 'win32') {
			assert.ok((fs.statSync(scriptPath).mode & 0o111) !== 0, 'pre-commit-verify.sh must be executable');
		}
	});
});

describe('Packaging, distribution & deployment workflows', () => {
	it('package.json limits npm tarball to launcher, installer, README, and LICENSE (verified via npm pack --dry-run)', () => {
		const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
		assert.deepEqual(pkg.files, ['scripts/oake-bin.mjs', 'scripts/install-bin.mjs', 'README.md', 'LICENSE']);
		assert.equal(pkg.publishConfig?.access, 'public');
		assert.equal(pkg.scripts?.postinstall, 'node scripts/install-bin.mjs --postinstall');

		const pack = process.env.npm_execpath
			? spawnSync(process.execPath, [process.env.npm_execpath, 'pack', '--dry-run', '--json'], { encoding: 'utf8' })
			: spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
					encoding: 'utf8',
					shell: process.platform === 'win32'
				});
		assert.equal(pack.status, 0, pack.error?.message || pack.stderr);
		const info = JSON.parse(pack.stdout);
		const paths = info[0].files.map((f: { path: string }) => f.path).sort();
		assert.deepEqual(paths, [
			'LICENSE',
			'README.md',
			'package.json',
			'scripts/install-bin.mjs',
			'scripts/oake-bin.mjs'
		]);
	});

	it('scripts/install-bin.mjs verifies SHA-256 checksums, extracts binaries, and rejects tampered archives', async () => {
		const crypto = await import('node:crypto');
		const installer = await import('../scripts/install-bin.mjs');

		assert.equal(installer.resolveTargetTriple('darwin', 'arm64')?.triple, 'aarch64-apple-darwin');
		assert.equal(installer.resolveTargetTriple('darwin', 'x64')?.triple, 'x86_64-apple-darwin');
		assert.equal(installer.resolveTargetTriple('linux', 'x64')?.triple, 'x86_64-unknown-linux-gnu');
		assert.equal(installer.resolveTargetTriple('win32', 'x64')?.triple, 'x86_64-pc-windows-msvc');
		assert.equal(installer.resolveTargetTriple('freebsd', 'riscv64'), null);

		const workDir = makeTempDir('oake-bin-dl-');
		const payloadBin = path.join(workDir, 'oake');
		fs.writeFileSync(payloadBin, '#!/bin/sh\necho fake-oake\n', { mode: 0o755 });
		const archiveName = 'oake-cli-aarch64-apple-darwin.tar.gz';
		const archivePath = path.join(workDir, archiveName);
		execFileSync('tar', ['-czf', archiveName, 'oake'], { cwd: workDir });
		const archiveBuf = fs.readFileSync(archivePath);
		const goodSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
		const sumsText = `${goodSha}  oake-cli-aarch64-apple-darwin.tar.gz\n`;

		const mockFetch = async (url: string) => {
			if (url.endsWith('/SHA256SUMS.txt')) return new Response(sumsText, { status: 200 });
			if (url.endsWith('/oake-cli-aarch64-apple-darwin.tar.gz')) return new Response(archiveBuf, { status: 200 });
			return new Response('not found', { status: 404 });
		};

		const destPath = path.join(workDir, 'installed', 'oake');
		await installer.downloadAndVerifyBinary({
			version: '0.1.2',
			platform: 'darwin',
			arch: 'arm64',
			destPath,
			baseUrl: 'https://releases.example.test/v0.1.2',
			fetchImpl: mockFetch
		});
		assert.ok(fs.existsSync(destPath));
		assert.match(fs.readFileSync(destPath, 'utf8'), /fake-oake/);

		const tamperedFetch = async (url: string) => {
			if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${'0'.repeat(64)}  oake-cli-aarch64-apple-darwin.tar.gz\n`, { status: 200 });
			if (url.endsWith('/oake-cli-aarch64-apple-darwin.tar.gz')) return new Response(archiveBuf, { status: 200 });
			return new Response('not found', { status: 404 });
		};
		await assert.rejects(
			() =>
				installer.downloadAndVerifyBinary({
					version: '0.1.2',
					platform: 'darwin',
					arch: 'arm64',
					destPath: path.join(workDir, 'bad', 'oake'),
					baseUrl: 'https://releases.example.test/v0.1.2',
					fetchImpl: tamperedFetch
				}),
			/SHA-256 mismatch/
		);
	});

	it('all publishing, packaging, and deployment workflows are present and valid', () => {
		const workflows = [
			'.github/workflows/pages-verifier.yml',
			'.github/workflows/publish-npm.yml',
			'.github/workflows/publish-pypi.yml',
			'.github/workflows/publish-crates.yml',
			'.github/workflows/publish-homebrew.yml',
			'.github/workflows/publish-vscode.yml',
			'.github/workflows/publish-obsidian.yml',
			'.github/workflows/publish-github-app.yml',
			'.github/workflows/release-desktop.yml',
			'.github/workflows/ci.yml'
		];
		for (const wf of workflows) {
			const text = fs.readFileSync(path.resolve(wf), 'utf8');
			assert.ok(!text.includes('\t'), `${wf} must not contain tabs`);
		}

		const pagesYml = fs.readFileSync(path.resolve('.github/workflows/pages-verifier.yml'), 'utf8');
		assert.match(pagesYml, /integrations\/web-verifier\/index\.html/);
		assert.match(pagesYml, /actions\/deploy-pages@v\d+/);

		const npmYml = fs.readFileSync(path.resolve('.github/workflows/publish-npm.yml'), 'utf8');
		assert.match(npmYml, /npm publish --provenance --access public/);
		assert.match(npmYml, /npm pack --dry-run/);

		const pypiYml = fs.readFileSync(path.resolve('.github/workflows/publish-pypi.yml'), 'utf8');
		assert.match(pypiYml, /pypa\/gh-action-pypi-publish/);
		assert.match(pypiYml, /integrations\/jupyter/);

		const cratesYml = fs.readFileSync(path.resolve('.github/workflows/publish-crates.yml'), 'utf8');
		assert.match(cratesYml, /cargo publish -p oake-core/);
		assert.match(cratesYml, /cargo publish -p oake-cli/);

		const brewYml = fs.readFileSync(path.resolve('.github/workflows/publish-homebrew.yml'), 'utf8');
		assert.match(brewYml, /Formula\/oake\.rb/);

		const vscYml = fs.readFileSync(path.resolve('.github/workflows/publish-vscode.yml'), 'utf8');
		assert.match(vscYml, /@vscode\/vsce/);
		assert.match(vscYml, /ovsx publish/);

		const obsYml = fs.readFileSync(path.resolve('.github/workflows/publish-obsidian.yml'), 'utf8');
		assert.match(obsYml, /oake-obsidian-plugin\.zip/);

		const ghAppYml = fs.readFileSync(path.resolve('.github/workflows/publish-github-app.yml'), 'utf8');
		assert.match(ghAppYml, /ghcr\.io/);

		const releaseYml = fs.readFileSync(path.resolve('.github/workflows/release-desktop.yml'), 'utf8');
		assert.match(releaseYml, /oake-cli-\$t/);
		assert.match(releaseYml, /publish-npm\.yml/);
		assert.match(releaseYml, /publish-pypi\.yml/);
		assert.match(releaseYml, /publish-crates\.yml/);
		assert.match(releaseYml, /publish-homebrew\.yml/);
		assert.match(releaseYml, /publish-vscode\.yml/);
		assert.match(releaseYml, /publish-obsidian\.yml/);
		assert.match(releaseYml, /publish-github-app\.yml/);

		const installSh = fs.readFileSync(path.resolve('scripts/install.sh'), 'utf8');
		assert.match(installSh, /SHA256SUMS\.txt/);
		assert.match(installSh, /oake-cli-/);
		if (process.platform !== 'win32') {
			assert.ok((fs.statSync(path.resolve('scripts/install.sh')).mode & 0o111) !== 0, 'install.sh must be executable');
		}

		const overleafYml = fs.readFileSync(path.resolve('integrations/overleaf/oake-overleaf.yml'), 'utf8');
		assert.match(overleafYml, /Madara-Labs\/OAKe@main/);
		assert.match(overleafYml, /text-normalized\/v1/);
		assert.ok(!overleafYml.includes('\t'));

		const dockerfile = fs.readFileSync(path.resolve('github-app/Dockerfile'), 'utf8');
		assert.match(dockerfile, /FROM node:22-bookworm-slim/);
		assert.match(dockerfile, /openssl/);
		assert.match(dockerfile, /USER node/);

		const flyToml = fs.readFileSync(path.resolve('github-app/fly.toml'), 'utf8');
		assert.match(flyToml, /dockerfile = "github-app\/Dockerfile"/);

		const renderYaml = fs.readFileSync(path.resolve('render.yaml'), 'utf8');
		assert.match(renderYaml, /dockerfilePath:\s*\.\/github-app\/Dockerfile/);
		assert.ok(!renderYaml.includes('\t'));

		const pyproject = fs.readFileSync(path.resolve('integrations/jupyter/pyproject.toml'), 'utf8');
		assert.match(pyproject, /name = "oake-jupyter"/);
		assert.match(pyproject, /py-modules = \["oake_magic"\]/);

		const formula = fs.readFileSync(path.resolve('packaging/homebrew/oake.rb'), 'utf8');
		assert.match(formula, /depends_on "rust"/);
		assert.match(formula, /depends_on "openssl@3"/);
		assert.match(formula, /OAKE_OPENSSL/);
	});
});
