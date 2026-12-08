/**
 * Mock backend for the redesigned UI (`npm run desktop:preview`).
 * Implements the snapshot/proof/replay commands in memory with realistic fake data,
 * so every screen state can be viewed without Tauri or the Rust backend. Nothing here
 * touches the real file system.
 *
 * Handy switches (environment variables):
 *   MOCK_LATENCY=400            add latency (ms) to every command
 *   MOCK_FAIL=anchor_workspace  comma list of commands that always fail
 *   MOCK_EMPTY=1                start with no protected folders
 *   MOCK_LEDGER=limit           publishing fails the way the ledger can: offline | busy | limit | full | refused
 *   MOCK_ANCHOR=unchanged       anchor_workspace returns anchored: false (unchanged) or throws a rate limit (limit)
 *   MOCK_FAIL=sync_proofs       publishing throws (as if the backend failed)
 * Folders: "Thesis drafts" publishes (older proofs confirmed on Bitcoin, the newest waiting),
 * "Lab notebook 2026" hasn't chosen yet (shows the publish question), the third has gone.
 * Magic paths: a folder path containing "missing" has gone; a restore destination
 * containing "exists" is refused; a replay file name containing "tampered" fails
 * some snapshots, and one containing "broken" can't be read.
 */

import crypto from 'node:crypto';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LATENCY = Number(process.env.MOCK_LATENCY || 120);
const LEDGER_PROBLEM = process.env.MOCK_LEDGER || '';
const ANCHOR_MODE = process.env.MOCK_ANCHOR || '';
const LEDGER = 'https://madaralabs.cc';
let nextSeq = 101;
const FAIL = new Set((process.env.MOCK_FAIL || '').split(',').map((s) => s.trim()).filter(Boolean));

// Small deterministic PRNG so the data is the same on every start.
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const hex = (r, n) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join('');

const FILE_POOL = [
	'thesis/chapter-1-introduction.tex', 'thesis/chapter-2-related-work.tex', 'thesis/chapter-3-method.tex',
	'thesis/chapter-4-results.tex', 'thesis/chapter-5-discussion.tex', 'thesis/abstract.tex', 'thesis/references.bib',
	'data/raw/survey-wave-1.csv', 'data/raw/survey-wave-2.csv', 'data/clean/survey-merged.csv', 'data/clean/codebook.md',
	'analysis/01-clean.ipynb', 'analysis/02-models.ipynb', 'analysis/03-figures.ipynb', 'analysis/helpers.py',
	'figures/fig-1-sample.png', 'figures/fig-2-effects.png', 'figures/fig-3-robustness.png', 'figures/fig-4-timeline.svg',
	'notes/meeting-supervisor-oct.md', 'notes/meeting-supervisor-nov.md', 'notes/reading-list.md', 'notes/todo.md',
	'drafts/talk-outline.md', 'drafts/poster.pdf.txt', 'drafts/cover-letter.docx.txt', 'README.md'
];
const SCRATCH = ['scratch/try-1.py', 'scratch/try-2.py', 'scratch/old-plot.png', 'data/tmp/export-old.csv', 'notes/dead-end.md'];

function ulid(r) {
	const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
	return Array.from({ length: 26 }, () => A[Math.floor(r() * 32)]).join('');
}

