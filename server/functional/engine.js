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
		for (const scenario of scenarios) {
			if (signal?.aborted) { report.aborted = true; break; }
			const step = await executeScenario({ scenario, actor, page, bridge, session, artifactStore, authorization, report, opts });
			report.steps.push(step);
		}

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

	let execution;
	try {
		execution = await withSync(() => runVerb(scenario, actor, element, { authorization }), {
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
	return { ...verdict, evidenceRecord, durationMs: execution.endedAt - startedAt };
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
		inputType: scenario.elementType?.includes('input') ? 'text' : null,
		enabled: scenario.enabled !== false,
		readonly: Boolean(scenario.readonly),
	};
}

function isNoRetry(scenario) {
	return scenario.interactionType === 'click' && /submit/i.test(String(scenario.accessibleName ?? scenario.title ?? ''));
}

async function runVerb(scenario, actor, element, { authorization }) {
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
			return { dispatched: true, verb: 'enable-disable', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: null, syncFailure: null, detail: { stateOnly: true }, elementState: { enabled: element.enabled !== false } };
		case 'readonly-disabled':
			return { dispatched: true, verb: 'readonly-disabled', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: null, syncFailure: null, detail: { stateOnly: true }, elementState: { enabled: element.enabled !== false, readonly: Boolean(element.readonly) } };
		case 'validation':
			// Form validation scenarios are executed by forms.js against the
			// live page in the browser-gated tests; in this orchestration they
			// are honest state observations for now.
			return { dispatched: true, verb: 'validation', elementId: element.elementId, label: element.accessibleName, before: null, after: null, refused: null, error: null, syncFailure: null, detail: { stateOnly: true } };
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
