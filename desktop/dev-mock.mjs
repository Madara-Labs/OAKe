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
	return {
		path,
		name: path.split('/').pop(),
		snaps,
		anchors,
		confirmedAfterMs: confirmedAfterHours * HOUR,
		rand: r,
		calls: 0,
		exists: true,
		publish: null,
		respect_gitignore: true,
		proof_interval_hours: null,
		oakeignore: '',
		notes: new Map(),
		looseObjects: Math.max(4, Math.min(48, snaps.length * 2)),
		bridgeManifests: 0
	};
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
	const meta = folder.notes?.get(s.manifest_hash) || null;
	return {
		...rest,
		proof: proofOf(folder, s),
		note: meta?.note ?? null,
		pinned: Boolean(meta?.pinned)
	};
}

const mockPrefs = { keep_in_tray: true, notifications_enabled: true };
let mockAutostart = false;

function mockIsDirectlyProven(folder, snap) {
	return folder.anchors.some((a) => a.last === snap.id);
}

function mockIsPinnedOrNoted(folder, snap) {
	const m = folder.notes?.get(snap.manifest_hash);
	return Boolean(m && (m.pinned || (m.note && m.note.trim())));
}

function mockPlanRetention(folder, policy) {
	const now = Date.now();
	const snaps = folder.snaps || [];
	if (!snaps.length) return { kept: [], pruned: 0, provenKept: 0, pinnedKept: 0, bridges: 0 };
	const cutoff = policy === 'keep_7_days' ? now - 7 * DAY : policy === 'keep_30_days' ? now - 30 * DAY : null;
	const kept = [];
	let provenKept = 0;
	let pinnedKept = 0;
	snaps.forEach((s, idx) => {
		const isProven = mockIsDirectlyProven(folder, s);
		const isPinned = mockIsPinnedOrNoted(folder, s);
		const isHead = idx === snaps.length - 1;
		const recent = cutoff != null && s._t >= cutoff;
		const keep = policy === 'compact_only' || isProven || isPinned || isHead || recent;
		if (keep) {
			kept.push(s);
			if (isProven) provenKept++;
			if (isPinned) pinnedKept++;
		}
	});
	const pruned = snaps.length - kept.length;
	const span = kept.length >= 2 ? kept[kept.length - 1].sequence - kept[0].sequence + 1 : kept.length;
	const bridges = Math.max(0, span - kept.length);
	return { kept, pruned, provenKept, pinnedKept, bridges };
}

