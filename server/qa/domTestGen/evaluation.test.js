import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateGeneration, EVALUATION_VERSION } from './evaluation.js';

const usage = { calls: 1, inputTokens: 100, outputTokens: 40, totalTokens: 140 };

function madeRecord(overrides = {}) {
	return {
		caseNumber: 'TC-0001',
		generation: {
			category: 'functional',
			confidence: { score: 0.72, class: 'Medium', rationale: 'selector resolved; observed expectation' },
			expectationSource: 'observed',
			expectationDemoted: false,
			reviewForced: false,
			reviewStatus: 'Pending Review',
			risk: { level: 'Low', reasons: [], requiresApproval: false },
			resolution: { tier: 'id' },
			...overrides,
		},
	};
}

test('evaluateGeneration re-counts every metric from the persisted records', () => {
	const created = [
		madeRecord(),
		madeRecord({ category: 'form-validation', confidence: { score: 0.9, class: 'High', rationale: 'documented constraint' }, expectationSource: 'requirement', resolution: { tier: 'extension' } }),
		madeRecord({ confidence: { score: 0.3, class: 'Insufficient Evidence', rationale: 'no backing' }, expectationSource: 'unknown', reviewForced: true, expectationDemoted: true, resolution: { tier: null } }),
	];
	const result = {
		status: 'partially completed',
		path: 'llm',
		created,
		duplicates: [
			{ kind: 'Exact Duplicate', matches: ['TC-0009'], persisted: false },
			{ kind: 'Likely Duplicate', matches: ['TC-0010'], persisted: true },
			{ kind: 'Unique', matches: [], persisted: true },
		],
		skipped: { exact: 1 },
		issues: ['Record #4 rejected by schema validation (expected.text must not be empty.).', 'Likely Duplicate persisted for review: "X" resembles TC-0010 (similarity 0.85).'],
		counts: { accepted: 5, created: 3 },
		cases: created,
		invalidCount: 1,
		truncated: 0,
		usage,
		promptVersion: '1.0.0',
		scope: { runId: 'run-1', contextFingerprint: 'abc' },
	};

	const report = evaluateGeneration(result);

	assert.equal(report.version, EVALUATION_VERSION);
	assert.equal(report.status, 'partially completed');
	assert.equal(report.path, 'llm');
	assert.equal(report.promptVersion, '1.0.0');

	assert.equal(report.counts.generated, 5);
	assert.equal(report.counts.valid, 3);
	assert.equal(report.counts.invalid, 1);
	assert.equal(report.counts.exactDuplicates, 1);
	assert.equal(report.counts.likelyDuplicates, 1);
	// 3 created, 1 was listed as Unique in duplicates → unique = 2 remaining.
	assert.equal(report.counts.unique, 2);
	assert.equal(report.counts.requiresReview, 1);
	assert.equal(report.counts.pendingReview, 3);
	assert.equal(report.counts.demoted, 1);
	assert.equal(report.counts.failures, 0);

	assert.equal(report.byCategory['functional'], 2); // records 1+3 default category
	assert.equal(report.byCategory['form-validation'], 1);

	assert.equal(report.confidenceClasses['Medium'], 1);
	assert.equal(report.confidenceClasses['High'], 1);
	assert.equal(report.confidenceClasses['Insufficient Evidence'], 1);

	assert.equal(report.expectationSources['observed'], 1);
	assert.equal(report.expectationSources['requirement'], 1);
	assert.equal(report.expectationSources['unknown'], 1);

	assert.deepEqual(report.usage, usage);
	assert.ok(report.evaluatedAt);
	assert.equal(report.issues.length, 2);

	// Review outcomes are honestly NOT counted at generation time.
	assert.equal(report.review.approved, 0);
	assert.equal(report.review.rejected, 0);
	assert.ok(/not measurable at generation time/i.test(report.review.note));

	// Version stamps.
	assert.equal(report.generation.versions.evaluation, EVALUATION_VERSION);
	assert.equal(typeof report.generation.versions.schema, 'string');
});

test('quality dimensions: evidence-backed selectors, transparency, safety, burden', () => {
	const created = [
		madeRecord(), // id tier, transparent, Low risk
		madeRecord({ resolution: { tier: null }, risk: { level: 'High', reasons: ['delete'], requiresApproval: true } }), // unresolvable, High risk
		madeRecord({ confidence: { score: 0.4, class: 'Low', rationale: null } }), // rationale missing → not transparent
	];
	const result = { created, duplicates: [], skipped: { exact: 0 }, issues: [], counts: { created: 3 }, status: 'completed' };

	const report = evaluateGeneration(result);
	const dims = Object.fromEntries(report.dimensions.map(d => [d.name, d]));

	assert.equal(dims['evidence-backed selectors'].value, 0.67); // records 1+3 resolve; record 2 tier=null
	assert.equal(dims['confidence transparency'].value, 0.67);
	assert.deepEqual(dims['safety gating'].value, { High: 1, Low: 2 });
	assert.equal(dims['review burden'].value, 0);

	// Expectation-source distribution is a counting object, not a score.
	assert.deepEqual(dims['expectation-source distribution'].value, { observed: 3, claimBacked: 3, inferred: 0 });
	assert.equal(dims['schema validity'].value, 'not measured');
	assert.equal(dims['duplicate rate'].value, 0); // 3 unique created cases → measured zero, not 'not measured'
});

