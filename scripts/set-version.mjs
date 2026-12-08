#!/usr/bin/env node
// The release version lives across the workspace and integration manifests. Set all of them,
// check that they agree, or compute the next version given existing tags/releases on stdin.
//   node scripts/set-version.mjs 0.2.0
//   node scripts/set-version.mjs --check [expected]
//   printf 'v0.1.0\nv0.1.2\n' | node scripts/set-version.mjs --next
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = {
	'package.json': /^(\s*"version":\s*")([^"]+)(")/m,
	'Cargo.toml': /^(\s*version\s*=\s*")([^"]+)(")/m,
	'crates/oake-cli/Cargo.toml': /^(oake-core\s*=\s*\{\s*version\s*=\s*")([^"]+)(")/m,
	'desktop/src-tauri/tauri.conf.json': /^(\s*"version":\s*")([^"]+)(")/m,
	'Cargo.lock': /(name = "oake-(?:core|cli|desktop)"\r?\nversion = ")([^"]+)(")/g,
	'integrations/jupyter/pyproject.toml': /^(\s*version\s*=\s*")([^"]+)(")/m,
	'integrations/vscode/package.json': /^(\s*"version":\s*")([^"]+)(")/m,
	'integrations/obsidian/manifest.json': /^(\s*"version":\s*")([^"]+)(")/m,
	'packaging/homebrew/oake.rb': /(refs\/tags\/v)(\d+\.\d+\.\d+)(\.tar\.gz)/m
};
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function fail(message) {
	console.error(message);
	process.exit(1);
}

function parseSemver(value) {
	const clean = value.replace(/^v/, '');
	const match = VERSION.exec(clean);
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a, b) {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return 0;
}

const found = Object.entries(FILES).map(([file, pattern]) => {
	const text = fs.readFileSync(path.join(root, file), 'utf8');
	const matches = pattern.global ? [...text.matchAll(pattern)] : [pattern.exec(text)].filter(Boolean);
	if (matches.length === 0) fail(`No version found in ${file}`);
	const versions = [...new Set(matches.map((m) => m[2]))];
	if (versions.length > 1) fail(`Inconsistent versions in ${file}: ${versions.join(', ')}`);
	return { file, pattern, text, version: versions[0] };
});

function assertAllMatch(expected) {
	const want = expected ?? found[0].version;
	const wrong = found.filter((f) => f.version !== want);
	if (wrong.length) fail(`Expected version ${want}, but ${wrong.map((f) => `${f.file} has ${f.version}`).join(', ')}`);
	return want;
}

const [arg, expected] = process.argv.slice(2);
if (arg === '--check') {
	console.log(assertAllMatch(expected));
} else if (arg === '--next') {
	const current = assertAllMatch();
	const currentTuple = parseSemver(current);
	if (!currentTuple) fail(`Current version is not valid semver: ${current}`);

	const rawExisting = fs.readFileSync(0, 'utf8')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => line.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, ''));

	const existingSet = new Set(rawExisting);
	if (!existingSet.has(`v${current}`) && !existingSet.has(current)) {
		console.log(current);
	} else {
		let highest = currentTuple;
		for (const tag of rawExisting) {
			const parsed = parseSemver(tag);
			if (parsed && compareSemver(parsed, highest) > 0) {
				highest = parsed;
			}
		}
		console.log(`${highest[0]}.${highest[1]}.${highest[2] + 1}`);
	}
} else if (VERSION.test(arg ?? '')) {
	for (const { file, pattern, text } of found) {
		fs.writeFileSync(path.join(root, file), text.replace(pattern, `$1${arg}$3`));
	}
	console.log(`Version set to ${arg}`);
} else {
	fail('Usage: node scripts/set-version.mjs <major.minor.patch> | --check [expected] | --next');
}
