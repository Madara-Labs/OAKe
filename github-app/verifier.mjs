/**
 * Safe proof bundle verification & GitHub Check Run report formatting.
 * Delegates cryptographic checks to the native `oake verify --offline --json`
 * binary (built from `oake-core`) so the GitHub App, Desktop, and CLI always
 * enforce the exact same trust rules.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export function resolveOakeBin() {
	if (process.env.OAKE_BIN && fs.existsSync(process.env.OAKE_BIN)) {
		return process.env.OAKE_BIN;
	}
	const ext = process.platform === 'win32' ? '.exe' : '';
	for (const profile of ['release', 'debug']) {
		const candidate = path.join(REPO_ROOT, 'target', profile, `oake${ext}`);
		if (fs.existsSync(candidate)) return candidate;
	}
	if (fs.existsSync(path.join(REPO_ROOT, 'Cargo.toml'))) {
		const check = spawnSync('cargo', ['--version'], { stdio: 'ignore' });
		if (check.status === 0) {
			execFileSync('cargo', ['build', '-p', 'oake-cli'], { cwd: REPO_ROOT, stdio: 'inherit' });
			const built = path.join(REPO_ROOT, 'target', 'debug', `oake${ext}`);
			if (fs.existsSync(built)) return built;
		}
	}
	return `oake${ext}`;
}

export const DEFAULT_CLI_PATH = resolveOakeBin();

const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

/** Strips newlines, control chars, and markdown table breakers from untrusted proof fields. */
export function sanitizeMarkdownCell(value, maxLen = 120) {
	return String(value ?? '')
		.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
		.replace(/[|`<>\\]/g, '')
		.trim()
		.slice(0, maxLen);
}

/**
 * Verifies a `.oake.zip` buffer offline using `oake verify --offline --json`.
 */
export function verifyBundleBuffer(
	zipBuffer,
	{ bundleName = 'proof.oake.zip', cliPath = DEFAULT_CLI_PATH, caFile = null, originalFileBuffer = null } = {}
) {
	const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
	if (buf.length > MAX_BUNDLE_BYTES) {
		return {
			bundle: bundleName,
			verdict: 'FAILED',
			exit_code: 1,
			reason: `Bundle exceeds ${MAX_BUNDLE_BYTES} byte limit`
		};
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-gh-verify-'));
	try {
		const bundlePath = path.join(tmpDir, 'proof.oake.zip');
		fs.writeFileSync(bundlePath, buf);

		const args = ['verify', bundlePath, '--offline', '--json'];
		if (caFile) {
			args.push('--ca-file', caFile);
		}
		if (originalFileBuffer) {
			const origPath = path.join(tmpDir, 'artifact.bin');
			fs.writeFileSync(origPath, originalFileBuffer);
			args.push('--file', origPath);
		}

		const proc = spawnSync(cliPath, args, {
			encoding: 'utf8',
			timeout: 15_000,
			maxBuffer: 2 * 1024 * 1024
		});

		const stdout = (proc.stdout || '').trim();
		if (stdout) {
			try {
				const parsed = JSON.parse(stdout);
				return {
					...parsed,
					bundle: bundleName,
					exit_code: typeof proc.status === 'number' ? proc.status : parsed.exit_code ?? 1
				};
			} catch {
				// Fall through to error handling below
			}
		}

		return {
			bundle: bundleName,
			verdict: 'FAILED',
			exit_code: typeof proc.status === 'number' ? proc.status : 1,
			reason: sanitizeMarkdownCell(proc.stderr || proc.error?.message || 'Verification failed', 200)
		};
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

/**
 * Verifies a local `.oake.zip` file on disk via `oake verify --offline --json`.
 */
export function verifyBundleFile(
	bundlePath,
	{ displayPath = bundlePath, cliPath = DEFAULT_CLI_PATH, caFile = null, originalFilePath = null } = {}
) {
	const args = ['verify', bundlePath, '--offline', '--json'];
	if (caFile) args.push('--ca-file', caFile);
	if (originalFilePath) args.push('--file', originalFilePath);

	const proc = spawnSync(cliPath, args, {
		encoding: 'utf8',
		timeout: 15_000,
		maxBuffer: 2 * 1024 * 1024
	});

	const stdout = (proc.stdout || '').trim();
	if (stdout) {
		try {
			const parsed = JSON.parse(stdout);
			return {
				...parsed,
				bundle: displayPath,
				exit_code: typeof proc.status === 'number' ? proc.status : parsed.exit_code ?? 1
			};
		} catch {
			// Fall through
		}
	}

	return {
		bundle: displayPath,
		verdict: 'FAILED',
		exit_code: typeof proc.status === 'number' ? proc.status : 1,
		reason: sanitizeMarkdownCell(proc.stderr || proc.error?.message || 'Verification failed', 200)
	};
}

/**
 * Aggregates individual bundle verification results into a GitHub Check Run payload.
 */
export function formatCheckRunReport(results, { headSha = '', truncated = false } = {}) {
	const counts = { verified: 0, incomplete: 0, failed: 0 };
	for (const r of results) {
		if (r.verdict === 'VERIFIED') counts.verified++;
		else if (r.verdict === 'INCOMPLETE') counts.incomplete++;
		else counts.failed++;
	}

	let conclusion = 'neutral';
	let title = 'No OAKe proof bundles found';
	if (results.length > 0) {
		if (counts.failed > 0) {
			conclusion = 'failure';
			title = `${counts.failed} failed, ${counts.verified} verified, ${counts.incomplete} incomplete`;
		} else if (counts.incomplete > 0) {
			conclusion = 'neutral';
			title = `${counts.verified} verified, ${counts.incomplete} incomplete (missing TSA or signature)`;
		} else {
			conclusion = 'success';
			title = `All ${counts.verified} OAKe proof bundle(s) verified`;
		}
	}

	const lines = [];
	lines.push(`### OAKe Cryptographic Provenance Check`);
	if (headSha) {
		lines.push(`Commit: \`${sanitizeMarkdownCell(headSha, 40)}\``);
	}
	lines.push('');

	if (results.length === 0) {
		lines.push('No `.oake/proofs/*.oake.zip` proof bundles were found in this revision.');
		lines.push('');
		lines.push('Generate one locally with:');
		lines.push('```bash');
		lines.push('oake capture ./your-file');
		lines.push('```');
	} else {
		lines.push(`- **Verified**: ${counts.verified}`);
		lines.push(`- **Incomplete**: ${counts.incomplete}`);
		lines.push(`- **Failed**: ${counts.failed}`);
		if (truncated) {
			lines.push('- *Note: repository exceeded the per-check bundle limit; only the first batch was inspected.*');
		}
		lines.push('');
		lines.push('| Bundle | Verdict | Signature | RFC 3161 TSAs | Timestamped | Stamp Binding |');
		lines.push('| --- | --- | --- | --- | --- | --- |');
		for (const r of results) {
			const bundle = sanitizeMarkdownCell(r.bundle, 80);
			const verdict = r.verdict === 'VERIFIED' ? 'VERIFIED' : r.verdict === 'INCOMPLETE' ? 'INCOMPLETE' : 'FAILED';
			const sig = r.signature
				? r.signature.signed
					? r.signature.valid
						? 'Ed25519 OK'
						: 'INVALID'
					: 'anonymous'
				: r.handover_signature_valid && r.acceptance_signature_valid
					? 'Succession OK'
					: 'n/a';
			const tsaCount = r.rfc3161 ? `${r.rfc3161.verified_count}/${r.rfc3161.total_tokens ?? r.rfc3161.verified_count}` : '0';
			const firstTime =
				r.rfc3161?.timestamps?.[0]?.time ||
				(typeof r.rfc3161?.timestamps?.[0] === 'string' ? r.rfc3161.timestamps[0] : null) ||
				r.verified_time ||
				'—';
			const binding = r.chain_order ? 'key + chain (v3)' : r.key_binding ? 'key (v2)' : r.type ? 'succession' : 'file only';
			lines.push(
				`| \`${bundle}\` | **${verdict}** | ${sig} | ${tsaCount} | ${sanitizeMarkdownCell(firstTime, 40)} | ${binding} |`
			);
		}
		lines.push('');
		lines.push(
			'> Verified proofs show that the signing key holder had the exact file fingerprint stamped by the listed RFC 3161 time. Bitcoin anchoring is checked separately with `ots verify`.'
		);
	}

	return {
		name: 'OAKe Provenance',
		conclusion,
		counts,
		output: {
			title,
			summary: lines.join('\n')
		}
	};
}