/** A month of work: bursts in the day, quiet nights, a few weekend gaps, some deletions. */
function buildFolder(path, { seed, days, perDay, anchorEveryHours, confirmedAfterHours = 36 }) {
	const r = rng(seed);
	const now = Date.now();
	const start = now - days * DAY;
	const takenTimes = [];
	for (let d = 0; d <= days; d++) {
		const dayStart = new Date(start + d * DAY);
		dayStart.setHours(0, 0, 0, 0);
		const weekend = [0, 6].includes(dayStart.getDay());
		if (weekend && r() < 0.6) continue;
		const n = Math.max(1, Math.round(perDay * (0.4 + r() * 1.2)));
		for (let i = 0; i < n; i++) {
			const t = dayStart.getTime() + (8 + r() * 13) * HOUR;
			if (t > start && t < now - 2 * 60_000) takenTimes.push(Math.round(t));
		}
	}
	takenTimes.sort((a, b) => a - b);

	let files = 24;
	let parent = null;
	const snaps = takenTimes.map((t, i) => {
		const first = i === 0;
		const added = first ? 0 : r() < 0.35 ? 1 + Math.floor(r() * 3) : 0;
		const removed = first ? 0 : r() < 0.18 ? 1 + Math.floor(r() * 3) : 0;
		const modified = first ? 0 : r() < 0.85 ? 1 + Math.floor(r() * 5) : 0;
		files = Math.max(5, files + added - removed);
		const s = {
			id: `snap_${hex(r, 12)}`,
			sequence: i + 1,
			taken_at: new Date(t).toISOString(),
			parent_id: parent,
			manifest_hash: hex(r, 64),
			file_count: files,
			added, modified, removed,
			total_bytes: files * (40_000 + Math.floor(r() * 200_000)),
			_t: t
		};
		parent = s.id;
		return s;
	});

	// Timestamps ("anchors") run on a schedule; each covers every snapshot up to it.
	const anchors = [];
	const gap = anchorEveryHours * HOUR;
	for (let t = start + gap; t < now - gap / 2; t += gap) {
		const covered = snaps.filter((s) => s._t <= t);
		if (!covered.length) continue;
		anchors.push({ at: t, entry: ulid(r), last: covered[covered.length - 1].id });
	}
	return { path, name: path.split('/').pop(), snaps, anchors, confirmedAfterMs: confirmedAfterHours * HOUR, rand: r, calls: 0, exists: true, publish: null };
}

const SAVED = {
	state: 'saved', anchor_entry_id: null, anchored_at: null, tsa_count: 0,
	btc_block: null, btc_time: null, public_seq: null, public_url: null,
	ots_status: null, ots_reason: null, ots_retry_until_ms: null, ots_error: null
};

/** Like the backend: "confirmed" only for a published proof the ledger has checked on Bitcoin. */
function proofOf(folder, snap) {
	const a = folder.anchors.find((x) => x.at >= snap._t);
	if (!a) return { ...SAVED };
	const published = a.seq != null;
	const otsStatus = a.ots_status || 'pending';
	const confirmed = published && otsStatus !== 'provisional' && Date.now() - a.at > folder.confirmedAfterMs;
	return {
		state: confirmed ? 'confirmed' : 'timestamped',
		anchor_entry_id: a.entry,
		anchored_at: new Date(a.at).toISOString(),
		tsa_count: 2,
		btc_block: confirmed ? 905_000 + Math.floor((a.at - (Date.now() - 31 * DAY)) / 600_000) : null,
		btc_time: confirmed ? new Date(a.at + 2 * HOUR).toISOString() : null,
		public_seq: published ? a.seq : null,
		public_url: published ? `${LEDGER}/records/view?seq=${a.seq}` : null,
		ots_status: confirmed ? 'upgraded' : otsStatus,
		ots_reason: otsStatus === 'provisional' ? (a.ots_reason || null) : null,
		ots_retry_until_ms: otsStatus === 'provisional' ? (a.ots_retry_until_ms || null) : null,
		ots_error: otsStatus === 'provisional' ? (a.ots_error || null) : null
	};
}

