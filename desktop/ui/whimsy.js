/**
 * OAKe whimsy: hand-crafted oak illustrations, living growth stages,
 * tree-ring seals, and gentle autumn leaf animations.
 *
 * Pure DOM + CSS transforms, zero external assets, respects
 * `prefers-reduced-motion` and the Settings toggle.
 */
(() => {
	'use strict';

	const KEY_WHIMSY = 'oake-desktop-whimsy';
	const MAX_PARTICLES = 32;

	let enabled = localStorage.getItem(KEY_WHIMSY) !== 'false';
	let ambientTimer = null;

	const reducedMotion = () =>
		typeof window.matchMedia === 'function' &&
		window.matchMedia('(prefers-reduced-motion: reduce)').matches;

	const animationsOn = () => enabled && !reducedMotion();

	function syncRootClass() {
		document.documentElement.classList.toggle('whimsy-off', !enabled);
	}

	function isEnabled() {
		return enabled;
	}

	function setEnabled(on) {
		enabled = Boolean(on);
		localStorage.setItem(KEY_WHIMSY, String(enabled));
		syncRootClass();
		if (!enabled) clearParticles();
		scheduleAmbientLeaf();
	}

	// ========================================================================
	// Hand-crafted Oak SVGs
	// ========================================================================

	/** Lobed Quercus oak leaf silhouette for drifting particles and accents. */
	const LEAF_SVG = `<svg viewBox="0 0 28 28" fill="none" aria-hidden="true">
		<path d="M14 25V20.5M14 20.5C10.5 20.5 8 18.7 8.4 16.4C6.1 15.8 5.2 13.4 7.1 11.7C5.9 9.7 7.3 7.1 9.8 7.5C10.4 4.7 12.2 3 14 3C15.8 3 17.6 4.7 18.2 7.5C20.7 7.1 22.1 9.7 20.9 11.7C22.8 13.4 21.9 15.8 19.6 16.4C20 18.7 17.5 20.5 14 20.5Z" fill="currentColor"/>
		<path d="M14 6.5V20.5M14 11.5L10.8 9.8M14 14.8L17.4 13.1M14 17.6L11 16.2" stroke="var(--bg)" stroke-width="1.1" stroke-linecap="round" opacity="0.45"/>
	</svg>`;

	/** Plump oak acorn with cross-hatched cupule. */
	const ACORN_SVG = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
		<path d="M12 3.5C12.3 4.8 12.8 5.4 13.4 5.8" stroke="var(--oak-bark)" stroke-width="1.7" stroke-linecap="round"/>
		<path d="M6.4 9.6C6.4 15 8.8 18.9 12 20.5C15.2 18.9 17.6 15 17.6 9.6H6.4Z" fill="var(--oak-gold)"/>
		<path d="M9.6 11.4C9.5 14 10.2 16.2 11.2 17.6" stroke="#fff" stroke-width="1.2" stroke-linecap="round" opacity="0.32"/>
		<path d="M5.2 9.4C5.2 6.8 8.2 5.4 12 5.4C15.8 5.4 18.8 6.8 18.8 9.4C18.8 10.3 18.1 10.8 17.2 10.8H6.8C5.9 10.8 5.2 10.3 5.2 9.4Z" fill="var(--oak-bark)"/>
		<path d="M8.5 7.2L10.5 9.6M11.5 6.4L14 9.6M14.8 7L16.3 9.2" stroke="var(--bg)" stroke-width="0.9" stroke-linecap="round" opacity="0.35"/>
	</svg>`;

	/** Hero oak tree for the home dropzone (full or compact). */
	function heroOakSvg(compact = false) {
		if (compact) {
			return `<button class="oak-trigger oak-trigger-compact" type="button" data-action="rustle-oak" title="Rustle the oak" aria-label="Rustle the oak leaves">
				<svg class="oak-hero oak-hero-compact" viewBox="0 0 96 78" fill="none" aria-hidden="true">
					<ellipse class="oak-ground" cx="48" cy="68" rx="30" ry="5" fill="var(--oak-ground)"/>
					<path class="oak-rings" d="M27 71C33 74.2 63 74.2 69 71" stroke="var(--oak-bark)" stroke-width="1.2" stroke-linecap="round" opacity="0.35"/>
					<g class="oak-trunk">
						<path d="M44 67C44.5 58 45 50 44.5 42M52 67C51.5 58 51 50 51.5 42" stroke="var(--oak-bark)" stroke-width="4.2" stroke-linecap="round"/>
						<path d="M48 67V40M48 51L37 42M48 48L59 40M44 66C40 67.5 36 68 33 68M52 66C56 67.5 60 68 63 68" stroke="var(--oak-bark)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
					</g>
					<g class="oak-canopy">
						<circle class="oak-puff oak-puff-a" cx="31" cy="36" r="14" fill="var(--oak-sage)"/>
						<circle class="oak-puff oak-puff-b" cx="65" cy="36" r="13.5" fill="var(--oak-sage-deep)"/>
						<circle class="oak-puff oak-puff-c" cx="48" cy="24" r="17" fill="var(--tree-leaf)"/>
						<circle class="oak-puff oak-puff-d" cx="38" cy="29" r="11.5" fill="var(--oak-gold)" opacity="0.88"/>
						<circle class="oak-puff oak-puff-e" cx="57" cy="30" r="11" fill="var(--tree-leaf)" opacity="0.85"/>
						<g class="oak-acorn-bob">
							<ellipse cx="62" cy="46.5" rx="2.7" ry="3.3" fill="var(--oak-gold)"/>
							<path d="M59 45.2C59 43.7 60.4 43 62 43C63.6 43 65 43.7 65 45.2H59Z" fill="var(--oak-bark)"/>
						</g>
					</g>
				</svg>
			</button>`;
		}
		return `<button class="oak-trigger" type="button" data-action="rustle-oak" title="Click to rustle the oak" aria-label="Rustle the oak leaves">
			<svg class="oak-hero" viewBox="0 0 180 132" fill="none" aria-hidden="true">
				<circle class="oak-sun" cx="122" cy="38" r="24" fill="var(--accent-tint)"/>
				<ellipse class="oak-ground" cx="90" cy="112" rx="64" ry="8.5" fill="var(--oak-ground)"/>
				<path class="oak-rings" d="M46 116C62 122 118 122 134 116M61 121C74 125 106 125 119 121" stroke="var(--oak-bark)" stroke-width="1.3" stroke-linecap="round" opacity="0.32"/>
				<g class="oak-trunk">
					<path d="M81 111C83 96 84 82 83 68L97 68C96 82 97 96 99 111Z" fill="var(--oak-bark)"/>
					<path d="M84 109C76 112 69 113 62 112M96 109C104 112 111 113 118 112" stroke="var(--oak-bark)" stroke-width="3.6" stroke-linecap="round"/>
					<path d="M87 77L66 61M93 74L115 58M90 70L90 52" stroke="var(--oak-bark)" stroke-width="4.5" stroke-linecap="round"/>
					<path d="M89 86V104M93 92V106" stroke="var(--bg)" stroke-width="1.2" stroke-linecap="round" opacity="0.22"/>
				</g>
				<g class="oak-canopy">
					<circle class="oak-puff oak-puff-a" cx="55" cy="59" r="22" fill="var(--oak-sage-deep)"/>
					<circle class="oak-puff oak-puff-b" cx="125" cy="58" r="21" fill="var(--oak-sage)"/>
					<circle class="oak-puff oak-puff-c" cx="90" cy="39" r="27" fill="var(--tree-leaf)"/>
					<circle class="oak-puff oak-puff-d" cx="69" cy="46" r="19" fill="var(--oak-gold)"/>
					<circle class="oak-puff oak-puff-e" cx="111" cy="47" r="18.5" fill="var(--tree-leaf)" opacity="0.9"/>
					<circle class="oak-puff oak-puff-f" cx="90" cy="55" r="17" fill="var(--oak-sage)" opacity="0.82"/>
					<circle class="oak-highlight" cx="84" cy="29" r="9" fill="#fff" opacity="0.14"/>
					<g class="oak-acorn-bob">
						<path d="M117 69V73" stroke="var(--oak-bark)" stroke-width="1.3" stroke-linecap="round"/>
						<ellipse cx="117" cy="77.5" rx="3.5" ry="4.3" fill="var(--oak-gold)"/>
						<path d="M113 76C113 74.1 114.8 73.1 117 73.1C119.2 73.1 121 74.1 121 76H113Z" fill="var(--oak-bark)"/>
					</g>
					<g class="oak-acorn-bob oak-acorn-bob-2">
						<path d="M62 72V75.5" stroke="var(--oak-bark)" stroke-width="1.2" stroke-linecap="round"/>
						<ellipse cx="62" cy="79.3" rx="3" ry="3.7" fill="var(--oak-gold)"/>
						<path d="M58.6 78C58.6 76.4 60.1 75.5 62 75.5C63.9 75.5 65.4 76.4 65.4 78H58.6Z" fill="var(--oak-bark)"/>
					</g>
				</g>
				<g class="oak-drifter oak-drifter-1">
					<path d="M31 44C33 41 37 41 38 44C36 47 33 47 31 44Z" fill="var(--tree-leaf)" opacity="0.8"/>
				</g>
				<g class="oak-drifter oak-drifter-2">
					<path d="M145 36C147 33.5 151 34 151.5 37C149 39.5 146 39 145 36Z" fill="var(--oak-gold)" opacity="0.85"/>
				</g>
			</svg>
		</button>`;
	}

	/** Welcoming oak canopy shown in the drag-and-drop overlay. */
	function dropOakSvg() {
		return `<svg class="drop-oak" viewBox="0 0 112 84" fill="none" aria-hidden="true">
			<circle cx="56" cy="40" r="34" fill="var(--accent-tint)"/>
			<g class="oak-canopy">
				<circle class="oak-puff oak-puff-a" cx="38" cy="38" r="14" fill="var(--oak-sage)"/>
				<circle class="oak-puff oak-puff-b" cx="74" cy="38" r="14" fill="var(--oak-sage-deep)"/>
				<circle class="oak-puff oak-puff-c" cx="56" cy="28" r="17" fill="var(--tree-leaf)"/>
				<circle class="oak-puff oak-puff-d" cx="48" cy="34" r="11" fill="var(--oak-gold)" opacity="0.88"/>
			</g>
			<path d="M56 64V44M56 53L46 45M56 51L66 44" stroke="var(--oak-bark)" stroke-width="3.2" stroke-linecap="round"/>
			<ellipse cx="56" cy="66" rx="22" ry="4" fill="var(--oak-ground)"/>
			<g class="drop-acorn">
				<ellipse cx="56" cy="72" rx="4" ry="4.8" fill="var(--oak-gold)"/>
				<path d="M51.5 70.3C51.5 68.2 53.5 67 56 67C58.5 67 60.5 68.2 60.5 70.3H51.5Z" fill="var(--oak-bark)"/>
			</g>
		</svg>`;
	}

	/**
	 * Determines a folder's botanical growth stage from its real state.
	 * Honesty: `confirmed` halo only appears for backend-confirmed proofs.
	 */
	function stageOf({ exists = true, snaps = null } = {}) {
		if (exists === false) return { key: 'winter', label: 'Winter oak', rings: 0, confirmed: false };
		const list = Array.isArray(snaps) ? snaps : [];
		const count = list.length;
		const confirmed = list.some((s) => s.proof && s.proof.state === 'confirmed');
		const proven = list.some((s) => s.proof && (s.proof.state === 'timestamped' || s.proof.state === 'confirmed'));
		if (count === 0) return { key: 'acorn', label: 'Acorn', rings: 0, confirmed: false };
		if (count >= 20 || confirmed) return { key: 'ancient', label: 'Mighty oak', rings: count, confirmed };
		if (count >= 5 || proven) return { key: 'young', label: 'Growing oak', rings: count, confirmed: false };
		return { key: 'sapling', label: 'Sprouting oak', rings: count, confirmed: false };
	}

	/** Miniature living oak badge representing a folder's growth stage. */
	function stageOakSvg(stage, { large = false, busy = false } = {}) {
		const cls = `oak-badge oak-stage-${stage.key}${large ? ' oak-badge-lg' : ''}${busy ? ' is-working' : ''}${stage.confirmed ? ' is-rooted' : ''}`;
		let art;
		if (stage.key === 'winter') {
			art = `
				<ellipse cx="22" cy="37" rx="12" ry="2.4" fill="var(--oak-ground)"/>
				<path d="M22 36V18M22 25L14 19M22 23L30 17M17 21L14 15M27 19L30 13" stroke="var(--ink-3)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
				<path class="oak-cling-leaf" d="M29.5 13C32 12 34 13.5 33 15.8C31 16.5 29.2 15.2 29.5 13Z" fill="var(--tree-leaf)" opacity="0.8"/>`;
		} else if (stage.key === 'acorn') {
			art = `
				<ellipse cx="22" cy="36" rx="11" ry="2.4" fill="var(--oak-ground)"/>
				<g class="oak-acorn-bob">
					<path d="M22 14C22.4 15.6 23 16.4 24 17" stroke="var(--oak-bark)" stroke-width="1.8" stroke-linecap="round"/>
					<path d="M15.5 21.5C15.5 28 18.4 32.5 22 34.4C25.6 32.5 28.5 28 28.5 21.5H15.5Z" fill="var(--oak-gold)"/>
					<path d="M14 21.2C14 18.2 17.5 16.6 22 16.6C26.5 16.6 30 18.2 30 21.2C30 22.3 29.1 23 28 23H16C14.9 23 14 22.3 14 21.2Z" fill="var(--oak-bark)"/>
				</g>`;
		} else if (stage.key === 'sapling') {
			art = `
				<ellipse cx="22" cy="37" rx="12" ry="2.4" fill="var(--oak-ground)"/>
				<path d="M22 36C22 29 22 24 22 19" stroke="var(--oak-bark)" stroke-width="2.4" stroke-linecap="round"/>
				<g class="oak-canopy">
					<path class="oak-puff oak-puff-a" d="M22 25C15 24 11 19 13 14.5C17.5 14 21.5 18 22 25Z" fill="var(--oak-sage)"/>
					<path class="oak-puff oak-puff-c" d="M22 22C29 20.5 32.5 15.5 30 11.5C25.5 11.5 22 15.5 22 22Z" fill="var(--tree-leaf)"/>
				</g>`;
		} else if (stage.key === 'young') {
			art = `
				<ellipse cx="22" cy="37" rx="13" ry="2.6" fill="var(--oak-ground)"/>
				<path d="M22 36V22M22 28L16 23M22 27L28 22" stroke="var(--oak-bark)" stroke-width="2.4" stroke-linecap="round"/>
				<g class="oak-canopy">
					<circle class="oak-puff oak-puff-a" cx="15.5" cy="20" r="6.8" fill="var(--oak-sage)"/>
					<circle class="oak-puff oak-puff-b" cx="28.5" cy="20" r="6.5" fill="var(--oak-sage-deep)"/>
					<circle class="oak-puff oak-puff-c" cx="22" cy="14" r="8" fill="var(--tree-leaf)"/>
					<circle class="oak-puff oak-puff-d" cx="19" cy="17" r="5" fill="var(--oak-gold)" opacity="0.82"/>
				</g>`;
		} else {
			art = `
				${stage.confirmed ? '<circle class="oak-halo" cx="22" cy="21" r="19" stroke="var(--tree-leaf)" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.45"/>' : ''}
				<ellipse cx="22" cy="37.5" rx="15" ry="2.8" fill="var(--oak-ground)"/>
				<path d="M20.2 37C20.5 31 20.8 26 20.5 21H23.5C23.2 26 23.5 31 23.8 37Z" fill="var(--oak-bark)"/>
				<path d="M22 26L14 20M22 25L30 19M19.5 36.5L15 37.5M24.5 36.5L29 37.5" stroke="var(--oak-bark)" stroke-width="2" stroke-linecap="round"/>
				<g class="oak-canopy">
					<circle class="oak-puff oak-puff-a" cx="12.5" cy="20" r="7.5" fill="var(--oak-sage-deep)"/>
					<circle class="oak-puff oak-puff-b" cx="31.5" cy="20" r="7.2" fill="var(--oak-sage)"/>
					<circle class="oak-puff oak-puff-c" cx="22" cy="12.5" r="9.5" fill="var(--tree-leaf)"/>
					<circle class="oak-puff oak-puff-d" cx="16.5" cy="15.5" r="6.5" fill="var(--oak-gold)" opacity="0.9"/>
					<circle class="oak-puff oak-puff-e" cx="27.5" cy="16" r="6.3" fill="var(--tree-leaf)" opacity="0.88"/>
					<circle cx="29.5" cy="24.5" r="1.7" fill="var(--oak-gold)"/>
				</g>`;
		}
		return `<span class="${cls}" aria-hidden="true"><svg viewBox="0 0 44 44" fill="none">${art}</svg></span>`;
	}

	/** Organic concentric tree-ring seal for the Proof Details drawer. */
	function treeRingSealSvg(stateName) {
		const tone = stateName === 'confirmed' ? 'confirmed' : stateName === 'timestamped' ? 'timestamped' : 'saved';
		return `<div class="ring-seal ring-seal-${tone}" aria-hidden="true">
			<svg viewBox="0 0 120 120" fill="none">
				<path class="ring r1" d="M60 10C87 10 110 32 109 60C108 88 86 110 59 109C32 108 10 87 11 59C12 31 33 10 60 10Z" stroke="currentColor" stroke-width="1.3"/>
				<path class="ring r2" d="M60 20C81 20 100 37 99 60C98 82 81 100 59 99C38 98 20 81 21 59C22 37 39 20 60 20Z" stroke="currentColor" stroke-width="1.3"/>
				<path class="ring r3" d="M60 31C76 31 89 44 88 60C87 76 75 89 59 88C43 87 31 75 32 59C33 43 44 31 60 31Z" stroke="currentColor" stroke-width="1.4"/>
				<path class="ring r4" d="M60 42C70 42 78 50 77.5 60C77 70 69.5 78 59.5 77.5C49.5 77 42 69.5 42.5 59.5C43 49.5 50 42 60 42Z" stroke="currentColor" stroke-width="1.5"/>
				<circle class="ring-core" cx="60" cy="60" r="7" fill="currentColor" opacity="0.22"/>
				<circle cx="60" cy="60" r="3" fill="currentColor"/>
			</svg>
		</div>`;
	}

	/** Animated completion mark framed by two tiny springing oak leaves. */
	function doneMarkSvg() {
		return `<span class="done-oak" aria-hidden="true">
			<svg class="success-mark" viewBox="0 0 56 44" fill="none">
				<path class="done-leaf done-leaf-l" d="M13 28C7 26 4 21 7 17C11 17 14 21 13 28Z" fill="var(--oak-sage)"/>
				<path class="done-leaf done-leaf-r" d="M43 28C49 26 52 21 49 17C45 17 42 21 43 28Z" fill="var(--oak-gold)"/>
				<circle class="done-ring" cx="28" cy="22" r="15.5" stroke="currentColor" stroke-width="2.2"/>
				<path class="done-check" d="M21 22.5L25.8 27.3L35.5 17" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
		</span>`;
	}

	/** Gentle sprouting acorn for an empty folder timeline. */
	function emptySproutSvg() {
		return `<svg class="empty-oak" viewBox="0 0 80 68" fill="none" aria-hidden="true">
			<ellipse cx="40" cy="56" rx="26" ry="5" fill="var(--oak-ground)"/>
			<g class="oak-acorn-bob">
				<path d="M40 31C40 23 40 19 44 15" stroke="var(--oak-sage)" stroke-width="2.2" stroke-linecap="round"/>
				<path class="oak-puff oak-puff-c" d="M43 17C49 14 53 16.5 51 21C47 22.5 43.5 20.5 43 17Z" fill="var(--tree-leaf)"/>
				<path class="oak-puff oak-puff-a" d="M40 22C34 19 30 21 32 25.5C35.5 26.8 39 25 40 22Z" fill="var(--oak-sage)"/>
				<path d="M31 38C31 46 35 51.5 40 54C45 51.5 49 46 49 38H31Z" fill="var(--oak-gold)"/>
				<path d="M29 37.8C29 34 33.8 32 40 32C46.2 32 51 34 51 37.8C51 39.2 49.9 40 48.5 40H31.5C30.1 40 29 39.2 29 37.8Z" fill="var(--oak-bark)"/>
			</g>
		</svg>`;
	}

	/** Subtle corner oak bough watermark behind the page. */
	function ambientCanopySvg() {
		return `<svg class="ambient-canopy" viewBox="0 0 320 220" fill="none" aria-hidden="true">
			<g class="ambient-sway">
				<path d="M330 8C276 26 232 52 184 96M260 36C236 22 214 14 194 12M234 55C236 82 224 108 206 128" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
				<path d="M185 95C169 91 159 99 162 110C153 116 154 127 166 127C167 137 178 141 186 132C195 139 207 132 204 120C213 114 211 101 200 100C198 91 190 89 185 95Z" fill="currentColor"/>
				<path d="M210 12C196 3 184 7 183 18C172 20 170 31 180 36C178 46 188 53 198 47C206 54 218 50 218 39C228 35 228 22 218 19C217 12 213 10 210 12Z" fill="currentColor"/>
				<path d="M276 58C264 52 254 58 256 69C247 74 248 84 259 85C260 95 270 98 278 90C287 95 297 89 294 78C302 72 299 61 289 61C287 54 281 53 276 58Z" fill="currentColor"/>
				<ellipse cx="238" cy="79" rx="5.5" ry="7" fill="currentColor"/>
				<path d="M231.5 76C231.5 72.5 234.5 71 238 71C241.5 71 244.5 72.5 244.5 76H231.5Z" fill="currentColor"/>
			</g>
		</svg>`;
	}

	/** Quiet oak footer flourish for the home page. */
	function groveFooterHtml(count) {
		const text = count > 0
			? `${count} ${count === 1 ? 'oak' : 'oaks'} rooted locally on this computer`
			: 'Rooted locally on this computer';
		return `<footer class="grove-footer">
			<span class="grove-line" aria-hidden="true"></span>
			<button class="grove-mark" type="button" data-action="breeze" title="Send an autumn breeze">
				<span class="grove-leaf" aria-hidden="true">${LEAF_SVG}</span>
				<span>${text}</span>
			</button>
			<span class="grove-line" aria-hidden="true"></span>
		</footer>`;
	}

	// ========================================================================
	// Particle & Ripple Layer
	// ========================================================================

	function ensureLayer() {
		let layer = document.getElementById('whimsy-layer');
		if (!layer) {
			layer = document.createElement('div');
			layer.id = 'whimsy-layer';
			layer.className = 'whimsy-layer';
			layer.setAttribute('aria-hidden', 'true');
			document.body.appendChild(layer);
		}
		return layer;
	}

	function ensureCanopy() {
		if (document.getElementById('whimsy-canopy')) return;
		const wrap = document.createElement('div');
		wrap.id = 'whimsy-canopy';
		wrap.className = 'whimsy-canopy';
		wrap.setAttribute('aria-hidden', 'true');
		wrap.innerHTML = ambientCanopySvg();
		document.body.prepend(wrap);
	}

	function clearParticles() {
		const layer = document.getElementById('whimsy-layer');
		if (layer) layer.innerHTML = '';
	}

	const TONES = ['ember', 'gold', 'sage', 'ember', 'gold'];

	function coordsOf(origin) {
		if (origin && typeof origin.getBoundingClientRect === 'function') {
			const r = origin.getBoundingClientRect();
			if (r.width > 0 || r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		}
		if (origin && typeof origin.x === 'number' && typeof origin.y === 'number') return origin;
		return { x: window.innerWidth * 0.5, y: Math.min(220, window.innerHeight * 0.3) };
	}

	function spawnParticle({ x, y, kind = 'leaf', tone, dx, dy, rot, dur, delay = 0, scale = 1 }) {
		if (!animationsOn()) return;
		const layer = ensureLayer();
		while (layer.childElementCount >= MAX_PARTICLES) layer.firstElementChild?.remove();
		const el = document.createElement('span');
		el.className = `oak-particle oak-particle-${kind} oak-tone-${tone || TONES[Math.floor(Math.random() * TONES.length)]}`;
		el.innerHTML = kind === 'acorn' ? ACORN_SVG : LEAF_SVG;
		el.style.left = `${x}px`;
		el.style.top = `${y}px`;
		el.style.setProperty('--dx', `${dx}px`);
		el.style.setProperty('--dy', `${dy}px`);
		el.style.setProperty('--rot', `${rot}deg`);
		el.style.setProperty('--dur', `${dur}ms`);
		el.style.setProperty('--delay', `${delay}ms`);
		el.style.setProperty('--scale', String(scale));
		const cleanup = () => el.remove();
		el.addEventListener('animationend', cleanup, { once: true });
		setTimeout(cleanup, dur + delay + 250);
		layer.appendChild(el);
	}

	/** Playful burst of tumbling oak leaves (and optional acorn) from an element or point. */
	function burstLeaves(origin, { count = 7, acorns = 1, spread = 130, lift = 75 } = {}) {
		if (!animationsOn()) return;
		const { x, y } = coordsOf(origin);
		for (let i = 0; i < count; i++) {
			const angle = -Math.PI * 0.12 - Math.random() * Math.PI * 0.76;
			const speed = 0.45 + Math.random() * 0.65;
			const dx = Math.cos(angle) * spread * speed + (Math.random() - 0.5) * 40;
			const dy = Math.sin(angle) * lift * speed + 70 + Math.random() * 90;
			const rot = (Math.random() < 0.5 ? -1 : 1) * (160 + Math.random() * 240);
			spawnParticle({
				x: x + (Math.random() - 0.5) * 26,
				y: y + (Math.random() - 0.5) * 14,
				kind: 'leaf',
				tone: TONES[i % TONES.length],
				dx: Math.round(dx),
				dy: Math.round(dy),
				rot: Math.round(rot),
				dur: Math.round(1300 + Math.random() * 750),
				delay: Math.round(i * 40 + Math.random() * 50),
				scale: Number((0.72 + Math.random() * 0.45).toFixed(2))
			});
		}
		for (let a = 0; a < acorns; a++) {
			const dx = (Math.random() - 0.5) * 110;
			spawnParticle({
				x: x + (Math.random() - 0.5) * 16,
				y: y + 4,
				kind: 'acorn',
				tone: 'gold',
				dx: Math.round(dx),
				dy: Math.round(115 + Math.random() * 65),
				rot: Math.round((Math.random() < 0.5 ? -1 : 1) * (90 + Math.random() * 140)),
				dur: Math.round(1150 + Math.random() * 400),
				delay: 60 + a * 90,
				scale: 0.9
			});
		}
	}

	/** Gentle autumn breeze sweeping a few oak leaves diagonally across the window. */
	function breezeShower(count = 10) {
		if (!animationsOn()) return;
		const w = window.innerWidth;
		const h = window.innerHeight;
		for (let i = 0; i < count; i++) {
			const startX = w * (0.15 + Math.random() * 0.85);
			const startY = -12 - Math.random() * 24;
			spawnParticle({
				x: Math.round(startX),
				y: Math.round(startY),
				kind: i === Math.floor(count / 2) ? 'acorn' : 'leaf',
				tone: TONES[i % TONES.length],
				dx: Math.round(-120 - Math.random() * 180),
				dy: Math.round(Math.min(h * 0.72, 360 + Math.random() * 220)),
				rot: Math.round(-220 - Math.random() * 260),
				dur: Math.round(2400 + Math.random() * 1400),
				delay: Math.round(i * 110 + Math.random() * 140),
				scale: Number((0.75 + Math.random() * 0.45).toFixed(2))
			});
		}
	}

	/** Expanding concentric tree-ring ripple at a point or element (e.g. proof sealed). */
	function ringRipple(origin) {
		if (!animationsOn()) return;
		const layer = ensureLayer();
		const { x, y } = coordsOf(origin);
		const el = document.createElement('span');
		el.className = 'oak-ripple';
		el.style.left = `${x}px`;
		el.style.top = `${y}px`;
		const cleanup = () => el.remove();
		el.addEventListener('animationend', cleanup, { once: true });
		setTimeout(cleanup, 1100);
		layer.appendChild(el);
	}

	/** Wobbles an oak element briefly and releases a little flutter of leaves. */
	function rustle(el, opts = {}) {
		if (el) {
			el.classList.remove('is-rustling');
			void el.offsetWidth;
			el.classList.add('is-rustling');
			setTimeout(() => el.classList.remove('is-rustling'), 700);
		}
		burstLeaves(el, opts);
	}

	/** Occasional unhurried single autumn leaf drifting down from the corner canopy. */
	function scheduleAmbientLeaf() {
		clearTimeout(ambientTimer);
		ambientTimer = null;
		if (!animationsOn()) return;
		const wait = 24_000 + Math.random() * 22_000;
		ambientTimer = setTimeout(() => {
			ambientTimer = null;
			const modalOpen = Boolean(document.querySelector('dialog[open]'));
			if (!document.hidden && !modalOpen && animationsOn()) {
				const w = window.innerWidth;
				spawnParticle({
					x: Math.round(w - 40 - Math.random() * 120),
					y: 36,
					kind: 'leaf',
					tone: TONES[Math.floor(Math.random() * TONES.length)],
					dx: Math.round(-90 - Math.random() * 110),
					dy: Math.round(220 + Math.random() * 160),
					rot: Math.round(-180 - Math.random() * 180),
					dur: Math.round(3600 + Math.random() * 1200),
					delay: 0,
					scale: Number((0.68 + Math.random() * 0.25).toFixed(2))
				});
			}
			scheduleAmbientLeaf();
		}, wait);
	}

	function init() {
		syncRootClass();
		ensureCanopy();
		ensureLayer();
		scheduleAmbientLeaf();
		document.addEventListener('visibilitychange', () => {
			if (!document.hidden) scheduleAmbientLeaf();
		});
	}

	globalThis.OakeWhimsy = {
		init,
		isEnabled,
		setEnabled,
		heroOakSvg,
		dropOakSvg,
		stageOf,
		stageOakSvg,
		treeRingSealSvg,
		doneMarkSvg,
		emptySproutSvg,
		groveFooterHtml,
		burstLeaves,
		breezeShower,
		ringRipple,
		rustle,
		LEAF_SVG,
		ACORN_SVG
	};
})();
