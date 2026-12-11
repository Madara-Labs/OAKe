import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

await import('../desktop/ui/themes.js');
await import('../desktop/ui/search.js');

const Themes = (globalThis as any).OakeThemes;
const Search = (globalThis as any).OakeSearch;

describe('Desktop themes', () => {
	it('offers light, dark, and three curated themes with complete metadata', () => {
		assert.equal(Themes.THEMES.length, 5);
		assert.deepEqual(Themes.THEME_IDS, ['light', 'dark', 'parchment', 'forest', 'midnight']);
		for (const t of Themes.THEMES) {
			assert.ok(t.id && t.name && t.description, `theme metadata missing for ${t.id}`);
			assert.ok(t.scheme === 'light' || t.scheme === 'dark', `invalid scheme for ${t.id}`);
			assert.equal(t.swatches.length, 4, `expected 4 swatches for ${t.id}`);
			for (const hex of t.swatches) {
				assert.match(hex, /^#[0-9a-f]{6}$/i, `invalid swatch ${hex} in ${t.id}`);
			}
		}
	});

	it('normalizes unknown values to system and resolves system against OS preference', () => {
		assert.equal(Themes.normalizeTheme(''), 'system');
		assert.equal(Themes.normalizeTheme(null), 'system');
		assert.equal(Themes.normalizeTheme('unknown-theme'), 'system');
		assert.equal(Themes.normalizeTheme('  Forest '), 'forest');
		assert.equal(Themes.normalizeTheme('PARCHMENT'), 'parchment');
		assert.equal(Themes.normalizeTheme('midnight'), 'midnight');

		assert.equal(Themes.resolveTheme('system', false), 'light');
		assert.equal(Themes.resolveTheme('system', true), 'dark');
		assert.equal(Themes.resolveTheme('parchment', true), 'parchment');
		assert.equal(Themes.resolveTheme('forest', false), 'forest');
		assert.equal(Themes.resolveTheme('light', true), 'light');
		assert.equal(Themes.resolveTheme('dark', false), 'dark');
	});

	it('defines CSS palette blocks for every registered theme', () => {
		const css = fs.readFileSync('desktop/ui/styles.css', 'utf8');
		for (const id of Themes.THEME_IDS) {
			const blockRe = new RegExp(`:root\\[data-theme='${id}'\\]\\s*\\{([\\s\\S]*?)\\n\\}`);
			const match = css.match(blockRe);
			assert.ok(match, `missing CSS palette block for theme "${id}"`);
			for (const token of ['color-scheme:', '--bg:', '--surface:', '--ink:', '--accent:', '--topbar-bg:']) {
				assert.ok(match[1].includes(token), `theme "${id}" missing ${token}`);
			}
		}
	});
});

describe('Desktop Spotlight folder search', () => {
	const folders = [
		{ path: '~/Documents/Thesis drafts', name: 'Thesis drafts', exists: true },
		{ path: '~/Documents/Lab notebook 2026', name: 'Lab notebook 2026', exists: true },
		{ path: '~/Archive/old-survey-missing', name: 'old-survey-missing', exists: false },
		{ path: '~/Code/thesis-notes', name: 'thesis-notes', exists: true }
	];
	const statusMap: Record<string, string> = {
		'~/Documents/Thesis drafts': 'Proven 2 Dec · Confirmed on Bitcoin',
		'~/Documents/Lab notebook 2026': 'Proven 1 Dec · Not published',
		'~/Archive/old-survey-missing': 'Folder not found',
		'~/Code/thesis-notes': 'Proven 3 Dec · Kept private on this computer'
	};
	const opts = { getStatusText: (f: any) => statusMap[f.path] || '' };

	it('returns all added folders in original order when query is empty', () => {
		const res = Search.searchFolders(folders, '   ', opts);
		assert.deepEqual(
			res.map((r: any) => r.folder.path),
			folders.map((f) => f.path)
		);
		assert.ok(res.every((r: any) => r.nameRanges.length === 0 && r.pathRanges.length === 0));
	});

	it('ranks exact and prefix name matches above substring and path-only matches', () => {
		const sample = [
			{ path: '~/thesis/figures', name: 'figures', exists: true },
			{ path: '~/Documents/final-thesis-2026', name: 'final-thesis-2026', exists: true },
			{ path: '~/Documents/Thesis drafts', name: 'Thesis drafts', exists: true },
			{ path: '~/Documents/thesis', name: 'thesis', exists: true }
		];
		const res = Search.searchFolders(sample, 'thesis', opts);
		assert.deepEqual(
			res.map((r: any) => r.name),
			['thesis', 'Thesis drafts', 'final-thesis-2026', 'figures']
		);
		assert.deepEqual(res[0].nameRanges, [[0, 6]]);
		assert.deepEqual(res[1].nameRanges, [[0, 6]]);
		assert.deepEqual(res[3].nameRanges, []);
		assert.deepEqual(res[3].pathRanges, [[2, 8]]);
	});

	it('supports Spotlight-style fuzzy subsequence queries with highlight ranges', () => {
		const res = Search.searchFolders(folders, 'ln26', opts);
		assert.equal(res.length, 1);
		assert.equal(res[0].name, 'Lab notebook 2026');
		const reconstructed = Search.highlightParts(res[0].name, res[0].nameRanges)
			.filter((p: any) => p.match)
			.map((p: any) => p.text)
			.join('')
			.toLowerCase();
		assert.equal(reconstructed, 'ln26');
	});

	it('matches multi-token queries across name, path, and folder status', () => {
		const btc = Search.searchFolders(folders, 'thesis bitcoin', opts);
		assert.equal(btc.length, 1);
		assert.equal(btc[0].name, 'Thesis drafts');

		const priv = Search.searchFolders(folders, 'private', opts);
		assert.equal(priv.length, 1);
		assert.equal(priv[0].name, 'thesis-notes');
		assert.equal(priv[0].matchedStatus, true);

		const byPath = Search.searchFolders(folders, 'archive survey', opts);
		assert.equal(byPath.length, 1);
		assert.equal(byPath[0].name, 'old-survey-missing');
	});

	it('highlightParts preserves the full original text without losing characters', () => {
		const text = 'Thesis <drafts> & notes';
		const parts = Search.highlightParts(text, [[0, 6], [8, 14]]);
		assert.equal(parts.map((p: any) => p.text).join(''), text);
		assert.deepEqual(
			parts.filter((p: any) => p.match).map((p: any) => p.text),
			['Thesis', 'drafts']
		);
	});
});

describe('Desktop Spotlight & Theme UI wiring', () => {
	it('loads themes.js early and search.js before app.js, with dialog & controls in index.html', () => {
		const html = fs.readFileSync('desktop/ui/index.html', 'utf8');
		assert.ok(html.indexOf('themes.js') > 0 && html.indexOf('themes.js') < html.indexOf('</head>'));
		assert.ok(html.indexOf('search.js') > 0 && html.indexOf('search.js') < html.indexOf('app.js'));
		assert.match(html, /id="btn-search"/);
		assert.match(html, /id="btn-theme"/);
		assert.match(html, /id="theme-popover"/);
		assert.match(html, /<dialog id="spotlight"/);
	});

	it('escapes all highlighted text segments in app.js', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.match(app, /part\.match \? `<mark>\$\{esc\(part\.text\)\}<\/mark>` : esc\(part\.text\)/);
	});
});

