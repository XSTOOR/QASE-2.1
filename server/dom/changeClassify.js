/**
 * Change classification for the DOM Snapshot & Change Detection Engine
 * (Phase 4.3).
 *
 * Expected / unexpected / informational / uncertain, grounded in test-step
 * context. Data-driven rules with per-change evidence; UNCERTAIN is the
 * default when evidence is insufficient — never a guess. Classification is
 * observation-only: nothing here marks a test failed or files a bug.
 */

/**
 * Classification rules — data, each recording its evidence.
 *
 * Ordering matters: first matching rule wins; no rule → uncertain.
 */
const CLASSIFICATION_RULES = Object.freeze([
	{
		id: 'step-relevant-target-change',
		description: 'The change hits an element the step acted on (or its enclosing form/region) — expected outcome of the action.',
		applies: ({ change, context }) => {
			const target = targetSelector(context.action);
			if (!target) return false;
			const changeSelector = changeSelectorOf(change);
			if (!changeSelector) return false;
			return selectorsRelated(changeSelector, target);
		},
		classification: 'expected',
	},
	{
		id: 'expected-step-outcome',
		description: 'An expected-result phrase matches the changed element or its text (the step predicted this change).',
		applies: ({ change, context }) => {
			const expected = String(context.expected ?? '').toLowerCase();
			if (!expected || expected.length < 3) return false;
			const text = String(change?.newValue?.text ?? change?.newValue ?? change?.fingerprint?.secondary ?? '').toLowerCase();
			if (!text) return false;
			const words = expected.split(/[^a-z0-9]+/).filter(word => word.length > 3);
			return words.some(word => text.includes(word));
		},
		classification: 'expected',
	},
	{
		id: 'navigation-after-navigation-step',
		description: 'A navigation step produced document-replacement-shaped changes (many removals/additions at the same step).',
		applies: ({ change, context, group }) => {
			if (!String(context.action ?? '').match(/navigate|goto|open|visit/i)) return false;
			return Boolean(group?.documentReplacement);
		},
		classification: 'expected',
	},
	{
		id: 'unrelated-region-removal',
		description: 'Elements removed or hidden in regions unrelated to the step — inconsistent with the action.',
		applies: ({ change, context }) => {
			if (!['removed', 'visibility-change'].includes(change?.changeType)) return false;
			const target = targetSelector(context.action);
			const changeSelector = changeSelectorOf(change);
			if (target && changeSelector && selectorsRelated(changeSelector, target)) return false;
			return Boolean(context.action);
		},
		classification: 'unexpected',
	},
		{
			id: 'empty-href-navigation-change',
			description: 'A link href changed to empty or removed — broken navigation shape.',
			applies: ({ change }) => {
				if (change?.changeType !== 'attribute-change' && change?.changeType !== 'modified') return false;
				const details = change?.details ?? [];
				const href = details.find(d => String(d.attributeName ?? '').toLowerCase() === 'href');
				return Boolean(href && (href.newValue === null || String(href.newValue ?? '').trim() === ''));
			},
			classification: 'unexpected',
		},
		{
			id: 'expected-control-state-change',
			description: 'A form control changed checked/selected/disabled state — the ordinary outcome of a fill, select, check, or enable/disable step.',
			applies: ({ change, context }) => {
				if (change?.changeType !== 'state-change') return false;
				const action = String(context.action ?? '');
				return /click|check|uncheck|radio|select|type|fill|set|enable|disable|toggle/i.test(action);
			},
			classification: 'expected',
		},
	{
		id: 'noise-shaped-dynamic-update',
		description: 'A change whose only deltas are noise-rule-shaped (session ids, counters, timestamps, tracking) — informational dynamic content.',
		applies: ({ change }) => {
			const types = [change?.changeType];
			if (!['attribute-change', 'text-change', 'class-change', 'computed-style-change', 'modified'].some(t => types.includes(t))) return false;
			const details = change?.details ?? [];
			if (details.length) {
				// Every detail must itself be noise-covered; one real delta
				// disqualifies the whole change from informational.
				return details.every(detail => (detail.appliedRules ?? change.appliedRules ?? []).length > 0);
			}
			return (change?.appliedRules ?? []).length > 0;
		},
		classification: 'informational',
	},
]);

