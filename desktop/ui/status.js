/**
 * One plain status per folder, worked out from what the backend reported.
 * Kept free of DOM and backend calls so it can be tested.
 *
 * Honesty rules:
 * - "Proven" only for a version whose proof state is "timestamped" or "confirmed". The backend
 *   sets those only when a timestamp token's signature was checked.
 * - "Confirmed on Bitcoin" only when the backend says "confirmed", which it says only when the
 *   public ledger's own Bitcoin check passed.
 */
(() => {
	'use strict';

	const MINUTE = 60_000;

	function clock(ms) {
		return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	}

	function when(iso) {
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return '';
		return d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
	}

	/** The newest version whose proof was checked, or null. */
	function newestProven(snaps) {
		return (snaps || []).find((s) => s.proof && (s.proof.state === 'timestamped' || s.proof.state === 'confirmed')) || null;
	}

	/** What went wrong, what OAKe will do, in one or two sentences. */
	function problemText(problem) {
		if (!problem) return '';
		const later = problem.retryAt ? ` OAKe will try again around ${clock(problem.retryAt)}.` : ' OAKe will try again later.';
		if (problem.step === 'timestamp') {
			return `The timestamp services can't be reached right now.${later} Your work is still being saved.`;
		}
		switch (problem.kind) {
			case 'offline':
				return `The public ledger can't be reached. Check your internet connection.${later}`;
			case 'limit':
				return `The public ledger has had too many proofs from you or your network today.${later}`;
			case 'full':
				return `The public ledger isn't taking new proofs for now.${later}`;
			case 'refused':
				return `The public ledger didn't accept this proof${problem.message ? ` (“${problem.message}”)` : ''}. It stays proven on this computer. Choose Try now to send it again.`;
			default:
				return `The public ledger is busy right now.${later}`;
		}
	}

	/**
	 * @param f {
	 *   exists, snaps (null while loading), publish (true | false | null = not chosen),
	 *   phase ('saving' | 'timestamping' | 'publishing' | null), problem, offline,
	 *   hours (proof schedule, 0 = off), nextProofAt (ms or null)
	 * }
	 * @returns { tone: 'ok' | 'busy' | 'warn' | 'muted', text, sub, link }
	 *   `link` is the public record URL of the newest proven version, when there is one.
	 */
	function folderStatus(f) {
		if (f.exists === false) return { tone: 'warn', text: 'Folder not found', sub: 'It may have been moved or renamed.', link: null };
		if (f.phase === 'saving') return { tone: 'busy', text: 'Saving…', sub: '', link: null };
		if (f.phase === 'timestamping') return { tone: 'busy', text: 'Getting proof of time…', sub: '', link: null };
		if (f.phase === 'publishing') return { tone: 'busy', text: 'Publishing the public record…', sub: '', link: null };
		if (!f.snaps) return { tone: 'muted', text: 'Loading…', sub: '', link: null };
		if (!f.snaps.length) return { tone: 'muted', text: 'Waiting for the first save', sub: 'Empty folders have nothing to prove yet.', link: null };

		const proven = newestProven(f.snaps);
		const head = f.snaps[0];
		const pendingChanges = !proven || proven.id !== head.id;
		let sub = '';
		if (pendingChanges && proven) {
			if (f.offline) sub = 'Changes saved. They will be proven when you are back online.';
			else if (!f.hours) sub = 'Changes saved. Proofs are switched off in Settings.';
			else if (f.nextProofAt) sub = `Changes saved. Next proof around ${clock(f.nextProofAt)}.`;
			else sub = 'Changes saved. They will be proven soon.';
		}

		if (!proven) {
			if (f.offline) return { tone: 'warn', text: 'Offline: will prove and publish later', sub: 'Your work is saved on this computer.', link: null };
			if (f.problem && f.problem.step === 'timestamp') return { tone: 'warn', text: 'Saved, not proven yet', sub: problemText(f.problem), link: null };
			if (!f.hours) return { tone: 'muted', text: 'Saved, not proven', sub: 'Proofs are switched off in Settings.', link: null };
			return { tone: 'muted', text: 'Saved, proof coming soon', sub: '', link: null };
		}

		const p = proven.proof;
		const base = `Proven ${when(p.anchored_at)}`;
		const link = p.public_url || null;
		if (p.state === 'confirmed') return { tone: 'ok', text: `${base} · Confirmed on Bitcoin`, sub, link };
		if (f.publish === false) return { tone: 'ok', text: `${base} · Kept private on this computer`, sub, link };
		if (f.publish !== true) return { tone: 'ok', text: `${base} · Not published`, sub, link };
		if (!link) {
			if (f.offline) return { tone: 'warn', text: `${base} · Offline: will publish later`, sub, link };
			if (f.problem && f.problem.step === 'publish') return { tone: 'warn', text: `${base}, but not published yet`, sub: problemText(f.problem), link };
			return { tone: 'ok', text: `${base} · Publishing soon`, sub, link };
		}
		return { tone: 'ok', text: `${base} · Waiting for Bitcoin`, sub, link };
	}

	/** When the next scheduled proof is due, or null if proofs are off. */
	function nextProofAt(hours, lastRunMs, nowMs) {
		if (!hours) return null;
		if (!lastRunMs) return nowMs + MINUTE;
		return Math.max(nowMs + MINUTE, lastRunMs + hours * 3_600_000);
	}

	/** When to try publishing again after a problem: the ledger's hint, at least ten minutes. */
	function retryAt(problem, nowMs) {
		const hint = Number(problem && problem.retry_after_secs) * 1000 || 0;
		return nowMs + Math.max(10 * MINUTE, hint);
	}

	globalThis.OakeStatus = { folderStatus, problemText, newestProven, nextProofAt, retryAt };
})();
