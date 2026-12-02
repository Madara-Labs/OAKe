/**
 * OAKe desktop: "a folder that remembers".
 *
 * Vocabulary: Folder, Snapshot, Timeline, Proof, Restore, Replay.
 * Runs inside Tauri v2 (`window.__TAURI_INTERNALS__.invoke`) or, in a browser,
 * against `node desktop/dev-server.mjs` via `fetch('/api/<command>')`.
 *
 * Backend commands used (see desktop/UI-COMMANDS.md): list_workspaces, add_workspace,
 * remove_workspace, snapshot_workspace, list_snapshots, snapshot_changes, anchor_workspace,
 * restore_snapshot, export_replay, verify_replay, verify_bundle. Preview only: pick_path.
 */
(() => {
	'use strict';

	const isTauri = Boolean(
		window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function'
	);
	const Autosave = globalThis.OakeAutosave;

	const KEY_HOURS = 'oake-desktop-autosave-hours';
	const KEY_LAST = 'oake-desktop-anchor-last';
	const KEY_OFFLINE = 'oake-desktop-offline';

	const SNAPSHOT_POLL_MS = 30_000;
	const SCHEDULER_TICK_MS = 60_000;
	const ANCHOR_RETRY_MS = 10 * 60_000;
	const DAYS_PER_PAGE = 14;
	const CHANGES_SHOWN = 100;

	const state = {
		view: 'home', // 'home' | 'folder'
		folders: null, // null = loading
		foldersError: null,
		cards: {}, // path -> { snaps: SnapshotSummary[] | null }
		folder: null, // see openFolder()
		menuOpen: false,
		hours: Autosave.normalizeHours(localStorage.getItem(KEY_HOURS)),
		offline: localStorage.getItem(KEY_OFFLINE) === 'true',
		anchorLast: readJson(KEY_LAST, {}),
		anchorRetryAt: {},
		anchoring: false,
		busyModal: false,
		flow: null // the dialog currently open: { kind, ... }
	};

	function readJson(key, fallback) {
		try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
	}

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
		snapshot_workspace: 'save a snapshot',
		list_snapshots: 'load the timeline',
		snapshot_changes: 'list the changed files',
		anchor_workspace: 'timestamp this folder',
		restore_snapshot: 'restore this version',
		export_replay: 'export the replay',
		verify_replay: 'check that replay',
		verify_bundle: 'check that proof'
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
			return `OAKe couldn't ${what}: the timestamp services can't be reached. Check your connection and try again.`;
		if (/rate|cooldown|too soon|too many/.test(raw))
			return `OAKe couldn't ${what}: timestamps were requested a moment ago. Wait a few minutes and try again.`;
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
					options: { title, defaultPath: defaultName, filters: [{ name: 'OAKe replay', extensions: ['oake-replay'] }] }
				});
				return r || null;
			}
			return (await rawInvoke('pick_path', { kind: 'save', name: defaultName })).path;
		} catch {
			toast("OAKe couldn't open the save chooser. Try again.", 'error');
			return null;
		}
	}

	async function pickReplayFile() {
		try {
			if (isTauri) {
				const r = await window.__TAURI_INTERNALS__.invoke('plugin:dialog|open', {
					options: {
						multiple: false,
						title: 'Choose a replay or proof file',
						filters: [{ name: 'OAKe replay or proof', extensions: ['oake-replay', 'zip'] }]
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
	function relTime(iso) {
		const d = dateOf(iso);
		if (!d) return 'unknown';
		const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
		if (s < 45) return 'just now';
		const m = Math.round(s / 60);
		if (m < 60) return `${m} min ago`;
		const h = Math.round(m / 60);
		if (h < 24) return `${h} h ago`;
		const days = Math.round(h / 24);
		return days === 1 ? 'yesterday' : `${days} days ago`;
	}
	const bytesLabel = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
	const sepOf = (p) => (/^[A-Za-z]:\\|\\/.test(p) && !p.includes('/') ? '\\' : '/');
	const joinPath = (dir, name) => `${dir.replace(/[\\/]+$/, '')}${sepOf(dir)}${name}`;
	const baseName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
	const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '-').trim() || 'folder';
	const offlineNow = () => state.offline || navigator.onLine === false;

	function toast(message, kind = 'info') {
		const el = document.createElement('div');
		el.className = `toast ${kind}`;
		el.textContent = message;
		$('toasts').appendChild(el);
		setTimeout(() => el.remove(), kind === 'error' ? 7000 : 4000);
	}

	const ICON = {
		chevron: '<svg class="snap-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
		back: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
		more: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
		check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7"/></svg>',
		cross: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
		close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
		folder: '<svg class="mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5 12 11l2.5 2.5"/></svg>',
		done: '<svg class="success-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="m7.5 12.5 3 3 6-6.5"/></svg>'
	};

	// ----- Proof chip ---------------------------------------------------------

	const CHIPS = {
		saved: ['Saved', 'chip-saved', ''],
		timestamped: ['Timestamped', 'chip-timestamped', ICON.check],
		confirmed: ['Confirmed on Bitcoin', 'chip-confirmed', ICON.check]
	};
	function chip(stateName) {
		const [label, cls, icon] = CHIPS[stateName] || CHIPS.saved;
		return `<span class="chip ${cls}">${icon}${label}</span>`;
	}

	function summarize(s) {
		if (!s.parent_id) return `First snapshot, ${plural(s.file_count, 'file')}`;
		const parts = [];
		if (s.modified) parts.push(`${plural(s.modified, 'file')} changed`);
		if (s.added) parts.push(`${s.added} added`);
		if (s.removed) parts.push(`${s.removed} removed`);
		return parts.length ? parts.join(', ') : 'No file changes';
	}

	/** Newest snapshot already covered by a timestamp: what the folder is "proven through". */
	function provenThrough(snaps) {
		return (snaps || []).find((s) => s.proof && s.proof.state !== 'saved') || null;
	}

	// ========================================================================
	// Rendering: shell, home
	// ========================================================================

	function render(focus = false) {
		$('offline-pill').hidden = !offlineNow();
		$('offline-pill').textContent = state.offline ? 'Offline mode' : 'No connection';
		if (state.view === 'home') renderHome(focus);
		else renderFolder(focus);
	}

	function setMain(html, focusHeading = false) {
		$('main').innerHTML = html;
		if (focusHeading) {
			const h = $('main').querySelector('h1');
			if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
		}
	}

	function dropZone(compact) {
		return `<section class="dropzone ${compact ? 'compact' : ''}" aria-labelledby="dz-title">
			${ICON.folder}
			<h1 id="dz-title">Drop a folder to protect it</h1>
			<p>OAKe quietly saves every state of the folder, and timestamps it now and then, so you can later prove how your work evolved.</p>
			<button class="btn primary large" type="button" data-action="choose-folder">Choose folder</button>
		</section>`;
	}

	function renderHome(focus = false) {
		let body;
		if (state.folders === null) {
			body = `<div aria-busy="true" aria-label="Loading your folders"><div class="skeleton"></div><div class="skeleton"></div></div>`;
		} else if (state.foldersError) {
			body = `<div class="notice error" role="alert"><div class="grow">${esc(state.foldersError)}</div>
				<button class="btn" type="button" data-action="reload-folders">Try again</button></div>`;
		} else if (state.folders.length === 0) {
			body = '';
		} else {
			body = `<h2 class="section">Your folders</h2><ul class="cards">${state.folders.map(card).join('')}</ul>`;
		}
		const compact = state.folders && state.folders.length > 0;
		setMain(`<div class="page wide">${dropZone(compact)}${body}</div>`, focus);
	}

	function card(f) {
		const name = esc(f.name || baseName(f.path));
		if (f.exists === false) {
			return `<li><button class="card missing" type="button" data-action="open-missing" data-path="${esc(f.path)}">
				<span class="card-name">${name}</span><span class="card-path">${esc(f.path)}</span>
				<span class="card-foot"><span class="chip chip-problem">Folder not found</span></span></button></li>`;
		}
		const snaps = state.cards[f.path]?.snaps;
		let when = '<span class="muted small">Loading…</span>';
		let status = '';
		if (snaps === undefined) {
			// still loading
		} else if (snaps === null) {
			when = '<span class="muted small">Timeline unavailable</span>';
		} else if (snaps.length === 0) {
			when = '<span class="muted small">No snapshots yet</span>';
			status = chip('saved');
		} else {
			when = `<span class="small">Last snapshot ${esc(relTime(snaps[0].taken_at))}</span>`;
			const through = provenThrough(snaps);
			status = chip(through ? through.proof.state : 'saved');
			if (through) when += `<span class="muted small">Proven through ${esc(fmtShort(through.taken_at))}</span>`;
		}
		return `<li><button class="card" type="button" data-action="open-folder" data-path="${esc(f.path)}">
			<span class="card-name">${name}</span><span class="card-path">${esc(f.path)}</span>
			<span class="card-foot">${when}</span><span class="card-foot">${status}</span></button></li>`;
	}

	// ========================================================================
	// Rendering: folder view
	// ========================================================================

	function statusText(fv) {
		const latest = fv.snaps && fv.snaps[0];
		const base = latest ? `Protected · last snapshot ${relTime(latest.taken_at)}` : 'Protected · no snapshots yet';
		return offlineNow() ? `${base} · timestamps paused` : base;
	}

	function scheduleSentence() {
		return state.hours === 0
			? 'timestamps are switched off, so new snapshots stay Saved only'
			: `currently ${state.hours === 1 ? 'every hour' : state.hours === 24 ? 'every day' : `every ${state.hours} hours`}`;
	}

	function renderFolder(focus = false) {
		const fv = state.folder;
		if (!fv) return;
		setMain(`<div class="page">
			<button class="back" type="button" data-action="home">${ICON.back}All folders</button>
			<div class="fv-head">
				<div class="fv-title">
					<h1>${esc(fv.name)}</h1>
					<p class="fv-path">${esc(fv.path)}</p>
					<p class="status ${offlineNow() ? 'warn' : ''}"><span class="dot" aria-hidden="true"></span><span id="status-text">${esc(statusText(fv))}</span></p>
				</div>
				<div class="fv-actions">
					<button class="btn primary" type="button" id="btn-snap" data-action="snapshot-now" ${fv.snapBusy ? 'disabled' : ''}>${fv.snapBusy ? 'Saving…' : 'Snapshot now'}</button>
					<button class="icon-btn" type="button" id="btn-menu" data-action="menu" aria-label="More actions" aria-haspopup="menu" aria-expanded="${state.menuOpen}">${ICON.more}</button>
					${state.menuOpen ? menuHtml() : ''}
				</div>
			</div>
			<div id="notices">${noticesHtml(fv)}</div>
			<p class="honesty">A snapshot is proven to exist <strong>no later than</strong> the next timestamp that covers it, so how precisely you can prove a date equals the time between timestamps (${esc(scheduleSentence())}). <button class="link" type="button" data-action="settings">Change schedule</button></p>
			<div id="timeline"></div>
		</div>`, focus);
		renderTimeline(true);
	}

	function menuHtml() {
		return `<div class="menu" role="menu" aria-label="Folder actions">
			<button role="menuitem" type="button" data-action="export-open">Export replay…</button>
			<button role="menuitem" type="button" data-action="settings">Proof settings</button>
			<hr />
			<button role="menuitem" type="button" class="danger" data-action="stop-open">Stop protecting</button>
		</div>`;
	}

	function noticesHtml(fv) {
		const out = [];
		if (fv.notice) out.push(`<div class="notice error" role="alert"><div class="grow">${esc(fv.notice)}</div><button class="btn ghost" type="button" data-action="dismiss-notice">Dismiss</button></div>`);
		if (offlineNow()) {
			out.push(`<div class="notice"><div class="grow">${state.offline
				? 'Offline mode is on. OAKe keeps saving snapshots and will timestamp them once you turn it off.'
				: 'No internet connection. OAKe keeps saving snapshots and will timestamp them when you are back online.'}</div></div>`);
		}
		return out.join('');
	}

	function refreshNotices() {
		if (state.view !== 'folder' || !state.folder) return;
		const n = $('notices');
		if (n) n.innerHTML = noticesHtml(state.folder);
	}

	function signature(snaps) {
		return (snaps || []).map((s) => `${s.id}:${s.proof.state}:${s.proof.anchored_at || ''}`).join('|');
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
			host.innerHTML = `<div aria-busy="true" aria-label="Loading the timeline"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>`;
			return;
		}
		if (fv.status === 'error') {
			host.innerHTML = `<div class="empty"><h2>The timeline didn't load</h2><p>${esc(fv.error)}</p>
				<button class="btn" type="button" data-action="reload-timeline">Try again</button></div>`;
			return;
		}
		if (!fv.snaps.length) {
			host.innerHTML = `<div class="empty"><h2>No snapshots yet</h2><p>OAKe will save the first one in a moment, or you can save it now.</p>
				<button class="btn primary" type="button" data-action="snapshot-now">Snapshot now</button></div>`;
			return;
		}

		// Group by day, newest first.
		const days = [];
		for (const s of fv.snaps) {
			const k = dayKey(s.taken_at);
			if (!days.length || days[days.length - 1].key !== k) days.push({ key: k, label: dayLabel(s.taken_at), items: [] });
			days[days.length - 1].items.push(s);
		}
		const shown = days.slice(0, fv.shownDays);
		host.innerHTML = `<h2 class="sr-only">Timeline</h2><div class="timeline">${shown
			.map((d) => `<section aria-label="${esc(d.label)}"><h3 class="day">${esc(d.label)}</h3><ul class="snaps">${d.items.map(snapRow).join('')}</ul></section>`)
			.join('')}</div>${days.length > shown.length
			? `<div class="more"><button class="btn" type="button" data-action="more-days">Show earlier days (${days.length - shown.length} more)</button></div>`
			: ''}`;
		if (fv.expanded) refreshPanel(fv.expanded);
		if (activeId) host.querySelector(`.snap[data-id="${CSS.escape(activeId)}"] .snap-head`)?.focus({ preventScroll: true });
	}

	function snapRow(s) {
		const open = state.folder.expanded === s.id;
		const st = s.proof.state;
		const time = fmtClock(s.taken_at);
		return `<li class="snap" data-id="${esc(s.id)}" data-open="${open}">
			<span class="node node-${esc(st)}" aria-hidden="true">${st === 'confirmed' ? ICON.check : ''}</span>
			<button class="snap-head" type="button" data-action="toggle-snap" data-id="${esc(s.id)}" aria-expanded="${open}" aria-controls="panel-${esc(s.sequence)}">
				<span class="snap-time">${esc(time)}</span>
				<span class="snap-summary">${esc(summarize(s))}</span>
				${chip(st)}${ICON.chevron}
			</button>
			<div class="snap-panel" id="panel-${esc(s.sequence)}" role="region" aria-label="Snapshot from ${esc(fmtShort(s.taken_at))}" ${open ? '' : 'hidden'}></div>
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
			list = inner ? `<div class="changes" tabindex="0" role="group" aria-label="Changed files">${inner}</div>` : `<p class="muted small">No files changed in this snapshot.</p>`;
		}
		const p = s.proof;
		const anchorLine = p.state === 'saved'
			? 'Not timestamped yet, so it can’t be proven to a date.'
			: `Timestamp made ${esc(fmtShort(p.anchored_at))}.`;
		return `${list}<p class="anchor-line">${anchorLine}</p>
			<div class="panel-actions">
				<button class="btn" type="button" data-action="restore-open" data-id="${esc(s.id)}">Restore this version</button>
				<button class="btn ghost" type="button" data-action="proof-open" data-id="${esc(s.id)}">View proof</button>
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
			}));
		} catch (err) {
			state.folders = state.folders || [];
			state.foldersError = err.message;
		}
		if (state.view === 'home') render();
	}

	async function openFolder(path) {
		const known = state.folders?.find((f) => f.path === path);
		state.view = 'folder';
		state.menuOpen = false;
		state.folder = {
			path, name: known?.name || baseName(path), snaps: null, status: 'loading', error: null,
			shownDays: DAYS_PER_PAGE, expanded: null, changes: {}, notice: null, snapBusy: false, renderedSig: null
		};
		render(true);
		await loadSnapshots(path);
		if (state.folder?.path === path) snapshotQuiet(path);
	}

	async function loadSnapshots(path) {
		const fv = state.folder;
		if (!fv || fv.path !== path) return;
		try {
			const snaps = await call('list_snapshots', { path });
			if (state.folder !== fv) return;
			fv.snaps = snaps; fv.status = 'ready'; fv.error = null;
			state.cards[path] = { snaps };
		} catch (err) {
			if (state.folder !== fv) return;
			if (!fv.snaps) { fv.status = 'error'; fv.error = err.message; } else fv.notice = err.message;
		}
		if (state.view === 'folder' && state.folder === fv) {
			renderTimeline();
			refreshStatus();
			refreshNotices();
		}
	}

	function refreshStatus() {
		const el = $('status-text');
		if (el && state.folder) el.textContent = statusText(state.folder);
	}

	/** Saves a snapshot if anything changed. Quiet unless the user asked for it. */
	async function snapshotQuiet(path, manual = false) {
		const fv = state.folder;
		if (!fv || fv.path !== path || fv.snapBusy) return;
		fv.snapBusy = true;
		const btn = $('btn-snap');
		if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
		try {
			const res = await call('snapshot_workspace', { path });
			if (res.created) {
				await loadSnapshots(path);
				if (manual) toast('Snapshot saved.');
			} else if (manual) {
				toast('Nothing has changed since the last snapshot.');
			}
			if (fv.notice && !manual) { fv.notice = null; refreshNotices(); }
		} catch (err) {
			if (manual) toast(err.message, 'error');
			else if (!fv.notice) { fv.notice = err.message; refreshNotices(); }
		} finally {
			fv.snapBusy = false;
			const b = $('btn-snap');
			if (b && state.folder === fv) { b.disabled = false; b.textContent = 'Snapshot now'; }
		}
	}

	async function anchorFolder(path, { manual = false } = {}) {
		if (state.anchoring) return null;
		state.anchoring = true;
		try {
			const res = await call('anchor_workspace', { path, offline: state.offline });
			state.anchorLast[path] = Date.now();
			localStorage.setItem(KEY_LAST, JSON.stringify(state.anchorLast));
			if (res.anchored) {
				if (manual) toast(`Timestamped ${plural(res.covers_snapshots, 'snapshot')}.`);
				if (state.folder?.path === path) await loadSnapshots(path);
			} else if (manual) {
				toast('Every snapshot is already covered by a timestamp.');
			}
			return res;
		} catch (err) {
			state.anchorRetryAt[path] = Date.now() + ANCHOR_RETRY_MS;
			if (manual) toast(err.message, 'error');
			else if (state.folder?.path === path) { state.folder.notice = `${err.message} OAKe will try again later.`; refreshNotices(); }
			return null;
		} finally {
			state.anchoring = false;
		}
	}

	async function runSchedule() {
		if (offlineNow() || state.hours === 0) return;
		const now = Date.now();
		for (const f of state.folders || []) {
			if (f.exists === false) continue;
			if ((state.anchorRetryAt[f.path] || 0) > now) continue;
			if (!Autosave.isDue(state.hours, state.anchorLast[f.path] || 0, now)) continue;
			await anchorFolder(f.path);
		}
	}

	// ========================================================================
	// Protect / stop protecting
	// ========================================================================

	async function protectFolder(path) {
		const existing = state.folders?.find((f) => f.path === path);
		if (existing) { closeModal(); return openFolder(path); }
		try {
			await call('add_workspace', { path });
			await loadFolders();
			closeModal();
			await openFolder(path);
			toast('This folder is now protected.');
		} catch (err) {
			closeModal();
			toast(err.message, 'error');
		}
	}

	async function chooseFolder() {
		const p = await pickFolder('Choose a folder to protect');
		if (p) protectFolder(p);
	}

	function offerProtect(path) {
		const name = baseName(path);
		state.flow = { kind: 'protect', path };
		showModal(dlg('Protect this folder?',
			`<p>OAKe will save snapshots of <strong>${esc(name)}</strong> and timestamp them on your schedule. Your files stay where they are.</p><div class="pathbox">${esc(path)}</div>`,
			`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="protect-confirm" data-autofocus>Protect folder</button>`));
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

	// ----- Proof drawer -------------------------------------------------------

	function proofSentence(s) {
		const p = s.proof;
		if (p.state === 'saved') return 'This snapshot is saved, but not timestamped yet, so it can’t be proven to a date.';
		const auth = p.tsa_count === 1 ? 'timestamp authority' : 'timestamp authorities';
		const tail = p.state === 'confirmed' ? ' and Bitcoin' : '';
		const count = p.tsa_count > 0 ? `${numWord(p.tsa_count)} independent ${auth}` : 'independent timestamp authorities';
		return `Proven to exist no later than ${fmtUtc(p.anchored_at)} by ${count}${tail}.`;
	}

	function openProof(id) {
		const s = state.folder?.snaps?.find((x) => x.id === id);
		if (!s) return;
		const p = s.proof;
		const explain = p.state === 'saved'
			? `<p>The next timestamp will cover it${state.hours ? ` (${esc(scheduleSentence())})` : ''}. Until then, nothing proves it existed on this date.</p>`
			: `<p>Everything in this snapshot existed before that moment. The proof doesn’t say how long before, so its precision is the gap between timestamps.${p.state === 'timestamped' ? ' Bitcoin confirmation usually follows within a day.' : ''}</p>`;
		const rows = [
			['Snapshot', `Number ${s.sequence}, taken ${s.taken_at}`],
			['Files', `${s.file_count} files, ${bytesLabel(s.total_bytes)}`],
			['Fingerprint', `${s.manifest_hash}`, s.manifest_hash],
			['Previous snapshot', s.parent_id || 'None (this is the first)']
		];
		if (p.state !== 'saved') {
			rows.push(['Timestamp entry', p.anchor_entry_id || 'Unknown', p.anchor_entry_id]);
			rows.push(['Timestamped at', p.anchored_at]);
			rows.push(['Authorities', `${p.tsa_count} (RFC 3161)`]);
			rows.push(['Bitcoin', p.btc_block != null ? `Block ${p.btc_block}` : 'Waiting for confirmation']);
		}
		$('drawer').innerHTML = `<div class="dlg">
			<button class="icon-btn close" type="button" data-action="close-drawer" aria-label="Close">${ICON.close}</button>
			<h2 id="drawer-title">Proof for the ${esc(fmtShort(s.taken_at))} snapshot</h2>
			${chip(p.state)}
			<p class="proof-sentence">${esc(proofSentence(s))}</p>
			${explain}
			${p.state === 'saved' && !offlineNow() ? `<div><button class="btn" type="button" data-action="anchor-now-drawer">Timestamp now</button></div>` : ''}
			<details><summary>Technical details</summary>
				<dl class="facts">${rows.map(([k, v, copy]) => `<dt>${esc(k)}</dt><dd>${esc(v)}${copy ? `<button class="link" type="button" data-action="copy" data-text="${esc(copy)}">Copy</button>` : ''}</dd>`).join('')}</dl>
			</details>
		</div>`;
		$('drawer').showModal();
	}

	// ----- Restore ------------------------------------------------------------

	async function startRestore(id) {
		const s = state.folder.snaps.find((x) => x.id === id);
		const parent = await pickFolder('Choose where to put the restored copy');
		if (!parent) return;
		showRestore({ kind: 'restore', step: 'confirm', id, parent, snapLabel: fmtShort(s.taken_at) });
	}

	function showRestore(f) {
		state.flow = f;
		const name = `${safeName(state.folder.name)} (restored ${safeName(f.snapLabel)})`;
		f.dest = f.dest || joinPath(f.parent, name);
		if (f.step === 'confirm') {
			showModal(dlg('Restore this version',
				`<p>OAKe will put a copy of <strong>${esc(state.folder.name)}</strong> as it was on <strong>${esc(f.snapLabel)}</strong> into a new folder. Your current folder is never changed.</p><div class="pathbox">${esc(f.dest)}</div>`,
				`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn ghost" type="button" data-action="restore-change">Choose another place</button><button class="btn primary" type="button" data-action="restore-run" data-autofocus>Restore</button>`));
		} else if (f.step === 'running') {
			state.busyModal = true;
			showModal(dlg('Restoring…', `<div class="progress" role="progressbar" aria-label="Restoring"><span></span></div><p>Copying files into the new folder.</p>`, ''));
		} else if (f.step === 'done') {
			state.busyModal = false;
			showModal(dlg('Version restored',
				`${ICON.done}<p>${plural(f.result.files_restored, 'file')} restored to a new folder.</p><div class="pathbox">${esc(f.result.destination)}</div>`,
				`<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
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
			f.result = await call('restore_snapshot', { path: state.folder.path, snapshot_id: f.id, destination: f.dest });
			f.step = 'done';
		} catch (err) { f.error = err.message; f.step = 'error'; }
		if (state.flow === f) showRestore(f);
	}

	// ----- Export replay ------------------------------------------------------

	function openExport() {
		const snaps = [...state.folder.snaps].reverse(); // oldest first
		if (!snaps.length) { toast('Take a snapshot first, then you can export a replay.'); return; }
		state.flow = { kind: 'export', step: 'setup', range: 'all', from: snaps[0].id, to: snaps[snaps.length - 1].id, dest: null, snaps };
		showExport();
	}

	function showExport() {
		const f = state.flow;
		const opts = (sel) => f.snaps.map((s) => `<option value="${esc(s.id)}" ${s.id === sel ? 'selected' : ''}>${esc(fmtShort(s.taken_at))}</option>`).join('');
		if (f.step === 'setup') {
			showModal(dlg('Export replay',
				`<p>A replay is a single file that lets someone watch how this folder evolved, snapshot by snapshot, and check the proofs.</p>
				<fieldset><legend>What to include</legend>
					<label class="opt"><input type="radio" name="range" value="all" ${f.range === 'all' ? 'checked' : ''}> Everything (${plural(f.snaps.length, 'snapshot')})</label>
					<label class="opt"><input type="radio" name="range" value="range" ${f.range === 'range' ? 'checked' : ''}> Only a range</label>
				</fieldset>
				<div class="field"><label for="ex-from">From</label><select id="ex-from" ${f.range === 'all' ? 'disabled' : ''}>${opts(f.from)}</select></div>
				<div class="field"><label for="ex-to">To</label><select id="ex-to" ${f.range === 'all' ? 'disabled' : ''}>${opts(f.to)}</select></div>
				<div class="field"><span id="ex-dest-label">Save to</span>
					${f.dest ? `<div class="pathbox" aria-labelledby="ex-dest-label">${esc(f.dest)}</div>` : ''}
					<div><button class="btn" type="button" data-action="export-pick">${f.dest ? 'Choose another place…' : 'Choose where to save…'}</button></div>
				</div>`,
				`<button class="btn" type="button" data-action="close-modal">Cancel</button><button class="btn primary" type="button" data-action="export-run" ${f.dest ? '' : 'disabled'}>Export replay</button>`));
		} else if (f.step === 'running') {
			state.busyModal = true;
			showModal(dlg('Exporting replay…', `<div class="progress" role="progressbar" aria-label="Exporting"><span></span></div><p>Packing snapshots and their proofs into one file.</p>`, ''));
		} else if (f.step === 'done') {
			state.busyModal = false;
			showModal(dlg('Your replay is ready',
				`${ICON.done}<p>It holds ${plural(f.result.snapshots, 'snapshot')} (${esc(bytesLabel(f.result.bytes))}) and the proofs that cover them. Send it to peers and they can replay your work and verify it with OAKe.</p>
				<div class="pathbox">${esc(f.result.path)}</div>
				<p><strong>It never leaves your computer</strong> unless you send it yourself. OAKe doesn’t upload it anywhere.</p>`,
				`<button class="btn primary" type="button" data-action="close-modal" data-autofocus>Done</button>`));
		} else {
			state.busyModal = false;
			showModal(dlg('Couldn’t export the replay', `<p role="alert">${esc(f.error)}</p>`,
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

	// ----- Verify -------------------------------------------------------------

	const isProofFile = (p) => /\.oake\.zip$/i.test(p);

	async function verifyPath(path) {
		const f = { kind: 'verify', step: 'running', name: baseName(path), proof: isProofFile(path), onlyProblems: false };
		state.flow = f;
		showVerify();
		try {
			f.result = f.proof ? await call('verify_bundle', { bundle_path: path }) : await call('verify_replay', { replay_path: path });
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
		if (f.proof) {
			const verdict = r.verdict || (r.valid ? 'verified' : 'failed');
			const text = { verified: 'This proof checks out.', incomplete: 'This proof is valid so far, but isn’t confirmed on Bitcoin yet.', failed: 'This proof doesn’t check out.' }[verdict];
			const cls = { verified: '', incomplete: 'mid', failed: 'bad' }[verdict];
			return showModal(dlg(f.name,
				`<p class="verdict ${cls}" role="status">${esc(text)}</p>
				<ul class="vlist"><li>${verdict === 'failed' ? `<span class="vmark bad">${ICON.cross}</span>` : `<span class="vmark">${ICON.check}</span>`}
				<div class="grow">Proof${r.client_ts ? `, made ${esc(fmtShort(r.client_ts))}` : ''}</div>${chip(r.ots_status === 'upgraded' ? 'confirmed' : 'timestamped')}</li></ul>`, close));
		}
		const list = r.snapshots || [];
		const bad = list.filter((s) => !s.ok).length;
		const rows = (f.onlyProblems ? list.filter((s) => !s.ok) : list).map((s) => `<li>
			<span class="vmark ${s.ok ? '' : 'bad'}">${s.ok ? ICON.check : ICON.cross}</span>
			<span class="grow"><span>Snapshot ${esc(s.sequence)}</span><span class="sr-only">${s.ok ? ' passed' : ' failed'}</span>${s.ok ? '' : `<div class="why">${esc(s.reason || 'This snapshot doesn’t match its record.')}</div>`}</span>
			${chip(s.proof_state)}</li>`).join('');
		showModal(dlg(f.name,
			`<p class="verdict ${r.ok ? '' : 'bad'}" role="status">${esc(r.summary || (r.ok ? 'Every snapshot checks out.' : `${plural(bad, 'snapshot')} didn’t check out.`))}</p>
			${bad ? `<label class="opt"><input type="checkbox" data-action="only-problems" ${f.onlyProblems ? 'checked' : ''}> Show only problems</label>` : ''}
			<ul class="vlist" tabindex="0" aria-label="Snapshots">${rows || '<li class="muted">No snapshots in this file.</li>'}</ul>`, close));
	}

	// ----- Settings -----------------------------------------------------------

	function showSettings() {
		const labels = { 0: 'Off', 1: 'Every hour', 6: 'Every 6 hours', 12: 'Every 12 hours', 24: 'Every day' };
		const inFolder = state.view === 'folder' && state.folder;
		state.flow = { kind: 'settings' };
		showModal(dlg('Proof settings',
			`<fieldset><legend>Timestamp schedule</legend>${Autosave.INTERVAL_HOURS.map((h) => `<label class="opt"><input type="radio" name="hours" value="${h}" ${state.hours === h ? 'checked' : ''}> ${labels[h]}</label>`).join('')}</fieldset>
			<p class="small muted">Timestamps are what make a snapshot provable. A snapshot is proven to exist no later than the next timestamp, so shorter intervals give more precise proof. Only a fingerprint of the folder is sent to the timestamp services, never your files.</p>
			<label class="opt"><input type="checkbox" id="set-offline" ${state.offline ? 'checked' : ''}> <span>Offline mode<br><span class="small muted">Never contact timestamp services. Snapshots are still saved.</span></span></label>
			${inFolder ? `<div><button class="btn" type="button" data-action="anchor-now" ${offlineNow() ? 'disabled' : ''}>Timestamp this folder now</button>${offlineNow() ? '<span class="small muted"> Unavailable while offline.</span>' : ''}</div>` : ''}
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
		if (state.view === 'folder') renderFolder();
	}

	function setOffline(on) {
		state.offline = on;
		localStorage.setItem(KEY_OFFLINE, String(on));
		render();
		if (!modal().open) return;
		// re-render the modal's dependent button without losing the open dialog
		const btn = modal().querySelector('[data-action="anchor-now"]');
		if (btn) btn.disabled = offlineNow();
	}

	// ========================================================================
	// Events
	// ========================================================================

	const ACTIONS = {
		home: () => { state.view = 'home'; state.folder = null; state.menuOpen = false; render(true); loadFolders(); },
		'choose-folder': chooseFolder,
		'reload-folders': loadFolders,
		'open-folder': (el) => openFolder(el.dataset.path),
		'open-missing': (el) => {
			const f = state.folders.find((x) => x.path === el.dataset.path);
			state.flow = { kind: 'missing', path: f.path };
			showModal(dlg('Can’t find this folder',
				`<p><strong>${esc(f.name)}</strong> isn’t at its usual place. It may have been moved or renamed. Move it back to see its timeline again, or stop protecting it.</p><div class="pathbox">${esc(f.path)}</div>`,
				`<button class="btn" type="button" data-action="close-modal">Close</button><button class="btn danger" type="button" data-action="stop-run" data-autofocus>Stop protecting</button>`));
		},
		'snapshot-now': () => snapshotQuiet(state.folder.path, true),
		menu: () => { state.menuOpen = !state.menuOpen; renderFolder(); if (state.menuOpen) document.querySelector('.menu button')?.focus(); else $('btn-menu')?.focus(); },
		'export-open': () => { state.menuOpen = false; renderFolder(); openExport(); },
		'stop-open': () => {
			state.menuOpen = false; renderFolder();
			state.flow = { kind: 'stop', path: state.folder.path };
			showModal(dlg('Stop protecting this folder?',
				`<p>OAKe will stop saving new snapshots of <strong>${esc(state.folder.name)}</strong>. Your files are not changed.</p>`,
				`<button class="btn" type="button" data-action="close-modal" data-autofocus>Keep protecting</button><button class="btn danger" type="button" data-action="stop-run">Stop protecting</button>`));
		},
		'stop-run': async () => {
			const path = state.flow.path;
			try { await call('remove_workspace', { path }); closeModal(); toast('This folder is no longer protected.'); ACTIONS.home(); }
			catch (err) { closeModal(); toast(err.message, 'error'); }
		},
		settings: () => { state.menuOpen = false; if (state.view === 'folder') renderFolder(); showSettings(); },
		'check-update': checkForUpdate,
		'install-update': installUpdate,
		'dismiss-notice': () => { state.folder.notice = null; refreshNotices(); },
		'reload-timeline': () => { state.folder.status = 'loading'; renderTimeline(true); loadSnapshots(state.folder.path); },
		'toggle-snap': (el) => toggleSnap(el.dataset.id),
		'retry-changes': (el) => loadChanges(el.dataset.id),
		'more-days': () => { state.folder.shownDays += DAYS_PER_PAGE; renderTimeline(); },
		'proof-open': (el) => openProof(el.dataset.id),
		'close-drawer': () => $('drawer').close(),
		'anchor-now-drawer': async (el) => { el.disabled = true; await anchorFolder(state.folder.path, { manual: true }); $('drawer').close(); },
		'anchor-now': async (el) => { el.disabled = true; await anchorFolder(state.folder.path, { manual: true }); closeModal(); },
		copy: async (el) => { try { await navigator.clipboard.writeText(el.dataset.text); toast('Copied.'); } catch { toast('Couldn’t copy. Select the text and copy it by hand.', 'error'); } },
		'restore-open': (el) => startRestore(el.dataset.id),
		'restore-change': async () => { const p = await pickFolder('Choose where to put the restored copy'); if (p) { const f = state.flow; f.parent = p; f.dest = null; showRestore(f); } },
		'restore-run': runRestore,
		'export-pick': async () => {
			const f = state.flow;
			const p = await pickSavePath('Save replay', `${safeName(state.folder.name)}.oake-replay`);
			if (p) { f.dest = p; showExport(); }
		},
		'export-run': runExport,
		'export-back': () => { state.flow.step = 'setup'; showExport(); },
		'protect-confirm': () => protectFolder(state.flow.path),
		'verify-pick': async () => { const p = await pickReplayFile(); if (p) verifyPath(p); },
		'close-modal': closeModal
	};

	document.addEventListener('click', (ev) => {
		if (state.menuOpen && !ev.target.closest('.fv-actions')) { state.menuOpen = false; renderFolder(); }
		const el = ev.target.closest('[data-action]');
		if (!el || el.tagName === 'INPUT') return;
		const fn = ACTIONS[el.dataset.action];
		if (fn) fn(el);
	});

	document.addEventListener('change', (ev) => {
		const t = ev.target;
		if (t.name === 'hours') setHours(Autosave.normalizeHours(t.value));
		else if (t.id === 'set-offline') setOffline(t.checked);
		else if (t.name === 'range' && state.flow?.kind === 'export') { state.flow.range = t.value; showExport(); }
		else if (t.id === 'ex-from') state.flow.from = t.value;
		else if (t.id === 'ex-to') state.flow.to = t.value;
		else if (t.dataset.action === 'only-problems') { state.flow.onlyProblems = t.checked; showVerify(); modal().querySelector('[data-action="only-problems"]')?.focus(); }
	});

	document.addEventListener('keydown', (ev) => {
		if (ev.key === 'Escape' && state.menuOpen) { state.menuOpen = false; renderFolder(); $('btn-menu')?.focus(); return; }
		const menu = ev.target.closest?.('.menu');
		if (menu && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
			ev.preventDefault();
			const items = [...menu.querySelectorAll('button')];
			const i = items.indexOf(document.activeElement);
			items[(i + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
		}
	});

	// Dialogs: block Escape and backdrop clicks while work is running.
	for (const id of ['modal', 'drawer']) {
		const d = $(id);
		d.addEventListener('cancel', (ev) => { if (id === 'modal' && state.busyModal) ev.preventDefault(); });
		d.addEventListener('click', (ev) => { if (ev.target === d && !(id === 'modal' && state.busyModal)) d.close(); });
		d.addEventListener('close', () => { if (id === 'modal') state.flow = null; });
	}

	// ----- Drag and drop ------------------------------------------------------

	const REPLAY_EXT = /\.(oake-replay|oake|zip)$/i;

	function handleDroppedPaths(paths) {
		hideDrop();
		const p = paths && paths[0];
		if (!p) return;
		if (REPLAY_EXT.test(p)) verifyPath(p);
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
		focusTimer = setTimeout(() => state.folder && snapshotQuiet(state.folder.path), 1500);
	}
	document.addEventListener('visibilitychange', onVisible);
	window.addEventListener('focus', onVisible);
	window.addEventListener('online', render);
	window.addEventListener('offline', render);

	setInterval(() => {
		if (!document.hidden && state.view === 'folder' && state.folder) snapshotQuiet(state.folder.path);
	}, SNAPSHOT_POLL_MS);
	setInterval(() => {
		if (state.view === 'folder') refreshStatus();
		else if (state.view === 'home' && !modal().open && document.activeElement === document.body) renderHome();
	}, 30_000);
	setInterval(() => { runSchedule(); }, SCHEDULER_TICK_MS);

	(async function boot() {
		render();
		await setupDragDrop();
		await loadFolders();
		runSchedule();
	})();
})();
