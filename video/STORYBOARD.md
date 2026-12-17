# OAKe Desktop explainer: storyboard (approved, tagline A)

1920×1080 at 30 fps, 80 s (2,400 frames). Muted-first: every scene has a burned-in caption.
There's a 1080×1920 vertical cut too: same scenes, with the app window cropped to the element that matters
and captions moved to the top third.

Copy in "quotes" is the app's real wording, taken from `desktop/ui/app.js` and `status.js`.
Mock data: the folder is `thesis-draft/`, its files are `chapter-3.md`, `figures/fig-2.svg` and
`refs.bib`, and hashes and keys are obviously fake (`a1b2c3d4…`, `ed25519:FAKE…`).

| # | Time | Frames | Scene | Caption (burned in) |
|---|---|---|---|---|
| 1 | 0–6 s | 0–179 | Hook | *Can you prove when you made this?* |
| 2 | 6–16 s | 180–479 | Protect a folder | *Drop in a folder. That's the setup.* |
| 3 | 16–26 s | 480–779 | It saves for you | *Every change, saved. Every 60 seconds, on your computer.* |
| 4 | 26–44 s | 780–1319 | Proof of time (hero) | *Fingerprint → signature → two timestamp authorities → Bitcoin.* |
| 5 | 44–52 s | 1320–1559 | Private by design | *"Your files never leave this computer."* |
| 6 | 52–64 s | 1560–1919 | Replay | *Scrub back through every version, each one rechecked.* |
| 7 | 64–74 s | 1920–2219 | Share and verify | *Send the proof. Anyone can check it.* |
| 8 | 74–78 s | 2220–2339 | Make it yours | *Five themes. macOS, Windows, Linux.* |
| 9 | 78–80 s | 2340–2399 | Outro | *Prove when you made your work.* |

## Scenes

**1. Hook.** A minimal editor shows `chapter-3.md`. The cursor types a sentence and the file saves.
The caption types on. The OAKe window fades in behind the editor, ready for scene 2.

**2. Protect a folder.** On the stage, a cursor drags a `thesis-draft` folder icon onto the OAKe window,
which shows the empty Home ("Prove when you made your work", "Add a folder").
The "Drop it anywhere" overlay appears, then the add-folder screen with the checkbox
"Publish proofs publicly for this folder", which the cursor ticks. On confirm, the folder card springs onto
Home under "Your folders".

**3. It saves for you.** In the folder view, under the "Versions" list, new rows slide in at the top as the
editor in the corner changes the file (#1, #2, #3, with times about a minute apart). The status line reads
"Saved, proof coming soon". A small menu-bar strip at the top of the stage shows the OAKe tray icon and its tooltip
changing to match the status. (The app updates the tray **tooltip**, not the icon, so the video shows the
tooltip.)

**4. Proof of time, the hero scene.** The camera pushes in on the folder view, then cuts to a full-stage pipeline
drawn as oak roots growing left to right. Each node lights up sage when it completes:
1. The files' rows collapse into one SHA-256 fingerprint in scrolling monospace hex, shown as tree rings.
2. A key glyph appears: "Signed with your Ed25519 key".
3. A sealed digest forks to two authorities, labeled **EU · Certum** and **US · DigiCert**, and returns
   two timestamp tokens. The status chip changes to "Proven".
4. The digest is batched into an OpenTimestamps Merkle tree, shown as small leaves merging upward.
5. A card reads **"A few hours later…"** while a clock spins. Then a Bitcoin block appears and the chip
   changes to "Confirmed on Bitcoin".

At the end, the camera pulls back to the folder view. The cursor hovers "Prove now" and the line beneath reads
"on demand, any time". Status walk: "Saved, proof coming soon" → "Getting proof of time…" → "Proven" →
(time skip) → "Confirmed on Bitcoin".

**5. Private by design.** A glass boundary is labeled "this computer". File icons fly at it, bounce off and
settle back inside. One tiny hash token passes through to three small destinations: timestamp
authorities, a Bitcoin calendar, and (only if you chose it) the public record. Caption: the app's own
line, "Your files never leave this computer."

**6. Replay.** The "Replay" button opens the replay view. The cursor drags the timeline scrubber across
versions. The file list's diff badges change, and a green check ticks in per file as it's rehashed. The diff
pane shows the `chapter-3.md` lines that changed. "Restore this version" opens a restore into
`thesis-draft (restored 17 Dec)/`.

**7. Share and verify.** From a version row, the proof drawer exports `thesis-draft-v3.oake.zip`, then the
"Provenance certificate saved" modal appears with a printable certificate sliding up. The bundle flies to a
second window labeled "Someone else's computer". There, it's dropped on "Check a file" and the verdict shows a
valid signature and both timestamp checks in sage. A quick "See the public record ↗" button pulses.

**8. Make it yours.** The theme popover opens and the window re-skins in quick steps: Light → Dark →
Parchment → Forest → Midnight. Three badges slide in: macOS, Windows, Linux.

**9. Outro.** The logo grows from a seed into an oak, then the tagline (see below) appears with "OAKe Desktop ·
Madara Labs · Open source, Apache-2.0".

## Tagline: pick one

- **A. "Prove when you made your work."** This is already the app's empty-state heading, so it's consistent and the shortest. (Recommended.)
- B. "OAKe Desktop: proof your work existed, when it did." (from the brief)
- C. "Your work, timestamped. Your files, never uploaded."

## Accuracy notes (checked against the code)

- The timestamp authorities and calendars **don't receive the fingerprint itself**. They receive a digest
  of the fingerprint, key, signature and chain position (`OAKe-stamp/v3`, README). Scene 4 labels that
  step "a sealed digest", not "your fingerprint".
- Publishing to the public record is **opt-in per folder**. Scene 5 marks it "only if you chose it".
  The ledger gets the fingerprint, public key and signature, never files, file names or the folder name.
- "Check a file" **never shows a bundle's own Bitcoin claim as confirmed** (`UI-COMMANDS.md`). So scene 7's
  verdict shows the signature and the timestamp checks, not "Confirmed on Bitcoin".
- "Proven" is the app's label for the `timestamped` state. Bitcoin confirmation is shown after a time-skip.
- Nothing says "eIDAS qualified" or "legally binding". There are no people, logos or testimonials.

## Before building: what I need

- **Fonts:** the repo doesn't bundle Space Grotesk or Manrope (`styles.css` uses system fonts only). For
  deterministic renders I'd download both from Google Fonts (SIL OFL) into `video/assets/fonts/`.
- **Install:** `hyperframes` 0.10.46 goes into `video/` as a dev dependency. Puppeteer downloads its own
  Chrome for Testing (~150 MB) to `~/.cache`. Google Chrome isn't installed here, only Brave.

## Changes made while building (checked against the app's code)

- **Scene 3, tray:** the app's tray tooltip shows the folder count ("OAKe · 1 folder protected"), not
  the status, so the video shows that.
- **Scene 3, caption:** "Every change, saved on your computer." The app saves a version whenever files
  change (watcher) and also checks every 60 s.
- **Scene 4:** ends with the app's real "Confirmed on Bitcoin" desktop notification. The block
  number is a placeholder (#123456).
- **Scenes 8–9:** the themes scene runs 74–77 s and the outro 77–80 s, so the tagline stays on screen for 2 s.
