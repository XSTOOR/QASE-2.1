/**
 * Safari CSS & Layout Analysis — Phase 06 · configuration (ticket #23872).
 *
 * Parses the QASE_SAFARI_LAYOUT_* / QASE_SAFARI_VIEWPORT_* /
 * QASE_SAFARI_VISUAL_* environment keys following the exact conventions of
 * server/safari/snapshotConfig.js (which mirrors connectionConfig.js):
 * unset → fallback, invalid → fallback + reported invalid name, over/under
 * limits → clamped with a note. Every numeric key has a min and a max —
 * nothing here can produce an unbounded capture or an unbounded comparison.
 *
 * Property profiles bound the computed-style harvest (spec 2.1 + performance
 * "avoid extracting every computed CSS property unnecessarily"):
 *   minimal  — core layout only (display, position, overflow, visibility,
 *              z-index, font-size): the cheapest defensible set.
 *   standard — the spec 2.1 lists (dimensions/spacing, positioning/display,
 *              typography, key visual): the default.
 *   full     — standard + the remaining spec 2.1 visual properties + a
 *              CSS custom property (variable) sweep per element.
 *
 * Viewport profiles are TESTING profiles, not real-device guarantees — the
 * resolver's consumers must carry that caveat in every report.
 */
export const SAFARI_LAYOUT_CONFIG_VERSION = '1.0.0';

/** Property profile names (spec 2.1 lists mapped to bounded sets). */
export const SAFARI_LAYOUT_PROPERTY_PROFILES = Object.freeze(['minimal', 'standard', 'full']);

/** minimal profile: core layout properties only. */
const MINIMAL_PROPERTIES = Object.freeze([
	'display', 'position', 'overflow', 'visibility', 'z-index', 'font-size',
]);

/** standard profile: spec 2.1 dimensions/spacing + positioning/display + typography + key visual. */
const STANDARD_PROPERTIES = Object.freeze([
	// Dimensions and spacing
	'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
	'border-top-style', 'border-bottom-style', 'border-radius', 'box-sizing',
	// Positioning and display
	'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index', 'float', 'clear',
	'overflow', 'overflow-x', 'overflow-y', 'visibility', 'opacity',
	// Typography
	'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
	'letter-spacing', 'text-align', 'text-decoration', 'text-transform',
	'word-spacing', 'white-space', 'text-overflow',
	// Visual (key subset)
	'background-color', 'color', 'box-shadow', 'outline', 'transform', 'transition', 'animation',
]);

/** full profile: standard + the remaining visual properties + custom property sweep. */
const FULL_PROPERTIES = Object.freeze([
	...STANDARD_PROPERTIES,
	'background-image', 'background-repeat', 'background-size', 'border-right-style', 'border-left-style',
	'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
	'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
	'outline-style', 'outline-width', 'outline-color', 'clip-path', 'filter', 'isolation', 'mix-blend-mode',
	'flex', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'align-content', 'gap', 'row-gap', 'column-gap',
	'grid-template-columns', 'grid-template-rows', 'grid-auto-columns', 'grid-auto-rows', 'grid-auto-flow',
	'grid-template-areas', 'grid-column', 'grid-row',
	'aspect-ratio', 'object-fit', 'pointer-events', 'content-visibility', 'contain',
]);

/** Resolved property list for a profile name. */
export function safariLayoutPropertySet(profile) {
	const name = String(profile ?? 'standard').trim().toLowerCase();
	if (name === 'minimal') return [...MINIMAL_PROPERTIES];
	if (name === 'full') return [...FULL_PROPERTIES];
	return [...STANDARD_PROPERTIES];
}

/** Canonical viewport profile names. */
export const SAFARI_VIEWPORT_PROFILE_NAMES = Object.freeze([
	'mobile-small', 'mobile-standard', 'mobile-large',
	'tablet-portrait', 'tablet-landscape', 'desktop', 'desktop-large',
]);

