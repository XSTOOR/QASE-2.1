/**
 * Edge DOM Phase 08 · interaction result validation engine (ticket #24491).
 *
 * Compares the expected outcome of an interaction against the actually
 * observed post-state (read from the live Edge page via read-only
 * page.evaluate probes) and emits exactly one of the six statuses:
 *   Passed | Failed | Blocked | Skipped | Inconclusive | Not Supported
 *
 * HONESTY rules (Phase 08 request — "never Passed merely because an
 * action was dispatched"):
 *   - A dispatched action without the expected effect ⇒ Failed (app-side
 *     outcome did not match).
 *   - Automation/infrastructure failures (from the action layer) ⇒ Error
 *     family — mapped to 'Not Supported'/'Blocked' by category, never
 *     Failed as an app defect. (Edge vocabulary: 'Not Supported' covers
 *     capability gaps; automation failures surface with
 *     automationError set and status 'Inconclusive' so a human decides.)
 *   - Inconclusive when the expected result cannot be observed with the
 *     available instrumentation (honest limitation, stated reason).
 *   - Blocked for external dependencies (no page, session closed).
 *   - Skipped for intentionally skipped steps (authorization refusal
 *     recorded upstream).
 *
 * Expected-result spec (same shape as the Safari validation engine):
 *   { urlContains?, urlEquals?, elementVisible?, elementHidden?,
 *     textContains? {selector, text}, attributeValue? {selector,
 *     attribute, value}, stateChange? {selector, state, value},
 *     diffSummary? {added?, removed?, modified?}, noNavigation?,
 *     modalVisible? }
 */
import { EDGE_INTERACTION_STATUSES, isEdgeInteractionStatus } from './interactionVocabulary.js';

export const EDGE_INTERACTION_VALIDATION_VERSION = '1.0.0';

/** Post-state reads (read-only probes through page.evaluate). */
async function readState(page, probes) {
	const out = { url: null, visible: {}, hidden: {}, text: {}, attributes: {}, states: {}, modal: null, ready: null };
	if (!page || typeof page.evaluate !== 'function' || page.isClosed?.()) {
		return { available: false, out };
	}
	try {
		const overview = await page.evaluate(() => {
			const modals = Array.from(document.querySelectorAll('[role="dialog"], dialog')).filter(d => {
				const s = window.getComputedStyle(d);
				const r = d.getBoundingClientRect();
				return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
			});
			return { ok: true, url: location.href, readyState: document.readyState, modalCount: modals.length };
		});
		out.url = overview?.url ?? null;
		out.ready = overview?.readyState ?? null;
		out.modal = overview?.modalCount ?? 0;
	} catch {
		return { available: false, out };
	}
	const selectorOf = (key) => {
		const value = probes?.[key];
		return typeof value === 'string' ? value : value?.selector ?? null;
	};
	for (const [key, bucket] of [['elementVisible', 'visible'], ['elementHidden', 'hidden']]) {
		const selector = selectorOf(key);
		if (!selector) continue;
		try {
			const record = await page.evaluate(sel => {
				const el = document.querySelector(sel);
				if (!el) return { ok: true, present: false, visible: false };
				const s = window.getComputedStyle(el);
				const r = el.getBoundingClientRect();
				return { ok: true, present: true, visible: s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0 };
			}, selector);
			bucket === 'visible' ? (out.visible[selector] = !!record?.visible) : (out.hidden[selector] = !!record?.visible);
		} catch {
			bucket === 'visible' ? (out.visible[selector] = null) : (out.hidden[selector] = null);
		}
	}
	for (const key of ['textContains', 'attributeValue', 'stateChange']) {
		const spec = probes?.[key];
		if (!spec) continue;
		const selector = spec.selector;
		if (!selector) continue;
		try {
			if (key === 'textContains') {
				const record = await page.evaluate(sel => {
					const el = document.querySelector(sel);
					return { ok: true, text: el ? (el.textContent || '').trim() : null };
				}, selector);
				out.text[selector] = record?.text ?? null;
			} else if (key === 'attributeValue') {
				const record = await page.evaluate(({ sel, attribute }) => {
					const el = document.querySelector(sel);
					return { ok: true, value: el && el.getAttribute ? el.getAttribute(attribute) : undefined };
				}, { sel: selector, attribute: spec.attribute });
				out.attributes[`${selector}@${spec.attribute}`] = record?.value === undefined ? null : record?.value;
			} else if (key === 'stateChange') {
				const record = await page.evaluate(sel => {
					const el = document.querySelector(sel);
					if (!el) return { ok: true, present: false };
					// Sensitive-input guard: password-type values are NEVER
					// harvested — masked at the source.
					const isSensitive = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
					return { ok: true, present: true, disabled: !!el.disabled, checked: !!el.checked, value: el.value !== undefined && !isSensitive ? String(el.value).slice(0, 120) : null };
				}, selector);
				out.states[selector] = record ?? null;
			}
		} catch {
			if (key === 'textContains') out.text[selector] = null;
			else if (key === 'attributeValue') out.attributes[`${selector}@${spec.attribute}`] = null;
			else out.states[selector] = null;
		}
	}
	return { available: true, out };
}

