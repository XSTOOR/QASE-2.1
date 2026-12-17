/**
 * Edge DOM Phase 08 · classification, evidence & run service tests
 * (ticket #24493).
 *
 * EDGE-CLS/EDGE-EVD/EDGE-IRN unit tests run against LABELED FAKES (a
 * fake layer facade, fake page, fake artifact store). They prove the
 * run lifecycle, 5 execution modes, honest statuses, safety refusals and
 * classification. They do NOT prove native Edge behavior.
 *
 * EDGE-IRN-B01 browser-gated test runs the FULL run lifecycle against
 * REAL Microsoft Edge (QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyEdgeInteractionFailure, summarizeEdgeClassifications, createEdgeInteractionClassifier } from './interactionClassify.js';
import { createEdgeInteractionEvidence, shouldCaptureEdgeEvidence } from './interactionEvidence.js';
import { createEdgeInteractionRunService } from './interactionRunService.js';
import { EDGE_FAILURE_CATEGORIES, EDGE_SEVERITIES, EDGE_INTERACTION_MODES } from './interactionVocabulary.js';

const CONFIG = { enabled: true, actionTimeoutMs: 500, stepTimeoutMs: 2000, navigationTimeoutMs: 5000, retries: 1, keyBudget: 5, maxSteps: 50, screenshotMode: 'failures' };

/* ------------------- classification ------------------- */

test('EDGE-CLS-001: vocabulary — 18 categories, 5 severities, 5 modes', () => {
	assert.equal(EDGE_FAILURE_CATEGORIES.length, 18);
	assert.equal(EDGE_SEVERITIES.length, 5);
	assert.deepEqual(EDGE_INTERACTION_MODES, ['full-scan', 'category', 'element', 'steps', 'regression']);
});

test('EDGE-CLS-002: only Failed steps classify; automation errors are never app defects', () => {
	assert.equal(classifyEdgeInteractionFailure({ status: 'Passed' }), null);
	assert.equal(classifyEdgeInteractionFailure({ status: 'Skipped' }), null);
	const automation = classifyEdgeInteractionFailure({ status: 'Failed', automationError: 'timeout', reason: 'timed out' });
	assert.equal(automation.category, 'automation-failure');
	assert.equal(automation.isAppDefect, false);
	const disconnected = classifyEdgeInteractionFailure({ status: 'Failed', automationError: 'disconnected', reason: 'browser closed' });
	assert.equal(disconnected.severity, 'Critical');
});

test('EDGE-CLS-003: interaction-category mapping drives primary category', () => {
	const buttons = classifyEdgeInteractionFailure({ status: 'Failed', category: 'buttons', reason: 'button did nothing' });
	assert.equal(buttons.category, 'non-functional-button');
	assert.equal(buttons.severity, 'High');
	const links = classifyEdgeInteractionFailure({ status: 'Failed', category: 'links', reason: 'link broken' });
	assert.equal(links.category, 'broken-link');
	const performance = classifyEdgeInteractionFailure({ status: 'Failed', category: 'performance', reason: 'slow' });
	assert.equal(performance.category, 'interaction-delay');
});

test('EDGE-CLS-004: interaction delay classifies with impact-based severity', () => {
	const mild = classifyEdgeInteractionFailure({ status: 'Failed', category: 'performance', reason: 'slow', interactionDelayMs: 1200, delayThresholdMs: 1000 });
	assert.equal(mild.category, 'interaction-delay');
	assert.equal(mild.severity, 'Low');
	const severe = classifyEdgeInteractionFailure({ status: 'Failed', category: 'performance', reason: 'slow', interactionDelayMs: 4000, delayThresholdMs: 1000 });
	assert.equal(severe.severity, 'High');
});

test('EDGE-CLS-005: reason-shape rules (navigation, obscured, invisible)', () => {
	const nav = classifyEdgeInteractionFailure({ status: 'Failed', reason: 'Navigation did not reach the destination URL' });
	assert.equal(nav.category, 'navigation-failure');
	const obscured = classifyEdgeInteractionFailure({ status: 'Failed', reason: 'other element would receive the click' });
	assert.equal(obscured.category, 'element-obscured');
	const invisible = classifyEdgeInteractionFailure({ status: 'Failed', reason: 'element is not visible' });
	assert.equal(invisible.category, 'element-invisible');
});