/** Default viewport profiles (spec 2.9 table). */
export const DEFAULT_SAFARI_VIEWPORT_PROFILES = Object.freeze([
	{ name: 'mobile-small', width: 320, height: 568 },
	{ name: 'mobile-standard', width: 375, height: 812 },
	{ name: 'mobile-large', width: 430, height: 932 },
	{ name: 'tablet-portrait', width: 768, height: 1024 },
	{ name: 'tablet-landscape', width: 1024, height: 768 },
	{ name: 'desktop', width: 1366, height: 768 },
	{ name: 'desktop-large', width: 1920, height: 1080 },
]);

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 */
export const SAFARI_LAYOUT_ENV_KEYS = Object.freeze([
	{ key: 'QASE_SAFARI_LAYOUT_ENABLED', default: false,
		description: "Master gate ('true' to arm the Safari CSS/layout engine; default off — Safari adapter default-off convention)." },
	{ key: 'QASE_SAFARI_LAYOUT_MAX_ELEMENTS', default: 20000, min: 100, max: 200000,
		description: 'Maximum elements inspected per layout harvest; exceeding the limit truncates and marks the analysis partially completed.' },
	{ key: 'QASE_SAFARI_LAYOUT_MAX_DEPTH', default: 60, min: 5, max: 200,
		description: 'Maximum DOM traversal depth per layout harvest (bounded walk).' },
	{ key: 'QASE_SAFARI_LAYOUT_PROPERTY_PROFILE', default: 'standard',
		description: `Computed-style harvest profile: ${SAFARI_LAYOUT_PROPERTY_PROFILES.join(', ')} (minimal/standard/full).` },
	{ key: 'QASE_SAFARI_LAYOUT_MIN_INTERVAL_MS', default: 1000, min: 0, max: 60000,
		description: 'Dedup window: identical layout harvests within this interval are not duplicated.' },
	{ key: 'QASE_SAFARI_LAYOUT_OVERLAP_MIN_PX', default: 4, min: 0, max: 500,
		description: 'Minimum overlap intersection area (px²) reported; smaller intersections are noise.' },
	{ key: 'QASE_SAFARI_LAYOUT_OVERLAP_MIN_RATIO', default: 0.05, min: 0, max: 1,
		description: 'Minimum overlap ratio of the smaller element reported; ratio = intersection area / smaller element area.' },
	{ key: 'QASE_SAFARI_LAYOUT_SPACING_TOLERANCE_PX', default: 2, min: 0, max: 200,
		description: 'Spacing comparison tolerance (px): differences below this are not reported.' },
	{ key: 'QASE_SAFARI_LAYOUT_OVERFLOW_THRESHOLD_PX', default: 2, min: 0, max: 200,
		description: 'Overflow detection threshold (px): scrollWidth/clientWidth gaps below this are not reported.' },
	{ key: 'QASE_SAFARI_LAYOUT_RETENTION_PER_RUN', default: 50, min: 2, max: 500,
		description: 'Maximum layout reports retained per run; older ones are FIFO-evicted.' },
	{ key: 'QASE_SAFARI_LAYOUT_COMPARE_TIMEOUT_MS', default: 2000, min: 100, max: 30000,
		description: 'Bounded comparison time per layout pair (ms).' },
	{ key: 'QASE_SAFARI_VIEWPORT_PROFILES', default: null,
		description: 'Comma-separated viewport definitions "name:WIDTHxHEIGHT,..." (custom profiles override built-ins by name).' },
	{ key: 'QASE_SAFARI_VIEWPORT_SET', default: 'mobile-standard,tablet-portrait,desktop',
		description: 'Comma-separated subset of profile names validated during a responsive run.' },
	{ key: 'QASE_SAFARI_VISUAL_DIFF_THRESHOLD', default: 0.1, min: 0, max: 1,
		description: 'Pixel color difference threshold (0–1) for screenshot comparison (pixelmatch semantics; antialiasing tolerance).' },
	{ key: 'QASE_SAFARI_VISUAL_DIFF_MAX_PIXELS', default: 0, min: 0, max: 10000000,
		description: 'Maximum changed pixels for a comparison to be considered a match (0 = report the exact count, no threshold pass/fail).' },
]);

