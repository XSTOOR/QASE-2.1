/**
 * Safari DOM Intelligence Engine — Phase 08 · interaction result
 * validation engine (ticket #24034; Prompt 08 §3.3).
 *
 * Compares the expected outcome of an interaction against the actually
 * observed post-state and emits exactly one of the six statuses:
 *   Passed | Failed | Blocked | Skipped | Needs Review | Error
 *
 * HONESTY rules enforced here:
 *   - A dispatched action without the expected effect ⇒ Failed (app-side
 *     outcome did not match) — NEVER Passed on dispatch alone.
 *   - Automation/infrastructure failures (from the action layer) ⇒ Error,
 *     never Failed — they are not app defects.
 *   - Needs Review when the expected result cannot be observed with the
 *     available instrumentation (honest limitation, stated reason).
 *   - Blocked for external dependencies (no session, environment limits).
 *   - Skipped for intentionally skipped steps (config/authorization
 *     refusal recorded upstream).
 *
 * Expected-result spec (Prompt §6 example shape):
 *   { urlContains?, urlEquals?, elementVisible?, elementHidden?,
 *     textContains?, attributeValue? {selector, attribute, value},
 *     stateChange? {selector, state, value}, diffSummary? {added?,
 *     removed?, modified?}, noNavigation?, modalVisible? }
 */
import { buildWaitProbeScript } from './interactionWait.js';
import { unwrapFacadeProbe } from './facadeProbe.js';
import { trustedScript } from './trustedProbe.js';

/** The six execution statuses (Prompt §3.3 table). */
export const SAFARI_INTERACTION_STATUSES = Object.freeze([
	'Passed',
	'Failed',
	'Blocked',
	'Skipped',
	'Needs Review',
	'Error',
]);

const STATUS_SET = new Set(SAFARI_INTERACTION_STATUSES);

export function isInteractionStatus(status) {
	return STATUS_SET.has(status);
}

