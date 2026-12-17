/**
 * Phase 11 Edge (#24932) · edgeJobs + edgeTraceability + edgeCoverage tests.
 *
 * Covers: the §14 job-state taxonomy incl. cancellation mid-flight (a
 * cancelled job never restarts — forward-only repo); duplicate-job
 * prevention (second request joins the in-flight promise); partial
 * completion when requested categories produce nothing; traceability —
 * stable elementId+fingerprint identity (NOT selector-only), stale
 * detection, removed elements, unverified pages, selector-moved, candidate
 * revalidation mapping to the dom_reference_changed vocabulary; coverage —
 * element/link/form/category/workflow/a11y gaps, hidden elements never
 * counted as gaps, evidence-gated category gaps.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeJobRunner, JOB_PHASES, EDGE_JOBS_VERSION } from './edgeJobs.js';
import { buildMappingForCandidate, revalidateMappings, revalidateCandidates, detectDomChanges, REVALIDATION_STATUSES } from './edgeTraceability.js';
import { analyzeCoverage, EDGE_COVERAGE_VERSION } from './edgeCoverage.js';

const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function sessionFixture(overrides = {}) {
	return {
		id: 'edge-job-session',
		runId: 'run-11',
		projectId: 'p-11',
		runtimeFacts: { launchedEngineId: 'edge', browserName: 'Microsoft Edge' },
		domIntelInspections: {
			'0.edge-job.1': {
				inspectionId: '0.edge-job.1',
				pageUrl: 'https://app.example.test/login',
				metadata: { browserName: 'Microsoft Edge', viewport: { width: 1280, height: 720 } },
				elements: [
					{ elementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'email', accessibleName: 'Email', fingerprint: 'fp-1', cssSelector: 'input[type="email"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true }, attributes: { name: 'email', required: 'required', maxlength: '80' } },
					{ elementId: 'e2', tagName: 'input', elementType: 'input', inputType: 'password', accessibleName: 'Password', fingerprint: 'fp-2', cssSelector: 'input[type="password"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
					{ elementId: 'e3', tagName: 'button', elementType: 'button', attributes: { type: 'submit' }, accessibleName: 'Log in', fingerprint: 'fp-3', cssSelector: 'button[type="submit"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
				],
			},
		},
		domInspections: [{ inspectionId: '0.edge-job.1' }],
		findings: [],
		...overrides,
	};
}

/** A stub Edge generation service that resolves deterministically. */
function stubService({ result = null, delay = 0 } = {}) {
	return {
		generateEdgeForRun: async () => {
			if (delay) await new Promise(resolve => setTimeout(resolve, delay));
			return result ?? defaultResult();
		},
	};
}

function defaultResult() {
	return {
		status: 'completed',
		path: 'fallback',
		cases: [
			{ title: 'Email field accepts input', targetPage: 'https://app.example.test/login', selector: 'input[type="email"]', elementId: 'e1', category: 'form-validation', expected: { text: 'The field accepts the input.', source: 'observed', evidenceRefs: ['0.edge-job.1'] } },
			{ title: 'Controls behave consistently under Microsoft Edge', targetPage: 'https://app.example.test/login', selector: 'button[type="submit"]', elementId: 'e3', category: 'edge-compat', browserScope: 'edge', expected: { text: 'The recorded controls remain usable.', source: 'observed', evidenceRefs: ['0.edge-job.1'] } },
		],
		issues: [],
		usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
		edge: { version: '1.0.0', engine: 'edge', phaseEvidence: { networkRuntime: { present: false, cycles: 0 } } },
		context: { pages: [{ url: 'https://app.example.test/login', inspectionId: '0.edge-job.1', engineId: 'edge', elements: [
			{ elementId: 'e1', tag: 'input', type: 'email', selector: 'input[type="email"]', fingerprint: 'fp-1', accessibleName: 'Email', inputConstraints: { required: true, maxlength: 80 }, interactionState: { visible: true, enabled: true } },
			{ elementId: 'e3', tag: 'button', type: 'button', selector: 'button[type="submit"]', fingerprint: 'fp-3', accessibleName: 'Log in', interactionState: { visible: true, enabled: true } },
		] }] },
	};
}

