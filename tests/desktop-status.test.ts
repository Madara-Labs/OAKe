import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

await import('../desktop/ui/status.js');
const S = (globalThis as any).OakeStatus;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-02T15:00:00Z');

const proof = (state: string, extra: Record<string, unknown> = {}) => ({
	state,
	anchored_at: state === 'saved' ? null : '2026-12-02T13:53:00Z',
	tsa_count: state === 'saved' ? 0 : 2,
	btc_block: null,
	public_seq: null,
	public_url: null,
	...extra
});
const snap = (id: string, p: Record<string, unknown>) => ({ id, taken_at: '2026-12-02T13:50:00Z', proof: p });
const base = { exists: true, publish: true, phase: null, problem: null, offline: false, hours: 6, nextProofAt: NOW + HOUR };

describe('Desktop folder status', () => {
	it('shows each step of the automatic flow while it runs', () => {
		assert.equal(S.folderStatus({ ...base, snaps: [], phase: 'saving' }).text, 'Saving…');
		assert.equal(S.folderStatus({ ...base, snaps: [], phase: 'timestamping' }).text, 'Getting proof of time…');
		assert.equal(S.folderStatus({ ...base, snaps: [], phase: 'publishing' }).text, 'Publishing the public record…');
	});

	it('says "Waiting for Bitcoin" once published, and links to the public record', () => {
		const url = 'https://madaralabs.cc/records/view?seq=9';
		const st = S.folderStatus({ ...base, snaps: [snap('a', proof('timestamped', { public_seq: 9, public_url: url }))] });
		assert.match(st.text, /^Proven .*, waiting for Bitcoin$/);
		assert.equal(st.link, url);
		assert.equal(st.sub, '');
	});

	it('says "Confirmed on Bitcoin" only for a confirmed proof', () => {
		const confirmed = S.folderStatus({ ...base, snaps: [snap('a', proof('confirmed', { public_seq: 9, public_url: 'u', btc_block: 1 }))] });
		assert.match(confirmed.text, /confirmed on Bitcoin$/);
		for (const state of ['saved', 'timestamped']) {
			const st = S.folderStatus({ ...base, snaps: [snap('a', proof(state, { btc_block: 925000, public_url: 'u', public_seq: 1 }))] });
			assert.doesNotMatch(st.text, /Bitcoin.*Confirmed|Confirmed/, state);
		}
	});

	it('never says "Proven" for a version without a checked proof', () => {
		const st = S.folderStatus({ ...base, snaps: [snap('a', proof('saved'))] });
		assert.doesNotMatch(st.text, /Proven/);
		assert.equal(S.newestProven([snap('a', proof('saved'))]), null);
	});

	it('names changes waiting for the next proof', () => {
		const snaps = [snap('b', proof('saved')), snap('a', proof('timestamped', { public_seq: 1, public_url: 'u' }))];
		assert.match(S.folderStatus({ ...base, snaps }).sub, /^Changes saved\. Next proof around /);
		assert.match(S.folderStatus({ ...base, snaps, offline: true }).sub, /back online/);
		assert.match(S.folderStatus({ ...base, snaps, hours: 0 }).sub, /switched off/);
	});

	it('is honest about private, undecided and offline folders', () => {
		const snaps = [snap('a', proof('timestamped'))];
		assert.match(S.folderStatus({ ...base, snaps, publish: false }).text, /kept private on this computer$/);
		assert.match(S.folderStatus({ ...base, snaps, publish: null }).text, /not published$/);
		assert.match(S.folderStatus({ ...base, snaps, offline: true }).text, /offline so it will publish later$/);
		assert.equal(S.folderStatus({ ...base, snaps: [snap('a', proof('saved'))], offline: true }).text, 'Offline: will prove and publish later');
	});

	it('explains failures in plain words and says when OAKe tries again', () => {
		const snaps = [snap('a', proof('timestamped'))];
		const problem = { step: 'publish', kind: 'limit', retryAt: NOW + HOUR };
		const st = S.folderStatus({ ...base, snaps, problem });
		assert.equal(st.tone, 'warn');
		assert.match(st.text, /but not published yet$/);
		assert.match(st.sub, /too many proofs .* OAKe will try again around /);
		for (const kind of ['offline', 'busy', 'full', 'refused']) {
			assert.ok(S.problemText({ step: 'publish', kind, retryAt: NOW }).length > 20, kind);
		}
		assert.match(S.problemText({ step: 'timestamp', retryAt: NOW }), /timestamp services .* still being saved/);
		assert.match(S.problemText({ step: 'timestamp', kind: 'limit', retryAt: NOW }), /wait a moment.*OAKe will try again around /);
		const saved = S.folderStatus({ ...base, snaps: [snap('a', proof('saved'))], problem: { step: 'timestamp', retryAt: NOW } });
		assert.equal(saved.text, 'Saved, not proven yet');
	});

	it('distinguishes provisional vs pending vs upgraded and never labels provisional as "Waiting for Bitcoin"', () => {
		const url = 'https://madaralabs.cc/records/view?seq=6';
		const pending = S.folderStatus({
			...base,
			now: NOW,
			snaps: [snap('a', proof('timestamped', { ots_status: 'pending', public_seq: 6, public_url: url }))]
		});
		assert.equal(pending.tone, 'ok');
		assert.match(pending.text, /^Proven .*, waiting for Bitcoin$/);

		const provisionalCooldown = S.folderStatus({
			...base,
			now: NOW,
			snaps: [snap('a', proof('timestamped', {
				ots_status: 'provisional',
				ots_reason: 'cooldown',
				ots_retry_until_ms: NOW + 29_000,
				public_seq: 6,
				public_url: url
			}))]
		});
		assert.equal(provisionalCooldown.tone, 'warn');
		assert.doesNotMatch(provisionalCooldown.text, /waiting for Bitcoin/i);
		assert.match(provisionalCooldown.text, /Bitcoin proof not sent yet$/);
		assert.match(provisionalCooldown.sub, /cooldown active \(29s remaining\)/);

		const provisionalBackoff = S.folderStatus({
			...base,
			now: NOW,
			snaps: [snap('a', proof('timestamped', {
				ots_status: 'provisional',
				ots_reason: 'calendar_backoff',
				ots_retry_until_ms: NOW + 5 * 60_000,
				public_seq: 6,
				public_url: url
			}))]
		});
		assert.equal(provisionalBackoff.tone, 'warn');
		assert.doesNotMatch(provisionalBackoff.text, /waiting for Bitcoin/i);
		assert.match(provisionalBackoff.sub, /temporarily in backoff until /);

		const provisionalUnreachable = S.folderStatus({
			...base,
			now: NOW,
			publish: false,
			snaps: [snap('a', proof('timestamped', {
				ots_status: 'provisional',
				ots_reason: 'calendar_unreachable',
				ots_error: 'HTTP 503 from alice'
			}))]
		});
		assert.equal(provisionalUnreachable.tone, 'warn');
		assert.match(provisionalUnreachable.text, /kept private, Bitcoin proof not sent yet$/);
		assert.match(provisionalUnreachable.sub, /HTTP 503 from alice/);

		const upgraded = S.folderStatus({
			...base,
			now: NOW,
			snaps: [snap('a', proof('confirmed', { ots_status: 'upgraded', public_seq: 6, public_url: url, btc_block: 925000 }))]
		});
		assert.equal(upgraded.tone, 'ok');
		assert.match(upgraded.text, /confirmed on Bitcoin$/);
	});

	it('enables "Send to Bitcoin now" only when a provisional proof exists and cooldown/backoff has cleared', () => {
		const pendingOnly = S.sendBitcoinState({
			exists: true, phase: null, busy: false, offline: false, now: NOW,
			snaps: [snap('a', proof('timestamped', { ots_status: 'pending' }))]
		});
		assert.equal(pendingOnly.show, false);

		const inCooldown = S.sendBitcoinState({
			exists: true, phase: null, busy: false, offline: false, now: NOW,
			snaps: [snap('a', proof('timestamped', { ots_status: 'provisional', ots_reason: 'cooldown', ots_retry_until_ms: NOW + 29_000 }))]
		});
		assert.equal(inCooldown.show, true);
		assert.equal(inCooldown.disabled, true);
		assert.equal(inCooldown.reason, 'cooldown');
		assert.equal(inCooldown.retryUntil, NOW + 29_000);
		assert.match(inCooldown.note, /29s remaining/);

		const ready = S.sendBitcoinState({
			exists: true, phase: null, busy: false, offline: false, now: NOW + 30_000,
			snaps: [snap('a', proof('timestamped', { ots_status: 'provisional', ots_reason: 'cooldown', ots_retry_until_ms: NOW + 29_000 }))]
		});
		assert.equal(ready.show, true);
		assert.equal(ready.disabled, false);
		assert.equal(ready.retryUntil, null);

		const offlineState = S.sendBitcoinState({
			exists: true, phase: null, busy: false, offline: true, now: NOW + 30_000,
			snaps: [snap('a', proof('timestamped', { ots_status: 'provisional', ots_reason: 'offline' }))]
		});
		assert.equal(offlineState.show, true);
		assert.equal(offlineState.disabled, true);
		assert.equal(offlineState.reason, 'offline');
	});

	it('retries no sooner than ten minutes, or later if the ledger asks', () => {
		assert.equal(S.retryAt(null, NOW), NOW + 10 * 60_000);
		assert.equal(S.retryAt({ retry_after_secs: 3600 }, NOW), NOW + HOUR);
		assert.equal(S.nextProofAt(0, 0, NOW), null);
		assert.equal(S.nextProofAt(6, NOW - HOUR, NOW), NOW + 5 * HOUR);
	});
});

