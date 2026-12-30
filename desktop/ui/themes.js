/**
 * OAKe desktop themes: Light, Dark, plus three curated palettes
 * (Parchment, Forest, Midnight), with optional System auto-matching.
 * Kept safe to import without a DOM so it can be unit-tested.
 */
(() => {
	'use strict';

	const KEY_THEME = 'oake-desktop-theme';

	const THEMES = Object.freeze([
		Object.freeze({
			id: 'light',
			name: 'Light',
			description: 'Crisp slate and ember',
			scheme: 'light',
			swatches: Object.freeze(['#f8fafc', '#ffffff', '#0f172a', '#b8432a'])
		}),
		Object.freeze({
			id: 'dark',
			name: 'Dark',
			description: 'Deep obsidian and ember',
			scheme: 'dark',
			swatches: Object.freeze(['#0a0c10', '#11141b', '#f0f3f8', '#d4694a'])
		}),
		Object.freeze({
			id: 'parchment',
			name: 'Parchment',
			description: 'Warm archival vellum and copper',
			scheme: 'light',
			swatches: Object.freeze(['#f6f1e7', '#fdfaf3', '#241c15', '#b9581c'])
		}),
		Object.freeze({
			id: 'forest',
			name: 'Forest',
			description: 'Deep oak woodland and lichen',
			scheme: 'dark',
			swatches: Object.freeze(['#0c1411', '#121e19', '#eef5f0', '#5c9c78'])
		}),
		Object.freeze({
			id: 'midnight',
			name: 'Midnight',
			description: 'Nocturnal indigo and slate blue',
			scheme: 'dark',
			swatches: Object.freeze(['#0d1021', '#141933', '#eef1ff', '#8593c4'])
		})
	]);

	const THEME_IDS = Object.freeze(THEMES.map((t) => t.id));
	const THEME_MAP = new Map(THEMES.map((t) => [t.id, t]));
	const listeners = new Set();
	let mediaWired = false;

	function normalizeTheme(value) {
		const id = String(value || '').trim().toLowerCase();
		if (id === 'system' || id === '') return 'system';
		return THEME_MAP.has(id) ? id : 'system';
	}

	function systemPrefersDark() {
		return Boolean(
			typeof window !== 'undefined' &&
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-color-scheme: dark)').matches
		);
	}

	function resolveTheme(preference, prefersDark = systemPrefersDark()) {
		const norm = normalizeTheme(preference);
		if (norm === 'system') return prefersDark ? 'dark' : 'light';
		return norm;
	}

	function themeById(id) {
		return THEME_MAP.get(id) || THEMES[0];
	}

	function getPreference() {
		try {
			if (typeof localStorage === 'undefined') return 'system';
			return normalizeTheme(localStorage.getItem(KEY_THEME));
		} catch {
			return 'system';
		}
	}

	function getResolvedTheme() {
		return resolveTheme(getPreference(), systemPrefersDark());
	}

	function applyTheme(preference = getPreference(), prefersDark = systemPrefersDark()) {
		const norm = normalizeTheme(preference);
		const resolved = resolveTheme(norm, prefersDark);
		const meta = themeById(resolved);
		if (typeof document !== 'undefined' && document.documentElement) {
			const root = document.documentElement;
			root.dataset.theme = resolved;
			root.dataset.colorScheme = meta.scheme;
			root.style.colorScheme = meta.scheme;
		}
		return { preference: norm, resolved, meta };
	}

	function notify(state) {
		for (const fn of listeners) {
			try { fn(state); } catch { /* ignore listener errors */ }
		}
	}

	function setTheme(preference) {
		const norm = normalizeTheme(preference);
		try {
			if (typeof localStorage !== 'undefined') {
				if (norm === 'system') localStorage.removeItem(KEY_THEME);
				else localStorage.setItem(KEY_THEME, norm);
			}
		} catch { /* ignore storage errors */ }
		const applied = applyTheme(norm);
		notify(applied);
		return applied;
	}

	function onChange(fn) {
		if (typeof fn !== 'function') return () => {};
		listeners.add(fn);
		return () => listeners.delete(fn);
	}

	function init() {
		const applied = applyTheme();
		if (!mediaWired && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
			mediaWired = true;
			const mq = window.matchMedia('(prefers-color-scheme: dark)');
			const handle = () => {
				if (getPreference() === 'system') {
					notify(applyTheme('system', mq.matches));
				}
			};
			if (typeof mq.addEventListener === 'function') mq.addEventListener('change', handle);
			else if (typeof mq.addListener === 'function') mq.addListener(handle);
		}
		return applied;
	}

	// Apply immediately in browser contexts to prevent a flash of the wrong palette.
	if (typeof document !== 'undefined' && document.documentElement) {
		init();
	}

	globalThis.OakeThemes = {
		KEY_THEME,
		THEMES,
		THEME_IDS,
		normalizeTheme,
		resolveTheme,
		themeById,
		getPreference,
		getResolvedTheme,
		applyTheme,
		setTheme,
		onChange,
		init
	};
})();
