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
		view: 'home', // 'home' | 'folder'
		folders: null, // null = loading
		foldersError: null,
		cards: {}, // path -> { snaps: SnapshotSummary[] | null }
		info: {}, // path -> { publish, phase, problem, firstRun, syncedAt }
		folder: null, // see openFolder()
		menuOpen: false,
		hours: storedHours === null ? DEFAULT_HOURS : Autosave.normalizeHours(storedHours),
		offline: localStorage.getItem(KEY_OFFLINE) === 'true',
		publishDefault: localStorage.getItem(KEY_PUBLISH_DEFAULT) !== 'false',
		anchorLast: readJson(KEY_LAST, {}),
		manualLast: Number(localStorage.getItem(KEY_MANUAL_LAST)) || 0,
		busy: new Set(), // folders with a proof or publish running
		busyModal: false,
		flow: null // the dialog currently open: { kind, ... }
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
		open_public_record: 'open the public record',
		restore_snapshot: 'restore this version',
		export_replay: 'save the replay file',
		verify_replay: 'check that file',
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
		done: '<svg class="success-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="m7.5 12.5 3 3 6-6.5"/></svg>'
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
		return Status.folderStatus({
			exists: f ? f.exists : true,
			snaps: snapsOf(path) ?? null,
			publish: info.publish,
			phase: info.phase,
			problem: info.problem,
			offline: offlineNow(),
			hours: state.hours,
			nextProofAt: Status.nextProofAt(state.hours, state.anchorLast[path] || 0, Date.now())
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

	let cooldownTimer = null;
	function scheduleCooldownRefresh(untilMs) {
		clearTimeout(cooldownTimer);
		cooldownTimer = null;
		if (!untilMs) return;
		const delay = Math.max(250, untilMs - Date.now() + 100);
		cooldownTimer = setTimeout(() => {
			cooldownTimer = null;
			if (state.view === 'folder') refreshHead();
		}, delay);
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
		const link = rec && !compact
			? `<button class="link" type="button" data-action="open-record" data-seq="${esc(rec.seq)}" data-url="${esc(rec.url)}">See the public record ↗</button>`
			: '';
		const retry = !compact && info.problem && !info.phase && !offlineNow()
			? ` <button class="btn" type="button" data-action="retry-folder" data-path="${esc(path)}">Try now</button>`
			: '';
		return `<p class="status tone-${esc(st.tone)}"><span class="dot" aria-hidden="true"></span><span>${esc(st.text)}</span></p>
			${st.sub ? `<p class="status-sub">${esc(st.sub)}${retry}</p>` : retry ? `<p class="status-sub">${retry}</p>` : ''}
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
		else renderFolder(focus);
	}

	/** Redraws whatever shows this folder's status, without losing focus or open panels. */
	function refreshFolderUI(path) {
		if (state.view === 'home') {
			if (!modal().open && !$('main').contains(document.activeElement)) renderHome();
			else {
				const el = document.querySelector(`.card[data-path="${CSS.escape(path)}"] .card-status`);
				if (el) el.innerHTML = statusBlock(path, { compact: true });
			}
		} else if (state.folder?.path === path) {
			refreshHead();
			renderTimeline();
		}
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
					<button class="icon-btn" type="button" id="btn-menu" data-action="menu" aria-label="More actions" aria-haspopup="menu" aria-expanded="${state.menuOpen}">${ICON.more}</button>
					${state.menuOpen ? menuHtml() : ''}
				</div>
			</div>
			<div id="fv-status" aria-live="polite">${headHtml(fv)}</div>
			<div id="notices">${noticesHtml(fv)}</div>
			<h2 class="section">Versions</h2>
			<p class="small muted intro">OAKe saves a version whenever files change, while the app is open. Open one to see what changed or to get it back.</p>
			<div id="timeline"></div>
		</div>`, focus);
		renderTimeline(true);
	}

	function headHtml(fv) {
		const info = infoOf(fv.path);
		if (info.firstRun) return firstRunSteps(fv.path);
		const pn = proveNowOf(fv.path);
		scheduleCooldownRefresh(pn.cooldownUntil);
		return `<div class="fv-status-row">
			<div class="fv-status-main">${statusBlock(fv.path)}</div>
			<div class="fv-prove">
				<button class="btn" type="button" data-action="prove-now" data-path="${esc(fv.path)}" ${pn.disabled ? 'disabled' : ''}>Prove now</button>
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
	}

	function menuHtml() {
		const path = state.folder.path;
		const info = infoOf(path);
		const pn = proveNowOf(path);
		const publishItem = info.publish === true
			? '<button role="menuitem" type="button" data-action="publish-off">Stop publishing proofs</button>'
			: '<button role="menuitem" type="button" data-action="publish-on">Publish proofs publicly…</button>';
		return `<div class="menu" role="menu" aria-label="Folder actions">
			<button role="menuitem" type="button" data-action="prove-now" data-path="${esc(path)}" ${pn.disabled ? 'disabled' : ''}>Prove now</button>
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
		return (snaps || []).map((s) => `${s.id}:${s.proof.state}:${s.proof.anchored_at || ''}:${s.proof.public_seq ?? ''}`).join('|');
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
			: `Proven to exist by ${esc(fmtShort(p.anchored_at))}.`;
		return `${list}<p class="anchor-line">${anchorLine}</p>
			<div class="panel-actions">
				<button class="btn" type="button" data-action="restore-open" data-id="${esc(s.id)}">Restore this version</button>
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
	}

	async function openFolder(path) {
		const known = state.folders?.find((f) => f.path === path);
		state.view = 'folder';
		state.menuOpen = false;
		state.folder = {
			path, name: known?.name || baseName(path), snaps: state.cards[path]?.snaps || null,
			status: state.cards[path]?.snaps ? 'ready' : 'loading', error: null,
			shownDays: DAYS_PER_PAGE, expanded: null, changes: {}, notice: null, renderedSig: null
		};
		render(true);
		await refreshSnaps(path);
		saveQuiet(path);
	}

	/** Reloads a folder's versions, wherever they are shown. */
	async function refreshSnaps(path) {
		try {
			const snaps = await call('list_snapshots', { path });
			state.cards[path] = { snaps };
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
		if (state.busy.has(path)) return;
		if (showPhase) setPhase(path, 'saving');
		try {
			const res = await call('snapshot_workspace', { path });
			if (res.created || showPhase) await refreshSnaps(path);
			if (state.folder?.path === path && state.folder.notice) { state.folder.notice = null; refreshHead(); }
		} catch (err) {
			if (state.folder?.path === path && !state.folder.notice) { state.folder.notice = err.message; refreshHead(); }
		} finally {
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
			if (state.folder?.path === path) {
				const target = $('fv-oak') || $('fv-status');
				Whimsy.ringRipple(target);
				Whimsy.burstLeaves(target, { count: manual ? 10 : 5, acorns: manual ? 2 : 0 });
			}
			if (manual) {
				const latest = Status.newestProven(snapsOf(path));
				const whenLabel = latest?.proof?.anchored_at ? fmtShort(latest.proof.anchored_at) : '';
				const prefix = whenLabel ? `Proven ${whenLabel}.` : 'Proven.';
				const btcLater = anchorRes?.ots_status === 'provisional'
					? ' Bitcoin couldn’t be submitted yet — OAKe will try again later.'
					: '';
				if (info.publish === true) {
					if (info.problem?.step === 'publish') {
						const retryTime = info.problem.retryAt ? fmtClock(new Date(info.problem.retryAt).toISOString()) : '';
						outcome = {
							kind: 'info',
							text: retryTime
								? `${prefix} Not published yet — OAKe will try again around ${retryTime}.`
								: `${prefix} Not published yet — OAKe will try again later.`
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

	/** Publishes proofs not yet on the ledger, and reads Bitcoin progress back. */
	async function publishSteps(path) {
		const info = infoOf(path);
		if (offlineNow() || info.publish !== true) return;
		setPhase(path, 'publishing');
		try {
			const r = await call('sync_proofs', { path, offline: offlineNow() });
			info.publish = r.publish ?? info.publish;
			info.syncedAt = Date.now();
			if (r.problem) {
				info.problem = { step: 'publish', kind: r.problem.kind, message: r.problem.message, retryAt: Status.retryAt(r.problem, Date.now()) };
			} else if (info.problem?.step === 'publish') {
				info.problem = null;
			}
		} catch (err) {
			info.problem = { step: 'publish', kind: 'busy', message: '', retryAt: Status.retryAt(null, Date.now()) };
			console.debug('[oake] publishing failed', err);
		}
		await refreshSnaps(path);
	}

	async function publishFolder(path) {
		if (state.busy.has(path)) return;
		state.busy.add(path);
		try { await publishSteps(path); }
		finally { state.busy.delete(path); setPhase(path, null); }
	}

	function needsPublishing(path) {
		const info = infoOf(path);
		if (info.publish !== true) return false;
		const snaps = snapsOf(path) || [];
		const proven = snaps.filter((s) => s.proof.state === 'timestamped' || s.proof.state === 'confirmed');
		const unpublished = proven.some((s) => s.proof.public_seq == null);
		const waiting = proven.some((s) => s.proof.state !== 'confirmed');
		if (info.problem?.step === 'publish' && Date.now() < info.problem.retryAt) return false;
		return unpublished || (waiting && Date.now() - info.syncedAt >= SYNC_EVERY_MS);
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
		await openFolder(path);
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

	function offerProtect(path) {
		const name = baseName(path);
		if (state.folders?.some((f) => f.path === path)) return openFolder(path);
		state.flow = { kind: 'protect', path };
		showModal(dlg(`Protect “${name}”?`,
			`<div class="pathbox">${esc(path)}</div>
			<p>OAKe will keep every version of this folder and prove when each one existed. Your files stay on this computer.</p>
			<p>${esc(PUBLIC_SENTENCE)}</p>
			<label class="opt"><input type="checkbox" id="protect-publish" ${state.publishDefault ? 'checked' : ''}> Publish proofs publicly for this folder</label>
			${offlineNow() ? '<p class="small muted">You are offline, so OAKe will only save versions for now. Proofs follow when you are back online.</p>' : ''}`,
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
			if (p.public_url) {
				explain += `<p>${p.state === 'confirmed'
					? 'The public ledger checked its Bitcoin proof.'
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
			rows.push(['Bitcoin', p.state === 'confirmed' && p.btc_block != null ? `Block ${p.btc_block}, checked by the public ledger` : p.public_seq != null ? 'Waiting for confirmation' : 'Shown only for published proofs']);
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
		$('drawer').showModal();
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
			f.result = await call('restore_snapshot', { path: state.folder.path, snapshot_id: f.id, destination: f.dest });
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

	// ----- Check a file -------------------------------------------------------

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
			return;
		}
		const list = r.snapshots || [];
		const bad = list.filter((s) => !s.ok).length;
		const rows = (f.onlyProblems ? list.filter((s) => !s.ok) : list).map((s) => `<li>
			<span class="vmark ${s.ok ? '' : 'bad'}">${s.ok ? ICON.check : ICON.cross}</span>
			<span class="grow"><span>Version ${esc(s.sequence)}</span><span class="sr-only">${s.ok ? ' passed' : ' failed'}</span>${s.ok ? '' : `<div class="why">${esc(s.reason || 'This version doesn’t match its record.')}</div>`}</span>
			${chip(s.proof_state === 'confirmed' ? 'timestamped' : s.proof_state)}</li>`).join('');
		showModal(dlg(f.name,
			`<p class="verdict ${r.ok ? '' : 'bad'}" role="status">${esc(r.ok ? `Every version checks out (${plural(list.length, 'version')}).` : `${plural(bad, 'version')} didn’t check out.`)}</p>
			${bad ? `<label class="opt"><input type="checkbox" data-action="only-problems" ${f.onlyProblems ? 'checked' : ''}> Show only problems</label>` : ''}
			<ul class="vlist" tabindex="0" aria-label="Versions">${rows || '<li class="muted">No versions in this file.</li>'}</ul>`, close));
		if (r.ok) {
			Whimsy.ringRipple(modal());
			Whimsy.burstLeaves(modal(), { count: 7, acorns: 1 });
		}
	}

	// ----- Settings -----------------------------------------------------------

	function showSettings() {
		const labels = { 1: 'Every hour', 6: 'Every 6 hours', 12: 'Every 12 hours', 24: 'Every day', 0: 'Off' };
		const order = [1, 6, 12, 24, 0];
		state.flow = { kind: 'settings' };
		showModal(dlg('Settings',
			`<fieldset><legend>How often to prove new versions</legend>${order.map((h) => `<label class="opt"><input type="radio" name="hours" value="${h}" ${state.hours === h ? 'checked' : ''}> ${labels[h]}</label>`).join('')}</fieldset>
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
			scheduleCooldownRefresh(null); state.view = 'home'; state.folder = null; state.menuOpen = false; render(true); loadFolders();
		},
		'rustle-oak': (el) => Whimsy.rustle(el, { count: 8, acorns: 1 }),
		breeze: (el) => { Whimsy.rustle(el, { count: 4, acorns: 0 }); Whimsy.breezeShower(11); },
		'choose-folder': chooseFolder,
		'reload-folders': loadFolders,
		'open-folder': (el) => openFolder(el.dataset.path),
		'open-missing': (el) => {
			const f = state.folders.find((x) => x.path === el.dataset.path);
			state.flow = { kind: 'missing', path: f.path };
			showModal(dlg('Can’t find this folder',
				`<p><strong>${esc(f.name)}</strong> isn’t at its usual place. It may have been moved or renamed. Move it back to see its versions again, or stop protecting it.</p><div class="pathbox">${esc(f.path)}</div>`,
				`<button class="btn" type="button" data-action="close-modal">Close</button><button class="btn danger" type="button" data-action="stop-run" data-autofocus>Stop protecting</button>`));
		},
		menu: () => { state.menuOpen = !state.menuOpen; renderFolder(); if (state.menuOpen) document.querySelector('.menu button:not([disabled])')?.focus(); else $('btn-menu')?.focus(); },
		'prove-now': (el) => proveNow(el.dataset.path),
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
		settings: () => { state.menuOpen = false; if (state.view === 'folder') renderFolder(); showSettings(); },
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
		'check-pick': async () => { const p = await pickCheckFile(); if (p) verifyPath(p); },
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
		else if (t.id === 'set-whimsy') { Whimsy.setEnabled(t.checked); if (t.checked) Whimsy.burstLeaves(t, { count: 6, acorns: 1 }); }
		else if (t.id === 'set-publish-default') { state.publishDefault = t.checked; localStorage.setItem(KEY_PUBLISH_DEFAULT, String(t.checked)); }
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
			const items = [...menu.querySelectorAll('button:not([disabled])')];
			if (!items.length) return;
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
