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
import { resolveInspectionMode } from '../dom/inspectionFlags.js';
import { buildInteractiveInventory } from './inventory.js';
import { generateScenarios, generateNavigationScenarios } from './scenarios.js';
import { captureInteractionModel, diffInteractionSnapshots, stateChannelFromDiff } from './interactionDiff.js';
import { createActor, DESTRUCTIVE } from './actions.js';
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
export { channelsFor };

export async function runFunctionalTests({ session, runStore, page, url, bridge, env = process.env, testCases = [], authorization = {}, artifactStore = null, signal = null, options = {} } = {}) {	const opts = { ...DEFAULT_FUNCTIONAL_OPTIONS, ...options };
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
		// Phase 03 (#22430): an explicit inspection opt-OUT (QASE_*_DOM_INSPECTION=false)
		// degrades honestly — no inspection, no unverifiable verdict — instead of
		// silently inspecting anyway.
		const inspectionMode = resolveInspectionMode(env, session?.mode ?? 'qa');
		if (inspectionMode === 'off') {
			report.error = 'DOM inspection is disabled for this run (QASE_*_DOM_INSPECTION=false); the functional cycle cannot identify elements without it.';
			report.status = 'failed';
			report.summary = { ...summarizeSteps([]), findings: 0, observations: 0, verifiedDefects: 0, syncFailures: 0 };
			return report;
		}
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

		// Phase XB3 (#23155) Gap 10: structured page context for findings.
		try { report.pageTitle = await page.title(); } catch { /* page gone — honest absence */ }

		// 2. Generate scenarios.
		const scenarios = generateScenarios(inventory, { testCases }).slice(0, opts.maxScenarios);
		// Phase 08 B (#22635): page-level navigation scenarios — emitted only
		// when the page genuinely has a history entry to traverse (checked on
		// the live page, not assumed). Emitted with the same max-scenario
		// budget; appended after element scenarios.
		let navigationScenarios = [];
		if (opts.navigationScenarios !== false && page && !page.isClosed?.()) {
			const hasHistory = await page.evaluate(() => window.history?.length > 1).catch(() => false);
			const hasForm = await page.evaluate(() => document.forms?.length > 0).catch(() => false);
			navigationScenarios = generateNavigationScenarios({ hasHistory, hasForm });
		}
		const allScenarios = [...scenarios, ...navigationScenarios].slice(0, opts.maxScenarios + 2);

		// 3. Execute + validate per scenario.
		const actor = createActor({ browser: bridge ?? { interact: async w => w(), settle: async () => {} }, page, session, timeouts: { click: opts.stepTimeoutMs, fill: opts.stepTimeoutMs, select: opts.stepTimeoutMs } });
		for (const scenario of allScenarios) {
			if (signal?.aborted) { report.aborted = true; break; }
			const step = await executeScenario({ scenario, actor, page, bridge, session, artifactStore, authorization, report, opts });
			report.steps.push(step);
		}
		// 4. Findings for verified defects (7.4, through the QA candidate shape).
		const candidateReports = [];
		for (let i = 0; i < report.steps.length; i++) {
			const step = report.steps[i];
			const scenario = allScenarios.find(s => s.scenarioId === step.testStepId);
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
async function executeScenario({ scenario, actor, page, bridge, session, artifactStore, authorization, report, opts }) {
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

	// Phase 08 C (#22636): interaction-associated snapshot delta. The before
	// model is taken immediately BEFORE dispatch, the after model after the
	// verb settles (the actor already settles via MutationObserver, never a
	// fixed delay). Cross-page model diffing gives the open/close/expandable
	// component scenarios their state channel, and adds content/ariaState
	// channels the oracles define but were never wired.
	const captureModel = opts.interactionModels !== false && page && !page.isClosed?.();
	let modelBefore = null;
	if (captureModel) modelBefore = await captureInteractionModel(page);

	let execution;
	try {
		execution = await withSync(() => runVerb(scenario, actor, element, { authorization, page }), {
			revalidate: () => revalidateElement(page, element),
			noRetry: isNoRetry(scenario),
		});
	} catch (error) {
		execution = { dispatched: false, verb: scenario.interactionType, elementId: scenario.elementId, label: scenario.accessibleName, before: null, after: null, refused: null, error: String(error?.message ?? error).slice(0, 200), syncFailure: 'unknown', detail: {} };
	}
	execution.startedAt = startedAt;
	execution.endedAt = Date.now();

	// Phase 08 C: the after model (only when a before model exists, so a
	// failed first capture yields an honest no-diff, not a fabricated one).
	let modelAfter = null;
	if (modelBefore) modelAfter = await captureInteractionModel(page);
	const interactionDiff = modelBefore && modelAfter ? diffInteractionSnapshots(modelBefore, modelAfter) : null;

	// Oracles: observe what changed (per channels the evidence carries).
	const channels = channelsFor(scenario, execution, page, { interactionDiff });
	execution.channels = channels;
	execution.interactionDiff = interactionDiff
		? { added: Object.keys(interactionDiff.added).length, removed: Object.keys(interactionDiff.removed).length, changed: Object.keys(interactionDiff.changed).length, unchanged: interactionDiff.unchanged, capabilities: interactionDiff.capabilities ?? 'playwright-evaluate' }
		: null;
	const verdict = validateStep(scenario, execution);

	// Evidence only on failures / unexpected results.
	let evidenceRecord = null;
	if (verdict.status === 'failed') {
		const evidence = await collectEvidence({ scenario, execution, verdict, page, bridge, session, artifactStore });
		evidenceRecord = evidence?.record ?? null;
	}
	// Phase XB3 (#23155) Gap 10: page context travels with the step so
	// buildDefectReport can emit it (additive; null-safe).
	return { ...verdict, pageTitle: report?.pageTitle ?? null, evidenceRecord, durationMs: execution.endedAt - startedAt };
}

function scenarioToElement(scenario) {
	// Phase 08 A (#22634) FIX: pass the REAL inspection attributes through so
	// constraint-aware synthetic data (min/max/minlength/maxlength/pattern)
	// works in the orchestrated path — previously attributes:{} dropped all
	// constraints and inputType was guessed as 'text' for every input.
	return {
		elementId: scenario.elementId,
		elementType: scenario.elementType,
		accessibleName: scenario.accessibleName,
		cssSelector: scenario.cssSelector,
		xpathSelector: scenario.xpathSelector,
		frameId: scenario.frameId ?? 'main',
		shadowHostSelector: scenario.shadowHostSelector ?? null,
		attributes: scenario.attributes ?? {},
		inputType: scenario.inputType
			?? scenario.attributes?.type
			?? (scenario.elementType?.includes('input') ? 'text' : null),
		enabled: scenario.enabled !== false,
		readonly: Boolean(scenario.readonly),
		options: Array.isArray(scenario.options) ? scenario.options : null,
	};
}

/**
 * Phase 08 A (#22634): reads a select element's real <option> values from the
 * live page, in the element's frame context. Returns [] when the element
 * cannot be read (the caller treats that honestly).
 */
async function readElementOptions(page, element) {
	if (!page || page.isClosed?.()) return [];
	const target = element.frameId && element.frameId !== 'main'
		? await (async () => {
			const frames = typeof page.frames === 'function' ? page.frames() : [];
			const ordinalMatch = /^(.*)#(\d+)$/.exec(String(element.frameId));
			const bareUrl = ordinalMatch ? ordinalMatch[1] : String(element.frameId);
			const ordinal = ordinalMatch ? Number(ordinalMatch[2]) : 0;
			const byName = frames.find(f => (typeof f.name === 'function' ? f.name() : f.name) === element.frameId);
			if (byName) return byName;
			const byUrl = frames.filter(f => f.url?.() === bareUrl);
			if (ordinal >= byUrl.length) return null; // out of range → blocked, never frame 0
			return byUrl[ordinal] ?? byUrl[0] ?? null;
		})()
		: page;
	if (!target) return [];
	const scope = element.shadowHostSelector
		? `${element.shadowHostSelector} >>> ${element.cssSelector?.split(' >>> ').pop() ?? ''}`
		: element.cssSelector;
	if (!scope) return [];
	const locator = target.locator(scope).first();
	return await locator.evaluate(select => {
		if (!select || typeof select.tagName !== 'string') return [];
		if (select.tagName.toLowerCase() !== 'select') return [];
		return Array.from(select.options).map(option => ({
			value: option.value,
			label: option.label,
			disabled: option.disabled,
			selected: option.selected,
		}));
	}, { timeout: 3000 }).catch(() => []);
}

function isNoRetry(scenario) {
	return scenario.interactionType === 'click' && /submit/i.test(String(scenario.accessibleName ?? scenario.title ?? ''));
}

async function runVerb(scenario, actor, element, { authorization, page }) {
	switch (scenario.interactionType) {
		case 'click':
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
			// Phase 08 A (#22634) FIX: select a REAL option of the target
			// control. Previously this filled validValueFor('text') into
			// selectOption — a value that is never one of the element's
			// options, so every orchestrated select failed. Options are read
			// live from the element at execution time (the only source of
			// truth); fallback to the carried inspection inventory; if neither
			// yields a value, blocked — never a text guess.
			const liveOptions = await readElementOptions(page, element).catch(() => []);
			const optionObjects = Array.isArray(liveOptions) && liveOptions.length ? liveOptions : (element.options ?? null);
			if (!Array.isArray(optionObjects) || !optionObjects.length) {
				return { dispatched: false, verb: 'select', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, blocked: `No selectable option could be read for element ${element.elementId}; the action was not dispatched with a guessed value.`, error: null, syncFailure: null, detail: {} };
			}
			const valueOf = o => (typeof o === 'string' ? o : (o?.value ?? o?.label));
			const options = optionObjects.map(valueOf).filter(v => v !== undefined && v !== null && v !== '');
			// Prefer an option that CHANGES the control's state (not the
			// currently-selected one, from the live selected flags or the
			// carried inspection inventory) and is not disabled — so the
			// change oracle has a real signal. If every option is selected,
			// fall back to the first enabled one.
			const current = (() => {
				const liveSelected = optionObjects.find(o => typeof o !== 'string' && o?.selected === true);
				if (liveSelected) return valueOf(liveSelected);
				const currentFromElement = element.checkedOrSelected;
				return (typeof currentFromElement === 'string' && currentFromElement) ? currentFromElement : null;
			})();
			const enabledValues = optionObjects
				.filter(o => typeof o === 'string' || o?.disabled !== true)
				.map(valueOf).filter(v => v !== undefined && v !== null && v !== '');
			const candidatePool = enabledValues.length ? enabledValues : options;
			const choice = candidatePool.find(v => v !== current) ?? candidatePool[0] ?? options[0];
			return actor.select(element, choice);
		}
		case 'check-uncheck':
			// Phase 08 A (#22634): toggle — a check on an already-checked box
			// must change state, not no-op (the change oracle needs a signal).
			return actor.toggle(element);
		case 'radio-group':
			return actor.click(element);
		case 'focus':
			return actor.focus(element);
		// Phase 08 B (#22635): new interaction verbs.
		case 'navigate-back-forward':
			// Back then forward: the return trip proves history navigation
			// actually moved (before/after URLs recorded by the verb).
			return (async () => {
				const back = await actor.navigateBack();
				if (!back.dispatched) return back;
				const forward = await actor.navigateForward();
				return { ...forward, before: back.before, detail: { ...forward.detail, compound: 'go-back,go-forward', backDispatched: true } };
			})();
		case 'navigate-reload':
			return actor.reload();
		case 'enable-disable':
			// State observation, not a mutation: report current state.
			return { dispatched: true, verb: 'enable-disable', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: null, syncFailure: null, detail: { stateOnly: true }, elementState: { enabled: element.enabled !== false } };
		case 'readonly-disabled':
			return { dispatched: true, verb: 'readonly-disabled', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: null, syncFailure: null, detail: { stateOnly: true }, elementState: { enabled: element.enabled !== false, readonly: Boolean(element.readonly) } };
		case 'validation':
			// Form validation scenarios are executed by forms.js against the
			// live page in the browser-gated tests; in this orchestration they
			// are honest state observations for now.
			return { dispatched: true, verb: 'validation', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: null, syncFailure: null, detail: { stateOnly: true } };
		// Phase 08 D (#22637): external links are blocked by navigation
		// authorization policy — reported as blocked with the static
		// validation reason, never dispatched.
		case 'blocked-external-navigation': {
			const reason = Array.isArray(scenario.applicability) && scenario.applicability.length
				? scenario.applicability[0]
				: 'external destination: dispatch blocked by navigation authorization policy';
			return {
				dispatched: false, verb: 'blocked-external-navigation', elementId: element.elementId,
				label: element.accessibleName, before: null, after: null,
				refused: `Blocked by navigation authorization policy: ${reason}`,
				error: null, syncFailure: null, detail: { staticValidation: true },
			};
		}
		default:
			return { dispatched: false, verb: scenario.interactionType, elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: `No execution verb for interaction "${scenario.interactionType}".`, syncFailure: null, detail: {} };
	}
}

function channelsFor(scenario, execution, page, { interactionDiff = null } = {}) {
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
	// Phase 08 A (#22634) FIX: state/value/selection channels were never
	// derived, so state-change and value oracles always resolved
	// inconclusive. The actor's before/after snapshots carry the
	// elementState; derive the three change channels from them.
	const beforeState = execution?.before?.elementState ?? null;
	const afterState = execution?.after?.elementState ?? null;
	if (beforeState || afterState) {
		channels.state = {
			changed: Boolean(beforeState && afterState && (beforeState.value !== afterState.value || beforeState.checked !== afterState.checked)),
			from: beforeState ? { value: beforeState.value ?? null, checked: beforeState.checked ?? null } : null,
			to: afterState ? { value: afterState.value ?? null, checked: afterState.checked ?? null } : null,
		};
		channels.value = {
			changed: Boolean(beforeState && afterState && beforeState.value !== afterState.value),
			from: beforeState?.value ?? null,
			to: afterState?.value ?? null,
		};
		channels.selection = {
			changed: Boolean(beforeState && afterState && (beforeState.checked !== afterState.checked || beforeState.value !== afterState.value)),
			from: beforeState?.checked ?? null,
			to: afterState?.checked ?? null,
		};
	}
	// Phase 08 C (#22636): content and ariaState channels from the
	// interaction-associated snapshot diff. contentOracle and
	// ariaStateOracle were defined in oracles.js but never wired — the
	// open-close/tab/expandable component scenarios had no channel to pass.
	const diff = interactionDiff;
	if (diff?.available) {
		const added = Object.keys(diff.added).length;
		const removed = Object.keys(diff.removed).length;
		const changedEntries = Object.values(diff.changed);
		const textChanged = changedEntries.filter(c => c.changes.includes('text-changed'));
		const ariaChanged = changedEntries.filter(c => c.changes.includes('attribute-changed'));
		const visibilityChanged = changedEntries.filter(c => c.changes.includes('visibility-changed'));
		channels.content = {
			changed: added > 0 || removed > 0 || textChanged.length > 0,
			added, removed,
			textChanged: textChanged.length,
		};
		channels.ariaState = {
			changed: ariaChanged.length > 0 || visibilityChanged.length > 0,
			attributeChanges: ariaChanged.length,
			visibilityChanges: visibilityChanged.length,
		};
		// The elementState-derived state channel takes precedence when the
		// actor recorded one (it is per-element, not page-wide); the diff
		// channel fills in the state observation for component verbs.
		if (!channels.state) {
			const stateFromDiff = stateChannelFromDiff(diff);
			if (stateFromDiff) channels.state = stateFromDiff;
		}
	}
	return channels;
}
