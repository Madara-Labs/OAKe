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
	const KEY_HOME_SORT = 'oake-desktop-home-sort';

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
		info: {}, // path -> { publish, intervalHours, phase, problem, firstRun, syncedAt }
		folder: null, // see openFolder()
		replay: null, // see openReplay()
		menuOpen: false,
		themeMenuOpen: false,
		homeSort: localStorage.getItem(KEY_HOME_SORT) || 'attention',
		spotlight: { query: '', activeIndex: 0, results: [] },
		hours: storedHours === null ? DEFAULT_HOURS : Autosave.normalizeHours(storedHours),
		offline: localStorage.getItem(KEY_OFFLINE) === 'true',
		publishDefault: localStorage.getItem(KEY_PUBLISH_DEFAULT) !== 'false',
		desktopPrefs: { keep_in_tray: true, notifications_enabled: true },
		autostart: false,
		identity: null,
		notifiedConfirmed: new Set(),
		notifiedMissing: new Set(),
		anchorLast: readJson(KEY_LAST, {}),
		manualLast: Number(localStorage.getItem(KEY_MANUAL_LAST)) || 0,
		busy: new Set(), // folders with a proof or publish running
		saving: new Set(), // folders with a snapshot scan currently in flight
		busyModal: false,
		driveAdds: new Set(), // Drive folder ids being copied in the background
		flow: null, // the dialog currently open: { kind, ... }
		proofDrawerSnapId: null,
		drive: { status: null } // Google Drive: { configured, connected, email }
	};

	function readJson(key, fallback) {
		try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
	}

	const infoOf = (path) => (state.info[path] ||= { publish: null, intervalHours: null, phase: null, problem: null, firstRun: false, syncedAt: 0 });
	const hoursFor = (path) => {
		const ov = infoOf(path).intervalHours;
		return ov != null ? Autosave.normalizeHours(ov) : state.hours;
	};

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
		relink_workspace: 'relink that folder',
		snapshot_workspace: 'save this folder',
		list_snapshots: 'load the versions',
		snapshot_changes: 'list the changed files',
		set_snapshot_meta: 'save the version note',
		anchor_workspace: 'get proof of time',
		sync_proofs: 'publish the proof',
		folder_settings: 'read this folder’s settings',
		set_folder_publish: 'change publishing for this folder',
		set_folder_interval: 'change the proof schedule for this folder',
		get_folder_ignore_rules: 'read excluded files for this folder',
		save_folder_ignore_rules: 'save excluded files for this folder',
		inspect_folder_proofs: 'check for earlier proofs in this folder',
		folder_storage_info: 'measure storage usage',
		all_storage_info: 'measure storage across folders',
		preview_prune_storage: 'preview safe pruning',
		compact_folder_storage: 'compact storage',
		prune_folder_storage: 'safely prune unproven versions',
		export_proof_bundle: 'save the proof file',
		export_proof_certificate: 'save the provenance certificate',
		get_identity: 'read your signing key',
		export_key_backup: 'back up your signing key',
		rotate_key_desktop: 'create a key handover',
		reveal_in_file_manager: 'open that location',
		get_desktop_prefs: 'read background preferences',
		set_desktop_prefs: 'save background preferences',
		get_autostart: 'check startup settings',
		set_autostart: 'change startup settings',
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
		replay_restore: 'restore that version',
		replay_restore_file: 'restore that file'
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

	async function pickSavePath(title, defaultName, filters = [{ name: 'OAKe replay file', extensions: ['oake-replay'] }]) {
		try {
			if (isTauri) {
				const opts = { title, defaultPath: defaultName };
				if (filters && filters.length) opts.filters = filters;
				const r = await window.__TAURI_INTERNALS__.invoke('plugin:dialog|save', { options: opts });
				return r || null;
			}
			return (await rawInvoke('pick_path', { kind: 'save', name: defaultName })).path;
		} catch {
			toast("OAKe couldn't open the save chooser. Try again.", 'error');
			return null;
		}
	}

	async function pickAnyFile(title) {
		try {
			if (isTauri) {
				const r = await window.__TAURI_INTERNALS__.invoke('plugin:dialog|open', {
					options: { multiple: false, title }
				});
				return r || null;
			}
			return (await rawInvoke('pick_path', { kind: 'file', name: 'manuscript.pdf' })).path;
		} catch {
			toast("OAKe couldn't open the file chooser. Try again.", 'error');
			return null;
		}
	}

	async function revealPath(path) {
		if (!path) return;
		try {
			await call('reveal_in_file_manager', { path });
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	async function notifyCalm(title, body) {
		if (!state.desktopPrefs?.notifications_enabled) return;
		rawInvoke('send_desktop_notification', { title, body }).catch(() => {});
	}

	function syncNativeShell() {
		const folders = state.folders || [];
		const activePaths = folders.filter((f) => f.exists !== false).map((f) => f.path);
		rawInvoke('sync_watched_folders', { paths: activePaths }).catch(() => {});
		const missingCount = folders.filter((f) => f.exists === false).length;
		const tooltip = offlineNow()
			? `OAKe: offline mode (${plural(activePaths.length, 'folder')})`
			: missingCount
				? `OAKe: ${plural(activePaths.length, 'folder')} protected, ${missingCount} missing`
				: `OAKe: ${plural(activePaths.length, 'folder')} protected`;
		rawInvoke('set_tray_status', { tooltip }).catch(() => {});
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

	/** A toast that stays until `done()` is called; `update(text)` changes its words. For work running in the background. */
	function pendingToast(message) {
		const el = document.createElement('div');
		el.className = 'toast pending';
		const icon = document.createElement('span');
		icon.className = 'toast-spin';
		icon.setAttribute('aria-hidden', 'true');
		const text = document.createElement('span');
		text.textContent = message;
		el.append(icon, text);
		$('toasts').appendChild(el);
		return {
			update(t) { text.textContent = t; },
			done() { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 260); }
		};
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
		search: '<svg class="spotlight-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>',
		gear: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>',
		palette: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a9 9 0 0 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.4 0-1.1.9-2 2-2h2.3A4.7 4.7 0 0 0 22 9.6C22 5.9 17.5 3 12 3Z"/></svg>',
		clock: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
		globe: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 0 0 18M12 3a13 13 0 0 1 0 18"/></svg>',
		bell: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/></svg>',
		key: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 3 2 2m-4-1 2 2"/></svg>',
		disk: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>',
		update: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
		keyboard: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"/></svg>'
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
		const h = hoursFor(path);
		return Status.folderStatus({
			exists: f ? f.exists : true,
			snaps: snapsOf(path) ?? null,
			publish: info.publish,
			phase: info.phase,
			problem: info.problem,
			offline: offlineNow(),
			hours: h,
			nextProofAt: Status.nextProofAt(h, state.anchorLast[path] || 0, now),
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
			<p class="small muted">or drop one here, or <button class="link" type="button" data-action="drive-add">add one from Google Drive</button></p>
			${compact ? '' : '<p class="small"><button class="link" type="button" data-action="check-pick">Got a file someone sent you? Check it</button></p>'}
		</section>`;
	}

	let animateHome = true;

	function sortedHomeFolders() {
		const list = [...(state.folders || [])];
		const attentionRank = (f) => {
			if (f.exists === false) return 0;
			const st = statusOf(f.path);
			if (st.tone === 'warn') return 1;
			const snaps = snapsOf(f.path) || [];
			const proven = Status.newestProven(snaps);
			if (snaps.length && (!proven || proven.id !== snaps[0].id)) return 2;
			return 3;
		};
		const latestTime = (f) => {
			const head = (snapsOf(f.path) || [])[0];
			return head?.taken_at ? Date.parse(head.taken_at) || 0 : 0;
		};
		const nameOf = (f) => (f.name || baseName(f.path)).toLowerCase();
		if (state.homeSort === 'name') {
			return list.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
		}
		if (state.homeSort === 'recent') {
			return list.sort((a, b) => latestTime(b) - latestTime(a) || nameOf(a).localeCompare(nameOf(b)));
		}
		return list.sort((a, b) => attentionRank(a) - attentionRank(b) || latestTime(b) - latestTime(a) || nameOf(a).localeCompare(nameOf(b)));
	}

	const KEY_HOME_VIEW = 'oake.homeView';
	const HOME_VIEWS = ['list', 'grid', 'tree'];
	const homeViewNow = () => { const v = readJson(KEY_HOME_VIEW, 'grid'); return HOME_VIEWS.includes(v) ? v : 'grid'; };
	const closedGroups = new Set();

	function homeFoldersHtml(folders, view, anim) {
		if (view !== 'tree') return `<ul class="cards${view === 'list' ? ' as-list' : ''}">${folders.map((f, i) => card(f, i, anim)).join('')}</ul>`;
		// Tree: folders grouped under the directory that holds them, in the chosen sort order.
		const groups = new Map();
		for (const f of folders) {
			const parent = String(f.path).replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '') || '/';
			if (!groups.has(parent)) groups.set(parent, []);
			groups.get(parent).push(f);
		}
		return [...groups].map(([parent, list]) => {
			const open = !closedGroups.has(parent);
			return `<button class="file-row tree-dir home-dir" type="button" data-action="home-toggle" data-path="${esc(parent)}" aria-expanded="${open}">${DIR_ICON}<span class="file-name">${esc(parent)}</span><span class="small muted">${esc(plural(list.length, 'folder'))}</span></button>
				${open ? `<ul class="cards as-list in-tree">${list.map((f, i) => card(f, i, anim)).join('')}</ul>` : ''}`;
		}).join('');
	}

	// Re-render, then put focus back on the control that was pressed.
	function rerenderHomeKeepingFocus(selector) {
		renderHome();
		[...document.querySelectorAll(selector.query)].find((b) => b.dataset[selector.key] === selector.value)?.focus();
	}

	function homeSetView(el) {
		try { localStorage.setItem(KEY_HOME_VIEW, JSON.stringify(el.dataset.view)); } catch { /* the choice just will not persist */ }
		rerenderHomeKeepingFocus({ query: '[data-action="home-view"]', key: 'view', value: el.dataset.view });
	}

	function homeToggleGroup(el) {
		const dir = el.dataset.path;
		if (!closedGroups.delete(dir)) closedGroups.add(dir);
		rerenderHomeKeepingFocus({ query: '.home-dir', key: 'path', value: dir });
	}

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
			const ordered = sortedHomeFolders();
			const attentionCount = ordered.filter((f) => f.exists === false || statusOf(f.path).tone === 'warn').length;
			const provableCount = ordered.filter((f) => !proveNowOf(f.path).disabled).length;
			const summaryParts = [plural(ordered.length, 'folder')];
			if (attentionCount) summaryParts.push(`${attentionCount} ${attentionCount === 1 ? 'needs' : 'need'} attention`);
			const view = homeViewNow();
			const viewIcon = (paths) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
			const viewIcons = {
				list: viewIcon('<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>'),
				grid: viewIcon('<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>'),
				tree: viewIcon('<path d="M5 4v14h6M5 10h6M14 10h6M14 18h6"/>')
			};
			const tabs = HOME_VIEWS.map((v) => { const label = `${v[0].toUpperCase()}${v.slice(1)} view`; return `<button class="tl-tab" type="button" data-action="home-view" data-view="${v}" aria-pressed="${v === view}" aria-label="${label}" title="${label}">${viewIcons[v]}</button>`; }).join('');
			body = `<div class="home-bar">
					<div class="home-title"><h2 class="section">Your folders</h2><span class="home-summary">${esc(summaryParts.join(', '))}</span></div>
					<div class="home-controls">
						<span class="home-sort"><select class="inline-select" id="home-sort" aria-label="Sort folders" title="Sort folders">
							<option value="attention" ${state.homeSort === 'attention' ? 'selected' : ''}>Needs attention first</option>
							<option value="recent" ${state.homeSort === 'recent' ? 'selected' : ''}>Recently updated</option>
							<option value="name" ${state.homeSort === 'name' ? 'selected' : ''}>Name (A–Z)</option>
						</select></span>
						<div class="tl-tabs" role="group" aria-label="How to view folders">${tabs}</div>
						${provableCount > 0 && !offlineNow() ? `<button class="btn" type="button" data-action="prove-all">Prove all (${esc(provableCount)})</button>` : ''}
					</div>
				</div>
				${homeFoldersHtml(ordered, view, shouldAnim)}`;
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
		return `<button class="fv-oak-btn" type="button" id="fv-oak" data-action="rustle-oak" title="${esc(stage.label)} (click to rustle)" aria-label="${esc(stage.label)}, rustle oak leaves">${Whimsy.stageOakSvg(stage, { large: true, busy })}</button>`;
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
							<div class="fv-path-row">
								<p class="fv-path">${esc(fv.path)}</p>
								<button class="link small" type="button" data-action="reveal-path" data-path="${esc(fv.path)}">${isMac ? 'Show in Finder' : 'Show folder'}</button>
								${infoOf(fv.path).intervalHours != null ? `<span class="pill">Schedule: ${esc(intervalLabel(infoOf(fv.path).intervalHours))}</span>` : ''}
							</div>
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
			<div id="files-section">${filesSectionHtml(fv)}</div>
			<h2 class="section">Versions</h2>
			<p class="small muted intro">OAKe watches this folder and saves a version whenever files change. Pin or add notes to milestones so they stand out and are never pruned.</p>
			<div class="tl-bar" id="tl-bar">
				<div class="tl-tabs" role="group" aria-label="Filter versions">
					<button class="tl-tab" type="button" data-action="tl-filter" data-filter="all" aria-pressed="${fv.tlFilter === 'all'}">All</button>
					<button class="tl-tab" type="button" data-action="tl-filter" data-filter="proven" aria-pressed="${fv.tlFilter === 'proven'}">Proven</button>
					<button class="tl-tab" type="button" data-action="tl-filter" data-filter="pinned" aria-pressed="${fv.tlFilter === 'pinned'}">Pinned</button>
				</div>
				<input class="tl-search" id="tl-search" type="search" value="${esc(fv.tlQuery || '')}" placeholder="Filter by note, date, or changed file…" aria-label="Filter versions" />
			</div>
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

	function intervalLabel(hours) {
		return { 1: 'Every hour', 6: 'Every 6 hours', 12: 'Every 12 hours', 24: 'Every day', 0: 'Manual only' }[hours] || 'Global default';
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
			${driveMenuItem(path)}
			${publishItem}
			<hr />
			<button role="menuitem" type="button" data-action="storage-open" data-path="${esc(path)}">Storage &amp; safe pruning…</button>
			<button role="menuitem" type="button" data-action="interval-open">Proof schedule…</button>
			<button role="menuitem" type="button" data-action="ignore-open">Excluded files (.oakeignore)…</button>
			<button role="menuitem" type="button" data-action="reveal-path" data-path="${esc(path)}">${isMac ? 'Show in Finder' : 'Show in file manager'}</button>
			<button role="menuitem" type="button" data-action="settings">Settings</button>
			<hr />
			<button role="menuitem" type="button" class="danger" data-action="stop-open">Stop protecting</button>
		</div>`;
	}

	const PUBLIC_SENTENCE = 'A public record of each proof is published at madaralabs.cc. It shows a fingerprint and the time, never your files or the folder’s name, and it can’t be deleted.';

	/** Says which files the newest version leaves out, until the user has dismissed that list. */
	function unreadableHtml(info) {
		const paths = info.unreadable || [];
		if (!paths.length || info.unreadableSeen === paths.join('\n')) return '';
		const names = paths.slice(0, 3).map(esc).join(', ') + (paths.length > 3 ? ` and ${paths.length - 3} more` : '');
		return `<div class="notice error" role="alert"><div class="grow"><strong>Some files aren’t being saved.</strong> OAKe couldn’t read ${names}, so new versions don’t include them. Check their permissions.</div><button class="btn ghost" type="button" data-action="dismiss-unreadable">Dismiss</button></div>`;
	}

	function noticesHtml(fv) {
		const out = [];
		const info = infoOf(fv.path);
		if (fv.notice) out.push(`<div class="notice error" role="alert"><div class="grow">${esc(fv.notice)}</div><button class="btn ghost" type="button" data-action="dismiss-notice">Dismiss</button></div>`);
		out.push(unreadableHtml(info));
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
		return (snaps || []).map((s) => `${s.id}:${s.proof.state}:${s.proof.ots_status || ''}:${s.proof.anchored_at || ''}:${s.proof.public_seq ?? ''}:${s.pinned ? 1 : 0}:${s.note || ''}`).join('|');
	}

	function filteredFolderSnaps(fv) {
		const all = fv.snaps || [];
		const q = String(fv.tlQuery || '').trim().toLowerCase();
		return all.filter((s) => {
			if (fv.tlFilter === 'proven' && s.proof.state === 'saved') return false;
			if (fv.tlFilter === 'pinned' && !s.pinned && !(s.note && s.note.trim())) return false;
			if (!q) return true;
			if ((s.note || '').toLowerCase().includes(q)) return true;
			if (dayLabel(s.taken_at).toLowerCase().includes(q) || fmtShort(s.taken_at).toLowerCase().includes(q)) return true;
			if (String(s.sequence) === q) return true;
			const ch = fv.changes[s.id]?.data;
			if (ch) {
				const hit = [...(ch.added || []), ...(ch.modified || []), ...(ch.removed || [])].some((f) => f.toLowerCase().includes(q));
				if (hit) return true;
			}
			return false;
		});
	}

	function renderTimeline(force = false) {
		const fv = state.folder;
		const host = $('timeline');
		if (!fv || !host) return;
		const sig = `${fv.status}|${fv.shownDays}|${fv.tlFilter}|${fv.tlQuery}|${signature(fv.snaps)}|${fv.error || ''}`;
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

		const visible = filteredFolderSnaps(fv);
		if (!visible.length) {
			host.innerHTML = `<div class="empty"><h2>No matching versions</h2><p>Try switching the filter back to All or clearing the search text.</p></div>`;
			return;
		}

		const days = [];
		for (const s of visible) {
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

	// ========================================================================
	// Files in a folder: list, grid or tree
	// ========================================================================

	const KEY_FILE_VIEW = 'oake.fileView';
	const FILE_VIEWS = ['list', 'grid', 'tree'];
	const fileViewNow = () => { const v = readJson(KEY_FILE_VIEW, 'list'); return FILE_VIEWS.includes(v) ? v : 'list'; };

	async function loadFolderFiles(path) {
		const fv = state.folder;
		if (!fv || fv.path !== path) return;
		try {
			const r = await call('list_folder_files', { path });
			if (state.folder?.path !== path) return;
			state.folder.files = { status: 'ready', entries: r.entries, truncated: r.truncated };
		} catch (err) {
			if (state.folder?.path !== path) return;
			state.folder.files = { status: 'error', entries: [], truncated: false, error: err.message };
		}
		renderFiles();
	}

	function renderFiles() {
		const host = $('files-section');
		if (host && state.folder) host.innerHTML = filesSectionHtml(state.folder);
	}

	function fileExt(name) { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; }
	const FILE_ICON = '<svg class="file-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
	const DIR_ICON = '<svg class="file-ic dir" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

	function filesSectionHtml(fv) {
		const view = fileViewNow();
		const fl = fv.files;
		const tabs = FILE_VIEWS.map((v) => `<button class="tl-tab" type="button" data-action="files-view" data-view="${v}" aria-pressed="${v === view}">${v[0].toUpperCase()}${v.slice(1)}</button>`).join('');
		let body;
		if (!fl) body = '<p class="muted small" aria-busy="true">Loading files…</p>';
		else if (fl.status === 'error') body = `<p class="muted small">Could not list the files: ${esc(fl.error)}</p>`;
		else {
			const q = (fv.filesQuery || '').trim().toLowerCase();
			const all = fl.entries;
			const files = all.filter((e) => !e.is_dir);
			const shown = q ? all.filter((e) => !e.is_dir && e.path.toLowerCase().includes(q)) : all;
			if (!files.length) body = '<p class="muted small">No tracked files yet.</p>';
			else if (q && !shown.length) body = '<p class="muted small">No files match.</p>';
			else body = view === 'tree' && !q ? filesTreeHtml(fv, all) : view === 'grid' ? filesGridHtml(fv, shown.filter((e) => !e.is_dir)) : filesListHtml(fv, shown.filter((e) => !e.is_dir));
			if (fl.truncated) body += `<p class="small muted">Showing the first ${all.length} entries.</p>`;
		}
		const count = fl?.entries ? plural(fl.entries.filter((e) => !e.is_dir).length, 'file') : '';
		return `<h2 class="section">Files</h2>
			<div class="tl-bar">
				<div class="tl-tabs" role="group" aria-label="How to view files">${tabs}</div>
				<input class="tl-search" id="files-search" type="search" value="${esc(fv.filesQuery || '')}" placeholder="Filter files…" aria-label="Filter files" />
				<span class="small muted">${esc(count)}</span>
			</div>
			<div class="files files-${view}" id="files-body">${body}</div>`;
	}

	function fileRowHtml(fv, e, label) {
		return `<button class="file-row" type="button" data-action="file-reveal" data-path="${esc(joinPath(fv.path, e.path))}" title="${esc(e.path)}">
			${FILE_ICON}<span class="file-name">${esc(label)}</span>
			<span class="file-size small muted">${bytesLabel(e.size)}</span>
			<span class="file-when small muted">${e.modified_ms ? esc(fmtShort(new Date(e.modified_ms).toISOString())) : ''}</span></button>`;
	}

	function filesListHtml(fv, files) {
		return `<div class="file-list">${files.slice(0, 500).map((e) => fileRowHtml(fv, e, e.path)).join('')}</div>${files.length > 500 ? `<p class="small muted">${files.length - 500} more not shown. Use the filter.</p>` : ''}`;
	}

	function filesGridHtml(fv, files) {
		return `<div class="file-grid">${files.slice(0, 300).map((e) => `<button class="file-tile" type="button" data-action="file-reveal" data-path="${esc(joinPath(fv.path, e.path))}" title="${esc(e.path)}">
			${FILE_ICON}<span class="file-ext">${esc(fileExt(e.name) || 'file')}</span><span class="file-name">${esc(e.name)}</span><span class="small muted">${bytesLabel(e.size)}</span></button>`).join('')}</div>${files.length > 300 ? `<p class="small muted">${files.length - 300} more not shown. Use the filter.</p>` : ''}`;
	}

	function filesTreeHtml(fv, entries) {
		const out = [];
		let hiddenUnder = null;
		for (const e of entries) {
			if (hiddenUnder && e.path.startsWith(hiddenUnder)) continue;
			hiddenUnder = null;
			const depth = e.path.split('/').length - 1;
			if (e.is_dir) {
				const open = fv.filesOpen.has(e.path);
				out.push(`<button class="file-row tree-dir" type="button" style="padding-left:${8 + depth * 18}px" data-action="files-toggle" data-path="${esc(e.path)}" aria-expanded="${open}">${DIR_ICON}<span class="file-name">${esc(e.name)}</span></button>`);
				if (!open) hiddenUnder = `${e.path}/`;
			} else {
				out.push(fileRowHtml(fv, e, e.name).replace('class="file-row"', `class="file-row" style="padding-left:${8 + depth * 18}px"`));
			}
		}
		return `<div class="file-list">${out.join('')}</div>`;
	}

	function filesSetView(el) {
		const v = el.dataset.view;
		if (!FILE_VIEWS.includes(v)) return;
		try { localStorage.setItem(KEY_FILE_VIEW, JSON.stringify(v)); } catch { /* the choice just will not persist */ }
		renderFiles();
	}

	function filesToggle(el) {
		const fv = state.folder;
		if (!fv) return;
		const k = el.dataset.path;
		if (fv.filesOpen.has(k)) fv.filesOpen.delete(k); else fv.filesOpen.add(k);
		renderFiles();
	}

	function filesFilterInput(value) {
		const fv = state.folder;
		if (!fv) return;
		fv.filesQuery = value;
		const body = $('files-body');
		const host = $('files-section');
		if (!host) return;
		const tmp = document.createElement('div');
		tmp.innerHTML = filesSectionHtml(fv);
		const nb = tmp.querySelector('#files-body');
		if (body && nb) body.replaceWith(nb);
		const cnt = host.querySelector('.tl-bar > span');
		const ncnt = tmp.querySelector('.tl-bar > span');
		if (cnt && ncnt) cnt.textContent = ncnt.textContent;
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
					<span class="prior-meta">${esc(kindLabel)}, ${esc(signerLabel)}</span>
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
		const pinMark = s.pinned ? `<span class="snap-pin" title="Pinned milestone (protected from pruning)" aria-label="Pinned">★</span>` : '';
		const noteBadge = s.note ? `<span class="snap-note-badge" title="${esc(s.note)}">${esc(s.note)}</span>` : '';
		return `<li class="snap${animCls}"${animStyle} data-id="${esc(s.id)}" data-open="${open}">
			<span class="node node-${esc(st)}" aria-hidden="true">${st === 'confirmed' ? ICON.check : ''}</span>
			<button class="snap-head" type="button" data-action="toggle-snap" data-id="${esc(s.id)}" aria-expanded="${open}" aria-controls="panel-${esc(s.sequence)}">
				<span class="snap-time">${esc(fmtClock(s.taken_at))}</span>
				${pinMark}
				<span class="snap-summary">${esc(summarize(s))}${noteBadge}</span>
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
		return `${list}
			<div class="note-box">
				<input class="note-input" type="text" maxlength="240" id="note-input-${esc(s.sequence)}" value="${esc(s.note || '')}" placeholder="Add a milestone note (e.g. Submitted v2 draft)…" aria-label="Version note" />
				<button class="btn small" type="button" data-action="save-note" data-id="${esc(s.id)}" data-seq="${esc(s.sequence)}">Save note</button>
				<button class="btn ghost small" type="button" data-action="toggle-pin" data-id="${esc(s.id)}" aria-pressed="${Boolean(s.pinned)}">${s.pinned ? '★ Pinned' : '☆ Pin'}</button>
			</div>
			<p class="anchor-line">${anchorLine}</p>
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
				try {
					const snaps = await call('list_snapshots', { path: f.path });
					state.cards[f.path] = { ...(state.cards[f.path] || {}), snaps };
					for (const s of snaps) {
						if (s.proof?.state === 'confirmed' && s.proof.anchor_entry_id) {
							state.notifiedConfirmed.add(s.proof.anchor_entry_id);
						}
					}
				} catch { state.cards[f.path] = { ...(state.cards[f.path] || {}), snaps: null }; }
				try {
					const fsSet = await call('folder_settings', { path: f.path });
					infoOf(f.path).publish = fsSet.publish ?? null;
					infoOf(f.path).intervalHours = fsSet.proof_interval_hours ?? null;
				} catch { /* stays as it was */ }
			}));
			for (const f of list) {
				if (f.exists === false && !state.notifiedMissing.has(f.path)) {
					state.notifiedMissing.add(f.path);
					notifyCalm('Protected folder missing', `${f.name || baseName(f.path)} couldn’t be found at its usual path.`);
				}
			}
			syncNativeShell();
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
			tlFilter: 'all', tlQuery: '',
			files: null, filesOpen: new Set(), filesQuery: '',
			shownDays: DAYS_PER_PAGE, expanded: null, changes: {}, notice: null, renderedSig: null
		};
		render(true);
		refreshPriorProofs(path);
		loadFolderFiles(path);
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
			const newlyConfirmed = snaps.find((s) => s.proof?.state === 'confirmed' && s.proof.anchor_entry_id && !state.notifiedConfirmed.has(s.proof.anchor_entry_id));
			for (const s of snaps) {
				if (s.proof?.state === 'confirmed' && s.proof.anchor_entry_id) state.notifiedConfirmed.add(s.proof.anchor_entry_id);
			}
			if (newlyConfirmed) {
				notifyCalm('Confirmed on Bitcoin', `${baseName(path)} (version #${newlyConfirmed.sequence}) is now confirmed on Bitcoin block #${newlyConfirmed.proof.btc_block ?? ''}.`);
			}
			state.cards[path] = { ...(state.cards[path] || {}), snaps };
			const fv = state.folder;
			if (fv?.path === path) { fv.snaps = snaps; fv.status = 'ready'; fv.error = null; loadFolderFiles(path); }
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
			const info = infoOf(path);
			const before = (info.unreadable || []).join('\n');
			info.unreadable = res.unreadable || [];
			if (info.unreadable.join('\n') !== before && state.folder?.path === path) refreshHead();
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
				const due = Autosave.isDue(hoursFor(f.path), state.anchorLast[f.path] || 0, now);
				if (due && !retryBlocked) await proveFolder(f.path);
				else if (needsPublishing(f.path)) await publishFolder(f.path);
			}
		} finally {
			ticking = false;
		}
	}

	async function proveAllFolders() {
		if (offlineNow()) { toast('Cannot prove while offline.'); return; }
		const eligible = (state.folders || []).filter((f) => f.exists !== false && !proveNowOf(f.path).disabled);
		if (!eligible.length) { toast('All folders are already up to date.'); return; }
		toast(`Proving ${plural(eligible.length, 'folder')}…`);
		for (const f of eligible) {
			await proveFolder(f.path, { manual: false });
		}
		toast(`Finished proving ${plural(eligible.length, 'folder')}.`);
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
	function showModal(html, { wide = false, focus = true } = {}) {
		const m = modal();
		m.classList.toggle('modal-wide', Boolean(wide));
		m.innerHTML = html;
		if (!m.open) m.showModal();
		if (focus) (m.querySelector('[data-autofocus]') || m.querySelector('button, input, select'))?.focus();
	}
	function closeModal() {
		state.flow = null;
		state.busyModal = false;
		const m = modal();
		m.classList.remove('modal-wide');
		if (m.open) m.close();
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
		const exportActions = p.state !== 'saved'
			? `<div class="drawer-actions">
				<button class="btn" type="button" data-action="export-proof-bundle" data-id="${esc(s.id)}">Save proof file (.oake.zip)</button>
				<button class="btn ghost" type="button" data-action="export-proof-cert" data-id="${esc(s.id)}">Export certificate (HTML)</button>
			</div>`
			: '';
		$('drawer').innerHTML = `<div class="dlg">
			${Whimsy.treeRingSealSvg(p.state)}
			<button class="icon-btn close" type="button" data-action="close-drawer" aria-label="Close">${ICON.close}</button>
			<h2 id="drawer-title">Proof for the ${esc(fmtShort(s.taken_at))} version</h2>
			${chip(p.state)}
			<p class="proof-sentence">${esc(proofSentence(s))}</p>
			${explain}
			${exportActions}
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
				`<button class="btn" type="button" data-action="reveal-path" data-path="${esc(f.result.destination)}">${isMac ? 'Show in Finder' : 'Show folder'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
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
				`<button class="btn" type="button" data-action="reveal-path" data-path="${esc(f.result.path)}">${isMac ? 'Show in Finder' : 'Show file'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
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

	async function verifyPath(path, originalFilePath = null) {
		if (!isProofFile(path)) {
			return openReplay('file', path);
		}
		const f = {
			kind: 'verify',
			step: 'running',
			name: baseName(path),
			bundlePath: path,
			originalFilePath: originalFilePath || null,
			proof: true,
			onlyProblems: false
		};
		state.flow = f;
		showVerify();
		try {
			const args = { bundle_path: path };
			if (originalFilePath) args.original_file_path = originalFilePath;
			f.result = await call('verify_bundle', args);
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
			verified: f.originalFilePath
				? 'This file matches the proof, and its signature and timestamps are valid.'
				: 'This proof checks out: its signature and timestamps are valid.',
			incomplete: 'This proof is valid so far, but not every part of it could be checked.',
			failed: f.originalFilePath && r.original_file_match === false
				? 'This file does not match the proof.'
				: 'This proof doesn’t check out.'
		}[verdict];
		const cls = { verified: '', incomplete: 'mid', failed: 'bad' }[verdict];
		const tsaTokens = Array.isArray(r.tsa_tokens) ? r.tsa_tokens : [];
		const verifiedTsas = tsaTokens.filter((t) => t.openssl_verified === true && t.digest_matches);
		const isMyKey = Boolean(state.identity?.pubkey && r.user_pubkey && state.identity.pubkey === r.user_pubkey);
		const fileMatchBox = f.originalFilePath
			? `<div class="verify-file-box">
				<strong>Checked against file:</strong> ${esc(baseName(f.originalFilePath))}
				<div class="small muted">${r.original_file_match === true ? 'Exact cryptographic match.' : r.original_file_match === false ? 'Mismatch — the file differs from what this proof covers.' : 'File checked.'}</div>
				<div style="margin-top:8px"><button class="btn small" type="button" data-action="verify-pick-original">Check another file…</button></div>
			</div>`
			: (r.canonicalization !== 'manifest/v1'
				? `<div class="verify-file-box">
					<div class="small muted">Want to confirm this proof covers a specific file (such as a PDF, Word doc, or notebook)?</div>
					<div style="margin-top:8px"><button class="btn small" type="button" data-action="verify-pick-original">Check against a file…</button></div>
				</div>`
				: '');
		const detailRows = [];
		if (r.entry_id) detailRows.push(['Proof id', r.entry_id, r.entry_id]);
		if (r.artifact_hash) detailRows.push(['Fingerprint', r.artifact_hash, r.artifact_hash]);
		if (r.canonicalization) detailRows.push(['Format', r.canonicalization]);
		if (r.user_pubkey) detailRows.push(['Signing key', `${r.user_pubkey}${isMyKey ? ' (Your key)' : ''}`, r.user_pubkey]);
		if (r.stamp_binding || r.stamp) detailRows.push(['Timestamp binding', r.stamp_binding || r.stamp]);
		detailRows.push(['Timestamp services', `${verifiedTsas.length} of ${tsaTokens.length} verified`]);
		if (r.ots_present) detailRows.push(['Bitcoin anchor', 'Present in bundle (not verified offline)']);
		const detailsHtml = detailRows.length
			? `<details style="margin-top:12px"><summary>Technical details</summary>
				<dl class="facts">${detailRows.map(([k, v, copy]) => `<dt>${esc(k)}</dt><dd>${esc(v)}${copy ? `<button class="link" type="button" data-action="copy" data-text="${esc(copy)}">Copy</button>` : ''}</dd>`).join('')}</dl>
			</details>`
			: '';
		showModal(dlg(f.name,
			`<p class="verdict ${cls}" role="status">${esc(text)}</p>
			<ul class="vlist"><li>${verdict === 'failed' ? `<span class="vmark bad">${ICON.cross}</span>` : `<span class="vmark">${ICON.check}</span>`}
			<div class="grow">Proof${r.client_ts ? `, made ${esc(fmtShort(r.client_ts))}` : ''}</div>${verdict === 'verified' ? chip('timestamped') : ''}</li></ul>
			${fileMatchBox}
			${detailsHtml}`, close));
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
				compareSeq: null,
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
			const tip = `Version ${f.sequence}${f.taken_at ? ', ' + fmtShort(f.taken_at) : ''}, ${f.ok ? (fst === 'saved' ? 'Saved' : 'Proven') : 'Failed verification'}`;
			return `<button class="rp-tick ${cls} ${i === rp.index ? 'active' : ''}" type="button" data-action="replay-jump" data-idx="${esc(i)}" title="${esc(tip)}" aria-label="${esc(tip)}" ${i === rp.index ? 'aria-current="step"' : ''}></button>`;
		}).join('')}</div>`;
	}

	function replayFrameBarHtml(rp) {
		const frame = rp.frames[rp.index];
		const total = rp.frames.length;
		if (!frame) return `<p class="muted">No saved versions in this replay.</p>`;
		const pState = replayProofState(rp, frame);
		const compareOpts = rp.frames
			.filter((x) => x.sequence !== frame.sequence)
			.map((x) => `<option value="${esc(x.sequence)}" ${rp.compareSeq === x.sequence ? 'selected' : ''}>Version #${esc(x.sequence)}${x.taken_at ? ` (${esc(fmtShort(x.taken_at))})` : ''}</option>`)
			.join('');
		const compareHtml = total > 1
			? `<div class="rp-compare-bar"><label for="rp-compare">Compare against</label>
				<select class="inline-select" id="rp-compare">
					<option value="" ${rp.compareSeq == null ? 'selected' : ''}>Previous version</option>
					${compareOpts}
				</select>
			</div>`
			: '';
		return `<div class="rp-frame-info">
				<span class="rp-frame-num">Version #${esc(frame.sequence)} (${esc(rp.index + 1)} of ${esc(total)})</span>
				${frame.pinned ? `<span class="snap-pin" title="Pinned">★</span>` : ''}
				${frame.taken_at ? `<span class="rp-frame-time">${esc(fmtShort(frame.taken_at))}</span>` : ''}
				<span class="rp-frame-delta">${esc(summarizeFrame(frame))}, ${esc(bytesLabel(frame.total_bytes))}</span>
				${frame.note ? `<span class="snap-note-badge">${esc(frame.note)}</span>` : ''}
				${compareHtml}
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
			? (rp.index === 0 && frame.sequence === 1
				? 'Chain start'
				: frame.pruned_before > 0
					? `Chain intact (${plural(frame.pruned_before, 'pruned save')} bridged)`
					: rp.index > 0
						? `Linked to Version ${rp.frames[rp.index - 1].sequence}`
						: 'Chain intact')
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

	function replayStateCacheKey(rp, sequence) {
		return `${sequence}|${rp.compareSeq ?? 'prev'}`;
	}

	function replayFilesPaneHtml(rp) {
		const frame = rp.frames[rp.index];
		if (!frame) return '';
		const entry = rp.stateCache[replayStateCacheKey(rp, frame.sequence)];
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
		const cacheKey = `${frame.sequence}|${rp.compareSeq ?? 'prev'}:${rp.selectedFile}`;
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
				<div><strong>${d.hash_ok ? 'Recomputed SHA-256 matches manifest' : 'SHA-256 mismatch'}</strong> <span class="rp-hashcode">${esc(d.recomputed_sha256 || 'Missing')}</span>${d.recomputed_sha256 ? ` <button class="link" type="button" data-action="copy" data-text="${esc(d.recomputed_sha256)}">Copy</button>` : ''}
				${!d.hash_ok && d.recorded_sha256 ? `<div>Manifest recorded: <span class="rp-hashcode">${esc(d.recorded_sha256)}</span></div>` : ''}</div>
				<span>${esc(bytesLabel(d.size))}</span>
			</div>`;

		let body;
		if (d.is_binary) {
			body = d.image_data_url
				? `<div class="rp-empty-pane"><img class="rp-img-preview" src="${esc(d.image_data_url)}" alt="${esc(d.path)}" /><span class="small muted">Image file, ${esc(bytesLabel(d.size))}</span></div>`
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
				<div class="rp-inspector-actions">
					${d.status !== 'removed' && frame.ok ? `<button class="btn small" type="button" data-action="replay-restore-file" data-file="${esc(d.path)}">Restore this file…</button>` : ''}
					${!d.is_binary && d.status !== 'removed' ? `<div class="rp-tabs" role="tablist" aria-label="View mode">
						<button class="rp-tab" role="tab" type="button" data-action="replay-mode" data-mode="diff" aria-selected="${mode === 'diff'}">Changes</button>
						<button class="rp-tab" role="tab" type="button" data-action="replay-mode" data-mode="content" aria-selected="${mode === 'content'}">Full file</button>
					</div>` : ''}
				</div>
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
		const cacheKey = replayStateCacheKey(rp, sequence);
		const existing = rp.stateCache[cacheKey];
		if (!force && existing && existing.status === 'ready') {
			rp.selectedFile = pickBestFile(rp, existing.data.files || []);
			refreshReplaySections();
			if (rp.selectedFile) loadReplayFileDiff(sequence, rp.selectedFile);
			return;
		}
		rp.stateCache[cacheKey] = { status: 'loading' };
		refreshReplaySections();
		try {
			const args = { session_id: rp.sessionId, sequence };
			if (rp.compareSeq != null) args.compare_sequence = rp.compareSeq;
			const data = await call('replay_state', args);
			if (state.replay !== rp) return;
			rp.stateCache[cacheKey] = { status: 'ready', data };
			const idx = rp.frames.findIndex((f) => f.sequence === sequence);
			if (idx >= 0 && data.frame && rp.compareSeq == null) rp.frames[idx] = data.frame;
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
			rp.stateCache[cacheKey] = { status: 'error', error: err.message };
			refreshReplaySections();
		}
	}

	async function loadReplayFileDiff(sequence, filePath, { force = false } = {}) {
		const rp = state.replay;
		if (!rp || !filePath) return;
		const key = `${sequence}|${rp.compareSeq ?? 'prev'}:${filePath}`;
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
			const args = { session_id: rp.sessionId, sequence, file_path: filePath };
			if (rp.compareSeq != null) args.compare_sequence = rp.compareSeq;
			const data = await call('replay_file_diff', args);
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

	async function startReplayRestoreFile(filePath) {
		const rp = state.replay;
		if (!rp || !filePath) return;
		const frame = rp.frames[rp.index];
		if (!frame || !frame.ok) return;
		stopReplayPlay();
		const dest = await pickSavePath(`Save ${baseName(filePath)}`, baseName(filePath), []);
		if (!dest) return;
		try {
			const res = await call('replay_restore_file', {
				session_id: rp.sessionId,
				sequence: frame.sequence,
				file_path: filePath,
				destination_file: dest
			});
			showModal(dlg('File restored',
				`${Whimsy.doneMarkSvg()}<p><strong>${esc(baseName(filePath))}</strong> from version #${esc(frame.sequence)} was verified and saved.</p><div class="pathbox">${esc(res.destination)}</div>`,
				`<button class="btn" type="button" data-action="reveal-path" data-path="${esc(res.destination)}">${isMac ? 'Show in Finder' : 'Show file'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
			Whimsy.burstLeaves(modal(), { count: 6, acorns: 1 });
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	function selectReplayIndex(nextIdx, { keepPlaying = false } = {}) {
		const rp = state.replay;
		if (!rp || !rp.frames.length) return;
		if (!keepPlaying) stopReplayPlay();
		const clamped = Math.max(0, Math.min(rp.frames.length - 1, Number(nextIdx) || 0));
		rp.index = clamped;
		if (rp.compareSeq === rp.frames[clamped].sequence) rp.compareSeq = null;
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
		state.flow = { kind: 'missing', path: folder.path, name: folder.name || baseName(folder.path) };
		showModal(dlg('Can’t find this folder',
			`<p><strong>${esc(folder.name || baseName(folder.path))}</strong> isn’t at its usual place. If you moved or renamed it, locate it to keep all its versions and proofs connected.</p><div class="pathbox">${esc(folder.path)}</div>`,
			`<button class="btn" type="button" data-action="close-modal">Close</button><button class="btn danger" type="button" data-action="stop-run">Stop protecting</button><button class="btn primary" type="button" data-action="relink-pick" data-autofocus>Locate moved folder…</button>`));
	}

	async function relinkMissingFolder() {
		const f = state.flow;
		if (!f || f.kind !== 'missing') return;
		const nextPath = await pickFolder(`Locate moved folder “${f.name}”`);
		if (!nextPath) return;
		try {
			const res = await call('relink_workspace', { old_path: f.path, new_path: nextPath });
			closeModal();
			toast(`Relinked ${res.name || baseName(res.path)}. History and settings kept.`);
			await loadFolders();
			openFolder(res.path);
		} catch (err) {
			toast(err.message, 'error');
		}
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
					placeholder="Search folders and settings…"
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

	function settingsIconFor(section) {
		const map = {
			appearance: ICON.palette,
			schedule: ICON.clock,
			publishing: ICON.globe,
			background: ICON.bell,
			key: ICON.key,
			'key-handover': ICON.key,
			storage: ICON.disk,
			drive: ICON.disk,
			updates: ICON.update,
			shortcuts: ICON.keyboard
		};
		return map[section] || ICON.gear;
	}

	function renderSpotlightResults() {
		const sp = $('spotlight');
		const body = $('spotlight-body');
		const countEl = $('spotlight-count');
		const clearBtn = $('spotlight-clear');
		const input = $('spotlight-input');
		if (!sp?.open || !body) return;

		const query = state.spotlight.query;
		const trimmed = query.trim();
		if (clearBtn) clearBtn.hidden = !query.length;

		if (state.folders === null && !trimmed) {
			state.spotlight.results = [];
			body.innerHTML = `<div class="spotlight-empty" aria-busy="true"><p>Loading your folders…</p></div>`;
			if (countEl) countEl.textContent = '';
			if (input) input.removeAttribute('aria-activedescendant');
			return;
		}

		const folderList = state.folders || [];
		const folderMatches = Search.searchFolders(folderList, query, {
			getStatusText: (f) => {
				const st = statusOf(f.path);
				return [st.text, st.sub].filter(Boolean).join(' ');
			}
		});
		const allSettingMatches = Search.searchSettings(Search.SETTINGS_CATALOG, query);
		const settingMatches = trimmed
			? allSettingMatches.slice(0, 8)
			: allSettingMatches.filter((m) => ['appearance', 'schedule', 'tray', 'signing-key', 'storage', 'updates'].includes(m.item.id));

		const combined = [
			...folderMatches.map((m) => ({ kind: 'folder', ...m })),
			...settingMatches.map((m) => ({ kind: 'setting', ...m }))
		];
		state.spotlight.results = combined;
		if (state.spotlight.activeIndex >= combined.length) state.spotlight.activeIndex = 0;
		if (state.spotlight.activeIndex < 0) state.spotlight.activeIndex = 0;

		if (!combined.length) {
			body.innerHTML = `<div class="spotlight-empty">
				<strong>No folders or settings match “${esc(trimmed)}”</strong>
				<p>Try a folder name, a status like “Bitcoin” or “private”, or a setting like “theme”, “storage”, or “key”.</p>
				<button class="btn" type="button" data-action="spotlight-clear">Clear search</button>
			</div>`;
			if (countEl) countEl.textContent = '0 matches';
			if (input) input.removeAttribute('aria-activedescendant');
			return;
		}

		let runningIdx = 0;
		let html = '';

		if (folderMatches.length) {
			const fHead = trimmed
				? `Folders (${folderMatches.length})`
				: `Added folders (${folderList.length})`;
			const fRows = folderMatches.map((item) => {
				const idx = runningIdx++;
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
			html += `<div class="spotlight-section-head">${esc(fHead)}</div><ul class="spotlight-list">${fRows}</ul>`;
		} else if (!trimmed && folderList.length === 0) {
			html += `<div class="spotlight-section-head">Folders</div>
				<div class="spotlight-empty" style="padding:16px">
					<p style="margin:0 0 8px">No folders added yet.</p>
					<button class="btn small primary" type="button" data-action="spotlight-add">Add a folder</button>
				</div>`;
		}

		if (settingMatches.length) {
			const sHead = trimmed ? `Settings (${settingMatches.length})` : 'Settings';
			const sRows = settingMatches.map((m) => {
				const idx = runningIdx++;
				const active = idx === state.spotlight.activeIndex;
				const titleHtml = renderHighlight(m.item.title, m.titleRanges);
				const descHtml = renderHighlight(m.item.description, m.descRanges);
				return `<li><button class="spotlight-item spotlight-setting" id="sp-opt-${idx}" role="option" type="button"
					data-action="spotlight-pick" data-idx="${idx}" aria-selected="${active}">
					<span class="spotlight-settings-icon" aria-hidden="true">${settingsIconFor(m.item.section)}</span>
					<span class="spotlight-text">
						<span class="spotlight-name">${titleHtml}</span>
						<span class="spotlight-sub">${descHtml}</span>
					</span>
					<span class="spotlight-end">
						<span class="pill">${esc(m.item.sectionLabel)}</span>
						<kbd class="kbd spotlight-enter" aria-hidden="true">↵</kbd>
					</span>
				</button></li>`;
			}).join('');
			html += `<div class="spotlight-section-head">${esc(sHead)}</div><ul class="spotlight-list">${sRows}</ul>`;
		}

		body.innerHTML = `<div id="spotlight-list" role="listbox" aria-label="Folders and settings">${html}</div>`;
		if (countEl) {
			const parts = [];
			if (folderMatches.length) parts.push(plural(folderMatches.length, 'folder'));
			if (settingMatches.length) parts.push(plural(settingMatches.length, 'setting'));
			countEl.textContent = parts.join(', ');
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
		closeSpotlight();
		if (item.kind === 'setting') {
			if (item.item.section === 'key-handover') {
				openKeyHandoverModal({ fromSettings: true });
			} else {
				showSettings(item.item.section);
			}
			return;
		}
		const folder = item.folder;
		disposeReplaySession();
		if (folder.exists === false) {
			openMissingDialog(folder);
			return;
		}
		openFolder(folder.path);
	}

	// ----- Storage footprint & safe pruning ----------------------------------

	function storageBarHtml(info) {
		const total = Math.max(1, info.total_bytes || 0);
		const pct = (v) => Math.max(v > 0 ? 1.5 : 0, Math.round((v / total) * 1000) / 10);
		const segs = [
			['history', info.git_pack_bytes, `Packed history (${bytesLabel(info.git_pack_bytes)})`],
			['loose', info.git_loose_bytes, `Unpacked objects (${bytesLabel(info.git_loose_bytes)})`],
			['manifests', info.manifests_bytes + info.metadata_bytes, `Manifests & metadata (${bytesLabel(info.manifests_bytes + info.metadata_bytes)})`],
			['proofs', info.proofs_bytes, `Proof bundles (${bytesLabel(info.proofs_bytes)})`]
		];
		return `<div class="storage-bar" role="img" aria-label="Storage breakdown">${segs
			.filter(([, v]) => v > 0)
			.map(([cls, v, title]) => `<span class="storage-seg storage-seg-${cls}" style="width:${pct(v)}%" title="${esc(title)}"></span>`)
			.join('')}</div>
			<div class="storage-legend">${segs
				.map(([cls, , label]) => `<span class="storage-legend-item"><span class="storage-swatch storage-seg-${cls}"></span>${esc(label)}</span>`)
				.join('')}</div>`;
	}

	async function openStorageModal(path, { fromSettings = false } = {}) {
		const name = baseName(path);
		state.flow = { kind: 'storage', path, name, fromSettings, policy: 'keep_30_days', info: null, preview: null, loading: true, busy: false, result: null };
		showStorageModal();
		try {
			const [info, preview] = await Promise.all([
				call('folder_storage_info', { path }),
				call('preview_prune_storage', { path, policy: 'keep_30_days' })
			]);
			if (state.flow?.kind !== 'storage' || state.flow.path !== path) return;
			state.flow.info = info;
			state.flow.preview = preview;
			state.flow.loading = false;
			showStorageModal();
		} catch (err) {
			if (state.flow?.kind !== 'storage') return;
			state.flow.loading = false;
			state.flow.error = err.message;
			showStorageModal();
		}
	}

	async function updateStoragePolicy(policy) {
		const f = state.flow;
		if (!f || f.kind !== 'storage' || f.busy) return;
		f.policy = policy;
		f.preview = null;
		showStorageModal();
		try {
			const preview = await call('preview_prune_storage', { path: f.path, policy });
			if (state.flow === f && f.policy === policy) {
				f.preview = preview;
				showStorageModal();
			}
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	async function runStorageAction(policy) {
		const f = state.flow;
		if (!f || f.kind !== 'storage' || f.busy) return;
		f.busy = true;
		state.busyModal = true;
		showStorageModal();
		try {
			const res = policy === 'compact_only'
				? await call('compact_folder_storage', { path: f.path })
				: await call('prune_folder_storage', { path: f.path, policy });
			const [info, preview] = await Promise.all([
				call('folder_storage_info', { path: f.path }),
				call('preview_prune_storage', { path: f.path, policy: f.policy })
			]);
			f.busy = false;
			state.busyModal = false;
			f.result = res;
			f.info = info;
			f.preview = preview;
			if (state.folder?.path === f.path) await refreshSnaps(f.path);
			showStorageModal();
			Whimsy.burstLeaves(modal(), { count: 7, acorns: 1 });
		} catch (err) {
			f.busy = false;
			state.busyModal = false;
			toast(err.message, 'error');
			showStorageModal();
		}
	}

	function showStorageModal() {
		const f = state.flow;
		if (!f || f.kind !== 'storage') return;
		const wide = Boolean(f.fromSettings);
		const backBtn = f.fromSettings
			? `<button class="settings-back" type="button" data-action="settings-section" data-section="storage">${ICON.back}Back to Storage</button>`
			: '';
		if (f.loading) {
			return showModal(`<div class="dlg">${backBtn}<h2 id="modal-title">Storage for ${esc(f.name)}</h2>
				<div class="progress" role="progressbar" aria-label="Measuring storage"><span></span></div><p>Measuring snapshots, packfiles, manifests, and proof bundles…</p>
				<div class="dlg-foot"><button class="btn" type="button" data-action="close-modal">Close</button></div></div>`, { wide });
		}
		if (f.error) {
			return showModal(`<div class="dlg">${backBtn}<h2 id="modal-title">Storage for ${esc(f.name)}</h2>
				<p role="alert">${esc(f.error)}</p>
				<div class="dlg-foot"><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Close</button></div></div>`, { wide });
		}
		if (f.busy) {
			return showModal(dlg('Compacting & verifying…',
				`<div class="progress" role="progressbar" aria-label="Compacting"><span></span></div>
				<p>Repacking history into a delta-compressed packfile and rehashing every kept version against its manifest before swapping.</p>`,
				''), { wide });
		}
		const info = f.info;
		const pv = f.preview;
		const resultNotice = f.result
			? `<div class="notice"><div class="grow"><strong>Done &amp; verified.</strong> Reclaimed <strong>${esc(bytesLabel(f.result.bytes_reclaimed))}</strong> (${esc(bytesLabel(f.result.bytes_before))} → ${esc(bytesLabel(f.result.bytes_after))}). Kept ${esc(plural(f.result.kept_snapshots, 'version'))} (${esc(f.result.proven_kept)} proven, ${esc(f.result.pinned_kept)} pinned)${f.result.pruned_snapshots ? `, safely pruned ${esc(f.result.pruned_snapshots)} unproven saves` : ''}.</div></div>`
			: '';
		const policies = [
			['keep_30_days', 'Keep last 30 days + all proven & pinned', info.prunable_keep_30_days],
			['keep_7_days', 'Keep last 7 days + all proven & pinned', info.prunable_keep_7_days],
			['proven_only', 'Keep proven, pinned & latest only', info.prunable_proven_only]
		];
		const previewHtml = pv
			? (() => {
				const maxB = Math.max(1, pv.current_bytes || 1);
				const afterPct = Math.max(2, Math.min(100, Math.round(((pv.estimated_after_bytes || 0) / maxB) * 1000) / 10));
				return `<div class="prune-preview">
					<strong>Dry-run preview</strong>
					<div class="storage-reclaim-viz" role="img" aria-label="Estimated size before and after pruning">
						<div class="storage-reclaim-row"><span>Now</span><div class="storage-reclaim-track"><div class="storage-reclaim-fill-before" style="width:100%"></div></div><span style="text-align:right;font-family:var(--mono)">${esc(bytesLabel(pv.current_bytes))}</span></div>
						<div class="storage-reclaim-row"><span>After</span><div class="storage-reclaim-track"><div class="storage-reclaim-fill-after" style="width:${afterPct}%"></div></div><span style="text-align:right;font-family:var(--mono)">${esc(bytesLabel(pv.estimated_after_bytes))}</span></div>
					</div>
					<div class="prune-preview-grid">
						<div>Versions kept: <strong>${esc(pv.kept_snapshots)}</strong></div>
						<div>Unproven saves pruned: <strong>${esc(pv.pruned_snapshots)}</strong></div>
						<div>Proven protected: <strong>${esc(pv.proven_kept)}</strong></div>
						<div>Pinned/noted protected: <strong>${esc(pv.pinned_kept)}</strong></div>
						<div>Hash-chain bridges kept: <strong>${esc(pv.bridge_manifests_preserved)}</strong></div>
						<div>Est. space reclaimed: <strong>~${esc(bytesLabel(pv.estimated_reclaim_bytes))}</strong></div>
					</div>
				</div>`;
			})()
			: `<p class="small muted">Calculating preview…</p>`;
		const canPrune = Boolean(pv && (pv.pruned_snapshots > 0 || pv.can_compact_loose));
		const innerBody = `${backBtn}<h2 id="modal-title">Storage &amp; safe pruning — ${esc(f.name)}</h2>
			${resultNotice}
			<div class="storage-hero">
				<div><div class="small muted">Total footprint</div><div class="storage-total">${esc(bytesLabel(info.total_bytes))}</div></div>
				<div class="small muted">${esc(plural(info.snapshot_count, 'version'))}${info.bridge_manifest_count ? `, ${esc(plural(info.bridge_manifest_count, 'bridge manifest'))}` : ''}</div>
			</div>
			${storageBarHtml(info)}
			<div class="storage-stats">
				<div class="storage-stat"><strong>${esc(info.proven_count)}</strong><span>Proven (kept)</span></div>
				<div class="storage-stat"><strong>${esc(info.pinned_count)}</strong><span>Pinned / noted</span></div>
				<div class="storage-stat"><strong>${esc(info.unproven_count)}</strong><span>Unproven saves</span></div>
				<div class="storage-stat"><strong>${esc(info.git_loose_objects)}</strong><span>Loose objects</span></div>
			</div>
			<div class="prune-guarantee">
				<strong>Cryptographic safety guarantee:</strong> Every proven version, pinned or noted milestone, the latest version, and all <code>.oake.zip</code> proof files are never deleted. Tiny hash-chain bridges stay on disk so replays verify end-to-end, and every kept version is rehashed before swapping.
			</div>
			<div class="prune-card">
				<h3>1. Lossless compaction</h3>
				<p class="small muted" style="margin:0 0 10px">Pack ${esc(info.git_loose_objects)} loose objects (${esc(bytesLabel(info.git_loose_bytes))}) into a delta-compressed packfile without removing any version.</p>
				<button class="btn" type="button" data-action="storage-compact" ${info.git_loose_objects === 0 ? 'disabled' : ''}>Compact losslessly${info.estimated_compact_reclaim_bytes > 0 ? ` (~${esc(bytesLabel(info.estimated_compact_reclaim_bytes))})` : ''}</button>
			</div>
			<div class="prune-card">
				<h3>2. Safely prune old unproven saves</h3>
				<fieldset style="margin:6px 0 0"><legend class="small muted">Retention policy</legend>
					${policies.map(([val, label, count]) => `<label class="opt"><input type="radio" name="prune-policy" value="${esc(val)}" ${f.policy === val ? 'checked' : ''}> <span>${esc(label)} <span class="small muted">(${esc(count)} prunable)</span></span></label>`).join('')}
				</fieldset>
				${previewHtml}
				<div style="margin-top:10px">
					<button class="btn primary" type="button" data-action="storage-prune" ${canPrune ? '' : 'disabled'}>Compact &amp; safely prune</button>
				</div>
			</div>`;
		if (f.fromSettings) {
			showModal(settingsShellHtml('storage', '', innerBody, `<button class="btn ghost" type="button" data-action="settings-section" data-section="storage">Back to Storage</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`), { wide: true });
		} else {
			showModal(`<div class="dlg">${innerBody}<div class="dlg-foot"><button class="btn" type="button" data-action="close-modal" data-autofocus>Done</button></div></div>`, { wide: false });
		}
	}

	// ----- Per-folder proof schedule -----------------------------------------

	function openIntervalModal() {
		const fv = state.folder;
		if (!fv) return;
		const current = infoOf(fv.path).intervalHours;
		const opts = [
			['default', `Use global setting (${intervalLabel(state.hours)})`],
			['1', 'Every hour'],
			['6', 'Every 6 hours'],
			['12', 'Every 12 hours'],
			['24', 'Every day'],
			['0', 'Manual only (never automatic)']
		];
		const sel = current == null ? 'default' : String(current);
		state.flow = { kind: 'interval', path: fv.path };
		showModal(dlg(`Proof schedule for ${fv.name}`,
			`<p>Choose how often OAKe proves new versions of this folder.</p>
			<fieldset><legend>Schedule</legend>
				${opts.map(([val, label]) => `<label class="opt"><input type="radio" name="folder-interval" value="${esc(val)}" ${sel === val ? 'checked' : ''}> ${esc(label)}</label>`).join('')}
			</fieldset>`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="interval-save" data-autofocus>Save schedule</button>`));
	}

	async function saveFolderInterval() {
		const f = state.flow;
		if (!f || f.kind !== 'interval') return;
		const checked = modal().querySelector('input[name="folder-interval"]:checked')?.value;
		const hours = !checked || checked === 'default' ? null : Number(checked);
		try {
			const res = await call('set_folder_interval', { path: f.path, hours });
			infoOf(f.path).intervalHours = res.proof_interval_hours ?? null;
			closeModal();
			if (state.view === 'folder' && state.folder?.path === f.path) renderFolder();
			toast(hours == null ? 'Folder uses the global proof schedule.' : `Proof schedule set to ${intervalLabel(hours).toLowerCase()}.`);
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	// ----- Excluded files (.oakeignore) --------------------------------------

	async function openIgnoreModal() {
		const fv = state.folder;
		if (!fv) return;
		state.flow = { kind: 'ignore', path: fv.path, name: fv.name };
		showModal(dlg(`Excluded files — ${fv.name}`, `<div class="progress" role="progressbar"><span></span></div><p>Reading ignore rules…</p>`, ''));
		try {
			const info = await call('get_folder_ignore_rules', { path: fv.path });
			if (state.flow?.kind !== 'ignore') return;
			state.flow.info = info;
			showIgnoreModal(info);
		} catch (err) {
			closeModal();
			toast(err.message, 'error');
		}
	}

	function showIgnoreModal(info) {
		const f = state.flow;
		if (!f || f.kind !== 'ignore') return;
		const samplesHtml = info.sample_ignored_paths?.length
			? `<details style="margin-top:10px"><summary>Currently excluded (${esc(info.ignored_count)} items skipped, ${esc(info.tracked_count)} tracked)</summary>
				<ul class="ignore-samples">${info.sample_ignored_paths.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
			</details>`
			: `<p class="small muted">Currently tracking ${esc(plural(info.tracked_count, 'file'))} (${esc(info.ignored_count)} excluded).</p>`;
		showModal(dlg(`Excluded files — ${f.name}`,
			`<p class="small muted">Add one pattern per line in <code>.oakeignore</code> to skip large datasets, scratch folders, or temporary files. Prefix a pattern with <code>!</code> to force-include a file.</p>
			<label class="opt"><input type="checkbox" id="ignore-gitignore" ${info.respect_gitignore ? 'checked' : ''}> <span>Respect this folder’s <code>.gitignore</code> rules${info.has_gitignore ? '' : ' (no .gitignore present yet)'}</span></label>
			<div class="field" style="margin-top:10px">
				<label for="ignore-text">Custom rules (<code>.oakeignore</code>)</label>
				<textarea class="ignore-editor" id="ignore-text" spellcheck="false" placeholder="# Examples:\nraw-data/\n*.parquet\n!important.csv">${esc(info.oakeignore_content || '')}</textarea>
			</div>
			<details><summary>Built-in defaults always skipped (unless negated with !)</summary>
				<div class="ignore-pills">${[...(info.default_ignored_dirs || []).map((d) => `${d}/`), ...(info.default_ignored_files || [])].map((x) => `<span class="ignore-pill">${esc(x)}</span>`).join('')}</div>
			</details>
			${samplesHtml}`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="ignore-save" data-autofocus>Save rules</button>`));
	}

	async function saveIgnoreRules() {
		const f = state.flow;
		if (!f || f.kind !== 'ignore') return;
		const content = $('ignore-text')?.value ?? '';
		const respect = Boolean($('ignore-gitignore')?.checked);
		try {
			const updated = await call('save_folder_ignore_rules', { path: f.path, oakeignore_content: content, respect_gitignore: respect });
			closeModal();
			toast(`Saved excluded file rules (${updated.tracked_count} tracked, ${updated.ignored_count} skipped).`);
			saveQuiet(f.path);
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	// ----- Version notes, pins & proof exports -------------------------------

	async function saveSnapshotNote(id, seq) {
		if (!state.folder) return;
		const input = $(`note-input-${seq}`);
		const note = input ? input.value : '';
		try {
			const updated = await call('set_snapshot_meta', { path: state.folder.path, snapshot_id: id, note });
			const idx = state.folder.snaps.findIndex((x) => x.id === id);
			if (idx >= 0) state.folder.snaps[idx] = updated;
			renderTimeline(true);
			toast(updated.note ? 'Note saved (version protected from pruning).' : 'Note cleared.');
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	async function toggleSnapshotPin(id) {
		if (!state.folder) return;
		const cur = state.folder.snaps.find((x) => x.id === id);
		if (!cur) return;
		try {
			const updated = await call('set_snapshot_meta', { path: state.folder.path, snapshot_id: id, pinned: !cur.pinned });
			const idx = state.folder.snaps.findIndex((x) => x.id === id);
			if (idx >= 0) state.folder.snaps[idx] = updated;
			renderTimeline(true);
			toast(updated.pinned ? 'Version pinned (protected from pruning).' : 'Version unpinned.');
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	async function exportProofBundle(id) {
		const fv = state.folder;
		const s = fv?.snaps?.find((x) => x.id === id);
		if (!s) return;
		const entryId = s.proof?.anchor_entry_id || `version-${s.sequence}`;
		const dest = await pickSavePath('Save proof file', `${safeName(fv.name)}-${safeName(entryId)}.oake.zip`, [{ name: 'OAKe proof bundle', extensions: ['zip'] }]);
		if (!dest) return;
		try {
			const saved = await call('export_proof_bundle', { path: fv.path, snapshot_id: id, destination_file: dest });
			if ($('drawer').open) $('drawer').close();
			showModal(dlg('Proof file saved',
				`${Whimsy.doneMarkSvg()}<p>Saved the standalone <code>.oake.zip</code> proof file. It contains only fingerprints and timestamps—never your source files.</p><div class="pathbox">${esc(saved)}</div>`,
				`<button class="btn" type="button" data-action="reveal-path" data-path="${esc(saved)}">${isMac ? 'Show in Finder' : 'Show file'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	async function exportProofCertificate(id) {
		const fv = state.folder;
		const s = fv?.snaps?.find((x) => x.id === id);
		if (!s) return;
		const dest = await pickSavePath('Save provenance certificate', `${safeName(fv.name)}-v${s.sequence}-certificate.html`, [{ name: 'HTML certificate', extensions: ['html'] }]);
		if (!dest) return;
		try {
			const saved = await call('export_proof_certificate', { path: fv.path, snapshot_id: id, destination_file: dest });
			if ($('drawer').open) $('drawer').close();
			showModal(dlg('Provenance certificate saved',
				`${Whimsy.doneMarkSvg()}<p>Saved a printable HTML Provenance Certificate. Open it in any browser to view or print to PDF.</p><div class="pathbox">${esc(saved)}</div>`,
				`<button class="btn" type="button" data-action="reveal-path" data-path="${esc(saved)}">${isMac ? 'Show in Finder' : 'Show file'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	// ----- Key backup & guided key handover ----------------------------------

	async function runKeyBackup() {
		const dest = await pickSavePath('Back up your signing key', 'oake-id_ed25519-backup.json', [{ name: 'JSON key file', extensions: ['json'] }]);
		if (!dest) return;
		try {
			const saved = await call('export_key_backup', { destination_file: dest });
			const body = `<button class="settings-back" type="button" data-action="settings-section" data-section="key">${ICON.back}Back to Signing Key</button>
				<h2 id="modal-title">Signing key backed up</h2>
				${Whimsy.doneMarkSvg()}<p>Saved a private copy of your Ed25519 signing key with owner-only permissions. Store it somewhere safe and never share it publicly.</p><div class="pathbox">${esc(saved)}</div>`;
			const foot = `<button class="btn" type="button" data-action="reveal-path" data-path="${esc(saved)}">${isMac ? 'Show in Finder' : 'Show file'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`;
			showModal(settingsShellHtml('key', '', body, foot), { wide: true });
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	function openKeyHandoverModal({ fromSettings = true } = {}) {
		state.flow = { kind: 'handover', fromSettings, dir: null, createIfMissing: true, publish: false };
		showKeyHandoverModal();
	}

	function showKeyHandoverModal() {
		const f = state.flow;
		if (!f || f.kind !== 'handover') return;
		const backBtn = f.fromSettings
			? `<button class="settings-back" type="button" data-action="settings-section" data-section="key">${ICON.back}Back to Signing Key</button>`
			: '';
		const body = `${backBtn}<div class="settings-subhead"><h2 id="modal-title">Hand over to a new signing key</h2>
			<p>Moving to a new computer or rotating your key? Both keys sign a timestamped handover (<code>OAKe-succession/v1</code>).</p></div>
			<div class="field">
				<span>Folder for the new key</span>
				${f.dir ? `<div class="pathbox">${esc(f.dir)}</div>` : ''}
				<div><button class="btn" type="button" data-action="handover-pick">${f.dir ? 'Choose another folder…' : 'Choose folder…'}</button></div>
			</div>
			<label class="opt"><input type="checkbox" id="handover-create" ${f.createIfMissing ? 'checked' : ''}> Create a fresh key in that folder if none exists yet</label>
			<label class="opt"><input type="checkbox" id="handover-publish" ${f.publish ? 'checked' : ''}> Publish handover record to the public ledger</label>`;
		const foot = `<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="handover-run" ${f.dir ? '' : 'disabled'}>Create signed handover</button>`;
		if (f.fromSettings) {
			showModal(settingsShellHtml('key', '', body, foot), { wide: true });
		} else {
			showModal(`<div class="dlg">${body}<div class="dlg-foot">${foot}</div></div>`, { wide: false });
		}
	}

	async function runKeyHandover() {
		const f = state.flow;
		if (!f || f.kind !== 'handover' || !f.dir) return;
		const wide = Boolean(f.fromSettings);
		const backBtn = f.fromSettings
			? `<button class="settings-back" type="button" data-action="settings-section" data-section="key">${ICON.back}Back to Signing Key</button>`
			: '';
		const createIfMissing = Boolean($('handover-create')?.checked);
		const publish = Boolean($('handover-publish')?.checked);
		state.busyModal = true;
		showModal(dlg('Creating key handover…', `<div class="progress" role="progressbar"><span></span></div><p>Signing with both keys and requesting timestamps…</p>`, ''), { wide });
		try {
			const res = await call('rotate_key_desktop', {
				successor_dir: f.dir,
				create_if_missing: createIfMissing,
				offline: offlineNow(),
				publish: publish && !offlineNow()
			});
			state.busyModal = false;
			showModal(`<div class="dlg">${backBtn}<h2 id="modal-title">Key handover created</h2>
				${Whimsy.doneMarkSvg()}<p>Both keys signed the handover${res.tsa_count ? ` and ${plural(res.tsa_count, 'timestamp service')} stamped it` : ''}.</p>
				<dl class="facts">
					<dt>From key</dt><dd>${esc(res.from_pubkey)}</dd>
					<dt>To key</dt><dd>${esc(res.to_pubkey)}</dd>
					<dt>Handover bundle</dt><dd>${esc(res.bundle_path)}</dd>
				</dl>
				<div class="dlg-foot"><button class="btn" type="button" data-action="reveal-path" data-path="${esc(res.bundle_path)}">${isMac ? 'Show in Finder' : 'Show file'}</button><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button></div></div>`, { wide });
		} catch (err) {
			state.busyModal = false;
			showModal(`<div class="dlg">${backBtn}<h2 id="modal-title">Couldn’t create key handover</h2><p role="alert">${esc(err.message)}</p>
				<div class="dlg-foot"><button class="btn primary" type="button" data-action="close-modal" data-autofocus>Close</button></div></div>`, { wide });
		}
	}

	function shortcutsGridHtml() {
		const mod = isMac ? '⌘' : 'Ctrl';
		const backKey = isMac ? '⌘ [' : 'Alt ←';
		return `<div class="kbd-grid">
			<kbd class="kbd">${esc(mod)} K</kbd><span>Search folders and settings</span>
			<kbd class="kbd">/</kbd><span>Quick search folders and settings</span>
			<kbd class="kbd">${esc(mod)} ,</kbd><span>Open Settings</span>
			<kbd class="kbd">${esc(backKey)}</kbd><span>Go back from folder, replay, or settings submenu</span>
			<kbd class="kbd">Space</kbd><span>Play / pause in Replay</span>
			<kbd class="kbd">← / →</kbd><span>Previous / next version in Replay</span>
			<kbd class="kbd">Home / End</kbd><span>First / last version in Replay</span>
			<kbd class="kbd">?</kbd><span>Show keyboard shortcuts</span>
		</div>`;
	}

	function showShortcutsModal() {
		showSettings('shortcuts');
	}

	// ----- Settings (wide menu with live search & submenus with back button) --

	function settingsCategories() {
		const themeMeta = Themes.themeById(Themes.getResolvedTheme());
		const themePref = Themes.getPreference();
		const themeSummary = `${themePref === 'system' ? `System (${themeMeta.name})` : themeMeta.name}, animations ${Whimsy.isEnabled() ? 'on' : 'off'}`;
		const scheduleSummary = `${intervalLabel(state.hours)}${state.offline ? ', offline mode on' : ''}`;
		const publishSummary = state.publishDefault ? 'Publish new folders by default' : 'Keep new folders private by default';
		const bgParts = [];
		bgParts.push(state.desktopPrefs.keep_in_tray ? (isMac ? 'Menu bar on' : 'Tray on') : 'Close quits');
		if (state.autostart) bgParts.push('Starts at sign-in');
		bgParts.push(state.desktopPrefs.notifications_enabled ? 'Notifications on' : 'Notifications off');
		const keySummary = state.identity?.short_fingerprint
			? `Key ${state.identity.short_fingerprint}, backup & handover`
			: 'Public key fingerprint, backup & handover';
		const storageSummary = state.storageOverview
			? `${bytesLabel(state.storageOverview.total_bytes)} across ${plural((state.storageOverview.folders || []).length, 'folder')}`
			: 'Disk usage, lossless compaction & safe pruning';
		return [
			{ id: 'appearance', title: 'Appearance & Animations', sub: themeSummary },
			{ id: 'schedule', title: 'Proof Schedule & Offline', sub: scheduleSummary },
			{ id: 'publishing', title: 'Publishing', sub: publishSummary },
			{ id: 'background', title: 'Background & Notifications', sub: bgParts.join(', ') },
			{ id: 'key', title: 'Signing Key & Handover', sub: keySummary },
			{ id: 'storage', title: 'Storage & Safe Pruning', sub: storageSummary },
			{ id: 'drive', title: 'Google Drive', sub: driveSummary() },
			{ id: 'updates', title: 'Updates', sub: 'Check for and install signed releases' },
			{ id: 'shortcuts', title: 'Keyboard Shortcuts', sub: 'Navigation and Replay hotkeys' }
		];
	}

	function settingsHomeBodyHtml(query) {
		const trimmed = String(query || '').trim();
		if (trimmed) {
			const matches = Search.searchSettings(Search.SETTINGS_CATALOG, trimmed);
			if (!matches.length) {
				return `<div class="settings-empty">
					<strong>No settings match “${esc(trimmed)}”</strong>
					<p>Try searching for “theme”, “schedule”, “offline”, “tray”, “key”, “storage”, “prune”, or “updates”.</p>
					<button class="btn small" type="button" data-action="settings-search-clear">Clear search</button>
				</div>`;
			}
			return `<ul class="settings-results" role="list">${matches.map((m) => `<li>
				<button class="settings-result-btn" type="button" data-action="settings-section" data-section="${esc(m.item.section)}">
					<span class="settings-cat-icon" aria-hidden="true">${settingsIconFor(m.item.section)}</span>
					<span class="settings-result-main">
						<span class="settings-result-title">${renderHighlight(m.item.title, m.titleRanges)}</span>
						<span class="settings-result-desc">${renderHighlight(m.item.description, m.descRanges)}</span>
					</span>
					<span class="pill">${esc(m.item.sectionLabel)}</span>
					<span class="settings-cat-chev" aria-hidden="true">${ICON.chevron}</span>
				</button>
			</li>`).join('')}</ul>`;
		}
		const cats = settingsCategories();
		return `<div class="settings-nav-grid" role="list">${cats.map((c) => `
			<button class="settings-cat" type="button" data-action="settings-section" data-section="${esc(c.id)}">
				<span class="settings-cat-icon" aria-hidden="true">${settingsIconFor(c.id)}</span>
				<span class="settings-cat-text">
					<span class="settings-cat-title">${esc(c.title)}</span>
					<span class="settings-cat-sub">${esc(c.sub)}</span>
				</span>
				<span class="settings-cat-chev" aria-hidden="true">${ICON.chevron}</span>
			</button>`).join('')}</div>`;
	}

	function settingsSubmenuContent(section) {
		const labels = { 1: 'Every hour', 6: 'Every 6 hours', 12: 'Every 12 hours', 24: 'Every day', 0: 'Off' };
		const order = [1, 6, 12, 24, 0];
		switch (section) {
			case 'appearance':
				return {
					title: 'Appearance & Animations',
					subtitle: 'Choose a color palette and control motion effects.',
					body: `${themeSettingsSectionHtml()}
						<fieldset><legend>Animations</legend>
							<label class="opt"><input type="checkbox" id="set-whimsy" ${Whimsy.isEnabled() ? 'checked' : ''}> <span>Oak animations<br><span class="small muted">Swaying oaks, drifting autumn leaves, and motion cues.</span></span></label>
						</fieldset>`
				};
			case 'schedule':
				return {
					title: 'Proof Schedule & Offline',
					subtitle: 'Control how often OAKe proves new versions and whether it connects online.',
					body: `<fieldset><legend>How often to prove new versions</legend>${order.map((h) => `<label class="opt"><input type="radio" name="hours" value="${h}" ${state.hours === h ? 'checked' : ''}> ${labels[h]}</label>`).join('')}</fieldset>
						<p class="small muted">A version is proven to exist by the time of the next proof, so more frequent proofs are more precise. You can also override the schedule per folder from its menu.</p>
						<fieldset><legend>Network</legend>
							<label class="opt"><input type="checkbox" id="set-offline" ${state.offline ? 'checked' : ''}> <span>Offline mode<br><span class="small muted">Never connect to the internet. Versions are still saved and proven later.</span></span></label>
						</fieldset>`
				};
			case 'publishing':
				return {
					title: 'Publishing',
					subtitle: 'Choose the default public-record behavior for newly protected folders.',
					body: `<fieldset><legend>Default for new folders</legend>
							<label class="opt"><input type="checkbox" id="set-publish-default" ${state.publishDefault ? 'checked' : ''}> <span>Publish proofs of new folders by default<br><span class="small muted">You can still choose for each folder when you add it.</span></span></label>
						</fieldset>
						<p class="small muted">${esc(PUBLIC_SENTENCE)}</p>`
				};
			case 'background':
				return {
					title: 'Background & Notifications',
					subtitle: 'Keep OAKe watching folders quietly even when the main window is closed.',
					body: `<fieldset><legend>Background protection</legend>
							<label class="opt"><input type="checkbox" id="set-keep-tray" ${state.desktopPrefs.keep_in_tray ? 'checked' : ''}> <span>Keep protecting in the ${isMac ? 'menu bar' : 'system tray'} when the window is closed<br><span class="small muted">OAKe stays running quietly in the background to watch folders and prove on schedule.</span></span></label>
							<label class="opt"><input type="checkbox" id="set-autostart" ${state.autostart ? 'checked' : ''}> <span>Start OAKe when I sign in<br><span class="small muted">Launches quietly in the background after you log in.</span></span></label>
						</fieldset>
						<fieldset><legend>Notifications</legend>
							<label class="opt"><input type="checkbox" id="set-notifications" ${state.desktopPrefs.notifications_enabled ? 'checked' : ''}> <span>Calm desktop notifications<br><span class="small muted">Only for key events like Bitcoin confirmations, missing folders, or repeated timestamp errors.</span></span></label>
						</fieldset>`
				};
			case 'key':
				return {
					title: 'Signing Key & Handover',
					subtitle: 'Manage your local Ed25519 signing identity, private backups, and key handover.',
					body: `<div id="settings-identity"><p class="small muted">Loading signing key…</p></div>`
				};
			case 'storage':
				return {
					title: 'Storage & Safe Pruning',
					subtitle: 'Inspect disk usage across protected folders, compact history, or safely prune unproven saves.',
					body: `<div id="settings-storage"><p class="small muted">Measuring local history size…</p></div>`
				};
			case 'drive':
				return {
					title: 'Google Drive',
					subtitle: 'Add folders from Drive, or upload OAKe folders and their proofs to it.',
					body: `<div id="settings-drive"><p class="small muted">Checking Google Drive…</p></div>`
				};
			case 'updates':
				return {
					title: 'Updates',
					subtitle: 'Checking contacts GitHub. Nothing is checked or installed unless you ask.',
					body: `<fieldset><legend>Application updates</legend>
							<p id="update-status" role="status">Not checked yet.</p>
							<pre class="update-notes small" id="update-notes" hidden></pre>
							<div><button class="btn" type="button" id="btn-check-update" data-action="check-update">Check for updates</button>
							<button class="btn primary" type="button" id="btn-install-update" data-action="install-update" hidden>Install and restart</button></div>
						</fieldset>`
				};
			case 'shortcuts':
				return {
					title: 'Keyboard Shortcuts',
					subtitle: 'Quick navigation across folders, Replay, and Settings.',
					body: shortcutsGridHtml()
				};
			default:
				return null;
		}
	}

	function renderSettingsIdentity(id) {
		const host = $('settings-identity');
		if (!host) return;
		host.innerHTML = `<div class="key-card">
			<div class="small muted">Public key fingerprint (${esc(id.short_fingerprint)})</div>
			<div class="key-fp">${esc(id.pubkey)}</div>
			<div class="small muted" style="margin-top:4px">Stored at ${esc(id.key_path)}</div>
			<div class="key-actions">
				<button class="btn small" type="button" data-action="copy" data-text="${esc(id.pubkey)}">Copy public key</button>
				<button class="btn small" type="button" data-action="key-backup">Back up key…</button>
				<button class="btn ghost small" type="button" data-action="key-handover">Hand over to new key…</button>
				<button class="btn ghost small" type="button" data-action="reveal-path" data-path="${esc(id.key_path)}">${isMac ? 'Show in Finder' : 'Show key file'}</button>
			</div>
		</div>`;
	}

	function storageDonutSvg(segments, totalBytes) {
		const r = 56;
		const c = 2 * Math.PI * r;
		const total = Math.max(1, totalBytes || 0);
		let offset = 0;
		const arcs = segments
			.filter((s) => s.bytes > 0)
			.map((s) => {
				const frac = s.bytes / total;
				const len = Math.max(2, frac * c);
				const dash = `${len.toFixed(2)} ${(c - len).toFixed(2)}`;
				const el = `<circle class="storage-donut-seg" cx="74" cy="74" r="${r}" stroke="${s.color}" stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(2)}"><title>${esc(s.label)}: ${esc(bytesLabel(s.bytes))} (${Math.round(frac * 100)}%)</title></circle>`;
				offset += len;
				return el;
			})
			.join('');
		return `<div class="storage-donut-wrap" role="img" aria-label="Storage breakdown chart totaling ${esc(bytesLabel(totalBytes))}">
			<svg class="storage-donut-svg" viewBox="0 0 148 148" aria-hidden="true">
				<circle class="storage-donut-track" cx="74" cy="74" r="${r}" />
				${arcs}
			</svg>
			<div class="storage-donut-center">
				<span class="storage-donut-total">${esc(bytesLabel(totalBytes))}</span>
				<span class="storage-donut-label">Total used</span>
			</div>
		</div>`;
	}

	function renderSettingsStorage(ov) {
		const host = $('settings-storage');
		if (!host) return;
		const folders = ov.folders || [];
		const looseBytes = folders.reduce((sum, f) => sum + (f.git_loose_bytes || 0), 0);
		const packedBytes = Math.max(0, (ov.git_bytes || 0) - looseBytes);
		const manifestMetaBytes = (ov.manifests_bytes || 0) + (ov.metadata_bytes || 0);
		const proofsBytes = ov.proofs_bytes || 0;
		const total = ov.total_bytes || 0;
		const denom = Math.max(1, total);

		const segments = [
			{ cls: 'history', label: 'Packed history', bytes: packedBytes, color: 'var(--oak-sage)' },
			{ cls: 'loose', label: 'Unpacked objects', bytes: looseBytes, color: 'var(--oak-gold)' },
			{ cls: 'manifests', label: 'Manifests & metadata', bytes: manifestMetaBytes, color: 'var(--accent)' },
			{ cls: 'proofs', label: 'Proof bundles', bytes: proofsBytes, color: 'var(--oak-bark)' }
		];

		const breakdownRows = segments.map((s) => {
			const pct = total > 0 ? Math.round((s.bytes / denom) * 1000) / 10 : 0;
			return `<li class="storage-breakdown-row">
				<div class="storage-breakdown-head">
					<span class="storage-breakdown-name"><span class="storage-swatch storage-seg-${s.cls}"></span>${esc(s.label)}</span>
					<span class="storage-breakdown-val">${esc(bytesLabel(s.bytes))} (${esc(pct)}%)</span>
				</div>
				<div class="storage-mini-track"><div class="storage-mini-fill storage-seg-${s.cls}" style="width:${pct}%"></div></div>
			</li>`;
		}).join('');

		const maxFolderBytes = Math.max(1, ...folders.map((f) => f.total_bytes || 0));
		const folderRows = folders.map((f) => {
			const relWidth = f.total_bytes > 0 ? Math.max(4, Math.round((f.total_bytes / maxFolderBytes) * 1000) / 10) : 0;
			const sharePct = total > 0 ? Math.round((f.total_bytes / denom) * 100) : 0;
			const fDenom = Math.max(1, f.total_bytes || 1);
			const fSegs = [
				['history', f.git_pack_bytes || 0],
				['loose', f.git_loose_bytes || 0],
				['manifests', (f.manifests_bytes || 0) + (f.metadata_bytes || 0)],
				['proofs', f.proofs_bytes || 0]
			].filter(([, v]) => v > 0).map(([cls, v]) => `<span class="storage-seg storage-seg-${cls}" style="width:${(v / fDenom) * 100}%"></span>`).join('');
			return `<li class="storage-folder-viz">
				<div class="storage-folder-viz-top">
					<div class="storage-folder-meta">
						<div class="storage-folder-name">${esc(f.name)}</div>
						<div class="storage-folder-sub">${esc(bytesLabel(f.total_bytes))}, ${esc(plural(f.snapshot_count, 'version'))} (${esc(f.proven_count)} proven)${f.prunable_proven_only ? `, ${esc(f.prunable_proven_only)} prunable` : ''}</div>
					</div>
					<button class="btn small" type="button" data-action="storage-open" data-from-settings="true" data-path="${esc(f.path)}" ${f.exists ? '' : 'disabled'}>Manage &amp; prune…</button>
				</div>
				<div class="storage-folder-viz-bar-wrap">
					<div class="storage-folder-viz-track" role="img" aria-label="${esc(f.name)} uses ${esc(bytesLabel(f.total_bytes))} (${esc(sharePct)}% of total)">
						<div class="storage-folder-viz-fill" style="width:${relWidth}%">${fSegs}</div>
					</div>
					<span class="storage-folder-viz-pct">${esc(sharePct)}%</span>
				</div>
			</li>`;
		}).join('');

		host.innerHTML = `<div class="storage-stats" style="margin-top:0">
				<div class="storage-stat"><strong>${esc(bytesLabel(total))}</strong><span>Total footprint</span></div>
				<div class="storage-stat"><strong>${esc(ov.total_snapshots)}</strong><span>Total versions</span></div>
				<div class="storage-stat"><strong>${esc(ov.total_proven)}</strong><span>Proven (protected)</span></div>
				<div class="storage-stat"><strong>${esc(ov.total_prunable_proven_only)}</strong><span>Prunable saves</span></div>
			</div>
			<div class="storage-viz-card">
				${storageDonutSvg(segments, total)}
				<ul class="storage-breakdown-list">${breakdownRows}</ul>
			</div>
			<h3 style="margin:14px 0 4px;font:600 14px/1.3 var(--head)">Size by folder</h3>
			${folderRows ? `<ul class="storage-folder-viz-list">${folderRows}</ul>` : '<p class="small muted">No folders protected yet.</p>'}`;
	}

	function settingsSidebarNavHtml(activeSection, query) {
		const trimmed = String(query || '').trim();
		const cats = settingsCategories();
		const navItems = [
			{ id: 'home', title: 'All Settings', badge: '' },
			...cats.map((c) => ({
				id: c.id,
				title: c.title,
				badge: c.id === 'storage' && state.storageOverview ? bytesLabel(state.storageOverview.total_bytes) : ''
			}))
		];
		if (!trimmed) {
			return navItems.map((item) => {
				const active = activeSection === item.id;
				return `<button class="settings-nav-item" type="button" data-action="settings-section" data-section="${esc(item.id)}" ${active ? 'aria-current="page"' : ''}>
					<span class="settings-nav-ico" aria-hidden="true">${item.id === 'home' ? ICON.gear : settingsIconFor(item.id)}</span>
					<span class="settings-nav-label">${esc(item.title)}</span>
					${item.badge ? `<span class="settings-nav-badge">${esc(item.badge)}</span>` : ''}
				</button>`;
			}).join('');
		}
		const matches = Search.searchSettings(Search.SETTINGS_CATALOG, trimmed);
		if (!matches.length) {
			return `<div class="settings-empty" style="padding:14px 8px">
				<p>No matches for “${esc(trimmed)}”.</p>
				<button class="btn small" type="button" data-action="settings-search-clear">Clear</button>
			</div>`;
		}
		return matches.map((m) => {
			const active = activeSection === m.item.section;
			return `<button class="settings-nav-item" type="button" data-action="settings-section" data-section="${esc(m.item.section)}" ${active ? 'aria-current="page"' : ''}>
				<span class="settings-nav-ico" aria-hidden="true">${settingsIconFor(m.item.section)}</span>
				<span class="settings-nav-label">${renderHighlight(m.item.title, m.titleRanges)}</span>
			</button>`;
		}).join('');
	}

	function settingsShellHtml(activeSection, query, paneBodyHtml, footHtml) {
		const q = String(query || '');
		return `<div class="settings-layout">
			<aside class="settings-sidebar" aria-label="Settings menu">
				<div class="settings-sidebar-head">
					<h2 id="settings-sidebar-title">Settings</h2>
				</div>
				<div class="settings-search-wrap">
					${ICON.search}
					<input class="settings-search-input" id="settings-search" type="search" autocomplete="off" spellcheck="false"
						value="${esc(q)}" placeholder="Search settings…" aria-label="Search settings" />
					<button class="settings-search-clear" id="settings-search-clear" type="button" data-action="settings-search-clear" aria-label="Clear search" ${q ? '' : 'hidden'}>${ICON.close}</button>
				</div>
				<nav class="settings-nav" id="settings-nav" aria-label="Settings sections">
					${settingsSidebarNavHtml(activeSection, q)}
				</nav>
			</aside>
			<section class="settings-pane" aria-labelledby="modal-title">
				<div class="settings-pane-scroll" id="settings-pane-scroll">${paneBodyHtml}</div>
				<div class="settings-pane-foot" id="settings-pane-foot">${footHtml}</div>
			</section>
		</div>`;
	}

	function settingsRightPaneHtml(section, query) {
		const trimmed = String(query || '').trim();
		if (section === 'home') {
			return `<div class="settings-subhead">
					<h2 id="modal-title">${trimmed ? `Search results for “${esc(trimmed)}”` : 'All Settings'}</h2>
					<p>${trimmed ? 'Pick a matching setting below to jump straight to its options.' : 'Choose any category from the sidebar or below to configure OAKe Desktop.'}</p>
				</div>
				<div id="settings-home-body">${settingsHomeBodyHtml(trimmed)}</div>`;
		}
		const sub = settingsSubmenuContent(section);
		if (!sub) return settingsRightPaneHtml('home', query);
		return `<button class="settings-back" type="button" data-action="settings-back">${ICON.back}Back to Settings</button>
			<div class="settings-subhead">
				<h2 id="modal-title">${esc(sub.title)}</h2>
				<p>${esc(sub.subtitle)}</p>
			</div>
			${sub.body}`;
	}

	function hydrateSettingsSection(section) {
		if (section === 'drive') refreshSettingsDrive();
		if (!state.identity) {
			call('get_identity').then((id) => {
				state.identity = id;
				if (state.flow?.kind === 'settings') {
					if (state.flow.section === 'key') renderSettingsIdentity(id);
					if (state.flow.section === 'home' && !state.flow.query) {
						const hb = $('settings-home-body');
						if (hb) hb.innerHTML = settingsHomeBodyHtml('');
					}
				}
			}).catch(() => {
				if (state.flow?.kind === 'settings' && state.flow.section === 'key' && !state.identity) {
					const host = $('settings-identity');
					if (host) host.innerHTML = `<p class="small muted">Couldn’t load signing key details.</p>`;
				}
			});
		} else if (section === 'key') {
			renderSettingsIdentity(state.identity);
		}

		if (section === 'storage' && state.storageOverview) {
			renderSettingsStorage(state.storageOverview);
		}
		call('all_storage_info').then((ov) => {
			state.storageOverview = ov;
			if (state.flow?.kind !== 'settings') return;
			const nav = $('settings-nav');
			if (nav) nav.innerHTML = settingsSidebarNavHtml(state.flow.section, state.flow.query);
			if (state.flow.section === 'storage') renderSettingsStorage(ov);
			else if (state.flow.section === 'home' && !state.flow.query) {
				const hb = $('settings-home-body');
				if (hb) hb.innerHTML = settingsHomeBodyHtml('');
			}
		}).catch(() => {
			if (state.flow?.kind === 'settings' && state.flow.section === 'storage' && !state.storageOverview) {
				const host = $('settings-storage');
				if (host) host.innerHTML = `<p class="small muted">Couldn’t measure storage usage right now.</p>`;
			}
		});
	}

	function showSettings(section = 'appearance', { query = '' } = {}) {
		if (section === 'key-handover') {
			openKeyHandoverModal({ fromSettings: true });
			return;
		}
		const nextSection = section || 'appearance';
		const prevQuery = state.flow?.kind === 'settings' ? state.flow.query : '';
		const q = query !== '' ? query : (nextSection === 'home' ? prevQuery : '');
		const sameShell = state.flow?.kind === 'settings' && modal().open && Boolean($('settings-pane-scroll'));
		state.flow = { kind: 'settings', section: nextSection, query: q };

		const paneHtml = settingsRightPaneHtml(nextSection, q);
		const footHtml = nextSection === 'home'
			? `<button class="btn primary" type="button" data-action="close-modal">Done</button>`
			: `<button class="btn ghost" type="button" data-action="settings-back">Back to Settings</button><button class="btn primary" type="button" data-action="close-modal">Done</button>`;

		if (sameShell) {
			const nav = $('settings-nav');
			const scroll = $('settings-pane-scroll');
			const foot = $('settings-pane-foot');
			const inp = $('settings-search');
			const clr = $('settings-search-clear');
			if (inp && inp.value !== q) inp.value = q;
			if (clr) clr.hidden = !q.length;
			if (nav) nav.innerHTML = settingsSidebarNavHtml(nextSection, q);
			if (scroll) { scroll.innerHTML = paneHtml; scroll.scrollTop = 0; }
			if (foot) foot.innerHTML = footHtml;
		} else {
			showModal(settingsShellHtml(nextSection, q, paneHtml, footHtml), { wide: true, focus: false });
			$('settings-search')?.focus();
		}

		hydrateSettingsSection(nextSection);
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
		syncNativeShell();
		render();
		if (!on) tick();
	}

	// ========================================================================
	// Google Drive
	// ========================================================================
	// All Google traffic happens in Rust. This page only calls the drive_* commands.

	const KEY_DRIVE_MIRRORS = 'oake.driveMirrors';
	const driveMirrors = new Set(readJson(KEY_DRIVE_MIRRORS, []));
	const isDriveMirror = (path) => driveMirrors.has(path);
	function rememberDriveMirror(path) {
		driveMirrors.add(path);
		try { localStorage.setItem(KEY_DRIVE_MIRRORS, JSON.stringify([...driveMirrors])); } catch { /* storage full: the backend still refuses uploads of mirrors */ }
	}

	function driveSummary() {
		const st = state.drive.status;
		if (!st) return 'Add Drive folders, upload folders and proofs';
		if (!st.configured) return 'Not set up in this build';
		return st.connected ? `Connected as ${st.email || 'your Google account'}` : 'Not connected';
	}

	async function driveCall(cmd, args = {}) {
		try {
			return await rawInvoke(cmd, args);
		} catch (err) {
			const raw = String(err?.message || err);
			if (raw === 'reconnect_google') {
				state.drive.status = { ...(state.drive.status || { configured: true }), connected: false };
				throw new Error('Your Google sign-in expired. Connect Google Drive again.');
			}
			throw new Error(raw.length < 200 ? raw : 'Google Drive could not finish that. Try again in a moment.');
		}
	}

	async function loadDriveStatus() {
		try { state.drive.status = await rawInvoke('drive_status'); } catch { state.drive.status = { configured: false, connected: false, email: null }; }
		return state.drive.status;
	}

	function driveMenuItem(path) {
		return isDriveMirror(path)
			? '<button role="menuitem" type="button" data-action="drive-resync-open">Update from Google Drive</button>'
			: '<button role="menuitem" type="button" data-action="drive-upload-open">Upload to Google Drive…</button>';
	}

	/** Returns true when Drive can be used now; otherwise explains why or starts sign-in, then continues with `next`. */
	async function ensureDrive(next) {
		if (offlineNow()) { toast('Google Drive needs an internet connection.'); return false; }
		const st = await loadDriveStatus();
		if (!st.configured) { toast('Google Drive is not set up in this build of OAKe.'); return false; }
		if (st.connected) return true;
		showDriveConnect(next);
		return false;
	}

	function showDriveConnect(next) {
		state.flow = { kind: 'drive-connect', next };
		showModal(dlg('Connect Google Drive',
			`<p>OAKe will open your browser so you can sign in with Google.</p>
			<p class="small muted">It asks to read your Drive files, so it can copy a folder you choose, and to create the files it uploads. It never changes or deletes anything you already have in Drive. You can disconnect at any time in Settings.</p>`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="drive-connect-run" data-autofocus>Continue in browser</button>`));
	}

	async function driveConnectRun() {
		const f = state.flow;
		if (!f || f.kind !== 'drive-connect' || state.busyModal) return;
		state.busyModal = true;
		const btn = modal().querySelector('[data-action="drive-connect-run"]');
		if (btn) { btn.disabled = true; btn.textContent = 'Waiting for Google…'; }
		try {
			state.drive.status = await driveCall('drive_sign_in');
		} catch (err) {
			state.busyModal = false;
			if (btn) { btn.disabled = false; btn.textContent = 'Continue in browser'; }
			toast(err.message, 'error');
			return;
		}
		const next = f.next;
		state.busyModal = false;
		toast(`Connected to Google Drive${state.drive.status.email ? ` as ${state.drive.status.email}` : ''}.`);
		// Swap the dialog in place: closing first would fire an async 'close' event that clears the next flow.
		if (next?.kind === 'add') openDriveBrowser();
		else if (next?.kind === 'upload') openDriveUpload(next.path);
		else if (next?.kind === 'settings') showSettings('drive');
		else closeModal();
	}

	async function startDriveAdd() {
		if (await ensureDrive({ kind: 'add' })) openDriveBrowser();
	}

	function openDriveBrowser() {
		state.flow = { kind: 'drive-browse', stack: [{ id: null, name: 'My Drive' }], items: null, error: null, busy: null };
		renderDriveBrowser();
		loadDriveFolders();
	}

	async function loadDriveFolders() {
		const f = state.flow;
		if (!f || f.kind !== 'drive-browse') return;
		const here = f.stack[f.stack.length - 1];
		f.items = null; f.error = null;
		renderDriveBrowser();
		try {
			const items = await driveCall('drive_list_folders', { parent_id: here.id, offline: offlineNow() });
			if (state.flow !== f) return;
			f.items = items;
		} catch (err) {
			if (state.flow !== f) return;
			f.error = err.message;
		}
		renderDriveBrowser();
	}

	function renderDriveBrowser() {
		const f = state.flow;
		if (!f || f.kind !== 'drive-browse') return;
		const path = f.stack.map((s) => s.name).join(' / ');
		let list;
		if (f.busy) list = `<p role="status">Copying “${esc(f.busy)}” from Google Drive. Large folders can take a while. Keep OAKe open.</p>`;
		else if (f.error) list = `<p class="small" role="alert">${esc(f.error)}</p>`;
		else if (!f.items) list = '<p class="small muted" role="status">Loading folders…</p>';
		else if (!f.items.length) list = '<p class="small muted">No folders here.</p>';
		else list = `<ul class="drive-list">${f.items.map((it, i) => `<li class="drive-row">
				<button class="link drive-name" type="button" data-action="drive-open" data-idx="${i}">${esc(it.name)}</button>
				<button class="btn small" type="button" data-action="drive-pick" data-idx="${i}">Add</button></li>`).join('')}</ul>`;
		const exportBox = f.busy ? '' : `<label class="opt"><input type="checkbox" id="drive-export"${f.exportNative ? ' checked' : ''}> <span>Also save Google Docs, Sheets and Slides once, as Word, Excel and PowerPoint copies<br><span class="small muted">These are exports, labeled “exported copy”. Without this they are left out, because Google stores them as live documents with no fixed file.</span></span></label>`;
		showModal(dlg('Add a folder from Google Drive',
			`<p class="small muted">${esc(path)}</p>${list}${exportBox}<p class="small muted">OAKe copies the folder to this computer and protects the copy. Changes made in Drive can be pulled in later with “Update from Google Drive”.</p>`,
			`${f.stack.length > 1 && !f.busy ? '<button class="btn" type="button" data-action="drive-back">Back</button>' : ''}<button class="btn" type="button" data-action="close-modal"${f.busy ? ' disabled' : ''}>${f.busy ? 'Working…' : 'Close'}</button>`), { wide: true, focus: !f.busy });
	}

	async function driveBrowseOpen(el) {
		const f = state.flow;
		const it = f?.items?.[Number(el.dataset.idx)];
		if (!it || f.busy) return;
		f.exportNative = Boolean($('drive-export')?.checked);
		f.stack.push({ id: it.id, name: it.name });
		loadDriveFolders();
	}

	function driveBrowseBack() {
		const f = state.flow;
		if (!f || f.busy || f.stack.length < 2) return;
		f.exportNative = Boolean($('drive-export')?.checked);
		f.stack.pop();
		loadDriveFolders();
	}

	/** Starts copying a Drive folder in the background and closes the dialog. Progress shows as a toast. */
	async function driveBrowsePick(el) {
		const f = state.flow;
		const it = f?.items?.[Number(el.dataset.idx)];
		if (!it || f.busy) return;
		const exportNative = Boolean($('drive-export')?.checked);
		if (state.driveAdds.has(it.id)) { toast(`“${it.name}” is already being copied.`); return; }
		closeModal();
		runDriveAdd(it, exportNative);
	}

	async function runDriveAdd(it, exportNative) {
		state.driveAdds.add(it.id);
		const pending = pendingToast(`Adding “${it.name}” from Google Drive. Keep OAKe open.`);
		let res;
		try {
			res = await driveCall('drive_add_folder', { folder_id: it.id, folder_name: it.name, export_native: exportNative, offline: offlineNow() });
		} catch (err) {
			pending.done();
			state.driveAdds.delete(it.id);
			toast(`Could not add “${it.name}”: ${err.message}`, 'error');
			return;
		}
		rememberDriveMirror(res.path);
		let isProtected = false;
		try {
			await protectInBackground(res.path, state.publishDefault);
			isProtected = true;
		} catch (err) {
			toast(err.message, 'error');
		} finally {
			pending.done();
			state.driveAdds.delete(it.id);
		}
		if (isProtected) toast(`“${it.name}” was added from Google Drive and is protected.`);
		if (res.skipped_native?.length) toast(`${plural(res.skipped_native.length, 'Google document')} left out, because they have no fixed file.`);
	}

	/** Like protectFolder, but without taking over the screen: the folder just appears in the list. */
	async function protectInBackground(path, publish) {
		if (!state.folders?.some((f) => f.path === path)) {
			await call('add_workspace', { path });
			await call('set_folder_publish', { path, publish });
			infoOf(path).publish = publish;
			await loadFolders();
		}
		await saveQuiet(path, { showPhase: true });
		if (!offlineNow() && (snapsOf(path) || []).length) await proveFolder(path);
	}

	async function openDriveUpload(path) {
		const name = baseName(path);
		state.flow = { kind: 'drive-upload', path };
		showModal(dlg(`Upload “${name}” to Google Drive?`,
			`<p>OAKe copies this folder’s files and its proofs into a folder called <strong>OAKe / ${esc(name)}</strong> in your Google Drive. Excluded files stay out. Files already uploaded and unchanged are skipped.</p>
			<p class="small muted">This sends your files to Google. Nothing is uploaded unless you do this.</p>`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="drive-upload-run" data-autofocus>Upload</button>`));
	}

	async function driveUploadOpen() {
		const path = state.folder?.path;
		if (!path) return;
		state.menuOpen = false;
		renderFolder();
		if (await ensureDrive({ kind: 'upload', path })) openDriveUpload(path);
	}

	async function driveUploadRun() {
		const f = state.flow;
		if (!f || f.kind !== 'drive-upload' || state.busyModal) return;
		state.busyModal = true;
		const btn = modal().querySelector('[data-action="drive-upload-run"]');
		if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
		try {
			const r = await driveCall('drive_upload_folder', { path: f.path, offline: offlineNow() });
			closeModal();
			toast(r.uploaded
				? `Uploaded ${plural(r.uploaded, 'file')} to OAKe / ${baseName(f.path)} in Google Drive.`
				: 'Everything is already in Google Drive.');
		} catch (err) {
			state.busyModal = false;
			if (btn) { btn.disabled = false; btn.textContent = 'Upload'; }
			toast(err.message, 'error');
		}
	}

	async function driveResyncOpen() {
		const path = state.folder?.path;
		if (!path) return;
		state.menuOpen = false;
		renderFolder();
		if (!(await ensureDrive({ kind: 'settings' }))) return;
		toast('Checking Google Drive for changes…');
		try {
			const r = await driveCall('drive_resync', { path, offline: offlineNow() });
			await saveQuiet(path, { showPhase: true });
			toast(`Updated from Google Drive. ${plural(r.files, 'file')} in this folder.`);
		} catch (err) {
			toast(err.message, 'error');
		}
	}

	async function refreshSettingsDrive() {
		await loadDriveStatus();
		renderSettingsDrive();
	}

	function renderSettingsDrive() {
		const host = $('settings-drive');
		if (!host) return;
		const st = state.drive.status || {};
		if (!st.configured) {
			host.innerHTML = '<p class="small muted">Google Drive is not set up in this build of OAKe.</p>';
		} else if (st.connected) {
			host.innerHTML = `<fieldset><legend>Account</legend>
				<p>Connected as <strong>${esc(st.email || 'your Google account')}</strong>.</p>
				<p class="small muted">Use “Add a folder from Google Drive” on the home screen, or “Upload to Google Drive” in a folder’s menu. OAKe only reads Drive when you ask, and only creates files it uploads.</p>
				<button class="btn" type="button" data-action="drive-disconnect">Disconnect</button></fieldset>`;
		} else {
			host.innerHTML = `<fieldset><legend>Account</legend>
				<p>Not connected.</p>
				<button class="btn primary" type="button" data-action="drive-settings-connect">Connect Google Drive</button></fieldset>`;
		}
	}

	async function driveDisconnect() {
		try {
			await driveCall('drive_sign_out');
			state.drive.status = { ...(state.drive.status || {}), connected: false, email: null };
			renderSettingsDrive();
			toast('Disconnected from Google Drive.');
		} catch (err) {
			toast(err.message, 'error');
		}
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
		'drive-add': startDriveAdd,
		'drive-connect-run': driveConnectRun,
		'drive-open': driveBrowseOpen,
		'drive-back': driveBrowseBack,
		'drive-pick': driveBrowsePick,
		'drive-upload-open': driveUploadOpen,
		'drive-upload-run': driveUploadRun,
		'drive-resync-open': driveResyncOpen,
		'drive-disconnect': driveDisconnect,
		'drive-settings-connect': () => showDriveConnect({ kind: 'settings' }),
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
		'replay-restore-file': (el) => startReplayRestoreFile(el.dataset.file),
		'prove-all': proveAllFolders,
		'reveal-path': (el) => revealPath(el.dataset.path),
		'relink-pick': relinkMissingFolder,
		'storage-open': (el) => { state.menuOpen = false; openStorageModal(el.dataset.path, { fromSettings: el.dataset.fromSettings === 'true' }); },
		'settings-section': (el) => showSettings(el.dataset.section || 'home'),
		'settings-back': () => showSettings('home'),
		'settings-search-clear': () => {
			const inp = $('settings-search');
			if (inp) { inp.value = ''; inp.focus(); }
			const clear = $('settings-search-clear');
			if (clear) clear.hidden = true;
			if (state.flow?.kind === 'settings') {
				state.flow.query = '';
				const nav = $('settings-nav');
				if (nav) nav.innerHTML = settingsSidebarNavHtml(state.flow.section, '');
				const scroll = $('settings-pane-scroll');
				if (scroll) scroll.innerHTML = settingsRightPaneHtml(state.flow.section, '');
				hydrateSettingsSection(state.flow.section);
			}
		},
		'storage-compact': () => runStorageAction('compact_only'),
		'storage-prune': () => state.flow?.policy && runStorageAction(state.flow.policy),
		'interval-open': () => { state.menuOpen = false; renderFolder(); openIntervalModal(); },
		'interval-save': saveFolderInterval,
		'ignore-open': () => { state.menuOpen = false; renderFolder(); openIgnoreModal(); },
		'ignore-save': saveIgnoreRules,
		'files-view': filesSetView,
		'home-view': homeSetView,
		'home-toggle': homeToggleGroup,
		'files-toggle': filesToggle,
		'file-reveal': (el) => revealPath(el.dataset.path),
		'tl-filter': (el) => {
			if (!state.folder) return;
			state.folder.tlFilter = el.dataset.filter || 'all';
			document.querySelectorAll('.tl-tab').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === state.folder.tlFilter)));
			renderTimeline(true);
		},
		'save-note': (el) => saveSnapshotNote(el.dataset.id, el.dataset.seq),
		'toggle-pin': (el) => toggleSnapshotPin(el.dataset.id),
		'export-proof-bundle': (el) => exportProofBundle(el.dataset.id),
		'export-proof-cert': (el) => exportProofCertificate(el.dataset.id),
		'verify-pick-original': async () => {
			const bundlePath = state.flow?.bundlePath;
			if (!bundlePath) return;
			const orig = await pickAnyFile('Choose the original file to check against this proof');
			if (orig) verifyPath(bundlePath, orig);
		},
		'key-backup': runKeyBackup,
		'key-handover': openKeyHandoverModal,
		'handover-pick': async () => {
			const dir = await pickFolder('Choose folder for the new signing key');
			if (dir && state.flow?.kind === 'handover') { state.flow.dir = dir; showKeyHandoverModal(); }
		},
		'handover-run': runKeyHandover,
		'shortcuts-open': showShortcutsModal,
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
		'dismiss-unreadable': () => { const info = infoOf(state.folder.path); info.unreadableSeen = info.unreadable.join('\n'); refreshHead(); },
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
		else if (t.id === 'set-keep-tray') {
			state.desktopPrefs.keep_in_tray = t.checked;
			call('set_desktop_prefs', { keep_in_tray: t.checked }).catch((err) => toast(err.message, 'error'));
		}
		else if (t.id === 'set-notifications') {
			state.desktopPrefs.notifications_enabled = t.checked;
			call('set_desktop_prefs', { notifications_enabled: t.checked }).catch((err) => toast(err.message, 'error'));
		}
		else if (t.id === 'set-autostart') {
			call('set_autostart', { enabled: t.checked })
				.then((val) => { state.autostart = Boolean(val); toast(val ? 'OAKe will start automatically when you sign in.' : 'OAKe will no longer start at sign-in.'); })
				.catch((err) => { t.checked = state.autostart; toast(err.message, 'error'); });
		}
		else if (t.id === 'home-sort') {
			state.homeSort = t.value;
			localStorage.setItem(KEY_HOME_SORT, t.value);
			if (state.view === 'home') renderHome();
		}
		else if (t.id === 'rp-compare' && state.replay) {
			state.replay.compareSeq = t.value ? Number(t.value) : null;
			const seq = state.replay.frames[state.replay.index]?.sequence;
			if (seq != null) loadReplayState(seq);
		}
		else if (t.name === 'prune-policy' && state.flow?.kind === 'storage') {
			updateStoragePolicy(t.value);
		}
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
		} else if (t.id === 'files-search' && state.folder) {
			filesFilterInput(t.value);
		} else if (t.id === 'tl-search' && state.folder) {
			state.folder.tlQuery = t.value;
			renderTimeline();
		} else if (t.id === 'settings-search') {
			const q = t.value;
			if (state.flow?.kind !== 'settings') {
				state.flow = { kind: 'settings', section: 'home', query: q };
			} else {
				state.flow.query = q;
			}
			const clear = $('settings-search-clear');
			if (clear) clear.hidden = !q.length;
			const nav = $('settings-nav');
			if (nav) nav.innerHTML = settingsSidebarNavHtml(q.trim() ? 'home' : state.flow.section, q);
			const scroll = $('settings-pane-scroll');
			if (scroll) {
				if (q.trim()) {
					scroll.innerHTML = settingsRightPaneHtml('home', q);
				} else {
					scroll.innerHTML = settingsRightPaneHtml(state.flow.section, '');
					hydrateSettingsSection(state.flow.section);
				}
			}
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
		if (mod && !ev.altKey && !ev.shiftKey && ev.key === ',') {
			ev.preventDefault();
			if (!state.busyModal) ACTIONS.settings();
			return;
		}
		if ((isMac && ev.metaKey && ev.key === '[') || (!isMac && ev.altKey && ev.key === 'ArrowLeft')) {
			if (modal().open && !state.busyModal) {
				if (state.flow?.kind === 'settings' && state.flow.section !== 'home') {
					ev.preventDefault();
					showSettings('home');
					return;
				}
				if (state.flow?.kind === 'handover' && state.flow.fromSettings) {
					ev.preventDefault();
					showSettings('key');
					return;
				}
				if (state.flow?.kind === 'storage' && state.flow.fromSettings) {
					ev.preventDefault();
					showSettings('storage');
					return;
				}
			}
			if (!modal().open && !$('drawer').open && !$('spotlight')?.open) {
				if (state.view === 'replay') { ev.preventDefault(); leaveReplay(); return; }
				if (state.view === 'folder') { ev.preventDefault(); ACTIONS.home($('main')); return; }
			}
		}
		if (ev.key === '?' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !modal().open && !$('drawer').open && !$('spotlight')?.open) {
			const tag = document.activeElement?.tagName;
			if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') {
				ev.preventDefault();
				showShortcutsModal();
				return;
			}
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
			if (id === 'modal') { state.flow = null; d.classList.remove('modal-wide'); }
			if (id === 'drawer') { state.proofDrawerSnapId = null; ensureCooldownTicker(); }
			if (id === 'spotlight') { state.spotlight.query = ''; state.spotlight.results = []; state.spotlight.activeIndex = 0; }
		});
	}

	// ----- Drag and drop ------------------------------------------------------

	const CHECK_EXT = /\.(oake-replay|oake|zip)$/i;

	function handleDroppedPaths(paths) {
		hideDrop();
		const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
		if (!list.length) return;
		// Pair drop: a .oake.zip proof bundle + an original file dropped together checks the file against the proof!
		if (list.length === 2) {
			const proof = list.find((p) => isProofFile(p));
			const other = list.find((p) => p !== proof && !CHECK_EXT.test(p));
			if (proof && other) {
				verifyPath(proof, other);
				return;
			}
		}
		const first = list[0];
		if (CHECK_EXT.test(first)) {
			verifyPath(first);
			return;
		}
		if (list.length === 1) {
			offerProtect(first);
			return;
		}
		// Multiple folders dropped: protect the first via dialog and inform the user about remaining ones.
		offerProtect(first);
		toast(`Dropped ${list.length} items — review the first folder, then drop any others if needed.`);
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

	async function setupNativeEvents() {
		if (!isTauri) return;
		const listen = async (event, cb) => {
			const handler = window.__TAURI_INTERNALS__.transformCallback(cb);
			await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler });
		};
		try {
			await listen('oake://folder-changed', (e) => {
				const p = e?.payload?.path;
				if (p) saveQuiet(p);
			});
			await listen('oake://tray-prove-all', () => proveAllFolders());
			await listen('oake://tray-toggle-offline', () => {
				setOffline(!state.offline);
				toast(state.offline ? 'Offline mode enabled.' : 'Offline mode disabled.');
			});
			await listen('oake://open-path', (e) => {
				const p = e?.payload?.path;
				if (p) handleDroppedPaths([p]);
			});
		} catch { /* optional native shell events */ }
	}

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
		await setupNativeEvents();
		rawInvoke('get_desktop_prefs').then((p) => { if (p) state.desktopPrefs = { ...state.desktopPrefs, ...p }; }).catch(() => {});
		rawInvoke('get_autostart').then((v) => { state.autostart = Boolean(v); }).catch(() => {});
		rawInvoke('get_identity').then((id) => { if (id) state.identity = id; }).catch(() => {});
		await loadFolders();
		rawInvoke('get_pending_open_paths').then((paths) => {
			if (Array.isArray(paths) && paths.length) handleDroppedPaths(paths);
		}).catch(() => {});
		tick();
	})();
})();
