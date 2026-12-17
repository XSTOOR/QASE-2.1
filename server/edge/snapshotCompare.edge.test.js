/**
 * Edge Phase 05 tests — comparison engine & element matching (ticket #24478).
 * EDGE-DIF-001..012. Unit tests build snapshot pairs through the REAL
 * capture normalization (evaluate walk shape) or minimal snapshot records,
 * then run the REAL shared matcher via the Edge wrapper.
 * Browser-gated EDGE-DIF-B01 runs the whole capture→mutate→capture→compare
 * pipeline against REAL Microsoft Edge.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { compareEdgeSnapshots, shadowDeltaChanges, EDGE_DIFF_STATUS, EDGE_COMPARISON_MODES, phaseLabelOf } from './snapshotCompare.js';
import { MATCH_CONFIDENCE } from '../dom/compare.js';

const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

/** Snapshot record factory — the shape snapshotService returns. */
function snapshotWith(elements, { snapshotId = 'snap-1', status = 'completed', frameId = 'main', url = 'https://example.test/page' } = {}) {
	return {
		snapshotId,
		snapshotStatus: status,
		timestamp: new Date().toISOString(),
		pageUrl: url,
		documentId: url,
		documents: [{ frameId, documentURL: url, elements }],
	};
}

/** Element factory — evaluate-walk normalized shape. */
function el({ nodeIndex, nodeName = 'DIV', parentIndex = null, attributes = {}, textValue = null, styles = null, bounds = null, inputChecked = null } = {}) {
	return { nodeIndex, nodeName, nodeType: 1, parentIndex, attributes, nodeValue: null, textValue, inputValue: undefined, inputChecked, bounds, styles };
}