test('dimensions report "not measured" when no cases were created', () => {
	const report = evaluateGeneration({ status: 'skipped', created: [], duplicates: [], issues: ['No evidence available for even fallback scenarios.'], counts: { created: 0 } });
	const dims = Object.fromEntries(report.dimensions.map(d => [d.name, d]));
	for (const name of ['evidence-backed selectors', 'expectation-source distribution', 'schema validity', 'duplicate rate', 'review burden', 'confidence transparency']) {
		assert.equal(dims[name].value, 'not measured', name);
	}
	assert.equal(report.counts.pendingReview, 0);
	assert.equal(report.usage.calls, 0);
});

test('failures counted from failed status and model/persist issue lines', () => {
	const result = {
		status: 'failed',
		created: [],
		duplicates: [],
		skipped: { exact: 0 },
		issues: [
			'Model invocation failed: rate limit (HTTP 429).',
			'Could not persist "X": something broke.',
			'Unrelated informational issue.',
		],
	};
	const report = evaluateGeneration(result);
	assert.equal(report.counts.failures, 3); // 1 failed status + 1 model + 1 persist
	assert.equal(report.status, 'failed');
});

test('token-efficiency dimension appears only when the context supplies budget data', () => {
	const base = { created: [madeRecord()], duplicates: [], skipped: { exact: 0 }, issues: [], counts: { created: 1 }, status: 'completed' };

	const without = evaluateGeneration(base);
	assert.ok(!without.dimensions.some(d => d.name.startsWith('token efficiency')));

	const withContext = evaluateGeneration(base, { settings: { charBudget: 1000 }, usage: { characters: 250 } });
	const dim = withContext.dimensions.find(d => d.name.startsWith('token efficiency'));
	assert.ok(dim);
	assert.equal(dim.value, 0.25);
});

test('missing result fields degrade to honest zeros, never NaN or crashes', () => {
	const report = evaluateGeneration(null);
	assert.equal(report.status, 'unknown');
	assert.equal(report.counts.generated, 0);
	assert.equal(report.usage.totalTokens, 0);
	assert.deepEqual(report.dimensions.map(d => d.value.includes ? d.value : d.value), report.dimensions.map(d => d.value));
	// No numeric dimension may be NaN.
	for (const dim of report.dimensions) {
		if (typeof dim.value === 'number') assert.ok(Number.isFinite(dim.value), dim.name);
	}
});

test('truncated batch is surfaced in counts', () => {
	const report = evaluateGeneration({ created: [madeRecord()], duplicates: [], skipped: { exact: 0 }, issues: ['The model batch was truncated to the max-cases limit (2 record(s) beyond the limit were discarded).'], counts: { created: 1 }, truncated: 2, status: 'partially completed' });
	assert.equal(report.counts.truncated, 2);
});

test('evidence-backed selectors is non-zero for the real persisted shape (persist.js stamps generation.resolution.tier)', async () => {
	// Round-trip: a record with elementId flows through persistGeneratedCases
	// and the created record carries generation.resolution.tier — the
	// evaluation dimension must see it (regression guard for the reviewer
	// WARN that fixtures were masking a never-stamped field).
	const persist = await import('./persist.js');
	const created = [];
	const testCases = {
		async create(payload) {
			created.push(payload);
			return { caseNumber: `TC-${String(created.length).padStart(4, '0')}`, ...payload };
		},
		async list() { return []; },
	};
	const record = {
		title: 'Resolution round-trip',
		targetPage: '/x',
		selector: '#btn',
		elementId: 'el-7',
		steps: ['Go', 'Click'],
		expected: { text: 'Observed behavior', source: 'observed' },
		priority: 'medium',
		category: 'functional',
		generationSource: 'dom',
		preconditions: ['Precondition'],
	};
	const result = {
		status: 'completed',
		path: 'llm',
		cases: [record],
		issues: [],
		truncated: 0,
		validate: null,
	};
	const persisted = await persist.persistGeneratedCases({
		session: { id: 'run-res' },
		result,
		testCases,
		specifications: [],
		context: null,
	});
	assert.equal(persisted.created.length, 1);
	assert.equal(persisted.created[0].generation.resolution.tier, 'id');
	const report = evaluateGeneration({ ...result, ...persisted });
	const dim = report.dimensions.find(d => d.name === 'evidence-backed selectors');
	assert.equal(dim.value, 1);
});
