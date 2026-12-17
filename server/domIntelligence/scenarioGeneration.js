/**
 * DOM-based AI test scenario generation (DOM Intelligence Phase 10, #22036).
 *
 * Turns Phase 3 inspection element records into QA-reviewable test scenarios:
 * positive / negative / boundary / edge cases with steps, expected results,
 * test data, priorities, unique ids, element associations, and honest
 * expectation sources ('inferred' vs 'confirmed'). Two generation paths:
 *   - LLM path (OpenAI-compatible reasoner) when model config is available;
 *   - deterministic archetype fallback otherwise (never invented
 *     requirements — every expectation traces to a DOM-observable fact).
 *
 * Security: element text/attributes are UNTRUSTED. The prompt carries the
 * UNTRUSTED_CONTENT_RULE verbatim, values are redacted per Phase 3
 * conventions, and the normalizer rejects scenarios whose target element
 * does not exist in the inspection records.
 */
import { createHash } from 'node:crypto';
import { redactAttributes, valueMustBeRedacted } from '../dom/properties.js';
import { UNTRUSTED_CONTENT_RULE } from '../untrustedContent.js';
import { qaModelSettings } from '../qa/models.js';

export const SCENARIO_GENERATION_VERSION = '1.0.0';

const MAX_CONTEXT_ELEMENTS = 300;
const MAX_SCENARIOS = 40;
const TITLE_MAX = 240;
const STEP_MAX = 400;
const MAX_STEPS = 12;
const LLM_TIMEOUT_MS = 45000;

/** Expectation sources — 'confirmed' only when a DOM-observable invariant. */
export const EXPECTATION_SOURCE = Object.freeze({
	CONFIRMED: 'confirmed',   // DOM itself proves it (required attr, link href, select options...)
	INFERRED: 'inferred',     // sensible expectation the model/archetype derived — QA must review
});

/** Scenario categories (positive/negative/boundary/edge + smoke). */
export const CATEGORIES = Object.freeze(['positive', 'negative', 'boundary', 'edge']);

/** Priorities reused from the functional engine's ladder. */
const PRIORITY_MAP = Object.freeze({ low: 'low', normal: 'normal', high: 'high', urgent: 'urgent' });

