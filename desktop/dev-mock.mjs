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

const SAVED = { state: 'saved', anchor_entry_id: null, anchored_at: null, tsa_count: 0, btc_block: null, btc_time: null, public_seq: null, public_url: null };

/** Like the backend: "confirmed" only for a published proof the ledger has checked on Bitcoin. */
function proofOf(folder, snap) {
	const a = folder.anchors.find((x) => x.at >= snap._t);
	if (!a) return { ...SAVED };
	const published = a.seq != null;
	const confirmed = published && Date.now() - a.at > folder.confirmedAfterMs;
	return {
		state: confirmed ? 'confirmed' : 'timestamped',
		anchor_entry_id: a.entry,
		anchored_at: new Date(a.at).toISOString(),
		tsa_count: 2,
		btc_block: confirmed ? 905_000 + Math.floor((a.at - (Date.now() - 31 * DAY)) / 600_000) : null,
		btc_time: confirmed ? new Date(a.at + 2 * HOUR).toISOString() : null,
		public_seq: published ? a.seq : null,
		public_url: published ? `${LEDGER}/records/view?seq=${a.seq}` : null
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

	async sync_proofs({ path, offline }) {
		const f = getFolder(path);
		const waiting = () => f.anchors.filter((a) => a.seq == null).length;
		const result = (published, problem) => ({ publish: f.publish, published, unpublished: waiting(), problem, ledger: LEDGER });
		if (offline || f.publish !== true) return result(0, null);
		if (LEDGER_PROBLEM && waiting()) {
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
		for (const a of f.anchors) if (a.seq == null) { a.seq = nextSeq++; published++; }
		return result(published, null);
	},

	async snapshot_changes({ path, snapshot_id }) {
		const f = getFolder(path);
		const s = need(f.snaps.find((x) => x.id === snapshot_id), 'No such snapshot');
		return changesOf(f, s);
	},

	async anchor_workspace({ path, offline }) {
		const f = getFolder(path);
		if (offline) return { anchored: false, entry_id: null, snapshot_id: null, covers_snapshots: 0, ots_status: 'skipped', tsas: [] };
		const headId = f.snaps.at(-1)?.id ?? null;
		if (ANCHOR_MODE === 'limit') throw new Error('Rate limit: timestamp cooldown active, try again in a minute');
		if (ANCHOR_MODE === 'unchanged') return { anchored: false, entry_id: null, snapshot_id: headId, covers_snapshots: 0, ots_status: 'none', tsas: [] };
		const uncovered = f.snaps.filter((s) => proofOf(f, s).state === 'saved');
		if (!uncovered.length) return { anchored: false, entry_id: null, snapshot_id: headId, covers_snapshots: 0, ots_status: 'none', tsas: [] };
		const entry = ulid(f.rand);
		f.anchors.push({ at: Date.now(), entry, last: uncovered.at(-1).id });
		return { anchored: true, entry_id: entry, snapshot_id: uncovered.at(-1).id, covers_snapshots: uncovered.length, ots_status: 'pending', tsas: ['FreeTSA', 'DigiCert'] };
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