function toSummary(folder, s) {
	const { _t, ...rest } = s;
	return { ...rest, proof: proofOf(folder, s) };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const folders = new Map();
function seedFolders() {
	if (process.env.MOCK_EMPTY) return;
	const add = (f) => folders.set(f.path, f);
	const thesis = buildFolder('~/Documents/Thesis drafts', { seed: 11, days: 31, perDay: 3, anchorEveryHours: 12 });
	thesis.publish = true;
	for (const a of thesis.anchors) a.seq = nextSeq++;
	add(thesis);
	add(buildFolder('~/Documents/Lab notebook 2026', { seed: 29, days: 4, perDay: 2, anchorEveryHours: 24, confirmedAfterHours: 9999 }));
	const gone = buildFolder('~/Documents/old-survey-missing', { seed: 5, days: 3, perDay: 1, anchorEveryHours: 24 });
	gone.exists = false;
	add(gone);
}
seedFolders();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const need = (v, msg) => { if (!v) throw new Error(msg); return v; };
function getFolder(p) {
	const f = need(folders.get(p), `No such folder: ${p}`);
	if (!f.exists || p.includes('missing')) throw new Error(`No such file or directory: ${p}`);
	return f;
}

// Deterministic file names for a snapshot's changes, matching its counts.
function changesOf(folder, s) {
	const r = rng(parseInt(s.id.slice(5, 13), 16));
	const pick = (pool, n) => {
		const copy = [...pool];
		const out = [];
		while (out.length < n && copy.length) out.push(copy.splice(Math.floor(r() * copy.length), 1)[0]);
		return out;
	};
	return {
		added: pick([...FILE_POOL.slice(7), ...SCRATCH], s.added).map((n) => n.replace(/(\.\w+)$/, `-${s.sequence}$1`)),
		modified: pick(FILE_POOL, s.modified),
		removed: pick(SCRATCH, s.removed)
	};
}

// ---------------------------------------------------------------------------
// Replay mock helpers
// ---------------------------------------------------------------------------

const replaySessions = new Map();
const GENESIS_HASH = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
const sha256Of = (str) => `sha256:${crypto.createHash('sha256').update(String(str), 'utf8').digest('hex')}`;

function mockFileText(filePath, seq, revCount) {
	if (filePath.endsWith('.tex')) {
		return [
			`\\section{${filePath.replace(/^.*\//, '').replace(/\.tex$/, '').replace(/-/g, ' ')}}`,
			'',
			`Draft revision ${revCount} (saved at version ${seq}).`,
			'We evaluate the local-first provenance chain across independent timestamp authorities.',
			revCount > 1 ? `Updated robustness check with sample size N = ${120 + seq * 15}.` : 'Initial outline of experimental design.',
			revCount > 2 ? `Revised conclusion after supervisor review #${revCount - 1}.` : ''
		].filter(Boolean).join('\n') + '\n';
	}
	if (filePath.endsWith('.csv')) {
		const rows = ['wave,observations,mean_effect,std_err'];
		for (let i = 1; i <= Math.min(6, 2 + revCount); i++) {
			rows.push(`${i},${100 + i * 25 + seq},${(0.41 + i * 0.03 + revCount * 0.01).toFixed(3)},${(0.042 - i * 0.002).toFixed(3)}`);
		}
		return rows.join('\n') + '\n';
	}
	if (filePath.endsWith('.py')) {
		return [
			'"""Analysis helper functions."""',
			'',
			`VERSION = ${seq}`,
			'',
			'def summarize(rows):',
			'    total = sum(r["observations"] for r in rows)',
			revCount > 1 ? '    weighted = sum(r["mean_effect"] * r["observations"] for r in rows)' : '    weighted = sum(r["mean_effect"] for r in rows)',
			revCount > 1 ? '    return round(weighted / max(total, 1), 4)' : '    return round(weighted / max(len(rows), 1), 4)',
			''
		].join('\n');
	}
	return [
		`# ${filePath}`,
		'',
		`Notes updated in version ${seq} (edit ${revCount}).`,
		'- Verified raw data hashes match manifest.',
		revCount > 1 ? `- Added follow-up check #${revCount}.` : '- Initial draft recorded.',
		''
	].join('\n');
}

function buildMockDiff(prevText, curText) {
	const a = prevText ? prevText.replace(/\n$/, '').split('\n') : [];
	const b = curText ? curText.replace(/\n$/, '').split('\n') : [];
	if (prevText === curText) return { lines: [], additions: 0, deletions: 0 };
	// Simple LCS diff for clean realistic mock diffs
	const m = a.length, n = b.length;
	const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const lines = [{ kind: 'hunk', old_line: null, new_line: null, text: `@@ -1,${m} +1,${n} @@` }];
	let i = 0, j = 0, oldNo = 1, newNo = 1, additions = 0, deletions = 0;
	while (i < m || j < n) {
		if (i < m && j < n && a[i] === b[j]) {
			lines.push({ kind: 'ctx', old_line: oldNo++, new_line: newNo++, text: a[i] });
			i++; j++;
		} else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
			lines.push({ kind: 'add', old_line: null, new_line: newNo++, text: b[j] });
			additions++; j++;
		} else {
			lines.push({ kind: 'del', old_line: oldNo++, new_line: null, text: a[i] });
			deletions++; i++;
		}
	}
	return { lines, additions, deletions };
}

