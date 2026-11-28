/**
 * Dynamic noise filtering (Phase 8.2).
 *
 * Reuses the Phase 4 data-driven noise-rule engine (server/dom/noiseRules.js)
 * with a dynamic-specific rule set that targets ELEMENT-level churn rather
 * than diff fields. Rules are DATA; every application is recorded; and a
 * frozen NEVER-IGNORE invariant list protects genuine defects.
 */

import { createNoiseRules, NOISE_RULE_DEFAULTS } from '../dom/noiseRules.js';

/**
 * Dynamic-specific default rules. `test` predicates receive a mutation
 * record/group context: { record, group, element }.
 */
export const DYNAMIC_NOISE_DEFAULTS = Object.freeze([
	{
		id: 'loading-indicator',
		kind: 'ignore',
		target: 'element',
		pattern: 'class/aria loading, spinner, skeleton, busy tokens',
		description: 'Loading indicators and skeletons churn by design while data loads; captured as observation, never as a defect signal.',
		test: ({ element, record }) => {
			const classes = [...(element?.classes ?? []), ...(record?.target?.classes ?? [])];
			const attrs = new Map([...(element?.attributes ?? []), ...(record?.target?.attributes ?? [])]);
			return classes.some(c => /(^|[-_])(loading|spinner|skeleton|busy|spinning|pending|placeholder)([-_]|$)/i.test(c))
				|| attrs.get('aria-busy') === 'true'
				|| attrs.get('aria-busy') === 'false';
		},
	},
	{
		id: 'live-counter',
		kind: 'ignore',
		target: 'element',
		pattern: 'aria-live regions and live-count content updates',
		description: 'Live regions (aria-live, role=status/alert) update text by design — counters, timers, feeds.',
		test: ({ element, record }) => {
			const attrs = new Map([...(element?.attributes ?? []), ...(record?.target?.attributes ?? [])]);
			return attrs.has('aria-live')
				|| attrs.get('role') === 'status'
				|| attrs.get('role') === 'alert'
				|| attrs.get('role') === 'timer'
				|| attrs.get('role') === 'log';
		},
	},
	{
		id: 'carousel-rotation',
		kind: 'ignore',
		target: 'element',
		pattern: 'carousel/slide/banner rotator class churn',
		description: 'Rotating banners and carousels cycle content on a timer; churn is expected.',
		test: ({ element, record }) => {
			const classes = [...(element?.classes ?? []), ...(record?.target?.classes ?? [])];
			return classes.some(c => /carousel|slider|rotat|marquee|swiper|banner|slide/i.test(c));
		},
	},
	{
		id: 'timestamp-text',
		kind: 'ignore',
		target: 'element',
		pattern: 'timestamp-shaped text content updates',
		description: 'Clocks, timers, and "updated N seconds ago" counters update text by design.',
		test: ({ record }) => {
			const oldText = String(record?.oldValue ?? '');
			const newText = String(record?.target?.text ?? record?.changed?.text ?? '');
			return TIMESTAMP_TEXT.test(oldText.trim()) && TIMESTAMP_TEXT.test(newText.trim());
		},
	},
]);

const TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$|^\d{2}:\d{2}(:\d{2})?$|^\d+(\.\d+)?\s?(s|sec|seconds|min|minutes)\s?ago$/i;

/**
 * Invariants: signal categories that noise rules may NEVER ignore, regardless
 * of configuration. A custom rule that would ignore these is not honored.
 */
export const NEVER_IGNORE_SIGNALS = Object.freeze([
	{
		id: 'element-disappearance',
		description: 'An element the test interacted with or asserted on disappeared from the DOM.',
		test: ({ lifecycle }) => lifecycle?.events?.some(e => e.type === 'removed' || e.type === 'replaced' && e.note === undefined) ?? false,
	},
	{
		id: 'stuck-loading',
		description: 'A loading indicator that never resolves (present beyond the expected window).',
		test: ({ stuck }) => Boolean(stuck),
	},
	{
		id: 'failed-interaction',
		description: 'An interaction whose expected outcome never materialized.',
		test: ({ failedInteraction }) => Boolean(failedInteraction),
	},
	{
		id: 'broken-navigation',
		description: 'A navigation that never completed or produced an error page.',
		test: ({ brokenNavigation }) => Boolean(brokenNavigation),
	},
]);

/**
 * Factory: dynamic noise filter. `custom` rules replace same-id defaults and
 * append unknown ids, exactly like Phase 4 — but never override the
 * NEVER_IGNORE invariants.
 */
export function createDynamicNoiseFilter({ custom = [] } = {}) {
	// Seed with the Phase 4 diff rules (attribute/style level) so attribute
	// churn inherits the same normalization, then overlay the dynamic element
	// rules.
	const seed = NOISE_RULE_DEFAULTS.map(rule => ({ ...rule }));
	const byId = new Map(seed.map(rule => [rule.id, rule]));
	const customTests = new Map();
	for (const rule of DYNAMIC_NOISE_DEFAULTS) {
		byId.set(rule.id, { ...rule });
		if (typeof rule.test === 'function') customTests.set(rule.id, rule.test);
	}
	for (const rule of custom) {
		if (!rule || !rule.id || !rule.kind || !rule.target) continue;
		const entry = { ...rule };
		delete entry.test;
		if (typeof rule.test === 'function') customTests.set(rule.id, rule.test);
		byId.set(rule.id, Object.freeze(entry));
	}
	const rules = Object.freeze([...byId.values()].map(Object.freeze));

	const dynamicPredicates = new Map(customTests);

	/**
	 * Evaluates a dynamic context ({ record, group, element, lifecycle, ... }).
	 * Returns { ignored: boolean, appliedRuleIds: string[], neverIgnore: string[] }.
	 */
	function evaluate(context = {}) {
		const appliedRuleIds = [];
		let ignored = false;
		for (const rule of rules) {
			const test = dynamicPredicates.get(rule.id);
			if (typeof test !== 'function') continue;
			let applies = false;
			try { applies = Boolean(test(context)); } catch { applies = false; }
			if (applies) {
				appliedRuleIds.push(rule.id);
				if (rule.kind === 'ignore') ignored = true;
			}
		}
		// NEVER-IGNORE invariants: check every invariant; if any fires, the
		// context is never ignored and the invariants are recorded.
		const neverIgnore = [];
		for (const invariant of NEVER_IGNORE_SIGNALS) {
			try { if (invariant.test(context)) neverIgnore.push(invariant.id); } catch { /* invariant check failed → not firing */ }
		}
		if (neverIgnore.length > 0) ignored = false;
		return { ignored, appliedRuleIds, neverIgnore };
	}

	return Object.freeze({ rules, evaluate, neverIgnoreSignals: NEVER_IGNORE_SIGNALS });
}

/**
 * Parses QASE_DYNAMIC_NOISE_RULES (JSON array of rule objects) honestly:
 * invalid JSON → null (caller keeps defaults and records the failure).
 */
export function parseCustomNoiseRules(raw) {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return null;
		return parsed.filter(r => r && typeof r === 'object' && r.id && r.kind && r.target);
	} catch {
		return null;
	}
}
