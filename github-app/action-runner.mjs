#!/usr/bin/env node
/**
 * Runner for the OAKe GitHub Action (`action.yml`) and standalone CI / pre-commit checks.
 * Supports `mode=verify` (default) and `mode=capture`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	DEFAULT_CLI_PATH,
	applyRequirements,
	fingerprintFileSync,
	formatCheckRunReport,
	parseTrustedKeys,
	verifyBundleFile
} from './verifier.mjs';

function appendGithubOutput(outputs) {
	const outPath = process.env.GITHUB_OUTPUT;
	if (!outPath) return;
	const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, ' ')}`);
	fs.appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

function appendGithubSummary(markdown) {
	const summaryPath = process.env.GITHUB_STEP_SUMMARY;
	if (!summaryPath) return;
	fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
}

export function discoverProofBundles(targetPath) {
	const resolved = path.resolve(targetPath);
	if (!fs.existsSync(resolved)) return [];
	const stat = fs.lstatSync(resolved);
	if (stat.isSymbolicLink()) {
		throw new Error(`Refusing to follow symlinked proof path: ${targetPath}`);
	}
	if (stat.isFile()) {
		return resolved.endsWith('.oake.zip') ? [resolved] : [];
	}
	if (!stat.isDirectory()) return [];

	const found = [];
	function walk(dir) {
		const entries = fs.readdirSync(dir, { withFileTypes: true });
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === '.git' || entry.name === 'node_modules') continue;
				walk(full);
			} else if (entry.isFile() && entry.name.endsWith('.oake.zip')) {
				found.push(full);
			}
		}
	}
	walk(resolved);
	return found;
}

export function runAction({
	mode = process.env.INPUT_MODE || 'verify',
	targetPath = process.env.INPUT_PATH || '',
	originalFile = process.env.INPUT_FILE || '',
	canon = process.env.INPUT_CANON || '',
	offline = String(process.env.INPUT_OFFLINE || 'false').toLowerCase() === 'true',
	failOnIncomplete = String(process.env.INPUT_FAIL_ON_INCOMPLETE || 'false').toLowerCase() === 'true',
	caFile = process.env.INPUT_CA_FILE || '',
	trustedKeys = process.env.INPUT_TRUSTED_KEYS || '',
	coveredFiles = process.env.INPUT_COVERED_FILES || '',
	cwd = process.cwd(),
	cliPath = DEFAULT_CLI_PATH,
	explicitFiles = []
} = {}) {
	if (mode === 'capture') {
		const captureTarget = targetPath || '.';
		const initProc = spawnSync(cliPath, ['init'], {
			cwd,
			encoding: 'utf8'
		});
		if (initProc.status !== 0) {
			throw new Error(`oake init failed: ${initProc.stderr || initProc.stdout}`);
		}
		const args = ['capture', captureTarget, '--source', 'cli', '--dir', cwd];
		if (canon) args.push('--canon', canon);
		if (offline) args.push('--offline');
		const capProc = spawnSync(cliPath, args, {
			cwd,
			encoding: 'utf8'
		});
		if (capProc.status !== 0) {
			throw new Error(`oake capture failed: ${capProc.stderr || capProc.stdout}`);
		}
		console.log(capProc.stdout.trim());
		appendGithubSummary(`### OAKe Provenance Capture\n\n\`\`\`\n${capProc.stdout.trim()}\n\`\`\``);
		appendGithubOutput({ verdict: 'CAPTURED', verified: 0, incomplete: 0, failed: 0 });
		return { exitCode: 0, verdict: 'CAPTURED' };
	}

	if (mode !== 'verify') {
		throw new Error(`Unsupported mode "${mode}". Expected "verify" or "capture".`);
	}

	let bundles = [];
	if (explicitFiles.length > 0) {
		bundles = explicitFiles.filter((f) => f.endsWith('.oake.zip')).map((f) => path.resolve(cwd, f));
	} else {
		const defaultDir = path.join(cwd, '.oake', 'proofs');
		const searchRoot = targetPath ? path.resolve(cwd, targetPath) : defaultDir;
		bundles = discoverProofBundles(searchRoot);
		// A mistyped path must not pass for a check.
		if (targetPath && bundles.length === 0) {
			throw new Error(`No proof bundles (.oake.zip) found at the given path: ${targetPath}`);
		}
	}

	if (originalFile && bundles.length > 1) {
		throw new Error('The `file` input can only be used when verifying a single proof bundle.');
	}

	const keys = parseTrustedKeys(trustedKeys.split(/[\s,]+/).filter(Boolean));
	const verified = bundles.map((bundlePath) =>
		verifyBundleFile(bundlePath, {
			displayPath: path.relative(cwd, bundlePath) || path.basename(bundlePath),
			cliPath,
			caFile: caFile ? path.resolve(cwd, caFile) : null,
			originalFilePath: originalFile ? path.resolve(cwd, originalFile) : null
		})
	);

	const { results, requirements } = applyRequirements(verified, {
		trustedKeys: keys,
		coveredFiles: coveredFiles
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
			.map((file) => {
				try {
					return { path: file, ...fingerprintFileSync(fs.readFileSync(path.resolve(cwd, file)), { cliPath }) };
				} catch {
					return { path: file, problem: 'is missing or cannot be read' };
				}
			})
	});

	const report = formatCheckRunReport(results, { headSha: process.env.GITHUB_SHA || '', requirements });
	const overallVerdict =
		report.conclusion === 'failure'
			? 'FAILED'
			: results.length === 0
				? 'NONE'
				: report.counts.incomplete > 0
					? 'INCOMPLETE'
					: 'VERIFIED';

	console.log(report.output.summary);
	appendGithubSummary(report.output.summary);
	appendGithubOutput({
		verdict: overallVerdict,
		verified: report.counts.verified,
		incomplete: report.counts.incomplete,
		failed: report.counts.failed
	});

	let exitCode = 0;
	if (report.conclusion === 'failure') exitCode = 1;
	else if (failOnIncomplete && report.counts.incomplete > 0) exitCode = 2;

	return { exitCode, verdict: overallVerdict, report };
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	try {
		const explicitFiles = process.argv.slice(2);
		const { exitCode } = runAction({ explicitFiles });
		process.exitCode = exitCode;
	} catch (err) {
		console.error(`oake-action error: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
}
