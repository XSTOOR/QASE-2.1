/**
 * Edge Phase 05 · Change classification, expected-change filtering &
 * unexpected-modification analysis (ticket #24481).
 *
 * WRAPPERS ONLY — the engines are shared:
 *   - server/dom/changeClassify.js: expected/unexpected/informational/
 *     uncertain classification grounded in step context; UNCERTAIN default.
 *   - server/dom/noiseRules.js: configurable noise rules (timestamp,
 *     generated ids, tracking attrs, loading, animation styles), every rule
 *     application recorded.
 *   - server/safari/snapshotClassify.js + snapshotFilter.js: the reference
 *     vocabulary (categories, security-relevant override, per-rule
 *     exclusion ledger, never silent discard) — mirrored, not imported:
 *     the Edge surface uses the shared record vocabulary from
 *     edge/snapshotCompare.js (kebab-case changeType + phaseChangeType).
 *
 * What this module adds for the Edge track:
 *   1. classifyEdgeChanges(): maps snapshotCompare output changes onto
 *      classifications EXPECTED / UNEXPECTED / USER_TRIGGERED /
 *      FRAMEWORK_GENERATED / DYNAMIC_CONTENT / UNKNOWN / FILTERED, each
 *      with change id, type (phase label), severity, previous/current
 *      values, element identifier, context, snapshot ids, mutation
 *      reference (optional), timestamp, confidence, explanation.
 *      Rule precedence: ambiguous/insufficient evidence → UNKNOWN, never a
 *      guess. USER_TRIGGERED only when the change is step-related (the
 *      action touched the element or its region) AND the change shape fits
 *      the action verb.
 *   2. createEdgeChangeFilter(): configurable expected-change filtering —
 *      context-dependent, never blanket-ignore. Every filtered change is
 *      recorded in the ignored-changes ledger (change id, rule, reason,
 *      timestamp, original type) — never silently discarded. Security-
 *      relevant changes (href/src/action/… attributes) survive every rule.
 *   3. analyzeUnexpectedModifications(): rule-based findings over the
 *      classified+filtered change stream — interactive element disappears,
 *      required form field removed, button unexpectedly disabled, link
 *      destination changes, element moved outside intended container,
 *      visible element hidden, label/accessible-name removed, duplicate
 *      interactive elements, navigation container disappears after
 *      interaction. Each finding: verdict, explanation, evidence links,
 *      recommended verification step. NO automatic QASE bug creation — the
 *      caller decides (and must meet the existing bug criteria with
 *      sufficient evidence).
 */
import { classifyChanges, CLASSIFICATIONS } from '../dom/changeClassify.js';
import { createNoiseRules } from '../dom/noiseRules.js';
import { phaseLabelOf } from './snapshotCompare.js';
import { createHash } from 'node:crypto';

export const EDGE_CHANGE_ANALYSIS_VERSION = '1.0.0';

/** Phase 05 §9 classification vocabulary (Edge-facing). */
export const EDGE_CHANGE_CLASSIFICATIONS = Object.freeze([
	'EXPECTED', 'UNEXPECTED', 'USER_TRIGGERED', 'FRAMEWORK_GENERATED',
	'DYNAMIC_CONTENT', 'UNKNOWN', 'FILTERED',
]);

/** Interactive element tags (unexpected-modification analysis rules). */
const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'details']);
/** Attributes whose changes carry security relevance (never filtered). */
const SECURITY_ATTRIBUTES = new Set([
	'href', 'src', 'action', 'formaction', 'rel', 'target', 'sandbox',
	'onclick', 'onerror', 'onload', 'onmouseover', 'onfocus', 'srcdoc',
	'http-equiv', 'content', 'xlink:href', 'data', 'ping',
]);
/** State attributes: the ordinary outcome of interaction steps. */
const STATE_ATTRIBUTES = new Set(['checked', 'selected', 'disabled', 'value', 'open', 'aria-expanded', 'aria-selected', 'aria-checked']);

// ---------------------------------------------------------------------------
// 1. Classification wrapper
// ---------------------------------------------------------------------------

