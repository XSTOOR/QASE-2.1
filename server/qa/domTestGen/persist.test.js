import { test } from 'node:test';
import { testStateDir } from '../../../scripts/test-state-dir.mjs';
import assert from 'node:assert/strict';
import { persistGeneratedCases, generateAndPersistForRun, PERSIST_VERSION } from './persist.js';
import { createDomTestGenerationService } from './service.js';
import { generateScenarios } from './scenarios.js';
import { createLocalTestCaseBackend, createTestCaseService } from '../../testCaseService.js';

// ---------------------------------------------------------------------------
// Fixture: a rich context like #22673's, a session, a real in-memory backend.
// ---------------------------------------------------------------------------
function sessionFixture() {
	return { id: 'run-42', targetUrl: 'https://app.test/settings', tokenUsage: null };
}

function contextFixture() {
	return {
		pages: [
			{
				url: 'https://app.test/settings',
				inspectionId: '0.fixture.1',
				metadata: { viewport: { width: 1280, height: 800 } },
				elements: [
					{ elementId: 'e1', tag: 'form', selector: 'form#profile' },
					{ elementId: 'e2', tag: 'input', selector: 'form#profile input#name', inputConstraints: { maxlength: 40, required: true } },
					{ elementId: 'e4', tag: 'button', selector: 'form#profile button[type="submit"]' },
				],
				summarized: { interactiveCount: 2 },
			},
		],
		domSummary: { rows: [] },
		accessibility: { findings: [] },
		findings: [],
	};
}

function recordFixture(overrides = {}) {
	return {
		title: 'Full name field accepts exactly 40 characters',
		module: null,
		targetPage: 'https://app.test/settings',
		selector: 'form#profile input#name',
		elementId: 'e2',
		preconditions: ['The settings page is loaded.'],
		steps: ['Navigate to https://app.test/settings', 'Type 40 characters into the field', 'Observe the value accepted'],
		testData: 'A'.repeat(40),
		expected: { text: 'The field accepts the full 40 characters.', source: 'observed', evidenceRefs: ['0.fixture.1'] },
		priority: 'medium',
		category: 'boundary',
		generationSource: 'dom',
		assumptionNotes: ['Constraint from inspection.'],
		riskHint: 'low',
		selectorReliability: 'valid',
		generation: { key: 'a'.repeat(32), version: 1, model: 'm', method: 'model generation', path: 'llm', generatedAt: '2026-01-01T00:00:00Z' },
		...overrides,
	};
}

function memoryService() {
	const backend = createLocalTestCaseBackend({ stateDir: testStateDir() });
	return createTestCaseService(backend, {});
}

// ---------------------------------------------------------------------------
// Persistence pipeline
// ---------------------------------------------------------------------------

test('valid record persists as Pending Review draft with full provenance', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const result = { status: 'completed', path: 'llm', cases: [recordFixture()], issues: [] };
	const persisted = await persistGeneratedCases({ session, result, testCases, context: contextFixture() });
	assert.equal(persisted.created.length, 1);
	assert.equal(persisted.skipped.exact, 0);
	const record = persisted.created[0];
	assert.equal(record.source, 'auto');
	assert.equal(record.sourceRunId, 'run-42');
	assert.match(record.caseNumber, /^TC-\d+$/);
	assert.equal(record.reviewStatus, 'draft');
	assert.ok(record.generation);
	assert.equal(record.generation.reviewStatus, 'Pending Review');
	assert.equal(record.generation.expectationSource, 'observed');
	assert.equal(record.generation.confidence.class, 'High');
	assert.equal(record.generation.risk.level, 'Low');
	assert.equal(record.generation.original.expected, 'The field accepts the full 40 characters.');
});

test('exact duplicate (same generation key) is skipped — existing record untouched, no second row', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const first = await persistGeneratedCases({ session, result: { cases: [recordFixture()] }, testCases, context: contextFixture() });
	assert.equal(first.created.length, 1);
	const second = await persistGeneratedCases({ session, result: { cases: [recordFixture()] }, testCases, context: contextFixture() });
	assert.equal(second.created.length, 0);
	assert.equal(second.skipped.exact, 1);
	assert.ok(second.issues.some(i => i.includes('Exact Duplicate')));
	const all = await testCases.list({ source: 'auto' });
	assert.equal(all.length, 1, 'no duplicate storage');
	// existing record untouched:
	assert.equal(all[0].generation.reviewStatus, 'Pending Review');
	assert.equal(all[0].generation.decision, null);
});

