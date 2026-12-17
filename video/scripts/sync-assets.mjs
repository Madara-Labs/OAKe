// Copies what the video borrows from the real app (stylesheet, oak illustrations, logo),
// plus GSAP and the fonts, into assets/. desktop/ is only read, never written.
// Also writes the vertical cut as its own project in vertical/.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const video = path.resolve(here, '..');
const ui = path.resolve(video, '..', 'desktop', 'ui');
const nm = path.join(video, 'node_modules');

const out = (...p) => path.join(video, 'assets', ...p);
const mk = (d) => fs.mkdirSync(d, { recursive: true });
const cp = (from, to) => { mk(path.dirname(to)); fs.copyFileSync(from, to); };

// 1. The app's own files.
cp(path.join(ui, 'styles.css'), out('app', 'styles.css'));
// whimsy.js holds the app's oak illustrations. Its particle effects (unused here) call Math.random;
// the copy swaps that for a seeded generator so every render is identical.
const whimsy = fs.readFileSync(path.join(ui, 'whimsy.js'), 'utf8');
const seeded = 'const __oakeVideoRandom = (() => { let a = 20261217; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();\n';
mk(out('app'));
fs.writeFileSync(out('app', 'whimsy.js'), `/* Copied from desktop/ui/whimsy.js by scripts/sync-assets.mjs; random numbers seeded. */\n${seeded}${whimsy.replaceAll('Math.random()', '__oakeVideoRandom()')}`);
cp(path.join(ui, 'logo.png'), out('app', 'logo.png'));

// 2. Theme palettes scoped to a class, so five themed copies of the window can sit side by side.
const css = fs.readFileSync(path.join(ui, 'styles.css'), 'utf8');
const scoped = [];
const re = /:root\[data-theme='([a-z]+)'\]\s*\{([^}]*)\}/g;
for (const m of css.matchAll(re)) scoped.push(`.theme-${m[1]} {${m[2]}}`);
// The light block shares its selector with :root, so pick it up separately.
const light = css.match(/:root,\s*:root\[data-theme='light'\]\s*\{([^}]*)\}/);
if (light) scoped.unshift(`.theme-light {${light[1]}}`);
if (scoped.length < 5) throw new Error(`expected 5 theme palettes in styles.css, found ${scoped.length}`);
fs.writeFileSync(out('app', 'themes-scoped.css'), `/* Generated from desktop/ui/styles.css by scripts/sync-assets.mjs. */\n${scoped.join('\n')}\n`);

// 3. GSAP, served locally so renders never touch the network.
cp(path.join(nm, 'gsap', 'dist', 'gsap.min.js'), out('vendor', 'gsap.min.js'));

// 4. Fonts (SIL OFL), as files so every render draws the same glyphs.
const fonts = [
	['space-grotesk', [400, 500, 600, 700]],
	['manrope', [400, 500, 600, 700, 800]],
	['jetbrains-mono', [400, 500]]
];
for (const [fam, weights] of fonts) {
	for (const w of weights) {
		const f = `${fam}-latin-${w}-normal.woff2`;
		cp(path.join(nm, '@fontsource', fam, 'files', f), out('fonts', f));
	}
}

// 5. Music bed slot: an 80 s silent track. Replace assets/audio/music.mp3 with real music to use it.
const music = out('audio', 'music.mp3');
if (!fs.existsSync(music)) {
	mk(path.dirname(music));
	execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
		'-t', '80', '-c:a', 'libmp3lame', '-b:a', '64k', music]);
}

// 6. The vertical cut: its own small project in vertical/ (one root composition per project).
const index = fs.readFileSync(path.join(video, 'index.html'), 'utf8');
const vertical = index
	.replace('<html lang="en" data-theme="light" class="whimsy-off">', '<html lang="en" data-theme="light" class="whimsy-off layout-v">')
	.replace('data-composition-id="main"', 'data-composition-id="vertical"')
	.replace('data-width="1920" data-height="1080"', 'data-width="1080" data-height="1920"')
	.replace('content="width=1920, height=1080"', 'content="width=1080, height=1920"')
	.replace("const COMP_ID = 'main';", "const COMP_ID = 'vertical';")
	.replace('<!doctype html>', '<!doctype html>\n<!-- Generated from ../index.html by scripts/sync-assets.mjs. Edit that file. -->');
for (const marker of ['layout-v', 'composition-id="vertical"', 'data-width="1080"', "COMP_ID = 'vertical'"]) {
	if (!vertical.includes(marker)) throw new Error(`vertical cut: marker ${marker} not applied`);
}
const vdir = path.join(video, 'vertical');
fs.rmSync(vdir, { recursive: true, force: true });
mk(vdir);
fs.writeFileSync(path.join(vdir, 'index.html'), vertical);
fs.cpSync(path.join(video, 'assets'), path.join(vdir, 'assets'), { recursive: true });
fs.rmSync(path.join(video, 'vertical.html'), { force: true });

console.log('assets synced; vertical/ written');
