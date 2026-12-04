/**
 * Functional test orchestration engine (Phase 7.5).
 *
 * runFunctionalTests: identify → generate → execute → validate → report.
 * Reuses the Phase 3 inspection for identification, the 7.2 actor for
 * execution, 7.3 oracles/validation, 7.4 evidence/findings. Sequential per
 * page (no conflicting interactions), reuses the given browser page (never
 * launches its own), records durations, and never throws into the caller's
 * run loop — a functional-engine failure is reported, not propagated.
 */
import { runDomInspection } from '../dom/engine.js';
import { buildInteractiveInventory } from './inventory.js';
import { generateScenarios } from './scenarios.js';
import { createActor, DESTRUCTIVE } from './actions.js';
import { submissionAuthorized } from './forms.js';
import { withSync } from './sync.js';
import { revalidateElement } from './revalidation.js';
import { validateStep, summarizeSteps } from './validation.js';
import { aggregateScenarioStatus } from './status.js';
import { collectEvidence } from './evidence.js';
import { buildDefectReport, consolidateDefects, observationFrom } from './findings.js';
import { FUNCTIONAL_VERSION } from './status.js';

export const DEFAULT_FUNCTIONAL_OPTIONS = Object.freeze({
	maxScenarios: 200,
	stepTimeoutMs: 5000,
	quietMs: 300,
});

/**
 * runFunctionalTests({ session, runStore, page, url, bridge, env, testCases,
 * authorization, artifactStore, signal, options })
 *
 * Returns an execution report; never throws (errors land in the report).
 */
export async function runFunctionalTests({ session, runStore, page, url, bridge, env = process.env, testCases = [], authorization = {}, artifactStore = null, signal = null, options = {} } = {}) {
	const opts = { ...DEFAULT_FUNCTIONAL_OPTIONS, ...options };
	const report = {
		functionalVersion: FUNCTIONAL_VERSION,
		projectId: session?.projectId ?? null,
		runId: session?.id ?? null,
		pageUrl: url ?? page?.url?.() ?? null,
		startedAt: new Date().toISOString(),
		status: 'failed',
		steps: [],
		findings: [],
		observations: [],
		summary: null,
		inspectionId: null,
		error: null,
	};

	try {
		// 1. Identify — reuse the Phase 3 inspection engine (injectable for tests).
		const inspection = options.inspection ?? await runDomInspection({ session, runStore, bridge, page, url, env, signal });
		report.inspectionId = inspection?.inspectionId ?? null;
		// Honest propagation: an inspection that failed means no functional
		// verdict can be produced — the cause is surfaced, never swallowed.
		const inspectionFailure = inspection?.criticalFailure ?? null;
		if (inspectionFailure || inspection?.status?.inspectionStatus === 'failed') {
			const reason = inspectionFailure ?? (inspection?.status?.reasons ?? []).join('; ').slice(0, 300);
			report.error = `DOM inspection failed: ${reason || 'unknown cause'}`;
			report.status = 'failed';
			report.summary = { ...summarizeSteps([]), findings: 0, observations: 0, verifiedDefects: 0, syncFailures: 0 };
			return report;
		}
		const { inventory, excluded } = buildInteractiveInventory(inspection);
		report.inventory = { total: inventory.length, excluded: excluded.length, actionable: inventory.filter(e => e.cssSelector || e.xpathSelector).length };

		// 2. Generate scenarios.
		const scenarios = generateScenarios(inventory, { testCases }).slice(0, opts.maxScenarios);

		// 3. Execute + validate per scenario.
		const actor = createActor({ browser: bridge ?? { interact: async w => w(), settle: async () => {} }, page, session, timeouts: { click: opts.stepTimeoutMs, fill: opts.stepTimeoutMs, select: opts.stepTimeoutMs } });
		const context = { actor, page, bridge, session, artifactStore, authorization, report, opts };
		const completed = new Map();
		const hidden = scenarios.filter(s => s.visibilityState !== 'visible');
		const visible = scenarios.filter(s => s.visibilityState === 'visible');
		const elements = new Map((inspection.elements ?? []).map(el => [el.elementId, el]));
		const regionIds = new Set(visible.filter(s => s.expected?.kind === 'disclosure').map(s => s.expected.target));
		const regionChildren = new Map();
		for (const child of hidden) {
			if (!['focus', 'click'].includes(child.interactionType)) continue;
			let ancestor = elements.get(child.elementId);
			while (ancestor?.parentElementId) {
				ancestor = elements.get(ancestor.parentElementId);
				const id = ancestor?.attributes?.id;
				if (!regionIds.has(id)) continue;
				if (!regionChildren.has(id)) regionChildren.set(id, []);
				regionChildren.get(id).push(child);
			}
		}
		async function visitRegion(targetId) {
			// Test focus before a link or dismissal can change the region.
			for (const verb of ['focus', 'click']) {
				for (const child of regionChildren.get(targetId) ?? []) {
					if (signal?.aborted) return;
					if (child.interactionType !== verb || completed.has(child.scenarioId)) continue;
					const live = await regionChildScenario(page, targetId, child);
					if (live) completed.set(child.scenarioId, await executeScenario({ ...context, scenario: live }));
				}
			}
		}
		for (const scenario of [...visible, ...hidden]) {
			if (signal?.aborted) { report.aborted = true; break; }
			if (!completed.has(scenario.scenarioId)) completed.set(scenario.scenarioId, await executeScenario({ ...context, scenario, visitRegion }));
		}
		report.steps = scenarios.map(s => completed.get(s.scenarioId)).filter(Boolean);

		// 4. Findings for verified defects (7.4, through the QA candidate shape).
		const candidateReports = [];
		for (let i = 0; i < report.steps.length; i++) {
			const step = report.steps[i];
			const scenario = scenarios.find(s => s.scenarioId === step.testStepId);
			if (step.status !== 'failed') { const observation = observationFrom(step, scenario, step.evidenceRecord); if (observation) report.observations.push(observation); continue; }
			const defectReport = buildDefectReport(step, scenario, { record: step.evidenceRecord });
			if (defectReport) candidateReports.push(defectReport);
		}
		report.findings = consolidateDefects(candidateReports);

		// 5. Report + summary (counts must match records exactly).
		report.summary = { ...summarizeSteps(report.steps), findings: report.findings.length, observations: report.observations.length };
		const { scenarioStatus } = aggregateScenarioStatus(report.steps.map(s => s.status));
		report.status = scenarioStatus;
	} catch (error) {
		report.error = String(error?.message ?? error).slice(0, 300);
		report.status = 'failed';
		if (!report.summary) report.summary = summarizeSteps(report.steps);
	}
	report.completedAt = new Date().toISOString();
	return report;
}

