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
	const MANUAL_COOLDOWN_MS = MINUTE;

	function clock(ms) {
		return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	}

	/** Compact human countdown label for an active cooldown (e.g. "42s", "4m 15s"). */
	function formatCooldown(secs) {
		const s = Math.max(0, Math.ceil(Number(secs) || 0));
		if (s < 60) return `${s}s`;
		if (s < 3600) {
			const m = Math.floor(s / 60);
			const rem = s % 60;
			return rem === 0 ? `${m}m` : `${m}m ${String(rem).padStart(2, '0')}s`;
		}
		const h = Math.floor(s / 3600);
		const m = Math.ceil((s % 3600) / 60);
		return m === 60 ? `${h + 1}h` : `${h}h ${m}m`;
	}

	/**
	 * Live visual metrics for an active cooldown window, or null once it has elapsed.
	 * `progress` rises from 0 (just started) to 1 (ready), `pct` is 0..100.
	 */
	function cooldownMetrics(untilMs, durationMs, nowMs) {
		const now = typeof nowMs === 'number' ? nowMs : Date.now();
		const until = Number(untilMs) || 0;
		if (until <= now) return null;
		const remainingMs = until - now;
		const remainingSecs = Math.ceil(remainingMs / 1000);
		const totalMs = Math.max(Number(durationMs) || MANUAL_COOLDOWN_MS, remainingMs);
		const progress = Math.max(0, Math.min(1, 1 - remainingMs / totalMs));
		return {
			untilMs: until,
			totalMs,
			remainingMs,
			remainingSecs,
			progress,
			pct: Math.round(progress * 1000) / 10,
			label: formatCooldown(remainingSecs)
		};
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
			if (problem.kind === 'limit') {
				return `The timestamp services asked OAKe to wait a moment.${later} Your work is still being saved.`;
			}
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

	/** Plain explanation for why a proof's Bitcoin part is still provisional ("Not sent yet"). */
	function otsProvisionalText(proof, nowMs) {
		const now = typeof nowMs === 'number' ? nowMs : Date.now();
		const reason = proof && proof.ots_reason;
		const retryUntil = Number(proof && proof.ots_retry_until_ms) || 0;
		const fallbackSecs = Number(proof && proof.ots_retry_after_secs) || 0;
		const remainingSecs = retryUntil > now ? Math.ceil((retryUntil - now) / 1000) : fallbackSecs > 0 && !retryUntil ? fallbackSecs : 0;
		if (reason === 'cooldown') {
			return remainingSecs > 0
				? `Bitcoin proof not sent yet — cooldown active (${remainingSecs}s remaining).`
				: 'Bitcoin proof not sent yet — cooldown ended, ready to send.';
		}
		if (reason === 'calendar_backoff') {
			return retryUntil > now
				? `Bitcoin calendars temporarily in backoff until ${clock(retryUntil)}.`
				: remainingSecs > 0
					? `Bitcoin calendars temporarily in backoff (${remainingSecs}s remaining).`
					: 'Bitcoin proof not sent yet — calendar backoff ended, ready to send.';
		}
		if (reason === 'calendar_unreachable') {
			const detail = proof && proof.ots_error ? ` (${proof.ots_error})` : '';
			return retryUntil > now
				? `Bitcoin calendars couldn’t be reached${detail} — will retry after ${clock(retryUntil)}.`
				: `Bitcoin calendars couldn’t be reached${detail}.`;
		}
		if (reason === 'offline') {
			return 'Saved offline — Bitcoin proof will be sent when you are back online.';
		}
		return 'Bitcoin proof not sent to a calendar yet.';
	}

	function joinSub(a, b) {
		return [a, b].filter(Boolean).join(' ');
	}

	/**
	 * @param f {
	 *   exists, snaps (null while loading), publish (true | false | null = not chosen),
	 *   phase ('saving' | 'timestamping' | 'publishing' | 'submitting' | null), problem, offline,
	 *   hours (proof schedule, 0 = off), nextProofAt (ms or null), now (ms)
	 * }
	 * @returns { tone: 'ok' | 'busy' | 'warn' | 'muted', text, sub, link }
	 *   `link` is the public record URL of the newest proven version, when there is one.
	 */
	function folderStatus(f) {
		const now = typeof f.now === 'number' ? f.now : Date.now();
		if (f.exists === false) return { tone: 'warn', text: 'Folder not found', sub: 'It may have been moved or renamed.', link: null };
		if (f.phase === 'saving') return { tone: 'busy', text: 'Saving…', sub: '', link: null };
		if (f.phase === 'timestamping') return { tone: 'busy', text: 'Getting proof of time…', sub: '', link: null };
		if (f.phase === 'submitting') return { tone: 'busy', text: 'Sending Bitcoin proof…', sub: '', link: null };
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
		const isProvisional = p.ots_status === 'provisional';
		if (p.state === 'confirmed') return { tone: 'ok', text: `${base} · Confirmed on Bitcoin`, sub, link };
		if (f.publish === false) {
			if (isProvisional) {
				return { tone: 'warn', text: `${base} · Kept private · Bitcoin proof not sent yet`, sub: joinSub(otsProvisionalText(p, now), sub), link };
			}
			return { tone: 'ok', text: `${base} · Kept private on this computer`, sub, link };
		}
		if (f.publish !== true) {
			if (isProvisional) {
				return { tone: 'warn', text: `${base} · Not published · Bitcoin proof not sent yet`, sub: joinSub(otsProvisionalText(p, now), sub), link };
			}
			return { tone: 'ok', text: `${base} · Not published`, sub, link };
		}
		if (!link) {
			if (f.offline) return { tone: 'warn', text: `${base} · Offline: will publish later`, sub: isProvisional ? joinSub(otsProvisionalText(p, now), sub) : sub, link };
			if (f.problem && f.problem.step === 'publish') return { tone: 'warn', text: `${base}, but not published yet`, sub: problemText(f.problem), link };
			if (isProvisional) return { tone: 'warn', text: `${base} · Publishing soon · Bitcoin proof not sent yet`, sub: joinSub(otsProvisionalText(p, now), sub), link };
			return { tone: 'ok', text: `${base} · Publishing soon`, sub, link };
		}
		if (isProvisional) {
			return { tone: 'warn', text: `${base} · Bitcoin proof not sent yet`, sub: joinSub(otsProvisionalText(p, now), sub), link };
		}
		return { tone: 'ok', text: `${base} · Waiting for Bitcoin`, sub, link };
	}

	/**
	 * Whether a folder has a provisional proof waiting to be submitted to a Bitcoin calendar,
	 * and whether "Send to Bitcoin now" is currently clickable.
	 */
	function sendBitcoinState(f) {
		const now = typeof f.now === 'number' ? f.now : Date.now();
		const provisionalSnap = (f.snaps || []).find(
			(s) => s.proof && s.proof.state === 'timestamped' && s.proof.ots_status === 'provisional'
		);
		if (!provisionalSnap) {
			return { show: false, disabled: true, reason: null, note: '', retryUntil: null, cooldownDurationMs: null };
		}
		const p = provisionalSnap.proof;
		if (f.exists === false) {
			return { show: true, disabled: true, reason: 'missing', note: 'Folder not found.', retryUntil: null, cooldownDurationMs: null };
		}
		if (f.phase || f.busy) {
			return { show: true, disabled: true, reason: 'running', note: 'Sending Bitcoin proof…', retryUntil: null, cooldownDurationMs: null };
		}
		if (f.offline) {
			return { show: true, disabled: true, reason: 'offline', note: 'Not available offline.', retryUntil: null, cooldownDurationMs: null };
		}
		const retryUntil = Number(p.ots_retry_until_ms) || 0;
		if (retryUntil > now) {
			const fallbackMs = (Number(p.ots_retry_after_secs) || 0) * 1000;
			const reason = p.ots_reason || 'cooldown';
			const cooldownDurationMs = reason === 'cooldown'
				? MANUAL_COOLDOWN_MS
				: Math.max(MANUAL_COOLDOWN_MS, fallbackMs, retryUntil - now);
			return {
				show: true,
				disabled: true,
				reason,
				note: otsProvisionalText(p, now),
				retryUntil,
				cooldownDurationMs
			};
		}
		return {
			show: true,
			disabled: false,
			reason: null,
			note: otsProvisionalText(p, now),
			retryUntil: null,
			cooldownDurationMs: null
		};
	}

	/**
	 * Whether the user can click "Prove now" for a folder, and the one plain line shown under it.
	 * @param f {
	 *   exists, snaps (null while loading), publish (true | false | null),
	 *   phase ('saving' | 'timestamping' | 'publishing' | null), busy (boolean),
	 *   offline (boolean), manualProofAt (ms or 0/null), now (ms)
	 * }
	 * @returns { disabled: boolean, reason: string | null, note: string, cooldownUntil: number | null }
	 */
	function proveNowState(f) {
		if (f.exists === false) {
			return { disabled: true, reason: 'missing', note: 'Folder not found.', cooldownUntil: null, cooldownDurationMs: null };
		}
		if (f.phase || f.busy) {
			return { disabled: true, reason: 'running', note: 'Proof already running.', cooldownUntil: null, cooldownDurationMs: null };
		}
		if (f.offline) {
			return { disabled: true, reason: 'offline', note: 'Not available offline.', cooldownUntil: null, cooldownDurationMs: null };
		}
		if (!f.snaps) {
			return { disabled: true, reason: 'loading', note: 'Loading…', cooldownUntil: null, cooldownDurationMs: null };
		}
		if (!f.snaps.length) {
			return { disabled: true, reason: 'empty', note: 'Empty folders have nothing to prove yet.', cooldownUntil: null, cooldownDurationMs: null };
		}
		const proven = newestProven(f.snaps);
		const head = f.snaps[0];
		if (proven && proven.id === head.id) {
			const ms = proven.proof.anchored_at ? Date.parse(proven.proof.anchored_at) : NaN;
			const at = Number.isNaN(ms) ? '' : clock(ms);
			return {
				disabled: true,
				reason: 'unchanged',
				note: at ? `Already proven: nothing has changed since ${at}.` : 'Already proven: nothing has changed.',
				cooldownUntil: null,
				cooldownDurationMs: null
			};
		}
		const now = typeof f.now === 'number' ? f.now : Date.now();
		const lastManual = Number(f.manualProofAt) || 0;
		const cooldownUntil = lastManual > 0 ? lastManual + MANUAL_COOLDOWN_MS : 0;
		const remaining = cooldownUntil - now;
		if (remaining > 0 && remaining <= MANUAL_COOLDOWN_MS) {
			return {
				disabled: true,
				reason: 'cooldown',
				note: `Wait a minute before proving again (ready at ${clock(cooldownUntil)}).`,
				cooldownUntil,
				cooldownDurationMs: MANUAL_COOLDOWN_MS
			};
		}
		const note = f.publish === true
			? 'Gets proof of time for the folder as it is now, and publishes its public record.'
			: 'Gets proof of time for the folder as it is now, and keeps it on this computer.';
		return { disabled: false, reason: null, note, cooldownUntil: null, cooldownDurationMs: null };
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

	globalThis.OakeStatus = {
		folderStatus,
		proveNowState,
		sendBitcoinState,
		otsProvisionalText,
		problemText,
		newestProven,
		nextProofAt,
		retryAt,
		cooldownMetrics,
		formatCooldown,
		MANUAL_COOLDOWN_MS
	};
})();
