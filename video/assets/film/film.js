/* OAKe Desktop explainer: one paused GSAP timeline, seeked frame by frame by HyperFrames.
   Every visible change is a tween at an absolute time; nothing reads the clock. */
(() => {
	'use strict';

	const $ = (s, r = document) => (typeof s === 'string' ? r.querySelector(s) : s);
	const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
	const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
	const W = globalThis.OakeWhimsy;

	// Icons: the first group is copied from desktop/ui/app.js (ICON); the rest are drawn for the video.
	const ICON = {
		chevron: '<svg class="snap-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
		back: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 6-6 6 6 6"/></svg>',
		more: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
		check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>',
		play: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5.5v13l11-6.5z"/></svg>',
		prev: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 6-6 6 6 6"/></svg>',
		next: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
		first: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6v12M18 6l-6 6 6 6"/></svg>',
		last: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6v12M6 6l6 6-6 6"/></svg>',
		rehash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
		search: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>',
		palette: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 0 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.4 0-1.1.9-2 2-2h2.3A4.7 4.7 0 0 0 22 9.6C22 5.9 17.5 3 12 3Z"/><circle cx="7.5" cy="10.5" r="1" fill="currentColor"/><circle cx="10.5" cy="7.5" r="1" fill="currentColor"/><circle cx="15" cy="7.5" r="1" fill="currentColor"/><circle cx="17.5" cy="11" r="1" fill="currentColor"/></svg>',
		gear: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>',
		key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 3 2 2m-4-1 2 2"/></svg>',
		cursor: '<svg class="cursor-svg" width="30" height="30" viewBox="0 0 24 24"><path d="M3 2.5 19.5 12l-7.2 1.6L9 20.8z" fill="#0f172a" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>',
		bigfolder: '<svg viewBox="0 0 64 52"><path d="M4 8a4 4 0 0 1 4-4h16l5 5h27a4 4 0 0 1 4 4v3H4z" fill="#5aa7ee"/><rect x="4" y="13" width="56" height="35" rx="4" fill="#79bdf7"/><rect x="4" y="13" width="56" height="4" fill="#9ccffb"/></svg>',
		zip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M14 2v6h6"/><path d="M10 6h1M10 9h1M10 12h1M10 15h1"/></svg>',
		doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M14 2v6h6M8 13h8M8 17h6"/></svg>',
		rings: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="24" cy="24" r="19"/><circle cx="24" cy="24" r="13.5"/><circle cx="24.5" cy="24.5" r="8"/><circle cx="25" cy="25" r="3" fill="currentColor"/></svg>',
		stamp: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="16" cy="24" r="10"/><circle cx="32" cy="24" r="10"/><path d="M16 19v5l3 2M32 19v5l3 2"/></svg>',
		merkle: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M24 12v8M14 28l10-8 10 8M9 38l5-10 5 10M29 38l5-10 5 10"/><circle cx="24" cy="9" r="3.4" fill="currentColor"/><circle cx="9" cy="39" r="2.4" fill="currentColor"/><circle cx="19" cy="39" r="2.4" fill="currentColor"/><circle cx="29" cy="39" r="2.4" fill="currentColor"/><circle cx="39" cy="39" r="2.4" fill="currentColor"/></svg>',
		block: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M24 5 41 14v20L24 43 7 34V14z"/><path d="M7 14l17 9 17-9M24 23v20"/><text x="24" y="21" font-family="Space Grotesk, sans-serif" font-size="9" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none" transform="translate(0 -5)">₿</text></svg>'
	};

	function oakSvg(spec) {
		const [kind, a, b] = spec.split(':');
		if (kind === 'hero') return W.heroOakSvg(a === 'compact');
		if (kind === 'drop') return W.dropOakSvg();
		if (kind === 'seal') return W.treeRingSealSvg(a);
		if (kind === 'done') return W.doneMarkSvg();
		if (kind === 'acorn') return W.ACORN_SVG;
		if (kind === 'stage') {
			const stage = a === 'ancient'
				? { key: 'ancient', label: 'Mighty oak', rings: 24, confirmed: b === 'rooted' }
				: { key: 'sapling', label: 'Sprouting oak', rings: 4, confirmed: false };
			return W.stageOakSvg(stage, { large: b === 'lg' });
		}
		return '';
	}

	// ----- Fill reusable markup (untimed content only) --------------------------------------

	function fill() {
		const tpl = (id) => $(id).content.cloneNode(true);
		$$('[data-slot="topbar"]').forEach((el) => el.replaceWith(tpl('#tpl-topbar')));
		$('#scr-home').appendChild(tpl('#tpl-home'));
		const skins = $('#skins');
		for (const t of ['light', 'dark', 'parchment', 'forest', 'midnight']) {
			const s = document.createElement('div');
			s.className = 'skin skin-copy theme-' + t;
			s.id = 'skin-' + t;
			s.appendChild(tpl('#tpl-topbar'));
			const screens = document.createElement('div');
			screens.className = 'screens';
			const main = document.createElement('main');
			main.className = 'screen shown';
			main.appendChild(tpl('#tpl-home'));
			screens.appendChild(main);
			s.appendChild(screens);
			s.appendChild(tpl('#tpl-themepop'));
			s.querySelector('.theme-pop-item[data-t="' + t + '"]').setAttribute('aria-checked', 'true');
			s.querySelector('.cs-saved').classList.add('off');
			s.querySelector('.cs-confirmed').classList.add('on');
			s.querySelector('.card-oak').dataset.oak = 'stage:ancient:rooted';
			skins.appendChild(s);
		}
		$$('[data-oak]').forEach((el) => { el.innerHTML = oakSvg(el.dataset.oak); });
		$$('i[data-icon]').forEach((el) => { el.outerHTML = ICON[el.dataset.icon] || ''; });
		$$('.type').forEach((el) => {
			el.innerHTML = [...el.dataset.type].map((c) => `<span class="ch">${esc(c)}</span>`).join('');
		});
	}

	// ----- Geometry: measured once, before any tween moves anything -------------------------

	let S = 1;
	let C0 = null;
	function P(sel, ax = 0.5, ay = 0.5) {
		const el = $(sel);
		if (!el) throw new Error('film.js: nothing matches ' + sel);
		const r = el.getBoundingClientRect();
		return { x: (r.left + r.width * ax - C0.left) / S, y: (r.top + r.height * ay - C0.top) / S };
	}

	// Deterministic pseudo-hex for the scrolling fingerprint.
	function mulberry32(a) {
		return () => {
			a |= 0; a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const hexAt = (step) => {
		const r = mulberry32(step * 7919 + 13);
		let s = '';
		for (let i = 0; i < 40; i++) s += '0123456789abcdef'[Math.floor(r() * 16)];
		return `sha256:${s}`;
	};
	const FINAL_HEX = 'sha256:0fake0c4f9e2b7a1d5c3e8f60b4a2d9c7e1f3e9d1';

	function build() {
		C0 = $('#cam').getBoundingClientRect();
		S = C0.width / 1920;

		// Points in camera space (stage pixels at 1920×1080).
		const pt = {
			hook: P('#hook-editor'),
			win: P('#app1'),
			chk: P('#opt-publish .v-check'),
			modalProtect: P('#m-protect-box'),
			protectBtn: P('#btn-protect'),
			card: P('#scr-home .card'),
			prove: P('#btn-prove'),
			statusRow: P('#fv-status'),
			snaps: P('#snaps', 0.5, 0.15),
			replayBtn: P('#btn-replay'),
			track0: P('#rp-track', 0, 0.5),
			track1: P('#rp-track', 1, 0.5),
			player: P('.rp-player', 0.5, 0.9),
			restoreBtn: P('#btn-restore'),
			restoreRun: P('#btn-restore-run'),
			r4: P('#r4-head', 0.35, 0.5),
			record: P('#btn-record'),
			saveProof: P('#btn-save-proof'),
			saveCert: P('#btn-save-cert'),
			win2: P('#app2'),
			verify: P('#m-verify-box', 0.5, 0.45),
			themeBtn: P('#skin-light .theme-btn'),
			popItem: (t) => P('#skin-light .theme-pop-item[data-t="' + t + '"]', 0.35, 0.5)
		};
		const rowH = $('#r1').offsetHeight;
		const trackW = $('#rp-track').offsetWidth;

		const tl = gsap.timeline({ paused: true });
		const OUT = 'power3.out';
		const INOUT = 'power2.inOut';
		const SPRING = 'back.out(1.7)';

		const show = (el, t, d = 0.3, extra = {}) => tl.to(el, { opacity: 1, duration: d, ease: OUT, ...extra }, t);
		const hide = (el, t, d = 0.3, extra = {}) => tl.to(el, { opacity: 0, duration: d, ease: 'power1.out', ...extra }, t);
		const swap = (from, to, t, d = 0.25) => { hide(from, t, d); show(to, t, d); };
		const pop = (el, t, from = 0.6) => {
			tl.set(el, { scale: from, opacity: 0 }, t);
			tl.to(el, { scale: 1, opacity: 1, duration: 0.45, ease: SPRING }, t);
		};
		const type = (sel, t, cps = 24) => {
			const chars = $$(sel + ' .ch');
			tl.to(chars, { opacity: 1, duration: 0.01, stagger: 1 / cps, ease: 'none' }, t);
			return t + chars.length / cps;
		};

		// Camera: scale s around a point p, so p lands in the middle of the stage.
		const camAt = (t, d, p, s, ease = INOUT) => tl.to('#cam', { x: 960 - s * p.x, y: 540 - s * p.y, scale: s, duration: d, ease }, t);
		const camReset = (t, d, x = 0, ease = INOUT) => tl.to('#cam', { x, y: 0, scale: 1, duration: d, ease }, t);

		// Cursor.
		const to = (p, t, d = 0.6, ease = INOUT) => tl.to('#cursor-inner', { x: p.x, y: p.y, duration: d, ease }, t);
		const press = (t) => tl.to('#cursor-inner .cursor-svg', { scale: 0.82, duration: 0.08, transformOrigin: '0 0' }, t);
		const release = (t) => tl.to('#cursor-inner .cursor-svg', { scale: 1, duration: 0.14, transformOrigin: '0 0' }, t);
		const click = (t) => {
			press(t); release(t + 0.1);
			tl.set('#click-ring', { scale: 0.3, opacity: 0.85 }, t);
			tl.to('#click-ring', { scale: 1.5, opacity: 0, duration: 0.45, ease: 'power2.out' }, t);
		};
		const capIn = (n, t) => tl.to('#cap-' + n + '-in', { opacity: 1, y: 0, duration: 0.5, ease: OUT }, t);
		const capOut = (n, t) => tl.to('#cap-' + n + '-in', { opacity: 0, duration: 0.3 }, t);

		// ----- Initial states -------------------------------------------------------------
		gsap.set('#cam', { transformOrigin: '0 0', x: 0, y: 0, scale: 1 });
		gsap.set('#hook-inner', { opacity: 1, y: 0, scale: 0.985, transformOrigin: '50% 50%' });
		gsap.set('#win-inner', { opacity: 0, scale: 0.96, transformOrigin: '50% 50%' });
		gsap.set('#scr-empty', { opacity: 1 });
		gsap.set('#cursor-inner', { x: 780, y: 990, opacity: 0 });
		gsap.set('#drag-folder-inner', { x: 520, y: 740, opacity: 0, scale: 0.8 });
		gsap.set('#m-protect-box', { scale: 0.94, y: 10 });
		gsap.set('#chk-on', { opacity: 0, scale: 0.5 });
		gsap.set('#scr-home .card', { opacity: 0, scale: 0.6, y: 40 });
		gsap.set('#mini-inner', { opacity: 0, y: 30 });
		gsap.set('#menubar-inner', { opacity: 0, y: -40 });
		gsap.set(['#mb-tip', '#notif'], { opacity: 0 });
		gsap.set('#notif', { x: 40 });
		gsap.set('#snaps', { y: -3 * rowH });
		gsap.set(['#r2', '#r3', '#r4'], { opacity: 0 });
		gsap.set('#st-link', { opacity: 0 });
		gsap.set('#pl-inner', { opacity: 0 });
		gsap.set('#pl-root', { scaleX: 0, transformOrigin: '0 50%' });
		gsap.set('.pl-file', { opacity: 0, y: 12 });
		gsap.set('.pl-lit', { opacity: 0, scale: 0.7 });
		gsap.set(['#pl-sig', '#pl-sealed', '#pl-hex'], { opacity: 0 });
		gsap.set('.pl-tsa', { opacity: 0, y: 10 });
		gsap.set('.pl-token', { opacity: 0 });
		gsap.set('#pl-skip', { opacity: 0, scale: 0.92 });
		gsap.set('#pv-inner', { opacity: 0 });
		gsap.set('.pv-hash', { opacity: 0, scale: 0.4 });
		gsap.set('.rp-fhash', { opacity: 0, scale: 0.4 });
		gsap.set('#rp-fill', { scaleX: 0, transformOrigin: '0 50%' });
		gsap.set('#rp-thumb', { x: 0 });
		gsap.set(['#m-restore-box', '#m-cert-box', '#m-verify-box'], { scale: 0.94, y: 10 });
		gsap.set('#d-proof-box', { x: 80 });
		gsap.set('#zip-inner', { opacity: 0, scale: 0.6 });
		gsap.set('#cert-inner', { opacity: 0, y: 140, rotation: -3 });
		gsap.set('#win2-inner', { opacity: 1 });
		gsap.set('#win2-label-inner', { opacity: 0, y: -10 });
		gsap.set('#vmark', { scale: 0.4 });
		gsap.set('#v-ripple', { opacity: 0, scale: 0.2 });
		gsap.set('#skins', { opacity: 0 });
		gsap.set('.skin-copy:not(#skin-light)', { clipPath: 'inset(0 100% 0 0)' });
		gsap.set('#skin-light .v-pop', { opacity: 0, y: -6 });
		gsap.set('.badge', { opacity: 0, y: 16 });
		gsap.set('#flash-inner', { opacity: 0 });
		gsap.set('#outro-inner', { opacity: 0 });
		gsap.set('#outro-acorn', { scale: 0, opacity: 1, transformOrigin: '50% 60%' });
		gsap.set('#outro-oak', { scaleY: 0.15, scaleX: 0.4, opacity: 0, transformOrigin: '50% 100%' });
		gsap.set(['#outro-word', '#outro-tag', '#outro-sub'], { opacity: 0, y: 18 });
		gsap.set('.cap-in', { opacity: 0, y: 14 });

		// ===== 1. Hook (0–6 s) ==============================================================
		tl.to('#hook-inner', { scale: 1, duration: 0.9, ease: OUT }, 0);
		camAt(0, 4.4, { x: pt.hook.x, y: pt.hook.y + 30 }, 1.05, 'sine.inOut');
		const typed = type('#hook-type', 0.7, 22);
		swap('#hook-edited', '#hook-saved', typed + 0.15);
		tl.to('#hook-caret', { opacity: 0, duration: 0.01, repeat: 5, yoyo: true, repeatDelay: 0.42 }, typed);
		show('#cap-1-in', 2.0, 0.2, { y: 0 });
		type('#cap-1-type', 2.1, 26);
		tl.to('#hook-inner', { opacity: 0, y: -12, scale: 0.97, duration: 0.6, ease: 'power2.in' }, 4.6);
		tl.to('#win-inner', { opacity: 1, scale: 1, duration: 0.8, ease: OUT }, 4.9);
		camReset(4.6, 1.0);
		capOut(1, 5.65);

		// ===== 2. Protect a folder (6–16 s) =================================================
		capIn(2, 6.4);
		show('#cursor-inner', 5.9, 0.3);
		show('#drag-folder-inner', 6.0, 0.35, { scale: 1 });
		to({ x: 545, y: 770 }, 6.0, 0.6);
		press(6.7);
		const dropAt = { x: pt.win.x, y: pt.win.y + 190 };
		tl.to('#drag-folder-inner', { x: dropAt.x - 25, y: dropAt.y - 30, rotation: 4, duration: 1.2, ease: INOUT }, 6.9);
		to(dropAt, 6.9, 1.2);
		show('#drop1', 7.5, 0.3);
		release(8.2);
		tl.to('#drag-folder-inner', { scale: 0.3, opacity: 0, duration: 0.3, ease: 'power2.in' }, 8.2);
		hide('#drop1', 8.4, 0.3);
		show('#m-protect', 8.6, 0.3);
		tl.to('#m-protect-box', { scale: 1, y: 0, duration: 0.5, ease: SPRING }, 8.6);
		camAt(9.0, 1.0, pt.modalProtect, 1.32);
		to(pt.chk, 9.6, 0.8);
		click(10.5);
		tl.to('#chk-on', { opacity: 1, scale: 1, duration: 0.35, ease: SPRING }, 10.55);
		to(pt.protectBtn, 11.0, 0.7);
		click(11.8);
		camReset(11.7, 1.0);
		hide('#m-protect', 12.0, 0.3);
		hide('#scr-empty', 12.1, 0.3);
		show('#scr-home', 12.2, 0.3);
		tl.to('#scr-home .card', { opacity: 1, scale: 1, y: 0, duration: 0.8, ease: SPRING }, 12.5);
		to(pt.card, 13.4, 0.8);
		click(14.4);
		hide('#scr-home', 14.6, 0.35);
		show('#scr-folder', 14.7, 0.4);
		hide('#cursor-inner', 15.3, 0.3);
		capOut(2, 15.5);

		// ===== 3. It saves for you (16–26 s) ================================================
		capIn(3, 16.4);
		tl.to('#menubar-inner', { opacity: 1, y: 0, duration: 0.5, ease: OUT }, 16.0);
		show('#mb-tip', 16.8, 0.3);
		hide('#mb-tip', 19.6, 0.3);
		tl.to('#mini-inner', { opacity: 1, y: 0, duration: 0.6, ease: OUT }, 16.2);
		camAt(16.6, 1.4, { x: 960, y: 560 }, 1.08);
		const e1 = type('#mini-1', 17.0, 24);
		tl.to('#snaps', { y: -2 * rowH, duration: 0.5, ease: OUT }, e1 + 0.2);
		show('#r2', e1 + 0.3, 0.4);
		const e2 = type('#mini-2', 19.6, 24);
		tl.to('#snaps', { y: -1 * rowH, duration: 0.5, ease: OUT }, e2 + 0.3);
		show('#r3', e2 + 0.4, 0.4);
		show('#mini-3', 22.0, 0.3);
		tl.to('#snaps', { y: 0, duration: 0.5, ease: OUT }, 22.9);
		show('#r4', 23.0, 0.4);
		tl.to('#mini-inner', { opacity: 0, y: 20, duration: 0.4 }, 25.0);
		camReset(24.8, 1.0);
		capOut(3, 25.5);

		// ===== 4. Proof of time (26–44 s) ===================================================
		show('#cursor-inner', 25.4, 0.3);
		to(pt.prove, 25.6, 0.7);
		camAt(25.6, 1.0, { x: pt.statusRow.x, y: pt.statusRow.y }, 1.3);
		click(26.6);
		swap('#st-saved', '#st-getting', 26.7);
		hide('#cursor-inner', 27.1, 0.2);
		capIn(4, 27.6);
		show('#pl-inner', 27.2, 0.6);
		camReset(27.9, 0.01);

		// Files collapse into one fingerprint.
		tl.to('.pl-file', { opacity: 1, y: 0, duration: 0.4, stagger: 0.12, ease: OUT }, 27.8);
		const n1 = P('#pn-1 .pl-disc');
		$$('.pl-file').forEach((f, i) => {
			const r = P(f);
			tl.to(f, { x: n1.x - r.x, y: n1.y - r.y, scale: 0.2, opacity: 0, duration: 0.7, ease: 'power2.in' }, 28.5 + i * 0.14);
		});
		show('#pl-hex', 28.6, 0.2);
		const hex = { p: 0 };
		tl.to(hex, {
			p: 1, duration: 1.8, ease: 'none',
			onUpdate: () => { $('#pl-hex').textContent = hex.p >= 1 ? FINAL_HEX : hexAt(Math.floor(hex.p * 36)); }
		}, 28.6);
		tl.to('#pn-1 .pl-lit', { opacity: 1, scale: 1, duration: 0.45, ease: SPRING }, 30.4);

		// Signed with your key.
		tl.to('#pl-root', { scaleX: 0.25, duration: 0.6, ease: INOUT }, 30.6);
		show('#pl-sig', 31.3, 0.3);
		tl.to('#pn-2 .pl-lit', { opacity: 1, scale: 1, duration: 0.45, ease: SPRING }, 32.1);

		// Two timestamp authorities.
		tl.to('#pl-root', { scaleX: 0.5, duration: 0.6, ease: INOUT }, 32.4);
		tl.to('.pl-tsa', { opacity: 1, y: 0, duration: 0.4, stagger: 0.1, ease: OUT }, 32.9);
		show('#pl-sealed', 33.3, 0.3);
		const n3 = P('#pn-3 .pl-disc', 0.5, 0);
		const eu = P('#tsa-eu', 0.5, 1);
		const us = P('#tsa-us', 0.5, 1);
		const tok = (id, a, b, t) => {
			tl.set(id, { x: a.x, y: a.y, opacity: 1 }, t);
			tl.to(id, { x: b.x, y: b.y, duration: 0.6, ease: INOUT }, t);
			tl.to(id, { opacity: 0, duration: 0.15 }, t + 0.6);
		};
		tok('#tok-eu-out', n3, eu, 33.3);
		tok('#tok-us-out', n3, us, 33.4);
		tl.to('.pl-tsa', { borderColor: 'var(--oak-sage)', duration: 0.2, stagger: 0.1 }, 33.9);
		tok('#tok-eu-in', eu, n3, 34.1);
		tok('#tok-us-in', us, n3, 34.2);
		tl.to('#pn-3 .pl-lit', { opacity: 1, scale: 1, duration: 0.45, ease: SPRING }, 34.8);
		swap('#pl-st-getting', '#pl-st-proven', 35.0, 0.3);
		swap('#st-getting', '#st-proven', 35.0, 0.01);
		show('#st-link', 35.0, 0.01);
		swap('#r4-c-saved', '#r4-c-proven', 35.0, 0.01);
		swap('#r4-n-saved', '#r4-n-proven', 35.0, 0.01);

		// OpenTimestamps batch.
		tl.to('#pl-root', { scaleX: 0.75, duration: 0.6, ease: INOUT }, 35.3);
		tl.to('#pn-4 .pl-disc', { scale: 1.08, duration: 0.3, yoyo: true, repeat: 1, ease: 'sine.inOut' }, 36.0);
		tl.to('#pn-4 .pl-lit', { opacity: 1, scale: 1, duration: 0.45, ease: SPRING }, 36.7);

		// Hours later: Bitcoin.
		tl.to('#pl-skip', { opacity: 1, scale: 1, duration: 0.4, ease: OUT }, 37.2);
		tl.to('#hand-m', { rotation: 1440, duration: 1.7, ease: 'power1.inOut' }, 37.3);
		tl.to('#hand-h', { rotation: 120, duration: 1.7, ease: 'power1.inOut' }, 37.3);
		swap('#mb-time-a', '#mb-time-b', 38.2, 0.3);
		tl.to('#pl-skip', { opacity: 0, scale: 0.96, duration: 0.35 }, 39.0);
		tl.to('#pl-root', { scaleX: 1, duration: 0.6, ease: INOUT }, 39.4);
		tl.to('#pn-5 .pl-lit', { opacity: 1, scale: 1, duration: 0.45, ease: SPRING }, 40.2);
		swap('#pl-st-proven', '#pl-st-confirmed', 40.45, 0.3);
		tl.to('#notif', { opacity: 1, x: 0, duration: 0.45, ease: OUT }, 40.8);
		tl.to('#notif', { opacity: 0, duration: 0.4 }, 43.4);

		// Back to the folder: confirmed.
		swap('#st-proven', '#st-confirmed', 41.5, 0.01);
		swap('#r4-c-proven', '#r4-c-confirmed', 41.5, 0.01);
		swap('#r4-n-proven', '#r4-n-confirmed', 41.5, 0.01);
		hide('#pl-inner', 41.6, 0.6);
		tl.set('#cursor-inner', { x: pt.prove.x + 120, y: pt.prove.y + 90 }, 41.9);
		show('#cursor-inner', 42.2, 0.3);
		to(pt.prove, 42.3, 0.6);
		camAt(42.2, 1.0, { x: pt.statusRow.x, y: pt.statusRow.y }, 1.22);
		camReset(43.3, 0.7);
		hide('#cursor-inner', 43.5, 0.3);
		capOut(4, 43.5);

		// ===== 5. Private by design (44–52 s) ===============================================
		capIn(5, 44.4);
		show('#pv-inner', 44.0, 0.5);
		const wallX = P('#pv-wall').x;
		['#pv-f0', '#pv-f1', '#pv-f2'].forEach((f, i) => {
			const r = P(f, 1, 0.5);
			const t = 45.0 + i * 0.35;
			tl.to(f, { x: wallX - r.x - 8, duration: 0.5, ease: 'power2.in' }, t);
			tl.to('#pv-wall', { boxShadow: '0 0 0 6px rgba(224,69,40,0.25), 0 0 40px rgba(224,69,40,0.35)', duration: 0.1 }, t + 0.5);
			tl.to('#pv-wall', { boxShadow: '0 0 0 0px rgba(224,69,40,0), 0 0 24px rgba(77,124,91,0.25)', duration: 0.22 }, t + 0.6);
			tl.to(f, { x: 0, duration: 0.7, ease: 'back.out(2.2)' }, t + 0.5);
		});
		const hashStart = P('#pv-hash');
		tl.to('#pv-hash', { opacity: 1, scale: 1, duration: 0.4, ease: SPRING }, 46.9);
		tl.to('#pv-hash', { x: wallX - hashStart.x + 70, duration: 1.1, ease: INOUT }, 47.3);
		tl.to('#pv-wall', { boxShadow: '0 0 0 6px rgba(77,124,91,0.3), 0 0 40px rgba(77,124,91,0.45)', duration: 0.2 }, 47.85);
		const through = { x: wallX + 70, y: hashStart.y };
		['#pv-h1', '#pv-h2', '#pv-h3'].forEach((h, i) => {
			const from = P(h);
			const dest = P('#pv-d' + (i + 1), 0, 0.5);
			tl.set(h, { x: through.x - from.x, y: through.y - from.y }, 48.3);
			tl.to(h, { opacity: 1, scale: 1, duration: 0.2 }, 48.3);
			tl.to(h, { x: dest.x - from.x - 10, y: dest.y - from.y, duration: 0.6, ease: INOUT }, 48.4 + i * 0.08);
			tl.to(h, { opacity: 0, scale: 0.5, duration: 0.2 }, 49.0 + i * 0.08);
			tl.to('#pv-d' + (i + 1), { borderColor: 'var(--oak-sage)', backgroundColor: 'rgba(77,124,91,0.10)', duration: 0.3 }, 49.0 + i * 0.08);
		});
		tl.to('#pv-hash', { opacity: 0, duration: 0.2 }, 48.3);
		hide('#pv-inner', 51.6, 0.4);
		capOut(5, 51.6);

		// ===== 6. Replay (52–64 s) ==========================================================
		capIn(6, 52.4);
		tl.set('#cursor-inner', { x: pt.replayBtn.x - 160, y: pt.replayBtn.y + 120 }, 51.7);
		show('#cursor-inner', 51.8, 0.3);
		to(pt.replayBtn, 52.0, 0.6);
		click(52.7);
		hide('#scr-folder', 52.9, 0.35);
		show('#scr-replay', 53.0, 0.35);
		const ticks = (t) => tl.to('.rp-fhash', { opacity: 1, scale: 1, duration: 0.3, stagger: 0.12, ease: SPRING }, t);
		const unticks = (t) => tl.to('.rp-fhash', { opacity: 0, scale: 0.4, duration: 0.08 }, t);
		ticks(53.6);
		// Scroll the replay page so the player, checks, files and diff all fit.
		const SCROLL = 210;
		const dy = SCROLL * 0.933334;
		const tr0 = { x: pt.track0.x, y: pt.track0.y - dy };
		const tr1 = { x: pt.track1.x, y: pt.track1.y - dy };
		tl.to('#scr-replay .page', { y: -SCROLL, duration: 0.9, ease: INOUT }, 53.3);
		camAt(53.4, 1.0, { x: 960, y: pt.player.y - dy + 120 }, 1.1);
		to(tr0, 54.0, 0.5);
		press(54.6);
		const frames = [
			{ t: 54.8, i: 1 },
			{ t: 56.3, i: 2 },
			{ t: 57.8, i: 3 }
		];
		for (const { t, i } of frames) {
			const x = trackW * (i / 3);
			tl.to('#rp-thumb', { x, duration: 0.6, ease: INOUT }, t);
			tl.to('#rp-fill', { scaleX: i / 3, duration: 0.6, ease: INOUT }, t);
			to({ x: tr0.x + (tr1.x - tr0.x) * (i / 3), y: tr0.y }, t, 0.6);
			const at = t + 0.6;
			const v = i + 1;
			swap('#fn-' + i, '#fn-' + v, at, 0.15);
			swap('#ft-' + i, '#ft-' + v, at, 0.15);
			swap('#fd-' + i, '#fd-' + v, at, 0.15);
			swap('#ds-' + i, '#ds-' + v, at, 0.15);
			swap('#df-' + i, '#df-' + v, at, 0.2);
			swap('#ck-chain-' + i, '#ck-chain-' + v, at, 0.15);
			tl.to('.rp-tick:nth-child(' + v + ')', { scale: 1.38, duration: 0.2 }, at);
			tl.to('.rp-tick:nth-child(' + i + ')', { scale: 1, duration: 0.2 }, at);
			unticks(at);
			ticks(at + 0.12);
		}
		swap('.fs-a', '.fs-u', 55.4, 0.15);
		tl.to('.rp-file-btn .fs-m', { opacity: 1, duration: 0.15 }, 55.4);
		swap('.fs-u:not(:last-child)', '.fs-m4', 58.4, 0.15);
		swap('#fc-saved', '#fc-confirmed', 58.4, 0.2);
		swap('#ck-saved', '#ck-btc', 58.4, 0.2);
		release(58.8);
		camReset(59.4, 0.8);
		tl.to('#scr-replay .page', { y: 0, duration: 0.7, ease: INOUT }, 59.4);
		to(pt.restoreBtn, 60.0, 0.6);
		click(60.7);
		show('#m-restore', 60.9, 0.3);
		tl.to('#m-restore-box', { scale: 1, y: 0, duration: 0.5, ease: SPRING }, 60.9);
		to(pt.restoreRun, 61.4, 0.6);
		click(62.1);
		swap('#rs-title-a', '#rs-title-b', 62.3, 0.2);
		swap('#rs-body-a', '#rs-body-b', 62.3, 0.2);
		swap('#rs-foot-a', '#rs-foot-b', 62.3, 0.2);
		hide('#m-restore', 63.3, 0.3);
		capOut(6, 63.5);

		// ===== 7. Share and verify (64–74 s) ================================================
		capIn(7, 64.2);
		hide('#scr-replay', 63.6, 0.35);
		show('#scr-folder', 63.7, 0.35);
		tl.to('#btn-record', { scale: 1.08, duration: 0.18, yoyo: true, repeat: 3, transformOrigin: '0% 50%', ease: 'sine.inOut' }, 64.2);
		to(pt.r4, 64.3, 0.7);
		click(65.1);
		show('#d-proof', 65.2, 0.3);
		tl.to('#d-proof-box', { x: 0, duration: 0.45, ease: OUT }, 65.2);
		to(pt.saveProof, 65.6, 0.45);
		click(66.1);
		tl.set('#zip-inner', { x: pt.saveProof.x - 120, y: pt.saveProof.y - 20 }, 66.15);
		tl.to('#zip-inner', { opacity: 1, scale: 1, duration: 0.4, ease: SPRING }, 66.2);
		const parked = { x: 1240, y: 150 };
		tl.to('#zip-inner', { x: parked.x, y: parked.y, duration: 0.7, ease: INOUT }, 66.4);
		to(pt.saveCert, 66.6, 0.45);
		click(67.1);
		show('#m-cert', 67.2, 0.3);
		tl.to('#m-cert-box', { scale: 1, y: 0, duration: 0.45, ease: SPRING }, 67.2);
		hide('#m-cert', 68.0, 0.25);
		hide('#d-proof', 68.0, 0.3);
		tl.to('#cert-inner', { opacity: 1, y: 0, rotation: 2, duration: 0.5, ease: OUT }, 68.0);
		tl.to('#cert-inner', { opacity: 0, y: 60, duration: 0.3, ease: 'power2.in' }, 69.0);
		to({ x: parked.x + 30, y: parked.y + 22 }, 68.4, 0.5);
		press(69.0);
		// Pan to someone else's computer, carrying the proof file.
		camReset(69.2, 1.1, -1920);
		const drop2 = { x: pt.win2.x, y: pt.win2.y - 20 };
		tl.to('#zip-inner', { x: drop2.x - 30, y: drop2.y - 22, duration: 1.15, ease: INOUT }, 69.2);
		to(drop2, 69.2, 1.15);
		tl.to('#win2-label-inner', { opacity: 1, y: 0, duration: 0.4, ease: OUT }, 69.9);
		show('#drop2', 70.0, 0.3);
		release(70.5);
		tl.to('#zip-inner', { scale: 0.3, opacity: 0, duration: 0.3, ease: 'power2.in' }, 70.5);
		hide('#drop2', 70.6, 0.3);
		show('#m-verify', 70.9, 0.3);
		tl.to('#m-verify-box', { scale: 1, y: 0, duration: 0.5, ease: SPRING }, 70.9);
		tl.to('#vmark', { scale: 1, duration: 0.45, ease: 'back.out(3)' }, 71.3);
		tl.set('#v-ripple', { opacity: 0.7, scale: 0.2 }, 71.3);
		tl.to('#v-ripple', { opacity: 0, scale: 2.6, duration: 0.8, ease: 'power2.out' }, 71.3);
		hide('#cursor-inner', 71.2, 0.3);
		camAt(71.4, 1.1, pt.verify, 1.28);
		capOut(7, 73.4);

		// ===== 8. Make it yours (74–77 s) ===================================================
		tl.to('#flash-inner', { opacity: 1, duration: 0.3, ease: 'power1.in' }, 73.6);
		tl.set('#cam', { x: 0, y: 0, scale: 1 }, 73.95);
		tl.set('#skins', { opacity: 1 }, 73.95);
		tl.set('#cursor-inner', { x: pt.themeBtn.x - 120, y: pt.themeBtn.y + 140 }, 73.95);
		tl.to('#flash-inner', { opacity: 0, duration: 0.35, ease: 'power1.out' }, 74.0);
		capIn(8, 74.2);
		show('#cursor-inner', 74.0, 0.2);
		to(pt.themeBtn, 74.05, 0.4);
		click(74.45);
		tl.to('#skin-light .v-pop', { opacity: 1, y: 0, duration: 0.25, ease: OUT }, 74.5);
		const order = ['dark', 'parchment', 'forest', 'midnight'];
		order.forEach((t, i) => {
			const at = 74.62 + i * 0.52;
			to(pt.popItem(t), at, 0.26);
			click(at + 0.28);
			tl.to('#skin-' + t, { clipPath: 'inset(0 0% 0 0)', duration: 0.3, ease: 'power2.inOut' }, at + 0.3);
		});
		tl.to('.badge', { opacity: 1, y: 0, duration: 0.35, stagger: 0.1, ease: OUT }, 75.8);
		capOut(8, 76.65);

		// ===== 9. Outro (77–80 s) ===========================================================
		tl.to('#outro-inner', { opacity: 1, duration: 0.25 }, 77.0);
		tl.to('#outro-acorn', { scale: 1, duration: 0.4, ease: 'back.out(2.2)' }, 77.05);
		tl.to('#outro-acorn', { opacity: 0, scale: 0.6, duration: 0.2 }, 77.45);
		tl.to('#outro-oak', { opacity: 1, scaleX: 1, scaleY: 1, duration: 0.55, ease: 'back.out(1.4)' }, 77.45);
		tl.to('#outro-word', { opacity: 1, y: 0, duration: 0.4, ease: OUT }, 77.7);
		tl.to('#outro-tag', { opacity: 1, y: 0, duration: 0.4, ease: OUT }, 77.85);
		tl.to('#outro-sub', { opacity: 1, y: 0, duration: 0.4, ease: OUT }, 78.1);

		return tl;
	}

	fill();
	window.__timelines = window.__timelines || {};
	document.fonts.ready.then(() => {
		const tl = build();
		tl.seek(0);
		window.__timelines[COMP_ID] = tl;
	});
})();