/** Executes one scenario: verb → oracles → verdict → evidence on failure. */
async function executeScenario({ scenario, actor, page, bridge, session, artifactStore, authorization, report, opts, visitRegion }) {
	const startedAt = Date.now();
	const element = scenarioToElement(scenario);

	// Pre-verb actionability: elements the Phase 3 inspection reported as
	// not fully visible (hidden, or partially visible — e.g. inside a closed
	// dropdown) are never clicked into a multi-second timeout. The honest
	// verdict is skipped-with-reason: hidden-state findings belong to the
	// Phase 3 diagnostics, not a fabricated functional verdict.
	const notVisible = scenario.visibilityState !== 'visible';
	if (notVisible && ['click', 'type', 'type-invalid', 'select', 'check-uncheck', 'radio-group', 'focus', 'hover'].includes(scenario.interactionType)) {
		return {
			testCaseId: scenario.testCaseId ?? null,
			testStepId: scenario.scenarioId,
			elementId: scenario.elementId,
			selector: scenario.cssSelector,
			interactionType: scenario.interactionType,
			pageUrl: scenario.pageUrl,
			expected: scenario.expected ?? null,
			expectedSource: scenario.expectedSource ?? 'observation',
			actual: `element is not fully visible (${scenario.visibilityState}); interaction not attempted`,
			status: 'skipped',
			durationMs: Date.now() - startedAt,
			evidence: [],
			errorDetails: `not-visible element (${scenario.visibilityState}): interaction skipped (actionability pre-check)`,
			timestamp: new Date().toISOString(),
			observation: { dispatched: false, observableChanged: false, changedChannels: [], channels: {} },
		};
	}

	let execution;
	try {
		execution = await withSync(() => runVerb(scenario, actor, element, { authorization, visitRegion }), {
			revalidate: () => revalidateElement(page, element),
			noRetry: isNoRetry(scenario),
		});
	} catch (error) {
		execution = { dispatched: false, verb: scenario.interactionType, elementId: scenario.elementId, label: scenario.accessibleName, before: null, after: null, refused: null, error: String(error?.message ?? error).slice(0, 200), syncFailure: 'unknown', detail: {} };
	}
	execution.startedAt = startedAt;
	execution.endedAt = Date.now();

	// Oracles: observe what changed (per channels the evidence carries).
	const channels = channelsFor(scenario, execution, page);
	execution.channels = channels;
	const verdict = validateStep(scenario, execution);

	// Evidence only on failures / unexpected results.
	let evidenceRecord = null;
	if (verdict.status === 'failed') {
		const evidence = await collectEvidence({ scenario, execution, verdict, page, bridge, session, artifactStore });
		evidenceRecord = evidence?.record ?? null;
	}
	return { ...verdict, selector: scenario.cssSelector, evidenceRecord, durationMs: execution.endedAt - startedAt };
}

