/**
 * Unit tests for the DOM Engine inspection record model (Phase 3.1).
 * Pure data-layer tests: no browser, no CDP.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	INSPECTION_VERSION, INSPECTION_STATUS, newInspectionId,
	createInspectionRecord, createInspectionSummary,
} from './inspection.js';

const base = () => ({
	projectId: 'PRJ-1', runId: 'RUN-9', pageUrl: 'https://example.org/x',
	frameId: 'main', inspectionId: '0.RUN-9.1', elementId: 'el-1',
	parentElementId: null, tagName: 'button', elementType: 'button',
	attributes: { id: 'go' }, text: 'Go', cssSelector: '#go',
	xpathSelector: '//*[@id="go"]', rect: { x: 0, y: 0, width: 10, height: 10 },
	fingerprint: 'a'.repeat(32), fingerprintConfidence: 'high',
	visibilityState: 'visible', interactionState: { visible: true, enabled: true },
	selectorReliability: { score: 0.9 },
	selectorStatuses: { css: { status: 'valid-unique' }, xpath: { status: 'valid-unique' }, combined: 'valid-unique' },
	// Phase 04 (#22498): context tree membership — additive required fields.
	contextId: 'ctx-page-1', parentContextId: null,
	inspectionStatus: 'completed',
	timestamp: new Date().toISOString(),
});

test('record factory produces a frozen record with all spec-table fields and the version stamp', () => {
	const record = createInspectionRecord(base());
	assert.equal(record.inspectionVersion, INSPECTION_VERSION);
	for (const field of ['projectId', 'runId', 'pageUrl', 'frameId', 'inspectionId', 'elementId',
		'parentElementId', 'tagName', 'elementType', 'attributes', 'text', 'cssSelector',
		'xpathSelector', 'fingerprint', 'fingerprintConfidence', 'rect', 'visibilityState', 'interactionState', 'selectorReliability', 'selectorStatuses',
		'contextId', 'parentContextId',
		'inspectionStatus', 'timestamp']) assert.ok(field in record, `missing ${field}`);
	assert.ok(Object.isFrozen(record));
});

test('record factory accepts every documented status, rejects unknown statuses', () => {
	for (const status of Object.values(INSPECTION_STATUS)) {
		assert.equal(createInspectionRecord({ ...base(), inspectionStatus: status }).inspectionStatus, status);
	}
	assert.throws(() => createInspectionRecord({ ...base(), inspectionStatus: 'mostly done' }), /Unknown inspection status/);
});

test('record factory rejects missing and mistyped fields', () => {
	for (const field of Object.keys(base())) {
		const broken = base();
		delete broken[field];
		assert.throws(() => createInspectionRecord(broken), new RegExp(`field ${field}`), `missing ${field}`);
	}
	assert.throws(() => createInspectionRecord({ ...base(), rect: 'box' }), /field rect/);
	assert.throws(() => createInspectionRecord({ ...base(), parentElementId: 7 }), /parentElementId/);
	// Phase 03 (#22427): fingerprint fields are typed — null allowed (engine
	// pass could not run), undefined is not.
	assert.throws(() => createInspectionRecord({ ...base(), fingerprint: undefined }), /field fingerprint/);
	assert.throws(() => createInspectionRecord({ ...base(), fingerprint: 42 }), /field fingerprint/);
	assert.equal(createInspectionRecord({ ...base(), fingerprint: null, fingerprintConfidence: null }).fingerprint, null);
	// Phase 03 (#22428): selectorStatuses is required — a record without the
	// six-status view cannot be stored as if it were validated.
	assert.throws(() => createInspectionRecord({ ...base(), selectorStatuses: undefined }), /field selectorStatuses/);
	assert.throws(() => createInspectionRecord({ ...base(), selectorStatuses: 'valid' }), /field selectorStatuses/);
	// Phase 04 (#22498): context fields are typed — parentContextId accepts
	// string | null; contextId must be a non-empty string.
	assert.throws(() => createInspectionRecord({ ...base(), contextId: undefined }), /field contextId/);
	assert.throws(() => createInspectionRecord({ ...base(), contextId: 7 }), /field contextId/);
	assert.throws(() => createInspectionRecord({ ...base(), parentContextId: 7 }), /parentContextId/);
	assert.equal(createInspectionRecord({ ...base(), parentContextId: 'ctx-frame-2' }).parentContextId, 'ctx-frame-2');
	// restricted/detached are legitimate record statuses now (context-derived).
	assert.equal(createInspectionRecord({ ...base(), inspectionStatus: 'restricted' }).inspectionStatus, 'restricted');
	assert.equal(createInspectionRecord({ ...base(), inspectionStatus: 'detached' }).inspectionStatus, 'detached');
});

test('summary factory validates required fields and honest counts', () => {
	const summary = createInspectionSummary({
		projectId: 'PRJ-1', runId: 'RUN-9', pageUrl: 'https://example.org/x', frameId: 'main',
		inspectionId: '0.RUN-9.1', inspectionStatus: 'partially completed',
		timestamp: new Date().toISOString(), elementCount: 5, counts: { completed: 4, failed: 1 },
	});
	assert.equal(summary.elementCount, 5);
	assert.equal(summary.counts.completed, 4);
	const bad = { projectId: 'P', runId: 'R', pageUrl: 'u', frameId: 'f', inspectionId: 'i', inspectionStatus: 'completed', timestamp: 't' };
	assert.throws(() => createInspectionSummary(bad), /elementCount/);
	assert.throws(() => createInspectionSummary({ ...bad, elementCount: 5 }), /counts/);
	assert.throws(() => createInspectionSummary({ ...bad, elementCount: 5, counts: { completed: 5, weird: 2 } }), /must be a documented status/);
	assert.throws(() => createInspectionSummary({ ...bad, elementCount: 5, counts: { completed: 'x' } }), /non-negative integer/);
});

test('newInspectionId slugs the run id and sequences', () => {
	assert.equal(newInspectionId('RUN 9/beta!', 3), '0.RUN9beta.3');
	assert.equal(newInspectionId('', 0), '0.run.0');
});
