/**
 * Phase 09 Edge P1 (#24365) — severity taxonomy + history brand fields.
 *
 * Informational severity: DYNAMIC_SEVERITY includes it, maps to QA
 * candidate 'info', and history records carry brand identity fields.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DYNAMIC_SEVERITY, DYNAMIC_SEVERITY_MAP, DYNAMIC_PRIORITY_MAP, classifyDynamicObservation } from './classify.js';
import { toHistoryRecords } from './history.js';

test('severity: Informational is a first-class dynamic severity mapping to QA info', () => {
	assert.ok(DYNAMIC_SEVERITY.includes('Informational'));
	assert.equal(DYNAMIC_SEVERITY_MAP.Informational, 'info');
	assert.equal(DYNAMIC_PRIORITY_MAP.Informational, 'low');
	// the existing four are unchanged
	assert.deepEqual(
		Object.keys(DYNAMIC_SEVERITY_MAP).filter(k => k !== 'Informational'),
		['Critical', 'High', 'Medium', 'Low']
	);
});

test('severity: Informational severityHint on a defect is respected (spec wants 5 severities on findings)', () => {
	const record = classifyDynamicObservation({
		source: 'mutation',
		details: { defectKind: 'layout-shift', severityHint: 'Informational' },
	});
	assert.equal(record.severity, 'Informational');
	assert.equal(record.priority, 'low');
});

test('history: records carry brand identity from runContext (null when plain engine run)', () => {
	const [plain] = toHistoryRecords({
		runId: 'r1', projectId: 'p1', pageUrl: 'https://x.test/',
		classifications: [{ dynamicClass: 'Informational', reason: 'obs', source: 'spa' }],
		runContext: { browserEngine: 'chromium', browserVersion: '120' },
	}).records;
	assert.equal(plain.browserEngine, 'chromium');
	assert.equal(plain.browserName, null);
	assert.equal(plain.browserBrand, null);
	assert.equal(plain.brandFallback, false);

	const [branded] = toHistoryRecords({
		runId: 'r2', projectId: 'p1', pageUrl: 'https://x.test/',
		classifications: [{ dynamicClass: 'Informational', reason: 'obs', source: 'spa' }],
		runContext: {
			browserEngine: 'chromium', browserVersion: '120.0.2',
			browserName: 'Microsoft Edge 120.0.2', browserBrand: 'edge', brandFallback: false,
		},
	}).records;
	assert.equal(branded.browserName, 'Microsoft Edge 120.0.2');
	assert.equal(branded.browserBrand, 'edge');
	assert.equal(branded.brandFallback, false);

	const [fallback] = toHistoryRecords({
		runId: 'r3', projectId: 'p1', pageUrl: 'https://x.test/',
		classifications: [{ dynamicClass: 'Informational', reason: 'obs', source: 'spa' }],
		runContext: {
			browserEngine: 'chromium',
			browserName: 'Microsoft Edge (fallback: bundled Chromium engine — launch failed)',
			browserBrand: null, brandFallback: true,
		},
	}).records;
	assert.equal(fallback.browserBrand, null);
	assert.equal(fallback.brandFallback, true);
});