// Use live containment and visibility. Only exercise focus, local anchor
// destinations and dismiss controls that can be verified without writes.
async function regionChildScenario(page, targetId, scenario) {
	if (!scenario.cssSelector || (scenario.frameId && scenario.frameId !== 'main')) return null;
	const locator = page.locator(scenario.cssSelector);
	if (await locator.count() !== 1 || !await locator.isVisible()) return null;
	const expected = await locator.evaluate((el, { targetId, verb }) => {
		const region = el.ownerDocument.getElementById(targetId);
		if (!region?.contains(el) || el.matches(':disabled') || el.closest('[inert],[hidden],[aria-hidden="true"]')) return null;
		if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
		if (verb === 'focus') return { kind: 'state', state: 'focusable' };
		if (el.matches('a[href^="#"]:not([download])') && (!el.target || el.target === '_self')) {
			const link = new URL(el.href);
			const here = new URL(location.href);
			if (link.origin === here.origin && link.pathname === here.pathname && link.search === here.search &&
				el.ownerDocument.getElementById(decodeURIComponent(link.hash.slice(1)))) return { kind: 'fragment', hash: link.hash };
		}
		if (region.matches('dialog[open], [role="dialog"]') && el.matches('button') && !el.form &&
			/^(close|dismiss|cancel)( dialog)?$/i.test((el.getAttribute('aria-label') || el.textContent).trim())) return { kind: 'dismiss-dialog', target: targetId };
		return null;
	}, { targetId, verb: scenario.interactionType }).catch(() => null);
	if (!expected) return null;
	return scenario.expectedSource === 'test-case' ? { ...scenario, visibilityState: 'visible' }
		: { ...scenario, visibilityState: 'visible', expected, expectedSource: 'dom-derived' };
}

function scenarioToElement(scenario) {
	return {
		elementId: scenario.elementId,
		elementType: scenario.elementType,
		accessibleName: scenario.accessibleName,
		cssSelector: scenario.cssSelector,
		xpathSelector: scenario.xpathSelector,
		frameId: scenario.frameId ?? 'main',
		attributes: {},
		inputType: scenario.inputType ?? (scenario.elementType === 'password-input' ? 'password' : 'text'),
		enabled: scenario.enabled !== false,
		readonly: Boolean(scenario.readonly),
	};
}

function isNoRetry(scenario) {
	return scenario.interactionType === 'click' && /submit/i.test(String(scenario.accessibleName ?? scenario.title ?? ''));
}