/** Fake aiRepo capturing forward-only transitions (mirrors 061 semantics). */
function fakeRepo() {
	const jobs = new Map();
	let nextId = 1;
	const transitions = [];
	return {
		transitions,
		async createGenerationJob() {
			const id = `job-${nextId++}`;
			jobs.set(id, 'pending');
			return id;
		},
		async updateGenerationJobStatus(id, status) {
			const from = jobs.get(id);
			if (!from) return null;
			const forward = { pending: ['running', 'completed', 'failed', 'cancelled'], running: ['completed', 'failed', 'cancelled'] };
			if (!(forward[from] ?? []).includes(status)) return from;
			jobs.set(id, status);
			transitions.push({ id, from, to: status });
			return status;
		},
	};
}

// ---------------------------------------------------------------------------
// Job lifecycle
// ---------------------------------------------------------------------------

test('job taxonomy: all 11 §14 states present in order', () => {
	assert.equal(JOB_PHASES.length, 11);
	assert.equal(JOB_PHASES[0], 'pending');
	assert.equal(JOB_PHASES[6], 'awaiting-qa-review');
	assert.deepEqual(JOB_PHASES.slice(7), ['completed', 'partially-completed', 'failed', 'cancelled']);
	assert.equal(EDGE_JOBS_VERSION, '1.0.0');
});

test('successful job walks the full state ladder and lands on completed', async () => {
	const repo = fakeRepo();
	const runner = createEdgeJobRunner({ service: stubService(), aiRepo: repo, logger: () => {} });
	const result = await runner.startEdgeGeneration({ session: sessionFixture(), redactor: red });
	assert.ok(result.ok);
	assert.equal(result.state, 'completed');
	const states = result.view.progress.map(p => p.state);
	assert.deepEqual(states, ['queued', 'analyzing-dom', 'generating-tests', 'validating-tests', 'checking-duplicates', 'awaiting-qa-review', 'completed']);
	assert.ok(result.jobId, 'DB job row created');
	// DB coarse status: pending → running → completed.
	assert.deepEqual(repo.transitions.map(t => t.to), ['running', 'completed']);
	// Coverage + revalidation ride the view.
	assert.ok(result.view.coverage);
	assert.ok(Array.isArray(result.view.revalidation));
	assert.equal(result.view.result.caseCount, 2);
});

test('cancellation mid-generation → cancelled, never restarts (forward-only)', async () => {
	const repo = fakeRepo();
	let resolveGeneration;
	const slowService = {
		generateEdgeForRun: () => new Promise((resolve) => { resolveGeneration = resolve; }),
	};
	const runner = createEdgeJobRunner({ service: slowService, aiRepo: repo, logger: () => {} });
	const runPromise = runner.startEdgeGeneration({ session: sessionFixture(), redactor: red });
	await new Promise(resolve => setTimeout(resolve, 20));
	const cancelled = runner.cancelEdgeJob('edge-job-session');
	assert.ok(cancelled, 'cancel returns a job handle, not a boolean');
	assert.equal(cancelled.aborted, true);
	resolveGeneration(defaultResult());
	const result = await runPromise;
	assert.equal(result.state, 'cancelled');
	assert.equal(result.view.state, 'cancelled');
	assert.deepEqual(repo.transitions.map(t => t.to), ['running', 'cancelled']);
	// Cancelled never restarts: a terminal write to running is a no-op.
	const restarted = await repo.updateGenerationJobStatus(result.jobId, 'running');
	assert.notEqual(restarted, 'running');
	assert.equal(restarted, 'cancelled');
});

test('duplicate job prevention: second concurrent request joins the in-flight job', async () => {
	let resolveGeneration;
	const slowService = {
		generateEdgeForRun: () => new Promise((resolve) => { resolveGeneration = resolve; }),
	};
	const runner = createEdgeJobRunner({ service: slowService, aiRepo: fakeRepo(), logger: () => {} });
	const first = runner.startEdgeGeneration({ session: sessionFixture(), redactor: red });
	await new Promise(resolve => setTimeout(resolve, 20));
	const secondPromise = runner.startEdgeGeneration({ session: sessionFixture(), redactor: red });
	// The second call joins the in-flight job WITHOUT resolving it — assert
	// deduplicated:true immediately, then resolve and let both settle.
	const second = await secondPromise;
	assert.equal(second.deduplicated, true);
	resolveGeneration(defaultResult());
	const firstResult = await first;
	assert.equal(firstResult.state, 'completed');
	assert.equal(second.jobId, firstResult.jobId);
	assert.equal(runner.inFlightCount(), 0);
});

