/**
 * Phase 11 Safari (#23423) · Rich AI context tests.
 *
 * The collector's three NEW evidence stores (snapshots, dynamic cycles,
 * runtime cycles, cross-browser sub-executions) and the per-page engine
 * dimension: presence when the session carries the evidence, honest null
 * absence, budget enforcement, fail-closed redaction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGenerationContext, contextFingerprint } from './context.js';

const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function pageFixture(overrides = {}) {
	return {
		inspectionId: '0.fixture-run.1',
		pageUrl: 'https://app.example.test/settings',
		document: { title: 'Settings' },
		metadata: { browserName: 'chromium', viewport: { width: 1280, height: 720 } },
		elements: [
			{ elementId: 'e1', tagName: 'button', elementType: 'button', attributes: { type: 'submit' }, accessibleName: 'Save', fingerprint: 'f-1', cssSelector: 'button[type="submit"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true, checked: true } },
		],
		...overrides,
	};
}

function sessionFixture(overrides = {}) {
	return {
		id: 'fixture-run',
		projectId: 'project-1',
		domIntelInspections: { '0.fixture-run.1': pageFixture() },
		domInspections: [{ inspectionId: '0.fixture-run.1' }],
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Snapshots store
// ---------------------------------------------------------------------------

test('snapshots: summary rows from session.domSnapshots, bounded to 10', () => {
	const domSnapshots = Array.from({ length: 25 }, (_, i) => ({
		snapshotId: `snap-${i}`, sequenceNumber: i + 1, status: 'completed',
		testStep: `step ${i}`, byteSize: 1024, compressed: false, capturedAt: `2026-12-05T00:${String(i).padStart(2, '0')}:00Z`,
	}));
	const { ok, context } = buildGenerationContext({ session: sessionFixture({ domSnapshots }), redactor: red });
	assert.ok(ok);
	assert.equal(context.snapshots.count, 25);
	assert.equal(context.snapshots.snapshots.length, 10);
	assert.equal(context.snapshots.snapshots[0].snapshotId, 'snap-15');
	assert.equal(context.snapshots.snapshots[9].testStep, 'step 24');
	assert.equal(context.snapshots.snapshots[0].compressed, false);
});

test('snapshots: absent store → honest null, never zero-filled', () => {
	const { ok, context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	assert.ok(ok);
	assert.equal(context.snapshots, null);
});

// ---------------------------------------------------------------------------
// Dynamic cycles store
// ---------------------------------------------------------------------------

test('dynamic: cycle summaries with engine identity from runContext', () => {
	const dynamic = [{
		status: 'completed',
		pageUrl: 'https://app.example.test/settings',
		runContext: { executionId: 'exec-1', testRunId: 'tr-1', browserEngine: 'webkit', browserVersion: '26.5' },
		summary: { mutations: 12, animationEvents: 4, spNavigations: 1, stuckStates: 0, skeletonScreens: 1, lazyCandidates: 2, findings: 1 },
		findings: [{ title: 'Spinner never settles' }],
	}];
	const { ok, context } = buildGenerationContext({ session: sessionFixture({ domIntelPhaseReports: { dynamic } }), redactor: red });
	assert.ok(ok);
	assert.equal(context.dynamic.cycles.length, 1);
	const cycle = context.dynamic.cycles[0];
	assert.equal(cycle.engine, 'webkit');
	assert.equal(cycle.browserVersion, '26.5');
	assert.equal(cycle.summary.mutations, 12);
	assert.deepEqual(cycle.findingTitles, ['Spinner never settles']);
	assert.equal(context.runtime, null, 'runtime store absent stays null');
});

// ---------------------------------------------------------------------------
// Runtime cycles store
// ---------------------------------------------------------------------------

test('runtime: cycle summaries with honest counts and redacted reasons', () => {
	const runtime = [{
		status: 'partially completed',
		summary: { events: 30, requests: 18, failedRequests: 2, runtimeExceptions: 1, slowResponses: 3, correlations: 1, findings: 1 },
		reasons: ['Two requests failed with 5xx', 'token=abc123 in query params masked'],
	}];
	const { ok, context } = buildGenerationContext({ session: sessionFixture({ domIntelPhaseReports: { runtime } }), redactor: red });
	assert.ok(ok);
	assert.equal(context.runtime.cycles.length, 1);
	assert.equal(context.runtime.cycles[0].summary.failedRequests, 2);
	assert.equal(context.runtime.cycles[0].summary.slowResponses, 3);
	assert.ok(context.runtime.cycles[0].reasons.length <= 3);
});

// ---------------------------------------------------------------------------
// Cross-browser store
// ---------------------------------------------------------------------------

test('crossBrowser: sub-execution rows with real engine facts', () => {
	const crossBrowser = {
		engines: ['chromium', 'webkit'],
		subExecutions: [
			{ engine: 'chromium', status: 'completed', runtimeFacts: { browserVersion: '151.0' } },
			{ engine: 'webkit', status: 'blocked', reason: 'WebKit display unavailable', runtimeFacts: {} },
		],
	};
	const { ok, context } = buildGenerationContext({ session: sessionFixture({ crossBrowser }), redactor: red });
	assert.ok(ok);
	assert.deepEqual(context.crossBrowser.engines, ['chromium', 'webkit']);
	assert.equal(context.crossBrowser.subExecutions.length, 2);
	assert.equal(context.crossBrowser.subExecutions[1].status, 'blocked');
	assert.equal(context.crossBrowser.subExecutions[1].reason, 'WebKit display unavailable');
});

test('crossBrowser: more than 8 sub-executions bounded', () => {
	const crossBrowser = { engines: ['chromium'], subExecutions: Array.from({ length: 12 }, (_, i) => ({ engine: 'chromium', status: 'completed', runtimeFacts: { browserVersion: '1' } })) };
	const { context } = buildGenerationContext({ session: sessionFixture({ crossBrowser }), redactor: red });
	assert.equal(context.crossBrowser.subExecutions.length, 8);
});

// ---------------------------------------------------------------------------
// Per-page engine dimension
// ---------------------------------------------------------------------------

test('pages carry engineId from inspection runtime facts — never fabricated', () => {
	const withEngine = sessionFixture({
		domIntelInspections: { '0.fixture-run.1': pageFixture({ runtimeFacts: { launchedEngineId: 'webkit', browserVersion: '26.5' } }) },
	});
	const { context } = buildGenerationContext({ session: withEngine, redactor: red });
	assert.equal(context.pages[0].engineId, 'webkit');

	const viaMetadata = sessionFixture({
		domIntelInspections: { '0.fixture-run.1': pageFixture({ metadata: { browserName: 'firefox', viewport: { width: 375, height: 812 } } }) },
	});
	const { context: firefox } = buildGenerationContext({ session: viaMetadata, redactor: red });
	assert.equal(firefox.pages[0].engineId, 'firefox');

	const unknown = sessionFixture({
		domIntelInspections: { '0.fixture-run.1': pageFixture({ runtimeFacts: { launchedEngineId: 'mosaic' } }) },
	});
	const { context: none } = buildGenerationContext({ session: unknown, redactor: red });
	assert.equal(none.pages[0].engineId, null);
});

// ---------------------------------------------------------------------------
// Budget + fingerprint
// ---------------------------------------------------------------------------

test('budget: supplementary stores dropped before element inventories starve', () => {
	const session = sessionFixture({
		domSnapshots: Array.from({ length: 25 }, (_, i) => ({ snapshotId: `s-${i}`, sequenceNumber: i, status: 'completed', byteSize: 2048 })),
		domIntelPhaseReports: {
			dynamic: Array.from({ length: 10 }, () => ({ status: 'completed', summary: { mutations: 5 }, findings: [] })),
			runtime: Array.from({ length: 10 }, () => ({ status: 'completed', summary: { requests: 9 } })),
		},
	});
	const { ok, context, warnings } = buildGenerationContext({ session, redactor: red, env: { QASE_DOMGEN_CONTEXT_BUDGET: String(6000) } });
	assert.ok(ok);
	assert.ok(context.pages[0].elements.length >= 1, 'element inventory must survive a tight budget');
	assert.ok(warnings.some(w => w.includes('token budget')), 'budget warnings must be recorded honestly');
});

test('contextFingerprint changes when dynamic/runtime facts join', () => {
	const plain = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const enrichedSession = sessionFixture({ domIntelPhaseReports: { dynamic: [{ status: 'completed', summary: { mutations: 1 } }] } });
	const enriched = buildGenerationContext({ session: enrichedSession, redactor: red }).context;
	assert.notEqual(contextFingerprint(plain), contextFingerprint(enriched));
});

// ---------------------------------------------------------------------------
// Fail-closed still holds with the new stores
// ---------------------------------------------------------------------------

test('fail-closed: a redactor fault produces NO context even with rich new stores', () => {
	const boom = { text: () => { throw new Error('redaction exploded'); }, url: v => String(v ?? '') };
	const session = sessionFixture({
		domSnapshots: [{ snapshotId: 's1', sequenceNumber: 1, status: 'completed', testStep: 'init', byteSize: 10, compressed: false, capturedAt: 'now' }],
		domIntelPhaseReports: { dynamic: [{ status: 'completed', findings: [{ title: 'x' }] }] },
	});
	const { ok, error, context } = buildGenerationContext({ session, redactor: boom });
	assert.equal(ok, false);
	assert.equal(error.code, 'DOM_CONTEXT_REDACTION_FAILED');
	assert.equal(context, null);
});
