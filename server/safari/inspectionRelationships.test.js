/**
 * Safari DOM Phase 04 — Relationship model, error handler & report service
 * tests (#23656). LABELED FAKES only; live Safari validation deferred
 * (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDocumentRelationships, renderRelationshipTree, DOCUMENT_KIND } from './documentRelationships.js';
import { createInspectionError, classifyInspectionError, INSPECTION_ERROR_TYPE } from './inspectionErrorHandler.js';
import { createInspectionReport } from './inspectionReport.js';

function frameResult(overrides = {}) {
	return {
		frameId: 'safari-frame-1',
		frameKey: 'document/frame0',
		parentFrameKey: null,
		accessStatus: 'inspected',
		reason: null,
		documentUrl: 'https://app.example.test/embed',
		elementCount: 12,
		...overrides
	};
}

test('buildDocumentRelationships: main doc + frames + shadow roots with parent links (REL-001)', () => {
	const model = buildDocumentRelationships({
		mainDocumentUrl: 'https://app.example.test/page',
		frameResults: [
			frameResult(),
			frameResult({ frameId: 'safari-frame-2', frameKey: 'document/frame0/frame1', parentFrameKey: 'document/frame0' }),
			frameResult({ frameId: 'safari-frame-3', frameKey: 'document/frame:x', accessStatus: 'cross-origin-restricted', reason: 'browser security restriction', documentUrl: null, elementCount: 0 })
		],
		shadowHosts: [
			{ hostElementId: 'h1', hostContextId: 'document', shadowContextId: 'document/shadow', nested: false, elementCount: 3 },
			{ hostElementId: 'h2', hostContextId: 'document/frame0', shadowContextId: 'document/frame0/shadow', nested: false, elementCount: 2 }
		]
	});
	const byId = new Map(model.nodes.map(n => [n.id, n]));
	assert.equal(byId.get('main-document').kind, DOCUMENT_KIND.DOCUMENT);
	assert.equal(byId.get('frame:document/frame0').kind, DOCUMENT_KIND.IFRAME_DOCUMENT);
	assert.equal(byId.get('shadow:document/shadow').kind, DOCUMENT_KIND.SHADOW_ROOT);
	// Parent links.
	assert.equal(byId.get('frame:document/frame0').parentId, 'main-document');
	assert.equal(byId.get('frame:document/frame0/frame1').parentId, 'frame:document/frame0');
	assert.equal(byId.get('shadow:document/shadow').parentId, 'main-document');
	assert.equal(byId.get('shadow:document/frame0/shadow').parentId, 'frame:document/frame0');
	assert.equal(model.danglingReferences.length, 0);
});

test('buildDocumentRelationships: JSON-serializable with no circular references', () => {
	const model = buildDocumentRelationships({
		frameResults: [frameResult()],
		shadowHosts: [{ hostContextId: 'document', shadowContextId: 'document/shadow' }]
	});
	assert.doesNotThrow(() => JSON.stringify(model));
	const parsed = JSON.parse(JSON.stringify(model));
	assert.equal(parsed.nodeCount, model.nodeCount);
});

test('buildDocumentRelationships: missing parent (dangling) is flagged, never fabricated', () => {
	const model = buildDocumentRelationships({
		frameResults: [frameResult({ parentFrameKey: 'document/frame-missing' })]
	});
	assert.ok(model.danglingReferences.length >= 1, 'dangling reference recorded');
	assert.ok(model.danglingReferences[0].missingParent, 'names the missing parent');
});

test('buildDocumentRelationships: empty inputs produce a valid minimal model', () => {
	const model = buildDocumentRelationships({});
	assert.equal(model.nodeCount, 1, 'main document only');
	assert.equal(model.nodes[0].id, 'main-document');
});

test('renderRelationshipTree shows cross-origin boundary as Content Not Accessible', () => {
	const model = buildDocumentRelationships({
		frameResults: [
			frameResult(),
			frameResult({ frameId: 'f-x', frameKey: 'document/frame:x', accessStatus: 'cross-origin-restricted', reason: 'cross-origin', documentUrl: null, elementCount: 0 })
		]
	});
	const tree = renderRelationshipTree(model);
	assert.match(tree, /Main Document/);
	assert.match(tree, /Cross-Origin Boundary \(Content Not Accessible\)/);
});

test('createInspectionError: full six-field contract on every error type', () => {
	for (const errorType of Object.values(INSPECTION_ERROR_TYPE)) {
		const error = createInspectionError({
			errorType,
			description: 'test',
			affectedFrameId: 'safari-frame-1',
			affectedDocumentId: 'frame:document/frame0',
			inspectionStatus: 'partially completed'
		});
		assert.equal(error.errorType, errorType);
		assert.equal(typeof error.description, 'string');
		assert.equal(typeof error.timestamp, 'string');
		assert.equal(typeof error.inspectionStatus, 'string');
		assert.equal(typeof error.recommendedAction, 'string', `recommendedAction for ${errorType}`);
		assert.ok(error.affectedFrameId !== undefined);
	}
});

test('createInspectionError: browser restrictions are never application bugs', () => {
	const closed = createInspectionError({ errorType: INSPECTION_ERROR_TYPE.CLOSED_SHADOW_DOM, description: 'x', inspectionStatus: 'restricted' });
	assert.equal(closed.isBrowserRestriction, true);
	assert.equal(closed.isApplicationBug, false);
	const cross = createInspectionError({ errorType: INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME, description: 'x', inspectionStatus: 'restricted' });
	assert.equal(cross.isBrowserRestriction, true);
});

test('createInspectionError: unknown error type rejected', () => {
	assert.throws(() => createInspectionError({ errorType: 'made-up', description: 'x', inspectionStatus: 'x' }), /unknown errorType/);
});

test('classifyInspectionError maps message shapes to error types', () => {
	const stale = classifyInspectionError(new Error('stale element reference: el-3'));
	assert.equal(stale.errorType, INSPECTION_ERROR_TYPE.STALE_FRAME_REFERENCE);
	const cross = classifyInspectionError(new Error('cross-origin iframe: access restricted'));
	assert.equal(cross.errorType, INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME);
	const noFrame = classifyInspectionError(new Error('no such frame: document/frame0'));
	assert.equal(noFrame.errorType, INSPECTION_ERROR_TYPE.FRAME_SWITCH_FAILURE);
	const unknown = classifyInspectionError(new Error('something weird happened'));
	assert.equal(unknown.errorType, INSPECTION_ERROR_TYPE.EXTRACTION_FAILURE);
	assert.match(unknown.description, /something weird happened/);
	assert.equal(classifyInspectionError(null), null);
});

test('createInspectionReport: assembled report matches §2.9 hierarchy honestly', () => {
	const report = createInspectionReport({
		inspectionId: 'insp-1',
		documentUrl: 'https://app.example.test/page',
		extractedAt: '2026-12-08T19:00:00Z',
		shadowInspection: {
			hosts: [{ hostElementId: 'h1', hostContextId: 'document', shadowContextId: 'document/shadow', elementCount: 3 }],
			closedBoundaryHosts: [{ tagName: 'x-closed' }],
			summary: { hostCount: 1, closedBoundaryCount: 1 }
		},
		frameInspection: {
			frames: [frameResult()],
			summary: { counts: { total: 1, inspected: 1 }, restrictions: [] }
		},
		navigation: { initialUrl: 'https://app.example.test/page', finalUrl: 'https://app.example.test/page', eventCount: 1, events: [], limitations: ['standard WebDriver exposes no navigation events'] },
		changes: { eventCount: 2, counts: { 'iframe-added': 2 } },
		restrictions: [{ frameId: 'f-x', reason: 'cross-origin', classification: 'browser-security-restriction' }]
	});
	assert.equal(report.reportVersion, 1);
	assert.equal(report.inspectionId, 'insp-1');
	assert.equal(report.executed, true);
	assert.ok(report.hierarchy.nodes.length >= 2);
	assert.match(report.hierarchy.tree, /Main Document/);
	assert.equal(report.shadowDom.hosts.length, 1);
	assert.equal(report.shadowDom.closedBoundaries.length, 1);
	assert.equal(report.frames.results.length, 1);
	assert.equal(report.navigation.eventCount, 1);
	assert.equal(report.changes.eventCount, 2);
	assert.equal(report.restrictions.length, 1);
	assert.doesNotThrow(() => JSON.stringify(report));
});

test('createInspectionReport: empty inputs → honest minimal report, executed false', () => {
	const report = createInspectionReport({});
	assert.equal(report.executed, false);
	assert.deepEqual(report.shadowDom, { hosts: [], closedBoundaries: [], summary: null });
	assert.deepEqual(report.frames.results, []);
	assert.equal(report.navigation.eventCount, 0);
	assert.equal(report.changes.eventCount, 0);
	assert.equal(report.hierarchy.nodeCount, 1);
	assert.doesNotThrow(() => JSON.stringify(report));
});

test('createInspectionReport: pre-built relationships model is used as supplied', () => {
	const model = buildDocumentRelationships({ frameResults: [frameResult()] });
	const report = createInspectionReport({ relationships: model, documentUrl: 'https://a.test/' });
	assert.equal(report.hierarchy.nodeCount, model.nodeCount);
});
