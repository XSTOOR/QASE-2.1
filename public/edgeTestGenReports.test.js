/**
 * Phase 11 Edge (#24934) · edgeTestGenReports tests.
 *
 * Covers: the nine required sections render in order; absent sections say
 * "not recorded" instead of disappearing; per-category counts; element
 * mappings with revalidation statuses; coverage gaps; duplicate kinds;
 * review decisions; generation errors; evidence refs; NO execution
 * pass/fail anywhere in the report.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildEdgeGenerationReport, REPORT_SECTIONS, EDGE_TESTGEN_REPORT_VERSION } from './edgeTestGenReports.js';

function jobView(overrides = {}) {
	return {
		state: 'completed',
		result: { path: 'fallback', issues: ['Model output rejected once; fallback used.'], edge: { engine: 'edge', phaseEvidence: { networkRuntime: { present: true } } } },
		coverage: {
			totals: { elements: 24, interactive: 9, covered: 3, uncovered: 6 },
			elementGaps: [{ pageUrl: 'https://app.test/login', selector: 'a[href="/help"]', accessibleName: 'Help', suggestedCategories: ['navigation'] }],
			categoryGaps: [{ category: 'network-runtime', reason: 'No generated case although evidence exists.' }],
		},
		cases: [
			{ title: 'Email field accepts input', category: 'form-validation', expected: { evidenceRefs: ['0.edge-run.1'] } },
			{ title: 'Controls behave under Edge', category: 'edge-compat', expected: { evidenceRefs: ['0.edge-run.1'] } },
		],
		duplicates: [{ kind: 'Likely Duplicate', matches: ['TC-0042'] }],
		revalidation: [{ status: 'revalidated', mapping: { elementId: 'e1', selector: '#email' }, reason: null }],
		...overrides,
	};
}

test('report contains the nine required sections in order', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()] });
	assert.equal(REPORT_SECTIONS.length, 9);
	for (const header of [
		'## 1 · DOM inspection summary',
		'## 2 · AI analysis summary',
		'## 3 · Generated test cases',
		'## 4 · Element → test mappings',
		'## 5 · Coverage gaps',
		'## 6 · Duplicate analysis',
		'## 7 · QA review decisions',
		'## 8 · Generation errors',
		'## 9 · Evidence references',
	]) assert.ok(report.includes(header), `missing section: ${header}`);
	// Order check.
	const positions = ['## 1 ', '## 2 ', '## 3 ', '## 4 ', '## 5 ', '## 6 ', '## 7 ', '## 8 ', '## 9 '].map(h => report.indexOf(h));
	assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test('report: metrics from real data; per-category counts', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()] });
	assert.match(report, /Elements analyzed: 24/);
	assert.match(report, /Interactive elements identified: 9/);
	assert.match(report, /Total: 2/);
	assert.match(report, /- edge-compat: 1/);
	assert.match(report, /- form-validation: 1/);
	assert.match(report, /"Email field accepts input" \(form-validation\)/);
});

test('report: mappings, gaps, duplicates, decisions, errors, evidence', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()] });
	assert.match(report, /e1 — revalidated/);
	assert.match(report, /a\[href="\/help"\]/);
	assert.match(report, /network-runtime: No generated case although evidence exists\./);
	assert.match(report, /Likely Duplicate: 1/);
	assert.match(report, /TC-0042/);
	assert.match(report, /Model output rejected once; fallback used\./);
	assert.match(report, /- 0\.edge-run\.1/);
});

test('report: absent sections say "not recorded", never vanish', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [{ state: 'completed' }] });
	assert.match(report, /DOM inventory totals were not recorded/);
	assert.match(report, /No cases were generated\./);
	assert.match(report, /No element mappings were recorded/);
	assert.match(report, /No duplicate candidates were flagged\./);
	assert.match(report, /No review decisions were recorded yet/);
	assert.match(report, /No generation errors were recorded\./);
	assert.match(report, /No evidence references were recorded\./);
});

test('report: review decisions from a staged batch', () => {
	const batch = {
		items: [
			{ index: 0, reviewStatus: 'approved', reviewer: 'qa@example.test', record: { title: 'Email field' } },
			{ index: 1, reviewStatus: 'rejected', record: { title: 'Edge controls' } },
			{ index: 2, reviewStatus: 'pending_review', record: { title: 'Untouched' } },
		],
	};
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [], batch });
	assert.match(report, /"Email field" → approved \(by qa@example\.test\)/);
	assert.match(report, /"Edge controls" → rejected/);
	assert.doesNotMatch(report, /Untouched →/);
});

test('report: NEVER contains execution pass/fail', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()] });
	assert.match(report, /Generation metrics only/);
	assert.doesNotMatch(report, /\bpassed\b|\bfailed tests\b|pass rate|execution: pass/i);
	assert.equal(EDGE_TESTGEN_REPORT_VERSION, '1.0.0');
});

test('report: filter summary line', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()], filterSummary: 'category=edge-compat, browser=edge' });
	assert.match(report, /Filters applied: category=edge-compat, browser=edge/);
});

test('report: server-side filter matrix narrows the generated-cases section', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()], filters: { category: 'edge-compat' } });
	assert.match(report, /Report filters: category=edge-compat/);
	// Only the edge-compat case appears in the listing.
	assert.match(report, /"Controls behave under Edge" \(edge-compat\)/);
	assert.doesNotMatch(report, /"Email field accepts input" \(form-validation\)/);
	// The aggregates (DOM totals) are NOT filtered — they describe the run.
	assert.match(report, /Elements analyzed: 24/);
});

test('report: filters yielding an empty set say so honestly', () => {
	const report = buildEdgeGenerationReport({ runId: 'run-11', jobViews: [jobView()], filters: { category: 'responsive' } });
	assert.match(report, /No generated cases match the applied report filters\./);
	// Not the unfiltered empty message.
	assert.doesNotMatch(report, /No cases were generated\./);
});
