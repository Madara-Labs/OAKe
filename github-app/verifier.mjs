/**
 * Safe proof bundle verification & GitHub Check Run report formatting.
 * Delegates cryptographic checks to the native `oake verify --offline --json`
 * binary (built from `oake-core`) so the GitHub App, Desktop, and CLI always
 * enforce the exact same trust rules.
 */
import crypto from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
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

/** GitHub refuses a summary over 65,535 characters. This many rows stay well below it. */
const MAX_REPORT_ROWS = 200;

const VERIFY_OPTIONS = { encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 * 1024 };

function verifyArgs(bundlePath, { caFile, originalFilePath }) {
	const args = ['verify', bundlePath, '--offline', '--json'];
	if (caFile) args.push('--ca-file', caFile);
	if (originalFilePath) args.push('--file', originalFilePath);
	return args;
}

/** Turns what `oake verify --json` left behind into a result. Anything unreadable is FAILED. */
function verifyResult(bundle, { status, stdout, stderr, error }) {
	const exitCode = typeof status === 'number' ? status : null;
	try {
		const parsed = JSON.parse(stdout);
		return { ...parsed, bundle, exit_code: exitCode ?? parsed.exit_code ?? 1 };
	} catch {
		return {
			bundle,
			verdict: 'FAILED',
			exit_code: exitCode ?? 1,
			reason: sanitizeMarkdownCell(stderr || error?.message || 'Verification failed', 200)
		};
	}
}