/**
 * Validate one interaction step's outcome.
 *
 * @param {object} params
 *   action     — the action layer's result record ({ ok, status,
 *                dispatched, automationError?, reason? } — required)
 *   expected   — expected-result spec (see header)
 *   page       — live Playwright page for post-state reads (null ⇒
 *                Inconclusive when expectations need page reads)
 *   postState  — optional pre-captured post-state — used instead of
 *                fresh reads when present
 *   diff       — optional diff summary { counts } from snapshot compare
 * @returns {{status, reason?, evidence}}
 */
export async function validateInteractionOutcome({ action, expected, page, postState, diff } = {}) {
	if (!action) {
		return { status: 'Inconclusive', reason: 'No action record supplied to the validation engine.', evidence: {} };
	}

	// 1. Automation failures are never app defects: Inconclusive with the
	//    automation classification attached, so a human decides.
	if (action.status === 'automation-failed' || action.automationError) {
		return {
			status: 'Inconclusive',
			reason: `Browser automation failure (${action.automationError ?? 'unknown'}): ${action.automationMessage ?? action.reason ?? 'automation failure'} — infrastructure/automation issue, not an application defect.`,
			evidence: { dispatched: action.dispatched ?? false, automationError: action.automationError ?? null },
		};
	}
	// Refusals (destructive/authorization) are Skipped, honestly.
	if (action.status === 'refused') {
		return { status: 'Skipped', reason: action.reason ?? 'Action refused before dispatch.', evidence: { dispatched: false, refused: true } };
	}

	// 2. No expected result defined → Inconclusive (dispatch observed,
	//    nothing to compare against).
	const expectedSpec = expected ?? {};
	const expectationKeys = Object.keys(expectedSpec).filter(k => expectedSpec[k] !== undefined && expectedSpec[k] !== null);
	if (expectationKeys.length === 0) {
		return { status: 'Inconclusive', reason: 'The step defines no expected result — the action dispatched but there is nothing to validate the outcome against.', evidence: { dispatched: action.dispatched ?? false } };
	}

	// 3. The action never dispatched (not refused, not automation-failed):
	//    a precondition failure — Blocked.
	if (!action.dispatched && action.ok !== true) {
		return { status: 'Blocked', reason: action.reason ?? 'The action did not dispatch and was neither refused nor an automation failure — an external dependency blocked the step.', evidence: { dispatched: false } };
	}

	// 4. Compare expected vs observed.
	let state = postState ?? null;
	if (!state) {
		const read = await readState(page, expectedSpec);
		if (!read.available) {
			return { status: 'Blocked', reason: 'Post-state instrumentation is unavailable (no live page) — the expected result cannot be observed.', evidence: { dispatched: action.dispatched ?? false } };
		}
		state = read.out;
	}

	const failures = [];
	const observations = {};

	function check(label, expectedValue, actualValue, met) {
		observations[label] = actualValue;
		if (!met) failures.push(`${label}: expected ${JSON.stringify(expectedValue)}, observed ${JSON.stringify(actualValue)}`);
	}

	if (expectedSpec.urlContains !== undefined && expectedSpec.urlContains !== null) {
		check('urlContains', expectedSpec.urlContains, state.url, !!state.url && String(state.url).includes(expectedSpec.urlContains));
	}
	if (expectedSpec.urlEquals !== undefined && expectedSpec.urlEquals !== null) {
		check('urlEquals', expectedSpec.urlEquals, state.url, state.url === expectedSpec.urlEquals);
	}
	if (expectedSpec.elementVisible !== undefined && expectedSpec.elementVisible !== null) {
		const selector = typeof expectedSpec.elementVisible === 'string' ? expectedSpec.elementVisible : expectedSpec.elementVisible.selector;
		const observed = state.visible[selector];
		if (observed === null || observed === undefined) {
			return { status: 'Inconclusive', reason: `elementVisible for "${selector}" could not be observed (probe failed).`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`elementVisible(${selector})`, true, observed, observed === true);
	}
	if (expectedSpec.elementHidden !== undefined && expectedSpec.elementHidden !== null) {
		const selector = typeof expectedSpec.elementHidden === 'string' ? expectedSpec.elementHidden : expectedSpec.elementHidden.selector;
		const observed = state.hidden[selector];
		if (observed === null || observed === undefined) {
			return { status: 'Inconclusive', reason: `elementHidden for "${selector}" could not be observed (probe failed).`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`elementHidden(${selector})`, false, observed, observed === false);
	}
	if (expectedSpec.textContains !== undefined && expectedSpec.textContains !== null) {
		const spec = expectedSpec.textContains;
		const selector = spec.selector ?? spec;
		const want = spec.text ?? (typeof spec === 'string' ? spec : null);
		const observed = state.text[selector];
		if (observed === null || observed === undefined) {
			return { status: 'Inconclusive', reason: `textContains for "${selector}" could not be observed (probe failed).`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`textContains(${selector})`, want, observed, observed.includes(want));
	}
	if (expectedSpec.attributeValue !== undefined && expectedSpec.attributeValue !== null) {
		const spec = expectedSpec.attributeValue;
		const key = `${spec.selector}@${spec.attribute}`;
		const observed = state.attributes[key];
		if (observed === null || observed === undefined) {
			return { status: 'Inconclusive', reason: `attributeValue for "${key}" could not be observed (probe failed).`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`attributeValue(${key})`, spec.value, observed, observed === spec.value);
	}
	if (expectedSpec.stateChange !== undefined && expectedSpec.stateChange !== null) {
		const spec = expectedSpec.stateChange;
		const observed = state.states[spec.selector];
		if (!observed || observed.present === false) {
			return { status: 'Inconclusive', reason: `stateChange for "${spec.selector}" could not be observed (probe failed).`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		const wantValue = spec.value;
		const actual = spec.state === 'disabled' ? observed.disabled : spec.state === 'checked' ? observed.checked : spec.state === 'value' ? observed.value : undefined;
		if (actual === undefined) {
			return { status: 'Not Supported', reason: `stateChange kind "${spec.state}" is not observable by this engine.`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`stateChange(${spec.selector}.${spec.state})`, wantValue, actual, actual === wantValue);
	}
	if (expectedSpec.modalVisible !== undefined && expectedSpec.modalVisible !== null) {
		check('modalVisible', true, state.modal, state.modal > 0);
	}
	if (expectedSpec.diffSummary !== undefined && expectedSpec.diffSummary !== null && diff) {
		const want = expectedSpec.diffSummary;
		const counts = diff.counts ?? {};
		if (want.added !== undefined) check('diffSummary.added', want.added, counts.added, counts.added === want.added);
		if (want.removed !== undefined) check('diffSummary.removed', want.removed, counts.removed, counts.removed === want.removed);
		if (want.modified !== undefined) check('diffSummary.modified', want.modified, counts.modified, counts.modified === want.modified);
	}
	if (expectedSpec.noNavigation !== undefined && expectedSpec.noNavigation !== null && expectedSpec.noNavigation === true) {
		// Handled with the step's captured start URL by the run service;
		// recorded here for the evidence trail.
		observations.noNavigation = state.url;
	}

	if (failures.length > 0) {
		return {
			status: 'Failed',
			reason: `The action dispatched but the expected outcome was NOT observed: ${failures.join('; ')}.`,
			evidence: { dispatched: true, observations, failures },
		};
	}
	return {
		status: 'Passed',
		reason: 'The dispatched action produced the expected observable outcome.',
		evidence: { dispatched: true, observations },
	};
}

/**
 * Create the validation service (page-bound convenience wrapper).
 * @param {object} options { page, logger }
 */
export function createEdgeInteractionValidator({ page, logger } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	return {
		validate: async (params) => {
			const verdict = await validateInteractionOutcome({ ...params, page });
			log.event('edge-interaction-validation.completed', 'initialized', { status: verdict.status });
			return verdict;
		},
		statuses: EDGE_INTERACTION_STATUSES,
	};
}

export { isEdgeInteractionStatus };