function buildMockReplayFrames(folder, snaps, { isFile, tampered }) {
	const revCounts = new Map();
	let prevState = new Map();
	let prevManifestHash = GENESIS_HASH;
	const seedFiles = FILE_POOL.slice(0, 6);
	return snaps.map((s, idx) => {
		const ch = idx === 0
			? { added: seedFiles, modified: [], removed: [] }
			: changesOf(folder, s);
		const curState = new Map(prevState);
		for (const p of ch.removed) curState.delete(p);
		for (const p of [...ch.added, ...ch.modified]) {
			const rev = (revCounts.get(p) || 0) + 1;
			revCounts.set(p, rev);
			curState.set(p, mockFileText(p, s.sequence, rev));
		}
		const badFrame = tampered && (idx === Math.floor(snaps.length / 2) || idx === Math.floor(snaps.length / 2) + 1);
		const allPaths = [...new Set([...curState.keys(), ...ch.removed])].sort();
		const files = allPaths.map((p, fIdx) => {
			const removed = !curState.has(p);
			const content = removed ? null : curState.get(p);
			const prevContent = prevState.has(p) ? prevState.get(p) : null;
			const status = removed ? 'removed' : prevContent === null ? 'added' : prevContent !== content ? 'modified' : 'unchanged';
			const realHash = content === null ? null : sha256Of(content);
			const badFile = badFrame && !removed && fIdx === 0;
			const recordedHash = badFile ? `sha256:${'f'.repeat(64)}` : realHash;
			return {
				path: p,
				status,
				size: content === null ? 0 : Buffer.byteLength(content, 'utf8'),
				prev_size: prevContent === null ? null : Buffer.byteLength(prevContent, 'utf8'),
				recorded_sha256: recordedHash,
				recomputed_sha256: realHash,
				ok: !badFile,
				reason: badFile ? 'recomputed hash does not match manifest' : null,
				_content: content,
				_prevContent: prevContent
			};
		});
		const liveFiles = files.filter((x) => x.status !== 'removed');
		const recordedManifestHash = `sha256:${s.manifest_hash}`;
		const recomputedManifestHash = badFrame ? sha256Of(`tampered:${s.id}:${idx}`) : recordedManifestHash;
		const rawProof = proofOf(folder, s);
		const proof = isFile && rawProof.state === 'confirmed'
			? { ...rawProof, state: 'timestamped', btc_block: null, btc_time: null, public_seq: null, public_url: null }
			: isFile
				? { ...rawProof, public_seq: null, public_url: null }
				: rawProof;
		const summary = {
			sequence: s.sequence,
			id: s.id,
			parent_id: s.parent_id,
			taken_at: s.taken_at,
			recorded_manifest_hash: recordedManifestHash,
			recomputed_manifest_hash: recomputedManifestHash,
			parent_manifest_hash: idx === 0 && s.sequence === 1 ? GENESIS_HASH : prevManifestHash,
			chain_ok: true,
			manifest_ok: !badFrame,
			files_ok: !badFrame,
			proof_ok: true,
			ok: !badFrame,
			reason: badFrame ? `${liveFiles[0]?.path || 'a file'} does not match what was recorded` : null,
			file_count: liveFiles.length,
			total_bytes: liveFiles.reduce((acc, x) => acc + x.size, 0),
			added: files.filter((x) => x.status === 'added').length,
			modified: files.filter((x) => x.status === 'modified').length,
			removed: files.filter((x) => x.status === 'removed').length,
			proof
		};
		prevState = curState;
		prevManifestHash = recordedManifestHash;
		return { summary, files };
	});
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const mockHandlers = {
	async list_workspaces() {
		return [...folders.values()].map((f) => ({
			path: f.path, name: f.name, exists: f.exists,
			tracked_count: f.snaps.at(-1)?.file_count ?? 0, anchored_count: 0, modified_count: 0, untracked_count: 0,
			last_anchored_ts: f.anchors.at(-1) ? new Date(f.anchors.at(-1).at).toISOString() : null
		}));
	},

	async add_workspace({ path }) {
		need(path, 'Workspace folder path is required');
		if (!folders.has(path)) {
			const f = buildFolder(path, { seed: path.length * 7, days: 0, perDay: 0, anchorEveryHours: 24 });
			f.snaps.push({ id: `snap_${hex(f.rand, 12)}`, sequence: 1, taken_at: new Date().toISOString(), parent_id: null, manifest_hash: hex(f.rand, 64), file_count: 12, added: 0, modified: 0, removed: 0, total_bytes: 1_800_000, _t: Date.now() });
			folders.set(path, f);
		}
		const f = folders.get(path);
		return { path: f.path, name: f.name, exists: true };
	},

	async remove_workspace({ path }) {
		folders.delete(path);
		return { ok: true };
	},

	async snapshot_workspace({ path }) {
		const f = getFolder(path);
		f.calls += 1;
		// First check after opening: nothing new. Then every other check finds edits.
		if (f.calls % 2 === 1) return { created: false, snapshot: null };
		const prev = f.snaps.at(-1);
		const s = {
			id: `snap_${hex(f.rand, 12)}`, sequence: (prev?.sequence ?? 0) + 1, taken_at: new Date().toISOString(),
			parent_id: prev?.id ?? null, manifest_hash: hex(f.rand, 64),
			file_count: (prev?.file_count ?? 10) + 1, added: 1, modified: 2, removed: 0,
			total_bytes: (prev?.total_bytes ?? 0) + 52_000, _t: Date.now()
		};
		f.snaps.push(s);
		return { created: true, snapshot: toSummary(f, s) };
	},

	async list_snapshots({ path }) {
		const f = getFolder(path);
		return [...f.snaps].reverse().map((s) => toSummary(f, s));
	},

	async folder_settings({ path }) {
		return { publish: getFolder(path).publish };
	},

	async set_folder_publish({ path, publish }) {
		const f = getFolder(path);
		f.publish = Boolean(publish);
		return { publish: f.publish };
	},

	async inspect_folder_proofs({ path }) {
		const f = folders.get(path);
		return {
			found: false,
			verified_count: 0,
			earlier_count: 0,
			snapshot_proof_count: 0,
			file_proof_count: 0,
			owned_by_this_device: false,
			other_key_count: 0,
			unverified_count: 0,
			earliest_at: null,
			latest_at: null,
			has_local_store: Boolean(f && f.snaps.length > 0),
			proofs: []
		};
	},

	async sync_proofs({ path, offline }) {
		const f = getFolder(path);
		const now = Date.now();
		const waiting = () => f.anchors.filter((a) => a.seq == null).length;
		const provisionalCount = () => f.anchors.filter((a) => (a.ots_status || 'pending') === 'provisional').length;
		let otsSubmitted = 0;
		let otsReason = null;
		let otsRetryAfter = null;
		let otsRetryUntil = null;
		let otsError = null;
		const result = (published, problem) => ({
			publish: f.publish,
			published,
			unpublished: waiting(),
			problem,
			ledger: LEDGER,
			ots_submitted: otsSubmitted,
			provisional: provisionalCount(),
			ots_reason: otsReason,
			ots_retry_after_secs: otsRetryAfter,
			ots_retry_until_ms: otsRetryUntil,
			ots_error: otsError
		});
		if (offline) return result(0, null);
		for (const a of f.anchors) {
			if ((a.ots_status || 'pending') !== 'provisional') continue;
			if (a.ots_retry_until_ms && a.ots_retry_until_ms > now) {
				otsReason = a.ots_reason || 'cooldown';
				otsRetryUntil = a.ots_retry_until_ms;
				otsRetryAfter = Math.ceil((a.ots_retry_until_ms - now) / 1000);
				otsError = a.ots_error || null;
				break;
			}
			a.ots_status = 'pending';
			a.ots_reason = null;
			a.ots_retry_until_ms = null;
			a.ots_error = null;
			otsSubmitted++;
		}
		if (f.publish !== true) return result(0, null);
		const needsPost = (a) => a.seq == null || (a.sent_ots_status === 'provisional' && (a.ots_status || 'pending') !== 'provisional');
		if (LEDGER_PROBLEM && f.anchors.some(needsPost)) {
			const messages = {
				offline: "The public ledger can't be reached: connection refused",
				busy: 'HTTP 503',
				limit: 'Daily limit for this signing key reached.',
				full: 'The ledger is full for now',
				refused: 'entry.json has missing or malformed fields'
			};
			const retry = { limit: 3600, busy: 120, full: 86400 }[LEDGER_PROBLEM] ?? null;
			return result(0, { kind: LEDGER_PROBLEM, message: messages[LEDGER_PROBLEM] || 'HTTP 500', retry_after_secs: retry });
		}
		let published = 0;
		for (const a of f.anchors) {
			if (needsPost(a)) {
				if (a.seq == null) a.seq = nextSeq++;
				a.sent_ots_status = a.ots_status || 'pending';
				published++;
			}
		}
		return result(published, null);
	},

	async snapshot_changes({ path, snapshot_id }) {
		const f = getFolder(path);
		const s = need(f.snaps.find((x) => x.id === snapshot_id), 'No such snapshot');
		return changesOf(f, s);
	},

	async anchor_workspace({ path, offline }) {
		const f = getFolder(path);
		if (offline) return { anchored: false, entry_id: null, snapshot_id: null, covers_snapshots: 0, ots_status: 'skipped', tsas: [], ots_reason: 'offline', ots_rate_limited: false, ots_retry_after_secs: null, ots_retry_until_ms: null, ots_error: null, warnings: [] };
		const headId = f.snaps.at(-1)?.id ?? null;
		if (ANCHOR_MODE === 'limit') throw new Error('Rate limit: timestamp cooldown active, try again in a minute');
		if (ANCHOR_MODE === 'unchanged') return { anchored: false, entry_id: null, snapshot_id: headId, covers_snapshots: 0, ots_status: 'none', tsas: [], ots_reason: null, ots_rate_limited: false, ots_retry_after_secs: null, ots_retry_until_ms: null, ots_error: null, warnings: [] };
		const uncovered = f.snaps.filter((s) => proofOf(f, s).state === 'saved');
		if (!uncovered.length) return { anchored: false, entry_id: null, snapshot_id: headId, covers_snapshots: 0, ots_status: 'none', tsas: [], ots_reason: null, ots_rate_limited: false, ots_retry_after_secs: null, ots_retry_until_ms: null, ots_error: null, warnings: [] };
		const entry = ulid(f.rand);
		const now = Date.now();
		let otsStatus = 'pending';
		let otsReason = null;
		let otsRateLimited = false;
		let otsRetryAfter = null;
		let otsRetryUntil = null;
		let otsError = null;
		const warnings = [];
		if (ANCHOR_MODE === 'cooldown' || ANCHOR_MODE === 'backoff' || ANCHOR_MODE === 'unreachable') {
			otsStatus = 'provisional';
			if (ANCHOR_MODE === 'cooldown') {
				otsReason = 'cooldown';
				otsRateLimited = true;
				otsRetryAfter = 29;
				otsRetryUntil = now + 29_000;
				warnings.push('OTS calendar cooldown active (29s remaining) — stored provisional .ots locally.');
			} else if (ANCHOR_MODE === 'backoff') {
				otsReason = 'calendar_backoff';
				otsRateLimited = true;
				otsRetryAfter = 300;
				otsRetryUntil = now + 300_000;
				warnings.push('OTS calendars temporarily in backoff (300s remaining) — stored provisional .ots locally.');
			} else {
				otsReason = 'calendar_unreachable';
				otsError = 'connection timed out';
				otsRetryAfter = 600;
				otsRetryUntil = now + 600_000;
				warnings.push('OTS calendar unreachable (connection timed out) — stored provisional .ots locally.');
			}
		}
		f.anchors.push({
			at: now, entry, last: uncovered.at(-1).id,
			ots_status: otsStatus, ots_reason: otsReason, ots_retry_until_ms: otsRetryUntil, ots_error: otsError
		});
		return {
			anchored: true, entry_id: entry, snapshot_id: uncovered.at(-1).id, covers_snapshots: uncovered.length,
			ots_status: otsStatus, tsas: ['FreeTSA', 'DigiCert'],
			ots_reason: otsReason, ots_rate_limited: otsRateLimited,
			ots_retry_after_secs: otsRetryAfter, ots_retry_until_ms: otsRetryUntil,
			ots_error: otsError, warnings
		};
	},

	async restore_snapshot({ path, snapshot_id, destination }) {
		const f = getFolder(path);
		const s = need(f.snaps.find((x) => x.id === snapshot_id), 'No such snapshot');
		if (/exists/i.test(destination)) throw new Error('Destination already exists and is not empty');
		return { destination, files_restored: s.file_count };
	},

	async export_replay({ path, from_snapshot_id, to_snapshot_id, destination_file }) {
		const f = getFolder(path);
		const i = from_snapshot_id ? f.snaps.findIndex((s) => s.id === from_snapshot_id) : 0;
		const j = to_snapshot_id ? f.snaps.findIndex((s) => s.id === to_snapshot_id) : f.snaps.length - 1;
		const n = Math.max(0, j - i + 1);
		await sleep(1200);
		return { path: destination_file, snapshots: n, bytes: n * 310_000 };
	},

	async verify_replay({ replay_path }) {
		const name = String(replay_path).split('/').pop();
		if (/broken/i.test(name)) throw new Error('Not a valid replay file');
		const f = [...folders.values()][0];
		await sleep(900);
		const snaps = (f?.snaps ?? []).slice(-24);
		const tampered = /tampered/i.test(name);
		const list = snaps.map((s, k) => {
			const bad = tampered && (k === 9 || k === 10);
			return {
				id: s.id, sequence: s.sequence, ok: !bad,
				reason: bad ? 'The files in this snapshot don’t match its fingerprint.' : null,
				proof_state: proofOf(f, s).state
			};
		});
		const fails = list.filter((x) => !x.ok).length;
		return {
			ok: fails === 0, snapshots: list,
			summary: fails === 0 ? `All ${list.length} snapshots check out.` : `${fails} of ${list.length} snapshots don’t check out.`
		};
	},

	async open_replay({ source_kind, path }) {
		const isFile = source_kind === 'file';
		const name = String(path || '').split('/').pop() || 'Replay';
		if (isFile && /broken/i.test(name)) throw new Error('Not a valid replay file');
		const folder = isFile ? [...folders.values()][0] : getFolder(path);
		const snaps = (folder?.snaps ?? []).slice(isFile ? -16 : 0);
		if (!snaps.length) throw new Error('There are no saved versions to replay yet.');
		const tampered = isFile && /tampered/i.test(name);
		const sessionId = `mock_replay_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
		const frames = buildMockReplayFrames(folder, snaps, { isFile, tampered });
		replaySessions.set(sessionId, {
			sessionId,
			source_kind,
			title: isFile ? name.replace(/\.oake-replay$/i, '') : folder.name,
			source_path: path,
			created_at: isFile ? new Date().toISOString() : null,
			isFile,
			tampered,
			frames
		});
		const totalFiles = frames.reduce((sum, fr) => sum + fr.files.filter((x) => x.status !== 'removed').length, 0);
		const totalBytes = frames.reduce((sum, fr) => sum + fr.summary.total_bytes, 0);
		const summaries = frames.map((fr) => fr.summary);
		const good = summaries.filter((s) => s.ok).length;
		const proven = summaries.filter((s) => s.ok && s.proof.state !== 'saved').length;
		const ok = good === summaries.length;
		return {
			session_id: sessionId,
			source_kind,
			title: isFile ? name.replace(/\.oake-replay$/i, '') : folder.name,
			source_path: path,
			created_at: isFile ? new Date().toISOString() : null,
			ok,
			summary: ok
				? `All ${summaries.length} versions rehashed and verified. ${proven} ${proven === 1 ? 'is' : 'are'} covered by a proof.`
				: `${summaries.length - good} of ${summaries.length} versions could not be verified.`,
			rehash_ms: 18 + summaries.length * 2,
			total_files_rehashed: totalFiles,
			total_bytes_rehashed: totalBytes,
			snapshots: summaries
		};
	},

	async close_replay({ session_id }) {
		replaySessions.delete(session_id);
		return { ok: true };
	},

	async replay_rehash({ session_id, sequence }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const targets = sequence != null ? sess.frames.filter((fr) => fr.summary.sequence === Number(sequence)) : sess.frames;
		if (!targets.length) throw new Error(`Version ${sequence} not found`);
		const summaries = targets.map((fr) => fr.summary);
		const filesRehashed = targets.reduce((sum, fr) => sum + fr.files.filter((x) => x.status !== 'removed').length, 0);
		const bytesRehashed = targets.reduce((sum, fr) => sum + fr.summary.total_bytes, 0);
		const good = summaries.filter((s) => s.ok).length;
		const ok = good === summaries.length;
		return {
			ok,
			rehash_ms: 9 + targets.length * 2,
			files_rehashed: filesRehashed,
			bytes_rehashed: bytesRehashed,
			snapshots: summaries,
			summary: sequence != null
				? ok
					? `Version ${sequence} rehashed: ${filesRehashed} ${filesRehashed === 1 ? 'file' : 'files'} match the recorded fingerprint.`
					: summaries[0].reason || `Version ${sequence} could not be verified.`
				: ok
					? `All ${summaries.length} versions rehashed and verified.`
					: `${summaries.length - good} of ${summaries.length} versions could not be verified.`
		};
	},

	async replay_state({ session_id, sequence }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const fr = need(sess.frames.find((x) => x.summary.sequence === Number(sequence)), `Version ${sequence} not found`);
		return {
			frame: fr.summary,
			rehash_ms: 6,
			files: fr.files.map(({ _content, _prevContent, ...pub }) => pub),
			skipped: []
		};
	},

	async replay_file_diff({ session_id, sequence, file_path }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const fr = need(sess.frames.find((x) => x.summary.sequence === Number(sequence)), `Version ${sequence} not found`);
		const entry = need(fr.files.find((x) => x.path === file_path), `File not found: ${file_path}`);
		const isBin = /\.(png|jpg|jpeg|gif|webp|pdf)$/i.test(file_path);
		if (isBin) {
			return {
				path: entry.path,
				status: entry.status,
				is_binary: true,
				truncated: false,
				size: entry.size,
				prev_size: entry.prev_size,
				recorded_sha256: entry.recorded_sha256,
				recomputed_sha256: entry.recomputed_sha256,
				hash_ok: entry.ok,
				content: null,
				image_data_url: null,
				diff_lines: [],
				additions: 0,
				deletions: 0
			};
		}
		const prevText = entry._prevContent ?? '';
		const curText = entry._content ?? '';
		const { lines, additions, deletions } = buildMockDiff(prevText, curText);
		return {
			path: entry.path,
			status: entry.status,
			is_binary: false,
			truncated: false,
			size: entry.size,
			prev_size: entry.prev_size,
			recorded_sha256: entry.recorded_sha256,
			recomputed_sha256: entry.recomputed_sha256,
			hash_ok: entry.ok,
			content: entry.status === 'removed' ? null : curText,
			image_data_url: null,
			diff_lines: lines,
			additions,
			deletions
		};
	},

	async replay_restore({ session_id, sequence, destination }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const fr = need(sess.frames.find((x) => x.summary.sequence === Number(sequence)), `Version ${sequence} not found`);
		if (!fr.summary.ok) throw new Error('Refusing to restore: this version does not match its fingerprint.');
		if (/exists/i.test(destination)) throw new Error('Destination already exists and is not empty');
		return { destination, files_restored: fr.summary.file_count };
	},

	// Preview only: a browser can't open a native dialog, so pretend the user picked something.
	async pick_path({ kind, name }) {
		const stamp = Math.floor(Math.random() * 90 + 10);
		if (kind === 'save') return { path: `~/Desktop/${name || 'replay.oake-replay'}` };
		if (kind === 'file') return { path: name ? `~/Downloads/${name}` : '~/Downloads/Thesis drafts.oake-replay' };
		return { path: `~/Documents/${name || `New research ${stamp}`}` };
	}
};

/** Wraps every mock command with latency and optional forced failures. */
export function wrapMocks() {
	const out = {};
	for (const [cmd, fn] of Object.entries(mockHandlers)) {
		out[cmd] = async (args = {}) => {
			if (LATENCY) await sleep(LATENCY);
			if (FAIL.has(cmd)) throw new Error('Mock failure: network unreachable');
			return fn(args);
		};
	}
	return out;
}