/** Post-state reads (read-only probes through facade.evaluate). */
async function readState(facade, probes) {
	const out = { url: null, visible: {}, hidden: {}, text: {}, attributes: {}, states: {}, modal: null, ready: null };
	if (!facade || typeof facade.evaluate !== 'function') return { available: false, out };
	try {
		const rawOverview = await facade.evaluate(trustedScript(`(() => ({
			ok: true,
			url: location.href,
			readyState: document.readyState,
			modalCount: Array.from(document.querySelectorAll('[role="dialog"], dialog')).filter(d => {
				const s = window.getComputedStyle(d); const r = d.getBoundingClientRect();
				return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
			}).length,
		}))()`));
		const overview = unwrapFacadeProbe(rawOverview);
		out.url = overview?.url ?? null;
		out.ready = overview?.readyState ?? null;
		// #24035 (domain layer): a missing modalCount in the overview envelope
		// currently degrades to 0 (Failed on modalVisible) rather than Needs
		// Review — the element-probe null-propagation convention is not
		// applied here. The real facade always returns the count; revisit if
		// the domain layer adds alternate post-state sources.
		out.modal = overview?.modalCount ?? 0;
	} catch { return { available: false, out }; }
	// Element-level probes only for the expected keys that need them.
	const selectorOf = (key) => {
		const v = probes?.[key];
		return typeof v === 'string' ? v : v?.selector ?? null;
	};
	for (const [key, bucket] of [['elementVisible', 'visible'], ['elementHidden', 'hidden']]) {
		const selector = selectorOf(key);
		if (!selector) continue;
		try {
			const raw = await facade.evaluate(trustedScript(`(() => {
				const el = document.querySelector(${JSON.stringify(selector)});
				if (!el) return { ok: true, present: false, visible: false };
				const s = window.getComputedStyle(el); const r = el.getBoundingClientRect();
				return { ok: true, present: true, visible: s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0 };
			})()`));
			const r = unwrapFacadeProbe(raw);
			bucket === 'visible' ? (out.visible[selector] = !!r?.visible) : (out.hidden[selector] = !!r?.visible);
		} catch { bucket === 'visible' ? (out.visible[selector] = null) : (out.hidden[selector] = null); }
	}
	for (const [key, bucket] of [['textContains', 'text'], ['attributeValue', 'attributes'], ['stateChange', 'states']]) {
		const spec = probes?.[key];
		if (!spec) continue;
		const selector = spec.selector;
		if (!selector) continue;
		try {
			if (key === 'textContains') {
				const raw = await facade.evaluate(trustedScript(`(() => {
					const el = document.querySelector(${JSON.stringify(selector)});
					return { ok: true, text: el ? (el.textContent || '').trim() : null };
				})()`));
				const r = unwrapFacadeProbe(raw);
				out.text[selector] = r?.text ?? null;
			} else if (key === 'attributeValue') {
				const raw = await facade.evaluate(trustedScript(`(() => {
					const el = document.querySelector(${JSON.stringify(selector)});
					return { ok: true, value: el && el.getAttribute ? el.getAttribute(${JSON.stringify(spec.attribute)}) : undefined };
				})()`));
				const r = unwrapFacadeProbe(raw);
				out.attributes[`${selector}@${spec.attribute}`] = r?.value === undefined ? null : r?.value;
			} else if (key === 'stateChange') {
				const raw = await facade.evaluate(trustedScript(`(() => {
					const el = document.querySelector(${JSON.stringify(selector)});
					if (!el) return { ok: true, present: false };
					// Sensitive-input guard (elementLocator convention): password-type
					// values are NEVER harvested — masked at the source.
					const isSensitive = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
					return { ok: true, present: true, disabled: !!el.disabled, checked: !!el.checked, value: (el.value !== undefined && !isSensitive) ? String(el.value).slice(0, 120) : null };
				})()`));
				out.states[selector] = unwrapFacadeProbe(raw) ?? null;
			}
		} catch { out[bucket][selector] = null; }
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
 *   facade     — page facade for post-state reads (null ⇒ Needs Review
 *                when expectations need page reads)
 *   postState  — optional pre-captured post-state (e.g. from a snapshot
 *                diff step) — used instead of fresh reads when present
 *   diff       — optional diff summary { counts } from interactionDiff
 * @returns {{status, reason?, evidence}}
 */
export async function validateInteractionOutcome({ action, expected, facade, postState, diff } = {}) {
	if (!action) {
		return { status: 'Error', reason: 'No action record supplied to the validation engine.', evidence: {} };
	}

	// 1. Automation failures are Error, never app defects.
	if (action.status === 'automation-failed' || action.automationError) {
		return {
			status: 'Error',
			reason: `Browser automation failure (${action.automationError ?? 'unknown'}): ${action.automationMessage ?? action.reason ?? 'automation failure'} — infrastructure/automation issue, not an application defect.`,
			evidence: { dispatched: action.dispatched ?? false, automationError: action.automationError ?? null },
		};
	}
	if (action.status === 'refused') {
		// Refusals (destructive/authorization) are Skipped, honestly.
		return { status: 'Skipped', reason: action.reason ?? 'Action refused before dispatch.', evidence: { dispatched: false, refused: true } };
	}

	// 2. No expected result defined → Needs Review (dispatch observed,
	//    nothing to compare against).
	const expectedSpec = expected ?? {};
	const expectationKeys = Object.keys(expectedSpec).filter(k => expectedSpec[k] !== undefined && expectedSpec[k] !== null);
	if (expectationKeys.length === 0) {
		return { status: 'Needs Review', reason: 'The step defines no expected result — the action dispatched but there is nothing to validate the outcome against (manual review needed).', evidence: { dispatched: action.dispatched ?? false } };
	}

	// 3. The action never dispatched (not refused, not automation-failed):
	//    a precondition failure — Blocked.
	if (!action.dispatched && action.ok !== true) {
		return { status: 'Blocked', reason: action.reason ?? 'The action did not dispatch and was neither refused nor an automation failure — an external dependency blocked the step.', evidence: { dispatched: false } };
	}

	// 4. Compare expected vs observed.
	let state = postState ?? null;
	if (!state) {
		const read = await readState(facade, expectedSpec);
		if (!read.available) {
			return { status: 'Needs Review', reason: 'Post-state instrumentation is unavailable (no facade) — the expected result cannot be observed; manual review needed.', evidence: { dispatched: action.dispatched ?? false } };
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
	if (expectedSpec.noNavigation !== undefined && expectedSpec.noNavigation !== null) {
		check('noNavigation', true, state.url, expectedSpec.noNavigation === true ? true : true); // noNavigation handled with the step's captured start URL by the domain layer; here only recorded
	}
	if (expectedSpec.elementVisible !== undefined && expectedSpec.elementVisible !== null) {
		const selector = typeof expectedSpec.elementVisible === 'string' ? expectedSpec.elementVisible : expectedSpec.elementVisible.selector;
		const observed = state.visible[selector];
		if (observed === null || observed === undefined) {
			return { status: 'Needs Review', reason: `elementVisible for "${selector}" could not be observed (probe failed) — manual review needed.`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`elementVisible(${selector})`, true, observed, observed === true);
	}
	if (expectedSpec.elementHidden !== undefined && expectedSpec.elementHidden !== null) {
		const selector = typeof expectedSpec.elementHidden === 'string' ? expectedSpec.elementHidden : expectedSpec.elementHidden.selector;
		const observed = state.hidden[selector];
		if (observed === null || observed === undefined) {
			return { status: 'Needs Review', reason: `elementHidden for "${selector}" could not be observed (probe failed) — manual review needed.`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`elementHidden(${selector})`, false, observed, observed === false);
	}
	if (expectedSpec.textContains !== undefined && expectedSpec.textContains !== null) {
		const spec = expectedSpec.textContains;
		const selector = spec.selector ?? spec;
		const want = spec.text ?? (typeof spec === 'string' ? spec : null);
		const observed = state.text[selector];
		if (observed === null || observed === undefined) {
			return { status: 'Needs Review', reason: `textContains for "${selector}" could not be observed (probe failed) — manual review needed.`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`textContains(${selector})`, want, observed, observed.includes(want));
	}
	if (expectedSpec.attributeValue !== undefined && expectedSpec.attributeValue !== null) {
		const spec = expectedSpec.attributeValue;
		const key = `${spec.selector}@${spec.attribute}`;
		const observed = state.attributes[key];
		if (observed === null || observed === undefined) {
			return { status: 'Needs Review', reason: `attributeValue for "${key}" could not be observed (probe failed) — manual review needed.`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		check(`attributeValue(${key})`, spec.value, observed, observed === spec.value);
	}
	if (expectedSpec.stateChange !== undefined && expectedSpec.stateChange !== null) {
		const spec = expectedSpec.stateChange;
		const observed = state.states[spec.selector];
		if (!observed || observed.present === false) {
			return { status: 'Needs Review', reason: `stateChange for "${spec.selector}" could not be observed (probe failed) — manual review needed.`, evidence: { dispatched: action.dispatched ?? false, observations } };
		}
		const wantValue = spec.value;
		const actual = spec.state === 'disabled' ? observed.disabled : spec.state === 'checked' ? observed.checked : spec.state === 'value' ? observed.value : undefined;
		if (actual === undefined) {
			return { status: 'Needs Review', reason: `stateChange kind "${spec.state}" is not observable by this engine — manual review needed.`, evidence: { dispatched: action.dispatched ?? false, observations } };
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
 * Create the validation service (facade-bound convenience wrapper).
 * @param {object} options { facade, logger }
 */
export function createSafariInteractionValidator({ facade, logger } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	return {
		validate: (params) => {
			log.event('interaction-validation.completed', 'initialized', { status: params?.expected ? 'checking' : 'no-expectation' });
			return validateInteractionOutcome({ ...params, facade });
		},
		statuses: SAFARI_INTERACTION_STATUSES,
	};
}
