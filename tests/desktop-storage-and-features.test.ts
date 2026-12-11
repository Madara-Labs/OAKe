import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { wrapMocks } from '../desktop/dev-mock.mjs';

describe('Desktop storage footprint, safe pruning, and companion commands', () => {
	it('measures storage, previews pruning, compacts losslessly, and preserves proven & pinned versions', async () => {
		const api = wrapMocks();
		const folders = await api.list_workspaces();
		const target = folders.find((f) => f.exists !== false);
		assert.ok(target, 'expected at least one existing mock folder');

		const before = await api.folder_storage_info({ path: target.path });
		assert.ok(before.total_bytes > 0);
		assert.ok(before.snapshot_count > 0);
		assert.ok(before.git_loose_objects > 0);

		const overview = await api.all_storage_info();
		assert.ok(overview.total_bytes >= before.total_bytes);
		assert.equal(overview.folders.length, folders.length);

		// Pin the newest unproven snapshot so safe pruning must keep it too.
		const snapsBefore = await api.list_snapshots({ path: target.path });
		const midSnap = snapsBefore[Math.min(2, snapsBefore.length - 1)];
		const updated = await api.set_snapshot_meta({
			path: target.path,
			snapshot_id: midSnap.id,
			note: 'Camera-ready manuscript',
			pinned: true
		});
		assert.equal(updated.pinned, true);
		assert.equal(updated.note, 'Camera-ready manuscript');

		// Lossless compaction removes loose objects without removing any snapshots.
		const compacted = await api.compact_folder_storage({ path: target.path });
		assert.equal(compacted.verified_after, true);
		assert.equal(compacted.pruned_snapshots, 0);
		assert.equal(compacted.kept_snapshots, snapsBefore.length);
		const afterCompact = await api.folder_storage_info({ path: target.path });
		assert.equal(afterCompact.git_loose_objects, 0);

		// Dry-run preview & safe pruning with proven_only keeps proven + pinned + head.
		const preview = await api.preview_prune_storage({ path: target.path, policy: 'proven_only' });
		assert.equal(preview.total_snapshots, snapsBefore.length);
		assert.ok(preview.proven_kept >= 1);
		assert.ok(preview.pinned_kept >= 1);

		const pruned = await api.prune_folder_storage({ path: target.path, policy: 'proven_only' });
		assert.equal(pruned.verified_after, true);
		assert.equal(pruned.kept_snapshots, preview.kept_snapshots);

		const snapsAfter = await api.list_snapshots({ path: target.path });
		assert.equal(snapsAfter.length, pruned.kept_snapshots);
		assert.ok(snapsAfter.some((s) => s.id === midSnap.id && s.pinned), 'pinned snapshot must survive pruning');
	});

	it('supports per-folder cadence, ignore rules, replay A-vs-B diff, and single-file restore', async () => {
		const api = wrapMocks();
		const folders = await api.list_workspaces();
		const target = folders.find((f) => f.exists !== false);

		const cadence = await api.set_folder_interval({ path: target.path, hours: 1 });
		assert.equal(cadence.proof_interval_hours, 1);

		const ig = await api.save_folder_ignore_rules({
			path: target.path,
			oakeignore_content: 'raw-data/\n*.parquet\n',
			respect_gitignore: false
		});
		assert.equal(ig.respect_gitignore, false);
		assert.equal(ig.oakeignore_exists, true);
		assert.match(ig.oakeignore_content, /raw-data/);

		const sess = await api.open_replay({ source_kind: 'workspace', path: target.path });
		assert.ok(sess.snapshots.length >= 2);
		const firstSeq = sess.snapshots[0].sequence;
		const lastSeq = sess.snapshots[sess.snapshots.length - 1].sequence;
		const stateCmp = await api.replay_state({
			session_id: sess.session_id,
			sequence: lastSeq,
			compare_sequence: firstSeq
		});
		assert.ok(stateCmp.files.length > 0);
		const liveFile = stateCmp.files.find((f) => f.status !== 'removed');
		assert.ok(liveFile);
		const diffCmp = await api.replay_file_diff({
			session_id: sess.session_id,
			sequence: lastSeq,
			file_path: liveFile.path,
			compare_sequence: firstSeq
		});
		assert.equal(diffCmp.path, liveFile.path);
		const restored = await api.replay_restore_file({
			session_id: sess.session_id,
			sequence: lastSeq,
			file_path: liveFile.path,
			destination_file: '~/Desktop/restored-single-file.txt'
		});
		assert.equal(restored.files_restored, 1);
		await api.close_replay({ session_id: sess.session_id });
	});

	it('registers native file associations and wires desktop background & storage UI', () => {
		const conf = JSON.parse(fs.readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
		assert.ok(Array.isArray(conf.bundle.fileAssociations));
		assert.ok(conf.bundle.fileAssociations.some((fa) => fa.ext.includes('oake-replay')));

		const ui = fs.readFileSync('desktop/ui/app.js', 'utf8');
		for (const marker of [
			'openStorageModal',
			'prune_folder_storage',
			'compact_folder_storage',
			'relink_workspace',
			'save_folder_ignore_rules',
			'replay_restore_file',
			'export_proof_certificate',
			'rotate_key_desktop',
			'oake://folder-changed',
			'oake://open-path'
		]) {
			assert.ok(ui.includes(marker), `expected ${marker} in desktop/ui/app.js`);
		}
	});
});