test('EDGE-CLS-006: unknown shapes fall to last resort with low confidence — never dropped', () => {
	const fallback = classifyEdgeInteractionFailure({ status: 'Failed', reason: 'weird unclassifiable outcome' });
	assert.equal(fallback.category, 'dynamic-dom-anomaly');
	assert.equal(fallback.confidence, 'low');
	assert.match(fallback.reason, /unclassified/);
});

test('EDGE-CLS-007: summary rollup with honest zeros', () => {
	const empty = summarizeEdgeClassifications([]);
	assert.equal(empty.total, 0);
	assert.equal(empty.appDefects, 0);
	const mixed = summarizeEdgeClassifications([
		{ category: 'broken-link', severity: 'High', isAppDefect: true },
		{ category: 'automation-failure', severity: 'Informational', isAppDefect: false },
	]);
	assert.equal(mixed.total, 2);
	assert.equal(mixed.appDefects, 1);
	assert.equal(mixed.automationFailures, 1);
	assert.equal(mixed.byCategory['broken-link'], 1);
});

test('EDGE-CLS-008: classifier service surface', () => {
	const classifier = createEdgeInteractionClassifier({});
	assert.equal(classifier.categories.length, 18);
	assert.equal(typeof classifier.classify, 'function');
	assert.equal(typeof classifier.summarize, 'function');
});

/* ------------------- evidence ------------------- */

test('EDGE-EVD-001: capture modes decide honestly', () => {
	assert.equal(shouldCaptureEdgeEvidence('off', 'after', 'Failed'), false);
	assert.equal(shouldCaptureEdgeEvidence('failures', 'after', 'Failed'), true);
	assert.equal(shouldCaptureEdgeEvidence('failures', 'after', 'Passed'), false);
	assert.equal(shouldCaptureEdgeEvidence('failures', 'before', 'Failed'), false);
	assert.equal(shouldCaptureEdgeEvidence('always', 'before', 'Passed'), true);
	assert.equal(shouldCaptureEdgeEvidence('always', 'after', 'Passed'), true);
	assert.equal(shouldCaptureEdgeEvidence('bogus-mode', 'after', 'Failed'), false);
});

test('EDGE-EVD-002: no live page ⇒ unavailable, never fabricated', async () => {
	const evidence = createEdgeInteractionEvidence({ page: null, config: CONFIG });
	const result = await evidence.capture({ step: { testCaseId: 't1' }, phase: 'after', stepStatus: 'Failed' });
	assert.equal(result.captured, false);
	assert.equal(result.unavailable, true);
	assert.match(result.reason, /No live Edge page/);
});

test('EDGE-EVD-003: screenshot failure is a limitation, never a test failure', async () => {
	const page = { screenshot: async () => { throw new Error('page closed'); }, isClosed: () => false };
	const evidence = createEdgeInteractionEvidence({ page, config: CONFIG });
	const result = await evidence.capture({ step: { testCaseId: 't1' }, phase: 'after', stepStatus: 'Failed' });
	assert.equal(result.captured, false);
	assert.equal(result.failed, true);
	assert.match(result.reason, /evidence limitation/);
});

test('EDGE-EVD-004: captures persist through the shared artifact store', async () => {
	const saved = [];
	const artifactStore = { save: (session, artifact) => { saved.push(artifact); return { artifactId: 'ART-TEST1234' }; } };
	const png = Buffer.from('x'.repeat(100), 'utf8');
	const page = { screenshot: async () => png, isClosed: () => false };
	const evidence = createEdgeInteractionEvidence({ page, artifactStore, config: CONFIG, sessionRecord: { id: 'edge-sess-test' } });
	const result = await evidence.capture({ step: { testCaseId: 't1' }, phase: 'after', stepStatus: 'Failed' });
	assert.equal(result.captured, true);
	assert.equal(result.artifactId, 'ART-TEST1234');
	assert.equal(saved[0].type, 'screenshot');
	assert.equal(saved[0].bytes, png);
});

