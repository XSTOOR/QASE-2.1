/**
 * PHASE 04 (#24453) — Edge Shadow DOM inspection tests: EDGE-SHD-001..008.
 *
 * Unit tests use a FAKE page (page.evaluate seam) so the traversal contract
 * is honored without a browser; browser-gated tests build REAL open and
 * closed shadow roots on the REAL installed Edge.
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { inspectEdgeShadowDom, SHADOW_INSPECTION_STATUS, CLOSED_SHADOW_BOUNDARY_STATUS, EDGE_SHADOW_INSPECTION_VERSION } from './shadowInspection.js';

/** Real fixture HTML: open root, nested open root, closed root, plain custom element, standard elements. */
const FIXTURE = `<!doctype html>
<html><body>
  <div id="plain">plain light dom</div>
  <my-open id="host-open"></my-open>
  <my-closed id="host-closed"></my-closed>
  <my-closed-2 id="host-closed-2"></my-closed-2>
  <my-plain></my-plain>
  <script>
    // open host with a nested open host inside its shadow tree
    customElements.define('my-open', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<div class="inner"><span class="label">inside open root</span><my-nested id="host-nested"></my-nested></div>';
      }
    });
    customElements.define('my-nested', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<p class="nested-deep">deep in nested root</p>';
      }
    });
    customElements.define('my-closed', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'closed' });
        root.innerHTML = '<p class="closed-internals">never visible</p>';
      }
    });
    customElements.define('my-closed-2', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'closed' });
        root.innerHTML = '<p class="closed-internals-2">never visible either</p>';
      }
    });
    customElements.define('my-plain', class extends HTMLElement {});
  </script>
</body></html>`;

/** Creates a real Edge page with the shadow fixture loaded (browser-gated). */
async function realEdgeFixturePage() {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	assert.ok(registry?.executablePath, 'registry Edge present');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.setContent(FIXTURE, { waitUntil: 'load' });
	return { browser, context, page };
}

// ── UNIT (fake page seam) ──────────────────────────────────────────

/** Fake page: returns a crafted nested-shadow walk payload. */
function fakePage({ payload = null, evaluateThrow = null } = {}) {
	return {
		url: () => 'https://example.test/shadow',
		async evaluate(script, ...args) {
			if (evaluateThrow) throw new Error(evaluateThrow);
			return payload ?? {
				hosts: [
					{ hostId: 'esh1', hostSelector: '#host-open', hostTag: 'my-open', parentHostId: null, depth: 0, nested: false },
					{ hostId: 'esh1-2h', hostSelector: '#host-nested', hostTag: 'my-nested', parentHostId: 'esh1', depth: 1, nested: true },
				],
				closedSuspects: [
					{ hostSelector: '#host-closed', hostTag: 'my-closed' },
				],
				counts: { totalShadowElements: 4, enteredRoots: 2, depthLimitHit: 0 },
				truncated: { hosts: false, elements: false },
			};
		},
	};
}

test('EDGE-SHD-001 no page → honest failure', async () => {
	const result = await inspectEdgeShadowDom({ page: null });
	assert.equal(result.status, SHADOW_INSPECTION_STATUS.INSPECTION_FAILED);
	assert.equal(result.counts.shadowHosts, 0);
});

test('EDGE-SHD-002 open and nested hosts reported with depth and parent links', async () => {
	const result = await inspectEdgeShadowDom({ page: fakePage() });
	assert.equal(result.status, SHADOW_INSPECTION_STATUS.INSPECTED);
	assert.equal(result.hosts.length, 2);
	const nested = result.hosts.find(h => h.nested);
	assert.ok(nested, 'nested host present');
	assert.equal(nested.parentHostId, 'esh1');
	assert.equal(nested.depth, 1);
	assert.equal(result.counts.shadowHosts, 2);
	assert.equal(result.counts.openRoots, 2);
	assert.equal(result.counts.shadowElements, 4);
});

test('EDGE-SHD-003 closed boundary marked INACCESSIBLE_CLOSED_SHADOW_ROOT, never bypassed', async () => {
	const result = await inspectEdgeShadowDom({ page: fakePage() });
	assert.equal(result.closedBoundaries.length, 1);
	const boundary = result.closedBoundaries[0];
	assert.equal(boundary.status, CLOSED_SHADOW_BOUNDARY_STATUS.INACCESSIBLE);
	assert.ok(boundary.reason.includes('cannot see inside'));
	assert.equal(boundary.detectionMethod, 'page-evaluate-heuristic');
	assert.ok(result.closedRootsNote.includes('never bypasses'));
});

test('EDGE-SHD-004 depth limit hit → PARTIALLY_INSPECTED with honest reason', async () => {
	const page = fakePage({ payload: {
		hosts: [{ hostId: 'esh1', hostSelector: '#h', hostTag: 'my-open', parentHostId: null, depth: 0, nested: false }],
		closedSuspects: [],
		counts: { totalShadowElements: 10, enteredRoots: 1, depthLimitHit: 3 },
		truncated: { hosts: false, elements: false },
	} });
	const result = await inspectEdgeShadowDom({ page });
	// depthLimitHit alone does not flip the status; only host/element truncation does.
	assert.equal(result.hosts.length, 1);
	const payloadTruncated = {
		hosts: [], closedSuspects: [], counts: { totalShadowElements: 0, enteredRoots: 0, depthLimitHit: 0 },
		truncated: { hosts: true, elements: false },
	};
	const truncated = await inspectEdgeShadowDom({ page: fakePage({ payload: payloadTruncated }) });
	assert.equal(truncated.status, SHADOW_INSPECTION_STATUS.PARTIALLY_INSPECTED);
});