/**
 * Classifies every change against the step context.
 *
 * @param {Array} changes   Phase 4.2 change records
 * @param {object} context  { testStep, action, expected, actual,
 *                            applicationState, group? (computed document
 *                            replacement shape) }
 * @returns per-change classifications + summary counts. Uncertain default.
 */
export function classifyChanges(changes = [], context = {}) {
	const group = context.group ?? documentReplacementShape(changes);
	const classified = changes.map(change => {
		// Phase 05.2: ambiguous matches are NEVER promotable — no rule may
		// classify them as expected/unexpected; they stay uncertain for review.
		if (change.matchConfidence === 'ambiguous') {
			return {
				...change,
				classification: 'uncertain',
				classificationRule: Object.freeze({ id: 'ambiguous-match', reason: 'The element match itself is ambiguous; the change is preserved as uncertain and never promoted.' }),
			};
		}
		for (const rule of CLASSIFICATION_RULES) {
			let applies = false;
			try {
				applies = rule.applies({ change, context, group });
			} catch {
				applies = false;
			}
			if (applies) {
				return {
					...change,
					classification: rule.classification,
					classificationRule: Object.freeze({ id: rule.id, reason: rule.description }),
				};
			}
		}
		// DEFAULT — no rule fired with sufficient evidence: uncertain, never
		// a guess. Preserved as an observation for review.
		return {
			...change,
			classification: 'uncertain',
			classificationRule: Object.freeze({ id: 'insufficient-evidence', reason: 'No classification rule fired with sufficient evidence; preserved as an observation for review.' }),
		};
	});

	const counts = { expected: 0, unexpected: 0, informational: 0, uncertain: 0 };
	for (const change of classified) counts[change.classification] = (counts[change.classification] ?? 0) + 1;

	return Object.freeze({
		changes: Object.freeze(classified),
		counts: Object.freeze(counts),
		context: Object.freeze({
			testStep: context.testStep ?? null,
			action: context.action ?? null,
			expected: context.expected ?? null,
			actual: context.actual ?? null,
			documentReplacement: group.documentReplacement,
		}),
	});
}

export const CLASSIFICATIONS = Object.freeze(['expected', 'unexpected', 'informational', 'uncertain']);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function targetSelector(action) {
	const text = String(action ?? '');
	if (!text) return null;
	// "click #submit", "type #email 'x'", "navigate /login", "select #country"
	const match = /(?:click|type|select|check|uncheck|radio|open|close|navigate|goto|visit|press)\s+(.+?)(?:\s+'[^']*'|\s+"[^"]*"|$)/.exec(text);
	if (!match) return null;
	return match[1].trim().replace(/^['"]|['"]$/g, '');
}

function changeSelectorOf(change) {
	const fingerprint = change?.fingerprint;
	if (fingerprint?.primary) return fingerprint.primary;
	const id = change?.newValue?.attributes?.id ?? change?.previousValue?.attributes?.id;
	if (id) return `#${id}`;
	return null;
}

function selectorsRelated(changeSelector, target) {
	const a = String(changeSelector).toLowerCase();
	const b = String(target).toLowerCase();
	if (a === b) return true;
	// #form vs #form — shared id token
	const idA = /^#([a-z0-9_-]+)/.exec(a)?.[1];
	const idB = /^#([a-z0-9_-]+)/.exec(b)?.[1];
	if (idA && idB && (idA === idB || a.includes(b) || b.includes(a))) return true;
	// tag[name="x"] equality or containment
	if (a.includes(b) || b.includes(a)) return true;
	// An enclosing form/region: the change selector mentions the target id
	return false;
}

function documentReplacementShape(changes) {
	const additions = changes.filter(c => c.changeType === 'added').length;
	const removals = changes.filter(c => c.changeType === 'removed').length;
	return { documentReplacement: additions + removals >= Math.max(8, changes.length * 0.6) };
}