describe('Desktop Settings search & Spotlight settings integration', () => {
	it('ships a complete settings catalog covering every submenu', () => {
		assert.ok(Array.isArray(Search.SETTINGS_CATALOG) && Search.SETTINGS_CATALOG.length >= 10);
		const sections = new Set(Search.SETTINGS_CATALOG.map((item: any) => item.section));
		for (const required of ['appearance', 'schedule', 'publishing', 'background', 'key', 'key-handover', 'storage', 'updates', 'shortcuts']) {
			assert.ok(sections.has(required), `missing settings section "${required}"`);
		}
	});

	it('searches settings by title, description, section, and keywords with highlight ranges', () => {
		const themeRes = Search.searchSettings(Search.SETTINGS_CATALOG, 'parchment');
		assert.ok(themeRes.length >= 1);
		assert.equal(themeRes[0].item.section, 'appearance');

		const pruneRes = Search.searchSettings(Search.SETTINGS_CATALOG, 'prune storage');
		assert.ok(pruneRes.length >= 1);
		assert.equal(pruneRes[0].item.id, 'storage');
		assert.ok(pruneRes[0].titleRanges.length > 0);

		const trayRes = Search.searchSettings(Search.SETTINGS_CATALOG, 'tray');
		assert.ok(trayRes.some((r: any) => r.item.id === 'tray'));

		const handoverRes = Search.searchSettings(Search.SETTINGS_CATALOG, 'new computer');
		assert.ok(handoverRes.some((r: any) => r.item.id === 'key-handover'));
	});

	it('wires wider Settings modal, search bar, submenu back buttons, and Spotlight settings results', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		const css = fs.readFileSync('desktop/ui/styles.css', 'utf8');
		assert.match(css, /\.modal\.modal-wide\s*\{/);
		assert.match(css, /\.settings-layout\s*\{/);
		assert.match(css, /\.settings-sidebar\s*\{/);
		assert.match(css, /\.settings-pane\s*\{/);
		assert.match(css, /\.settings-back\s*\{/);
		assert.match(css, /\.storage-donut-svg\s*\{/);
		assert.match(css, /\.storage-folder-viz\s*\{/);
		assert.match(css, /\.storage-reclaim-viz\s*\{/);
		assert.match(css, /\.spotlight-section-head\s*\{/);
		assert.match(app, /id="settings-search"/);
		assert.match(app, /id="settings-nav"/);
		assert.match(app, /id="settings-pane-scroll"/);
		assert.match(app, /storageDonutSvg/);
		assert.match(app, /storage-folder-viz-bar-wrap/);
		assert.match(app, /data-action="settings-back"/);
		assert.match(app, /Back to Settings/);
		assert.match(app, /Back to Storage/);
		assert.match(app, /Back to Signing Key/);
		assert.match(app, /Search\.searchSettings\(/);
		assert.match(app, /item\.kind === 'setting'/);
	});
});