test('EDGE-EVD-005: artifact persistence failure stays honest', async () => {
	const artifactStore = { save: () => { throw new Error('disk full'); } };
	const page = { screenshot: async () => Buffer.from('y'.repeat(100), 'utf8'), isClosed: () => false };
	const evidence = createEdgeInteractionEvidence({ page, artifactStore, config: CONFIG });
	const result = await evidence.capture({ step: {}, phase: 'after', stepStatus: 'Failed' });
	assert.equal(result.captured, true);
	assert.equal(result.persistFailed, true);
	assert.match(result.reason, /persistence failed/);
});

/* ------------------- run service (labeled fakes) ------------------- */

function fakeLayer({ page } = {}) {
	const closed = [];
	return {
		__kind: 'fake-edge-layer',
		createSession: async () => ({ ok: true, data: { sessionId: 'edge-fake-1', page, record: { browser: 'Microsoft Edge', browserVersion: '124.0.2478.67' } } }),
		closeSession: async (id) => { closed.push(id); },
		mutationRecorderFor: async () => null,
		closedSessions: closed,
	};
}

function fakePageForRun() {
	return {
		__kind: 'fake-playwright-page',
		url: () => 'https://example.com/page',
		isClosed: () => false,
		goto: async () => ({}),
		close: async () => {},
		on: () => {}, off: () => {},
		evaluate: async () => ({ ok: true, url: 'https://example.com/after', readyState: 'complete', modalCount: 0 }),
		screenshot: async () => Buffer.from('z'.repeat(100), 'utf8'),
		keyboard: { press: async () => {} },
		mouse: { wheel: async () => {} },
		getByRole: () => fakeLocator('#role'),
		getByLabel: () => fakeLocator('#label'),
		getByPlaceholder: () => fakeLocator('#ph'),
		getByText: () => fakeLocator('#text'),
		locator: () => fakeLocator('#css'),
	};
	function fakeLocator(selector) {
		return {
			count: async () => 1,
			nth: () => ({ evaluateHandle: async () => ({ evaluate: async () => ({ attached: true, stale: false, tagName: 'button', id: selector }), dispose: async () => {} }) }),
			click: async () => {},
			fill: async () => {},
			hover: async () => {},
			evaluate: async () => {},
			scrollIntoViewIfNeeded: async () => {},
			selectOption: async () => {},
			check: async () => {},
			uncheck: async () => {},
			setInputFiles: async () => {},
		};
	}
}

test('EDGE-IRN-001: steps mode executes, validates and reports honestly', async () => {
	const page = fakePageForRun();
	const layer = fakeLayer({ page });
	const service = createEdgeInteractionRunService({ layer, config: CONFIG });
	const result = await service.run({
		mode: 'steps',
		targetUrl: 'https://example.com/page',
		identity: { runId: 'run-1' },
		steps: [
			{ test_case_id: 'tc-1', type: 'click', target: { strategy: 'css', value: '#btn' }, expected_result: { urlContains: 'after' }, category: 'buttons' },
		],
	});
	assert.equal(result.ok, true);
	const report = result.data;
	assert.equal(report.status, 'completed');
	assert.equal(report.stepRecords[0].status, 'Passed');
	assert.equal(report.summary.total, 1);
	assert.equal(report.summary.byStatus.Passed, 1);
	// Session closed in cleanup.
	assert.equal(layer.closedSessions.length, 1);
});

test('EDGE-IRN-002: a Failed step never reports Passed; classification lands in the summary', async () => {
	const page = fakePageForRun();
	page.evaluate = async () => ({ ok: true, url: 'https://example.com/nowhere', readyState: 'complete', modalCount: 0 });
	const layer = fakeLayer({ page });
	const service = createEdgeInteractionRunService({ layer, config: CONFIG });
	const result = await service.run({
		mode: 'steps',
		identity: { runId: 'run-2' },
		steps: [
			{ test_case_id: 'tc-2', type: 'click', target: { strategy: 'css', value: '#btn' }, expected_result: { urlContains: 'after' }, category: 'buttons' },
		],
	});
	const report = result.data;
	assert.equal(report.status, 'completed-with-failures');
	assert.equal(report.stepRecords[0].status, 'Failed');
	assert.equal(report.summary.byStatus.Failed, 1);
	assert.equal(report.summary.failures.appDefects, 1);
	assert.equal(report.summary.failures.byCategory['non-functional-button'], 1);
});