test('missing requested categories → partially-completed, never silent', async () => {
	const runner = createEdgeJobRunner({ service: stubService(), aiRepo: fakeRepo(), logger: () => {} });
	const result = await runner.startEdgeGeneration({
		session: sessionFixture(), redactor: red,
		categories: ['functional', 'form-validation', 'edge-compat', 'network-runtime'],
	});
	// network-runtime produced nothing (no Phase 10 evidence) → partial.
	assert.equal(result.state, 'partially-completed');
	assert.ok(result.view.progress.some(p => p.state === 'partially-completed'));
});

test('§8 duplicates: against-existing classification rides the view with the STAGING vocabulary', async () => {
	// The existing store holds an EXACT copy of the first candidate: identical
	// title, expected, steps → 'Exact Duplicate' with the stored case number.
	const session = sessionFixture();
	const exactSteps = ['Navigate to the login page', 'Enter a valid email address'];
	const service = stubService({
		result: {
			...defaultResult(),
			cases: [
				{ ...defaultResult().cases[0], steps: exactSteps },
				{ ...defaultResult().cases[1], steps: exactSteps },
			],
		},
	});
	const existingStore = {
		list: async (filter) => (filter?.source === 'auto' && filter?.sourceRunId ? [] : [
			{
				caseNumber: 'TC-9001',
				title: 'Email field accepts input',
				sourceUrl: 'https://app.example.test/login',
				domTarget: { cssSelector: 'input[type="email"]', fingerprint: 'fp-1' },
				steps: exactSteps,
				expected: { text: 'The field accepts the input.', source: 'observed' },
			},
		]),
	};
	const runner = createEdgeJobRunner({ service, aiRepo: fakeRepo(), logger: () => {} });
	const result = await runner.startEdgeGeneration({
		session, redactor: red, existingCasesService: existingStore,
	});
	assert.equal(result.state, 'completed');
	const duplicates = result.view.duplicates;
	assert.ok(Array.isArray(duplicates), 'duplicate reports ride the job view');
	// The view uses the STAGING vocabulary (kind) + phase vocabulary (classification).
	for (const duplicate of duplicates) {
		assert.ok(['Exact Duplicate', 'Likely Duplicate', 'Related Scenario', 'Requires Review'].includes(duplicate.kind));
		assert.ok(['exact', 'likely', 'related', 'requires-review'].includes(duplicate.classification));
		assert.ok(Number.isInteger(duplicate.index) && duplicate.index >= 0, 'index is the ORIGINAL candidate index');
	}
	// The stored exact duplicate is classified against the existing store.
	const exact = duplicates.find(d => d.kind === 'Exact Duplicate');
	assert.ok(exact, 'an exact duplicate against the store is reported');
	assert.deepEqual(exact.matches, ['TC-9001']);
	assert.equal(exact.source, 'existing-store');
	// The candidate index refers to a real case in the view (staging seam).
	assert.ok(result.view.cases[exact.index]?.title, 'the duplicate index resolves to a viewable case');
});

test('§8 duplicates: existing-store failure degrades honestly (issue recorded, no invented matches)', async () => {
	const failingStore = { list: async () => { throw new Error('store unavailable'); } };
	const runner = createEdgeJobRunner({ service: stubService(), aiRepo: fakeRepo(), logger: () => {} });
	const result = await runner.startEdgeGeneration({
		session: sessionFixture(), redactor: red, existingCasesService: failingStore,
	});
	assert.equal(result.state, 'completed');
	assert.ok(result.view.result.issues.some(i => /existing-case retrieval failed/i.test(String(i))));
	// No invented duplicate entries: only within-batch (if any), no fabricated store matches.
	for (const duplicate of result.view.duplicates ?? []) {
		assert.notEqual(duplicate.source, 'existing-store');
	}
});


test('context failure fails closed without a DB job row (local mode)', async () => {
	const failing = {
		generateEdgeForRun: async () => ({ status: 'failed', path: null, cases: [], issues: ['x'], error: { code: 'DOM_CONTEXT_NO_SESSION', message: 'no session' } }),
	};
	const runner = createEdgeJobRunner({ service: failing, logger: () => {} });
	const result = await runner.startEdgeGeneration({ session: sessionFixture(), redactor: red });
	assert.equal(result.state, 'failed');
	assert.equal(result.jobId, null);
});

// ---------------------------------------------------------------------------
// Traceability
// ---------------------------------------------------------------------------

const traceContext = () => ({
	pages: [{
		url: 'https://app.test/login',
		inspectionId: 'i1',
		engineId: 'edge',
		elements: [
			{ elementId: 'e1', tag: 'input', type: 'email', selector: '#email', fingerprint: 'fp1', interactionState: { visible: true, enabled: true }, inputConstraints: { required: true } },
			{ elementId: 'e2', tag: 'button', type: 'button', selector: 'button[type="submit"]', fingerprint: 'fp2', accessibleName: 'Log in', interactionState: { visible: true, enabled: true } },
		],
	}],
});

