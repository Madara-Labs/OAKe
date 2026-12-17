// Renders the 16:9 master, the 9:16 cut and a poster frame into video/out/.
// Usage: node scripts/render.mjs [--draft] [--only landscape|vertical]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const video = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(video, 'out');
fs.mkdirSync(outDir, { recursive: true });

const args = process.argv.slice(2);
const draft = args.includes('--draft');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const env = { ...process.env, DO_NOT_TRACK: '1', HYPERFRAMES_SKIP_SKILLS: '1' };
const hf = path.join(video, 'node_modules', '.bin', 'hyperframes');
const run = (cmd, a) => execFileSync(cmd, a, { cwd: video, env, stdio: 'inherit' });

run('node', [path.join(video, 'scripts', 'sync-assets.mjs')]);

const quality = draft ? 'draft' : 'delivery';
const jobs = [
	{ name: 'landscape', dir: video, file: 'oake-desktop-explainer-1080p.mp4' },
	{ name: 'vertical', dir: path.join(video, 'vertical'), file: 'oake-desktop-explainer-vertical.mp4' }
].filter((j) => !only || j.name === only);

for (const j of jobs) {
	run(hf, ['render', j.dir, '-o', path.join(outDir, j.file), '--fps', '30', '-q', quality, '--format', 'mp4']);
}

// Poster: the moment the folder is confirmed on Bitcoin (hero scene).
if (!only || only === 'landscape') {
	run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '41.0', '-i',
		path.join(outDir, 'oake-desktop-explainer-1080p.mp4'), '-frames:v', '1', path.join(outDir, 'oake-desktop-explainer-poster.png')]);
}
console.log(`Done: ${outDir}`);