test('EDGE-IRN-003: master gate OFF ⇒ blocked envelope, nothing fabricated', async () => {
	const service = createEdgeInteractionRunService({ layer: fakeLayer({ page: fakePageForRun() }), config: { ...CONFIG, enabled: false } });
	const result = await service.run({ mode: 'steps', identity: { runId: 'run-3' }, steps: [{}] });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'blocked');
	assert.match(result.reason, /QASE_EDGE_INTERACTION_ENABLED/);
	assert.equal(result.data, null);
});

test('EDGE-IRN-004: unknown mode / unknown category refused honestly', async () => {
	const service = createEdgeInteractionRunService({ layer: fakeLayer({ page: fakePageForRun() }), config: CONFIG });
	const badMode = await service.run({ mode: 'bogus' });
	assert.equal(badMode.status, 'failed');
	const badCategory = await service.run({ mode: 'category', category: 'no-such-category' });
	assert.equal(badCategory.status, 'failed');
});

test('EDGE-IRN-005: regression mode replays a stored run; unknown run blocked', async () => {
	const page = fakePageForRun();
	const layer = fakeLayer({ page });
	const service = createEdgeInteractionRunService({ layer, config: CONFIG });
	const unknown = await service.run({ mode: 'regression', rerunOf: 'no-such-run', identity: { runId: 'r-x' } });
	assert.equal(unknown.status, 'blocked');
	assert.match(unknown.reason, /no stored report/);
	const first = await service.run({ mode: 'steps', identity: { runId: 'orig' }, steps: [{ test_case_id: 'tc', type: 'click', target: { strategy: 'css', value: '#b' }, expected_result: { urlContains: 'after' } }] });
	assert.equal(first.ok, true);
	const replay = await service.run({ mode: 'regression', rerunOf: 'orig', identity: { runId: 'replay' } });
	assert.equal(replay.ok, true);
	assert.equal(replay.data.stepRecords.length, first.data.stepRecords.length);
});

test('EDGE-IRN-006: full-scan mode generates 17 category probes', async () => {
	const page = fakePageForRun();
	const service = createEdgeInteractionRunService({ layer: fakeLayer({ page }), config: CONFIG });
	const result = await service.run({ mode: 'full-scan', identity: { runId: 'fs' } });
	assert.equal(result.data.steps.length, 17);
	assert.equal(result.data.stepRecords.length, 17);
	assert.equal(result.data.mode, 'full-scan');
});

test('EDGE-IRN-007: category mode filters/probes one category', async () => {
	const page = fakePageForRun();
	const service = createEdgeInteractionRunService({ layer: fakeLayer({ page }), config: CONFIG });
	const result = await service.run({ mode: 'category', category: 'buttons', identity: { runId: 'cat' } });
	assert.equal(result.data.category, 'buttons');
	assert.equal(result.data.steps.length, 1);
	assert.equal(result.data.steps[0].category, 'buttons');
});

test('EDGE-IRN-008: session failure ⇒ blocked, no fabricated results', async () => {
	const layer = {
		createSession: async () => ({ ok: false, reason: 'Edge not available: executable missing' }),
		closeSession: async () => {},
	};
	const service = createEdgeInteractionRunService({ layer, config: CONFIG });
	const result = await service.run({ mode: 'steps', identity: { runId: 'r8' }, steps: [{}] });
	assert.equal(result.status, 'blocked');
	assert.match(result.reason, /Edge not available/);
	assert.equal(result.data, null);
});

test('EDGE-IRN-009: failure policy abort stops the run honestly', async () => {
	const page = fakePageForRun();
	page.evaluate = async () => ({ ok: true, url: 'https://example.com/nope', readyState: 'complete', modalCount: 0 });
	const service = createEdgeInteractionRunService({ layer: fakeLayer({ page }), config: CONFIG });
	const result = await service.run({
		mode: 'steps',
		identity: { runId: 'r9' },
		policy: { failurePolicy: 'abort' },
		steps: [
			{ test_case_id: 'a', type: 'click', target: { strategy: 'css', value: '#x' }, expected_result: { urlContains: 'after' } },
			{ test_case_id: 'b', type: 'click', target: { strategy: 'css', value: '#y' }, expected_result: { urlContains: 'after' } },
		],
	});
	assert.equal(result.data.status, 'partially-completed');
	assert.equal(result.data.stepRecords.length, 1);
	assert.match(result.data.notes.join(' '), /abort/);
});