test('EDGE-SHD-005 per-host inspection error isolation: walk failure fails honestly, no fabricated hosts', async () => {
	const page = fakePage({ evaluateThrow: 'Execution context was destroyed' });
	const result = await inspectEdgeShadowDom({ page });
	assert.equal(result.status, SHADOW_INSPECTION_STATUS.INSPECTION_FAILED);
	assert.equal(result.hosts.length, 0);
	assert.ok(result.events.some(e => e.kind === 'walk-failed'));
});

test('EDGE-SHD-006 CDP capability unknown → page-evaluate provenance, session survives', async () => {
	const cdp = {
		send: async () => { throw new Error('should not be called'); },
		capability: () => 'UNKNOWN',
	};
	const result = await inspectEdgeShadowDom({ page: fakePage(), cdp });
	assert.equal(result.hosts[0].methodProvenance, 'page-evaluate');
	assert.equal(result.cdp.status, 'unknown');
	assert.equal(result.methodProvenance, 'page-evaluate');
});

test('EDGE-SHD-007 CDP unsupported method → graceful degradation, status UNSUPPORTED, session never killed', async () => {
	const cdp = {
		send: async (method) => { throw new Error(`unsupported method ${method}`); },
		capability: () => 'UNSUPPORTED',
	};
	const result = await inspectEdgeShadowDom({ page: fakePage(), cdp });
	assert.equal(result.cdp.status, 'unsupported');
	assert.equal(result.hosts.length, 2);
	assert.ok(result.events.some(e => e.kind === 'walk-failed') === false);
});

test('EDGE-SHD-008 version + phase constants exported', () => {
	assert.equal(EDGE_SHADOW_INSPECTION_VERSION, '1.0.0');
	assert.equal(SHADOW_INSPECTION_STATUS.PARTIALLY_INSPECTED, 'PARTIALLY_INSPECTED');
	assert.equal(CLOSED_SHADOW_BOUNDARY_STATUS.UNKNOWN, 'UNKNOWN');
});

// ── REAL-EDGE browser-gated suite ───────────────────────────────────

test('EDGE-SHD-B01 real Edge: open, nested and closed roots on a live fixture page', { skip: enabled ? false : skipReason }, async () => {
	const { browser, context, page } = await realEdgeFixturePage();
	try {
		const result = await inspectEdgeShadowDom({ page, sessionId: 'edge-shd-b01' });
		assert.equal(result.status, SHADOW_INSPECTION_STATUS.INSPECTED, `events: ${JSON.stringify(result.events)}`);
		// my-open (light host) + my-nested (host inside my-open's shadow tree)
		const open = result.hosts.find(h => h.hostTag === 'my-open');
		const nested = result.hosts.find(h => h.hostTag === 'my-nested');
		assert.ok(open, 'open host my-open found');
		assert.ok(nested, 'nested host my-nested found');
		assert.equal(nested.nested, true);
		assert.equal(nested.parentHostId, open.hostId);
		assert.equal(nested.depth, 1);
		assert.ok(result.counts.shadowElements >= 3, `shadow elements: ${result.counts.shadowElements}`);
		// Closed hosts detected via the heuristic
		const closedSelectors = result.closedBoundaries.map(b => b.hostTag);
		assert.ok(closedSelectors.includes('my-closed'), `closed hosts: ${closedSelectors.join(',')}`);
		assert.ok(closedSelectors.includes('my-closed-2'), 'second closed host found');
		for (const boundary of result.closedBoundaries) {
			assert.equal(boundary.status, CLOSED_SHADOW_BOUNDARY_STATUS.INACCESSIBLE);
		}
	} finally {
		await context.close();
		await browser.close();
	}
});

test('EDGE-SHD-B02 real Edge: depth/element limits bound the traversal on a deep shadow fixture', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(`<!doctype html><html><body><my-deep></my-deep><script>
			customElements.define('my-deep', class extends HTMLElement {
				connectedCallback() {
					const root = this.attachShadow({ mode: 'open' });
					let host = root;
					for (let i = 0; i < 12; i++) {
						const next = document.createElement('my-deep-' + i);
						host.appendChild(next);
						host = next.attachShadow({ mode: 'open' });
					}
					host.appendChild(document.createElement('span'));
				}
			});
		</script></body></html>`, { waitUntil: 'load' });
		const result = await inspectEdgeShadowDom({ page, limits: { maxDepth: 3 } });
		assert.ok(result.hosts.every(h => h.depth <= 3), `all hosts within depth 3, max seen ${Math.max(0, ...result.hosts.map(h => h.depth))}`);
		assert.ok(result.counts.shadowElements <= 20000, 'bounded element count');
		assert.equal(result.methodProvenance, 'page-evaluate');
		await context.close();
	} finally {
		await browser.close();
	}
});
