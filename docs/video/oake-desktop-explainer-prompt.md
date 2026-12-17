# Prompt: animated explainer video for OAKe Desktop

Paste everything below the line into Claude Code, opened at the root of the OAKe repo.

---

You're making a polished, animated product explainer video for **OAKe Desktop** (v0.1.5). It should show how people use the app. Build it as code and render it to MP4. Don't use generative AI footage: every frame should look like the real app.

## Tech stack (use this)

- **HyperFrames** (HeyGen, Apache-2.0) is the renderer. Every scene is a plain HTML/CSS/JS composition that renders deterministically to MP4 through headless Chrome and FFmpeg.
  - Install its Claude Code plugin/skills and follow its skill guidance (the `/hyperframes` router and the product-launch workflow).
  - Why HyperFrames: OAKe Desktop's UI is plain HTML, CSS and vanilla JS (`desktop/ui/`), with no React. That means you can import `desktop/ui/styles.css`, reuse its CSS variables, fonts and `logo.png`, and copy real markup from `desktop/ui/index.html` into scenes, so the mock app looks like the real one.
- **Animation:** use GSAP timelines (or whatever timeline API HyperFrames' docs recommend) and seek them by frame. Don't animate on wall-clock time, `setTimeout` or CSS transitions that aren't driven by the frame clock. Every frame must render the same way every time.
- **Fallback:** if HyperFrames won't install or render, use **Remotion** (React + `@remotion/cli`, plus the `remotion-dev/skills` skill). Port the same scenes into React components that import the same `styles.css`. Remotion needs a company license above 3 people, so say so if you switch.
- **Requirements:** Node 22+, FFmpeg on PATH, Chrome/Chromium. Check each one first and tell me what's missing instead of working around it.
- **Output:** a 1920×1080, 30 fps, H.264 MP4, plus a 1080×1920 vertical cut for socials. Also export a poster PNG of the best frame.
- **Audio:** none needed. Leave a clean music bed slot (a silent track and a `music.mp3` hook) and burn in captions, so the video works muted.
- Put the project in `video/` at the repo root with `npm run video:preview` and `npm run video:render` scripts. Don't touch `desktop/`.

## Ground truth: read these first

- `README.md`: what OAKe is (local-first cryptographic provenance).
- `desktop/UI-COMMANDS.md`: the real user flows and the exact status states.
- `desktop/ui/index.html`, `app.js`, `status.js`, `themes.js`, `styles.css`: real screen layouts, copy and themes.
- Optional: run `npm run desktop:preview` (mock backend, `desktop/dev-mock.mjs`) and screenshot real screens for reference. `MOCK_LATENCY`, `MOCK_EMPTY=1` etc. help you get specific states.

Use the app's real wording wherever it exists. Examples: "Prove now", "Saved, proof coming soon", "Proven", "Confirmed on Bitcoin", "Check a file", "Drop it anywhere", "See the public record", "Share a replay file", "Provenance certificate saved".

## Visual identity

- Colors come from `styles.css` tokens:
  - accent `#e04528` with the gradient `#d9381e → #ea580c`
  - oak bark `#6f4e37`, sage `#4d7c5b` (success/verified), gold `#d9822b`
  - ink `#0f172a` on bg `#f8fafc`
- Type: **Space Grotesk** for headings, **Manrope** for body, a monospace font for hashes. Load them as local font files so renders are deterministic.
- Motion feel: use the app's own easing curves, `--spring: cubic-bezier(0.34, 1.56, 0.64, 1)` and `--ease-out: cubic-bezier(0.22, 1, 0.36, 1)`. Keep it calm, warm and precise, not flashy. The brand motif is an oak tree: rings and roots make good metaphors for the hash chain.
- Show the app inside a clean macOS-style window frame on a soft gradient stage. Use slow camera push-ins (CSS 3D transforms) on the element that matters, plus a subtle cursor that clicks and drags.

## Storyboard (~80 s)

1. **Hook (0–6 s).** A cursor edits a manuscript or code file. A caption types on: *"Can you prove when you made this?"*
2. **Protect a folder (6–16 s).** Drag a folder onto OAKe Desktop. The add-folder screen shows the "publish proofs" choice, then the folder card lands on Home with a spring.
3. **It saves for you (16–26 s).** A version list grows as the file changes ("every 60 s while the app runs"). The status reads "Saved, proof coming soon". Show the menu-bar/tray icon updating.
4. **Proof of time (26–44 s), the hero scene.** Animate the pipeline. Steps happen one after another, and each node lights up sage when it completes:
   1. The folder's files collapse into one SHA-256 fingerprint (scrolling hex).
   2. The fingerprint is signed with an Ed25519 key (a key glyph).
   3. It goes to two independent timestamp authorities, labeled EU and US (Certum, DigiCert).
   4. It's batched into an OpenTimestamps Merkle tree.
   5. That anchors to a Bitcoin block.

   As this plays, the status walks through Saved → Proven → Confirmed on Bitcoin. Add a small "hours later" time-skip card before the Bitcoin step, because confirmation isn't instant. Show "Prove now" as the on-demand button.
5. **Private by design (44–52 s).** Your files stay on the device, and only a fingerprint leaves. Show the file icons bouncing off a boundary while a tiny hash token passes through.
6. **Replay / time travel (52–64 s).** Open Replay and scrub a timeline of versions. Show the file diff updating and a green check per file as each one is rehashed live. Restore one version into a new folder.
7. **Share and verify (64–74 s).** Export the `.oake.zip` proof and the printable Provenance Certificate. Someone else drops it on "Check a file" and gets a verified verdict. Optionally flash "See the public record".
8. **Make it yours (74–78 s).** Quick swipe through the themes: Light, Dark, Parchment, Forest, Midnight. Show the macOS, Windows and Linux badges.
9. **Outro (78–80 s).** OAKe logo, *"OAKe Desktop — proof your work existed, when it did."* (tighten the tagline if you can), Madara Labs, open source (Apache-2.0).

## Accuracy guardrails (don't break these)

- Never imply files are uploaded or stored on Bitcoin or a server. Only fingerprints, signatures and timestamp tokens leave the device.
- Don't call the timestamps "eIDAS qualified" or "legally binding".
- Bitcoin confirmation takes hours, so show the delay honestly.
- No real people's names, no fake customer logos, no fake testimonials.
- Mock data only: invent folder names like `thesis-draft/` and file names, and use obviously fake hashes and keys.

## Process

1. Check the toolchain, install HyperFrames, and read the ground-truth files.
2. Write `video/STORYBOARD.md` (scenes, timings, captions) and show it to me before animating.
3. Build the scenes one at a time. After each one, render a few stills (start, middle, end frames) and look at them yourself to check layout, clipping and legibility before moving on.
4. Render the full MP4 and the vertical cut, then report file paths, duration and size, and anything you couldn't do.