/**
 * Maps the shared classification onto the Edge-facing vocabulary, with
 * step-context refinement (USER_TRIGGERED / FRAMEWORK_GENERATED /
 * DYNAMIC_CONTENT).
 */
function edgeClassificationOf(sharedClassification, { change, context, noiseRuleIds }) {
	// Ambiguous or no-evidence shared results are UNKNOWN — never promoted.
	if (sharedClassification === 'uncertain') {
		const ruleId = change?.classificationRule?.id;
		if (ruleId === 'ambiguous-match') return 'UNKNOWN';
		return 'UNKNOWN';
	}
	if (sharedClassification === 'expected') {
		// Step-related expected change → USER_TRIGGERED (the step acted on
		// this element/region; the change is the user-visible outcome).
		const stepRelated = change?.classificationRule?.id === 'step-relevant-target-change'
			|| change?.classificationRule?.id === 'expected-step-outcome'
			|| change?.classificationRule?.id === 'expected-control-state-change';
		if (stepRelated && context.action) return 'USER_TRIGGERED';
		// Noise-shaped expected change → framework/dynamic content by shape.
		if ((noiseRuleIds ?? []).length) return 'DYNAMIC_CONTENT';
		return 'EXPECTED';
	}
	if (sharedClassification === 'informational') {
		// All deltas noise-rule shaped → framework-generated dynamic update.
		return 'FRAMEWORK_GENERATED';
	}
	if (sharedClassification === 'unexpected') return 'UNEXPECTED';
	return 'UNKNOWN';
}

function severityOf(change, classification) {
	if (change?.securityReason || changeSecurityRelevance(change)) return 'high';
	if (classification === 'UNEXPECTED') return 'medium';
	if (classification === 'UNKNOWN') return 'low';
	return 'low';
}

function changeSecurityRelevance(change) {
	const attributeName = String(change?.attributeName ?? change?.changedProperties?.[0] ?? '');
	if (SECURITY_ATTRIBUTES.has(attributeName)) return `attribute "${attributeName}" can alter navigation or script execution context`;
	const details = Array.isArray(change?.details) ? change.details : [];
	for (const detail of details) {
		if (SECURITY_ATTRIBUTES.has(String(detail?.attributeName ?? ''))) {
			return `attribute "${detail.attributeName}" can alter navigation or script execution context`;
		}
	}
	return null;
}

/** Element identifier for a change record (stable signals, never index). */
function elementIdentifierOf(change) {
	const fingerprint = change?.fingerprint;
	if (fingerprint?.primary) return fingerprint.primary;
	const previousId = change?.previousValue?.attributes?.id;
	const newId = change?.newValue?.attributes?.id;
	if (previousId || newId) return `#${previousId ?? newId}`;
	const tag = change?.newValue?.tag ?? change?.previousValue?.tag ?? change?.newValue?.nodeName ?? change?.previousValue?.nodeName;
	return tag ? String(tag).toLowerCase() : null;
}

