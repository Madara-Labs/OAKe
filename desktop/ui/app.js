/**
 * OAKe desktop: protect a folder, prove when each version existed, publish the proof.
 *
 * One automatic flow per folder: save a version → get proof of time (timestamp) → publish
 * the proof's public record → later, Bitcoin confirmation read back from the ledger.
 * Words on screen: folder, version, proof, public record, replay file. No other jargon.
 *
 * Runs inside Tauri v2 (`window.__TAURI_INTERNALS__.invoke`) or, in a browser,
 * against `node desktop/dev-server.mjs` via `fetch('/api/<command>')`.
 * Backend commands used: see desktop/UI-COMMANDS.md.
 */
(() => {
	'use strict';

	const isTauri = Boolean(
		window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function'
	);
	const Autosave = globalThis.OakeAutosave;
	const Status = globalThis.OakeStatus;
	const Whimsy = globalThis.OakeWhimsy;
	const Themes = globalThis.OakeThemes;
	const Search = globalThis.OakeSearch;
	const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

	const KEY_HOURS = 'oake-desktop-autosave-hours';
	const KEY_LAST = 'oake-desktop-anchor-last';
	const KEY_MANUAL_LAST = 'oake-desktop-manual-last';
	const KEY_OFFLINE = 'oake-desktop-offline';
	const KEY_PUBLISH_DEFAULT = 'oake-desktop-publish-default';

	const DEFAULT_HOURS = 6;
	const TICK_MS = 60_000; // save every folder, run due proofs, retry publishing
	const SYNC_EVERY_MS = 30 * 60_000; // Bitcoin progress check for published folders
	const DAYS_PER_PAGE = 14;
	const CHANGES_SHOWN = 100;

	const storedHours = localStorage.getItem(KEY_HOURS);
	const state = {
		view: 'home', // 'home' | 'folder' | 'replay'
		folders: null, // null = loading
		foldersError: null,
		cards: {}, // path -> { snaps: SnapshotSummary[] | null }
		info: {}, // path -> { publish, phase, problem, firstRun, syncedAt }
		folder: null, // see openFolder()
		replay: null, // see openReplay()
		menuOpen: false,
		themeMenuOpen: false,
		spotlight: { query: '', activeIndex: 0, results: [] },
		hours: storedHours === null ? DEFAULT_HOURS : Autosave.normalizeHours(storedHours),
		offline: localStorage.getItem(KEY_OFFLINE) === 'true',
		publishDefault: localStorage.getItem(KEY_PUBLISH_DEFAULT) !== 'false',
		anchorLast: readJson(KEY_LAST, {}),
		manualLast: Number(localStorage.getItem(KEY_MANUAL_LAST)) || 0,
		busy: new Set(), // folders with a proof or publish running
		saving: new Set(), // folders with a snapshot scan currently in flight
		busyModal: false,
		flow: null, // the dialog currently open: { kind, ... }
		proofDrawerSnapId: null
	};

	function readJson(key, fallback) {
		try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
	}

	const infoOf = (path) => (state.info[path] ||= { publish: null, phase: null, problem: null, firstRun: false, syncedAt: 0 });

	// ========================================================================
	// Backend bridge
	// ========================================================================

	function toCamelKeys(obj) {
		const out = {};
		for (const [k, v] of Object.entries(obj || {})) out[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v;
		return out;
	}

	async function rawInvoke(cmd, args = {}) {
		if (isTauri) {
			try {
				return await window.__TAURI_INTERNALS__.invoke(cmd, toCamelKeys(args));
			} catch (err) {
				throw err instanceof Error ? err : new Error(String(err));
			}
		}
		const res = await fetch(`/api/${encodeURIComponent(cmd)}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(args)
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(data.error || data.message || `Command ${cmd} failed (${res.status})`);
		return data;
	}

	const WHAT = {
		list_workspaces: 'load your folders',
		add_workspace: 'protect that folder',
		remove_workspace: 'stop protecting that folder',
		snapshot_workspace: 'save this folder',
		list_snapshots: 'load the versions',
		snapshot_changes: 'list the changed files',
		anchor_workspace: 'get proof of time',
		sync_proofs: 'publish the proof',
		folder_settings: 'read this folder’s settings',
		set_folder_publish: 'change publishing for this folder',
		inspect_folder_proofs: 'check for earlier proofs in this folder',
		open_public_record: 'open the public record',
		restore_snapshot: 'restore this version',
		export_replay: 'save the replay file',
		verify_replay: 'check that file',
		verify_bundle: 'check that proof',
		open_replay: 'open that replay',
		close_replay: 'close the replay',
		replay_rehash: 'rehash those versions',
		replay_state: 'load that version',
		replay_file_diff: 'load that file',
		replay_restore: 'restore that version'
	};

	/** Turns whatever the backend said into a calm, specific sentence. Raw text never reaches the screen. */
	function friendly(cmd, err) {
		const raw = String((err && err.message) || err || '').toLowerCase();
		const what = WHAT[cmd] || 'finish that';
		if (/already exists|not empty/.test(raw))
			return `OAKe couldn't ${what}: that location already has files in it. Choose an empty place.`;
		if (/no such|not found|does not exist|enoent|missing/.test(raw))
			return `OAKe couldn't ${what}: it can't find the folder or file. It may have been moved or renamed.`;
		if (/permission|denied|eacces|eperm|read-only/.test(raw))
			return `OAKe couldn't ${what}: it isn't allowed to use that location. Choose another one, or allow access in your system settings.`;
		if (/space|enospc|quota/.test(raw))
			return `OAKe couldn't ${what}: there isn't enough free space. Free some up and try again.`;
		if (/network|timeout|timed out|unreachable|offline|dns|connect|fetch/.test(raw))
			return `OAKe couldn't ${what}: the internet services it needs can't be reached. Check your connection and try again.`;
		if (/rate|cooldown|too soon|too many/.test(raw))
			return `OAKe couldn't ${what}: it asked a moment ago. Wait a few minutes and try again.`;
		if (/corrupt|invalid|malformed|not a valid|unsupported/.test(raw))
			return `OAKe couldn't ${what}: that file isn't a valid OAKe file.`;
		return `OAKe couldn't ${what}. Nothing was changed. Try again in a moment.`;
	}

	async function call(cmd, args = {}) {
		try {
			return await rawInvoke(cmd, args);
		} catch (err) {
			console.debug(`[oake] ${cmd} failed`, err);
			const wrapped = new Error(friendly(cmd, err));
			wrapped.cause = err;
			throw wrapped;
		}
	}

	// ----- Native pickers -----------------------------------------------------

	async function pickFolder(title) {
		try {
			if (isTauri) {
				const r = await window.__TAURI_INTERNALS__.invoke('plugin:dialog|open', {
					options: { directory: true, multiple: false, title }
				});
				return r || null;
			}
			return (await rawInvoke('pick_path', { kind: 'folder' })).path;
		} catch {
			toast("OAKe couldn't open the folder chooser. Try dropping the folder onto the window instead.", 'error');
			return null;
		}
	}

	async function pickSavePath(title, defaultName) {
		try {
			if (isTauri) {
				const r = await window.__TAURI_INTERNALS__.invoke('plugin:dialog|save', {
					options: { title, defaultPath: defaultName, filters: [{ name: 'OAKe replay file', extensions: ['oake-replay'] }] }
				});
				return r || null;
			}
			return (await rawInvoke('pick_path', { kind: 'save', name: defaultName })).path;
		} catch {
			toast("OAKe couldn't open the save chooser. Try again.", 'error');
			return null;
		}
	}

	async function pickCheckFile() {
		try {
			if (isTauri) {
				const r = await window.__TAURI_INTERNALS__.invoke('plugin:dialog|open', {
					options: {
						multiple: false,
						title: 'Choose a file to check',
						filters: [{ name: 'OAKe replay or proof file', extensions: ['oake-replay', 'zip'] }]
					}
				});
				return r || null;
			}
			return (await rawInvoke('pick_path', { kind: 'file' })).path;
		} catch {
			toast("OAKe couldn't open the file chooser. Try dropping the file onto the window instead.", 'error');
			return null;
		}
	}

	// ========================================================================
	// Helpers
	// ========================================================================

	const $ = (id) => document.getElementById(id);
	const esc = (v) =>
		String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
	const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
	const NUM_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];
	const numWord = (n) => (n >= 0 && n < NUM_WORDS.length ? NUM_WORDS[n] : String(n));

	const dateOf = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : d; };
	const fmtClock = (iso) => dateOf(iso)?.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) ?? '';
	const fmtShort = (iso) =>
		dateOf(iso)?.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) ?? '';
	const fmtUtc = (iso) => {
		const d = dateOf(iso);
		if (!d) return '';
		const s = d.toLocaleString('en-GB', {
			timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
		});
		return `${s} UTC`;
	};
	const dayKey = (iso) => { const d = dateOf(iso); return d ? `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` : '?'; };
	function dayLabel(iso) {
		const d = dateOf(iso);
		if (!d) return '';
		const today = new Date();
		if (dayKey(iso) === dayKey(today.toISOString())) return 'Today';
		const y = new Date(today); y.setDate(y.getDate() - 1);
		if (dayKey(iso) === dayKey(y.toISOString())) return 'Yesterday';
		const withYear = d.getFullYear() !== today.getFullYear();
		return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', ...(withYear ? { year: 'numeric' } : {}) });
	}
	const bytesLabel = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
	const sepOf = (p) => (/^[A-Za-z]:\\|\\/.test(p) && !p.includes('/') ? '\\' : '/');
	const joinPath = (dir, name) => `${dir.replace(/[\\/]+$/, '')}${sepOf(dir)}${name}`;
	const baseName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
	const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '-').trim() || 'folder';
	const offlineNow = () => state.offline || navigator.onLine === false;
	const snapsOf = (path) => (state.folder?.path === path ? state.folder.snaps : state.cards[path]?.snaps);

	function toast(message, kind = 'info') {
		const el = document.createElement('div');
		el.className = `toast ${kind}`;
		const icon = document.createElement('span');
		icon.className = 'toast-leaf';
		icon.setAttribute('aria-hidden', 'true');
		icon.innerHTML = Whimsy.LEAF_SVG;
		const text = document.createElement('span');
		text.textContent = message;
		el.append(icon, text);
		$('toasts').appendChild(el);
		const ttl = kind === 'error' ? 7000 : 4000;
		setTimeout(() => {
			el.classList.add('is-leaving');
			setTimeout(() => el.remove(), 260);
		}, ttl);
	}

	const ICON = {
		chevron: '<svg class="snap-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
		back: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
		more: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
		check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7"/></svg>',
		cross: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
		close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
		folder: '<svg class="mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5 12 11l2.5 2.5"/></svg>',
		done: '<svg class="success-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="m7.5 12.5 3 3 6-6.5"/></svg>',
		play: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13l11-6.5z"/></svg>',
		pause: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
		prev: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
		next: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
		first: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6v12M18 6l-6 6 6 6"/></svg>',
		last: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6v12M6 6l6 6-6 6"/></svg>',
		rehash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
		search: '<svg class="spotlight-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>'
	};

	// ----- Proof chip ---------------------------------------------------------

	const CHIPS = {
		saved: ['Saved', 'chip-saved', ''],
		timestamped: ['Proven', 'chip-timestamped', ICON.check],
		confirmed: ['Confirmed on Bitcoin', 'chip-confirmed', ICON.check]
	};
	function chip(stateName) {
		const [label, cls, icon] = CHIPS[stateName] || CHIPS.saved;
		return `<span class="chip ${cls}">${icon}${label}</span>`;
	}

	function summarize(s) {
		if (!s.parent_id) return `First version, ${plural(s.file_count, 'file')}`;
		const parts = [];
		if (s.modified) parts.push(`${plural(s.modified, 'file')} changed`);
		if (s.added) parts.push(`${s.added} added`);
		if (s.removed) parts.push(`${s.removed} removed`);
		return parts.length ? parts.join(', ') : 'No file changes';
	}

	// ----- Status -------------------------------------------------------------

	function statusOf(path) {
		const f = state.folders?.find((x) => x.path === path);
		const info = infoOf(path);
		const now = Date.now();
		return Status.folderStatus({
			exists: f ? f.exists : true,
			snaps: snapsOf(path) ?? null,
			publish: info.publish,
			phase: info.phase,
			problem: info.problem,
			offline: offlineNow(),
			hours: state.hours,
			nextProofAt: Status.nextProofAt(state.hours, state.anchorLast[path] || 0, now),
			now
		});
	}

	function proveNowOf(path) {
		const f = state.folders?.find((x) => x.path === path);
		const info = infoOf(path);
		return Status.proveNowState({
			exists: f ? f.exists : true,
			snaps: snapsOf(path) ?? null,
			publish: info.publish,
			phase: info.phase,
			busy: state.busy.has(path),
			offline: offlineNow(),
			manualProofAt: state.manualLast,
			now: Date.now()
		});
	}

	function sendBitcoinOf(path) {
		const f = state.folders?.find((x) => x.path === path);
		const info = infoOf(path);
		return Status.sendBitcoinState({
			exists: f ? f.exists : true,
			snaps: snapsOf(path) ?? null,
			phase: info.phase,
			busy: state.busy.has(path),
			offline: offlineNow(),
			now: Date.now()
		});
	}

	let cooldownTimer = null;
	function scheduleCooldownRefresh(untilMs) {
		clearTimeout(cooldownTimer);
		cooldownTimer = null;
		if (!untilMs) return;
		const delay = Math.max(250, untilMs - Date.now() + 100);
		cooldownTimer = setTimeout(() => {
			cooldownTimer = null;
			if (state.view === 'folder') {
				refreshHead();
				flashReadyButton('prove-now');
			}
		}, delay);
	}

	const cooldownDurations = new Map();
	function cooldownDurationFor(untilMs, nominalMs) {
		const until = Number(untilMs) || 0;
		if (!until) return Status.MANUAL_COOLDOWN_MS;
		const existing = cooldownDurations.get(until);
		if (existing) return existing;
		const dur = Math.max(Number(nominalMs) || Status.MANUAL_COOLDOWN_MS, until - Date.now());
		cooldownDurations.set(until, dur);
		if (cooldownDurations.size > 32) {
			const oldest = cooldownDurations.keys().next().value;
			cooldownDurations.delete(oldest);
		}
		return dur;
	}

	function cooldownBtnAttrs(untilMs, durationMs, kind, path = '') {
		const dur = cooldownDurationFor(untilMs, durationMs);
		const m = Status.cooldownMetrics(untilMs, dur, Date.now());
		if (!m) return { cls: '', attrs: '' };
		return {
			cls: ' is-cooldown',
			attrs: ` data-cooldown-btn="${esc(kind)}" data-cooldown-until="${m.untilMs}" data-cooldown-duration="${m.totalMs}"${path ? ` data-cooldown-path="${esc(path)}"` : ''} style="--cooldown-pct:${m.pct}%"`
		};
	}

	function cooldownCueHtml({ untilMs, durationMs, label = 'Cooldown', compact = false, kind = 'prove', path = '' }) {
		const dur = cooldownDurationFor(untilMs, durationMs);
		const m = Status.cooldownMetrics(untilMs, dur, Date.now());
		if (!m) return '';
		const dashOffset = (100 - m.pct).toFixed(1);
		return `<span class="cooldown-cue${compact ? ' compact' : ''}" data-cooldown-until="${m.untilMs}" data-cooldown-duration="${m.totalMs}" data-cooldown-kind="${esc(kind)}"${path ? ` data-cooldown-path="${esc(path)}"` : ''}>
			<span class="cooldown-pill">
				<svg class="cooldown-ring" viewBox="0 0 20 20" aria-hidden="true">
					<circle class="cooldown-ring-bg" cx="10" cy="10" r="7.5" />
					<circle class="cooldown-ring-fg" cx="10" cy="10" r="7.5" pathLength="100" style="stroke-dashoffset:${dashOffset}" />
				</svg>
				<span class="cooldown-label">${esc(label)}</span>
				<span class="cooldown-time" aria-hidden="true">${esc(m.label)}</span>
			</span>
			<span class="cooldown-track" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(m.pct)}" aria-valuetext="${esc(`${m.label} remaining`)}">
				<span class="cooldown-bar-fill" style="width:${m.pct}%"></span>
			</span>
		</span>`;
	}

	function flashReadyButton(action) {
		const btn = document.querySelector(`#fv-status [data-action="${action}"]:not([disabled])`);
		if (!btn) return;
		btn.classList.remove('cooldown-ready');
		void btn.offsetWidth;
		btn.classList.add('cooldown-ready');
		setTimeout(() => btn.classList.remove('cooldown-ready'), 950);
	}

	let cooldownTickTimer = null;
	function stopCooldownTicker() {
		if (cooldownTickTimer !== null) {
			clearInterval(cooldownTickTimer);
			cooldownTickTimer = null;
		}
	}

	function syncCooldownCues() {
		const nodes = document.querySelectorAll('[data-cooldown-until]');
		if (!nodes.length) {
			stopCooldownTicker();
			return;
		}
		const now = Date.now();
		const expiredKinds = new Set();
		const expiredPaths = new Set();
		for (const el of nodes) {
			const untilMs = Number(el.dataset.cooldownUntil) || 0;
			const durationMs = Number(el.dataset.cooldownDuration) || Status.MANUAL_COOLDOWN_MS;
			const kind = el.dataset.cooldownBtn || el.dataset.cooldownKind || 'prove';
			const path = el.dataset.cooldownPath || '';
			const m = Status.cooldownMetrics(untilMs, durationMs, now);
			if (!m) {
				expiredKinds.add(kind);
				if (path) expiredPaths.add(path);
				continue;
			}
			if (el.hasAttribute('data-cooldown-btn')) {
				el.style.setProperty('--cooldown-pct', `${m.pct}%`);
			} else {
				const ring = el.querySelector('.cooldown-ring-fg');
				if (ring) ring.style.strokeDashoffset = (100 - m.pct).toFixed(1);
				const fill = el.querySelector('.cooldown-bar-fill');
				if (fill) fill.style.width = `${m.pct}%`;
				const time = el.querySelector('.cooldown-time');
				if (time && time.textContent !== m.label) time.textContent = m.label;
				const track = el.querySelector('.cooldown-track');
				if (track) {
					const val = String(Math.round(m.pct));
					if (track.getAttribute('aria-valuenow') !== val) track.setAttribute('aria-valuenow', val);
					const vt = `${m.label} remaining`;
					if (track.getAttribute('aria-valuetext') !== vt) track.setAttribute('aria-valuetext', vt);
				}
			}
		}
		// Keep provisional status sub-lines ticking down in sync with the visual cue.
		for (const subEl of document.querySelectorAll('[data-ots-sub]')) {
			const p = subEl.dataset.otsSub;
			if (!p) continue;
			const text = statusOf(p).sub;
			if (subEl.textContent !== text) subEl.textContent = text;
		}
		if ($('drawer').open && state.proofDrawerSnapId && state.folder) {
			const s = state.folder.snaps?.find((x) => x.id === state.proofDrawerSnapId);
			const drawerTextEl = document.querySelector('[data-ots-proof-text]');
			if (s && drawerTextEl) {
				const nextText = Status.otsProvisionalText(s.proof, now);
				if (drawerTextEl.textContent !== nextText) drawerTextEl.textContent = nextText;
			}
		}
		if (expiredKinds.size > 0) {
			if (state.view === 'folder') {
				refreshHead();
				if (expiredKinds.has('prove')) flashReadyButton('prove-now');
				if (expiredKinds.has('bitcoin')) flashReadyButton('send-bitcoin');
			} else if (state.view === 'home') {
				for (const path of expiredPaths) {
					const el = document.querySelector(`.card[data-path="${CSS.escape(path)}"] .card-status`);
					if (el) el.innerHTML = statusBlock(path, { compact: true });
				}
			}
			if ($('drawer').open && state.proofDrawerSnapId) {
				openProof(state.proofDrawerSnapId);
			}
		}
		if (!document.querySelector('[data-cooldown-until]')) {
			stopCooldownTicker();
		}
	}

	function ensureCooldownTicker() {
		if (!document.querySelector('[data-cooldown-until]')) {
			stopCooldownTicker();
			return;
		}
		if (cooldownTickTimer === null) {
			cooldownTickTimer = setInterval(syncCooldownCues, 250);
		}
	}

	const otsRetryTimers = new Map();
	function scheduleOtsRetry(path, untilMs) {
		const existing = otsRetryTimers.get(path);
		if (existing && existing.untilMs === untilMs) return;
		if (existing) clearTimeout(existing.timer);
		if (!untilMs || offlineNow()) {
			otsRetryTimers.delete(path);
			return;
		}
		const delay = Math.max(500, untilMs - Date.now() + 1000);
		if (delay > 30 * 60_000) return;
		const timer = setTimeout(() => {
			otsRetryTimers.delete(path);
			if (state.view === 'folder' && state.folder?.path === path) refreshHead();
			if (!offlineNow() && hasEligibleProvisional(path, Date.now())) {
				publishFolder(path);
			}
		}, delay);
		otsRetryTimers.set(path, { untilMs, timer });
	}

	/** The public record of the newest proven version, as { seq, url }, or null. */
	function recordOf(path) {
		const p = Status.newestProven(snapsOf(path))?.proof;
		return p && p.public_seq != null && p.public_url ? { seq: p.public_seq, url: p.public_url } : null;
	}

	function statusBlock(path, { compact = false } = {}) {
		const st = statusOf(path);
		const info = infoOf(path);
		const rec = recordOf(path);
		const sb = sendBitcoinOf(path);
		if (sb.retryUntil) scheduleOtsRetry(path, sb.retryUntil);
		const link = rec && !compact
			? `<button class="link" type="button" data-action="open-record" data-seq="${esc(rec.seq)}" data-url="${esc(rec.url)}">See the public record ↗</button>`
			: '';
		const retry = !compact && info.problem && !info.phase && !offlineNow()
			? ` <button class="btn" type="button" data-action="retry-folder" data-path="${esc(path)}">Try now</button>`
			: '';
		const btcCd = sb.retryUntil && !info.phase ? cooldownBtnAttrs(sb.retryUntil, sb.cooldownDurationMs, 'bitcoin', path) : { cls: '', attrs: '' };
		const sendBtc = !compact && sb.show && !info.phase
			? ` <button class="btn${btcCd.cls}" type="button" data-action="send-bitcoin" data-path="${esc(path)}"${btcCd.attrs} ${sb.disabled ? 'disabled' : ''}>Send to Bitcoin now</button>`
			: '';
		const btcCueLabel = sb.reason === 'calendar_backoff' ? 'Backoff' : sb.reason === 'calendar_unreachable' ? 'Retry in' : 'Cooldown';
		const btcCue = sb.show && sb.retryUntil && !info.phase
			? cooldownCueHtml({ untilMs: sb.retryUntil, durationMs: sb.cooldownDurationMs, label: btcCueLabel, compact, kind: 'bitcoin', path })
			: '';
		const subText = st.sub
			? (sb.retryUntil ? `<span data-ots-sub="${esc(path)}">${esc(st.sub)}</span>` : esc(st.sub))
			: '';
		return `<p class="status tone-${esc(st.tone)}"><span class="dot" aria-hidden="true"></span><span>${esc(st.text)}</span></p>
			${subText || retry || sendBtc || btcCue ? `<p class="status-sub">${subText}${retry}${sendBtc}${btcCue}</p>` : ''}
			${link ? `<p class="status-sub">${link}</p>` : ''}`;
	}

	/** The steps shown while a newly added folder goes through the flow for the first time. */
	function firstRunSteps(path) {
		const info = infoOf(path);
		const snaps = snapsOf(path) || [];
		const proven = Status.newestProven(snaps);
		const rec = recordOf(path);
		const step = (done, active, text) =>
			`<li class="step ${done ? 'done' : active ? 'active' : ''}"><span class="step-mark" aria-hidden="true">${done ? ICON.check : ''}</span>${esc(text)}</li>`;
		const steps = [
			step(snaps.length > 0, info.phase === 'saving', snaps.length ? `First version saved, ${plural(snaps[snaps.length - 1].file_count, 'file')}` : 'Saving the first version'),
			step(Boolean(proven), info.phase === 'timestamping', proven ? 'Proof of time received' : 'Getting proof of time')
		];
		if (info.publish === true) steps.push(step(Boolean(rec), info.phase === 'publishing', rec ? 'Public record published' : 'Publishing the public record'));
		return `<ol class="steps" aria-label="Protecting this folder">${steps.join('')}</ol>`;
	}

	// ========================================================================
	// Rendering: shell, home
	// ========================================================================

	function render(focus = false) {
		$('offline-pill').hidden = !offlineNow();
		$('offline-pill').textContent = state.offline ? 'Offline mode' : 'No connection';
		if (state.view === 'home') renderHome(focus);
		else if (state.view === 'replay') renderReplay(focus);
		else renderFolder(focus);
	}

	/** Redraws whatever shows this folder's status, without losing focus or open panels. */
	function refreshFolderUI(path) {
		if (state.view === 'home') {
			if (!modal().open && !$('main').contains(document.activeElement)) renderHome();
			else {
				const el = document.querySelector(`.card[data-path="${CSS.escape(path)}"] .card-status`);
				if (el) { el.innerHTML = statusBlock(path, { compact: true }); ensureCooldownTicker(); }
			}
		} else if (state.folder?.path === path) {
			refreshHead();
			renderTimeline();
		}
	}

	function setMain(html, focusHeading = false) {
		$('main').innerHTML = html;
		ensureCooldownTicker();
		if (focusHeading) {
			const h = $('main').querySelector('h1');
			if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
		}
	}

	function dropZone(compact) {
		return `<section class="dropzone ${compact ? 'compact' : ''}" aria-labelledby="dz-title">
			${Whimsy.heroOakSvg(compact)}
			<h1 id="dz-title">${compact ? 'Protect another folder' : 'Prove when you made your work'}</h1>
			${compact ? '' : '<p>Add a folder. OAKe keeps every version of it and gets independent proof of when each version existed. Your files never leave this computer.</p>'}
			<button class="btn primary large" type="button" data-action="choose-folder">Add a folder</button>
			<p class="small muted">or drop one here</p>
			${compact ? '' : '<p class="small"><button class="link" type="button" data-action="check-pick">Got a file someone sent you? Check it</button></p>'}
		</section>`;
	}

	let animateHome = true;

	function renderHome(focus = false) {
		if (focus) animateHome = true;
		let body;
		let footer = '';
		if (state.folders === null) {
			body = `<div aria-busy="true" aria-label="Loading your folders"><div class="skeleton"></div><div class="skeleton"></div></div>`;
		} else if (state.foldersError) {
			body = `<div class="notice error" role="alert"><div class="grow">${esc(state.foldersError)}</div>
				<button class="btn" type="button" data-action="reload-folders">Try again</button></div>`;
		} else if (state.folders.length === 0) {
			body = '';
			footer = Whimsy.groveFooterHtml(0);
		} else {
			const shouldAnim = animateHome;
			animateHome = false;
			body = `<h2 class="section">Your folders</h2><ul class="cards">${state.folders.map((f, i) => card(f, i, shouldAnim)).join('')}</ul>`;
			footer = Whimsy.groveFooterHtml(state.folders.length);
		}
		const compact = state.folders && state.folders.length > 0;
		setMain(`<div class="page wide">${dropZone(compact)}${body}${footer}</div>`, focus);
	}

	function card(f, idx = 0, anim = false) {
		const name = esc(f.name || baseName(f.path));
		const missing = f.exists === false;
		const stage = Whimsy.stageOf({ exists: f.exists, snaps: snapsOf(f.path) });
		const busy = state.busy.has(f.path) || Boolean(infoOf(f.path).phase);
		const liAttrs = anim ? ` class="card-anim" style="--i:${Math.min(idx, 8)}"` : '';
		return `<li${liAttrs}><button class="card ${missing ? 'missing' : ''}" type="button" data-action="${missing ? 'open-missing' : 'open-folder'}" data-path="${esc(f.path)}">
			<span class="card-head">
				<span class="card-meta"><span class="card-name">${name}</span><span class="card-path">${esc(f.path)}</span></span>
				<span title="${esc(stage.label)}">${Whimsy.stageOakSvg(stage, { busy })}</span>
			</span>
			<span class="card-status">${statusBlock(f.path, { compact: true })}</span></button></li>`;
	}

	// ========================================================================
	// Rendering: folder view
	// ========================================================================

	function folderOakHtml(fv) {
		const f = state.folders?.find((x) => x.path === fv.path);
		const stage = Whimsy.stageOf({ exists: f ? f.exists : true, snaps: fv.snaps });
		const busy = state.busy.has(fv.path) || Boolean(infoOf(fv.path).phase);
		return `<button class="fv-oak-btn" type="button" id="fv-oak" data-action="rustle-oak" title="${esc(stage.label)} · click to rustle" aria-label="${esc(stage.label)}, rustle oak leaves">${Whimsy.stageOakSvg(stage, { large: true, busy })}</button>`;
	}

	function renderFolder(focus = false) {
		const fv = state.folder;
		if (!fv) return;
		setMain(`<div class="page">
			<button class="back" type="button" data-action="home">${ICON.back}All folders</button>
			<div class="fv-head">
				<div class="fv-title">
					<div class="fv-title-row">
						<span id="fv-oak-wrap">${folderOakHtml(fv)}</span>
						<div class="fv-title-text">
							<h1>${esc(fv.name)}</h1>
							<p class="fv-path">${esc(fv.path)}</p>
						</div>
					</div>
				</div>
				<div class="fv-actions">
					<button class="btn" type="button" data-action="replay-folder" ${fv.snaps?.length ? '' : 'disabled'}>${ICON.play}Replay</button>
					<button class="icon-btn" type="button" id="btn-menu" data-action="menu" aria-label="More actions" aria-haspopup="menu" aria-expanded="${state.menuOpen}">${ICON.more}</button>
					${state.menuOpen ? menuHtml() : ''}
				</div>
			</div>
			<div id="fv-status" aria-live="polite">${headHtml(fv)}</div>
			<div id="notices">${noticesHtml(fv)}</div>
			<h2 class="section">Versions</h2>
			<p class="small muted intro">OAKe saves a version whenever files change, while the app is open. Open one to see what changed or to get it back.</p>
			<div id="timeline"></div>
			<div id="prior-proofs"></div>
		</div>`, focus);
		renderTimeline(true);
		renderPriorProofs();
	}

	function headHtml(fv) {
		const info = infoOf(fv.path);
		if (info.firstRun) return firstRunSteps(fv.path);
		const pn = proveNowOf(fv.path);
		scheduleCooldownRefresh(pn.cooldownUntil);
		const cd = pn.cooldownUntil ? cooldownBtnAttrs(pn.cooldownUntil, pn.cooldownDurationMs, 'prove', fv.path) : { cls: '', attrs: '' };
		const cue = pn.cooldownUntil
			? cooldownCueHtml({ untilMs: pn.cooldownUntil, durationMs: pn.cooldownDurationMs, label: 'Ready in', kind: 'prove', path: fv.path })
			: '';
		return `<div class="fv-status-row">
			<div class="fv-status-main">${statusBlock(fv.path)}</div>
			<div class="fv-prove">
				<button class="btn${cd.cls}" type="button" data-action="prove-now" data-path="${esc(fv.path)}"${cd.attrs} ${pn.disabled ? 'disabled' : ''}>Prove now</button>
				${cue}
				<p class="prove-note">${esc(pn.note)}</p>
			</div>
		</div>`;
	}

	function refreshHead() {
		const fv = state.folder;
		if (!fv) return;
		const oak = $('fv-oak-wrap');
		if (oak) oak.innerHTML = folderOakHtml(fv);
		const h = $('fv-status');
		if (h) h.innerHTML = headHtml(fv);
		const n = $('notices');
		if (n) n.innerHTML = noticesHtml(fv);
		const hasSnaps = Boolean(fv.snaps?.length);
		document.querySelectorAll('[data-action="replay-folder"]').forEach((btn) => { btn.disabled = !hasSnaps; });
		ensureCooldownTicker();
	}

	function menuHtml() {
		const path = state.folder.path;
		const info = infoOf(path);
		const pn = proveNowOf(path);
		const publishItem = info.publish === true
			? '<button role="menuitem" type="button" data-action="publish-off">Stop publishing proofs</button>'
			: '<button role="menuitem" type="button" data-action="publish-on">Publish proofs publicly…</button>';
		return `<div class="menu" role="menu" aria-label="Folder actions">
			<button role="menuitem" type="button" data-action="prove-now" data-path="${esc(path)}"${pn.cooldownUntil ? ` title="${esc(pn.note)}"` : ''} ${pn.disabled ? 'disabled' : ''}>Prove now</button>
			<button role="menuitem" type="button" data-action="replay-folder" ${state.folder?.snaps?.length ? '' : 'disabled'}>Replay &amp; verify versions</button>
			<button role="menuitem" type="button" data-action="export-open">Share a replay file…</button>
			${publishItem}
			<button role="menuitem" type="button" data-action="settings">Settings</button>
			<hr />
			<button role="menuitem" type="button" class="danger" data-action="stop-open">Stop protecting</button>
		</div>`;
	}

	const PUBLIC_SENTENCE = 'A public record of each proof is published at madaralabs.cc. It shows a fingerprint and the time, never your files or the folder’s name, and it can’t be deleted.';

	function noticesHtml(fv) {
		const out = [];
		const info = infoOf(fv.path);
		if (fv.notice) out.push(`<div class="notice error" role="alert"><div class="grow">${esc(fv.notice)}</div><button class="btn ghost" type="button" data-action="dismiss-notice">Dismiss</button></div>`);
		if (info.publish === null && !info.phase && fv.snaps?.length) {
			out.push(`<div class="notice"><div class="grow"><strong>Publish proofs of this folder?</strong> ${esc(PUBLIC_SENTENCE)}</div>
				<div class="notice-actions"><button class="btn" type="button" data-action="publish-choose" data-value="false">Keep private</button>
				<button class="btn primary" type="button" data-action="publish-choose" data-value="true">Publish</button></div></div>`);
		}
		if (offlineNow()) {
			out.push(`<div class="notice"><div class="grow">${state.offline
				? 'Offline mode is on, so nothing is sent anywhere. OAKe keeps saving versions and will prove and publish them once you turn it off in Settings.'
				: 'No internet connection. OAKe keeps saving versions and will prove and publish them when you are back online.'}</div></div>`);
		}
		return out.join('');
	}

	function signature(snaps) {
		return (snaps || []).map((s) => `${s.id}:${s.proof.state}:${s.proof.ots_status || ''}:${s.proof.anchored_at || ''}:${s.proof.public_seq ?? ''}`).join('|');
	}

	function renderTimeline(force = false) {
		const fv = state.folder;
		const host = $('timeline');
		if (!fv || !host) return;
		const sig = `${fv.status}|${fv.shownDays}|${signature(fv.snaps)}|${fv.error || ''}`;
		if (!force && sig === fv.renderedSig) return;
		fv.renderedSig = sig;

		const activeId = document.activeElement?.closest?.('.snap')?.dataset.id;

		if (fv.status === 'loading') {
			host.innerHTML = `<div aria-busy="true" aria-label="Loading the versions"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>`;
			return;
		}
		if (fv.status === 'error') {
			host.innerHTML = `<div class="empty"><h2>The versions didn't load</h2><p>${esc(fv.error)}</p>
				<button class="btn" type="button" data-action="reload-timeline">Try again</button></div>`;
			return;
		}
		if (!fv.snaps.length) {
			host.innerHTML = `<div class="empty">${Whimsy.emptySproutSvg()}<h2>No versions yet</h2><p>OAKe saves the first version as soon as the folder has files in it.</p></div>`;
			return;
		}

		const days = [];
		for (const s of fv.snaps) {
			const k = dayKey(s.taken_at);
			if (!days.length || days[days.length - 1].key !== k) days.push({ key: k, label: dayLabel(s.taken_at), items: [] });
			days[days.length - 1].items.push(s);
		}
		const shown = days.slice(0, fv.shownDays);
		const shouldAnim = !fv.timelineAnimated;
		fv.timelineAnimated = true;
		let rowIdx = 0;
		host.innerHTML = `<div class="timeline">${shown
			.map((d) => `<section aria-label="${esc(d.label)}"><h3 class="day">${esc(d.label)}</h3><ul class="snaps">${d.items.map((s) => snapRow(s, rowIdx++, shouldAnim)).join('')}</ul></section>`)
			.join('')}</div>${days.length > shown.length
			? `<div class="more"><button class="btn" type="button" data-action="more-days">Show earlier days (${days.length - shown.length} more)</button></div>`
			: ''}`;
		if (fv.expanded) refreshPanel(fv.expanded);
		if (activeId) host.querySelector(`.snap[data-id="${CSS.escape(activeId)}"] .snap-head`)?.focus({ preventScroll: true });
		renderPriorProofs();
	}

	function earlierProofsOf(fv) {
		const list = fv?.priorProofs?.proofs || [];
		if (!list.length) return [];
		const activeIds = new Set((fv.snaps || []).map((s) => s.proof?.anchor_entry_id).filter(Boolean));
		return list.filter((p) => !p.in_current_store && !activeIds.has(p.entry_id));
	}

	function renderPriorProofs() {
		const fv = state.folder;
		const host = $('prior-proofs');
		if (!fv || !host) return;
		const earlier = earlierProofsOf(fv);
		if (!earlier.length) {
			host.innerHTML = '';
			return;
		}
		const earliest = earlier[earlier.length - 1]?.captured_at;
		const since = earliest ? ` (since ${fmtShort(earliest)})` : '';
		host.innerHTML = `<section class="prior-section" aria-label="Earlier proofs in this folder">
			<h2 class="section">Earlier proofs in this folder (${esc(earlier.length)})</h2>
			<p class="small muted intro">Verified from proof files saved inside this folder${esc(since)}. Earlier version files aren’t on this computer, so they can’t be restored here, but their proofs remain valid.</p>
			<ul class="prior-list">${earlier.map((p) => {
				const kindLabel = p.kind === 'snapshot' ? 'Folder proof' : 'File proof';
				const signerLabel = p.signed_by_this_device ? 'Your key' : 'Another key';
				const st = p.proof_state === 'timestamped' ? 'timestamped' : 'saved';
				return `<li class="prior-row">
					<span class="prior-time">${esc(fmtShort(p.captured_at))}</span>
					<span class="prior-meta">${esc(kindLabel)} · ${esc(signerLabel)}</span>
					${chip(st)}
					<button class="btn ghost small" type="button" data-action="check-prior-proof" data-bundle="${esc(p.bundle_path)}">Check proof</button>
				</li>`;
			}).join('')}</ul>
		</section>`;
	}

	function snapRow(s, idx = 0, anim = false) {
		const open = state.folder.expanded === s.id;
		const st = s.proof.state;
		const animCls = anim && idx < 10 ? ' snap-anim' : '';
		const animStyle = anim && idx < 10 ? ` style="--i:${idx}"` : '';
		return `<li class="snap${animCls}"${animStyle} data-id="${esc(s.id)}" data-open="${open}">
			<span class="node node-${esc(st)}" aria-hidden="true">${st === 'confirmed' ? ICON.check : ''}</span>
			<button class="snap-head" type="button" data-action="toggle-snap" data-id="${esc(s.id)}" aria-expanded="${open}" aria-controls="panel-${esc(s.sequence)}">
				<span class="snap-time">${esc(fmtClock(s.taken_at))}</span>
				<span class="snap-summary">${esc(summarize(s))}</span>
				${chip(st)}${ICON.chevron}
			</button>
			<div class="snap-panel" id="panel-${esc(s.sequence)}" role="region" aria-label="Version from ${esc(fmtShort(s.taken_at))}" ${open ? '' : 'hidden'}></div>
		</li>`;
	}

	function panelHtml(s) {
		const ch = state.folder.changes[s.id];
		let list;
		if (!ch || ch.status === 'loading') list = `<p class="muted small" aria-busy="true">Loading changed files…</p>`;
		else if (ch.status === 'error') list = `<p class="small" role="alert">${esc(ch.error)} <button class="link" type="button" data-action="retry-changes" data-id="${esc(s.id)}">Try again</button></p>`;
		else {
			const d = ch.data;
			const section = (cls, title, files) => {
				if (!files.length) return '';
				const extra = files.length - CHANGES_SHOWN;
				return `<div class="${cls}"><h4>${title} (${files.length})</h4><ul style="list-style:none;margin:0;padding:0">${files.slice(0, CHANGES_SHOWN).map((f) => `<li>${esc(f)}</li>`).join('')}${extra > 0 ? `<li class="muted">and ${extra} more</li>` : ''}</ul></div>`;
			};
			const inner = section('added', 'Added', d.added) + section('modified', 'Changed', d.modified) + section('removed', 'Removed', d.removed);
			list = inner ? `<div class="changes" tabindex="0" role="group" aria-label="Changed files">${inner}</div>` : `<p class="muted small">No files changed in this version.</p>`;
		}
		const p = s.proof;
		const anchorLine = p.state === 'saved'
			? 'Not proven yet. The next proof will cover it.'
			: p.state !== 'confirmed' && p.ots_status === 'provisional'
				? `Proven to exist by ${esc(fmtShort(p.anchored_at))}. ${esc(Status.otsProvisionalText(p, Date.now()))}`
				: `Proven to exist by ${esc(fmtShort(p.anchored_at))}.`;
		return `${list}<p class="anchor-line">${anchorLine}</p>
			<div class="panel-actions">
				<button class="btn" type="button" data-action="restore-open" data-id="${esc(s.id)}">Restore this version</button>
				<button class="btn ghost" type="button" data-action="replay-at" data-seq="${esc(s.sequence)}">Open in replay</button>
				<button class="btn ghost" type="button" data-action="proof-open" data-id="${esc(s.id)}">Proof details</button>
			</div>`;
	}

	function refreshPanel(id) {
		const fv = state.folder;
		const s = fv?.snaps?.find((x) => x.id === id);
		const el = s && document.getElementById(`panel-${s.sequence}`);
		if (el) el.innerHTML = panelHtml(s);
	}

	async function loadChanges(id) {
		const fv = state.folder;
		fv.changes[id] = { status: 'loading' };
		refreshPanel(id);
		try {
			const data = await call('snapshot_changes', { path: fv.path, snapshot_id: id });
			fv.changes[id] = { status: 'ready', data: { added: data.added || [], modified: data.modified || [], removed: data.removed || [] } };
		} catch (err) {
			fv.changes[id] = { status: 'error', error: err.message };
		}
		if (state.folder === fv) refreshPanel(id);
	}

	function toggleSnap(id) {
		const fv = state.folder;
		const was = fv.expanded;
		fv.expanded = was === id ? null : id;
		if (was) {
			const prev = document.querySelector(`.snap[data-id="${CSS.escape(was)}"]`);
			if (prev) { prev.dataset.open = 'false'; prev.querySelector('.snap-head').setAttribute('aria-expanded', 'false'); prev.querySelector('.snap-panel').hidden = true; }
		}
		if (fv.expanded) {
			const row = document.querySelector(`.snap[data-id="${CSS.escape(id)}"]`);
			row.dataset.open = 'true';
			row.querySelector('.snap-head').setAttribute('aria-expanded', 'true');
			row.querySelector('.snap-panel').hidden = false;
			if (!fv.changes[id] || fv.changes[id].status === 'error') loadChanges(id);
			else refreshPanel(id);
		}
	}

	// ========================================================================
	// Data flow
	// ========================================================================

	async function loadFolders() {
		state.foldersError = null;
		if (state.view === 'home') render();
		try {
			const list = await call('list_workspaces');
			state.folders = list;
			if (state.view === 'home') render();
			await Promise.all(list.filter((f) => f.exists !== false).map(async (f) => {
				try { state.cards[f.path] = { snaps: await call('list_snapshots', { path: f.path }) }; }
				catch { state.cards[f.path] = { snaps: null }; }
				try { infoOf(f.path).publish = (await call('folder_settings', { path: f.path })).publish ?? null; }
				catch { /* stays as it was */ }
			}));
		} catch (err) {
			state.folders = state.folders || [];
			state.foldersError = err.message;
		}
		if (state.view === 'home') render();
		if ($('spotlight')?.open) renderSpotlightResults();
	}

	async function openFolder(path, { skipSave = false } = {}) {
		const known = state.folders?.find((f) => f.path === path);
		state.view = 'folder';
		state.menuOpen = false;
		state.folder = {
			path, name: known?.name || baseName(path), snaps: state.cards[path]?.snaps || null,
			priorProofs: state.cards[path]?.priorProofs || null,
			status: state.cards[path]?.snaps ? 'ready' : 'loading', error: null,
			shownDays: DAYS_PER_PAGE, expanded: null, changes: {}, notice: null, renderedSig: null
		};
		render(true);
		refreshPriorProofs(path);
		await refreshSnaps(path);
		if (!skipSave) saveQuiet(path);
	}

	async function refreshPriorProofs(path) {
		try {
			const prior = await call('inspect_folder_proofs', { path });
			state.cards[path] = { ...(state.cards[path] || {}), priorProofs: prior };
			if (state.folder?.path === path) {
				state.folder.priorProofs = prior;
				renderPriorProofs();
			}
		} catch { /* non-blocking: folder view still works without prior-proof scan */ }
	}

	/** Reloads a folder's versions, wherever they are shown. */
	async function refreshSnaps(path) {
		try {
			const snaps = await call('list_snapshots', { path });
			state.cards[path] = { ...(state.cards[path] || {}), snaps };
			const fv = state.folder;
			if (fv?.path === path) { fv.snaps = snaps; fv.status = 'ready'; fv.error = null; }
		} catch (err) {
			const fv = state.folder;
			if (fv?.path === path) {
				if (!fv.snaps) { fv.status = 'error'; fv.error = err.message; } else fv.notice = err.message;
			}
		}
		refreshFolderUI(path);
	}

	function setPhase(path, phase) {
		infoOf(path).phase = phase;
		refreshFolderUI(path);
	}

	/** Saves a version if anything changed. Quiet: problems show as a notice in the folder view. */
	async function saveQuiet(path, { showPhase = false } = {}) {
		if (state.busy.has(path) || state.saving.has(path)) return;
		state.saving.add(path);
		if (showPhase) setPhase(path, 'saving');
		try {
			const res = await call('snapshot_workspace', { path });
			if (res.created || showPhase) await refreshSnaps(path);
			if (state.folder?.path === path && state.folder.notice) { state.folder.notice = null; refreshHead(); }
		} catch (err) {
			if (state.folder?.path === path && !state.folder.notice) { state.folder.notice = err.message; refreshHead(); }
		} finally {
			state.saving.delete(path);
			if (showPhase) setPhase(path, null);
		}
	}

	/**
	 * The proof flow for one folder: save the current state and get proof of time, then
	 * publish it if the folder publishes. Runs once at a time per folder.
	 * When `manual` is true, also enforces the UI cooldown and shows a summary toast.
	 */
	async function proveFolder(path, { manual = false } = {}) {
		if (state.busy.has(path) || offlineNow()) return;
		state.busy.add(path);
		const info = infoOf(path);
		let outcome = null;
		try {
			setPhase(path, 'timestamping');
			let anchorRes;
			try {
				anchorRes = await call('anchor_workspace', { path, offline: false });
			} catch (err) {
				const raw = String((err && err.cause && err.cause.message) || err.message || '').toLowerCase();
				const kind = /rate|cooldown|too soon|too many/.test(raw) ? 'limit' : 'error';
				info.problem = { step: 'timestamp', kind, retryAt: Status.retryAt(null, Date.now()), message: err.message };
				if (manual) {
					const retryTime = fmtClock(new Date(info.problem.retryAt).toISOString());
					outcome = {
						kind: 'error',
						text: kind === 'limit'
							? `Couldn’t prove right now — OAKe will try again around ${retryTime}.`
							: 'Couldn’t get proof of time right now. Your work is still saved.'
					};
				}
				return;
			}
			await refreshSnaps(path);
			if (anchorRes && anchorRes.anchored === false) {
				if (manual) {
					const prev = Status.newestProven(snapsOf(path));
					const at = prev?.proof?.anchored_at ? fmtClock(prev.proof.anchored_at) : '';
					outcome = {
						kind: 'info',
						text: at ? `Nothing changed since the last proof, ${at}.` : 'Nothing changed since the last proof.'
					};
				}
				return;
			}
			const now = Date.now();
			// Any proof that submitted to an OTS calendar shares the backend's 60 s calendar cooldown;
			// manual proofs always start the 1-minute UI cooldown so users can't spam Prove now.
			if (manual || anchorRes?.ots_status !== 'provisional') {
				state.manualLast = now;
				localStorage.setItem(KEY_MANUAL_LAST, String(now));
			}
			const snaps = snapsOf(path) || [];
			const head = snaps[0];
			const headProven = Boolean(head && head.proof && (head.proof.state === 'timestamped' || head.proof.state === 'confirmed'));
			if (!headProven) {
				info.problem = { step: 'timestamp', kind: 'error', retryAt: Status.retryAt(null, now), message: '' };
				if (manual) {
					outcome = { kind: 'error', text: 'Couldn’t get proof of time right now. Your work is still saved.' };
				}
				return;
			}
			state.anchorLast[path] = now;
			localStorage.setItem(KEY_LAST, JSON.stringify(state.anchorLast));
			if (info.problem?.step === 'timestamp') info.problem = null;
			if (info.publish === true) await publishSteps(path);
			if (anchorRes?.ots_status === 'provisional' && anchorRes?.ots_retry_until_ms) {
				scheduleOtsRetry(path, anchorRes.ots_retry_until_ms);
			}
			if (state.folder?.path === path) {
				const target = $('fv-oak') || $('fv-status');
				Whimsy.ringRipple(target);
				Whimsy.burstLeaves(target, { count: manual ? 10 : 5, acorns: manual ? 2 : 0 });
			}
			if (manual) {
				const latest = Status.newestProven(snapsOf(path));
				const whenLabel = latest?.proof?.anchored_at ? fmtShort(latest.proof.anchored_at) : '';
				const prefix = whenLabel ? `Proven ${whenLabel}.` : 'Proven.';
				let btcLater = '';
				if (anchorRes?.ots_status === 'provisional') {
					btcLater = anchorRes.ots_reason || anchorRes.ots_rate_limited || anchorRes.ots_error
						? ` ${Status.otsProvisionalText(anchorRes, Date.now())}`
						: ' Bitcoin couldn’t be submitted yet — OAKe will try again later.';
				}
				if (info.publish === true) {
					if (info.problem?.step === 'publish') {
						const retryTime = info.problem.retryAt ? fmtClock(new Date(info.problem.retryAt).toISOString()) : '';
						outcome = {
							kind: 'info',
							text: retryTime
								? `${prefix} Not published yet — OAKe will try again around ${retryTime}.${btcLater}`
								: `${prefix} Not published yet — OAKe will try again later.${btcLater}`
						};
					} else if (latest?.proof?.public_url) {
						outcome = { kind: 'info', text: `${prefix} Public record published.${btcLater}` };
					} else {
						outcome = { kind: 'info', text: `${prefix} Kept on this computer.${btcLater}` };
					}
				} else {
					outcome = { kind: 'info', text: `${prefix} Kept on this computer.${btcLater}` };
				}
			}
		} finally {
			state.busy.delete(path);
			info.firstRun = false;
			setPhase(path, null);
			if (outcome) toast(outcome.text, outcome.kind);
		}
	}

	async function proveNow(path) {
		if (state.menuOpen) { state.menuOpen = false; renderFolder(); }
		if (proveNowOf(path).disabled) return;
		await proveFolder(path, { manual: true });
	}

	function hasEligibleProvisional(path, nowMs = Date.now()) {
		const snaps = snapsOf(path) || [];
		return snaps.some((s) => {
			const p = s.proof;
			if (!p || p.state !== 'timestamped' || p.ots_status !== 'provisional') return false;
			const retryUntil = Number(p.ots_retry_until_ms) || 0;
			return retryUntil <= nowMs;
		});
	}

	/** Submits eligible provisional proofs to Bitcoin calendars, publishes proofs, and reads Bitcoin progress back. */
	async function publishSteps(path, { manualBitcoin = false } = {}) {
		const info = infoOf(path);
		if (offlineNow()) return null;
		const provisionalDue = manualBitcoin || hasEligibleProvisional(path, Date.now());
		if (info.publish !== true && !provisionalDue) return null;
		setPhase(path, info.publish === true && !manualBitcoin ? 'publishing' : 'submitting');
		let syncRes = null;
		try {
			const r = await call('sync_proofs', { path, offline: offlineNow() });
			syncRes = r;
			info.publish = r.publish ?? info.publish;
			info.syncedAt = Date.now();
			if (r.ots_retry_until_ms) scheduleOtsRetry(path, r.ots_retry_until_ms);
			if (r.problem) {
				info.problem = { step: 'publish', kind: r.problem.kind, message: r.problem.message, retryAt: Status.retryAt(r.problem, Date.now()) };
			} else if (info.problem?.step === 'publish') {
				info.problem = null;
			}
		} catch (err) {
			if (info.publish === true) {
				info.problem = { step: 'publish', kind: 'busy', message: '', retryAt: Status.retryAt(null, Date.now()) };
			}
			console.debug('[oake] sync failed', err);
		}
		await refreshSnaps(path);
		return syncRes;
	}

	async function publishFolder(path) {
		if (state.busy.has(path)) return;
		state.busy.add(path);
		try { await publishSteps(path); }
		finally { state.busy.delete(path); setPhase(path, null); }
	}

	async function sendBitcoinNow(path) {
		if (state.busy.has(path) || offlineNow()) return;
		if ($('drawer').open) $('drawer').close();
		state.busy.add(path);
		let res = null;
		try {
			res = await publishSteps(path, { manualBitcoin: true });
		} finally {
			state.busy.delete(path);
			setPhase(path, null);
		}
		if (!res) {
			toast('Couldn’t send the Bitcoin proof right now. Try again in a moment.', 'error');
			return;
		}
		if (res.ots_submitted > 0) {
			const tail = res.published > 0 ? ' Public record updated.' : '';
			toast(`Bitcoin proof submitted and waiting for confirmation.${tail}`);
			if (state.folder?.path === path) {
				const target = $('fv-oak') || $('fv-status');
				Whimsy.ringRipple(target);
				Whimsy.burstLeaves(target, { count: 7, acorns: 1 });
			}
		} else if (res.ots_reason || res.ots_error) {
			toast(Status.otsProvisionalText(res, Date.now()), 'error');
		} else if (res.provisional === 0) {
			toast('Bitcoin proof is already submitted.');
		} else {
			toast('Bitcoin proof couldn’t be sent yet. OAKe will try again automatically.', 'error');
		}
	}

	function needsPublishing(path) {
		const now = Date.now();
		if (hasEligibleProvisional(path, now)) return true;
		const info = infoOf(path);
		if (info.publish !== true) return false;
		const snaps = snapsOf(path) || [];
		const proven = snaps.filter((s) => s.proof.state === 'timestamped' || s.proof.state === 'confirmed');
		const unpublished = proven.some((s) => s.proof.public_seq == null);
		const waiting = proven.some((s) => s.proof.state !== 'confirmed');
		if (info.problem?.step === 'publish' && now < info.problem.retryAt) return false;
		return unpublished || (waiting && now - info.syncedAt >= SYNC_EVERY_MS);
	}

	/** Every minute: save each folder, prove the ones that are due, publish what is waiting. */
	let ticking = false;
	async function tick() {
		if (ticking || !state.folders) return;
		ticking = true;
		try {
			const now = Date.now();
			for (const f of state.folders) {
				if (f.exists === false) continue;
				await saveQuiet(f.path);
				if (offlineNow()) continue;
				const info = infoOf(f.path);
				const retryBlocked = info.problem?.step === 'timestamp' && now < info.problem.retryAt;
				const due = Autosave.isDue(state.hours, state.anchorLast[f.path] || 0, now);
				if (due && !retryBlocked) await proveFolder(f.path);
				else if (needsPublishing(f.path)) await publishFolder(f.path);
			}
		} finally {
			ticking = false;
		}
	}

	// ========================================================================
	// Protect / stop protecting
	// ========================================================================

	async function protectFolder(path, publish) {
		const existing = state.folders?.find((f) => f.path === path);
		closeModal();
		if (existing) return openFolder(path);
		try {
			await call('add_workspace', { path });
			await call('set_folder_publish', { path, publish });
		} catch (err) {
			toast(err.message, 'error');
			return;
		}
		const info = infoOf(path);
		info.publish = publish;
		info.firstRun = true;
		await loadFolders();
		await openFolder(path, { skipSave: true });
		Whimsy.burstLeaves($('fv-oak'), { count: 9, acorns: 2 });
		// The first version, its proof, and its public record, one after another.
		await saveQuiet(path, { showPhase: true });
		if (!offlineNow() && (snapsOf(path) || []).length) await proveFolder(path);
		else { info.firstRun = false; refreshFolderUI(path); }
	}

	async function chooseFolder() {
		const p = await pickFolder('Choose a folder to protect');
		if (p) offerProtect(p);
	}

	function priorProofNoticeHtml(prior) {
		if (!prior || !prior.found) return '';
		const countLabel = plural(prior.verified_count, 'verified proof');
		const since = prior.earliest_at ? fmtShort(prior.earliest_at) : '';
		const latest = prior.latest_at ? fmtShort(prior.latest_at) : '';
		const range = since
			? (latest && latest !== since ? ` (since ${since}, latest ${latest})` : ` (since ${since})`)
			: '';
		if (prior.owned_by_this_device) {
			return `<div class="notice prior-notice"><div class="grow"><strong>Protected before.</strong> Found ${esc(countLabel)} inside this folder${esc(range)}, signed by your key. Earlier version files aren’t on this computer, so OAKe will keep protecting it from here while preserving those proofs.</div></div>`;
		}
		return `<div class="notice prior-notice"><div class="grow"><strong>Earlier proofs found.</strong> Found ${esc(countLabel)} inside this folder${esc(range)}, signed by another key. OAKe will protect your versions from here with your key.</div></div>`;
	}

	function offerProtect(path) {
		const name = baseName(path);
		if (state.folders?.some((f) => f.path === path)) return openFolder(path);
		state.flow = { kind: 'protect', path };
		showModal(dlg(`Protect “${name}”?`,
			`<div class="pathbox">${esc(path)}</div>
			<div id="protect-prior"></div>
			<p>OAKe will keep every version of this folder and prove when each one existed. Your files stay on this computer.</p>
			<p>${esc(PUBLIC_SENTENCE)}</p>
			<label class="opt"><input type="checkbox" id="protect-publish" ${state.publishDefault ? 'checked' : ''}> Publish proofs publicly for this folder</label>
			${offlineNow() ? '<p class="small muted">You are offline, so OAKe will only save versions for now. Proofs follow when you are back online.</p>' : ''}`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="protect-confirm" data-autofocus>Protect folder</button>`));
		call('inspect_folder_proofs', { path }).then((prior) => {
			if (state.flow?.kind !== 'protect' || state.flow.path !== path) return;
			const host = $('protect-prior');
			if (host) host.innerHTML = priorProofNoticeHtml(prior);
		}).catch(() => { /* ignore inspection errors on add modal */ });
	}

	// ========================================================================
	// Dialogs
	// ========================================================================

	const modal = () => $('modal');
	function dlg(title, body, foot) {
		return `<div class="dlg"><h2 id="modal-title">${esc(title)}</h2>${body}${foot ? `<div class="dlg-foot">${foot}</div>` : ''}</div>`;
	}
	function showModal(html) {
		const m = modal();
		m.innerHTML = html;
		if (!m.open) m.showModal();
		(m.querySelector('[data-autofocus]') || m.querySelector('button, input, select'))?.focus();
	}
	function closeModal() {
		state.flow = null;
		state.busyModal = false;
		if (modal().open) modal().close();
	}

	// ----- Publishing on / off ------------------------------------------------

	async function setPublish(path, publish) {
		try {
			await call('set_folder_publish', { path, publish });
		} catch (err) {
			toast(err.message, 'error');
			return;
		}
		const info = infoOf(path);
		info.publish = publish;
		if (!publish && info.problem?.step === 'publish') info.problem = null;
		refreshFolderUI(path);
		toast(publish ? 'Proofs of this folder will be published.' : 'New proofs of this folder stay on this computer.');
		if (publish) publishFolder(path);
	}

	function askPublishOn() {
		const path = state.folder.path;
		state.flow = { kind: 'publish', path };
		showModal(dlg('Publish proofs of this folder?',
			`<p>${esc(PUBLIC_SENTENCE)}</p><p>Proofs this folder already has are published too.</p>`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="publish-confirm" data-autofocus>Publish</button>`));
	}

	function askPublishOff() {
		const path = state.folder.path;
		state.flow = { kind: 'unpublish', path };
		showModal(dlg('Stop publishing proofs?',
			'<p>New proofs of this folder will stay on this computer. Records already published stay public, because the ledger can’t delete them.</p>',
			`<button class="btn" type="button" data-action="close-modal" data-autofocus>Keep publishing</button><button class="btn" type="button" data-action="unpublish-confirm">Stop publishing</button>`));
	}

	// ----- Proof details ------------------------------------------------------

	function proofSentence(s) {
		const p = s.proof;
		if (p.state === 'saved') return 'This version is saved, but not proven yet.';
		const auth = p.tsa_count === 1 ? 'timestamp service' : 'timestamp services';
		const count = p.tsa_count > 0 ? `${numWord(p.tsa_count)} independent ${auth}` : 'independent timestamp services';
		const tail = p.state === 'confirmed' ? ', and confirmed on Bitcoin' : '';
		return `Proven to exist by ${fmtUtc(p.anchored_at)}, by ${count}${tail}.`;
	}

	function openProof(id) {
		const s = state.folder?.snaps?.find((x) => x.id === id);
		if (!s) return;
		const p = s.proof;
		const info = infoOf(state.folder.path);
		let explain;
		if (p.state === 'saved') {
			explain = `<p>The next proof will cover it${state.hours ? `, around ${esc(new Date(Status.nextProofAt(state.hours, state.anchorLast[state.folder.path] || 0, Date.now())).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}` : ''}. Until then, nothing proves it existed on this date.</p>`;
		} else {
			explain = '<p>Everything in this version existed at that moment. The proof doesn’t say how long before, so it is as precise as the time between proofs.</p>';
			const isProvisional = p.state !== 'confirmed' && p.ots_status === 'provisional';
			const sb = sendBitcoinOf(state.folder.path);
			if (isProvisional) {
				const btcCd = sb.retryUntil ? cooldownBtnAttrs(sb.retryUntil, sb.cooldownDurationMs, 'bitcoin', state.folder.path) : { cls: '', attrs: '' };
				const btcCueLabel = sb.reason === 'calendar_backoff' ? 'Backoff' : sb.reason === 'calendar_unreachable' ? 'Retry in' : 'Cooldown';
				const btcCue = sb.retryUntil
					? cooldownCueHtml({ untilMs: sb.retryUntil, durationMs: sb.cooldownDurationMs, label: btcCueLabel, kind: 'bitcoin', path: state.folder.path })
					: '';
				explain += `<p><span data-ots-proof-text>${esc(Status.otsProvisionalText(p, Date.now()))}</span> OAKe will send it automatically once eligible.${!offlineNow() ? ` <button class="btn${btcCd.cls}" type="button" data-action="send-bitcoin" data-path="${esc(state.folder.path)}"${btcCd.attrs} ${sb.disabled ? 'disabled' : ''}>Send to Bitcoin now</button>` : ''}</p>${btcCue ? `<p>${btcCue}</p>` : ''}`;
			}
			if (p.public_url) {
				explain += `<p>${p.state === 'confirmed'
					? 'The public ledger checked its Bitcoin proof.'
					: isProvisional
						? 'Its public record is published, and will update once the Bitcoin proof is sent.'
						: 'Bitcoin confirmation usually follows within a day. The public ledger checks it and OAKe shows it here.'}
					<button class="link" type="button" data-action="open-record" data-seq="${esc(p.public_seq)}" data-url="${esc(p.public_url)}">See the public record ↗</button></p>`;
			} else if (info.publish === true) {
				explain += '<p>Its public record will be published shortly.</p>';
			} else {
				explain += '<p>This proof is kept on this computer. Publish proofs of this folder to get a public record and Bitcoin confirmation.</p>';
			}
		}
		const rows = [
			['Version', `Number ${s.sequence}, saved ${s.taken_at}`],
			['Files', `${s.file_count} files, ${bytesLabel(s.total_bytes)}`],
			['Fingerprint', `${s.manifest_hash}`, s.manifest_hash],
			['Previous version', s.parent_id ? 'Yes' : 'None (this is the first)']
		];
		if (p.state !== 'saved') {
			rows.push(['Proof id', p.anchor_entry_id || 'Unknown', p.anchor_entry_id]);
			rows.push(['Proven at', p.anchored_at]);
			rows.push(['Timestamp services', `${p.tsa_count} (signatures checked)`]);
			rows.push(['Public record', p.public_seq != null ? `Number ${p.public_seq}` : 'Not published']);
			const btcDetail = p.state === 'confirmed' && p.btc_block != null
				? `Block ${p.btc_block}, checked by the public ledger`
				: p.ots_status === 'provisional'
					? Status.otsProvisionalText(p, Date.now())
					: p.public_seq != null
						? 'Submitted to calendar, waiting for confirmation'
						: p.ots_status === 'pending'
							? 'Submitted to calendar (publish to check confirmation)'
							: 'Shown only for published proofs';
			rows.push(['Bitcoin', btcDetail]);
		}
		$('drawer').innerHTML = `<div class="dlg">
			${Whimsy.treeRingSealSvg(p.state)}
			<button class="icon-btn close" type="button" data-action="close-drawer" aria-label="Close">${ICON.close}</button>
			<h2 id="drawer-title">Proof for the ${esc(fmtShort(s.taken_at))} version</h2>
			${chip(p.state)}
			<p class="proof-sentence">${esc(proofSentence(s))}</p>
			${explain}
			<details><summary>Technical details</summary>
				<dl class="facts">${rows.map(([k, v, copy]) => `<dt>${esc(k)}</dt><dd>${esc(v)}${copy ? `<button class="link" type="button" data-action="copy" data-text="${esc(copy)}">Copy</button>` : ''}</dd>`).join('')}</dl>
			</details>
		</div>`;
		state.proofDrawerSnapId = id;
		if (!$('drawer').open) $('drawer').showModal();
		ensureCooldownTicker();
	}

	async function openRecord(el) {
		try {
			if (isTauri) await call('open_public_record', { seq: Number(el.dataset.seq) });
			else window.open(el.dataset.url, '_blank', 'noopener');
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	// ----- Restore ------------------------------------------------------------

	async function startRestore(id) {
		const s = state.folder.snaps.find((x) => x.id === id);
		const parent = await pickFolder('Choose where to put the restored copy');
		if (!parent) return;
		showRestore({ kind: 'restore', step: 'confirm', id, title: state.folder.name, parent, snapLabel: fmtShort(s.taken_at) });
	}

	async function startReplayRestore() {
		const rp = state.replay;
		if (!rp) return;
		const frame = rp.frames[rp.index];
		if (!frame || !frame.ok) return;
		stopReplayPlay();
		const parent = await pickFolder('Choose where to put the restored copy');
		if (!parent) return;
		showRestore({
			kind: 'replay-restore',
			step: 'confirm',
			sessionId: rp.sessionId,
			sequence: frame.sequence,
			title: rp.title,
			parent,
			snapLabel: frame.taken_at ? fmtShort(frame.taken_at) : `version ${frame.sequence}`
		});
	}

	function showRestore(f) {
		state.flow = f;
		const labelTitle = f.title || state.folder?.name || 'folder';
		const name = `${safeName(labelTitle)} (restored ${safeName(f.snapLabel)})`;
		f.dest = f.dest || joinPath(f.parent, name);
		if (f.step === 'confirm') {
			showModal(dlg('Restore this version',
				`<p>OAKe will put a copy of <strong>${esc(labelTitle)}</strong> as it was on <strong>${esc(f.snapLabel)}</strong> into a new folder. Your current folder is never changed.</p><div class="pathbox">${esc(f.dest)}</div>`,
				`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn ghost" type="button" data-action="restore-change">Choose another place</button><button class="btn primary" type="button" data-action="restore-run" data-autofocus>Restore</button>`));
		} else if (f.step === 'running') {
			state.busyModal = true;
			showModal(dlg('Restoring…', `<div class="progress" role="progressbar" aria-label="Restoring"><span></span></div><p>Copying and verifying files into the new folder.</p>`, ''));
		} else if (f.step === 'done') {
			state.busyModal = false;
			showModal(dlg('Version restored',
				`${Whimsy.doneMarkSvg()}<p>${plural(f.result.files_restored, 'file')} restored to a new folder.</p><div class="pathbox">${esc(f.result.destination)}</div>`,
				`<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
			Whimsy.burstLeaves(modal(), { count: 8, acorns: 1 });
		} else {
			state.busyModal = false;
			showModal(dlg('Couldn’t restore', `<p role="alert">${esc(f.error)}</p>`,
				`<button class="btn" type="button" data-action="close-modal">Close</button><button class="btn primary" type="button" data-action="restore-run" data-autofocus>Try again</button>`));
		}
	}

	async function runRestore() {
		const f = state.flow;
		f.step = 'running'; showRestore(f);
		try {
			if (f.kind === 'replay-restore') {
				f.result = await call('replay_restore', { session_id: f.sessionId, sequence: f.sequence, destination: f.dest });
			} else {
				f.result = await call('restore_snapshot', { path: state.folder.path, snapshot_id: f.id, destination: f.dest });
			}
			f.step = 'done';
		} catch (err) { f.error = err.message; f.step = 'error'; }
		if (state.flow === f) showRestore(f);
	}

	// ----- Replay file --------------------------------------------------------

	function openExport() {
		const snaps = [...(state.folder.snaps || [])].reverse(); // oldest first
		if (!snaps.length) { toast('There are no versions to share yet.'); return; }
		state.flow = { kind: 'export', step: 'setup', range: 'all', from: snaps[0].id, to: snaps[snaps.length - 1].id, dest: null, snaps };
		showExport();
	}

	function showExport() {
		const f = state.flow;
		const opts = (sel) => f.snaps.map((s) => `<option value="${esc(s.id)}" ${s.id === sel ? 'selected' : ''}>${esc(fmtShort(s.taken_at))}</option>`).join('');
		if (f.step === 'setup') {
			showModal(dlg('Share a replay file',
				`<p>A replay file lets someone see how this folder changed, version by version, and check every proof with OAKe. <strong>It contains your files</strong>, so only send it to people you trust.</p>
				<fieldset><legend>What to include</legend>
					<label class="opt"><input type="radio" name="range" value="all" ${f.range === 'all' ? 'checked' : ''}> Every version (${plural(f.snaps.length, 'version')})</label>
					<label class="opt"><input type="radio" name="range" value="range" ${f.range === 'range' ? 'checked' : ''}> Only some versions</label>
				</fieldset>
				<div class="field"><label for="ex-from">From</label><select id="ex-from" ${f.range === 'all' ? 'disabled' : ''}>${opts(f.from)}</select></div>
				<div class="field"><label for="ex-to">To</label><select id="ex-to" ${f.range === 'all' ? 'disabled' : ''}>${opts(f.to)}</select></div>
				<div class="field"><span id="ex-dest-label">Save to</span>
					${f.dest ? `<div class="pathbox" aria-labelledby="ex-dest-label">${esc(f.dest)}</div>` : ''}
					<div><button class="btn" type="button" data-action="export-pick">${f.dest ? 'Choose another place…' : 'Choose where to save…'}</button></div>
				</div>`,
				`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="export-run" ${f.dest ? '' : 'disabled'}>Save replay file</button>`));
		} else if (f.step === 'running') {
			state.busyModal = true;
			showModal(dlg('Saving the replay file…', `<div class="progress" role="progressbar" aria-label="Saving"><span></span></div><p>Packing the versions and their proofs into one file.</p>`, ''));
		} else if (f.step === 'done') {
			state.busyModal = false;
			showModal(dlg('Your replay file is ready',
				`${Whimsy.doneMarkSvg()}<p>It holds ${plural(f.result.snapshots, 'version')} (${esc(bytesLabel(f.result.bytes))}) and the proofs that cover them.</p>
				<div class="pathbox">${esc(f.result.path)}</div>
				<p><strong>It never leaves your computer</strong> unless you send it yourself. OAKe doesn’t upload it anywhere.</p>`,
				`<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
			Whimsy.burstLeaves(modal(), { count: 8, acorns: 1 });
		} else {
			state.busyModal = false;
			showModal(dlg('Couldn’t save the replay file', `<p role="alert">${esc(f.error)}</p>`,
				`<button class="btn" type="button" data-action="close-modal">Close</button><button class="btn primary" type="button" data-action="export-back" data-autofocus>Back</button>`));
		}
	}

	async function runExport() {
		const f = state.flow;
		let from = null, to = null;
		if (f.range === 'range') {
			const order = (id) => f.snaps.findIndex((s) => s.id === id);
			[from, to] = order(f.from) <= order(f.to) ? [f.from, f.to] : [f.to, f.from];
		}
		f.step = 'running'; showExport();
		try {
			f.result = await call('export_replay', { path: state.folder.path, from_snapshot_id: from, to_snapshot_id: to, destination_file: f.dest });
			f.step = 'done';
		} catch (err) { f.error = err.message; f.step = 'error'; }
		if (state.flow === f) showExport();
	}

	// ----- Check a file & Replay view -----------------------------------------

	const isProofFile = (p) => /\.oake\.zip$/i.test(p);

	async function verifyPath(path) {
		if (!isProofFile(path)) {
			return openReplay('file', path);
		}
		const f = { kind: 'verify', step: 'running', name: baseName(path), proof: true, onlyProblems: false };
		state.flow = f;
		showVerify();
		try {
			f.result = await call('verify_bundle', { bundle_path: path });
			f.step = 'done';
		} catch (err) { f.error = err.message; f.step = 'error'; }
		if (state.flow === f) showVerify();
	}

	function showVerify() {
		const f = state.flow;
		const close = `<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`;
		if (f.step === 'running') {
			state.busyModal = true;
			return showModal(dlg(`Checking ${f.name}`, `<div class="progress" role="progressbar" aria-label="Checking"><span></span></div>`, ''));
		}
		state.busyModal = false;
		if (f.step === 'error') {
			return showModal(dlg('Couldn’t check that file', `<p role="alert">${esc(f.error)}</p>`, close));
		}
		const r = f.result;
		const verdict = r.verdict || (r.valid ? 'verified' : 'failed');
		// A file's own Bitcoin claim isn't checked here, so it is never shown as confirmed.
		const text = {
			verified: 'This proof checks out: its signature and timestamps are valid.',
			incomplete: 'This proof is valid so far, but not every part of it could be checked.',
			failed: 'This proof doesn’t check out.'
		}[verdict];
		const cls = { verified: '', incomplete: 'mid', failed: 'bad' }[verdict];
		showModal(dlg(f.name,
			`<p class="verdict ${cls}" role="status">${esc(text)}</p>
			<ul class="vlist"><li>${verdict === 'failed' ? `<span class="vmark bad">${ICON.cross}</span>` : `<span class="vmark">${ICON.check}</span>`}
			<div class="grow">Proof${r.client_ts ? `, made ${esc(fmtShort(r.client_ts))}` : ''}</div>${verdict === 'verified' ? chip('timestamped') : ''}</li></ul>`, close));
		if (verdict === 'verified') {
			Whimsy.ringRipple(modal());
			Whimsy.burstLeaves(modal(), { count: 7, acorns: 1 });
		}
	}

	let replayTimer = null;

	function stopReplayPlay() {
		clearInterval(replayTimer);
		replayTimer = null;
		if (state.replay && state.replay.playing) {
			state.replay.playing = false;
			updateReplayPlayButton();
		}
	}

	function disposeReplaySession() {
		stopReplayPlay();
		const sid = state.replay?.sessionId;
		state.replay = null;
		if (sid) rawInvoke('close_replay', { session_id: sid }).catch(() => {});
	}

	function replayProofState(rp, frame) {
		const st = frame?.proof?.state || 'saved';
		// A replay file's own Bitcoin claim is never shown as confirmed.
		return rp.sourceKind === 'file' && st === 'confirmed' ? 'timestamped' : st;
	}

	function summarizeFrame(frame) {
		if (!frame.parent_id) return `First version, ${plural(frame.file_count, 'file')}`;
		const parts = [];
		if (frame.added) parts.push(`+${frame.added} added`);
		if (frame.modified) parts.push(`~${frame.modified} changed`);
		if (frame.removed) parts.push(`−${frame.removed} removed`);
		return parts.length ? parts.join(', ') : 'No file changes';
	}

	async function openReplay(sourceKind, path, { startSeq = null, returnFolderPath = null } = {}) {
		stopReplayPlay();
		const label = baseName(path);
		state.flow = { kind: 'replay-open' };
		state.busyModal = true;
		showModal(dlg(
			sourceKind === 'file' ? `Checking & opening ${label}` : `Opening replay for ${label}`,
			`<div class="progress" role="progressbar" aria-label="Verifying and rehashing"><span></span></div>
			<p>Rehashing every saved version from stored bytes and checking each proof.</p>`,
			''
		));
		try {
			const res = await call('open_replay', { source_kind: sourceKind, path });
			disposeReplaySession();
			const frames = res.snapshots || [];
			let startIdx = frames.length ? 0 : 0;
			if (startSeq != null) {
				const found = frames.findIndex((x) => x.sequence === Number(startSeq));
				if (found >= 0) startIdx = found;
			} else if (sourceKind === 'file') {
				const firstBad = frames.findIndex((x) => !x.ok);
				startIdx = firstBad >= 0 ? firstBad : 0;
			}
			state.replay = {
				sessionId: res.session_id,
				sourceKind: res.source_kind,
				title: res.title || label,
				sourcePath: res.source_path || path,
				returnFolderPath,
				createdAt: res.created_at || null,
				ok: Boolean(res.ok),
				summary: res.summary || '',
				rehashMs: res.rehash_ms ?? 0,
				totalFilesRehashed: res.total_files_rehashed ?? 0,
				totalBytesRehashed: res.total_bytes_rehashed ?? 0,
				frames,
				index: startIdx,
				playing: false,
				speedMs: 1200,
				rehashBusy: false,
				lastRehashNote: null,
				fileFilter: 'changed',
				inspectorMode: 'diff',
				stateCache: {},
				fileCache: {},
				selectedFile: null
			};
			closeModal();
			state.view = 'replay';
			state.menuOpen = false;
			render(true);
			if (res.ok) {
				Whimsy.ringRipple($('rp-banner') || $('main'));
				Whimsy.burstLeaves($('rp-banner') || $('main'), { count: 7, acorns: 1 });
			}
			if (frames.length) loadReplayState(frames[startIdx].sequence);
		} catch (err) {
			state.busyModal = false;
			showModal(dlg(
				sourceKind === 'file' ? 'Couldn’t open that replay file' : 'Couldn’t open replay',
				`<p role="alert">${esc(err.message)}</p>`,
				`<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`
			));
		}
	}

	function leaveReplay() {
		const backFolder = state.replay?.returnFolderPath || null;
		disposeReplaySession();
		if (backFolder) return openFolder(backFolder);
		state.view = 'home';
		state.folder = null;
		render(true);
		loadFolders();
	}

	function renderReplay(focus = false) {
		const rp = state.replay;
		if (!rp) return;
		const frame = rp.frames[rp.index];
		const total = rp.frames.length;
		const backLabel = rp.returnFolderPath ? `Back to ${rp.title}` : 'All folders';
		const sourcePill = rp.sourceKind === 'file' ? 'Replay file' : 'Protected folder';
		setMain(`<div class="page replay-page">
			<button class="back" type="button" data-action="replay-back">${ICON.back}${esc(backLabel)}</button>
			<div class="rp-head">
				<div class="rp-title">
					<h1>${esc(rp.title)}</h1>
					<div class="rp-title-meta">
						<span class="pill">${esc(sourcePill)}</span>
						<span id="rp-verdict-chip">${replayVerdictChipHtml(rp)}</span>
						<span class="small muted">${esc(rp.sourcePath)}</span>
					</div>
				</div>
				<div class="rp-actions">
					<button class="btn" type="button" id="btn-rehash-all" data-action="replay-rehash-all" ${rp.rehashBusy ? 'disabled' : ''}>${ICON.rehash}${rp.rehashBusy ? 'Rehashing…' : 'Rehash &amp; verify all'}</button>
					<button class="btn primary" type="button" id="btn-replay-restore" data-action="replay-restore-open" ${frame && frame.ok ? '' : 'disabled'}>Restore this version</button>
				</div>
			</div>
			<div id="rp-banner">${replayBannerHtml(rp)}</div>
			<section class="rp-player" aria-label="Replay controls" id="rp-player">
				<div class="rp-transport" id="rp-transport">${replayTransportHtml(rp)}</div>
				<div class="rp-scrubber">
					<input class="rp-range" id="rp-range" type="range" min="0" max="${esc(Math.max(0, total - 1))}" value="${esc(rp.index)}" aria-label="Scrub through saved versions" ${total < 2 ? 'disabled' : ''} />
					<div id="rp-ticks-wrap">${replayTicksHtml(rp)}</div>
				</div>
				<div class="rp-frame-bar" id="rp-frame-bar">${replayFrameBarHtml(rp)}</div>
			</section>
			<section class="rp-checks-card" aria-label="Saved state verification" id="rp-checks">${replayChecksHtml(rp)}</section>
			<section class="rp-split" aria-label="Files and changes">
				<div class="rp-pane" id="rp-files">${replayFilesPaneHtml(rp)}</div>
				<div class="rp-pane" id="rp-inspector">${replayInspectorPaneHtml(rp)}</div>
			</section>
		</div>`, focus);
	}

	function replayVerdictChipHtml(rp) {
		return `<span class="chip ${rp.ok ? 'chip-timestamped' : 'chip-problem'}">${rp.ok ? ICON.check : ICON.cross}${rp.ok ? 'All versions verified' : 'Verification problem'}</span>`;
	}

	function replayBannerHtml(rp) {
		const firstBad = rp.frames.findIndex((f) => !f.ok);
		const metrics = rp.lastRehashNote || `Rehashed ${plural(rp.totalFilesRehashed, 'file')} (${bytesLabel(rp.totalBytesRehashed)}) across ${plural(rp.frames.length, 'version')} in ${rp.rehashMs} ms.`;
		return `<div class="rp-banner ${rp.ok ? '' : 'bad'}" role="status">
			<div class="rp-banner-main">
				<span class="rp-banner-title">${esc(rp.summary)}</span>
				<span class="rp-banner-sub">${esc(metrics)}</span>
			</div>
			${firstBad >= 0 ? `<button class="btn danger" type="button" data-action="replay-jump" data-idx="${esc(firstBad)}">Jump to Version ${esc(rp.frames[firstBad].sequence)}</button>` : ''}
		</div>`;
	}

	function replayTransportHtml(rp) {
		const total = rp.frames.length;
		const speeds = [[2400, '0.5×'], [1200, '1×'], [600, '2×'], [300, '4×']];
		return `<div class="rp-controls">
				<button class="icon-btn" type="button" data-action="replay-first" title="First version (Home)" aria-label="First version" ${rp.index <= 0 ? 'disabled' : ''}>${ICON.first}</button>
				<button class="icon-btn" type="button" data-action="replay-prev" title="Previous version (Left arrow)" aria-label="Previous version" ${rp.index <= 0 ? 'disabled' : ''}>${ICON.prev}</button>
				<button class="btn primary rp-play-btn" type="button" id="btn-replay-play" data-action="replay-play" ${total < 2 ? 'disabled' : ''}>${rp.playing ? `${ICON.pause}Pause` : `${ICON.play}Play`}</button>
				<button class="icon-btn" type="button" data-action="replay-next" title="Next version (Right arrow)" aria-label="Next version" ${rp.index >= total - 1 ? 'disabled' : ''}>${ICON.next}</button>
				<button class="icon-btn" type="button" data-action="replay-last" title="Last version (End)" aria-label="Last version" ${rp.index >= total - 1 ? 'disabled' : ''}>${ICON.last}</button>
			</div>
			<div class="rp-speeds" role="group" aria-label="Playback speed">
				${speeds.map(([ms, label]) => `<button class="rp-speed" type="button" data-action="replay-speed" data-ms="${esc(ms)}" aria-pressed="${rp.speedMs === ms}">${esc(label)}</button>`).join('')}
			</div>`;
	}

	function replayTicksHtml(rp) {
		const total = rp.frames.length;
		if (total > 80 || !total) return '';
		return `<div class="rp-ticks" role="group" aria-label="Version timeline">${rp.frames.map((f, i) => {
			const fst = replayProofState(rp, f);
			const cls = !f.ok ? 'bad' : fst === 'confirmed' ? 'confirmed' : fst === 'timestamped' ? 'proven' : '';
			const tip = `Version ${f.sequence}${f.taken_at ? ' · ' + fmtShort(f.taken_at) : ''} · ${f.ok ? (fst === 'saved' ? 'Saved' : 'Proven') : 'Failed verification'}`;
			return `<button class="rp-tick ${cls} ${i === rp.index ? 'active' : ''}" type="button" data-action="replay-jump" data-idx="${esc(i)}" title="${esc(tip)}" aria-label="${esc(tip)}" ${i === rp.index ? 'aria-current="step"' : ''}></button>`;
		}).join('')}</div>`;
	}

	function replayFrameBarHtml(rp) {
		const frame = rp.frames[rp.index];
		const total = rp.frames.length;
		if (!frame) return `<p class="muted">No saved versions in this replay.</p>`;
		const pState = replayProofState(rp, frame);
		return `<div class="rp-frame-info">
				<span class="rp-frame-num">Version ${esc(frame.sequence)} of ${esc(total)}</span>
				${frame.taken_at ? `<span class="rp-frame-time">${esc(fmtShort(frame.taken_at))}</span>` : ''}
				<span class="rp-frame-delta">${esc(summarizeFrame(frame))} · ${esc(bytesLabel(frame.total_bytes))}</span>
			</div>
			<div>${frame.ok ? chip(pState) : `<span class="chip chip-problem">${ICON.cross}Failed check</span>`}</div>`;
	}

	function replayChecksHtml(rp) {
		const frame = rp.frames[rp.index];
		if (!frame) return '';
		const pState = replayProofState(rp, frame);
		const p = frame.proof || {};
		const pill = (ok, label) => `<span class="rp-check ${ok ? 'ok' : 'bad'}">${ok ? ICON.check : ICON.cross}${esc(label)}</span>`;
		const proofPill = !frame.proof_ok
			? `<span class="rp-check bad">${ICON.cross}Proof failed</span>`
			: pState === 'confirmed'
				? `<span class="rp-check ok">${ICON.check}Confirmed on Bitcoin</span>`
				: pState === 'timestamped'
					? `<span class="rp-check ok">${ICON.check}Proven (${esc(plural(p.tsa_count || 1, 'timestamp service'))})</span>`
					: `<span class="rp-check">Saved (not proven yet)</span>`;
		const chainLabel = frame.chain_ok
			? (rp.index === 0 && frame.sequence === 1 ? 'Chain start' : rp.index > 0 ? `Linked to Version ${rp.frames[rp.index - 1].sequence}` : 'Chain intact')
			: 'Chain broken';
		const detailRows = [
			['Recorded fingerprint', frame.recorded_manifest_hash, frame.recorded_manifest_hash],
			['Recomputed fingerprint', frame.recomputed_manifest_hash || 'Unavailable', frame.recomputed_manifest_hash],
			['Previous fingerprint', frame.parent_manifest_hash || 'Unavailable', frame.parent_manifest_hash],
			['Saved at', frame.taken_at || 'Unknown']
		];
		if (pState !== 'saved') {
			detailRows.push(['Proof id', p.anchor_entry_id || 'Unknown', p.anchor_entry_id]);
			detailRows.push(['Proven at', p.anchored_at || 'Unknown']);
			detailRows.push(['Timestamp services', `${p.tsa_count || 0} (signatures checked)`]);
			if (rp.sourceKind === 'workspace' && p.public_seq != null) {
				detailRows.push(['Public record', `Number ${p.public_seq}`]);
			}
			if (rp.sourceKind === 'workspace' && pState === 'confirmed' && p.btc_block != null) {
				detailRows.push(['Bitcoin', `Block ${p.btc_block}, checked by the public ledger`]);
			}
		}
		return `<div class="rp-checks-top">
				<div class="rp-checks">
					${pill(frame.files_ok, frame.files_ok ? `All ${plural(frame.file_count, 'file')} rehashed` : 'File hash mismatch')}
					${pill(frame.manifest_ok, frame.manifest_ok ? 'Fingerprint matches' : 'Fingerprint mismatch')}
					${pill(frame.chain_ok, chainLabel)}
					${proofPill}
				</div>
				<button class="btn" type="button" data-action="replay-rehash-one" ${rp.rehashBusy ? 'disabled' : ''}>${ICON.rehash}Rehash this version</button>
			</div>
			${frame.ok ? '' : `<div class="rp-reason" role="alert">${esc(frame.reason || 'This version does not match its recorded fingerprint.')}</div>`}
			<details>
				<summary>Fingerprints &amp; hashes</summary>
				<dl class="facts">${detailRows.map(([k, v, copy]) => `<dt>${esc(k)}</dt><dd>${esc(v)}${copy ? `<button class="link" type="button" data-action="copy" data-text="${esc(copy)}">Copy</button>` : ''}</dd>`).join('')}</dl>
			</details>`;
	}

	function replayFilesPaneHtml(rp) {
		const frame = rp.frames[rp.index];
		if (!frame) return '';
		const entry = rp.stateCache[frame.sequence];
		if (!entry || entry.status === 'loading') {
			return `<div class="rp-pane-head"><span class="small muted">Files</span></div>
				<div class="rp-empty-pane" aria-busy="true">Rehashing files for Version ${esc(frame.sequence)}…</div>`;
		}
		if (entry.status === 'error') {
			return `<div class="rp-pane-head"><span class="small muted">Files</span></div>
				<div class="rp-empty-pane"><p role="alert">${esc(entry.error)}</p><button class="btn" type="button" data-action="replay-reload-state">Try again</button></div>`;
		}
		const allFiles = entry.data.files || [];
		const changedFiles = allFiles.filter((f) => f.status !== 'unchanged' || !f.ok);
		const liveFiles = allFiles.filter((f) => f.status !== 'removed');
		const list = (rp.fileFilter === 'changed' ? changedFiles : allFiles).slice().sort((a, b) => {
			if (a.ok !== b.ok) return a.ok ? 1 : -1;
			return a.path.localeCompare(b.path);
		});
		const sym = { added: '+', modified: '~', removed: '−', unchanged: '·' };
		const rows = list.map((f) => {
			const selected = rp.selectedFile === f.path;
			const hashTitle = f.status === 'removed' ? 'Removed in this version' : f.ok ? 'SHA-256 matches manifest' : (f.reason || 'Hash mismatch');
			return `<li><button class="rp-file-btn ${f.ok ? '' : 'bad'} ${f.status === 'removed' ? 'removed' : ''}" type="button" data-action="replay-select-file" data-file="${esc(f.path)}" ${selected ? 'aria-current="true"' : ''}>
				<span class="rp-fstat rp-fstat-${esc(f.status)}" aria-hidden="true">${sym[f.status] || '·'}</span>
				<span class="rp-fpath">${esc(f.path)}</span>
				<span class="rp-fhash ${f.ok ? '' : 'bad'}" title="${esc(hashTitle)}">${f.status === 'removed' ? '' : f.ok ? ICON.check : ICON.cross}</span>
			</button></li>`;
		}).join('');
		const skipped = entry.data.skipped || [];
		return `<div class="rp-pane-head">
				<div class="rp-tabs" role="tablist" aria-label="Filter files">
					<button class="rp-tab" role="tab" type="button" data-action="replay-filter" data-filter="changed" aria-selected="${rp.fileFilter === 'changed'}">Changed (${esc(changedFiles.length)})</button>
					<button class="rp-tab" role="tab" type="button" data-action="replay-filter" data-filter="all" aria-selected="${rp.fileFilter === 'all'}">All (${esc(liveFiles.length)})</button>
				</div>
				<span class="small muted">${esc(entry.data.rehash_ms)} ms</span>
			</div>
			${rows ? `<ul class="rp-filelist">${rows}</ul>` : `<div class="rp-empty-pane">${rp.fileFilter === 'changed' ? 'No files changed in this version.' : 'No files in this version.'}</div>`}
			${skipped.length ? `<div class="rp-skipped">${esc(plural(skipped.length, 'skipped file'))}: ${esc(skipped.map((s) => `${s.path} (${s.reason})`).join(', '))}</div>` : ''}`;
	}

	function replayInspectorPaneHtml(rp) {
		const frame = rp.frames[rp.index];
		if (!frame || !rp.selectedFile) {
			return `<div class="rp-pane-head"><span class="small muted">File inspector</span></div>
				<div class="rp-empty-pane">Choose a file on the left to inspect its changes, content, and recomputed SHA-256 hash.</div>`;
		}
		const cacheKey = `${frame.sequence}:${rp.selectedFile}`;
		const item = rp.fileCache[cacheKey];
		if (!item || item.status === 'loading') {
			return `<div class="rp-pane-head"><span class="rp-inspector-path">${esc(rp.selectedFile)}</span></div>
				<div class="rp-empty-pane" aria-busy="true">Loading and rehashing file…</div>`;
		}
		if (item.status === 'error') {
			return `<div class="rp-pane-head"><span class="rp-inspector-path">${esc(rp.selectedFile)}</span></div>
				<div class="rp-empty-pane"><p role="alert">${esc(item.error)}</p></div>`;
		}
		const d = item.data;
		const statusLabels = { added: 'Added', modified: 'Changed', removed: 'Removed', unchanged: 'Unchanged' };
		const mode = d.status === 'removed' ? 'diff' : d.status === 'unchanged' ? 'content' : rp.inspectorMode;
		const hashBar = d.status === 'removed'
			? `<div class="rp-hashbar"><span>Removed in Version ${esc(frame.sequence)} (was ${esc(bytesLabel(d.prev_size || 0))}).</span></div>`
			: `<div class="rp-hashbar ${d.hash_ok ? '' : 'bad'}">
				<div><strong>${d.hash_ok ? 'Recomputed SHA-256 matches manifest' : 'SHA-256 mismatch'}</strong> · <span class="rp-hashcode">${esc(d.recomputed_sha256 || 'Missing')}</span>${d.recomputed_sha256 ? ` <button class="link" type="button" data-action="copy" data-text="${esc(d.recomputed_sha256)}">Copy</button>` : ''}
				${!d.hash_ok && d.recorded_sha256 ? `<div>Manifest recorded: <span class="rp-hashcode">${esc(d.recorded_sha256)}</span></div>` : ''}</div>
				<span>${esc(bytesLabel(d.size))}</span>
			</div>`;

		let body;
		if (d.is_binary) {
			body = d.image_data_url
				? `<div class="rp-empty-pane"><img class="rp-img-preview" src="${esc(d.image_data_url)}" alt="${esc(d.path)}" /><span class="small muted">Image file · ${esc(bytesLabel(d.size))}</span></div>`
				: `<div class="rp-empty-pane"><p>Binary file (${esc(bytesLabel(d.size))}). Text diff is not available, but its SHA-256 hash was verified against the manifest.</p></div>`;
		} else if (mode === 'diff') {
			if (!d.diff_lines || !d.diff_lines.length) {
				body = `<div class="rp-empty-pane"><p>No text changes in this version.</p><button class="btn" type="button" data-action="replay-mode" data-mode="content">View full file</button></div>`;
			} else {
				const rows = d.diff_lines.map((l) => {
					if (l.kind === 'hunk') {
						return `<tr class="rp-line-hunk"><td class="rp-ln"></td><td class="rp-ln"></td><td class="rp-sign"></td><td>${esc(l.text)}</td></tr>`;
					}
					const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' ';
					return `<tr class="rp-line-${esc(l.kind)}"><td class="rp-ln">${esc(l.old_line ?? '')}</td><td class="rp-ln">${esc(l.new_line ?? '')}</td><td class="rp-sign">${sign}</td><td>${esc(l.text)}</td></tr>`;
				}).join('');
				body = `<div class="rp-code-wrap"><table class="rp-diff-table"><tbody>${rows}</tbody></table></div>`;
			}
		} else {
			const lines = (d.content ?? '').split('\n');
			const rows = lines.map((line, i) => `<tr><td class="rp-ln">${esc(i + 1)}</td><td>${esc(line)}</td></tr>`).join('');
			body = `<div class="rp-code-wrap"><table class="rp-diff-table"><tbody>${rows}</tbody></table></div>`;
		}

		return `<div class="rp-pane-head">
				<div class="rp-inspector-title">
					<span class="rp-inspector-path">${esc(d.path)}</span>
					<span class="pill">${esc(statusLabels[d.status] || d.status)}</span>
					${!d.is_binary && (d.additions || d.deletions) ? `<span class="rp-diff-stats"><span class="rp-stat-add">+${esc(d.additions)}</span><span class="rp-stat-del">−${esc(d.deletions)}</span></span>` : ''}
				</div>
				${!d.is_binary && d.status !== 'removed' ? `<div class="rp-tabs" role="tablist" aria-label="View mode">
					<button class="rp-tab" role="tab" type="button" data-action="replay-mode" data-mode="diff" aria-selected="${mode === 'diff'}">Changes</button>
					<button class="rp-tab" role="tab" type="button" data-action="replay-mode" data-mode="content" aria-selected="${mode === 'content'}">Full file</button>
				</div>` : ''}
			</div>
			${hashBar}
			${d.truncated ? `<div class="rp-skipped">Showing the first 256 KB of this file. The SHA-256 above was computed over the entire file.</div>` : ''}
			${body}`;
	}

	function refreshReplaySections() {
		const rp = state.replay;
		if (!rp || state.view !== 'replay') return;
		const vchip = $('rp-verdict-chip');
		if (vchip) vchip.innerHTML = replayVerdictChipHtml(rp);
		const banner = $('rp-banner');
		if (banner) banner.innerHTML = replayBannerHtml(rp);
		const transport = $('rp-transport');
		if (transport) transport.innerHTML = replayTransportHtml(rp);
		const range = $('rp-range');
		if (range) {
			range.max = String(Math.max(0, rp.frames.length - 1));
			if (Number(range.value) !== rp.index) range.value = String(rp.index);
			range.disabled = rp.frames.length < 2;
		}
		const ticksWrap = $('rp-ticks-wrap');
		if (ticksWrap) ticksWrap.innerHTML = replayTicksHtml(rp);
		const frameBar = $('rp-frame-bar');
		if (frameBar) frameBar.innerHTML = replayFrameBarHtml(rp);
		const checks = $('rp-checks');
		if (checks) checks.innerHTML = replayChecksHtml(rp);
		const filesEl = $('rp-files');
		if (filesEl) filesEl.innerHTML = replayFilesPaneHtml(rp);
		const inspEl = $('rp-inspector');
		if (inspEl) inspEl.innerHTML = replayInspectorPaneHtml(rp);
		const restoreBtn = $('btn-replay-restore');
		const frame = rp.frames[rp.index];
		if (restoreBtn) restoreBtn.disabled = !(frame && frame.ok);
		const rehashAllBtn = $('btn-rehash-all');
		if (rehashAllBtn) {
			rehashAllBtn.disabled = rp.rehashBusy;
			rehashAllBtn.innerHTML = `${ICON.rehash}${rp.rehashBusy ? 'Rehashing…' : 'Rehash &amp; verify all'}`;
		}
	}

	function updateReplayPlayButton() {
		const rp = state.replay;
		const btn = $('btn-replay-play');
		if (rp && btn) btn.innerHTML = rp.playing ? `${ICON.pause}Pause` : `${ICON.play}Play`;
	}

	function pickBestFile(rp, files) {
		if (!files.length) return null;
		const bad = files.find((f) => !f.ok);
		if (bad) return bad.path;
		const changed = files.filter((f) => f.status !== 'unchanged');
		if (rp.selectedFile && changed.some((f) => f.path === rp.selectedFile)) return rp.selectedFile;
		if (changed.length) return changed[0].path;
		if (rp.selectedFile && files.some((f) => f.path === rp.selectedFile)) return rp.selectedFile;
		return files[0].path;
	}

	async function loadReplayState(sequence, { force = false } = {}) {
		const rp = state.replay;
		if (!rp) return;
		const existing = rp.stateCache[sequence];
		if (!force && existing && existing.status === 'ready') {
			rp.selectedFile = pickBestFile(rp, existing.data.files || []);
			refreshReplaySections();
			if (rp.selectedFile) loadReplayFileDiff(sequence, rp.selectedFile);
			return;
		}
		rp.stateCache[sequence] = { status: 'loading' };
		refreshReplaySections();
		try {
			const data = await call('replay_state', { session_id: rp.sessionId, sequence });
			if (state.replay !== rp) return;
			rp.stateCache[sequence] = { status: 'ready', data };
			const idx = rp.frames.findIndex((f) => f.sequence === sequence);
			if (idx >= 0 && data.frame) rp.frames[idx] = data.frame;
			if (rp.frames[rp.index]?.sequence === sequence) {
				rp.selectedFile = pickBestFile(rp, data.files || []);
				if (rp.fileFilter === 'changed' && !(data.files || []).some((f) => f.status !== 'unchanged' || !f.ok)) {
					rp.fileFilter = 'all';
				}
				refreshReplaySections();
				if (rp.selectedFile) loadReplayFileDiff(sequence, rp.selectedFile, { force });
			}
		} catch (err) {
			if (state.replay !== rp) return;
			rp.stateCache[sequence] = { status: 'error', error: err.message };
			refreshReplaySections();
		}
	}

	async function loadReplayFileDiff(sequence, filePath, { force = false } = {}) {
		const rp = state.replay;
		if (!rp || !filePath) return;
		const key = `${sequence}:${filePath}`;
		const existing = rp.fileCache[key];
		if (!force && existing && existing.status === 'ready') {
			const inspEl = $('rp-inspector');
			if (inspEl) inspEl.innerHTML = replayInspectorPaneHtml(rp);
			return;
		}
		rp.fileCache[key] = { status: 'loading' };
		const inspEl = $('rp-inspector');
		if (inspEl) inspEl.innerHTML = replayInspectorPaneHtml(rp);
		try {
			const data = await call('replay_file_diff', { session_id: rp.sessionId, sequence, file_path: filePath });
			if (state.replay !== rp) return;
			rp.fileCache[key] = { status: 'ready', data };
		} catch (err) {
			if (state.replay !== rp) return;
			rp.fileCache[key] = { status: 'error', error: err.message };
		}
		if (state.replay === rp && rp.frames[rp.index]?.sequence === sequence && rp.selectedFile === filePath) {
			const el = $('rp-inspector');
			if (el) el.innerHTML = replayInspectorPaneHtml(rp);
		}
	}

	function selectReplayIndex(nextIdx, { keepPlaying = false } = {}) {
		const rp = state.replay;
		if (!rp || !rp.frames.length) return;
		if (!keepPlaying) stopReplayPlay();
		const clamped = Math.max(0, Math.min(rp.frames.length - 1, Number(nextIdx) || 0));
		rp.index = clamped;
		refreshReplaySections();
		loadReplayState(rp.frames[clamped].sequence);
	}

	function toggleReplayPlay() {
		const rp = state.replay;
		if (!rp || rp.frames.length < 2) return;
		if (rp.playing) {
			stopReplayPlay();
			return;
		}
		if (rp.index >= rp.frames.length - 1) selectReplayIndex(0, { keepPlaying: true });
		rp.playing = true;
		updateReplayPlayButton();
		replayTimer = setInterval(() => {
			if (!state.replay || state.replay !== rp || !rp.playing) { stopReplayPlay(); return; }
			if (rp.index >= rp.frames.length - 1) { stopReplayPlay(); return; }
			selectReplayIndex(rp.index + 1, { keepPlaying: true });
		}, rp.speedMs);
	}

	function setReplaySpeed(ms) {
		const rp = state.replay;
		if (!rp) return;
		rp.speedMs = Number(ms) || 1200;
		const wasPlaying = rp.playing;
		if (wasPlaying) {
			stopReplayPlay();
			toggleReplayPlay();
		} else {
			refreshReplaySections();
		}
	}

	async function rehashReplay(sequence = null) {
		const rp = state.replay;
		if (!rp || rp.rehashBusy) return;
		stopReplayPlay();
		rp.rehashBusy = true;
		refreshReplaySections();
		try {
			const res = await call('replay_rehash', { session_id: rp.sessionId, sequence });
			if (state.replay !== rp) return;
			if (sequence == null) {
				rp.frames = res.snapshots || rp.frames;
				rp.ok = Boolean(res.ok);
				rp.summary = res.summary || rp.summary;
				rp.rehashMs = res.rehash_ms ?? 0;
				rp.totalFilesRehashed = res.files_rehashed ?? 0;
				rp.totalBytesRehashed = res.bytes_rehashed ?? 0;
				rp.lastRehashNote = `Rehashed ${plural(res.files_rehashed, 'file')} (${bytesLabel(res.bytes_rehashed)}) across all ${plural(rp.frames.length, 'version')} in ${res.rehash_ms} ms.`;
				rp.stateCache = {};
				rp.fileCache = {};
			} else {
				const updated = (res.snapshots || [])[0];
				if (updated) {
					const idx = rp.frames.findIndex((f) => f.sequence === sequence);
					if (idx >= 0) rp.frames[idx] = updated;
				}
				rp.ok = rp.frames.every((f) => f.ok);
				rp.lastRehashNote = `Rehashed Version ${sequence}: ${plural(res.files_rehashed, 'file')} (${bytesLabel(res.bytes_rehashed)}) in ${res.rehash_ms} ms.`;
				delete rp.stateCache[sequence];
				for (const k of Object.keys(rp.fileCache)) {
					if (k.startsWith(`${sequence}:`)) delete rp.fileCache[k];
				}
			}
			rp.rehashBusy = false;
			refreshReplaySections();
			const curSeq = rp.frames[rp.index]?.sequence;
			if (curSeq != null) await loadReplayState(curSeq, { force: true });
			toast(res.summary, res.ok ? 'info' : 'error');
			if (res.ok) {
				Whimsy.ringRipple($('rp-banner'));
				Whimsy.burstLeaves($('rp-banner'), { count: 6, acorns: 1 });
			}
		} catch (err) {
			if (state.replay !== rp) return;
			rp.rehashBusy = false;
			refreshReplaySections();
			toast(err.message, 'error');
		}
	}

	// ----- Themes -------------------------------------------------------------

	function themeDotsHtml(swatches) {
		const [bg, surface, , accent] = swatches;
		return `<span class="theme-dots" style="background:${bg}" aria-hidden="true"><span style="background:${surface}"></span><span style="background:${accent}"></span></span>`;
	}

	function renderThemePopover() {
		const pop = $('theme-popover');
		if (!pop) return;
		const pref = Themes.getPreference();
		const resolved = Themes.getResolvedTheme();
		const resolvedMeta = Themes.themeById(resolved);
		const items = Themes.THEMES.map((t) => {
			const checked = pref === t.id;
			return `<button class="theme-pop-item" role="menuitemradio" type="button" data-action="select-theme" data-theme="${esc(t.id)}" aria-checked="${checked}">
				${themeDotsHtml(t.swatches)}
				<span class="theme-pop-meta"><span>${esc(t.name)}</span><span class="theme-pop-sub">${esc(t.description)}</span></span>
				<span class="theme-pop-check" aria-hidden="true">${ICON.check}</span>
			</button>`;
		}).join('');
		const sysChecked = pref === 'system';
		pop.innerHTML = `<div class="theme-popover-title">Theme</div>
			${items}
			<hr />
			<button class="theme-pop-item" role="menuitemradio" type="button" data-action="select-theme" data-theme="system" aria-checked="${sysChecked}">
				<span class="theme-pop-meta"><span>Match system</span><span class="theme-pop-sub">Currently ${esc(resolvedMeta.name)}</span></span>
				<span class="theme-pop-check" aria-hidden="true">${ICON.check}</span>
			</button>`;
	}

	function setThemeMenuOpen(open) {
		state.themeMenuOpen = Boolean(open);
		const pop = $('theme-popover');
		const btn = $('btn-theme');
		if (!pop || !btn) return;
		if (state.themeMenuOpen) {
			renderThemePopover();
			pop.hidden = false;
			btn.setAttribute('aria-expanded', 'true');
			(pop.querySelector('[aria-checked="true"]') || pop.querySelector('button'))?.focus();
		} else {
			pop.hidden = true;
			btn.setAttribute('aria-expanded', 'false');
		}
	}

	function themeSettingsSectionHtml() {
		const pref = Themes.getPreference();
		const resolved = Themes.getResolvedTheme();
		const resolvedMeta = Themes.themeById(resolved);
		const cards = Themes.THEMES.map((t) => {
			const [bg, surface, ink, accent] = t.swatches;
			const active = pref === t.id;
			return `<button class="theme-card" type="button" data-action="select-theme" data-theme="${esc(t.id)}" aria-pressed="${active}">
				<span class="theme-preview" style="background:${bg}" aria-hidden="true">
					<span class="theme-preview-top">
						<span class="theme-preview-bar" style="background:${ink}"></span>
						<span class="theme-preview-pill" style="background:${accent}"></span>
					</span>
					<span class="theme-preview-card" style="background:${surface}">
						<span class="theme-preview-dot" style="background:${accent}"></span>
						<span class="theme-preview-line" style="background:${ink}"></span>
					</span>
				</span>
				<span class="theme-card-head">
					<span class="theme-card-name">${esc(t.name)}</span>
					<span class="theme-card-check" aria-hidden="true">${ICON.check}</span>
				</span>
				<span class="theme-card-desc">${esc(t.description)}</span>
			</button>`;
		}).join('');
		return `<fieldset id="settings-appearance"><legend>Appearance</legend>
			<div class="theme-grid" role="group" aria-label="Color theme">${cards}</div>
			<div class="theme-system-row">
				<span>${pref === 'system' ? `Matching your system (${esc(resolvedMeta.name)})` : `Using ${esc(resolvedMeta.name)} theme`}</span>
				<button class="btn small" type="button" data-action="select-theme" data-theme="system" ${pref === 'system' ? 'disabled' : ''}>Match system</button>
			</div>
		</fieldset>`;
	}

	function refreshThemeUI() {
		const btn = $('btn-theme');
		if (btn) {
			const pref = Themes.getPreference();
			const meta = Themes.themeById(Themes.getResolvedTheme());
			const label = pref === 'system' ? `Theme: System (${meta.name})` : `Theme: ${meta.name}`;
			btn.title = label;
			btn.setAttribute('aria-label', label);
		}
		if (state.themeMenuOpen) renderThemePopover();
		if (state.flow?.kind === 'settings' && modal().open) {
			const sec = $('settings-appearance');
			if (sec) sec.outerHTML = themeSettingsSectionHtml();
		}
	}

	function chooseTheme(id, originEl = null) {
		Themes.setTheme(id);
		refreshThemeUI();
		if (state.themeMenuOpen) {
			setThemeMenuOpen(false);
			Whimsy.burstLeaves($('btn-theme') || originEl, { count: 4, acorns: 0 });
		}
	}

	// ----- Spotlight search for added folders ---------------------------------

	function renderHighlight(text, ranges) {
		return Search.highlightParts(text, ranges)
			.map((part) => (part.match ? `<mark>${esc(part.text)}</mark>` : esc(part.text)))
			.join('');
	}

	function spotlightChipHtml(folder) {
		if (folder.exists === false) {
			return `<span class="chip chip-problem">Missing</span>`;
		}
		const snaps = snapsOf(folder.path);
		if (!snaps) return '';
		const proven = Status.newestProven(snaps);
		if (proven?.proof?.state === 'confirmed') return chip('confirmed');
		if (proven?.proof?.state === 'timestamped') return chip('timestamped');
		return snaps.length ? chip('saved') : '';
	}

	function openMissingDialog(folder) {
		state.flow = { kind: 'missing', path: folder.path };
		showModal(dlg('Can’t find this folder',
			`<p><strong>${esc(folder.name || baseName(folder.path))}</strong> isn’t at its usual place. It may have been moved or renamed. Move it back to see its versions again, or stop protecting it.</p><div class="pathbox">${esc(folder.path)}</div>`,
			`<button class="btn" type="button" data-action="close-modal">Close</button><button class="btn danger" type="button" data-action="stop-run" data-autofocus>Stop protecting</button>`));
	}

	function closeSpotlight() {
		const sp = $('spotlight');
		if (sp && sp.open) sp.close();
	}

	function openSpotlight() {
		if (state.busyModal) return;
		if (state.menuOpen) { state.menuOpen = false; if (state.view === 'folder') renderFolder(); }
		if (state.themeMenuOpen) setThemeMenuOpen(false);
		if ($('drawer').open) $('drawer').close();
		if (modal().open) closeModal();

		state.spotlight = { query: '', activeIndex: 0, results: [] };
		const sp = $('spotlight');
		sp.innerHTML = `<div class="spotlight-shell">
			<div class="spotlight-bar">
				${ICON.search}
				<input class="spotlight-input" id="spotlight-input" type="text" autocomplete="off" spellcheck="false"
					placeholder="Search added folders by name, path, or status…"
					role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="spotlight-list" />
				<button class="spotlight-clear" id="spotlight-clear" type="button" data-action="spotlight-clear" aria-label="Clear search" hidden>${ICON.close}</button>
				<kbd class="kbd" aria-hidden="true">Esc</kbd>
			</div>
			<div id="spotlight-body"></div>
			<div class="spotlight-foot">
				<span class="spotlight-hints">
					<span class="spotlight-hint"><kbd class="kbd">↑</kbd><kbd class="kbd">↓</kbd> Navigate</span>
					<span class="spotlight-hint"><kbd class="kbd">↵</kbd> Open</span>
					<span class="spotlight-hint"><kbd class="kbd">Esc</kbd> Close</span>
				</span>
				<span id="spotlight-count"></span>
			</div>
		</div>`;
		if (!sp.open) sp.showModal();
		renderSpotlightResults();
		$('spotlight-input')?.focus();
		if (state.folders === null) loadFolders();
	}

	function renderSpotlightResults() {
		const sp = $('spotlight');
		const body = $('spotlight-body');
		const countEl = $('spotlight-count');
		const clearBtn = $('spotlight-clear');
		const input = $('spotlight-input');
		if (!sp?.open || !body) return;

		const query = state.spotlight.query;
		if (clearBtn) clearBtn.hidden = !query.length;

		if (state.folders === null) {
			state.spotlight.results = [];
			body.innerHTML = `<div class="spotlight-empty" aria-busy="true"><p>Loading your folders…</p></div>`;
			if (countEl) countEl.textContent = '';
			if (input) input.removeAttribute('aria-activedescendant');
			return;
		}

		const total = state.folders.length;
		if (total === 0) {
			state.spotlight.results = [];
			body.innerHTML = `<div class="spotlight-empty">
				<strong>No folders added yet</strong>
				<p>Add a folder to OAKe and it will show up here for instant search.</p>
				<button class="btn primary" type="button" data-action="spotlight-add">Add a folder</button>
			</div>`;
			if (countEl) countEl.textContent = '0 folders';
			if (input) input.removeAttribute('aria-activedescendant');
			return;
		}

		const results = Search.searchFolders(state.folders, query, {
			getStatusText: (f) => {
				const st = statusOf(f.path);
				return [st.text, st.sub].filter(Boolean).join(' ');
			}
		});
		state.spotlight.results = results;
		if (state.spotlight.activeIndex >= results.length) state.spotlight.activeIndex = 0;
		if (state.spotlight.activeIndex < 0) state.spotlight.activeIndex = 0;

		const trimmed = query.trim();
		if (!results.length) {
			body.innerHTML = `<div class="spotlight-empty">
				<strong>No folders match “${esc(trimmed)}”</strong>
				<p>Try part of a folder name, path, or status like “Bitcoin” or “private”.</p>
				<button class="btn" type="button" data-action="spotlight-clear">Clear search</button>
			</div>`;
			if (countEl) countEl.textContent = `0 of ${plural(total, 'folder')}`;
			if (input) input.removeAttribute('aria-activedescendant');
			return;
		}

		const heading = trimmed
			? `${plural(results.length, 'matching folder')}`
			: `Added folders (${total})`;
		const rows = results.map((item, idx) => {
			const f = item.folder;
			const missing = f.exists === false;
			const active = idx === state.spotlight.activeIndex;
			const stage = Whimsy.stageOf({ exists: f.exists, snaps: snapsOf(f.path) });
			const busy = state.busy.has(f.path) || Boolean(infoOf(f.path).phase);
			const st = statusOf(f.path);
			const nameHtml = renderHighlight(item.name, item.nameRanges);
			const pathHtml = renderHighlight(f.path, item.pathRanges);
			return `<li><button class="spotlight-item${missing ? ' missing' : ''}" id="sp-opt-${idx}" role="option" type="button"
				data-action="spotlight-pick" data-idx="${idx}" aria-selected="${active}">
				<span class="spotlight-oak">${Whimsy.stageOakSvg(stage, { busy })}</span>
				<span class="spotlight-text">
					<span class="spotlight-name">${nameHtml}</span>
					<span class="spotlight-path">${pathHtml}</span>
					${st.text ? `<span class="spotlight-sub">${esc(st.text)}</span>` : ''}
				</span>
				<span class="spotlight-end">
					${spotlightChipHtml(f)}
					<kbd class="kbd spotlight-enter" aria-hidden="true">↵</kbd>
				</span>
			</button></li>`;
		}).join('');

		body.innerHTML = `<div class="spotlight-meta">${esc(heading)}</div>
			<ul class="spotlight-list" id="spotlight-list" role="listbox" aria-label="Added folders">${rows}</ul>`;
		if (countEl) {
			countEl.textContent = trimmed ? `${results.length} of ${plural(total, 'folder')}` : plural(total, 'folder');
		}
		if (input) input.setAttribute('aria-activedescendant', `sp-opt-${state.spotlight.activeIndex}`);
	}

	function setSpotlightActive(nextIdx, { scroll = true } = {}) {
		const len = state.spotlight.results.length;
		if (!len) return;
		const wrapped = ((nextIdx % len) + len) % len;
		if (wrapped === state.spotlight.activeIndex) return;
		const prevEl = $(`sp-opt-${state.spotlight.activeIndex}`);
		if (prevEl) prevEl.setAttribute('aria-selected', 'false');
		state.spotlight.activeIndex = wrapped;
		const nextEl = $(`sp-opt-${wrapped}`);
		if (nextEl) {
			nextEl.setAttribute('aria-selected', 'true');
			if (scroll) nextEl.scrollIntoView({ block: 'nearest' });
		}
		$('spotlight-input')?.setAttribute('aria-activedescendant', `sp-opt-${wrapped}`);
	}

	function pickSpotlightItem(idx = state.spotlight.activeIndex) {
		const item = state.spotlight.results[idx];
		if (!item) return;
		const folder = item.folder;
		closeSpotlight();
		disposeReplaySession();
		if (folder.exists === false) {
			openMissingDialog(folder);
			return;
		}
		openFolder(folder.path);
	}

	// ----- Settings -----------------------------------------------------------

	function showSettings() {
		const labels = { 1: 'Every hour', 6: 'Every 6 hours', 12: 'Every 12 hours', 24: 'Every day', 0: 'Off' };
		const order = [1, 6, 12, 24, 0];
		state.flow = { kind: 'settings' };
		showModal(dlg('Settings',
			`${themeSettingsSectionHtml()}
			<fieldset><legend>How often to prove new versions</legend>${order.map((h) => `<label class="opt"><input type="radio" name="hours" value="${h}" ${state.hours === h ? 'checked' : ''}> ${labels[h]}</label>`).join('')}</fieldset>
			<p class="small muted">A version is proven to exist by the time of the next proof, so more frequent proofs are more precise. Only a fingerprint of the folder is sent to the timestamp services, never your files.</p>
			<fieldset><legend>Publishing</legend>
				<label class="opt"><input type="checkbox" id="set-publish-default" ${state.publishDefault ? 'checked' : ''}> <span>Publish proofs of new folders by default<br><span class="small muted">You can still choose for each folder when you add it.</span></span></label>
			</fieldset>
			<label class="opt"><input type="checkbox" id="set-offline" ${state.offline ? 'checked' : ''}> <span>Offline mode<br><span class="small muted">Never connect to the internet. Versions are still saved and proven later.</span></span></label>
			<label class="opt"><input type="checkbox" id="set-whimsy" ${Whimsy.isEnabled() ? 'checked' : ''}> <span>Oak animations<br><span class="small muted">Swaying oaks, drifting autumn leaves, and motion cues.</span></span></label>
			<fieldset><legend>Updates</legend>
				<p id="update-status" role="status">Not checked yet.</p>
				<pre class="update-notes small" id="update-notes" hidden></pre>
				<div><button class="btn" type="button" id="btn-check-update" data-action="check-update">Check for updates</button>
				<button class="btn primary" type="button" id="btn-install-update" data-action="install-update" hidden>Install and restart</button></div>
				<p class="small muted">Checking contacts GitHub. Nothing is checked or installed unless you ask.</p>
			</fieldset>`,
			`<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
	}

	// Updates run only in the installed app, and only when the user asks.
	let offeredVersion = null;

	async function checkForUpdate() {
		const status = $('update-status');
		const button = $('btn-check-update');
		$('btn-install-update').hidden = true;
		$('update-notes').hidden = true;
		if (!isTauri) {
			status.textContent = 'Updates are available in the installed app only.';
			return;
		}
		button.disabled = true;
		status.textContent = 'Checking…';
		try {
			const res = await rawInvoke('check_for_update');
			offeredVersion = res.available?.version || null;
			if (!res.configured) {
				status.textContent = `Version ${res.current_version}. Updates are not set up for this build.`;
			} else if (!offeredVersion) {
				status.textContent = `Version ${res.current_version} is up to date.`;
			} else {
				status.textContent = `Version ${offeredVersion} is available. You have ${res.current_version}.`;
				$('update-notes').textContent = res.available.notes || '';
				$('update-notes').hidden = !res.available.notes;
				$('btn-install-update').hidden = false;
			}
		} catch (err) {
			status.textContent = String(err?.message || err);
		} finally {
			button.disabled = false;
		}
	}

	async function installUpdate() {
		const buttons = [$('btn-check-update'), $('btn-install-update')];
		buttons.forEach((b) => (b.disabled = true));
		$('update-status').textContent = `Downloading and installing ${offeredVersion}…`;
		try {
			await rawInvoke('install_update', { version: offeredVersion });
		} catch (err) {
			$('update-status').textContent = String(err?.message || err);
			buttons.forEach((b) => (b.disabled = false));
		}
	}

	function setHours(next) {
		const prev = state.hours;
		const now = Date.now();
		for (const f of state.folders || []) state.anchorLast[f.path] = Autosave.lastRunAfterChange(prev, next, state.anchorLast[f.path] || 0, now);
		state.hours = next;
		localStorage.setItem(KEY_HOURS, String(next));
		localStorage.setItem(KEY_LAST, JSON.stringify(state.anchorLast));
		if (state.view === 'folder') refreshHead();
	}

	function setOffline(on) {
		state.offline = on;
		localStorage.setItem(KEY_OFFLINE, String(on));
		render();
		if (!on) tick();
	}

	// ========================================================================
	// Events
	// ========================================================================

	const ACTIONS = {
		home: (el) => {
			if (state.view === 'home') Whimsy.burstLeaves(el, { count: 5, acorns: 0 });
			disposeReplaySession();
			scheduleCooldownRefresh(null); state.view = 'home'; state.folder = null; state.menuOpen = false; render(true); loadFolders();
		},
		'rustle-oak': (el) => Whimsy.rustle(el, { count: 8, acorns: 1 }),
		breeze: (el) => { Whimsy.rustle(el, { count: 4, acorns: 0 }); Whimsy.breezeShower(11); },
		'choose-folder': chooseFolder,
		'reload-folders': loadFolders,
		'open-folder': (el) => openFolder(el.dataset.path),
		'open-missing': (el) => {
			const f = state.folders.find((x) => x.path === el.dataset.path);
			if (f) openMissingDialog(f);
		},
		'theme-menu': () => setThemeMenuOpen(!state.themeMenuOpen),
		'select-theme': (el) => chooseTheme(el.dataset.theme, el),
		'spotlight-open': openSpotlight,
		'spotlight-clear': () => {
			state.spotlight.query = '';
			state.spotlight.activeIndex = 0;
			const input = $('spotlight-input');
			if (input) { input.value = ''; input.focus(); }
			renderSpotlightResults();
		},
		'spotlight-pick': (el) => pickSpotlightItem(Number(el.dataset.idx)),
		'spotlight-add': () => { closeSpotlight(); chooseFolder(); },
		menu: () => { state.menuOpen = !state.menuOpen; renderFolder(); if (state.menuOpen) document.querySelector('.menu button:not([disabled])')?.focus(); else $('btn-menu')?.focus(); },
		'prove-now': (el) => proveNow(el.dataset.path),
		'replay-folder': () => {
			if (!state.folder) return;
			state.menuOpen = false;
			openReplay('workspace', state.folder.path, { returnFolderPath: state.folder.path });
		},
		'replay-at': (el) => {
			if (!state.folder) return;
			openReplay('workspace', state.folder.path, { startSeq: Number(el.dataset.seq), returnFolderPath: state.folder.path });
		},
		'replay-back': leaveReplay,
		'replay-first': () => selectReplayIndex(0),
		'replay-prev': () => state.replay && selectReplayIndex(state.replay.index - 1),
		'replay-next': () => state.replay && selectReplayIndex(state.replay.index + 1),
		'replay-last': () => state.replay && selectReplayIndex(state.replay.frames.length - 1),
		'replay-play': toggleReplayPlay,
		'replay-speed': (el) => setReplaySpeed(Number(el.dataset.ms)),
		'replay-jump': (el) => selectReplayIndex(Number(el.dataset.idx)),
		'replay-rehash-all': () => rehashReplay(null),
		'replay-rehash-one': () => {
			const rp = state.replay;
			const seq = rp?.frames[rp.index]?.sequence;
			if (seq != null) rehashReplay(seq);
		},
		'replay-reload-state': () => {
			const rp = state.replay;
			const seq = rp?.frames[rp.index]?.sequence;
			if (seq != null) loadReplayState(seq, { force: true });
		},
		'replay-filter': (el) => {
			if (!state.replay) return;
			state.replay.fileFilter = el.dataset.filter === 'all' ? 'all' : 'changed';
			const filesEl = $('rp-files');
			if (filesEl) filesEl.innerHTML = replayFilesPaneHtml(state.replay);
		},
		'replay-select-file': (el) => {
			const rp = state.replay;
			if (!rp) return;
			stopReplayPlay();
			rp.selectedFile = el.dataset.file;
			const filesEl = $('rp-files');
			if (filesEl) filesEl.innerHTML = replayFilesPaneHtml(rp);
			const seq = rp.frames[rp.index]?.sequence;
			if (seq != null) loadReplayFileDiff(seq, rp.selectedFile);
		},
		'replay-mode': (el) => {
			if (!state.replay) return;
			state.replay.inspectorMode = el.dataset.mode === 'content' ? 'content' : 'diff';
			const inspEl = $('rp-inspector');
			if (inspEl) inspEl.innerHTML = replayInspectorPaneHtml(state.replay);
		},
		'replay-restore-open': startReplayRestore,
		'export-open': () => { state.menuOpen = false; renderFolder(); openExport(); },
		'publish-on': () => { state.menuOpen = false; renderFolder(); askPublishOn(); },
		'publish-off': () => { state.menuOpen = false; renderFolder(); askPublishOff(); },
		'publish-confirm': () => { const p = state.flow.path; closeModal(); setPublish(p, true); },
		'unpublish-confirm': () => { const p = state.flow.path; closeModal(); setPublish(p, false); },
		'publish-choose': (el) => setPublish(state.folder.path, el.dataset.value === 'true'),
		'stop-open': () => {
			state.menuOpen = false; renderFolder();
			state.flow = { kind: 'stop', path: state.folder.path };
			showModal(dlg('Stop protecting this folder?',
				`<p>OAKe will stop saving new versions of <strong>${esc(state.folder.name)}</strong>. Your files are not changed. Records already published stay public.</p>`,
				`<button class="btn" type="button" data-action="close-modal" data-autofocus>Keep protecting</button><button class="btn danger" type="button" data-action="stop-run">Stop protecting</button>`));
		},
		'stop-run': async () => {
			const path = state.flow.path;
			try { await call('remove_workspace', { path }); closeModal(); toast('This folder is no longer protected.'); ACTIONS.home(); }
			catch (err) { closeModal(); toast(err.message, 'error'); }
		},
		settings: () => {
			state.menuOpen = false;
			if (state.themeMenuOpen) setThemeMenuOpen(false);
			if (state.view === 'folder') renderFolder();
			showSettings();
		},
		'check-update': checkForUpdate,
		'install-update': installUpdate,
		'dismiss-notice': () => { state.folder.notice = null; refreshHead(); },
		'reload-timeline': () => { state.folder.status = 'loading'; renderTimeline(true); refreshSnaps(state.folder.path); },
		'toggle-snap': (el) => toggleSnap(el.dataset.id),
		'retry-changes': (el) => loadChanges(el.dataset.id),
		'more-days': () => { state.folder.shownDays += DAYS_PER_PAGE; renderTimeline(); },
		'proof-open': (el) => openProof(el.dataset.id),
		'close-drawer': () => $('drawer').close(),
		'open-record': openRecord,
		'retry-folder': (el) => {
			const path = el.dataset.path;
			const info = infoOf(path);
			const step = info.problem?.step;
			info.problem = null;
			if (step === 'publish') publishFolder(path);
			else proveFolder(path);
		},
		'send-bitcoin': (el) => sendBitcoinNow(el.dataset.path),
		copy: async (el) => { try { await navigator.clipboard.writeText(el.dataset.text); toast('Copied.'); } catch { toast('Couldn’t copy. Select the text and copy it by hand.', 'error'); } },
		'restore-open': (el) => startRestore(el.dataset.id),
		'restore-change': async () => { const p = await pickFolder('Choose where to put the restored copy'); if (p) { const f = state.flow; f.parent = p; f.dest = null; showRestore(f); } },
		'restore-run': runRestore,
		'export-pick': async () => {
			const f = state.flow;
			const p = await pickSavePath('Save replay file', `${safeName(state.folder.name)}.oake-replay`);
			if (p) { f.dest = p; showExport(); }
		},
		'export-run': runExport,
		'export-back': () => { state.flow.step = 'setup'; showExport(); },
		'protect-confirm': () => protectFolder(state.flow.path, Boolean($('protect-publish')?.checked)),
		'check-prior-proof': (el) => { if (el.dataset.bundle) verifyPath(el.dataset.bundle); },
		'check-pick': async () => { const p = await pickCheckFile(); if (p) verifyPath(p); },
		'close-modal': closeModal
	};

	document.addEventListener('click', (ev) => {
		if (state.menuOpen && !ev.target.closest('.fv-actions')) { state.menuOpen = false; renderFolder(); }
		if (state.themeMenuOpen && !ev.target.closest('#theme-wrap')) { setThemeMenuOpen(false); }
		const el = ev.target.closest('[data-action]');
		if (!el || el.tagName === 'INPUT') return;
		const fn = ACTIONS[el.dataset.action];
		if (fn) fn(el);
	});

	document.addEventListener('pointermove', (ev) => {
		if (!$('spotlight')?.open) return;
		const item = ev.target.closest?.('.spotlight-item');
		if (!item) return;
		setSpotlightActive(Number(item.dataset.idx), { scroll: false });
	});

	document.addEventListener('change', (ev) => {
		const t = ev.target;
		if (t.name === 'hours') setHours(Autosave.normalizeHours(t.value));
		else if (t.id === 'set-offline') setOffline(t.checked);
		else if (t.id === 'set-whimsy') { Whimsy.setEnabled(t.checked); if (t.checked) Whimsy.burstLeaves(t, { count: 6, acorns: 1 }); }
		else if (t.id === 'set-publish-default') { state.publishDefault = t.checked; localStorage.setItem(KEY_PUBLISH_DEFAULT, String(t.checked)); }
		else if (t.name === 'range' && state.flow?.kind === 'export') { state.flow.range = t.value; showExport(); }
		else if (t.id === 'ex-from') state.flow.from = t.value;
		else if (t.id === 'ex-to') state.flow.to = t.value;
		else if (t.dataset.action === 'only-problems') { state.flow.onlyProblems = t.checked; showVerify(); modal().querySelector('[data-action="only-problems"]')?.focus(); }
	});

	document.addEventListener('input', (ev) => {
		const t = ev.target;
		if (t.id === 'rp-range' && state.replay) {
			selectReplayIndex(Number(t.value));
		} else if (t.id === 'spotlight-input') {
			state.spotlight.query = t.value;
			state.spotlight.activeIndex = 0;
			renderSpotlightResults();
		}
	});

	document.addEventListener('keydown', (ev) => {
		const mod = isMac ? ev.metaKey : ev.ctrlKey;
		if (mod && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'k') {
			ev.preventDefault();
			if ($('spotlight')?.open) closeSpotlight();
			else openSpotlight();
			return;
		}
		if ($('spotlight')?.open) {
			if (ev.key === 'ArrowDown' || (ev.ctrlKey && ev.key.toLowerCase() === 'n')) {
				ev.preventDefault();
				setSpotlightActive(state.spotlight.activeIndex + 1);
				return;
			}
			if (ev.key === 'ArrowUp' || (ev.ctrlKey && ev.key.toLowerCase() === 'p')) {
				ev.preventDefault();
				setSpotlightActive(state.spotlight.activeIndex - 1);
				return;
			}
			if (ev.key === 'Enter' && document.activeElement?.id === 'spotlight-input') {
				if (state.spotlight.results.length) {
					ev.preventDefault();
					pickSpotlightItem(state.spotlight.activeIndex);
				}
				return;
			}
			return;
		}
		if (ev.key === 'Escape' && state.themeMenuOpen) { setThemeMenuOpen(false); $('btn-theme')?.focus(); return; }
		const themePop = ev.target.closest?.('#theme-popover');
		if (themePop && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
			ev.preventDefault();
			const items = [...themePop.querySelectorAll('button:not([disabled])')];
			if (!items.length) return;
			const i = items.indexOf(document.activeElement);
			items[(i + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
			return;
		}
		if (ev.key === 'Escape' && state.menuOpen) { state.menuOpen = false; renderFolder(); $('btn-menu')?.focus(); return; }
		const menu = ev.target.closest?.('.menu');
		if (menu && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
			ev.preventDefault();
			const items = [...menu.querySelectorAll('button:not([disabled])')];
			if (!items.length) return;
			const i = items.indexOf(document.activeElement);
			items[(i + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
			return;
		}
		if (ev.key === '/' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !modal().open && !$('drawer').open) {
			const tag = document.activeElement?.tagName;
			if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') {
				ev.preventDefault();
				openSpotlight();
				return;
			}
		}
		if (state.view === 'replay' && state.replay && !modal().open && !$('drawer').open) {
			const tag = document.activeElement?.tagName;
			if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
			if (ev.key === ' ') { ev.preventDefault(); toggleReplayPlay(); }
			else if (ev.key === 'ArrowLeft') { ev.preventDefault(); selectReplayIndex(state.replay.index - 1); }
			else if (ev.key === 'ArrowRight') { ev.preventDefault(); selectReplayIndex(state.replay.index + 1); }
			else if (ev.key === 'Home') { ev.preventDefault(); selectReplayIndex(0); }
			else if (ev.key === 'End') { ev.preventDefault(); selectReplayIndex(state.replay.frames.length - 1); }
		}
	});

	// Dialogs: block Escape and backdrop clicks while work is running.
	for (const id of ['modal', 'drawer', 'spotlight']) {
		const d = $(id);
		d.addEventListener('cancel', (ev) => { if (id === 'modal' && state.busyModal) ev.preventDefault(); });
		d.addEventListener('click', (ev) => { if (ev.target === d && !(id === 'modal' && state.busyModal)) d.close(); });
		d.addEventListener('close', () => {
			if (id === 'modal') state.flow = null;
			if (id === 'drawer') { state.proofDrawerSnapId = null; ensureCooldownTicker(); }
			if (id === 'spotlight') { state.spotlight.query = ''; state.spotlight.results = []; state.spotlight.activeIndex = 0; }
		});
	}

	// ----- Drag and drop ------------------------------------------------------

	const CHECK_EXT = /\.(oake-replay|oake|zip)$/i;

	function handleDroppedPaths(paths) {
		hideDrop();
		const p = paths && paths[0];
		if (!p) return;
		if (CHECK_EXT.test(p)) verifyPath(p);
		else offerProtect(p);
	}

	function showDrop() { $('drop-overlay').hidden = false; }
	function hideDrop() { $('drop-overlay').hidden = true; }

	async function setupDragDrop() {
		if (isTauri) {
			// The native window reports real paths; HTML5 drops don't.
			const listen = async (event, cb) => {
				const handler = window.__TAURI_INTERNALS__.transformCallback(cb);
				await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler });
			};
			try {
				await listen('tauri://drag-enter', showDrop);
				await listen('tauri://drag-leave', hideDrop);
				await listen('tauri://drag-drop', (e) => handleDroppedPaths(e.payload?.paths));
			} catch { /* drag and drop is optional; the buttons still work */ }
			return;
		}
		let depth = 0;
		window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; showDrop(); });
		window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) hideDrop(); });
		window.addEventListener('dragover', (e) => e.preventDefault());
		window.addEventListener('drop', async (e) => {
			e.preventDefault(); depth = 0; hideDrop();
			const item = e.dataTransfer?.items?.[0];
			const entry = item?.webkitGetAsEntry?.();
			if (!entry) return;
			// A browser can't see real paths, so the preview backend invents a plausible one.
			const r = await rawInvoke('pick_path', { kind: entry.isDirectory ? 'folder' : 'file', name: entry.name }).catch(() => null);
			if (r) handleDroppedPaths([r.path]);
		});
	}

	// ========================================================================
	// Timers and boot
	// ========================================================================

	let focusTimer = null;
	function onVisible() {
		if (document.hidden || state.view !== 'folder' || !state.folder) return;
		clearTimeout(focusTimer);
		focusTimer = setTimeout(() => state.folder && saveQuiet(state.folder.path), 1500);
	}
	document.addEventListener('visibilitychange', onVisible);
	window.addEventListener('focus', onVisible);
	window.addEventListener('online', () => { render(); tick(); });
	window.addEventListener('offline', render);

	setInterval(tick, TICK_MS);
	// Keep relative times and "next proof around" fresh.
	setInterval(() => { if (state.view === 'folder') refreshHead(); }, 30_000);

	(async function boot() {
		Themes.init();
		Themes.onChange(refreshThemeUI);
		refreshThemeUI();
		const kbd = $('search-kbd');
		if (kbd) kbd.textContent = isMac ? '⌘K' : 'Ctrl K';
		Whimsy.init();
		const brandLeaf = $('brand-leaf');
		if (brandLeaf) brandLeaf.innerHTML = Whimsy.LEAF_SVG;
		const dropSlot = $('drop-oak-slot');
		if (dropSlot) dropSlot.innerHTML = Whimsy.dropOakSvg();
		render();
		await setupDragDrop();
		await loadFolders();
		tick();
	})();
})();
