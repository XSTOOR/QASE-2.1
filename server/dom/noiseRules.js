/**
 * Configurable noise rules for DOM change comparison (Phase 4.1).
 *
 * Rules are DATA, not behavior: each is `{ id, kind, target, pattern,
 * description }` and the factory pairs each default rule with its own pure
 * predicate. Every comparison records which rules were applied
 * (Requirement 10).
 *
 * `target` scopes the rule: 'attribute-value' | 'attribute-name' |
 * 'computed-style' | 'class-token' | 'text' | 'element'.
 */

/** Timestamp-shaped values: ISO dates, epoch millis, clock times. */
const TIMESTAMP_VALUE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$|^\d{10,14}(\.\d+)?$|^\d{2}:\d{2}(:\d{2})?(\s?(AM|PM))?$/i;
/** Hash-like random ids (css/jsx/chakra hashes, uuids, opaque tokens). */
const RANDOM_ID = /^(css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[A-Za-z0-9_-]{20,}$/;
/** Tracking / analytics attribute names. */
const TRACKING_NAME = /gtm|analytics|tealium|segment\.|datalayer|fbp|_ga|_gid|optimizely|hotjar|data-track|tracker/i;
/** Loading-state tokens. */
const LOADING_TOKEN = /(^|[-_])(loading|spinner|busy|spinning|pending)([-_]|$)/i;

export const NOISE_RULE_DEFAULTS = Object.freeze([
	{
		id: 'timestamp-value',
		kind: 'normalize',
		target: 'attribute-value',
		pattern: 'ISO-8601, epoch-ms, clock time',
		description: 'Timestamp-shaped attribute values are normalized so time-driven text never counts as a change.',
	},
	{
		id: 'random-id-value',
		kind: 'normalize',
		target: 'attribute-value',
		pattern: 'generated hashes and uuids',
		description: 'Generated class/id values (css-, jsx-, uuid, long opaque tokens) are normalized; the attribute still exists.',
	},
	{
		id: 'tracking-attribute',
		kind: 'ignore',
		target: 'attribute-name',
		pattern: 'data-gtm*, data-ga*, analytics, segment, fbp, optimizely, hotjar',
		description: 'Tracking/analytics attributes are ignored outright.',
	},
	{
		id: 'aria-busy',
		kind: 'normalize',
		target: 'attribute-value',
		pattern: 'aria-busy, loading, spinner class tokens',
		description: 'Loading/progress states (aria-busy, is-loading, spinner) normalize so transient loading indicators do not diff.',
	},
	{
		id: 'animation-style',
		kind: 'normalize',
		target: 'computed-style',
		pattern: 'transition/animation duration and transform/opacity during animation',
		description: 'Animation-driven computed styles (transform, opacity, animation/transition timing) normalize while still recording the rule applied.',
	},
]);

// Per-rule pure predicates keyed by rule id (data-driven, each recorded).
const PREDICATES = {
	'timestamp-value': (change) => isTimestampShaped(change.value) || isTimestampShaped(change.previousValue),
	'random-id-value': (change) => isRandomIdShaped(change.value) || isRandomIdShaped(change.previousValue),
	'tracking-attribute': (change) => TRACKING_NAME.test(String(change.attributeName ?? '')),
	'aria-busy': (change) => {
		const name = String(change.attributeName ?? '').toLowerCase();
		if (name === 'aria-busy') return true;
		if (name === 'class') return LOADING_TOKEN.test(String(change.value ?? '')) || LOADING_TOKEN.test(String(change.previousValue ?? ''));
		return false;
	},
	'animation-style': (change) => isAnimationStyleChange(change.propertyName, change.value, change.previousValue),
};

function isTimestampShaped(value) {
	if (value === undefined || value === null || value === '') return false;
	return TIMESTAMP_VALUE.test(String(value).trim());
}

function isRandomIdShaped(value) {
	if (value === undefined || value === null || value === '') return false;
	return RANDOM_ID.test(String(value).trim());
}

function isAnimationStyleChange(propertyName, value, previousValue) {
	const prop = String(propertyName ?? '').toLowerCase();
	if (!/^(transform|opacity|transition|animation|transition-duration|animation-duration|will-change)$/.test(prop)) return false;
	const shape = v => v === undefined || v === null || /^none$|^matrix|^translate|^\d*\.?\d+(px|deg|%|s|ms)?$|^\d+$/.test(String(v).trim());
	return shape(value) || shape(previousValue);
}

/**
 * Factory: rules + evaluator. `custom` entries replace defaults with the same
 * id (custom `test` predicates win); unknown entries are appended.
 */
export function createNoiseRules({ custom = [] } = {}) {
	const byId = new Map(NOISE_RULE_DEFAULTS.map(rule => [rule.id, { ...rule }]));
	const customTests = new Map();
	for (const rule of custom) {
		if (!rule || !rule.id || !rule.kind || !rule.target) continue;
		const entry = { ...rule };
		delete entry.test;
		if (typeof rule.test === 'function') customTests.set(rule.id, rule.test);
		byId.set(rule.id, Object.freeze(entry));
	}
	const rules = Object.freeze([...byId.values()].map(Object.freeze));

	/** Pure predicate: does this rule apply to the described change? */
	function appliesTo(rule, change = {}) {
		try {
			if (!rule) return false;
			const customTest = customTests.get(rule.id);
			if (typeof customTest === 'function') return Boolean(customTest(change));
			const predicate = PREDICATES[rule.id];
			return predicate ? Boolean(predicate(change)) : false;
		} catch {
			return false;
		}
	}

	/** Evaluates a change; returns the ids of every rule that applied. */
	function appliedRules(change = {}) {
		return rules.filter(rule => appliesTo(rule, change)).map(rule => rule.id);
	}

	function isIgnored(change = {}) {
		return rules.some(rule => rule.kind === 'ignore' && appliesTo(rule, change));
	}

	function normalize(value) {
		if (value === undefined || value === null) return value;
		const text = String(value);
		if (isTimestampShaped(text)) return '<timestamp>';
		if (isRandomIdShaped(text)) return '<generated>';
		return value;
	}

	return Object.freeze({ rules, appliesTo, appliedRules, isIgnored, normalize });
}