const text = (value, max = 2000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------------------------------------------------------------------------
// Generation context: redacted, element-verified
// ---------------------------------------------------------------------------

/**
 * Redacts one element record the Phase 3 way (attributes + value-derived
 * text), for the model prompt and the stored context.
 */
function redactElementRecord(record) {
	const attributes = redactAttributes(record.attributes ?? {}, { inputType: record.inputType ?? '' });
	const sensitive = valueMustBeRedacted({ inputType: record.inputType, name: attributes.name });
	return {
		elementId: record.elementId,
		tagName: record.tagName,
		elementType: record.elementType,
		accessibleName: sensitive ? '' : text(record._accessibleName ?? record.accessibleName ?? '', 120),
		text: sensitive ? '' : text(record.text ?? '', 160),
		attributes,
		cssSelector: record.cssSelector ?? '',
		xpathSelector: record.xpathSelector ?? '',
		visibilityState: record.visibilityState ?? 'visible',
		interactionState: {
			visible: Boolean(record.interactionState?.visible ?? true),
			enabled: !(record.interactionState?.disabled === true || record.attributes?.disabled !== undefined && record.attributes.disabled !== false),
			readonly: Boolean(record.interactionState?.readonly),
			required: Boolean(record.interactionState?.required ?? record.attributes?.required !== undefined),
		},
		selectorReliability: record.selectorReliability?.score ?? 'unknown',
	};
}

/**
 * Builds the redacted generation context from a Phase 3 inspection payload
 * (interactive elements only, capped at MAX_CONTEXT_ELEMENTS). Supplied
 * a11y/layout summaries are clamped too — summaries are trusted shape but
 * may embed page text, so they are clamped and never carried raw.
 */
export function buildDomGenerationContext({ inspection, a11ySummary = null, layoutSummary = null, url = null } = {}) {
	const elements = Array.isArray(inspection?.elements) ? inspection.elements : [];
	const interactive = elements
		.filter(record => record?.elementType && record?.interactionState)
		.slice(0, MAX_CONTEXT_ELEMENTS)
		.map(redactElementRecord);
	return {
		version: SCENARIO_GENERATION_VERSION,
		url: url ?? inspection?.pageUrl ?? null,
		inspectionId: inspection?.inspectionId ?? null,
		elements: interactive,
		a11y: a11ySummary ? text(a11ySummary, 600) : null,
		layout: layoutSummary ? text(layoutSummary, 600) : null,
	};
}

// ---------------------------------------------------------------------------
// Element verification (Requirement: real selectors only)
// ---------------------------------------------------------------------------

function elementIndex(context) {
	const byId = new Map();
	for (const element of context.elements ?? []) byId.set(element.elementId, element);
	return byId;
}

/** Verifies a scenario target exists in the inspection records. */
function resolveTarget(scenario, byId) {
	const id = scenario.targetElementId ?? scenario.elementId;
	if (id && byId.has(id)) return { element: byId.get(id), via: 'elementId' };
	const selector = scenario.targetSelector ?? scenario.cssSelector;
	if (selector) {
		for (const element of byId.values()) {
			if (element.cssSelector === selector) return { element, via: 'cssSelector' };
		}
	}
	return { element: null, via: null };
}

// ---------------------------------------------------------------------------
// Normalization + validation
// ---------------------------------------------------------------------------

function normalizeSteps(raw) {
	if (!Array.isArray(raw)) return [];
	return raw.map(step => text(step, STEP_MAX)).filter(Boolean).slice(0, MAX_STEPS);
}

function normalizeCategory(raw) {
	const value = String(raw ?? '').toLowerCase().trim();
	return CATEGORIES.includes(value) ? value : null;
}

function normalizePriority(raw) {
	const value = String(raw ?? '').toLowerCase().trim();
	return PRIORITY_MAP[value] ?? null;
}

/**
 * Validates and normalizes ONE draft scenario. Returns null when the
 * scenario is unrecoverable (no title, no steps, unknown element, or
 * unsupported expectation-source claims like a made-up 'confirmed').
 */
export function normalizeScenario(draft, { context, seq, runId }) {
	if (!draft || typeof draft !== 'object') return null;
	const byId = elementIndex(context);
	const { element, via } = resolveTarget(draft, byId);
	if (!element) return null; // unknown element — NEVER invent one

	const title = text(draft.title, TITLE_MAX);
	const steps = normalizeSteps(draft.steps);
	if (!title || steps.length === 0) return null;

	const category = normalizeCategory(draft.category) ?? 'positive';
	const priority = normalizePriority(draft.priority) ?? 'normal';

	// Expectation honesty: only DOM-observable invariants may be 'confirmed'.
	// A draft that claims 'confirmed' without passing invariantFor is demoted
	// to 'inferred' — the review step stays mandatory.
	const claimedSource = draft.expectationSource === EXPECTATION_SOURCE.CONFIRMED
		? EXPECTATION_SOURCE.CONFIRMED
		: EXPECTATION_SOURCE.INFERRED;
	const invariant = invariantFor(element, draft);
	const expectationSource = (claimedSource === EXPECTATION_SOURCE.CONFIRMED && invariant)
		? EXPECTATION_SOURCE.CONFIRMED
		: EXPECTATION_SOURCE.INFERRED;

	const scenarioId = `dg-${runId ? String(runId).slice(0, 8) : 'x'}-${seq}`;

	return {
		scenarioId,
		title,
		description: text(draft.description, 1000) || null,
		category,
		priority,
		steps,
		expected: text(draft.expected, 1500) || null,
		expectationSource,
		expectationReason: expectationSource === EXPECTATION_SOURCE.CONFIRMED
			? `DOM-observable: ${invariant}`
			: 'Inferred from DOM structure — QA review required before execution.',
		testData: draft.testData && typeof draft.testData === 'object'
			? Object.fromEntries(Object.entries(draft.testData).slice(0, 10).map(([k, v]) => [text(k, 60), text(v, 200)]))
			: null,
		target: {
			elementId: element.elementId,
			tagName: element.tagName,
			elementType: element.elementType,
			cssSelector: element.cssSelector || null,
			xpathSelector: element.xpathSelector || null,
			accessibleName: element.accessibleName || null,
			matchedVia: via,
		},
		inspectionId: context.inspectionId ?? null,
		createdAt: new Date().toISOString(),
	};
}

/**
 * DOM-observable invariants that MAY justify 'confirmed'. Small on purpose:
 * only facts the Phase 3 record itself proves.
 */
function invariantFor(element, draft) {
	const state = element.interactionState ?? {};
	if (state.required === true && /required|mandatory|must/i.test(String(draft.expected ?? ''))) {
		return 'the target field carries the required attribute';
	}
	if (state.enabled === false && /disabled|not.*(enabled|click)/i.test(String(draft.expected ?? ''))) {
		return 'the target control is disabled';
	}
	if (element.tagName === 'a' && element.attributes?.href && /navigat|href|opens/i.test(String(draft.expected ?? ''))) {
		return 'the target anchor carries an href';
	}
	return null;
}

// ---------------------------------------------------------------------------
// Deduplication (no duplicates — Requirement)
// ---------------------------------------------------------------------------

/** sha256 over title + ordered steps: same scenario content = same key. */
export function scenarioFingerprint(scenario) {
	const key = [
		text(scenario.title, 200).toLowerCase(),
		...(scenario.steps ?? []).map(step => text(step, 200).toLowerCase()),
	].join('|');
	return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

/**
 * Dedups within the batch AND against existing test cases (title + steps
 * hash over the existing case's title/steps). Returns deduped scenarios
 * with dedup stats — nothing silent.
 */
export function dedupScenarios(scenarios, { existingCases = [] } = {}) {
	const seenKeys = new Map();
	for (const record of existingCases) {
		const key = createHash('sha256').update([
			text(record.title, 200).toLowerCase(),
			...(Array.isArray(record.steps) ? record.steps : []).map(step => text(step, 200).toLowerCase()),
		].join('|')).digest('hex').slice(0, 24);
		seenKeys.set(key, { source: 'existing-test-case', caseNumber: record.caseNumber });
	}
	const out = [];
	const dropped = [];
	for (const scenario of scenarios) {
		const key = scenarioFingerprint(scenario);
		const prior = seenKeys.get(key);
		if (prior) {
			dropped.push({ scenarioId: scenario.scenarioId, title: scenario.title, reason: prior.source, caseNumber: prior.caseNumber });
			continue;
		}
		seenKeys.set(key, { source: 'batch' });
		out.push(scenario);
	}
	return { scenarios: out, dropped };
}

// ---------------------------------------------------------------------------
// LLM path (OpenAI-compatible reasoner, UNTRUSTED_CONTENT_RULE in prompt)
// ---------------------------------------------------------------------------

function chatUrl(baseUrl) {
	return `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
}

function systemPrompt() {
	return [
		'You generate QA test scenarios from structured DOM inspection records.',
		'Each scenario targets ONE real element from the provided records and references',
		'it by its elementId. Return ONLY a JSON object: {"scenarios":[...]} where each',
		'scenario is {"elementId","title","category":"positive|negative|boundary|edge",',
		'"priority":"low|normal|high|urgent","steps":[..],"expected","testData":{},',
		'"expectationSource":"inferred"}. Generate positive, negative, boundary and edge',
		'cases. Steps are short imperative strings. expectationSource must be "inferred" —',
		'"confirmed" is only allowed when the DOM record itself proves the expectation',
		'(required attribute, disabled state, anchor href). Never invent elements,',
		'requirements, or functionality not present in the records.',
		UNTRUSTED_CONTENT_RULE,
	].join(' ');
}

function userPrompt(context, maxScenarios) {
	const lines = [
		`Target URL: ${context.url ?? '(unknown)'}`,
		`Inspection: ${context.inspectionId ?? 'unknown'} (${context.elements.length} interactive elements)`,
	];
	if (context.a11y) lines.push(`Accessibility summary: ${context.a11y}`);
	if (context.layout) lines.push(`Layout summary: ${context.layout}`);
	lines.push('Elements (all values redacted for secrets):');
	for (const element of context.elements) {
		lines.push(`- ${JSON.stringify({
			elementId: element.elementId,
			tag: element.tagName,
			type: element.elementType,
			name: element.accessibleName,
			href: element.attributes?.href ? String(element.attributes.href).slice(0, 120) : undefined,
			inputType: element.attributes?.type,
			required: element.interactionState?.required,
			disabled: !element.interactionState?.enabled,
			placeholder: element.attributes?.placeholder ? String(element.attributes.placeholder).slice(0, 80) : undefined,
			visible: element.interactionState?.visible,
		})}`);
	}
	lines.push(`Generate up to ${maxScenarios} scenarios.`);
	return lines.filter(Boolean).join('\n');
}

function extractScenarioDrafts(textBody) {
	if (typeof textBody !== 'string' || !textBody.trim()) return [];
	const attempts = [];
	const trimmed = textBody.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
	if (fenced) attempts.push(fenced[1]);
	attempts.push(trimmed);
	const first = trimmed.indexOf('{');
	const last = trimmed.lastIndexOf('}');
	if (first !== -1 && last > first) attempts.push(trimmed.slice(first, last + 1));
	for (const candidate of attempts) {
		try {
			const parsed = JSON.parse(candidate);
			if (Array.isArray(parsed)) return parsed;
			if (Array.isArray(parsed.scenarios)) return parsed.scenarios;
		} catch { /* next candidate */ }
	}
	return [];
}

async function generateDraftsWithLlm({ context, maxScenarios, settings, fetchImpl = fetch, signal = null }) {
	const reasoner = settings?.reasoner;
	if (!reasoner?.enabled || !reasoner.apiKey) return { drafts: [], reason: 'reasoner-unavailable' };
	try {
		const response = await fetchImpl(chatUrl(reasoner.baseUrl), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reasoner.apiKey}` },
			body: JSON.stringify({
				model: reasoner.model,
				messages: [
					{ role: 'system', content: systemPrompt() },
					{ role: 'user', content: userPrompt(context, maxScenarios) },
				],
				max_tokens: 4000,
				temperature: 0.2,
			}),
			signal: signal ?? AbortSignal.timeout(LLM_TIMEOUT_MS),
		});
		if (!response.ok) return { drafts: [], reason: `model-endpoint-${response.status}` };
		const payload = await response.json();
		const content = payload?.choices?.[0]?.message?.content;
		const drafts = extractScenarioDrafts(typeof content === 'string' ? content : '');
		if (drafts.length) return { drafts, reason: 'llm' };
		return { drafts: [], reason: 'model-empty-response' };
	} catch (error) {
		return { drafts: [], reason: `model-error:${String(error?.message ?? error).slice(0, 120)}` };
	}
}