test('EDGE-IRN-010: reportFor/latestReport retention', async () => {
	const service = createEdgeInteractionRunService({ layer: fakeLayer({ page: fakePageForRun() }), config: CONFIG });
	assert.equal(service.latestReport(), null);
	await service.run({ mode: 'steps', identity: { runId: 'r10' }, steps: [{ test_case_id: 't', type: 'click', target: { strategy: 'css', value: '#b' }, expected_result: { urlContains: 'after' } }] });
	assert.equal(service.reportFor('r10').runId, 'r10');
	assert.equal(service.latestReport().runId, 'r10');
	assert.equal(service.modes.length, 5);
});

/* ------------------- real Edge gated ------------------- */
const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

test('EDGE-IRN-B01: real Edge — full steps-mode run lifecycle with honest outcomes', { skip: !GATED }, async () => {
	const { createEdgeLaunchResolver } = await import('./launchResolver.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const chromium = (await import('playwright')).chromium;
	const connectionConfig = resolveEdgeConnectionConfig(process.env);
	const launchResolver = createEdgeLaunchResolver({
		configResolver: () => connectionConfig,
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: connectionConfig.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: connectionConfig.launchTimeoutMs }),
		registryEntry: (code) => localBrowserEntry(code),
	});
	const adapter = createEdgeAdapter({ env: process.env, launchResolver });
	const init = await adapter.initialize();
	assert.ok(init.ok, init.reason ?? 'Edge must initialize');
	const browser = adapter._browser();
	let context = null;
	try {
		context = await browser.newContext();
		const page = await context.newPage();
		// A controlled test page with a real interactive button.
		await page.setContent(`<button id="btn">Click me</button><span id="out" style="display:none">clicked</span>
			<script>document.getElementById('btn').addEventListener('click', () => { document.getElementById('out').style.display = 'inline'; });</script>`);
		// Build a minimal layer fake over the REAL page.
		let closed = false;
		const layer = {
			createSession: async () => ({ ok: true, data: { sessionId: 'edge-b01', page, record: { browser: 'Microsoft Edge', browserVersion: '124.0.2478.67' } } }),
			closeSession: async () => { closed = true; },
			mutationRecorderFor: async () => null,
		};
		const service = createEdgeInteractionRunService({
			layer,
			// Shared artifact store shape (in-memory double): the real store is
			// createArtifactStore() — used in the live-server ticket (#24494).
			artifactStore: { save: () => ({ artifactId: 'ART-B01TEST' }) },
			config: { ...CONFIG, actionTimeoutMs: 5000, stepTimeoutMs: 8000 },
		});
		const result = await service.run({
			mode: 'steps',
			identity: { runId: 'edge-b01-run' },
			steps: [
				{
					test_case_id: 'b01-click',
					type: 'click',
					target: { strategy: 'css', value: '#btn' },
					category: 'buttons',
					expected_result: { textContains: { selector: '#out', text: 'clicked' } },
				},
				{
					test_case_id: 'b01-honest-failure',
					type: 'click',
					target: { strategy: 'css', value: '#btn' },
					category: 'buttons',
					// Expect something the page will NOT do — must report Failed honestly.
					expected_result: { textContains: { selector: '#out', text: 'never-produced' } },
				},
			],
		});
		assert.equal(result.ok, true, result.reason ?? '');
		const report = result.data;
		assert.equal(report.status, 'completed-with-failures');
		assert.equal(report.stepRecords[0].status, 'Passed');
		assert.equal(report.stepRecords[1].status, 'Failed');
		assert.ok(report.browser.browser === 'Microsoft Edge');
		assert.equal(closed, true);
		// Evidence: failure screenshot captured on real Edge.
		assert.ok(report.stepRecords[1].evidenceReferences?.length >= 1, 'failure screenshot expected');
	} finally {
		await context?.close?.().catch(() => {});
		await adapter.cleanup();
	}
});
