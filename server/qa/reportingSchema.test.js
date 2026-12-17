/**
 * DAE F3 (#24621): strict validation tests for the versioned findings +
 * execution-report schemas. Accepts the REAL shapes emitted today (legacy
 * candidate rows, engine-validated rows) and rejects bad shapes loudly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFinding, validateExecutionReport, SCHEMA_VERSION, rejectionSummary } from './reportingSchema.js';

test('accepts the canonical candidate shape emitted by the findings funnel', () => {
	const candidate = {
		id: 'f-001', detector: 'layout/overlap', category: 'layout', severity: 'high',
		confidence: 0.9, title: 'Text overlaps button on hero', url: 'https://example.com/',
		selector: '.hero .cta', expected: 'No overlap', actual: 'Text overlaps button by 18px',
		evidence: 'ART-abc123', steps: ['Open home', 'Scroll to hero'], fix: 'Add spacing',
		artifactId: 'ART-abc123', ts: Date.now(), source: 'detector', fingerprint: 'fp-1'
	};
	const outcome = validateFinding(candidate);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.value.schemaVersion, SCHEMA_VERSION);
	assert.equal(outcome.value.title, candidate.title);
	assert.deepEqual(outcome.errors, []);
});

test('accepts a minimal legacy finding row (optional fields absent)', () => {
	const legacy = { id: 'f-002', detector: 'console', category: 'console', severity: 'low', title: 'Console warning', expected: '', actual: 'Deprecated API', ts: 1700000000000 };
	const outcome = validateFinding(legacy);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.value.schemaVersion, SCHEMA_VERSION);
});

test('rejects missing required fields with field-specific errors', () => {
	const outcome = validateFinding({ title: 'no id', category: 'layout', severity: 'high', expected: 'x', actual: 'y', ts: 1 });
	assert.equal(outcome.ok, false);
	const paths = outcome.errors.map(e => e.path);
	assert.ok(paths.includes('id'));
	assert.ok(!paths.includes('title'));
});

test('rejects bad enum values loudly (never coerced)', () => {
	const outcome = validateFinding({ id: 'x', detector: 'd', category: 'made-up', severity: 'extreme', title: 't', expected: 'e', actual: 'a', ts: Date.now() });
	assert.equal(outcome.ok, false);
	const paths = outcome.errors.map(e => e.path);
	assert.ok(paths.includes('category'));
	assert.ok(paths.includes('severity'));
});

test('rejects wrong types on optional fields (steps, confidence, evidenceRefs)', () => {
	const base = { id: 'x', detector: 'd', category: 'layout', severity: 'high', title: 't', expected: 'e', actual: 'a', ts: Date.now() };
	assert.equal(validateFinding({ ...base, steps: 'not-an-array' }).ok, false);
	assert.equal(validateFinding({ ...base, confidence: 1.5 }).ok, false);
	assert.equal(validateFinding({ ...base, evidenceRefs: [{ noId: true }] }).ok, false);
	assert.equal(validateFinding({ ...base, evidenceRefs: 'nope' }).ok, false);
});

test('accepts engine-tagged and cross-engine correlation rows', () => {
	const row = {
		id: 'f-3', detector: 'xb', category: 'network', severity: 'medium', title: 'Failed request',
		expected: '200', actual: '503', url: 'https://example.com/api', ts: Date.now(),
		engine: 'chromium', engines: ['chromium', 'firefox'], data: { pageTitle: 'Home' },
		evidenceRefs: [{ type: 'artifact', id: 'ART-1', ts: 1, matchedOn: ['url'] }],
		correlation: { clusterId: 'c1', signals: 2 }
	};
	const outcome = validateFinding(row);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.value.engine, 'chromium');
	assert.deepEqual(outcome.value.engines, ['chromium', 'firefox']);
});

test('rejects non-object input', () => {
	for (const bad of [null, undefined, 'string', 42, [], true]) {
		assert.equal(validateFinding(bad).ok, false);
	}
});

test('validateExecutionReport accepts a real run projection', () => {
	const report = {
		executionId: 'qa-abc', mode: 'qa', status: 'failed', target: 'https://example.com/',
		createdAt: Date.now(), counts: { total: 2, high: 1, medium: 1 }, coverage: { pages: 3, viewports: ['desktop'] },
		findings: [
			{ id: 'f1', detector: 'layout', category: 'layout', severity: 'high', title: 'A', expected: '', actual: 'x', ts: 1 },
			{ id: 'f2', detector: 'console', category: 'console', severity: 'medium', title: 'B', expected: '', actual: 'y', ts: 1 }
		],
		reports: [{ type: 'markdown', link: '/api/sessions/qa-abc/report.md' }],
		performance: { latency: { p50: 12, p95: 40, p99: 60, targetMs: 300 } },
		crossBrowser: { engines: ['chromium'] }
	};
	const outcome = validateExecutionReport(report);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.value.schemaVersion, SCHEMA_VERSION);
	assert.equal(outcome.value.findings.length, 2);
	assert.equal(outcome.value.findings[0].schemaVersion, SCHEMA_VERSION);
});

test('validateExecutionReport rejects a bad embedded finding with a nested path', () => {
	const report = {
		executionId: 'qa-abc', mode: 'qa', status: 'failed', target: 'https://example.com/',
		createdAt: Date.now(), findings: [{ id: 'f1', detector: 'd', category: 'nope', severity: 'high', title: 'A', expected: '', actual: 'x', ts: 1 }]
	};
	const outcome = validateExecutionReport(report);
	assert.equal(outcome.ok, false);
	assert.ok(outcome.errors.some(e => e.path === 'findings[0].category'));
});

test('validateExecutionReport rejects counts.total that does not match findings', () => {
	const report = {
		executionId: 'qa-abc', mode: 'qa', status: 'passed', target: 'https://example.com/',
		createdAt: Date.now(), counts: { total: 5 }, findings: []
	};
	const outcome = validateExecutionReport(report);
	assert.equal(outcome.ok, false);
	assert.ok(outcome.errors.some(e => e.path === 'counts.total'));
});

test('validateExecutionReport rejects missing required blocks and bad modes', () => {
	assert.equal(validateExecutionReport({}).ok, false);
	assert.equal(validateExecutionReport({ executionId: 'x', mode: 'other', status: 'running', target: 'https://x.com', createdAt: 1, findings: [] }).ok, false);
	const missingFindings = validateExecutionReport({ executionId: 'x', mode: 'qa', status: 'running', target: 'https://x.com', createdAt: 1 });
	assert.ok(missingFindings.errors.some(e => e.path === 'findings'));
});

test('validateExecutionReport checks performance latency percentile types', () => {
	const base = { executionId: 'x', mode: 'qa', status: 'running', target: 'https://x.com', createdAt: 1, findings: [] };
	assert.equal(validateExecutionReport({ ...base, performance: { latency: { p95: 'slow' } } }).ok, false);
	assert.equal(validateExecutionReport({ ...base, performance: { latency: { p95: 40, targetMs: 300 } } }).ok, true);
});

test('rejectionSummary produces a readable single line', () => {
	const outcome = validateFinding({ id: 'x', category: 'bad', severity: 'nope', expected: '', actual: '', ts: 'x' });
	const summary = rejectionSummary(outcome.errors);
	assert.ok(typeof summary === 'string' && summary.length > 0 && summary.includes('severity'));
});

test('round-trip: validation is idempotent (validated output re-validates clean)', () => {
	const candidate = {
		id: 'f-r', detector: 'layout/overlap', category: 'layout', severity: 'high', title: 'T',
		expected: 'E', actual: 'A', url: 'https://example.com/', ts: Date.now(), steps: ['a', 'b']
	};
	const first = validateFinding(candidate);
	assert.equal(first.ok, true);
	const second = validateFinding(first.value);
	assert.equal(second.ok, true);
	assert.deepEqual(second.value, first.value);
});