// ---------------------------------------------------------------------------
// Deterministic fallback (archetypes; model-unavailable path)
// ---------------------------------------------------------------------------

/**
 * Deterministic scenarios from element archetypes — same verbs the Phase 7
 * functional engine executes. Every expectation is an observation with
 * expectationSource 'inferred'.
 */
export function buildFallbackScenarios(context, maxScenarios = MAX_SCENARIOS) {
	const byType = new Map();
	for (const element of context.elements ?? []) {
		const list = byType.get(element.elementType) ?? [];
		list.push(element);
		byType.set(element.elementType, list);
	}
	const scenarios = [];
	const pick = (element, fields) => {
		const name = element.accessibleName || element.tagName || 'element';
		return {
			elementId: element.elementId,
			title: text(fields.title(name), TITLE_MAX),
			category: fields.category,
			priority: 'normal',
			steps: fields.steps(element).map(step => text(step, STEP_MAX)),
			expected: text(fields.expected(name), 1200),
			expectationSource: EXPECTATION_SOURCE.INFERRED,
			testData: fields.testData ?? null,
			description: `Generated deterministically from the ${element.elementType} archetype (element ${element.elementId}).`,
		};
	};
	const link = (element) => pick(element, {
		title: (name) => `Follow the "${name}" link and verify the destination`,
		category: 'positive',
		steps: (e) => [`Navigate to the page containing ${e.cssSelector || e.elementId}`, `Click the "${e.accessibleName || e.tagName}" link`, 'Verify the browser navigates and the destination loads'],
		expected: (name) => `The "${name}" link navigates to its target and the destination page loads without error.`,
	});
	const button = (element) => pick(element, {
		title: (name) => `Activate the "${name}" control and observe its effect`,
		category: 'positive',
		steps: (e) => [`Navigate to the page containing ${e.cssSelector || e.elementId}`, `Click the "${e.accessibleName || e.tagName}" button`, 'Observe the resulting UI change (navigation, message, state change, or no response)'],
		expected: (name) => `The "${name}" control produces an observable response; a dispatched click with no observable change is a defect candidate.`,
	});
	const textInput = (element) => pick(element, {
		title: (name) => `Enter valid text into "${name}" and submit-flow state`,
		category: 'positive',
		steps: (e) => [`Locate the input ${e.cssSelector || e.elementId}`, 'Type a typical valid value', 'Observe accepted input and validation state'],
		expected: () => 'The input accepts the typed value and validation reflects acceptance (no error state for valid input).',
		testData: { value: 'QA sample input' },
	});
	const validationInput = (element) => pick(element, {
		title: (name) => `Submit empty/invalid input for "${name}" and verify validation messaging`,
		category: 'negative',
		priority: 'high',
		steps: (e) => [`Locate the input ${e.cssSelector || e.elementId}`, 'Leave it empty or type an invalid value', 'Attempt to submit the form', 'Observe validation feedback'],
		expected: () => 'Invalid input is rejected with a visible, associated validation message; the form is not accepted silently.',
		testData: { value: '' },
	});
	const boundaryInput = (element) => pick(element, {
		title: (name) => `Enter boundary-length text into "${name}"`,
		category: 'boundary',
		steps: (e) => [`Locate the input ${e.cssSelector || e.elementId}`, 'Type the maximum-length value the field accepts (or 1000 characters if unlimited)', 'Observe acceptance or truncation behavior'],
		expected: () => 'Boundary-length input is either accepted in full, truncated honestly, or rejected with a clear limit message — never silently corrupted.',
		testData: { value: 'x'.repeat(1000) },
	});
	const selectControl = (element) => pick(element, {
		title: (name) => `Select each option of "${name}" and verify state`,
		category: 'positive',
		steps: (e) => [`Locate the select ${e.cssSelector || e.elementId}`, 'Select the first available option', 'Select the last available option', 'Verify the selection state updates'],
		expected: () => 'Selecting an option updates the control state and any dependent UI.',
	});
	const checkbox = (element) => pick(element, {
		title: (name) => `Toggle "${name}" and verify the checked state`,
		category: 'positive',
		steps: (e) => [`Locate the checkbox ${e.cssSelector || e.elementId}`, 'Click to check', 'Click again to uncheck', 'Verify the state follows each click'],
		expected: (name) => `The "${name}" checkbox state matches each click exactly once.`,
	});
	const radio = (element) => pick(element, {
		title: (name) => `Select each radio option in "${name}" group`,
		category: 'positive',
		steps: (e) => [`Locate the radio ${e.cssSelector || e.elementId}`, 'Select it', 'Select a different option in the group', 'Verify only one stays selected'],
		expected: () => 'Exactly one radio in the group is selected after each choice.',
	});
	const form = (element) => pick(element, {
		title: (name) => `Validate the "${name}" form's required-field behavior`,
		category: 'negative',
		priority: 'high',
		steps: (e) => [`Locate the form ${e.cssSelector || e.elementId}`, 'Attempt submission with required fields empty', 'Observe validation blocking and messaging'],
		expected: () => 'Required-field submission is blocked with visible, associated validation messages.',
	});

	for (const [type, elements] of byType) {
		for (const element of elements.slice(0, 2)) { // cap 2 per archetype per type
			switch (type) {
				case 'link': case 'link-button': scenarios.push(link(element)); break;
				case 'button': case 'custom-interactive': scenarios.push(button(element)); break;
				case 'text-input': case 'textarea': case 'search-field': case 'custom-input': case 'password-input': case 'email-input':
					scenarios.push(textInput(element), validationInput(element), boundaryInput(element));
					break;
				case 'select': case 'option': scenarios.push(selectControl(element)); break;
				case 'checkbox': scenarios.push(checkbox(element)); break;
				case 'radio': scenarios.push(radio(element)); break;
				case 'form': scenarios.push(form(element)); break;
				default: break;
			}
			if (scenarios.length >= maxScenarios) break;
		}
		if (scenarios.length >= maxScenarios) break;
	}
	return scenarios.slice(0, maxScenarios);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * generateScenariosFromDom({ inspection, a11ySummary, layoutSummary, url,
 * existingCases, settings, fetchImpl, signal, options })
 *   → { status, context, scenarios, dropped, path, reasons }
 *
 * status: 'completed' | 'partially completed' | 'failed' | 'skipped'
 * (repo convention: space, not dash). Never throws.
 */
export async function generateScenariosFromDom({
	inspection = null,
	a11ySummary = null,
	layoutSummary = null,
	url = null,
	existingCases = [],
	settings = null,
	fetchImpl = fetch,
	signal = null,
	options = {},
} = {}) {
	const maxScenarios = Number.isFinite(options.maxScenarios) && options.maxScenarios > 0
		? Math.min(50, Math.floor(options.maxScenarios))
		: MAX_SCENARIOS;
	const reasons = [];
	try {
		if (signal?.aborted) return { status: 'skipped', context: null, scenarios: [], dropped: [], path: null, reasons: ['aborted before generation'] };
		if (!inspection || !Array.isArray(inspection.elements) || !inspection.elements.length) {
			return { status: 'skipped', context: null, scenarios: [], dropped: [], path: null, reasons: ['no inspection element records to generate from'] };
		}

		const context = buildDomGenerationContext({ inspection, a11ySummary, layoutSummary, url });
		if (!context.elements.length) {
			return { status: 'skipped', context, scenarios: [], dropped: [], path: null, reasons: ['no interactive elements in the inspection'] };
		}

		// LLM path first; fallback on any unavailability.
		const effectiveSettings = settings ?? qaModelSettings();
		let drafts = [];
		let path = 'llm';
		let llmReason = null;
		if (effectiveSettings.reasoner.enabled && effectiveSettings.reasoner.apiKey) {
			const result = await generateDraftsWithLlm({ context, maxScenarios, settings: effectiveSettings, fetchImpl, signal });
			drafts = result.drafts;
			llmReason = result.reason;
			if (!drafts.length) path = 'fallback';
		} else {
			path = 'fallback';
			llmReason = 'reasoner-unavailable';
		}
		if (llmReason && path === 'fallback') reasons.push(`model path unavailable (${llmReason}); deterministic archetype fallback used`);

		if (path === 'fallback') drafts = buildFallbackScenarios(context, maxScenarios);
		if (signal?.aborted) return { status: 'skipped', context, scenarios: [], dropped: [], path, reasons: [...reasons, 'aborted during generation'] };

		// Normalize + verify every scenario against the inspection records.
		const runId = inspection?.runId ?? null;
		const normalized = [];
		let rejected = 0;
		for (const draft of drafts.slice(0, maxScenarios)) {
			const scenario = normalizeScenario(draft, { context, seq: normalized.length + rejected + 1, runId });
			if (scenario) normalized.push(scenario);
			else rejected++;
		}
		if (rejected) reasons.push(`${rejected} draft scenario(s) rejected (unknown element, missing title or steps)`);

		// Dedup within batch + against existing test cases.
		const { scenarios, dropped } = dedupScenarios(normalized, { existingCases });
		if (dropped.length) reasons.push(`${dropped.length} duplicate scenario(s) dropped`);

		let status = 'completed';
		if (!scenarios.length) {
			status = rejected || dropped.length ? 'partially completed' : 'completed';
			if (!scenarios.length && !rejected && !dropped.length) status = 'completed';
			reasons.push('no scenarios survived validation');
		} else if (path === 'fallback' || rejected || dropped.length) {
			status = 'partially completed';
		}

		return {
			status,
			version: SCENARIO_GENERATION_VERSION,
			context: { ...context, elements: undefined, elementCount: context.elements.length },
			scenarios,
			dropped,
			path,
			reasons,
			summary: {
				generated: scenarios.length,
				byCategory: countBy(scenarios, 'category'),
				byExpectationSource: countBy(scenarios, 'expectationSource'),
				byPriority: countBy(scenarios, 'priority'),
				rejected,
				dropped: dropped.length,
			},
			completedAt: new Date().toISOString(),
		};
	} catch (error) {
		return {
			status: 'failed',
			version: SCENARIO_GENERATION_VERSION,
			scenarios: [],
			dropped: [],
			path: null,
			reasons: [String(error?.message ?? error).slice(0, 300)],
			summary: { generated: 0, rejected: 0, dropped: 0 },
			completedAt: new Date().toISOString(),
		};
	}
}

function countBy(items, key) {
	const out = {};
	for (const item of items) out[item[key]] = (out[item[key]] ?? 0) + 1;
	return out;
}