test('buildMappingForCandidate: elementId + fingerprint identity, never selector-only', () => {
	const mapping = buildMappingForCandidate(
		{ elementId: 'e1', selector: '#email', targetPage: 'https://app.test/login', browserScope: 'edge' },
		{ context: traceContext(), edge: { engine: 'edge' } },
	);
	assert.equal(mapping.elementId, 'e1');
	assert.equal(mapping.fingerprint, 'fp1');
	assert.equal(mapping.inspectionId, 'i1');
	assert.equal(mapping.pageUrl, 'https://app.test/login');
	assert.equal(mapping.browserScope, 'edge');
});

test('stale fingerprint → stale with explanation (DOM changed)', () => {
	const mappings = [{ pageUrl: 'https://app.test/login', elementId: 'e1', selector: '#email', fingerprint: 'fp1-old' }];
	const results = revalidateMappings(mappings, traceContext());
	assert.equal(results[0].status, 'stale');
	assert.match(results[0].reason, /fingerprint/);
});

test('removed element → removed; uninspected page → unverified (honest)', () => {
	const mappings = [
		{ pageUrl: 'https://app.test/login', elementId: 'gone', selector: '#gone', fingerprint: 'fpX' },
		{ pageUrl: 'https://app.test/elsewhere', elementId: 'e1', selector: '#email', fingerprint: 'fp1' },
	];
	const results = revalidateMappings(mappings, traceContext());
	assert.equal(results[0].status, 'removed');
	assert.equal(results[1].status, 'unverified');
});

test('same fingerprint, changed selector → selector_moved (identity survives redesign)', () => {
	const mappings = [{ pageUrl: 'https://app.test/login', elementId: 'e1', selector: '#old-email', fingerprint: 'fp1' }];
	const results = revalidateMappings(mappings, traceContext());
	assert.equal(results[0].status, 'selector_moved');
	assert.match(results[0].reason, /selector changed/);
});

test('exact match → revalidated; REVALIDATION_STATUSES frozen vocabulary', () => {
	const mappings = [{ pageUrl: 'https://app.test/login', elementId: 'e2', selector: 'button[type="submit"]', fingerprint: 'fp2' }];
	const results = revalidateMappings(mappings, traceContext());
	assert.equal(results[0].status, 'revalidated');
	assert.deepEqual(REVALIDATION_STATUSES, ['revalidated', 'selector_moved', 'stale', 'removed', 'unresolved', 'unverified']);
});

test('candidate revalidation: stale candidate → dom_reference_changed (shared vocabulary)', () => {
	const candidates = [{ elementId: 'e1', selector: '#email', targetPage: 'https://app.test/login', fingerprint: 'fp1-old' }];
	const results = revalidateCandidates(candidates, traceContext());
	assert.equal(results[0].status, 'dom_reference_changed');
	assert.ok(results[0].issues.length >= 1);
});

test('detectDomChanges feeds markDomMappingsStale inputs (pageUrl + current fingerprint)', () => {
	const mappings = [{ pageUrl: 'https://app.test/login', elementId: 'e1', selector: '#email', fingerprint: 'fp1-old' }];
	const changes = detectDomChanges(traceContext(), mappings);
	assert.equal(changes.changed.length, 1);
	assert.equal(changes.changed[0].fingerprint, 'fp1');
	assert.equal(changes.changed[0].pageUrl, 'https://app.test/login');
	assert.equal(changes.unchanged, 0);
});

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