// ---------------------------------------------------------------------------
describe('EDGE-DIF · comparison wrapper (shared matcher reuse)', () => {

	const baseElements = () => [
		el({ nodeIndex: 0, nodeName: 'HTML', parentIndex: null, attributes: {} }),
		el({ nodeIndex: 1, nodeName: 'BODY', parentIndex: 0, attributes: {} }),
		el({ nodeIndex: 2, nodeName: 'BUTTON', parentIndex: 1, attributes: { id: 'btn' }, textValue: 'Go' }),
		el({ nodeIndex: 3, nodeName: 'A', parentIndex: 1, attributes: { id: 'link', href: 'https://example.test/1' }, textValue: 'Link' }),
	];

	test('EDGE-DIF-001: added element → ELEMENT_ADDED', () => {
		const current = snapshotWith([
			...baseElements(),
			el({ nodeIndex: 4, nodeName: 'SPAN', parentIndex: 1, attributes: { id: 'new-span' }, textValue: 'new' }),
		], { snapshotId: 'snap-2' });
		const result = compareEdgeSnapshots({ previous: snapshotWith(baseElements(), { snapshotId: 'snap-1' }), current, mode: 'baseline-current' });
		assert.equal(result.status, EDGE_DIFF_STATUS.COMPLETED);
		const added = result.changes.filter(change => change.phaseChangeType === 'ELEMENT_ADDED');
		assert.equal(added.length, 1);
		assert.equal(added[0].changeType, 'added');
		assert.ok(result.phaseCounts.ELEMENT_ADDED >= 1);
		assert.equal(result.mode, 'baseline-current');
		assert.ok(EDGE_COMPARISON_MODES.includes('baseline-current'));
	});

	test('EDGE-DIF-002: removed element → ELEMENT_REMOVED when confirmed', () => {
		const current = snapshotWith(baseElements().filter(e => e.attributes.id !== 'link'), { snapshotId: 'snap-2' });
		const result = compareEdgeSnapshots({ previous: snapshotWith(baseElements(), { snapshotId: 'snap-1' }), current });
		const removed = result.changes.filter(change => change.phaseChangeType === 'ELEMENT_REMOVED');
		assert.equal(removed.length, 1);
		assert.equal(removed[0].changeType, 'removed');
	});

	test('EDGE-DIF-002b: removal from a PARTIAL previous capture carries uncertainty, not silent removal', () => {
		const previous = snapshotWith(baseElements(), { snapshotId: 'snap-1', status: 'partially completed' });
		const current = snapshotWith(baseElements().filter(e => e.attributes.id !== 'link'), { snapshotId: 'snap-2' });
		const result = compareEdgeSnapshots({ previous, current });
		assert.equal(result.status, EDGE_DIFF_STATUS.PARTIALLY_COMPLETED);
		const removed = result.changes.filter(change => change.phaseChangeType === 'ELEMENT_REMOVED');
		assert.equal(removed.length, 1);
		assert.equal(removed[0].removalUncertain, true);
		assert.match(removed[0].removalNote, /partial/);
	});

	test('EDGE-DIF-003: attribute change → ATTRIBUTE_MODIFIED (non-state attribute)', () => {
		const currentElements = baseElements();
		currentElements[3].attributes = { id: 'link', href: 'https://example.test/2' };
		const result = compareEdgeSnapshots({ previous: snapshotWith(baseElements(), { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		const attr = result.changes.filter(change => change.phaseChangeType === 'ATTRIBUTE_MODIFIED');
		// The shared engine emits the concrete attribute-change record plus the
		// 'modified' umbrella — both carry the phase label (honest duplication).
		assert.equal(attr.length, 2);
		const href = attr.find(change => change.changeType === 'attribute-change');
		assert.equal(href.changedProperties[0], 'href');
		const hrefDetail = href.details?.[0];
		assert.equal(hrefDetail?.previousValue, 'https://example.test/1');
		assert.equal(hrefDetail?.newValue, 'https://example.test/2');
	});

	test('EDGE-DIF-004: text change → TEXT_MODIFIED', () => {
		const currentElements = baseElements();
		currentElements[2].textValue = 'Go now';
		const result = compareEdgeSnapshots({ previous: snapshotWith(baseElements(), { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		const text = result.changes.filter(change => change.phaseChangeType === 'TEXT_MODIFIED');
		assert.equal(text.length, 1);
		assert.equal(text[0].previousValue, 'Go');
		assert.equal(text[0].newValue, 'Go now');
	});

	test('EDGE-DIF-005: moved element → ELEMENT_MOVED with identity evidence (id survives the move)', () => {
		// A node with a stable id moves from parentIndex 1 to a new container.
		const previousElements = [
			el({ nodeIndex: 0, nodeName: 'HTML', parentIndex: null }),
			el({ nodeIndex: 1, nodeName: 'BODY', parentIndex: 0 }),
			el({ nodeIndex: 2, nodeName: 'SECTION', parentIndex: 1, attributes: { id: 'container' } }),
			el({ nodeIndex: 3, nodeName: 'P', parentIndex: 1, attributes: { id: 'stable' }, textValue: 'same text' }),
		];
		const currentElements = [
			el({ nodeIndex: 0, nodeName: 'HTML', parentIndex: null }),
			el({ nodeIndex: 1, nodeName: 'BODY', parentIndex: 0 }),
			el({ nodeIndex: 2, nodeName: 'SECTION', parentIndex: 1, attributes: { id: 'container' } }),
			el({ nodeIndex: 3, nodeName: 'P', parentIndex: 2, attributes: { id: 'stable' }, textValue: 'same text' }),
		];
		const result = compareEdgeSnapshots({ previous: snapshotWith(previousElements, { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		const moved = result.changes.filter(change => change.phaseChangeType === 'ELEMENT_MOVED');
		assert.ok(moved.length >= 1, `expected a move, got: ${result.changes.map(c => c.phaseChangeType).join(',')}`);
	});

	test('EDGE-DIF-006: reorder detection is honest — identical anonymous siblings produce no forced moves', () => {
		// Two identical anonymous children swap position: the matcher's
		// ambiguous-never-forced rule must apply. The wrapper must not invent
		// ELEMENT_REORDERED records the matcher refused to match.
		const previousElements = [
			el({ nodeIndex: 0, nodeName: 'HTML', parentIndex: null }),
			el({ nodeIndex: 1, nodeName: 'BODY', parentIndex: 0 }),
			el({ nodeIndex: 2, nodeName: 'LI', parentIndex: 1, textValue: 'a' }),
			el({ nodeIndex: 3, nodeName: 'LI', parentIndex: 1, textValue: 'a' }),
		];
		const currentElements = [
			el({ nodeIndex: 0, nodeName: 'HTML', parentIndex: null }),
			el({ nodeIndex: 1, nodeName: 'BODY', parentIndex: 0 }),
			el({ nodeIndex: 2, nodeName: 'LI', parentIndex: 1, textValue: 'a' }),
			el({ nodeIndex: 3, nodeName: 'LI', parentIndex: 1, textValue: 'a' }),
		];
		const result = compareEdgeSnapshots({ previous: snapshotWith(previousElements, { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		assert.equal(result.status, EDGE_DIFF_STATUS.NO_CHANGES_DETECTED);
		assert.equal(result.changes.length, 0);
	});

	test('EDGE-DIF-007: visibility change → VISIBILITY_CHANGED (display none → block)', () => {
		const previousElements = baseElements();
		previousElements[2].styles = { display: 'block', visibility: 'visible' };
		const currentElements = baseElements();
		currentElements[2].styles = { display: 'none', visibility: 'visible' };
		const result = compareEdgeSnapshots({ previous: snapshotWith(previousElements, { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		const visibility = result.changes.filter(change => change.phaseChangeType === 'VISIBILITY_CHANGED');
		assert.ok(visibility.length >= 1);
	});

	test('EDGE-DIF-008: button state change → ELEMENT_STATE_CHANGED (checked/disabled state attributes)', () => {
		const previousElements = baseElements();
		previousElements[2].attributes = { id: 'btn', 'aria-pressed': 'false' };
		const currentElements = baseElements();
		currentElements[2].attributes = { id: 'btn', 'aria-pressed': 'true' };
		const result = compareEdgeSnapshots({ previous: snapshotWith(previousElements, { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		const state = result.changes.filter(change => change.phaseChangeType === 'ELEMENT_STATE_CHANGED');
		assert.equal(state.length, 1);
	});

	test('EDGE-DIF-009: shadow DOM change → SHADOW_DOM_CHANGED via shadowDeltaChanges wrapper', () => {
		const previousShadow = { hosts: [{ hostSelector: '#host', elementCount: 4 }], closedRootCount: 1 };
		const currentShadow = { hosts: [{ hostSelector: '#host', elementCount: 7 }], closedRootCount: 1 };
		const changes = shadowDeltaChanges({ previousShadow, currentShadow, previousSnapshotId: 's1', currentSnapshotId: 's2' });
		assert.equal(changes.length, 1);
		assert.equal(changes[0].phaseChangeType, 'SHADOW_DOM_CHANGED');
		assert.equal(changes[0].previousValue.elementCount, 4);
		assert.equal(changes[0].newValue.elementCount, 7);
		// Closed boundary count change is also honest change information.
		const boundaryChanges = shadowDeltaChanges({ previousShadow, currentShadow: { ...currentShadow, closedRootCount: 2 } });
		assert.equal(boundaryChanges.length, 2);
		assert.equal(boundaryChanges[1].newValue.closedRoots, 2);
	});

	test('EDGE-DIF-010: frame structure change → new-frame elements surface as added; frameId change surfaces as FRAME_STRUCTURE_CHANGED', () => {
		// The shared matcher only iterates PREVIOUS documents: a brand-new
		// frame's elements are not diffed into existence. The Edge wrapper
		// honestly reports this as a frame-count change instead of
		// fabricating per-element added records.
		const previous = snapshotWith(baseElements(), { snapshotId: 'snap-1' });
		const current = {
			snapshotId: 'snap-2',
			snapshotStatus: 'completed',
			timestamp: new Date().toISOString(),
			pageUrl: 'https://example.test/page',
			documentId: 'https://example.test/page',
			documents: [
				{ frameId: 'main', documentURL: 'https://example.test/page', elements: baseElements() },
				{ frameId: 'child-1', documentURL: 'https://example.test/child', elements: [el({ nodeIndex: 0, nodeName: 'P', parentIndex: null })] },
			],
		};
		const result = compareEdgeSnapshots({ previous, current });
		// Frame-count delta is wrapper-level honest structural reporting.
		assert.deepEqual(result.frameStructure, { newFrames: 1, removedFrames: 0, previous: 1, current: 2 });
		assert.ok(result.phaseCounts.FRAME_STRUCTURE_CHANGED >= 1,
			'a new frame is reported structurally; per-element records are not fabricated');
	});

	test('EDGE-DIF-011: incompatible documents → honest BLOCKED, never a fabricated diff', () => {
		const previous = snapshotWith(baseElements(), { snapshotId: 'snap-1', frameId: 'main', url: 'https://example.test/a' });
		const current = snapshotWith(baseElements(), { snapshotId: 'snap-2', frameId: 'other-frame', url: 'https://example.test/b' });
		const result = compareEdgeSnapshots({ previous, current, mode: 'user-selected' });
		assert.equal(result.status, EDGE_DIFF_STATUS.BLOCKED);
		assert.equal(result.changes.length, 0);
		assert.match(result.reason, /different document/i);
		assert.equal(result.mode, 'user-selected');
		assert.ok(result.diffReport, 'a blocked comparison still carries the report for the UI');
	});

	test('EDGE-DIF-012: identical snapshots → NO_CHANGES_DETECTED (valid comparable pair)', () => {
		const previous = snapshotWith(baseElements(), { snapshotId: 'snap-1' });
		const current = snapshotWith(baseElements(), { snapshotId: 'snap-2' });
		const result = compareEdgeSnapshots({ previous, current });
		assert.equal(result.status, EDGE_DIFF_STATUS.NO_CHANGES_DETECTED);
		assert.equal(result.changes.length, 0);
		assert.match(result.reason, /successfully compared and no DOM differences/i);
		assert.equal(result.diffReport.comparisonStatus, 'completed');
	});

	test('missing snapshots → FAILED with honest reason', () => {
		const result = compareEdgeSnapshots({ previous: null, current: snapshotWith(baseElements()) });
		assert.equal(result.status, EDGE_DIFF_STATUS.FAILED);
		assert.match(result.reason, /needs two snapshot/i);
	});

	test('phase label mapping covers the full shared vocabulary with UNKNOWN fallback', () => {
		assert.equal(phaseLabelOf('added'), 'ELEMENT_ADDED');
		assert.equal(phaseLabelOf('removed'), 'ELEMENT_REMOVED');
		assert.equal(phaseLabelOf('text-change'), 'TEXT_MODIFIED');
		assert.equal(phaseLabelOf('state-change'), 'ELEMENT_STATE_CHANGED');
		assert.equal(phaseLabelOf('visibility-change'), 'VISIBILITY_CHANGED');
		assert.equal(phaseLabelOf('frame-membership-change'), 'FRAME_STRUCTURE_CHANGED');
		assert.equal(phaseLabelOf('bogus-type'), 'UNKNOWN_CHANGE');
	});

	test('every change carries a match confidence from the shared vocabulary', () => {
		const currentElements = baseElements();
		currentElements[2].textValue = 'Changed';
		const result = compareEdgeSnapshots({ previous: snapshotWith(baseElements(), { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }) });
		for (const change of result.changes) {
			assert.ok(MATCH_CONFIDENCE.includes(change.matchConfidence), `confidence ${change.matchConfidence} must be a shared tier`);
		}
	});

	test('diff report shape: summary lines + category counts + ambiguous section', () => {
		const previousElements = baseElements();
		const currentElements = baseElements();
		currentElements[2].textValue = 'Go now';
		const result = compareEdgeSnapshots({ previous: snapshotWith(previousElements, { snapshotId: 'snap-1' }), current: snapshotWith(currentElements, { snapshotId: 'snap-2' }), context: { projectId: 'edge', runId: 'run-1' } });
		assert.equal(result.diffReport.projectId, 'edge');
		assert.ok(result.diffReport.summaryLines.length > 0);
		assert.equal(result.diffReport.changeCounts.total, result.changes.length);
		assert.ok(Array.isArray(result.diffReport.ambiguousMatches));
		assert.equal(result.diffReport.previousSnapshotId, 'snap-1');
	});
});

// ---------------------------------------------------------------------------
describe('EDGE-DIF · browser-gated (REAL Microsoft Edge)', () => {

	test('EDGE-DIF-B01: real Edge capture → mutate → capture → compare pipeline', { skip: !GATED }, async () => {
		const { createEdgeSnapshotService } = await import('./snapshotService.js');
		const { createEdgeLaunchResolver } = await import('./launchResolver.js');
		const { createEdgeAdapter } = await import('./adapter.js');
		const { localBrowserEntry } = await import('../localBrowserRegistry.js');
		const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
		const chromium = (await import('playwright')).chromium;
		const config = resolveEdgeConnectionConfig(process.env);
		const launchResolver = createEdgeLaunchResolver({
			configResolver: () => resolveEdgeConnectionConfig(process.env),
			channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
			executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
			registryEntry: (code) => localBrowserEntry(code),
		});
		const adapter = createEdgeAdapter({ env: process.env, launchResolver });
		const init = await adapter.initialize();
		assert.ok(init.ok, init.reason ?? 'Edge must initialize');
		const browser = adapter._browser();
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.setContent('<html><body><button id="btn">Go</button><a id="link" href="https://example.test/1">Link</a><span id="target">before</span></body></html>', { waitUntil: 'domcontentloaded' });
			const service = createEdgeSnapshotService({ page, sessionId: 'edge-dif-b01', quietMs: 100 });
			const before = await service.capture({ trigger: 'initial' });
			assert.equal(before.snapshotStatus, 'completed');

			// Mutate: text change + attribute change + addition + removal.
			await page.evaluate(() => {
				document.getElementById('target').textContent = 'after';
				document.getElementById('btn').setAttribute('aria-pressed', 'true');
				const extra = document.createElement('div');
				extra.id = 'added-div';
				extra.textContent = 'added';
				document.body.appendChild(extra);
				document.getElementById('link').remove();
			});
			const after = await service.capture({ trigger: 'after-interaction' });
			assert.equal(after.snapshotStatus, 'completed');

			const result = compareEdgeSnapshots({ previous: before, current: after, mode: 'before-after-interaction' });
			assert.equal(result.status, EDGE_DIFF_STATUS.COMPLETED);
			const labels = new Set(result.changes.map(change => change.phaseChangeType));
			assert.ok(labels.has('TEXT_MODIFIED'), `expected TEXT_MODIFIED in ${[...labels].join(',')}`);
			assert.ok(labels.has('ELEMENT_ADDED'), `expected ELEMENT_ADDED in ${[...labels].join(',')}`);
			assert.ok(labels.has('ELEMENT_REMOVED'), `expected ELEMENT_REMOVED in ${[...labels].join(',')}`);
			// The aria-pressed attribute change must surface as state change.
			assert.ok(labels.has('ELEMENT_STATE_CHANGED'), `expected ELEMENT_STATE_CHANGED in ${[...labels].join(',')}`);
			await context.close();
		} finally {
			await adapter.cleanup();
		}
	});
});