describe('Prove now availability', () => {
	const changed = [snap('b', proof('saved')), snap('a', proof('timestamped', { public_seq: 1, public_url: 'u' }))];
	const readyBase = { exists: true, snaps: changed, publish: true, phase: null, busy: false, offline: false, manualProofAt: 0, now: NOW };

	it('is enabled when changes are waiting, with a plain caption matching publish state', () => {
		const pub = S.proveNowState(readyBase);
		assert.equal(pub.disabled, false);
		assert.equal(pub.reason, null);
		assert.equal(pub.note, 'Gets proof of time for the folder as it is now, and publishes its public record.');

		for (const publish of [false, null]) {
			const priv = S.proveNowState({ ...readyBase, publish });
			assert.equal(priv.disabled, false);
			assert.equal(priv.note, 'Gets proof of time for the folder as it is now, and keeps it on this computer.');
		}

		const firstOnly = S.proveNowState({ ...readyBase, snaps: [snap('a', proof('saved'))] });
		assert.equal(firstOnly.disabled, false);
	});

	it('is disabled offline, while running, or for missing, loading, or empty folders', () => {
		const off = S.proveNowState({ ...readyBase, offline: true });
		assert.equal(off.disabled, true);
		assert.equal(off.reason, 'offline');
		assert.equal(off.note, 'Not available offline.');

		for (const phase of ['saving', 'timestamping', 'publishing']) {
			const run = S.proveNowState({ ...readyBase, phase });
			assert.equal(run.disabled, true);
			assert.equal(run.reason, 'running');
		}
		assert.equal(S.proveNowState({ ...readyBase, busy: true }).reason, 'running');
		assert.equal(S.proveNowState({ ...readyBase, exists: false }).reason, 'missing');
		assert.equal(S.proveNowState({ ...readyBase, snaps: null }).reason, 'loading');
		assert.equal(S.proveNowState({ ...readyBase, snaps: [] }).reason, 'empty');
	});

	it('is disabled when nothing has changed since the last proof', () => {
		for (const state of ['timestamped', 'confirmed']) {
			const st = S.proveNowState({ ...readyBase, snaps: [snap('a', proof(state))] });
			assert.equal(st.disabled, true);
			assert.equal(st.reason, 'unchanged');
			assert.match(st.note, /^Already proven: nothing has changed since .+\.$/);
		}
	});

	it('enforces a 1-minute cooldown after a manual proof and re-enables once it expires', () => {
		const during = S.proveNowState({ ...readyBase, manualProofAt: NOW - 20_000, now: NOW });
		assert.equal(during.disabled, true);
		assert.equal(during.reason, 'cooldown');
		assert.equal(during.cooldownUntil, NOW + 40_000);
		assert.equal(during.cooldownDurationMs, S.MANUAL_COOLDOWN_MS);
		assert.match(during.note, /^Wait a minute before proving again \(ready at .+\)\.$/);

		const after = S.proveNowState({ ...readyBase, manualProofAt: NOW - 60_000, now: NOW });
		assert.equal(after.disabled, false);
		assert.equal(after.reason, null);
		assert.equal(after.cooldownUntil, null);
		assert.equal(after.cooldownDurationMs, null);

		// Clock skew backwards does not trap the button forever.
		const skewed = S.proveNowState({ ...readyBase, manualProofAt: NOW + 5 * 60_000, now: NOW });
		assert.equal(skewed.disabled, false);
	});

	it('computes live cooldown progress and formatted countdown labels for the visual cue', () => {
		assert.equal(S.formatCooldown(0), '0s');
		assert.equal(S.formatCooldown(9), '9s');
		assert.equal(S.formatCooldown(60), '1m');
		assert.equal(S.formatCooldown(65), '1m 05s');
		assert.equal(S.formatCooldown(300), '5m');
		assert.equal(S.formatCooldown(3900), '1h 5m');

		assert.equal(S.cooldownMetrics(0, 60_000, NOW), null);
		assert.equal(S.cooldownMetrics(NOW, 60_000, NOW), null);
		assert.equal(S.cooldownMetrics(NOW - 1000, 60_000, NOW), null);

		const mid = S.cooldownMetrics(NOW + 30_000, 60_000, NOW);
		assert.equal(mid.remainingSecs, 30);
		assert.equal(mid.progress, 0.5);
		assert.equal(mid.pct, 50);
		assert.equal(mid.label, '30s');

		const nearEnd = S.cooldownMetrics(NOW + 1200, 60_000, NOW);
		assert.equal(nearEnd.remainingSecs, 2);
		assert.equal(nearEnd.pct, 98);
		assert.equal(nearEnd.label, '2s');

		// Longer backoff windows expand totalMs so progress never goes negative.
		const backoff = S.cooldownMetrics(NOW + 300_000, 60_000, NOW);
		assert.equal(backoff.totalMs, 300_000);
		assert.equal(backoff.progress, 0);
		assert.equal(backoff.label, '5m');
	});
});