async function runVerb(scenario, actor, element, { authorization, visitRegion }) {
	switch (scenario.interactionType) {
		case 'click':
			if (scenario.expected?.kind === 'label-focus') {
				const locator = actor.locatorFor(element);
				const focusState = () => locator.evaluate(label => {
					const field = label.control;
					if (!field || field.matches(':disabled')) return null;
					if (field.tagName !== 'TEXTAREA' && !(field.tagName === 'INPUT' && ['text', 'email', 'url', 'search', 'tel', 'password'].includes(field.type))) return null;
					return field === field.ownerDocument.activeElement;
				}, undefined, { timeout: 1500 });
				const before = await focusState();
				if (before === null) return { dispatched: false, error: 'Label has no enabled text field for this focus check.' };
				const result = await actor.click(element);
				if (result.dispatched) result.labelFocus = { before, after: await focusState() };
				return result;
			}
			if (element.elementType === 'button' || scenario.tagName === 'label') {
				const isSubmit = await actor.locatorFor(element).evaluate(el => {
					const control = el.tagName === 'LABEL' ? el.control : el;
					return Boolean(control?.form && ['submit', 'image'].includes(control.type));
				}, undefined, { timeout: 1500 });
				if (isSubmit) {
					if (!submissionAuthorized(authorization)) {
						return { dispatched: false, refused: 'This button submits a form. The run needs write authorization to activate it.' };
					}
					return actor.click(element, { submit: true });
				}
			}
			if (scenario.expected?.kind === 'dismiss-dialog') {
				const region = await actor.locatorFor(element).evaluateHandle((el, id) => el.ownerDocument.getElementById(id), scenario.expected.target);
				const isOpen = () => region.evaluate(el => {
					const current = el.ownerDocument.getElementById(el.id);
					return Boolean(current?.getClientRects().length && getComputedStyle(current).visibility !== 'hidden');
				}).catch(() => null);
				try {
					const before = await isOpen();
					const result = await actor.click(element);
					if (result.dispatched) result.dialog = { before, after: await isOpen() };
					return result;
				} finally { await region.dispose(); }
			}
			if (scenario.expected?.kind === 'disclosure') {
				const locator = actor.locatorFor(element);
				const read = () => locator.evaluate((el, targetId) => {
					const target = el.ownerDocument.getElementById(targetId);
					if (!target || el.getAttribute('aria-controls') !== targetId) return null;
					const rect = target.getBoundingClientRect();
					const style = getComputedStyle(target);
					return {
						visible: rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && Number(style.opacity) > 0,
						expanded: el.getAttribute('aria-expanded'),
						modal: target.matches('dialog[open], [role="dialog"][aria-modal="true"]')
					};
				}, scenario.expected.target, { timeout: 1500 }).catch(() => null);
				const before = await read();
				const result = await actor.click(element);
				if (result.dispatched) {
					const after = await read();
					result.disclosure = { before, after };
					if (before?.visible === false && after?.visible && (after.modal || after.expanded === 'true')) {
						// Restore the UI this step opened before testing the next
						// control. A modal makes background controls inert by design.
						try {
							await visitRegion?.(scenario.expected.target);
						} finally {
							if ((await read())?.visible) {
								if (after.modal) {
									await actor.escape();
									await actor.settle();
								} else await actor.click(element);
							}
							result.disclosure.restored = (await read())?.visible === false;
						}
					}
				}
				return result;
			}
			return actor.click(element, { submit: /submit/i.test(String(element.accessibleName ?? '')) });
		case 'type':
		case 'type-invalid': {
			const { validValueFor, invalidValueFor } = await import('./testdata.js');
			const value = scenario.interactionType === 'type-invalid'
				? invalidValueFor({ inputType: element.inputType, attributes: element.attributes })
				: validValueFor({ inputType: element.inputType, attributes: element.attributes });
			return actor.fill(element, value);
		}
		case 'select': {
			const value = await import('./testdata.js').then(m => m.validValueFor({ inputType: 'text', attributes: {} }));
			return actor.select(element, value);
		}
		case 'check-uncheck':
			return actor.check(element);
		case 'radio-group':
			return actor.click(element);
		case 'focus':
			return actor.focus(element);
		case 'enable-disable':
			// State observation, not a mutation: report current state.
			return { dispatched: true, verb: 'enable-disable', elementId: element.elementId, elementState: { enabled: await actor.locatorFor(element).isEnabled({ timeout: 1500 }) } };
		case 'readonly-disabled': {
			const elementState = await actor.locatorFor(element).evaluate(el => ({
				enabled: !el.matches(':disabled'), readonly: el.readOnly,
			}), undefined, { timeout: 1500 });
			return { dispatched: true, verb: 'readonly-disabled', elementState };
		}
		case 'validation': {
			const requiredFields = await actor.locatorFor(element).evaluate(form => {
				const candidates = Array.from(form.elements).filter(field =>
					field.required && field.willValidate && field.value === '' &&
					field.matches('textarea, select, input:not([type="radio"]):not([type="checkbox"])'));
				return {
					empty: candidates.length,
					withMessage: candidates.filter(field => field.validity.valueMissing && Boolean(field.validationMessage)).length,
				};
			}, undefined, { timeout: 1500 });
			return { dispatched: true, verb: 'validation', requiredFields };
		}
		default:
			return { dispatched: false, verb: scenario.interactionType, elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: `No execution verb for interaction "${scenario.interactionType}".`, syncFailure: null, detail: {} };
	}
}

function channelsFor(scenario, execution, page) {
	// Channels are filled from the execution's own before/after page
	// snapshots (the actor records them per verb).
	const channels = {};
	if (execution?.before?.url !== undefined && execution?.after?.url !== undefined && execution.before.url !== execution.after.url) {
		channels.navigation = { changed: true, kind: 'same-origin', from: execution.before.url, to: execution.after.url };
	} else {
		channels.navigation = { changed: false, kind: 'none', from: execution?.before?.url ?? null, to: execution?.after?.url ?? null };
	}
	if (execution?.before?.activeElement !== execution?.after?.activeElement) {
		channels.focus = { changed: true, direction: 'moved', moved: true };
	} else {
		channels.focus = { changed: false, direction: 'none', moved: false };
	}
	return channels;
}
