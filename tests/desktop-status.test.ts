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
		assert.match(st.text, /^Proven .* · Waiting for Bitcoin$/);
		assert.equal(st.link, url);
		assert.equal(st.sub, '');
	});

	it('says "Confirmed on Bitcoin" only for a confirmed proof', () => {
		const confirmed = S.folderStatus({ ...base, snaps: [snap('a', proof('confirmed', { public_seq: 9, public_url: 'u', btc_block: 1 }))] });
		assert.match(confirmed.text, /Confirmed on Bitcoin$/);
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
		assert.match(S.folderStatus({ ...base, snaps, publish: false }).text, /Kept private on this computer$/);
		assert.match(S.folderStatus({ ...base, snaps, publish: null }).text, /Not published$/);
		assert.match(S.folderStatus({ ...base, snaps, offline: true }).text, /Offline: will publish later$/);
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
		const saved = S.folderStatus({ ...base, snaps: [snap('a', proof('saved'))], problem: { step: 'timestamp', retryAt: NOW } });
		assert.equal(saved.text, 'Saved, not proven yet');
	});

	it('retries no sooner than ten minutes, or later if the ledger asks', () => {
		assert.equal(S.retryAt(null, NOW), NOW + 10 * 60_000);
		assert.equal(S.retryAt({ retry_after_secs: 3600 }, NOW), NOW + HOUR);
		assert.equal(S.nextProofAt(0, 0, NOW), null);
		assert.equal(S.nextProofAt(6, NOW - HOUR, NOW), NOW + 5 * HOUR);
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
});