describe('Desktop UI wording', () => {
	const ui = ['desktop/ui/app.js', 'desktop/ui/index.html', 'desktop/ui/status.js'].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
	// Text a user can read: string literals and markup, without code comments.
	const visible = ui
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '')
		.replace(/\.\w+\(/g, '.call(');

	it('uses no git words and no "Snapshot now"', () => {
		for (const word of [/\bcommit/i, /\brepo(sitory)?\b/i, /\bbranch/i, /\bgit\b/i, /\bpush\b/i, /Snapshot now/, /Timestamp now/]) {
			assert.doesNotMatch(visible, word, String(word));
		}
	});

	it('says on the add-folder screen that proofs are published publicly, with a way to turn it off', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.match(app, /PUBLIC_SENTENCE = 'A public record of each proof is published at madaralabs\.cc\. It shows a fingerprint and the time, never your files/);
		assert.match(app, /id="protect-publish"[^>]*> Publish proofs publicly for this folder/);
	});

	it('never shows a replay or proof file’s own Bitcoin claim as confirmed', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.doesNotMatch(app, /ots_status === 'upgraded' \? 'confirmed'/);
	});

	it('loads the status rules before the app', () => {
		const html = fs.readFileSync('desktop/ui/index.html', 'utf8');
		assert.ok(html.indexOf('status.js') > 0 && html.indexOf('status.js') < html.indexOf('app.js'));
	});

	it('labels the manual proof button "Prove now" without using the word "timestamp"', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.match(app, /data-action="prove-now"[^>]*>Prove now<\/button>/);
		assert.doesNotMatch(app, /data-action="prove-now"[^>]*>[^<]*timestamp/i);
	});

	it('records the 1-minute cooldown after automatic calendar proofs too, and notes provisional Bitcoin status', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.match(app, /if \(manual \|\| anchorRes\?\.ots_status !== 'provisional'\)/);
		assert.match(app, /Bitcoin couldn’t be submitted yet — OAKe will try again later\./);
	});
});