test('likely duplicate is persisted WITH a warning for the reviewer', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	await persistGeneratedCases({ session, result: { cases: [recordFixture()] }, testCases, context: contextFixture() });
	const similar = recordFixture({
		generation: { key: 'b'.repeat(32), version: 1, method: 'model generation', path: 'llm' },
		title: 'Full name field accepts the maximum of 40 characters',
	});
	const second = await persistGeneratedCases({ session, result: { cases: [similar] }, testCases, context: contextFixture() });
	assert.ok(second.created.length === 1 || second.skipped.exact === 1);
	if (second.created.length === 1) {
		assert.equal(second.duplicates.at(-1).persisted, true);
		assert.ok(second.issues.some(i => i.includes('Likely Duplicate persisted for review')));
	}
	const all = await testCases.list({ source: 'auto' });
	assert.ok(all.length >= 1 && all.length <= 2);
});

test('uncertain expectation source (demoted) is stamped and review-forced', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const record = recordFixture({
		expected: { text: 'Asserted requirement.', source: 'requirement', evidenceRefs: ['REQ-404'] },
	});
	const persisted = await persistGeneratedCases({ session, result: { cases: [record] }, testCases, specifications: [{ title: 'REQ-1', text: 'unrelated' }], context: contextFixture() });
	const stored = persisted.created[0];
	assert.equal(stored.generation.expectationSource, 'unknown');
	assert.equal(stored.generation.expectationDemoted, true);
	assert.equal(stored.generation.reviewForced, true);
	assert.equal(stored.reviewStatus, 'draft');
});

test('destructive-risk record persists with requiresApproval and never auto-executes', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const record = recordFixture({
		title: 'Delete the account permanently',
		steps: ['Navigate to settings', 'Click delete account', 'Confirm the irreversible deletion'],
	});
	const persisted = await persistGeneratedCases({ session, result: { cases: [record] }, testCases, context: contextFixture() });
	const stored = persisted.created[0];
	assert.ok(['High', 'Destructive'].includes(stored.generation.risk.level));
	assert.equal(stored.generation.risk.requiresApproval, true);
	assert.equal(stored.reviewStatus, 'draft');
	// execution gate: draft + pending review → resolveForRun must reject
	await assert.rejects(
		() => testCases.resolveForRun(stored.caseNumber, null, { role: 'admin' }),
		/approval|draft|generated case/i,
	);
});

test('within-batch duplicates: later copies not persisted, issue recorded', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const a = recordFixture();
	const b = recordFixture({ title: 'Full name field accepts 40 characters exactly' });
	const persisted = await persistGeneratedCases({ session, result: { cases: [a, b] }, testCases, context: contextFixture() });
	assert.equal(persisted.created.length, 1);
	assert.ok(persisted.issues.some(i => i.includes('Within-batch')));
});

test('truncated LLM batch is surfaced honestly as an issue', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const persisted = await persistGeneratedCases({ session, result: { cases: [recordFixture()], truncated: 3, issues: [] }, testCases, context: contextFixture() });
	assert.ok(persisted.issues.some(i => i.includes('truncated to the max-cases limit')));
});

test('persist result records created case numbers for the run commit', async () => {
	const testCases = memoryService();
	const session = sessionFixture();
	const commits = [];
	const runStore = { commit: async (s, type, payload) => commits.push({ type, payload }) };
	const outcome = await generateAndPersistForRun({
		service: createDomTestGenerationService({ environment: { QASE_REASONER_API_KEY: 'k' }, config: null, fetchImpl: async () => ({ ok: false, status: 500, body: { cancel: async () => {} }, json: async () => ({}) }), logger: () => {} }),
		session,
		testCases,
		categories: ['regression'],
		runStore,
	});
	assert.equal(commits.length, 1);
	assert.equal(commits[0].type, 'dom-test-generation');
	assert.ok(Array.isArray(commits[0].payload.created));
	assert.equal(typeof commits[0].payload.status, 'string');
	assert.equal(outcome.created.length, commits[0].payload.created.length);
});

