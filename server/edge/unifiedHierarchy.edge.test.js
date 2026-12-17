/**
 * PHASE 04 (#24457) — Edge unified nested DOM hierarchy tests.
 *
 * Unit tests compose FAKE sub-service results through the composition layer
 * (the sub-services themselves have their own suites). Browser-gated tests
 * run the WHOLE unified pipeline on the REAL installed Edge against a page
 * with shadow DOM + nested iframes.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { inspectEdgeUnifiedHierarchy, EDGE_UNIFIED_HIERARCHY_VERSION } from './unifiedHierarchy.js';

// ── UNIT: composition with mocked sub-services ─────────────────────
// The sub-services are injected via the module graph — for unit tests we
// exercise the composition through the real functions but with a fake page
// whose evaluate seam drives all three scopes deterministically.

function fakePage({ records = [], stopped = 'no', shadowPayload = null, evaluateThrow = null } = {}) {
	return {
		url: () => 'https://example.test/page',
		async evaluate(script) {
			if (evaluateThrow) throw new Error(evaluateThrow);
			const source = String(script);
			if (source.includes('maxHosts') || source.includes('maxElementsPerRoot')) {
				return shadowPayload ?? defaultShadowPayload();
			}
			if (source.includes('TreeWalker') && source.includes('__qase-prefixed')) {
				return { records, stopped, nodeCount: records.length, remaining: 0 };
			}
			if (source.includes('document.doctype')) {
				return { doctype: 'html', title: 'page', readyState: 'complete', url: 'https://example.test/page' };
			}
			return { settled: true, mutations: 0, waitedMs: 0 };
		},
	};
}

function defaultShadowPayload() {
	return {
		hosts: [
			{ hostId: 'esh1', hostSelector: '#host-open', hostTag: 'my-open', parentHostId: null, depth: 0, nested: false },
			{ hostId: 'esh1-2h', hostSelector: '#host-nested', hostTag: 'my-nested', parentHostId: 'esh1', depth: 1, nested: true },
		],
		closedSuspects: [{ hostSelector: '#host-closed', hostTag: 'my-closed' }],
		counts: { totalShadowElements: 4, enteredRoots: 2, depthLimitHit: 0 },
		truncated: { hosts: false, elements: false },
	};
}

test('EDGE-UH-001 no page → honest failure, empty tree, no fabrication', async () => {
	const result = await inspectEdgeUnifiedHierarchy({ page: null });
	assert.equal(result.status, 'inspection_failed');
	assert.equal(result.tree.length, 0);
	assert.equal(result.counts.totalNodes, 0);
});

test('EDGE-UH-002 main document nodes carry the QASE node contract', async () => {
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'html', attributes: {}, text: '', depth: 0, visibilityState: 'visible' },
		{ elementId: 'e2', parentElementId: 'e1', tagName: 'div', attributes: { id: 'root' }, text: 'content', depth: 1, visibilityState: 'visible' },
	];
	const page = fakePage({ records });
	const result = await inspectEdgeUnifiedHierarchy({ page, sessionId: 'uh-2' });
	assert.equal(result.status, 'INSPECTED');
	assert.ok(result.counts.mainDocumentNodes >= 2);
	const htmlNode = result.tree[0];
	assert.ok(htmlNode, 'root node present');
	assert.equal(htmlNode.nodeId, 'main:e1');
	assert.equal(htmlNode.source, 'main-document');
	assert.equal(htmlNode.frameId, 'main');
	assert.equal(htmlNode.documentId, 'main-document');
	const child = htmlNode.children.find(c => c.attributes?.id === 'root');
	assert.ok(child, 'child node found under html');
	assert.equal(child.parentNodeId, 'main:e1');
});

test('EDGE-UH-003 shadow hosts attach boundary nodes under host elements', async () => {
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: { id: 'host-open' }, text: '', depth: 0, visibilityState: 'visible', hasShadowRoot: true },
	];
	const page = fakePage({ records });
	const result = await inspectEdgeUnifiedHierarchy({ page });
	const hostNode = result.tree[0];
	assert.equal(hostNode.shadowRootId, 'esh1');
	assert.equal(hostNode.hasOpenShadowRoot, true);
	const boundary = hostNode.children.find(c => c.nodeType === 'shadow-root');
	assert.ok(boundary, 'shadow root boundary node attached');
	assert.equal(boundary.shadowRootId, 'esh1');
	assert.equal(boundary.source, 'shadow-root');
});

test('EDGE-UH-004 closed shadow boundaries marked INACCESSIBLE, never expanded', async () => {
	// The closed host is in closedSuspects — no host record, no children.
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'my-closed', attributes: { id: 'host-closed' }, text: '', depth: 0, visibilityState: 'visible' },
	];
	const page = fakePage({ records });
	const result = await inspectEdgeUnifiedHierarchy({ page });
	// closed boundary is counted, but the tree node for the host has no
	// fabricated children
	assert.equal(result.counts.closedShadowBoundaries, 1);
	const closedNode = result.tree[0];
	assert.equal(closedNode.children.length, 0);
});

test('EDGE-UH-005 frame documents attach under iframe elements with statuses', async () => {
	// iframe element in main records + a matching reachable frame
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'iframe', attributes: { id: 'f1', src: 'https://example.test/frame.html' }, src: 'https://example.test/frame.html', depth: 0, visibilityState: 'visible' },
	];
	const page = {
		url: () => 'https://example.test/page',
		frames: () => [{ name: () => 'f1', url: () => 'https://example.test/frame.html', evaluate: async () => ({ records: [
			{ elementId: 'c1', parentElementId: null, tagName: 'div', attributes: { id: 'child' }, text: 'child', depth: 0 },
		], stopped: 'no', remaining: 0 }) }],
		async evaluate(script) {
			const source = String(script);
			if (source.includes('maxHosts')) return defaultShadowPayload();
			if (source.includes('TreeWalker')) return { records, stopped: 'no', nodeCount: records.length, remaining: 0 };
			if (source.includes('document.doctype')) return { doctype: 'html', readyState: 'complete' };
			return { settled: true, mutations: 0, waitedMs: 0 };
		},
	};
	const result = await inspectEdgeUnifiedHierarchy({ page });
	const iframeNode = result.tree[0];
	assert.ok(iframeNode.frameReference, 'frame reference on the iframe node');
	assert.equal(iframeNode.frameReference.frameId, 'f1');
	const frameDoc = iframeNode.children.find(c => c.nodeType === 'frame-document');
	assert.ok(frameDoc, 'frame document node attached');
	assert.equal(frameDoc.inspectionStatus, 'INSPECTED');
	const childEl = frameDoc.children[0];
	assert.ok(childEl);
	assert.equal(childEl.source, 'frame-document');
	assert.ok(result.counts.frameElementTotal >= 1);
});

test('EDGE-UH-006 blocked cross-origin frame → INACCESSIBLE boundary node, not a defect', async () => {
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'iframe', attributes: { id: 'f1', src: 'https://other.test/frame.html' }, src: 'https://other.test/frame.html', depth: 0, visibilityState: 'visible' },
	];
	const page = {
		url: () => 'https://example.test/page',
		frames: () => [],
		async evaluate(script) {
			const source = String(script);
			if (source.includes('maxHosts')) return defaultShadowPayload();
			if (source.includes('TreeWalker')) return { records, stopped: 'no', nodeCount: records.length, remaining: 0 };
			if (source.includes('document.doctype')) return { doctype: 'html', readyState: 'complete' };
			return { settled: true, mutations: 0, waitedMs: 0 };
		},
	};
	const result = await inspectEdgeUnifiedHierarchy({ page });
	const iframeNode = result.tree[0];
	const frameDoc = iframeNode.children.find(c => c.nodeType === 'frame-document');
	assert.ok(frameDoc);
	assert.equal(frameDoc.inspectionStatus, 'BLOCKED_BY_BROWSER_SECURITY');
	assert.equal(frameDoc.source, 'inaccessible-boundary');
	assert.ok(frameDoc.note, 'honest note present on the blocked boundary');
	assert.equal(result.counts.blockedFrames, 1);
});

test('EDGE-UH-007 partial scopes clearly distinguished in counts + overall status', async () => {
	const records = [
		{ elementId: 'e1', parentElementId: null, tagName: 'div', attributes: {}, text: '', depth: 0, visibilityState: 'visible' },
	];
	const page = fakePage({ records, stopped: 'limit' });
	const result = await inspectEdgeUnifiedHierarchy({ page });
	assert.equal(result.status, 'PARTIALLY_INSPECTED');
	assert.ok(result.counts.partialScopes >= 1);
});

test('EDGE-UH-008 version + honest scope statuses exposed', async () => {
	assert.equal(EDGE_UNIFIED_HIERARCHY_VERSION, '1.0.0');
	const page = fakePage({ records: [] });
	const result = await inspectEdgeUnifiedHierarchy({ page });
	assert.ok(result.scopeStatuses.main);
	assert.ok(result.scopeStatuses.shadow);
	assert.ok(result.scopeStatuses.frames);
	assert.ok(result.methodProvenance.main === 'shared-dom-extraction-core');
});

// ── REAL-EDGE browser-gated suite ───────────────────────────────────

test('EDGE-UH-B01 real Edge: full unified tree on a page with shadow DOM + nested iframes', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await context.route('https://uh.test/page.html', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
			<div id="plain">plain</div>
			<my-open id="host-open"></my-open>
			<my-closed id="host-closed"></my-closed>
			<iframe id="fr-standard" src="https://uh.test/child.html"></iframe>
			<iframe id="fr-outer" src="https://uh.test/outer.html"></iframe>
			<script>
				customElements.define('my-open', class extends HTMLElement {
					connectedCallback() { const r = this.attachShadow({mode:'open'}); r.innerHTML = '<div class="inner"><span>in shadow</span><my-nested id="host-nested"></my-nested></div>'; }
				});
				customElements.define('my-nested', class extends HTMLElement {
					connectedCallback() { const r = this.attachShadow({mode:'open'}); r.innerHTML = '<p>deep</p>'; }
				});
				customElements.define('my-closed', class extends HTMLElement {
					connectedCallback() { const r = this.attachShadow({mode:'closed'}); r.innerHTML = '<p>never</p>'; }
				});
			</script>
		</body></html>` }));
		await context.route('https://uh.test/child.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="child-root">child</div></body></html>' }));
		await context.route('https://uh.test/outer.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><iframe id="fr-inner" src="https://uh.test/child.html"></iframe></body></html>' }));
		await page.goto('https://uh.test/page.html', { waitUntil: 'load' });
		await page.waitForTimeout(500);

		const result = await inspectEdgeUnifiedHierarchy({ page, sessionId: 'edge-uh-b01' });
		// counts are honest and non-zero where the fixture guarantees them
		assert.ok(result.counts.mainDocumentNodes > 0, `main nodes: ${result.counts.mainDocumentNodes}`);
		assert.ok(result.counts.shadowHosts >= 2, `shadow hosts: ${result.counts.shadowHosts} (my-open + my-nested)`);
		assert.ok(result.counts.closedShadowBoundaries >= 1, `closed: ${result.counts.closedShadowBoundaries}`);
		assert.ok(result.counts.totalFrames >= 3, `frames: ${result.counts.totalFrames} (standard + outer + inner)`);
		assert.ok(result.counts.inspectedFrames >= 2, `inspected: ${result.counts.inspectedFrames}`);
		assert.ok(result.counts.totalNodes > result.counts.mainDocumentNodes, 'tree includes shadow + frame nodes');
		// the shadow boundary under #host-open exists in the tree
		const treeText = JSON.stringify(result.tree);
		assert.ok(treeText.includes('shadow-root'), 'shadow root boundary in tree');
		assert.ok(treeText.includes('frame-document'), 'frame document in tree');
		// closed host: boundary counted but node children stay empty (no fabrication)
		const hostOpen = findNode(result.tree, n => n.attributes?.id === 'host-open');
		assert.ok(hostOpen?.shadowRootId, 'open host linked to shadow root id');
		const hostClosed = findNode(result.tree, n => n.attributes?.id === 'host-closed');
		assert.equal(hostClosed?.children.length, 0, 'closed host has no fabricated children');
		// status honest: shadow scope INSPECTED; overall may be INSPECTED or PARTIAL
		assert.ok(['INSPECTED', 'PARTIALLY_INSPECTED'].includes(result.status), `status: ${result.status}`);
	} finally {
		await browser.close();
	}
});

function findNode(nodes, predicate) {
	for (const node of nodes) {
		if (predicate(node)) return node;
		const found = findNode(node.children ?? [], predicate);
		if (found) return found;
	}
	return null;
}
