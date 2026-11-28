/**
 * Phase 12 · T9/T10 — unit tests for buildDomSummary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDomSummary } from './summary.js';

function auditRecord(overrides = {}) {
	return {
		kind: 'dom-engine-audit',
		runId: 'r1', projectId: 'p1',
		scenarioId: 's1', url: 'https://x/a',
		moduleIds: ['snapshot', 'css_layout'],
		status: 'completed',
		modules: { snapshot: 'completed', css_layout: 'completed' },
		metrics: { snapshot: { elementCount: 120, interactiveCount: 14, formCount: 1, tagHistogram: { div: 40, p: 20 } }, css_layout: { viewport: '1280x720' } },
		reasons: {},
		artifacts: [], durationMs: 500, recordedAt: new Date().toISOString(),
		...overrides
	};
}

test('no audits → null (DOM Engine off — report stays byte-identical)', () => {
	assert.equal(buildDomSummary({ audits: [] }), null);
	assert.equal(buildDomSummary({}), null);
});

test('non-audit records are ignored, not counted', () => {
	assert.equal(buildDomSummary({ audits: [{ record: { kind: 'screenshot' } }, { record: null }] }), null);
});

test('aggregates pages, statuses and module statuses from the records', () => {
	const summary = buildDomSummary({
		audits: [
			{ record: auditRecord() },
			{ record: auditRecord({ scenarioId: 's1', url: 'https://x/b', status: 'partially-completed', modules: { snapshot: 'completed', css_layout: 'failed' }, reasons: { css_layout: 'boom' } }), artifactId: 'ART-1' }
		],
		moduleIds: ['snapshot', 'css_layout']
	});
	assert.equal(summary.pages, 2);
	assert.deepEqual(summary.statusCounts, { 'completed': 1, 'partially-completed': 1 });
	assert.equal(summary.moduleStatusCounts['css_layout:failed'], 1);
	assert.deepEqual(summary.moduleIds, ['snapshot', 'css_layout']);
	assert.equal(summary.structure.elements, 240);
	assert.equal(summary.structure.interactive, 28);
	assert.equal(summary.structure.forms, 2);
	assert.ok(summary.structure.topTags.div >= 40, 'top tags aggregated from real histograms');
	// The honest failure reason travels with the row.
	const failed = summary.rows.find(row => row.url === 'https://x/b');
	assert.equal(failed.modules.css_layout, 'failed');
	assert.equal(failed.reasons.css_layout, 'boom');
	assert.equal(failed.artifactId, 'ART-1');
});

test('duplicate (scenario, url) pairs collapse — one row per page run', () => {
	const summary = buildDomSummary({ audits: [
		{ record: auditRecord() },
		{ record: auditRecord(), artifactId: 'ART-2' }
	] });
	assert.equal(summary.pages, 1);
	assert.equal(summary.rows[0].artifactId, undefined, 'first record wins');
});

test('bounded: at most 30 page rows, 10 tags; totals still honest', () => {
	const audits = [];
	for (let i = 0; i < 40; i++) {
		audits.push({ record: auditRecord({ scenarioId: `s${i}`, url: `https://x/p${i}` }) });
	}
	const summary = buildDomSummary({ audits });
	assert.equal(summary.rows.length, 30);
	assert.equal(summary.pages, 30);
	assert.ok(Object.keys(summary.structure.topTags).length <= 10);
});

test('coverage reasons carried when provided (honest skip/selection reasons)', () => {
	const summary = buildDomSummary({
		audits: [{ record: auditRecord() }],
		coverageReasons: ['Full coverage — DOM Engine runs with all modules.']
	});
	assert.deepEqual(summary.coverageReasons, ['Full coverage — DOM Engine runs with all modules.']);
});
