/**
 * UIC-08 (#24550) — Cross-browser consistency.
 *
 * Compares the SAME component's styles across browser ENGINES (Chromium/Chrome,
 * branded Edge, Firefox, WebKit) at the SAME viewport, reporting engine-pair
 * differences. The Safari rule is absolute and inherited from the platform:
 * Playwright WebKit is NEVER reported as Safari; it is labeled
 * 'engine-equivalent' wherever it appears, and real Safari coverage only
 * exists when the W3C SafariDriver layer (server/safari/, via
 * QASE_SAFARI_WEBDRIVER_URL) runs — which does not apply to this style
 * comparison path; we say so honestly rather than claiming Safari support.
 *
 * Semantics:
 *   - Engine-pair diffs (baseline engine vs each other engine) are findings at
 *     severity medium: the same page renders one component differently by
 *     browser. Engine-default differences (font metrics, scrollbar styling)
 *     are real cross-browser inconsistencies — but they are classified
 *     'engine-rendering' and severity LOW, because they are inherent
 *     engine-difference (documented, reviewable, never blanket-severe).
 *   - Browser exceptions (rules.js kind 'browser', engines list) suppress
 *     property diffs for the listed engines, reason recorded.
 *   - Engine availability comes from the real registry
 *     (server/browserEngines.js resolveEngine): an engine that cannot run
 *     here is reported BLOCKED with its real reason — never simulated.
 *   - Values are only ever real computed styles harvested per engine; nothing
 *     is cross-referenced from another engine's values.
 *
 * Pure functions here; the engine cycle (UIC-12) drives browsers via the
 * existing fan-out machinery — this module adds no browser management.
 */
import { compareComponentStyles } from './comparison.js';

/** Engine ids this comparison understands (registry ids; 'safari' excluded). */
export const COMPARABLE_ENGINES = Object.freeze(['chromium', 'firefox', 'webkit', 'edge']);

/** Properties whose cross-engine drift is inherent rendering difference. */
export const ENGINE_RENDERING_PROPERTIES = Object.freeze([
	'font-family', 'font-size', 'line-height', 'letter-spacing', 'width', 'height',
	'transform', 'filter', 'backdrop-filter', 'box-shadow', 'text-shadow'
]);

/** Per-engine element budget (bounded; same convention as UIC-02/07). */
export const CROSS_ENGINE_ELEMENT_CAP = 200;

/** Label an engine honestly for reporting. */
export function engineLabel(engineId) {
	if (engineId === 'webkit') return 'WebKit (Safari engine — engine-equivalent, NOT Safari)';
	if (engineId === 'edge') return 'Microsoft Edge (branded binary)';
	if (engineId === 'firefox') return 'Firefox';
	if (engineId === 'chromium') return 'Chromium (Chrome)';
	return String(engineId);
}

/**
 * Build the engine-pair comparison plan from real registry availability.
 * Engines that the registry reports unavailable are carried as BLOCKED
 * entries with their reason — honest, never simulated, and they never
 * produce diffs.
 *
 * @param {Array<{id, available, reason}>} engines — real registry resolutions
 * @param {string} baselineEngine
 * @returns {{pairs: Array, blocked: Array, baseline: string}}
 */
export function planEnginePairs(engines, baselineEngine = 'chromium') {
	const valid = (Array.isArray(engines) ? engines : [])
		.filter(engine => COMPARABLE_ENGINES.includes(engine.id));
	if (!valid.some(engine => engine.id === baselineEngine && engine.available !== false)) {
		// Baseline itself unavailable → no honest comparison possible.
		const baselineEntry = valid.find(engine => engine.id === baselineEngine);
		return {
			pairs: [],
			blocked: valid.map(engine => ({
				engine: engine.id,
				reason: engine.id === baselineEngine
					? (engine.reason ?? 'baseline engine unavailable')
					: `baseline engine ${baselineEngine} unavailable — cross-engine comparison skipped`
			})),
			baseline: baselineEngine
		};
	}
	const pairs = [];
	const blocked = [];
	for (const engine of valid) {
		if (engine.id === baselineEngine) continue;
		if (engine.available === false) {
			blocked.push({ engine: engine.id, reason: engine.reason ?? 'engine unavailable' });
			continue;
		}
		pairs.push({ baseline: baselineEngine, candidate: engine.id });
	}
	return { pairs, blocked, baseline: baselineEngine };
}