const coverageContext = () => ({
	pages: [{
		url: 'https://app.test/login',
		inspectionId: 'i1',
		engineId: 'edge',
		metadata: { browser: 'Microsoft Edge', viewport: { width: 1280, height: 720 } },
		elements: [
			{ elementId: 'e1', tag: 'input', type: 'email', selector: '#email', accessibleName: 'Email', fingerprint: 'fp1', interactionState: { visible: true, enabled: true }, inputConstraints: { required: true, maxlength: 80 } },
			{ elementId: 'e2', tag: 'button', type: 'button', selector: 'button[type="submit"]', accessibleName: 'Log in', fingerprint: 'fp2', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e3', tag: 'a', type: 'link', selector: 'a[href="/help"]', accessibleName: 'Help', fingerprint: 'fp3', href: 'https://app.test/help', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e4', tag: 'input', type: 'hidden', selector: 'input[type="hidden"]', fingerprint: 'fp4', interactionState: { visible: false } },
		],
	}],
	accessibility: { findings: [{ rule: 'label', title: 'No label', severity: 'critical', selector: '#email', wcag: ['1.3.1'] }] },
});

test('coverage: hidden elements are not gaps; uncovered interactive elements are', () => {
	const result = analyzeCoverage({ context: coverageContext(), edge: { engine: 'edge' }, candidates: [] });
	assert.equal(result.totals.interactive, 3); // hidden input excluded
	assert.equal(result.totals.covered, 0);
	assert.equal(result.totals.uncovered, 3);
	assert.equal(result.elementGaps.length, 3);
	// The link gap lists the help link with navigation suggested.
	const helpGap = result.elementGaps.find(g => g.selector === 'a[href="/help"]');
	assert.ok(helpGap.suggestedCategories.includes('navigation'));
	// The constrained field suggests boundary + form-validation.
	const emailGap = result.elementGaps.find(g => g.selector === '#email');
	assert.ok(emailGap.suggestedCategories.includes('boundary'));
});

test('coverage: candidates covering an element remove its gap (per-page)', () => {
	const candidates = [{ targetPage: 'https://app.test/login', selector: '#email', category: 'form-validation' }];
	const result = analyzeCoverage({ context: coverageContext(), edge: { engine: 'edge' }, candidates });
	assert.equal(result.totals.covered, 1);
	assert.equal(result.elementGaps.length, 2);
	assert.ok(!result.elementGaps.some(g => g.selector === '#email'));
});

test('coverage: category gaps are evidence-gated (network-runtime only when Phase 10 present)', () => {
	const candidates = [{ targetPage: 'https://app.test/login', selector: '#email', category: 'form-validation' }];
	const withEvidence = analyzeCoverage({ context: coverageContext(), edge: { engine: 'edge', phaseEvidence: { networkRuntime: { present: true } } }, candidates, requestedCategories: ['form-validation', 'network-runtime', 'edge-compat'] });
	assert.ok(withEvidence.categoryGaps.some(g => g.category === 'network-runtime'));
	assert.ok(withEvidence.categoryGaps.some(g => g.category === 'edge-compat'));
	const withoutEvidence = analyzeCoverage({ context: coverageContext(), edge: { engine: 'chromium', phaseEvidence: { networkRuntime: { present: false } } }, candidates, requestedCategories: ['form-validation', 'network-runtime', 'edge-compat'] });
	assert.ok(!withoutEvidence.categoryGaps.some(g => g.category === 'network-runtime'));
	assert.ok(!withoutEvidence.categoryGaps.some(g => g.category === 'edge-compat'));
	assert.ok(!withoutEvidence.categoryGaps.some(g => g.category === 'form-validation'), 'covered category is not a gap');
});

test('coverage: a11y violations uncovered by an accessibility case are gaps', () => {
	const without = analyzeCoverage({ context: coverageContext(), edge: { engine: 'edge' }, candidates: [] });
	assert.equal(without.a11yGaps.length, 1);
	assert.equal(without.a11yGaps[0].rule, 'label');
	const with_ = analyzeCoverage({ context: coverageContext(), edge: { engine: 'edge' }, candidates: [{ targetPage: 'https://app.test/login', selector: '#email', category: 'accessibility' }] });
	assert.equal(with_.a11yGaps.length, 0);
});

test('coverage: form gap when a form field has no coverage', () => {
	const context = coverageContext();
	context.pages[0].elements.push({ elementId: 'f1', tag: 'form', type: 'form', selector: 'form#login', fingerprint: 'fp-f', interactionState: { visible: true, enabled: true } });
	context.pages[0].elements[0].parentElementId = 'f1';
	const result = analyzeCoverage({ context, edge: { engine: 'edge' }, candidates: [{ targetPage: 'https://app.test/login', selector: 'button[type="submit"]', category: 'functional' }] });
	const loginFormGap = result.formGaps.find(g => g.formSelector === 'form#login');
	assert.ok(loginFormGap, 'form#login listed as a gap');
	assert.ok(loginFormGap.uncoveredFields.some(f => f.selector === '#email'));
});

test('coverage version stamp', () => {
	assert.equal(EDGE_COVERAGE_VERSION, '1.0.0');
	const result = analyzeCoverage({ context: { pages: [] }, candidates: [] });
	assert.equal(result.version, '1.0.0');
	assert.equal(result.totals.elements, 0);
});
