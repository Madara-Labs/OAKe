# OAKe Desktop explainer video

An 80-second animated explainer, built as HTML/CSS/JS and rendered to MP4 with
[HyperFrames](https://github.com/heygen-com/hyperframes) (Apache-2.0). The scenes reuse the real
app's stylesheet, wording, oak illustrations and logo from `desktop/ui/`. That folder is only read,
never changed.

## Commands

From `video/` (`npm install` first), or from the repo root with the same names:

| Command | What it does |
|---|---|
| `npm run video:preview` | Syncs assets and opens the HyperFrames preview studio. |
| `npm run video:render` | Renders `out/oake-desktop-explainer-1080p.mp4` (1920×1080, 30 fps, H.264), `out/oake-desktop-explainer-vertical.mp4` (1080×1920) and `out/oake-desktop-explainer-poster.png`. |
| `npm run video:render:draft` | The same at draft quality, which is faster. |
| `npm run video:check` | HyperFrames lint, runtime, layout and contrast checks. |

Requirements: Node 22+, FFmpeg on PATH. The first render downloads HyperFrames' own headless Chrome
into `~/.cache/hyperframes`. The scripts set `DO_NOT_TRACK=1` to turn off HyperFrames' usage telemetry.

## Files

- `index.html`: the composition (16:9), with all markup and timed clips. Edit this one.
- `assets/film/film.js`: the GSAP timeline. Every tween sits at an absolute time and is seeked by frame.
- `assets/film/stage.css`: the stage, camera, captions and vertical layout.
- `scripts/sync-assets.mjs` copies `desktop/ui/styles.css`, `whimsy.js` and `logo.png`, GSAP and the
  OFL fonts (Space Grotesk, Manrope, JetBrains Mono) into `assets/`. It also writes the vertical cut
  to `vertical/`. These outputs are generated and gitignored, so restyling the app restyles the video.
- `STORYBOARD.md`: scenes, timings and captions.

## Music

`assets/audio/music.mp3` is an 80 s silent track. To add music, drop in your own `music.mp3` (80 s
or longer) and re-render. The captions are burned in, so the video also works muted.

## Accuracy rules the video follows

No files are shown being uploaded. Only digests and fingerprints leave the device. The timestamps are
never called "eIDAS qualified" or "legally binding". Bitcoin confirmation is shown after an "A few
hours later…" skip. "Check a file" never shows a Bitcoin claim as confirmed, matching the app. There
are no real people, customer logos or testimonials, and every hash and key is obviously fake.