/**
 * Compare one component group's styles across engines (same page, same
 * viewport). Engine pairs are (baseline, candidate); each pair runs the A–E
 * comparison engine. Browser exceptions scoped to the candidate engine
 * suppress property diffs with recorded reason.
 *
 * Property diffs on ENGINE_RENDERING_PROPERTIES are classified
 * kind 'engine-rendering' severity low (inherent engine difference); all
 * others kind 'engine-style' severity medium.
 *
 * @param {object} group component group
 * @param {Object<string, {ok, style}>} stylesByEngine
 * @param {{baseline?: string, browserExceptions?: Array, variantProperties?: string[]}} [options]
 */
export function compareCrossEngineGroup(group, stylesByEngine, { baseline = 'chromium', browserExceptions = [], variantProperties = [] } = {}) {
	const engines = Object.keys(stylesByEngine).filter(engine => stylesByEngine[engine]?.ok);
	if (engines.length < 2 || !engines.includes(baseline)) {
		return {
			group,
			baseline,
			skipped: engines.includes(baseline)
				? `only ${engines.length} engine(s) collected (need baseline + at least one other)`
				: `baseline engine '${baseline}' not collected`,
			differences: []
		};
	}
	const pairs = engines.filter(engine => engine !== baseline);
	const differences = [];
	for (const engine of pairs) {
		const applicable = browserExceptions
			.filter(exc => Array.isArray(exc.engines) && exc.engines.includes(engine));
		const suppressions = applicable.map(exc => ({
			exceptionId: exc.id ?? 'unknown',
			properties: Array.isArray(exc.properties) ? exc.properties : [],
			reason: exc.reason ?? 'no reason recorded'
		}));
		const suppressedProps = [...variantProperties, ...suppressions.flatMap(s => s.properties)];
		const result = compareComponentStyles(
			{ style: stylesByEngine[baseline].style, page: baseline },
			{ style: stylesByEngine[engine].style, page: engine },
			{ variantProperties: suppressedProps }
		);
		for (const diff of result.differences ?? []) {
			differences.push({
				...diff,
				engines: { baseline, candidate: engine },
				candidateLabel: engineLabel(engine),
				kind: ENGINE_RENDERING_PROPERTIES.includes(diff.property) ? 'engine-rendering' : 'engine-style',
				severity: ENGINE_RENDERING_PROPERTIES.includes(diff.property) ? 'low' : 'medium'
			});
		}
		if (suppressions.length > 0) {
			differences.push({
				engines: { baseline, candidate: engine },
				kind: 'engine-suppression',
				severity: 'informational',
				suppressions
			});
		}
	}
	return {
		group,
		baseline,
		baselineLabel: engineLabel(baseline),
		differences,
		// 'consistent' means no engine-STYLE defect (site-level inconsistency).
		// Inherent engine-rendering differences (font metrics etc.) do NOT flip
		// it — they are real, reported, but by-design engine behavior.
		consistent: !differences.some(d => d.severity === 'medium' || d.severity === 'high'),
		engineRenderingDiffCount: differences.filter(d => d.kind === 'engine-rendering').length
	};
}

/**
 * Availability summary for reporting: which engines ran, which were blocked
 * (with real reasons), and the honest Safari position.
 */
export function engineAvailabilitySummary(registryEntries, { realSafariConfigured = false } = {}) {
	const entries = Array.isArray(registryEntries) ? registryEntries : [];
	const ran = entries.filter(e => e.available !== false).map(e => e.id);
	const blocked = entries
		.filter(e => e.available === false)
		.map(e => ({ engine: e.id, reason: e.reason ?? 'unavailable' }));
	return {
		enginesCompared: ran.filter(id => COMPARABLE_ENGINES.includes(id)),
		blocked,
		safari: realSafariConfigured
			? 'real Safari via SafariDriver is configured for this deployment (W3C layer); style comparison runs through the engine registry only'
			: 'real Safari is NOT in this comparison: Playwright WebKit is engine-equivalent and is labeled as such, never as Safari',
		engineEquivalents: ran.includes('webkit') ? ['webkit (labeled engine-equivalent, NOT Safari)'] : []
	};
}