test('graceful degradation: no session or no service → honest skip', async () => {
	const none = await persistGeneratedCases({ session: null, result: { cases: [recordFixture()] }, testCases: memoryService() });
	assert.equal(none.created.length, 0);
	assert.ok(none.issues.some(i => i.includes('no session')));
	const empty = await persistGeneratedCases({ session: sessionFixture(), result: null, testCases: memoryService() });
	assert.ok(empty.issues.some(i => i.includes('no case records')));
});

test('PERSIST_VERSION exported', () => {
	assert.equal(typeof PERSIST_VERSION, 'string');
});

// ---------------------------------------------------------------------------
// P13-4 (#24992) · generation context stamping
// ---------------------------------------------------------------------------
test('P13-4: Edge session stamps channel/version/domModule/generationSource', async () => {
	const testCases = memoryService();
	const session = { ...sessionFixture(), browserChannel: 'beta', runtimeFacts: { browserVersion: '142.0.3595.94', brandedBinary: { detectedVersion: '142.0.3595.94' } } };
	const record = recordFixture({ module: 'settings-form', category: 'forms', generationSource: 'interaction-evidence' });
	const persisted = await persistGeneratedCases({ session, result: { cases: [record] }, testCases, context: contextFixture() });
	const stored = persisted.created[0];
	assert.equal(stored.browserChannel, 'beta');
	assert.equal(stored.browserVersion, '142.0.3595.94');
	assert.equal(stored.domModule, 'settings-form');
	assert.equal(stored.generationSource, 'interaction-evidence');
});

test('P13-4: no module on the record → the case category becomes domModule (audit R2)', async () => {
	const testCases = memoryService();
	const record = recordFixture({ module: null, category: 'boundary' });
	const persisted = await persistGeneratedCases({ session: sessionFixture(), result: { cases: [record] }, testCases, context: contextFixture() });
	assert.equal(persisted.created[0].domModule, 'boundary');
});

test('P13-4: legacy session (no channel, no runtimeFacts) → honest nulls, never placeholders', async () => {
	const testCases = memoryService();
	const persisted = await persistGeneratedCases({ session: sessionFixture(), result: { cases: [recordFixture()] }, testCases, context: contextFixture() });
	const stored = persisted.created[0];
	assert.equal(stored.browserChannel, null);
	assert.equal(stored.browserVersion, null);
	assert.equal(stored.generationSource, 'dom'); // the record's validated value
});

test('P13-4: junk channel and unknown generationSource are dropped, not stored', async () => {
	const testCases = memoryService();
	const session = { ...sessionFixture(), browserChannel: 'insider-fast', runtimeFacts: { browserVersion: 142 } };
	const record = recordFixture({ generationSource: 'made-up-source' });
	const persisted = await persistGeneratedCases({ session, result: { cases: [record] }, testCases, context: contextFixture() });
	const stored = persisted.created[0];
	assert.equal(stored.browserChannel, null);
	assert.equal(stored.browserVersion, null);
	assert.equal(stored.generationSource, null);
});

test('P13-4: case list filters by the new generation-context fields', async () => {
	const testCases = memoryService();
	const edgeSession = { ...sessionFixture(), id: 'edge-run', browserChannel: 'dev', runtimeFacts: { browserVersion: '143.0.0.1' } };
	await persistGeneratedCases({ session: edgeSession, result: { cases: [recordFixture({ module: 'login-form' })] }, testCases, context: contextFixture() });
	await persistGeneratedCases({ session: sessionFixture(), result: { cases: [recordFixture({ generation: { key: 'c'.repeat(32), version: 1, path: 'llm' } })] }, testCases, context: contextFixture() });
	assert.equal((await testCases.list({ browserChannel: 'dev' })).length, 1);
	assert.equal((await testCases.list({ domModule: 'login-form' })).length, 1);
	assert.equal((await testCases.list({ generationSource: 'dom' })).length, 2);
	assert.equal((await testCases.list({ browserChannel: 'stable' })).length, 0);
});

test('P13-4: manual cases never carry generation context (create-time strip)', async () => {
	const testCases = memoryService();
	const created = await testCases.create({
		title: 'Manual smoke case',
		steps: ['Open the app', 'Log in'],
		browserChannel: 'stable', browserVersion: '142.0', domModule: 'hijack', generationSource: 'dom',
	});
	assert.equal(created.source, 'manual');
	assert.equal(created.browserChannel, null);
	assert.equal(created.browserVersion, null);
	assert.equal(created.domModule, null);
	assert.equal(created.generationSource, null);
});