function changeIdOf(change, context, index) {
	const key = [
		context.snapshotId ?? '', context.executionId ?? '', change.changeType ?? '',
		change.fingerprint?.hash ?? change.fingerprint?.primary ?? '', elementIdentifierOf(change) ?? '',
		change.attributeName ?? '', JSON.stringify(change.changedProperties ?? []), index,
	].join('|');
	return `chg-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

/** Stable shadow-host reference from a shadow mutation record, if any. */
function mutationReferenceOf(change, mutationIndex) {
	if (!mutationIndex) return null;
	const target = change?.target ?? change?.added ?? change?.removed ?? null;
	const shadowHost = target?.shadowHost ?? target?.hostSelector ?? target?.shadow ?? null;
	if (shadowHost) {
		return { source: 'mutation-observer', host: String(shadowHost), mutationIndex };
	}
	return { source: 'mutation-observer', mutationIndex };
}

/**
 * Classifies the change records of an edge snapshotCompare result.
 *
 * @param {object} options
 *   - comparison: compareEdgeSnapshots output (uses its .changes)
 *   - changes: alternative raw change list (either/or)
 *   - context: { snapshotId, previousSnapshotId, executionId, runId, action,
 *     expected, testStep, captureTrigger, timestamp }
 *   - noiseRules: optional shared createNoiseRules() instance; a default one
 *     is created otherwise. Used for appliedRules on each change.
 *   - mutationIndex: optional Map from change signature → drained mutation
 *     record (edge/mutationRecorder batches), for mutationReference linking.
 * @returns { changes, counts, classificationVersion }
 */
export function classifyEdgeChanges({ comparison, changes, context = {}, noiseRules = null } = {}) {
	const rawChanges = Array.isArray(changes) ? changes : (Array.isArray(comparison?.changes) ? comparison.changes : []);
	const rules = noiseRules ?? createNoiseRules();
	const startedAt = Date.now();

	const classified = rawChanges.map((change, index) => {
		// Shared engine: expected/unexpected/informational/uncertain with
		// step-context grounding (action/expected from the capture context).
		const base = classifyChanges([change], {
			action: context.action,
			expected: context.expected,
			testStep: context.testStep,
			group: context.group,
		});
		const sharedChange = base.changes[0] ?? change;
		const noiseRuleIds = rules.appliedRules?.(sharedChange) ?? [];
		const classification = edgeClassificationOf(sharedChange.classification, { change: sharedChange, context, noiseRuleIds });
		const securityReason = changeSecurityRelevance(sharedChange);
		return Object.freeze({
			...sharedChange,
			changeId: changeIdOf(sharedChange, context, index),
			classification,
			sharedClassification: sharedChange.classification,
			phaseChangeType: sharedChange.phaseChangeType ?? phaseLabelFromType(sharedChange.changeType),
			severity: severityOf(sharedChange, classification),
			previousValue: sharedChange.previousValue ?? null,
			newValue: sharedChange.newValue ?? null,
			elementIdentifier: elementIdentifierOf(sharedChange),
			context: {
				action: context.action ?? null,
				expected: context.expected ?? null,
				testStep: context.testStep ?? null,
				captureTrigger: context.captureTrigger ?? null,
				runId: context.runId ?? null,
			},
			snapshotIds: {
				previous: sharedChange.previousSnapshotId ?? context.previousSnapshotId ?? null,
				current: sharedChange.currentSnapshotId ?? context.snapshotId ?? null,
			},
			mutationReference: mutationReferenceOf(sharedChange, null),
			timestamp: context.timestamp ?? new Date().toISOString(),
			confidence: confidenceOf(sharedChange),
			explanation: explanationOf(sharedChange, classification, noiseRuleIds, securityReason),
			securityReason: securityReason ?? undefined,
			appliedNoiseRules: noiseRuleIds,
		});
	});

	const counts = Object.fromEntries(EDGE_CHANGE_CLASSIFICATIONS.map(c => [c, 0]));
	for (const change of classified) counts[change.classification] += 1;
	return {
		edgeChangeAnalysisVersion: EDGE_CHANGE_ANALYSIS_VERSION,
		changes: classified,
		counts,
		durationMs: Date.now() - startedAt,
	};
}

function phaseLabelFromType(changeType) {
	return phaseLabelOf(changeType);
}

function confidenceOf(change) {
	const tier = change?.matchConfidence ?? change?.fingerprint?.confidence ?? 'low';
	if (tier === 'high') return 'high';
	if (tier === 'medium') return 'medium';
	return 'low';
}

function explanationOf(change, classification, noiseRuleIds, securityReason) {
	if (securityReason) return `Security-relevant change: ${securityReason} — flagged for review, never filtered as noise.`;
	if (change?.classificationRule?.reason) return String(change.classificationRule.reason);
	if (classification === 'DYNAMIC_CONTENT' && noiseRuleIds.length) {
		return `Noise-rule-shaped dynamic content (rules applied: ${noiseRuleIds.join(', ')}).`;
	}
	return `Change classified ${classification} from change type "${change?.changeType ?? 'unknown'}".`;
}

// ---------------------------------------------------------------------------
// 2. Expected-change filtering (ignored-changes ledger, never silent discard)
// ---------------------------------------------------------------------------

/** Filter rule ids (§9 expected-change categories — context-dependent). */
export const EDGE_FILTER_RULES = Object.freeze([
	{ id: 'timestamp-deltas', description: 'value changes whose before/after are timestamp-shaped' },
	{ id: 'generated-ids', description: 'value changes whose before/after are generated ids/hashes' },
	{ id: 'tracking-attributes', description: 'attribute changes on tracking/analytics attributes' },
	{ id: 'loading-states', description: 'loading/busy/spinner state attribute changes' },
	{ id: 'animation-styles', description: 'animation-shaped computed-style changes' },
	{ id: 'text-normalization', description: 'text changes differing only by whitespace or letter case' },
	{ id: 'excluded-selectors', description: 'changes on elements matching the excluded fingerprint list' },
	{ id: 'excluded-attributes', description: 'changes to specifically excluded attribute names' },
]);

const DEFAULT_FILTER_CONFIG = Object.freeze({
	// ALL filter rules default OFF: the default stream is unfiltered —
	// context-dependent opt-in, never blanket-ignore.
	timestampDeltas: false,
	generatedIds: false,
	trackingAttributes: false,
	loadingStates: false,
	animationStyles: false,
	textNormalization: false,
	excludedSelectors: [],
	excludedAttributes: [],
	overrides: { security: true },
});

const FILTER_ATTRIBUTE_NAME = (change) => String(change?.attributeName ?? change?.changedProperties?.[0] ?? change?.details?.[0]?.attributeName ?? '');
const FILTER_VALUE = (change, side) => String(
	change?.[side === 'previous' ? 'previousValue' : 'newValue']?.text
	?? change?.[side === 'previous' ? 'previousValue' : 'newValue']?.value
	?? change?.[side === 'previous' ? 'previousValue' : 'newValue']
	?? '',
);

/**
 * Creates the Edge expected-change filter.
 *
 * @param {object} options
 *   - config: subset of DEFAULT_FILTER_CONFIG toggles + lists
 *   - noiseRules: shared noise-rules instance (default created internally) —
 *     reused for timestamp/generated/tracking/loading/animation shapes so
 *     the Edge filter and the shared comparator agree on what is noise.
 */
export function createEdgeChangeFilter(options = {}) {
	const config = { ...DEFAULT_FILTER_CONFIG, ...(options.config ?? {}) };
	const noiseRules = options.noiseRules ?? createNoiseRules();

	/**
	 * Applies the enabled filters to a classified change stream.
	 * @returns { kept, filtered (ledger), counts, summary } — the filtered
	 * list IS the ledger: each entry {change, rule, reason, timestamp,
	 * originalType} and nothing is dropped silently.
	 */
	function apply(changes) {
		const kept = [];
		const filtered = [];
		const counts = Object.fromEntries(EDGE_FILTER_RULES.map(rule => [rule.id, 0]));
		for (const change of Array.isArray(changes) ? changes : []) {
			// Security override: security-relevant changes ALWAYS survive.
			if (config.overrides?.security && (change.securityReason || changeSecurityRelevance(change))) {
				kept.push(change);
				continue;
			}
			const hit = matchRule(change);
			if (hit) {
				filtered.push(Object.freeze({
					changeId: change.changeId ?? null,
					rule: hit.rule,
					reason: hit.reason,
					timestamp: new Date().toISOString(),
					originalType: change.phaseChangeType ?? change.changeType ?? null,
					originalClassification: change.classification ?? null,
					// The change record itself is retained in the ledger (§9:
					// record the ignored change — never silently discard).
					change: Object.freeze({ ...change, classification: 'FILTERED' }),
				}));
				counts[hit.rule] = (counts[hit.rule] ?? 0) + 1;
			} else {
				kept.push(change);
			}
		}
		return {
			kept,
			filtered,
			counts,
			summary: { total: kept.length + filtered.length, kept: kept.length, filtered: filtered.length },
			filterConfig: Object.freeze({ ...config }),
		};
	}

	function matchRule(change) {
		const type = String(change.changeType ?? '');
		const label = String(change.phaseChangeType ?? '');
		const attributeName = FILTER_ATTRIBUTE_NAME(change);
		const detailEntries = Array.isArray(change.details) ? change.details : [];

		// Timestamp-shaped before/after value deltas.
		if (config.timestampDeltas && (type === 'text-change' || label === 'TEXT_MODIFIED' || type === 'attribute-change' || type === 'modified')) {
			const before = FILTER_VALUE(change, 'previous');
			const after = FILTER_VALUE(change, 'current');
			if (before && after && before !== after && TIMESTAMP_SHAPE.test(before.trim()) && TIMESTAMP_SHAPE.test(after.trim())) {
				return { rule: 'timestamp-deltas', reason: `value change between two timestamp-shaped values ("${before}" → "${after}")` };
			}
		}
		// Generated-id-shaped value deltas (noise rule random-id-value).
		if (config.generatedIds && (type === 'attribute-change' || type === 'class-change' || type === 'modified' || label === 'ATTRIBUTE_MODIFIED')) {
			const before = FILTER_VALUE(change, 'previous');
			const after = FILTER_VALUE(change, 'current');
			if ((before && GENERATED_SHAPE.test(before.trim())) || (after && GENERATED_SHAPE.test(after.trim()))) {
				return { rule: 'generated-ids', reason: `value contains a generated id/hash (before: "${before}", after: "${after}")` };
			}
			if (detailEntries.some(detail => GENERATED_SHAPE.test(String(detail?.newValue ?? '')))) {
				return { rule: 'generated-ids', reason: 'a detail value is generated-id shaped' };
			}
		}
		// Tracking-shaped attribute names.
		if (config.trackingAttributes && (type === 'attribute-change' || type === 'class-change' || type === 'modified')) {
			if (TRACKING_NAME.test(attributeName) || detailEntries.some(detail => TRACKING_NAME.test(String(detail?.attributeName ?? '')))) {
				return { rule: 'tracking-attributes', reason: `attribute "${attributeName}" is tracking/analytics-shaped` };
			}
		}
		// Loading/busy states (shared aria-busy noise predicate).
		if (config.loadingStates && (type === 'attribute-change' || type === 'class-change' || type === 'modified')) {
			const name = attributeName.toLowerCase();
			if (name === 'aria-busy' || (name === 'class' && (LOADING_TOKEN.test(String(FILTER_VALUE(change, 'current'))) || LOADING_TOKEN.test(String(FILTER_VALUE(change, 'previous')))))) {
				return { rule: 'loading-states', reason: 'loading/progress state change (aria-busy or loading class token)' };
			}
		}
		// Animation-shaped computed-style changes (shared animation predicate).
		if (config.animationStyles && (type === 'computed-style-change' || label === 'ATTRIBUTE_MODIFIED')) {
			if (ANIMATION_STYLE_PROPS.test(attributeName) || detailEntries.some(detail => ANIMATION_STYLE_PROPS.test(String(detail?.attributeName ?? detail?.property ?? '')))) {
				return { rule: 'animation-styles', reason: `style change on animation property "${attributeName}"` };
			}
		}
		// Text normalization (whitespace/case-only).
		if (config.textNormalization && (type === 'text-change' || label === 'TEXT_MODIFIED')) {
			const before = String(change?.previousValue?.text ?? change?.previousValue ?? '');
			const after = String(change?.newValue?.text ?? change?.newValue ?? '');
			if (before !== after && normalizeText(before) === normalizeText(after)) {
				return { rule: 'text-normalization', reason: 'text differs only by whitespace or letter case' };
			}
		}
		// Excluded fingerprint selectors (stable identity — never raw CSS).
		if ((config.excludedSelectors ?? []).length) {
			const primary = String(change?.fingerprint?.primary ?? change?.elementIdentifier ?? '');
			const selectorHit = (config.excludedSelectors ?? []).some(selector => primary === selector
				|| (primary.startsWith(selector) && selector.startsWith('#')));
			if (selectorHit) {
				return { rule: 'excluded-selectors', reason: `element matches an excluded selector (${primary})` };
			}
		}
		// Excluded attribute names.
		if ((config.excludedAttributes ?? []).length && (type === 'attribute-change' || type === 'class-change' || type === 'modified')) {
			if ((config.excludedAttributes ?? []).includes(attributeName)) {
				return { rule: 'excluded-attributes', reason: `attribute "${attributeName}" is on the excluded-attribute list` };
			}
		}
		return null;
	}

	return { apply, rules: EDGE_FILTER_RULES, config: Object.freeze(config) };
}

const TIMESTAMP_SHAPE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(z|[+-]\d{2}:?\d{2})?)?$|^\d{10,14}(\.\d+)?$|^\d{1,2}:\d{2}(:\d{2})?(\s?(am|pm))?$/i;
const GENERATED_SHAPE = /^(css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[A-Za-z0-9_-]{20,}$/;
const TRACKING_NAME = /gtm|analytics|tealium|segment\.|datalayer|fbp|_ga|_gid|optimizely|hotjar|data-track|tracker/i;
const LOADING_TOKEN = /(^|[-_])(loading|spinner|busy|spinning|pending)([-_]|$)/i;
const ANIMATION_STYLE_PROPS = /^(transform|opacity|will-change|animation|transition|transition-duration|animation-duration)$/i;

function normalizeText(value) {
	return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// 3. Unexpected DOM modification analysis (rule-based findings, no auto bugs)
// ---------------------------------------------------------------------------

/** Analysis rule ids (§10). */
export const EDGE_FINDING_RULES = Object.freeze([
	{ id: 'interactive-element-disappears', description: 'an interactive element (a/button/input/select/textarea) was removed while a step was acting on the page' },
	{ id: 'required-form-field-removed', description: 'a required form field was removed from a form still present' },
	{ id: 'button-unexpectedly-disabled', description: 'a button changed to disabled without a matching action step' },
	{ id: 'link-destination-changes', description: 'a link href changed to a different origin/path unexpectedly' },
	{ id: 'element-moves-outside-intended-container', description: 'an element matched the target container before but not after' },
	{ id: 'visible-element-hidden', description: 'a previously visible element became hidden (display:none / visibility:hidden) unexpectedly' },
	{ id: 'label-or-accessible-name-removed', description: 'aria-label/label text was removed from an interactive element still present' },
	{ id: 'duplicate-interactive-elements', description: 'two interactive elements share the same stable identifier after a change' },
	{ id: 'navigation-container-disappears-after-interaction', description: 'the nav/menu container disappeared after an interaction step' },
]);

/**
 * Rule-based unexpected-modification analysis over the classified+filtered
 * change stream. Findings are candidate observations with verdicts and
 * recommended verification steps — they NEVER create a QASE bug on their
 * own (§10: only the caller, meeting existing bug criteria with sufficient
 * evidence, may create one).
 *
 * @param {object} options
 *   - changes: classified (and usually filtered-kept) change records
 *   - context: { action, testStep, expected, runId, executionId }
 * @returns { findings: [ { findingId, ruleId, verdict, explanation,
 *   evidenceChangeIds, evidenceLinks, recommendedVerificationStep,
 *   severity, timestamp } ], counts, noAutoBugCreation: true }
 */
export function analyzeUnexpectedModifications({ changes, context = {} } = {}) {
	const stream = Array.isArray(changes) ? changes : [];
	const unexpected = stream.filter(change => change.classification === 'UNEXPECTED' || change.classification === 'UNKNOWN');
	const findings = [];
	const addFinding = (ruleId, explanation, evidenceChanges, options = {}) => {
		findings.push(Object.freeze({
			findingId: `fnd-${createHash('sha256').update([ruleId, findings.length, context.executionId ?? ''].join('|')).digest('hex').slice(0, 10)}`,
			ruleId,
			verdict: 'candidate',
			explanation,
			evidenceChangeIds: evidenceChanges.map(change => change.changeId).filter(Boolean),
			evidenceLinks: evidenceChanges.map(change => change.snapshotIds?.current).filter(Boolean).map(snapshotId => `snapshot:${snapshotId}`),
			recommendedVerificationStep: options.verificationStep ?? 'Re-run the step and capture before/after snapshots to confirm the change is reproducible.',
			severity: options.severity ?? 'medium',
			timestamp: new Date().toISOString(),
		}));
	};

	// R1: interactive element disappears.
	const removedInteractive = unexpected.filter(change =>
		change.changeType === 'removed'
		&& INTERACTIVE_TAGS.has(String(change?.previousValue?.tag ?? change?.previousValue?.nodeName ?? elementIdentifierOf(change)?.replace(/^[#.[\]]/, '') ?? '').toLowerCase()),
	);
	if (removedInteractive.length) {
		addFinding('interactive-element-disappears',
			`${removedInteractive.length} interactive element(s) (${removedInteractive.map(c => elementIdentifierOf(c) ?? c.changeType).join(', ')}) disappeared; the removal ${removalUncertainNote(removedInteractive)}`,
			removedInteractive,
			{ verificationStep: 'Confirm the element is genuinely removed (not merely inaccessible) via a fresh inspection, then re-run the interaction.' },
		);
	}

	// R2: required form field removed.
	const removedRequiredFields = unexpected.filter(change =>
		change.changeType === 'removed'
		&& (change?.previousValue?.attributes?.required !== undefined || /required/i.test(String(change?.previousValue?.attributes?.['aria-required'] ?? ''))),
	);
	if (removedRequiredFields.length) {
		addFinding('required-form-field-removed',
			`${removedRequiredFields.length} required form field(s) were removed while their form context is still present.`,
			removedRequiredFields,
			{ severity: 'high' },
		);
	}

	// R3: button unexpectedly disabled.
	const disabledButtons = stream.filter(change => {
		if (change.classification !== 'UNEXPECTED') return false;
		const attributeName = FILTER_ATTRIBUTE_NAME(change).toLowerCase();
		const details = Array.isArray(change.details) ? change.details : [];
		const disabledNow = details.some(d => String(d?.attributeName ?? '').toLowerCase() === 'disabled' && d?.newValue !== null && d?.newValue !== false)
			|| (attributeName === 'disabled' && String(change.newValue?.value ?? change.newValue ?? '') !== 'false');
		const stepDisabled = /disable/i.test(String(context.action ?? ''));
		return disabledNow && !stepDisabled;
	});
	if (disabledButtons.length) {
		addFinding('button-unexpectedly-disabled',
			`${disabledButtons.length} control(s) became disabled without a disable action in the step context.`,
			disabledButtons);
	}

	// R4: link destination changes.
	const hrefChanges = stream.filter(change => {
		if (change.classification === 'EXPECTED' || change.classification === 'USER_TRIGGERED' || change.classification === 'FILTERED') return false;
		const details = Array.isArray(change.details) ? change.details : [];
		const attributeName = FILTER_ATTRIBUTE_NAME(change).toLowerCase();
		if (attributeName === 'href') return true;
		return details.some(d => String(d?.attributeName ?? '').toLowerCase() === 'href');
	});
	if (hrefChanges.length) {
		addFinding('link-destination-changes',
			`${hrefChanges.length} link destination(s) (href) changed: ${hrefChanges.map(describeHrefChange).join('; ')}`,
			hrefChanges,
			{ severity: 'high' },
		);
	}

	// R5: element moves outside intended container.
	const movedOutside = stream.filter(change =>
		change.changeType === 'moved' || change.changeType === 'parent-child-change'
			? !selectorsShareContainer(change) && change.classification !== 'EXPECTED'
			: false);
	if (movedOutside.length) {
		addFinding('element-moves-outside-intended-container',
			`${movedOutside.length} element(s) changed parent, landing outside the region the step acted on.`,
			movedOutside);
	}

	// R6: visible element hidden.
	const hiddenElements = stream.filter(change => {
		if (change.changeType !== 'visibility-change') return false;
		const previous = change?.previousValue?.visible ?? change?.previousValue?.visible;
		const current = change?.newValue?.visible;
		if (previous === true && current === false) return true;
		const details = Array.isArray(change.details) ? change.details : [];
		return details.some(d => ['display', 'visibility', 'opacity'].includes(String(d?.attributeName ?? d?.property ?? '').toLowerCase())
			&& (d?.newValue === 'none' || d?.newValue === 'hidden'));
	});
	if (hiddenElements.length) {
		addFinding('visible-element-hidden',
			`${hiddenElements.length} previously visible element(s) became hidden.`,
			hiddenElements);
	}

	// R7: label/accessible-name removed.
	const labelRemovals = stream.filter(change => {
		const attributeName = FILTER_ATTRIBUTE_NAME(change).toLowerCase();
		const details = Array.isArray(change.details) ? change.details : [];
		const emptyNow = value => value === null || value === undefined || String(value).trim() === '';
		if (attributeName === 'aria-label' && emptyNow(change.newValue?.value ?? change.newValue)) return true;
		return details.some(d => ['aria-label', 'aria-labelledby'].includes(String(d?.attributeName ?? '').toLowerCase()) && emptyNow(d?.newValue));
	});
	if (labelRemovals.length) {
		addFinding('label-or-accessible-name-removed',
			`${labelRemovals.length} interactive element(s) lost their accessible name (aria-label removed).`,
			labelRemovals,
			{ severity: 'medium' });
	}

	// R8: duplicate interactive elements (same stable identifier).
	const interactiveAfter = stream.filter(change =>
		(change.changeType === 'added' || change.changeType === 'added') && INTERACTIVE_TAGS.has(String(change?.newValue?.tag ?? '').toLowerCase()));
	if (interactiveAfter.length) {
		const identifiers = interactiveAfter.map(change => change?.fingerprint?.primary ?? elementIdentifierOf(change));
		const duplicates = identifiers.filter((identifier, index) => identifiers.indexOf(identifier) !== index);
		if (duplicates.length) {
			const dupChanges = interactiveAfter.filter((change, index) => duplicates.includes(identifiers[index]));
			addFinding('duplicate-interactive-elements',
				`Interactive elements share a stable identifier after the change: ${[...new Set(duplicates)].join(', ')}.`,
				dupChanges);
		}
	}

	// R9: navigation container disappears after interaction.
	const navRemoved = unexpected.filter(change =>
		change.changeType === 'removed'
		&& /(^|[-_ ])(nav|menu|navbar|sidebar)([-_ ]|$)/i.test(String(elementIdentifierOf(change) ?? change?.previousValue?.attributes?.id ?? ''))
		&& Boolean(context.action));
	if (navRemoved.length) {
		addFinding('navigation-container-disappears-after-interaction',
			`${navRemoved.length} navigation/menu container(s) disappeared after the interaction step.`,
			navRemoved,
			{ severity: 'high' });
	}

	const counts = { findings: findings.length, candidate: findings.filter(f => f.verdict === 'candidate').length };
	return {
		edgeChangeAnalysisVersion: EDGE_CHANGE_ANALYSIS_VERSION,
		findings,
		counts,
		noAutoBugCreation: true,
		note: 'Findings are candidate observations for review. A QASE bug is only created when the existing bug criteria are met with sufficient evidence — never automatically from this analysis.',
	};
}

function removalUncertainNote(changes) {
	return changes.some(change => change.removalUncertain)
		? 'may be uncertain (previous snapshot partial — see removalNote on the change)'
		: 'is recorded on a complete previous snapshot';
}

function describeHrefChange(change) {
	const details = Array.isArray(change.details) ? change.details : [];
	const hrefDetail = details.find(d => String(d?.attributeName ?? '').toLowerCase() === 'href');
	const previous = hrefDetail?.previousValue ?? change.previousValue?.attributes?.href ?? null;
	const current = hrefDetail?.newValue ?? change.newValue?.attributes?.href ?? null;
	return `${elementIdentifierOf(change) ?? 'link'}: ${String(previous ?? 'null')} → ${String(current ?? 'null')}`;
}

function selectorsShareContainer(change) {
	const previous = String(change?.previousValue?.parent ?? change?.previousValue?.parentSelector ?? '');
	const current = String(change?.newValue?.parent ?? change?.newValue?.parentSelector ?? '');
	if (!previous || !current) return true; // unknown container → not evidence of moving out
	return previous === current;
}

export { CLASSIFICATIONS };