/** Strips newlines, control chars, and markdown table breakers from untrusted proof fields. */
export function sanitizeMarkdownCell(value, maxLen = 120) {
	return String(value ?? '')
		.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
		.replace(/[|`<>\\]/g, '')
		.trim()
		.slice(0, maxLen);
}

/**
 * Verifies a `.oake.zip` buffer offline using `oake verify --offline --json`. Doesn't block,
 * so the server keeps answering while it checks many proofs.
 */
export async function verifyBundleBuffer(
	zipBuffer,
	{ bundleName = 'proof.oake.zip', cliPath = DEFAULT_CLI_PATH, caFile = null } = {}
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
		return await new Promise((resolve) => {
			execFile(cliPath, verifyArgs(bundlePath, { caFile }), VERIFY_OPTIONS, (error, stdout, stderr) =>
				resolve(verifyResult(bundleName, { status: error ? error.code : 0, stdout, stderr, error }))
			);
		});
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
	return verifyResult(
		displayPath,
		spawnSync(cliPath, verifyArgs(bundlePath, { caFile, originalFilePath }), VERIFY_OPTIONS)
	);
}

function shortKey(pubkey) {
	return sanitizeMarkdownCell(String(pubkey ?? 'unknown').replace(/^ed25519:/, ''), 16);
}

/** Reads a list of trusted keys. Throws on anything that isn't one, so a typo can't pass for a rule. */
export function parseTrustedKeys(keys) {
	return keys.map((key) => {
		const hex = String(key).trim().toLowerCase().replace(/^ed25519:/, '');
		if (!/^[0-9a-f]{64}$/.test(hex)) {
			throw new Error(`Not a trusted key: "${sanitizeMarkdownCell(key, 80)}". Expected ed25519: and 64 hex digits.`);
		}
		return `ed25519:${hex}`;
	});
}

/** The ways OAKe can fingerprint a file. A proof can name others, but none of those verify. */
const CANONS = ['raw-bytes/v1', 'text-normalized/v1', 'ipynb-cells/v1'];

const fingerprint = (canon, hash) => `${canon} ${String(hash).toLowerCase()}`;

/** If these bytes are a Git LFS pointer, the SHA-256 of the file it stands for. */
function lfsPointerOid(bytes) {
	if (bytes.length > 1024) return null;
	// The whole file has to be the pointer, so it can't carry anything else.
	const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize \d+\n$/;
	return bytes.toString('utf8').match(pointer)?.[1] ?? null;
}

/** What a raw proof of these bytes, or of the Git LFS file they point to, has to name. */
function rawFingerprints(bytes) {
	const oid = lfsPointerOid(bytes);
	const own = crypto.createHash('sha256').update(bytes).digest('hex');
	return {
		lfs: oid !== null,
		prints: [own, ...(oid ? [oid] : [])].map((hex) => fingerprint(CANONS[0], `sha256:${hex}`))
	};
}

/** Calls `use` with a file holding these bytes, and removes it afterwards. */
function withTempFile(bytes, use) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oake-gh-hash-'));
	const file = path.join(tmpDir, 'file');
	const clean = () => fs.rmSync(tmpDir, { recursive: true, force: true });
	try {
		fs.writeFileSync(file, bytes);
		const out = use(file);
		if (out instanceof Promise) return out.finally(clean);
		clean();
		return out;
	} catch (err) {
		clean();
		throw err;
	}
}

/**
 * Every fingerprint a proof of these bytes can have, as `{ prints, lfs }` for
 * `applyRequirements`. Doesn't block, so the server keeps answering.
 */
export function fingerprintFile(bytes, { cliPath = DEFAULT_CLI_PATH } = {}) {
	const { lfs, prints } = rawFingerprints(bytes);
	return withTempFile(bytes, async (file) => {
		const others = await Promise.all(
			CANONS.slice(1).map(
				(canon) =>
					new Promise((resolve) => {
						execFile(cliPath, ['hash', file, '--canon', canon], VERIFY_OPTIONS, (error, stdout) =>
							resolve(error ? null : fingerprint(canon, stdout.trim()))
						);
					})
			)
		);
		return { lfs, prints: [...prints, ...others.filter(Boolean)] };
	});
}

/** The same as `fingerprintFile`, for the Action, which has nothing else to do meanwhile. */
export function fingerprintFileSync(bytes, { cliPath = DEFAULT_CLI_PATH } = {}) {
	const { lfs, prints } = rawFingerprints(bytes);
	return withTempFile(bytes, (file) => {
		for (const canon of CANONS.slice(1)) {
			const proc = spawnSync(cliPath, ['hash', file, '--canon', canon], VERIFY_OPTIONS);
			if (proc.status === 0) prints.push(fingerprint(canon, proc.stdout.trim()));
		}
		return { lfs, prints };
	});
}

/**
 * Applies what a repository requires of its proofs. A proof by a key that isn't in
 * `trustedKeys` (when there are any) becomes FAILED. Each of `coveredFiles` needs a verified
 * proof of exactly its content: `{ path, prints, lfs }` with what `fingerprintFile` returned,
 * or `{ path, problem }` for a file that can't be checked.
 */
export function applyRequirements(results, { trustedKeys = [], coveredFiles = [] }) {
	const trusted = new Set(trustedKeys);
	const checked = results.map((r) =>
		trusted.size === 0 || r.verdict === 'FAILED' || trusted.has(String(r.user_pubkey ?? r.from_pubkey).toLowerCase())
			? r
			: { ...r, verdict: 'FAILED', untrusted: true, reason: 'Signed by a key that is not trusted' }
	);
	const proven = new Set(
		checked
			.filter((r) => r.verdict === 'VERIFIED' && r.artifact_hash)
			.map((r) => fingerprint(r.canonicalization, r.artifact_hash))
	);
	const uncovered = coveredFiles
		.filter(({ prints = [] }) => !prints.some((p) => proven.has(p)))
		.map(({ path: file, lfs = false, problem = '' }) => ({ path: file, lfs, problem }));
	return {
		results: checked,
		requirements: { trustedKeys: trusted.size, coveredFiles: coveredFiles.length, uncovered }
	};
}

/**
 * Aggregates individual bundle verification results into a GitHub Check Run payload.
 * `unchecked` counts proofs that were found but not checked. `listIncomplete` means GitHub
 * didn't list every file, so there may be more. With either, the check never passes, and it
 * fails when trusted keys are required, because GitHub lets a neutral check through.
 * `requirements` comes from `applyRequirements`. `settingsError` says why they can't be read.
 */
export function formatCheckRunReport(
	results,
	{ headSha = '', unchecked = 0, listIncomplete = false, requirements = null, settingsError = '' } = {}
) {
	const uncovered = requirements?.uncovered ?? [];
	const partial = unchecked > 0 || listIncomplete;
	const counts = { verified: 0, incomplete: 0, failed: 0 };
	for (const r of results) {
		if (r.verdict === 'VERIFIED') counts.verified++;
		else if (r.verdict === 'INCOMPLETE') counts.incomplete++;
		else counts.failed++;
	}

	let conclusion = 'neutral';
	let title = 'No OAKe proof bundles found';
	if (results.length > 0 || partial) {
		if (counts.failed > 0) {
			conclusion = 'failure';
			title = `${counts.failed} failed, ${counts.verified} verified, ${counts.incomplete} incomplete`;
		} else if (partial) {
			if (requirements?.trustedKeys) conclusion = 'failure';
			title = `Not every proof was checked: ${counts.verified} verified, ${counts.incomplete} incomplete, ${unchecked || 'some'} unchecked`;
		} else if (counts.incomplete > 0) {
			conclusion = 'neutral';
			title = `${counts.verified} verified, ${counts.incomplete} incomplete (missing TSA or signature)`;
		} else {
			conclusion = 'success';
			title = `All ${counts.verified} OAKe proof bundle(s) verified`;
		}
	}

	if (uncovered.length > 0) {
		conclusion = 'failure';
		title = `${uncovered.length} covered file(s) without a verified proof of their current content; ${title}`;
	}
	if (settingsError) {
		conclusion = 'failure';
		title = settingsError;
	}

	const lines = [];
	lines.push(`### OAKe Cryptographic Provenance Check`);
	if (headSha) {
		lines.push(`Commit: \`${sanitizeMarkdownCell(headSha, 40)}\``);
	}
	lines.push('');

	if (settingsError) {
		lines.push(`**${sanitizeMarkdownCell(settingsError, 300)}** Nothing it requires was checked.`);
		lines.push('');
	}
	if (requirements?.coveredFiles > 0) {
		lines.push(`- **Covered files**: ${requirements.coveredFiles - uncovered.length} of ${requirements.coveredFiles} match a verified proof`);
		for (const file of uncovered.slice(0, 50)) {
			const among = partial ? ` among the ${results.length} newest proofs. Capturing it again adds a new one` : '';
			const lfs = file.lfs ? '. It is kept in Git LFS, so only a raw-bytes/v1 proof of it can be checked here' : '';
			const why = file.problem || `has no verified proof of its current content${among}${lfs}`;
			lines.push(`  - \`${sanitizeMarkdownCell(file.path, 200)}\` ${why}`);
		}
	}

	if (results.length === 0 && !partial) {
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
		if (unchecked > 0) {
			lines.push(
				`- **Not checked**: ${unchecked}. One check covers the ${results.length} newest proofs. Check the rest with the OAKe GitHub Action, which has no limit.`
			);
		}
		if (listIncomplete) {
			lines.push(
				'- **Not checked**: this repository has more files than GitHub lists at once, so some proofs may be missing here. The OAKe GitHub Action checks them all.'
			);
		}
		lines.push('');
		lines.push('| Bundle | Verdict | Signature | RFC 3161 TSAs | Timestamped | Stamp Binding |');
		lines.push('| --- | --- | --- | --- | --- | --- |');
		const severity = (r) => (r.verdict === 'VERIFIED' ? 2 : r.verdict === 'INCOMPLETE' ? 1 : 0);
		const rows = [...results].sort((a, b) => severity(a) - severity(b));
		for (const r of rows.slice(0, MAX_REPORT_ROWS)) {
			const bundle = sanitizeMarkdownCell(r.bundle, 80);
			const verdict = r.verdict === 'VERIFIED' ? 'VERIFIED' : r.verdict === 'INCOMPLETE' ? 'INCOMPLETE' : 'FAILED';
			const sig = r.signature
				? r.signature.signed
					? r.signature.valid
						? `Ed25519 OK, ${r.untrusted ? 'not a trusted key: ' : ''}\`${shortKey(r.user_pubkey)}\``
						: 'INVALID'
					: 'anonymous'
				: r.handover_signature_valid && r.acceptance_signature_valid
					? `Succession OK, ${r.untrusted ? 'not a trusted key: ' : ''}\`${shortKey(r.from_pubkey)}\``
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
		if (rows.length > MAX_REPORT_ROWS) {
			lines.push('');
			lines.push(`${rows.length - MAX_REPORT_ROWS} more checked proofs are counted above but not listed. Failed ones are listed first.`);
		}
		if (!requirements?.trustedKeys) {
			lines.push('');
			lines.push(
				"These proofs can be by anyone's key. Compare the keys above with the ones you expect, or list trusted keys so that the check does."
			);
		}
		if (!requirements?.coveredFiles) {
			lines.push('');
			lines.push('The proofs were not compared with the files in this repository. List covered files to require that.');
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