function mockFolderStorage(folder) {
	const snaps = folder.snaps || [];
	const loose = folder.looseObjects ?? 0;
	const gitPackBytes = snaps.length * 145_000;
	const gitLooseBytes = loose * 58_000;
	const gitBytes = gitPackBytes + gitLooseBytes;
	const manifestsBytes = (snaps.length + (folder.bridgeManifests || 0)) * 3_400;
	const proofsBytes = (folder.anchors?.length || 0) * 9_200;
	const metadataBytes = 12_000 + snaps.length * 240;
	const provenCount = snaps.filter((s) => mockIsDirectlyProven(folder, s)).length;
	const pinnedCount = snaps.filter((s) => mockIsPinnedOrNoted(folder, s)).length;
	return {
		path: folder.path,
		name: folder.name,
		exists: folder.exists !== false,
		git_bytes: gitBytes,
		git_pack_bytes: gitPackBytes,
		git_loose_bytes: gitLooseBytes,
		git_loose_objects: loose,
		manifests_bytes: manifestsBytes,
		proofs_bytes: proofsBytes,
		metadata_bytes: metadataBytes,
		total_bytes: gitBytes + manifestsBytes + proofsBytes + metadataBytes,
		snapshot_count: snaps.length,
		proven_count: provenCount,
		pinned_count: pinnedCount,
		unproven_count: snaps.length - provenCount,
		bridge_manifest_count: folder.bridgeManifests || 0,
		prunable_proven_only: mockPlanRetention(folder, 'proven_only').pruned,
		prunable_keep_7_days: mockPlanRetention(folder, 'keep_7_days').pruned,
		prunable_keep_30_days: mockPlanRetention(folder, 'keep_30_days').pruned,
		estimated_compact_reclaim_bytes: loose >= 4 ? Math.round(gitLooseBytes * 0.45) : 0
	};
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
		const f = getFolder(path);
		return {
			publish: f.publish,
			respect_gitignore: f.respect_gitignore !== false,
			proof_interval_hours: f.proof_interval_hours ?? null
		};
	},

	async set_folder_publish({ path, publish }) {
		const f = getFolder(path);
		f.publish = Boolean(publish);
		return {
			publish: f.publish,
			respect_gitignore: f.respect_gitignore !== false,
			proof_interval_hours: f.proof_interval_hours ?? null
		};
	},

	async set_folder_interval({ path, hours }) {
		const f = getFolder(path);
		f.proof_interval_hours = hours == null ? null : Number(hours);
		return {
			publish: f.publish,
			respect_gitignore: f.respect_gitignore !== false,
			proof_interval_hours: f.proof_interval_hours
		};
	},

	async set_snapshot_meta({ path, snapshot_id, note, pinned }) {
		const f = getFolder(path);
		const s = need(f.snaps.find((x) => x.id === snapshot_id), 'No such snapshot');
		const cur = f.notes.get(s.manifest_hash) || { note: null, pinned: false };
		if (note !== undefined) {
			const trimmed = String(note || '').trim().slice(0, 240);
			cur.note = trimmed || null;
		}
		if (pinned !== undefined && pinned !== null) {
			cur.pinned = Boolean(pinned);
		}
		if (!cur.pinned && !cur.note) f.notes.delete(s.manifest_hash);
		else f.notes.set(s.manifest_hash, cur);
		return toSummary(f, s);
	},

	async relink_workspace({ old_path, new_path }) {
		const prev = folders.get(old_path);
		const nextName = String(new_path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || new_path;
		if (prev) {
			folders.delete(old_path);
			prev.path = new_path;
			prev.name = nextName;
			prev.exists = !/missing/i.test(new_path);
			folders.set(new_path, prev);
			return { path: prev.path, name: prev.name, exists: prev.exists };
		}
		const fresh = buildFolder(new_path, { seed: 41, days: 1, perDay: 1, anchorEveryHours: 24 });
		folders.set(new_path, fresh);
		return { path: fresh.path, name: fresh.name, exists: true };
	},

	async get_folder_ignore_rules({ path }) {
		const f = getFolder(path);
		return {
			respect_gitignore: f.respect_gitignore !== false,
			has_gitignore: true,
			oakeignore_exists: Boolean(f.oakeignore && f.oakeignore.trim()),
			oakeignore_content: f.oakeignore || '',
			default_ignored_dirs: ['node_modules', 'target', 'dist', 'build', '.venv', '__pycache__', '.cache'],
			default_ignored_files: ['.DS_Store', 'Thumbs.db', '~$*', '*.tmp', '*.swp', '*.pyc'],
			sample_ignored_paths: ['node_modules/', '.DS_Store', 'scratch/tmp-cache.tmp'],
			ignored_count: 14,
			tracked_count: f.snaps[f.snaps.length - 1]?.file_count ?? 24
		};
	},

	async save_folder_ignore_rules({ path, oakeignore_content, respect_gitignore }) {
		const f = getFolder(path);
		f.oakeignore = String(oakeignore_content || '');
		f.respect_gitignore = Boolean(respect_gitignore);
		return mockHandlers.get_folder_ignore_rules({ path });
	},

	async export_proof_bundle({ path, snapshot_id, destination_file }) {
		const f = getFolder(path);
		const s = need(f.snaps.find((x) => x.id === snapshot_id), 'No such snapshot');
		if (proofOf(f, s).state === 'saved') throw new Error('This version has not been proven yet.');
		return destination_file;
	},

	async export_proof_certificate({ path, snapshot_id, destination_file }) {
		const f = getFolder(path);
		const s = need(f.snaps.find((x) => x.id === snapshot_id), 'No such snapshot');
		if (proofOf(f, s).state === 'saved') throw new Error('This version has not been proven yet.');
		return destination_file;
	},

	async folder_storage_info({ path }) {
		const f = need(folders.get(path), `No such folder: ${path}`);
		return mockFolderStorage(f);
	},

	async all_storage_info() {
		const list = [...folders.values()].map(mockFolderStorage).sort((a, b) => b.total_bytes - a.total_bytes);
		return {
			total_bytes: list.reduce((a, x) => a + x.total_bytes, 0),
			git_bytes: list.reduce((a, x) => a + x.git_bytes, 0),
			manifests_bytes: list.reduce((a, x) => a + x.manifests_bytes, 0),
			proofs_bytes: list.reduce((a, x) => a + x.proofs_bytes, 0),
			metadata_bytes: list.reduce((a, x) => a + x.metadata_bytes, 0),
			total_snapshots: list.reduce((a, x) => a + x.snapshot_count, 0),
			total_proven: list.reduce((a, x) => a + x.proven_count, 0),
			total_prunable_proven_only: list.reduce((a, x) => a + x.prunable_proven_only, 0),
			folders: list
		};
	},

	async preview_prune_storage({ path, policy }) {
		const f = getFolder(path);
		const info = mockFolderStorage(f);
		const plan = mockPlanRetention(f, policy);
		const frac = f.snaps.length ? plan.pruned / f.snaps.length : 0;
		const estPrune = Math.round(info.git_bytes * frac * 0.65);
		const estReclaim = Math.min(info.git_bytes, info.estimated_compact_reclaim_bytes + estPrune);
		return {
			policy,
			total_snapshots: f.snaps.length,
			kept_snapshots: plan.kept.length,
			pruned_snapshots: plan.pruned,
			proven_kept: plan.provenKept,
			pinned_kept: plan.pinnedKept,
			bridge_manifests_preserved: plan.bridges,
			current_bytes: info.total_bytes,
			estimated_after_bytes: Math.max(0, info.total_bytes - estReclaim),
			estimated_reclaim_bytes: estReclaim,
			can_compact_loose: info.git_loose_objects > 0
		};
	},

	async compact_folder_storage({ path }) {
		return mockHandlers.prune_folder_storage({ path, policy: 'compact_only' });
	},

	async prune_folder_storage({ path, policy }) {
		const f = getFolder(path);
		const before = mockFolderStorage(f);
		const plan = mockPlanRetention(f, policy);
		f.snaps = plan.kept;
		f.looseObjects = 0;
		f.bridgeManifests = plan.bridges;
		const after = mockFolderStorage(f);
		return {
			policy,
			kept_snapshots: plan.kept.length,
			pruned_snapshots: plan.pruned,
			proven_kept: plan.provenKept,
			pinned_kept: plan.pinnedKept,
			bridge_manifests_preserved: plan.bridges,
			bytes_before: before.total_bytes,
			bytes_after: after.total_bytes,
			bytes_reclaimed: Math.max(0, before.total_bytes - after.total_bytes),
			verified_after: true
		};
	},

	async export_key_backup({ destination_file }) {
		return destination_file;
	},

	async rotate_key_desktop({ successor_dir, offline }) {
		return {
			from_pubkey: 'ed25519:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
			to_pubkey: 'ed25519:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
			entry_id: ulid(rng(91)),
			bundle_path: `${successor_dir}/handover.oake-succession.zip`,
			tsa_count: offline ? 0 : 2,
			ots_status: offline ? 'provisional' : 'pending',
			published_to: null,
			warnings: []
		};
	},

	async reveal_in_file_manager() {
		return { ok: true };
	},

	async get_desktop_prefs() {
		return { ...mockPrefs };
	},

	async set_desktop_prefs({ keep_in_tray, notifications_enabled }) {
		if (keep_in_tray != null) mockPrefs.keep_in_tray = Boolean(keep_in_tray);
		if (notifications_enabled != null) mockPrefs.notifications_enabled = Boolean(notifications_enabled);
		return { ...mockPrefs };
	},

	async get_autostart() {
		return mockAutostart;
	},

	async set_autostart({ enabled }) {
		mockAutostart = Boolean(enabled);
		return mockAutostart;
	},

	async send_desktop_notification() {
		return mockPrefs.notifications_enabled;
	},

	async sync_watched_folders() {
		return { ok: true };
	},

	async get_pending_open_paths() {
		return [];
	},

	async set_tray_status() {
		return { ok: true };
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

	async list_folder_files({ path }) {
		getFolder(path);
		const names = ['README.md', 'notes/ideas.txt', 'notes/2026/plan.md', 'src/main.rs', 'src/lib.rs', 'src/util/hash.rs', 'assets/logo.png', 'assets/cover.jpg', 'draft.docx', 'budget.xlsx'];
		const dirs = new Set();
		const entries = [];
		for (const n of names) {
			const parts = n.split('/');
			for (let i = 1; i < parts.length; i++) {
				const d = parts.slice(0, i).join('/');
				if (!dirs.has(d)) { dirs.add(d); entries.push({ path: d, name: parts[i - 1], is_dir: true, size: 0, modified_ms: 0 }); }
			}
			entries.push({ path: n, name: parts.at(-1), is_dir: false, size: 1200 + n.length * 3100, modified_ms: Date.now() - n.length * 3_600_000 });
		}
		entries.sort((a, b) => a.path.localeCompare(b.path));
		return { entries, truncated: false };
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

	async replay_state({ session_id, sequence, compare_sequence }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const fr = need(sess.frames.find((x) => x.summary.sequence === Number(sequence)), `Version ${sequence} not found`);
		const cmp = compare_sequence != null
			? sess.frames.find((x) => x.summary.sequence === Number(compare_sequence)) || null
			: null;
		if (!cmp) {
			return {
				frame: fr.summary,
				rehash_ms: 6,
				files: fr.files.map(({ _content, _prevContent, ...pub }) => pub),
				skipped: []
			};
		}
		const cmpMap = new Map(cmp.files.filter((x) => x.status !== 'removed').map((x) => [x.path, x]));
		const curMap = new Map(fr.files.filter((x) => x.status !== 'removed').map((x) => [x.path, x]));
		const allPaths = [...new Set([...cmpMap.keys(), ...curMap.keys()])].sort();
		const files = allPaths.map((p) => {
			const prev = cmpMap.get(p);
			const cur = curMap.get(p);
			let status = 'unchanged';
			if (!prev && cur) status = 'added';
			else if (prev && !cur) status = 'removed';
			else if (prev && cur && prev._content !== cur._content) status = 'modified';
			const base = cur || prev;
			return {
				path: p,
				status,
				size: cur ? cur.size : 0,
				prev_size: prev ? prev.size : null,
				recorded_sha256: cur ? cur.recorded_sha256 : null,
				recomputed_sha256: cur ? cur.recomputed_sha256 : null,
				ok: base.ok,
				reason: base.reason
			};
		});
		return {
			frame: {
				...fr.summary,
				added: files.filter((x) => x.status === 'added').length,
				modified: files.filter((x) => x.status === 'modified').length,
				removed: files.filter((x) => x.status === 'removed').length
			},
			rehash_ms: 6,
			files,
			skipped: []
		};
	},

	async replay_file_diff({ session_id, sequence, file_path, compare_sequence }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const fr = need(sess.frames.find((x) => x.summary.sequence === Number(sequence)), `Version ${sequence} not found`);
		const cmp = compare_sequence != null
			? sess.frames.find((x) => x.summary.sequence === Number(compare_sequence)) || null
			: null;
		const entry = fr.files.find((x) => x.path === file_path) || null;
		const cmpEntry = cmp ? cmp.files.find((x) => x.path === file_path) || null : null;
		if (!entry && !cmpEntry) throw new Error(`File not found: ${file_path}`);
		const active = entry || cmpEntry;
		const isBin = /\.(png|jpg|jpeg|gif|webp|pdf)$/i.test(file_path);
		const prevText = cmp ? (cmpEntry && cmpEntry.status !== 'removed' ? cmpEntry._content ?? '' : '') : (entry?._prevContent ?? '');
		const curText = entry && entry.status !== 'removed' ? entry._content ?? '' : '';
		const status = cmp
			? (!cmpEntry || cmpEntry.status === 'removed') && entry && entry.status !== 'removed'
				? 'added'
				: (!entry || entry.status === 'removed')
					? 'removed'
					: prevText !== curText
						? 'modified'
						: 'unchanged'
			: active.status;
		if (isBin) {
			return {
				path: file_path,
				status,
				is_binary: true,
				truncated: false,
				size: entry && entry.status !== 'removed' ? entry.size : 0,
				prev_size: cmp ? (cmpEntry?.size ?? null) : active.prev_size,
				recorded_sha256: entry?.recorded_sha256 ?? null,
				recomputed_sha256: entry?.recomputed_sha256 ?? null,
				hash_ok: active.ok,
				content: null,
				image_data_url: null,
				diff_lines: [],
				additions: 0,
				deletions: 0
			};
		}
		const { lines, additions, deletions } = buildMockDiff(prevText, curText);
		return {
			path: file_path,
			status,
			is_binary: false,
			truncated: false,
			size: entry && entry.status !== 'removed' ? entry.size : 0,
			prev_size: cmp ? (cmpEntry?.size ?? null) : active.prev_size,
			recorded_sha256: entry?.recorded_sha256 ?? null,
			recomputed_sha256: entry?.recomputed_sha256 ?? null,
			hash_ok: active.ok,
			content: status === 'removed' ? null : curText,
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

	async replay_restore_file({ session_id, sequence, file_path, destination_file }) {
		const sess = need(replaySessions.get(session_id), 'Replay session expired');
		const fr = need(sess.frames.find((x) => x.summary.sequence === Number(sequence)), `Version ${sequence} not found`);
		if (!fr.summary.ok) throw new Error('Refusing to restore: this version does not match its fingerprint.');
		need(fr.files.find((x) => x.path === file_path && x.status !== 'removed'), `File not found: ${file_path}`);
		if (/exists/i.test(destination_file)) throw new Error('File already exists');
		return { destination: destination_file, files_restored: 1 };
	},

	// Preview only: a browser can't open a native dialog, so pretend the user picked something.
	async pick_path({ kind, name }) {
		const stamp = Math.floor(Math.random() * 90 + 10);
		if (kind === 'save') return { path: `~/Desktop/${name || 'replay.oake-replay'}` };
		if (kind === 'file') return { path: name ? `~/Downloads/${name}` : '~/Downloads/Thesis drafts.oake-replay' };
		return { path: `~/Documents/${name || `New research ${stamp}`}` };
	}
};

// ---------------------------------------------------------------------------
// Google Drive (in-memory): sign-in, folder browsing, mirror, upload
// ---------------------------------------------------------------------------

const drive = { connected: false, email: null, mirrors: new Map() };
const DRIVE_TREE = {
	root: [
		{ id: 'drv-thesis', name: 'Thesis', mime_type: 'application/vnd.google-apps.folder' },
		{ id: 'drv-lab', name: 'Lab notebook', mime_type: 'application/vnd.google-apps.folder' }
	],
	'drv-thesis': [{ id: 'drv-thesis-figs', name: 'Figures', mime_type: 'application/vnd.google-apps.folder' }]
};

function driveGuard(offline) {
	if (offline) throw new Error('Offline mode: Google Drive is unavailable');
	if (!drive.connected) throw new Error('reconnect_google');
}

Object.assign(mockHandlers, {
	async drive_status() {
		return { configured: true, connected: drive.connected, email: drive.email };
	},
	async drive_sign_in() {
		drive.connected = true;
		drive.email = 'researcher@example.com';
		return { configured: true, connected: true, email: drive.email };
	},
	async drive_sign_out() {
		drive.connected = false;
		drive.email = null;
		return null;
	},
	async drive_list_folders({ parent_id = null, offline = false } = {}) {
		driveGuard(offline);
		return (DRIVE_TREE[parent_id || 'root'] || []).map((f) => ({ ...f, md5: null, size: null, parents: [parent_id || 'root'] }));
	},
	async drive_add_folder({ folder_id, folder_name, export_native = false, offline = false } = {}) {
		driveGuard(offline);
		if (!folder_id) throw new Error('Choose a Drive folder first');
		const dir = `/mock/oake/drive/${drive.email}/${folder_id}/${folder_name || folder_id}`;
		if (drive.mirrors.has(dir)) throw new Error('This Google Drive folder is already added');
		drive.mirrors.set(dir, folder_id);
		await mockHandlers.add_workspace({ path: dir });
		return { path: dir, files: 12, skipped_native: export_native ? [] : ['Meeting notes (Google Doc)'] };
	},
	async drive_resync({ path, offline = false } = {}) {
		driveGuard(offline);
		if (!drive.mirrors.has(path)) throw new Error('This folder is not a Google Drive mirror');
		return { path, files: 12, skipped_native: [] };
	},
	async drive_upload_folder({ path, offline = false } = {}) {
		driveGuard(offline);
		if (drive.mirrors.has(path) || String(path).includes('/oake/drive/')) {
			throw new Error("This folder is a mirror of a Google Drive folder; it can't be uploaded back");
		}
		return { drive_folder_id: 'mock-drive-folder', uploaded: 7, unchanged: 0 };
	}
});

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
