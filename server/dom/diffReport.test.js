'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDiffReport, DIFF_REPORT_FIELDS, DIFF_REPORT_VERSION } from './diffReport.js';
import { classifyChanges } from './changeClassify.js';
import { compareSnapshots } from './compare.js';

function element(overrides = {}) {
	return {
		nodeIndex: 0, frameId: 'main', backendNodeId: null, parentIndex: 0,
		nodeName: 'BUTTON', nodeType: 1, attributes: { id: 'btn' }, nodeValue: null,
		textValue: 'Save', inputValue: null, inputChecked: null,
		bounds: { x: 0, y: 0, width: 100, height: 50 },
		styles: { display: 'block' },
		...overrides,
	};
}

function snapshot(elements, { snapshotId = 'S1', documentURL = 'https://x.test/page' } = {}) {
	return { snapshotId, documents: [{ frameId: 'main', documentURL, title: 'T', elements }] };
}

test('report contains every field from the prompt field table (machine-checked)', () => {
	const comparison = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'btn' }, textValue: 'Save' })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'btn' }, textValue: 'Saved!' })], { snapshotId: 'S2' }),
	);
	const classification = classifyChanges(comparison.changes, { action: 'click #btn' });
	const report = buildDiffReport({ ...comparison, classification }, { projectId: 'P1', runId: 'R1', pageUrl: 'https://x.test/page', testStep: 'step 2' });
	for (const field of DIFF_REPORT_FIELDS) {
		assert.ok(field in report, `missing report field: ${field}`);
	}
	assert.equal(report.diffReportVersion, DIFF_REPORT_VERSION);
	assert.ok(Object.isFrozen(report));
});

test('report per-change detail carries the full detail row shape', () => {
	const comparison = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'btn' }, textValue: 'Save' })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'btn' }, textValue: 'Saved!' })], { snapshotId: 'S2' }),
	);
	const classification = classifyChanges(comparison.changes, { action: 'click #btn' });
	const report = buildDiffReport({ ...comparison, classification }, { projectId: 'P', runId: 'R', pageUrl: 'u', testStep: 's' });
	const detail = report.changes[0];
	for (const field of ['changeType', 'category', 'fingerprint', 'cssSelector', 'previousState', 'currentState', 'changedProperties', 'parentReference', 'frameId', 'previousSnapshotId', 'currentSnapshotId', 'classification', 'classificationReason', 'matchConfidence', 'appliedRules']) {
		assert.ok(field in detail, `missing per-change field: ${field}`);
	}
	assert.equal(detail.changeType, 'text-change');
	assert.equal(detail.category, 'text');
	assert.equal(detail.classification, 'expected');
});

test('summary lines are human-readable per category', () => {
	const comparison = compareSnapshots(
		snapshot([
			element({ nodeIndex: 1, attributes: { id: 'keep' }, textValue: 'A' }),
			element({ nodeIndex: 2, attributes: { id: 'gone' }, textValue: 'B' }),
		]),
		snapshot([
			element({ nodeIndex: 1, attributes: { id: 'keep' }, textValue: 'A' }),
			element({ nodeIndex: 3, attributes: { id: 'fresh' }, textValue: 'C' }),
		], { snapshotId: 'S2' }),
	);
	const classification = classifyChanges(comparison.changes, {});
	const report = buildDiffReport({ ...comparison, classification }, {});
	assert.ok(report.summaryLines.some(line => /element\(s\) removed/.test(line)), report.summaryLines.join(' | '));
	assert.ok(report.summaryLines.some(line => /element\(s\) added/.test(line)), report.summaryLines.join(' | '));
	for (const line of report.summaryLines) assert.ok(typeof line === 'string' && line.length > 0 && line.length < 300);
});

test('zero-diff report states it plainly', () => {
	const comparison = compareSnapshots(snapshot([element()]), snapshot([element()], { snapshotId: 'S2' }));
	const report = buildDiffReport(comparison, {});
	assert.equal(report.comparisonStatus, 'completed');
	assert.equal(report.changeCounts.total, 0);
	assert.ok(report.summaryLines.some(line => /No DOM differences/.test(line)));
	assert.ok(report.shortCircuited);
});

test('skipped comparison reports honestly with the reason', () => {
	const comparison = compareSnapshots(
		snapshot([element()], { documentURL: 'https://a.test/p' }),
		snapshot([element()], { snapshotId: 'S2', documentURL: 'https://b.test/q' }),
	);
	const report = buildDiffReport(comparison, { projectId: 'P', runId: 'R' });
	assert.equal(report.comparisonStatus, 'skipped');
	assert.match(report.reason, /unrelated documents/);
	assert.equal(report.changes.length, 0);
});

test('sensitive attribute values are redacted in previous/current state', () => {
	const comparison = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'secret-input', type: 'password', token: 'abc123' }, textValue: null, inputValue: null })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'secret-input', type: 'password', token: 'def456' }, textValue: null, inputValue: null })], { snapshotId: 'S2' }),
	);
	const classification = classifyChanges(comparison.changes, {});
	const report = buildDiffReport({ ...comparison, classification }, {});
	// token value changes: the report must never carry the literal secrets
	const serialized = JSON.stringify(report);
	assert.ok(!serialized.includes('abc123'));
	assert.ok(!serialized.includes('def456'));
	// and the token detail's values are redacted markers, never the secrets
	const attrChange = report.changes.find(c => c.changeType === 'attribute-change');
	assert.ok(attrChange, 'expected an attribute-change for the token delta');
	const tokenDetail = attrChange.details.find(d => d.attributeName === 'token');
	assert.equal(tokenDetail.previousValue, '••••••••');
	assert.equal(tokenDetail.newValue, '••••••••');
});

test('classification counts flow into the report', () => {
	const comparison = compareSnapshots(
		snapshot([element({ nodeIndex: 1, attributes: { id: 'b' }, textValue: 'x' })]),
		snapshot([element({ nodeIndex: 1, attributes: { id: 'b' }, textValue: 'y' })], { snapshotId: 'S2' }),
	);
	const classification = classifyChanges(comparison.changes, { action: 'click #b' });
	const report = buildDiffReport({ ...comparison, classification }, {});
	assert.equal(report.classificationCounts.expected, 1);
	assert.equal(report.classificationCounts.uncertain, 0);
});

test('failed comparison (missing input) reports comparisonStatus failed', () => {
	const report = buildDiffReport({ status: 'failed', reason: 'Comparison needs two snapshots.', changes: [], counts: { total: 0 } }, {});
	assert.equal(report.comparisonStatus, 'failed');
	assert.match(report.reason, /two snapshots/);
});