/**
 * Resolve the Safari layout configuration from an env object.
 * Invalid values are reported by key name (SAF-CON-021 honesty convention).
 *
 * @param {object} [env] process-style env object (injectable for tests).
 * @returns {{version: string, enabled: boolean, maxElements: number, maxDepth: number,
 *   propertyProfile: string, properties: string[], minIntervalMs: number,
 *   overlapMinPx: number, overlapMinRatio: number, spacingTolerancePx: number,
 *   overflowThresholdPx: number, retentionPerRun: number, compareTimeoutMs: number,
 *   viewportProfiles: Array<{name:string,width:number,height:number}>, viewportSet: string[],
 *   visualDiffThreshold: number, visualDiffMaxPixels: number,
 *   invalid: string[], clamped: string[]}}
 */
export function resolveSafariLayoutConfig(env = process.env) {
	const invalid = [];
	const clamped = [];

	function int(name, fallback, min, max) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const n = Number(raw);
		if (!Number.isInteger(n)) {
			invalid.push(`${name} "${raw}" is not an integer; default ${fallback} used`);
			return fallback;
		}
		if (n < min) {
			invalid.push(`${name} ${n} is below the minimum ${min}; clamped to ${min}`);
			clamped.push(name);
			return min;
		}
		if (n > max) {
			invalid.push(`${name} ${n} exceeds the maximum ${max}; clamped to ${max}`);
			clamped.push(name);
			return max;
		}
		return n;
	}

	function number(name, fallback, min, max) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const n = Number(raw);
		if (!Number.isFinite(n)) {
			invalid.push(`${name} "${raw}" is not a number; default ${fallback} used`);
			return fallback;
		}
		if (n < min) {
			invalid.push(`${name} ${n} is below the minimum ${min}; clamped to ${min}`);
			clamped.push(name);
			return min;
		}
		if (n > max) {
			invalid.push(`${name} ${n} exceeds the maximum ${max}; clamped to ${max}`);
			clamped.push(name);
			return max;
		}
		return n;
	}

	function propertyProfile() {
		const raw = env?.QASE_SAFARI_LAYOUT_PROPERTY_PROFILE;
		if (raw === undefined || raw === null || String(raw).trim() === '') return 'standard';
		const name = String(raw).trim().toLowerCase();
		if (!SAFARI_LAYOUT_PROPERTY_PROFILES.includes(name)) {
			invalid.push(`QASE_SAFARI_LAYOUT_PROPERTY_PROFILE "${raw}" is not one of ${SAFARI_LAYOUT_PROPERTY_PROFILES.join(', ')}; default standard used`);
			return 'standard';
		}
		return name;
	}

	/**
	 * Viewport profiles: built-in defaults, overridden/extended by
	 * QASE_SAFARI_VIEWPORT_PROFILES ("name:WxH,name:WxH"). Invalid entries
	 * are reported per-entry; valid ones still apply.
	 */
	function viewportProfiles() {
		const profiles = DEFAULT_SAFARI_VIEWPORT_PROFILES.map(p => ({ ...p }));
		const raw = env?.QASE_SAFARI_VIEWPORT_PROFILES;
		if (raw === undefined || raw === null || String(raw).trim() === '') return profiles;
		for (const entry of String(raw).split(',')) {
			const trimmed = entry.trim();
			if (!trimmed) continue;
			const match = /^([a-z0-9-]+):(\d+)x(\d+)$/i.exec(trimmed);
			if (!match) {
				invalid.push(`QASE_SAFARI_VIEWPORT_PROFILES entry "${trimmed}" is not "name:WIDTHxHEIGHT"; ignored`);
				continue;
			}
			const [, name, w, h] = match;
			const width = Number(w);
			const height = Number(h);
			if (width < 200 || width > 3840 || height < 200 || height > 2160) {
				invalid.push(`QASE_SAFARI_VIEWPORT_PROFILES entry "${trimmed}" has out-of-range dimensions (200–3840 × 200–2160); ignored`);
				continue;
			}
			const existing = profiles.findIndex(p => p.name === name);
			if (existing >= 0) {
				profiles[existing] = { name, width, height };
			} else {
				profiles.push({ name, width, height });
			}
		}
		return profiles;
	}

	/** Viewport set: names validated against the resolved profiles. */
	function viewportSet(profiles) {
		const raw = env?.QASE_SAFARI_VIEWPORT_SET;
		const known = new Set(profiles.map(p => p.name));
		if (raw === undefined || raw === null || String(raw).trim() === '') {
			return ['mobile-standard', 'tablet-portrait', 'desktop'].filter(n => known.has(n));
		}
		const requested = String(raw).split(',').map(s => s.trim()).filter(Boolean);
		const set = [];
		for (const name of requested) {
			if (known.has(name)) {
				if (!set.includes(name)) set.push(name);
			} else {
				invalid.push(`QASE_SAFARI_VIEWPORT_SET name "${name}" is not a resolved viewport profile; ignored (known: ${[...known].join(', ')})`);
			}
		}
		if (set.length === 0) {
			return ['mobile-standard', 'tablet-portrait', 'desktop'].filter(n => known.has(n));
		}
		return set;
	}

	const enabledRaw = env?.QASE_SAFARI_LAYOUT_ENABLED;
	let enabled = false;
	if (enabledRaw !== undefined && enabledRaw !== null && String(enabledRaw).trim() !== '') {
		const normalized = String(enabledRaw).trim().toLowerCase();
		if (normalized === 'true') {
			enabled = true;
		} else if (normalized === 'false') {
			enabled = false;
		} else {
			invalid.push(`QASE_SAFARI_LAYOUT_ENABLED "${enabledRaw}" is not "true" or "false"; default false (off) used`);
		}
	}

	const resolvedProfiles = viewportProfiles();
	const resolvedProfile = propertyProfile();

	return {
		version: SAFARI_LAYOUT_CONFIG_VERSION,
		enabled,
		maxElements: int('QASE_SAFARI_LAYOUT_MAX_ELEMENTS', 20000, 100, 200000),
		maxDepth: int('QASE_SAFARI_LAYOUT_MAX_DEPTH', 60, 5, 200),
		propertyProfile: resolvedProfile,
		properties: safariLayoutPropertySet(resolvedProfile),
		minIntervalMs: int('QASE_SAFARI_LAYOUT_MIN_INTERVAL_MS', 1000, 0, 60000),
		overlapMinPx: int('QASE_SAFARI_LAYOUT_OVERLAP_MIN_PX', 4, 0, 500),
		overlapMinRatio: number('QASE_SAFARI_LAYOUT_OVERLAP_MIN_RATIO', 0.05, 0, 1),
		spacingTolerancePx: int('QASE_SAFARI_LAYOUT_SPACING_TOLERANCE_PX', 2, 0, 200),
		overflowThresholdPx: int('QASE_SAFARI_LAYOUT_OVERFLOW_THRESHOLD_PX', 2, 0, 200),
		retentionPerRun: int('QASE_SAFARI_LAYOUT_RETENTION_PER_RUN', 50, 2, 500),
		compareTimeoutMs: int('QASE_SAFARI_LAYOUT_COMPARE_TIMEOUT_MS', 2000, 100, 30000),
		viewportProfiles: resolvedProfiles,
		viewportSet: viewportSet(resolvedProfiles),
		visualDiffThreshold: number('QASE_SAFARI_VISUAL_DIFF_THRESHOLD', 0.1, 0, 1),
		visualDiffMaxPixels: int('QASE_SAFARI_VISUAL_DIFF_MAX_PIXELS', 0, 0, 10000000),
		invalid,
		clamped,
	};
}
