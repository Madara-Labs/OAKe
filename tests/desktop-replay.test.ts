import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('Desktop replay & rehash mock', () => {
	it('replays, diffs, rehashes, and restores a protected folder', async () => {
		const { mockHandlers: h } = await import('../desktop/dev-mock.mjs');
		const [thesis] = await h.list_workspaces();

		const opened = await h.open_replay({ source_kind: 'workspace', path: thesis.path });
		assert.equal(opened.ok, true);
		assert.equal(opened.source_kind, 'workspace');
		assert.ok(opened.snapshots.length >= 2);
		assert.ok(opened.total_files_rehashed > 0);
		assert.equal(opened.snapshots[0].recorded_manifest_hash, opened.snapshots[0].recomputed_manifest_hash);

		const second = opened.snapshots[1];
		const detail = await h.replay_state({ session_id: opened.session_id, sequence: second.sequence });
		assert.equal(detail.frame.sequence, second.sequence);
		assert.ok(detail.files.length > 0);
		assert.ok(detail.files.every((f: any) => f.ok));

		const changed = detail.files.find((f: any) => f.status === 'modified' || f.status === 'added') || detail.files[0];
		const diff = await h.replay_file_diff({
			session_id: opened.session_id,
			sequence: second.sequence,
			file_path: changed.path
		});
		assert.equal(diff.hash_ok, true);
		assert.equal(diff.recorded_sha256, diff.recomputed_sha256);

		const single = await h.replay_rehash({ session_id: opened.session_id, sequence: second.sequence });
		assert.equal(single.ok, true);
		assert.equal(single.snapshots.length, 1);

		const all = await h.replay_rehash({ session_id: opened.session_id, sequence: null });
		assert.equal(all.ok, true);
		assert.equal(all.snapshots.length, opened.snapshots.length);

		const restored = await h.replay_restore({
			session_id: opened.session_id,
			sequence: second.sequence,
			destination: '~/Desktop/restored-copy'
		});
		assert.ok(restored.files_restored > 0);

		await h.close_replay({ session_id: opened.session_id });
	});

	it('never reports a replay file as Bitcoin-confirmed and flags tampered versions', async () => {
		const { mockHandlers: h } = await import('../desktop/dev-mock.mjs');

		const clean = await h.open_replay({ source_kind: 'file', path: '~/Downloads/Thesis drafts.oake-replay' });
		assert.equal(clean.ok, true);
		assert.ok(clean.snapshots.every((s: any) => s.proof.state !== 'confirmed' && s.proof.btc_block === null));
		await h.close_replay({ session_id: clean.session_id });

		const tampered = await h.open_replay({ source_kind: 'file', path: '~/Downloads/tampered.oake-replay' });
		assert.equal(tampered.ok, false);
		const badFrame = tampered.snapshots.find((s: any) => !s.ok);
		assert.ok(badFrame, 'expected at least one tampered version');
		assert.equal(badFrame.manifest_ok, false);
		assert.notEqual(badFrame.recorded_manifest_hash, badFrame.recomputed_manifest_hash);

		const badState = await h.replay_state({ session_id: tampered.session_id, sequence: badFrame.sequence });
		const badFile = badState.files.find((f: any) => !f.ok);
		assert.ok(badFile, 'expected mismatched file in tampered version');
		assert.notEqual(badFile.recorded_sha256, badFile.recomputed_sha256);

		await assert.rejects(() =>
			h.replay_restore({
				session_id: tampered.session_id,
				sequence: badFrame.sequence,
				destination: '~/Desktop/should-fail'
			})
		);
		await h.close_replay({ session_id: tampered.session_id });
	});
});
