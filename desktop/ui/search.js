/**
 * Spotlight-style search for OAKe desktop's added folders.
 * Ranks exact, prefix, word-boundary, substring, multi-token, and fuzzy matches
 * across folder name, path, and status text. Kept free of DOM calls for testing.
 */
(() => {
	'use strict';

	const SEPARATOR_RE = /[\s/\\._-]/;

	function baseName(p) {
		return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '');
	}

	/** Merges overlapping or adjacent [start, end) ranges into a sorted, disjoint list. */
	function mergeRanges(ranges) {
		if (!ranges.length) return [];
		const sorted = ranges
			.filter(([s, e]) => e > s)
			.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		if (!sorted.length) return [];
		const out = [sorted[0].slice()];
		for (let i = 1; i < sorted.length; i++) {
			const [s, e] = sorted[i];
			const last = out[out.length - 1];
			if (s <= last[1]) last[1] = Math.max(last[1], e);
			else out.push([s, e]);
		}
		return out;
	}

	function isWordStart(text, idx) {
		if (idx === 0) return true;
		const prev = text[idx - 1];
		const cur = text[idx];
		if (SEPARATOR_RE.test(prev)) return true;
		if (prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z') return true;
		return false;
	}

	/**
	 * Matches a single query token against `text`.
	 * Returns `{ score, ranges }` or `null` when it does not match.
	 */
	function matchToken(text, rawToken) {
		const source = String(text || '');
		const token = String(rawToken || '').trim().toLowerCase();
		if (!token) return { score: 0, ranges: [] };
		const lower = source.toLowerCase();

		// 1. Exact match
		if (lower === token) {
			return { score: 1000, ranges: [[0, source.length]] };
		}

		// 2. Prefix match
		if (lower.startsWith(token)) {
			const tightness = Math.round((token.length / Math.max(source.length, 1)) * 60);
			return { score: 860 + tightness, ranges: [[0, token.length]] };
		}

		// 3. Substring match (preferring word-boundary occurrences)
		let bestSubIdx = -1;
		let bestSubBoundary = false;
		let searchFrom = 0;
		while (searchFrom <= lower.length - token.length) {
			const idx = lower.indexOf(token, searchFrom);
			if (idx === -1) break;
			const boundary = isWordStart(source, idx);
			if (bestSubIdx === -1 || (boundary && !bestSubBoundary)) {
				bestSubIdx = idx;
				bestSubBoundary = boundary;
				if (boundary) break;
			}
			searchFrom = idx + 1;
		}
		if (bestSubIdx !== -1) {
			const base = bestSubBoundary ? 730 : 610;
			const posPenalty = Math.min(80, bestSubIdx * 2);
			return { score: base - posPenalty, ranges: [[bestSubIdx, bestSubIdx + token.length]] };
		}

		// 4. Fuzzy subsequence match (best-effort word-start preference)
		if (token.length < 2) return null;
		const positions = [];
		let cursor = 0;
		for (let i = 0; i < token.length; i++) {
			const ch = token[i];
			let found = -1;
			let firstAny = -1;
			for (let j = cursor; j < lower.length; j++) {
				if (lower[j] !== ch) continue;
				if (firstAny === -1) firstAny = j;
				if (isWordStart(source, j) || (positions.length > 0 && j === positions[positions.length - 1] + 1)) {
					found = j;
					break;
				}
			}
			if (found === -1) found = firstAny;
			if (found === -1) return null;
			positions.push(found);
			cursor = found + 1;
		}

		let score = 340;
		for (let i = 0; i < positions.length; i++) {
			const pos = positions[i];
			if (isWordStart(source, pos)) score += 28;
			if (i > 0 && pos === positions[i - 1] + 1) score += 24;
			else if (i > 0) score -= Math.min(18, (pos - positions[i - 1] - 1) * 3);
		}
		const span = positions[positions.length - 1] - positions[0] + 1;
		score -= Math.min(80, (span - token.length) * 4);
		score -= Math.min(40, positions[0]);

		const ranges = mergeRanges(positions.map((p) => [p, p + 1]));
		return { score: Math.max(80, score), ranges };
	}

	/**
	 * Searches added folders with Spotlight-style ranking across name, path, and status.
	 * @param {Array<{path: string, name?: string, exists?: boolean}>} folders
	 * @param {string} query
	 * @param {{ getStatusText?: (folder: object) => string }} [options]
	 */
	function searchFolders(folders, query, options = {}) {
		const list = Array.isArray(folders) ? folders : [];
		const getStatusText = typeof options.getStatusText === 'function' ? options.getStatusText : null;
		const trimmed = String(query || '').trim();

		if (!trimmed) {
			return list.map((folder, index) => ({
				folder,
				name: folder.name || baseName(folder.path),
				score: 0,
				index,
				nameRanges: [],
				pathRanges: [],
				matchedStatus: false
			}));
		}

		const tokens = trimmed.split(/\s+/).filter(Boolean);
		const results = [];

		for (let index = 0; index < list.length; index++) {
			const folder = list[index];
			const name = folder.name || baseName(folder.path);
			const path = String(folder.path || '');
			const statusText = getStatusText ? String(getStatusText(folder) || '') : '';

			let totalScore = 0;
			let allMatched = true;
			let matchedStatus = false;
			const nameRanges = [];
			const pathRanges = [];

			// Full-phrase bonus when multiple words match contiguously
			if (tokens.length > 1) {
				const phraseName = matchToken(name, trimmed);
				if (phraseName && phraseName.score >= 600) totalScore += 220;
				const phrasePath = matchToken(path, trimmed);
				if (phrasePath && phrasePath.score >= 600) totalScore += 100;
			}

			for (const tok of tokens) {
				const nMatch = matchToken(name, tok);
				const pMatch = matchToken(path, tok);
				const sMatch = statusText ? matchToken(statusText, tok) : null;

				if (!nMatch && !pMatch && !sMatch) {
					allMatched = false;
					break;
				}

				if (nMatch) nameRanges.push(...nMatch.ranges);
				if (pMatch) pathRanges.push(...pMatch.ranges);

				const nWeighted = nMatch ? nMatch.score * 2.0 : 0;
				const pWeighted = pMatch ? pMatch.score * 1.0 : 0;
				const sWeighted = sMatch ? sMatch.score * 0.7 : 0;

				const best = Math.max(nWeighted, pWeighted, sWeighted);
				if (!nMatch && !pMatch && sMatch) matchedStatus = true;
				totalScore += best;
			}

			if (!allMatched) continue;

			// Slight preference for existing folders over missing ones on close scores
			if (folder.exists !== false) totalScore += 12;

			results.push({
				folder,
				name,
				score: totalScore,
				index,
				nameRanges: mergeRanges(nameRanges),
				pathRanges: mergeRanges(pathRanges),
				matchedStatus
			});
		}

		results.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.index - b.index);
		return results;
	}

	/**
	 * Splits text into plain and highlighted segments for safe escaped rendering.
	 */
	function highlightParts(text, ranges) {
		const source = String(text || '');
		if (!source) return [];
		const merged = mergeRanges(ranges || []);
		if (!merged.length) return [{ text: source, match: false }];
		const parts = [];
		let cursor = 0;
		for (const [start, end] of merged) {
			const s = Math.max(0, Math.min(source.length, start));
			const e = Math.max(s, Math.min(source.length, end));
			if (s > cursor) parts.push({ text: source.slice(cursor, s), match: false });
			if (e > s) parts.push({ text: source.slice(s, e), match: true });
			cursor = e;
		}
		if (cursor < source.length) parts.push({ text: source.slice(cursor), match: false });
		return parts;
	}

	globalThis.OakeSearch = {
		matchToken,
		searchFolders,
		highlightParts,
		mergeRanges
	};
})();
