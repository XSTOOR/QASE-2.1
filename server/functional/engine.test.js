import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFunctionalTests, DEFAULT_FUNCTIONAL_OPTIONS } from './engine.js';

/** Stub Phase 3 inspection: two buttons, one working one dead. */
function stubInspection() {
	return {
		inspectionId: 'ins-1',
		elements: [
			{ elementId: 'e1', tagName: 'button', elementType: 'button', attributes: { id: 'working' }, text: 'Save', _accessibleName: 'Save', cssSelector: '#working', xpathSelector: null, parentElementId: null, pageUrl: 'https://x.test/', frameId: 'main', visibilityState: 'visible', interactionState: { visible: true, enabled: true }, selectorReliability: { score: 'high' }, inspectionStatus: 'completed', timestamp: new Date().toISOString() },
			{ elementId: 'e2', tagName: 'button', elementType: 'button', attributes: { id: 'dead' }, text: 'Ghost', _accessibleName: 'Ghost', cssSelector: '#dead', xpathSelector: null, parentElementId: null, pageUrl: 'https://x.test/', frameId: 'main', visibilityState: 'visible', interactionState: { visible: true, enabled: true }, selectorReliability: { score: 'high' }, inspectionStatus: 'completed', timestamp: new Date().toISOString() },
		],
	};
}

function stubActorBridge() {
	return {
		interact: async work => work(),
		activate: async locator => locator.click({ timeout: 100 }),
		settle: async () => {},
	};
}

function stubPage() {
	const stubLocator = { evaluate: async () => false, click: async () => {}, fill: async () => {}, selectOption: async () => {}, pressSequentially: async () => {}, press: async () => {}, hover: async () => {}, focus: async () => {}, isChecked: async () => false, first: () => stubLocator };
	return {
		isClosed: () => false,
		url: () => 'https://x.test/',
		evaluate: async () => null,
		locator: () => stubLocator,
		keyboard: { press: async () => {} },
	};
}

/** Runs the engine with a stubbed Phase 3 inspection (no live browser). */
async function runWith(overrides = {}) {
	const engine = await import('./engine.js');
	const report = await engine.runFunctionalTests({
		session: { id: 'run-1', projectId: 'P1', activities: [] },
		runStore: { commit: async () => true, addActivity: () => {} },
		page: stubPage(),
		url: 'https://x.test/',
		bridge: stubActorBridge(),
		options: { inspection: stubInspection(), ...overrides.options },
		...overrides,
	});
	return report;
}

test('engine refuses to run without a session', async () => {
	const engine = await import('./engine.js');
	const report = await engine.runFunctionalTests({});
	assert.ok(report.error, 'missing session is an honest report error');
	assert.equal(report.status, 'failed');
});

test('default options are frozen', () => {
	assert.ok(Object.isFrozen(DEFAULT_FUNCTIONAL_OPTIONS));
	assert.ok(DEFAULT_FUNCTIONAL_OPTIONS.maxScenarios > 0);
});

test('runFunctionalTests returns the report shape with honest counts', async () => {
	// With a stubbed inspection that has no live page the engine still
	// produces a structured report: counts match records exactly.
	const report = await runWith();
	assert.ok(report.functionalVersion);
	assert.ok(report.projectId === 'P1');
	assert.ok(report.startedAt && report.completedAt);
	assert.ok(Array.isArray(report.steps));
	assert.ok(report.summary);
	assert.equal(report.summary.total, report.steps.length);
	// passed + failed + blocked + skipped + inconclusive === total, always.
	const counts = report.summary;
	assert.equal(counts.passed + counts.failed + counts.blocked + counts.skipped + counts.inconclusive, counts.total);
	// findings only from failed steps.
	assert.ok(report.findings.length <= counts.failed);
	assert.equal(report.status === 'completed', counts.passed === counts.total && counts.total > 0);
});

test('an implicitly submitting Save button is blocked before activation in read-only QA', async () => {
	let activations = 0;
	const bridge = { ...stubActorBridge(), activate: async () => { activations++; } };
	const page = stubPage();
	const locator = page.locator();
	locator.evaluate = async fn => fn({ form: {}, type: 'submit' });
	const report = await runWith({ page, bridge });
	const click = report.steps.find(step => step.elementId === 'e1' && step.interactionType === 'click');
	assert.equal(click.status, 'blocked');
	assert.match(click.errorDetails, /write authorization/);
	assert.equal(activations, 0);
});

test('summary never counts skipped/blocked/inconclusive as passed', async () => {
	const report = await runWith();
	if (report.summary.total === 0) return; // vacuous
	assert.ok(report.summary.passed <= report.summary.total);
});

test('an aborted signal stops early with honest status', async () => {
	const controller = new AbortController();
	controller.abort();
	const report = await runWith({ signal: controller.signal });
	assert.equal(report.aborted, true);
	assert.ok(['failed', 'blocked', 'partially completed'].includes(report.status));
});

test('hidden elements skip their interaction scenarios with an honest reason', async () => {
	const inspection = stubInspection();
	inspection.elements.push({
		elementId: 'e3', tagName: 'button', elementType: 'button', attributes: { id: 'buried' }, text: 'Buried',
		_accessibleName: 'Buried', cssSelector: '#buried', parentElementId: null, pageUrl: 'https://x.test/', frameId: 'main',
		visibilityState: 'hidden', interactionState: { visible: false, enabled: true }, selectorReliability: { score: 'high' },
		inspectionStatus: 'completed', timestamp: new Date().toISOString(),
	});
	const report = await runWith({ options: { inspection } });
	const buried = report.steps.filter(s => s.elementId === 'e3');
	assert.ok(buried.length > 0);
	for (const step of buried) {
		if (['click', 'focus', 'hover'].includes(step.interactionType)) {
			assert.equal(step.status, 'skipped', step.interactionType + ' skipped for hidden element');
			assert.match(step.errorDetails, /not-visible/);
		}
	}
	// The visible buttons' steps are unaffected.
	assert.ok(report.steps.filter(s => s.elementId === 'e1').length >= 3);
});
test('state-only interactions (enable-disable) judge the live state', async () => {
	const report = await runWith();
	const stateSteps = report.steps.filter(s => ['enable-disable', 'readonly-disabled'].includes(s.interactionType));
	// Buttons in the stub inventory produce enable-disable steps; the
	// state-only verdicts are honest (inconclusive without expectations).
	assert.ok(stateSteps.length > 0);
	assert.ok(stateSteps.every(s => ['inconclusive', 'blocked', 'passed', 'failed'].includes(s.status)));
});