describe('Desktop preview mock', () => {
	it('publishes only when the folder chose to, and confirms Bitcoin only for published proofs', async () => {
		const { mockHandlers: h } = await import('../desktop/dev-mock.mjs');
		const [thesis, lab] = await h.list_workspaces();
		const thesisSnaps = await h.list_snapshots({ path: thesis.path });
		assert.ok(thesisSnaps.some((s: any) => s.proof.state === 'confirmed' && s.proof.public_url));
		const labSnaps = await h.list_snapshots({ path: lab.path });
		assert.ok(labSnaps.every((s: any) => s.proof.state !== 'confirmed' && s.proof.public_url === null));
		assert.equal((await h.folder_settings({ path: lab.path })).publish, null);
		assert.equal((await h.sync_proofs({ path: lab.path, offline: false })).published, 0);
		await h.set_folder_publish({ path: lab.path, publish: true });
		assert.equal((await h.sync_proofs({ path: lab.path, offline: true })).published, 0);
		const r = await h.sync_proofs({ path: lab.path, offline: false });
		assert.ok(r.published > 0 && r.unpublished === 0);
	});

	it('returns anchored: false when nothing changed since the last proof', async () => {
		const { mockHandlers: h } = await import('../desktop/dev-mock.mjs');
		const added = await h.add_workspace({ path: '~/Documents/Prove now test' });
		try {
			const first = await h.anchor_workspace({ path: added.path, offline: false });
			assert.equal(first.anchored, true);
			const second = await h.anchor_workspace({ path: added.path, offline: false });
			assert.equal(second.anchored, false);
			assert.equal(second.covers_snapshots, 0);
		} finally {
			await h.remove_workspace({ path: added.path });
		}
	});

	it('surfaces provisional status in UI controls and upgrades provisional proofs once eligible', async () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		assert.match(app, /data-action="send-bitcoin"[^>]*>Send to Bitcoin now<\/button>/);
		assert.match(app, /otsProvisionalText/);
		assert.match(app, /hasEligibleProvisional/);
	});

	it('renders a live visual cooldown cue (ring, progress bar, and button fill) for active cooldowns', () => {
		const app = fs.readFileSync('desktop/ui/app.js', 'utf8');
		const css = fs.readFileSync('desktop/ui/styles.css', 'utf8');
		assert.match(app, /class="cooldown-cue/);
		assert.match(app, /class="cooldown-ring"/);
		assert.match(app, /role="progressbar"/);
		assert.match(app, /is-cooldown/);
		assert.match(app, /syncCooldownCues/);
		assert.match(css, /\.btn\.is-cooldown::before/);
		assert.match(css, /\.cooldown-ring-fg/);
		assert.match(css, /\.cooldown-bar-fill/);
	});
});
