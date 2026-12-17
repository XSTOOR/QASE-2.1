/**
 * Edge Phase 05 tests — snapshotCdp adapter + snapshotService capture.
 * Tickets #24476. EDGE-SNP-001..006, EDGE-CDP-001..003.
 *
 * Unit tests use injectable seams (fake cdpService, fake page); the
 * browser-gated tests (EDGE-SNP-B*) run against REAL Microsoft Edge via the
 * Phase 02 layer when QASE_RUN_BROWSER_TESTS=1 and QASE_EDGE_ENABLED=true —
 * never a substituted browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeSnapshotCdpManager, SNAPSHOT_METHOD, EDGE_SNAPSHOT_CDP_VERSION } from './snapshotCdp.js';
import { createEdgeSnapshotService, EDGE_SNAPSHOT_TRIGGERS, EDGE_SNAPSHOT_READINESS, contentHashOfRecord } from './snapshotService.js';

	const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

/** Real Edge launch helpers — wired exactly like the production layer. */
async function realEdgeBrowser() {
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
	if (!init.ok) {
		await adapter.cleanup?.();
		return { ok: false, reason: init.reason ?? 'Edge initialization failed', adapter: null, browser: null };
	}
	return { ok: true, adapter, browser: adapter._browser() };
}

/** Fake edge CDP service with configurable state/domains/send outcomes. */
function fakeCdpService({ state = 'available', domains = {}, sendOutcome } = {}) {
	return {
		state: () => state,
		capability: (area) => (domains[area] ?? { area, status: 'UNKNOWN' }),
		send: sendOutcome ?? (async () => ({ ok: true, result: { strings: [], documents: [] } })),
	};
}

/** Minimal fake page: settle + evaluate seams. */
function fakePage({ url = 'https://example.test/page', evaluateImpl, waitForLoadState } = {}) {
	return {
		url: () => url,
		isClosed: () => false,
		evaluate: evaluateImpl ?? (async () => { throw new Error('evaluate not configured'); }),
		waitForLoadState: waitForLoadState ?? (async () => {}),
	};
}

// ---------------------------------------------------------------------------
describe('EDGE-CDP · snapshot CDP adapter (qa-contract bridge)', () => {

	test('EDGE-CDP-001: supported DOMSnapshot domain — completed result mapped with result payload', async () => {
		const cdpService = fakeCdpService({
			state: 'available',
			domains: { DOMSnapshot: { area: 'DOMSnapshot', status: 'SUPPORTED' } },
			sendOutcome: async () => ({ ok: true, result: { strings: ['a'], documents: [{ frameId: 0 }] } }),
		});
		const manager = createEdgeSnapshotCdpManager({ cdpService });
		const outcome = await manager.send(fakePage(), SNAPSHOT_METHOD, { computedStyles: [] });
		assert.equal(outcome.status, 'completed');
		assert.deepEqual(outcome.result, { strings: ['a'], documents: [{ frameId: 0 }] });
		assert.equal(outcome.code, null);
	});

	test('EDGE-CDP-002: unavailable/unsupported CDP service — honest skipped, never a failure', async () => {
		for (const state of ['unavailable', 'unsupported', 'closed', 'failed']) {
			const manager = createEdgeSnapshotCdpManager({ cdpService: fakeCdpService({ state }) });
			const outcome = await manager.send(fakePage(), SNAPSHOT_METHOD, {});
			assert.equal(outcome.status, 'skipped', `state=${state}`);
			assert.ok(outcome.code?.startsWith('EDGE_CDP_'), `state=${state}`);
			assert.ok(outcome.reason?.length > 0, `state=${state}`);
		}
	});

	test('EDGE-CDP-002b: domain recorded unsupported — skipped with domain reason (never bypassed)', async () => {
		const manager = createEdgeSnapshotCdpManager({
			cdpService: fakeCdpService({ state: 'available', domains: { DOMSnapshot: { area: 'DOMSnapshot', status: 'UNSUPPORTED', reason: 'enable attempt failed' } } }),
		});
		const outcome = await manager.send(fakePage(), SNAPSHOT_METHOD, {});
		assert.equal(outcome.status, 'skipped');
		assert.equal(outcome.code, 'EDGE_CDP_DOMAIN_UNSUPPORTED');
	});

	test('EDGE-CDP-003: command failure maps to failed with reason — no false success', async () => {
		const manager = createEdgeSnapshotCdpManager({
			cdpService: fakeCdpService({ sendOutcome: async () => ({ ok: false, reason: 'DOMSnapshot.captureSnapshot timed out' }) }),
		});
		const outcome = await manager.send(fakePage(), SNAPSHOT_METHOD, {});
		assert.equal(outcome.status, 'failed');
		assert.match(outcome.reason, /timed out/);
		assert.equal(outcome.code, 'EDGE_CDP_COMMAND_FAILED');
	});

	test('EDGE-CDP-003b: cdpService.send throwing maps to failed (command error)', async () => {
		const manager = createEdgeSnapshotCdpManager({
			cdpService: { state: () => 'available', capability: () => ({ area: 'DOMSnapshot', status: 'SUPPORTED' }), send: async () => { throw new Error('Session closed mid-command'); } },
		});
		const outcome = await manager.send(fakePage(), SNAPSHOT_METHOD, {});
		assert.equal(outcome.status, 'failed');
		assert.equal(outcome.code, 'EDGE_CDP_COMMAND_ERROR');
	});

	test('EDGE-CDP-003c: unsupported verdict from send() maps to skipped, not failed', async () => {
		const manager = createEdgeSnapshotCdpManager({
			cdpService: fakeCdpService({ sendOutcome: async () => ({ ok: false, unsupported: true, reason: 'domain DOMSnapshot was detected unsupported' }) }),
		});
		const outcome = await manager.send(fakePage(), SNAPSHOT_METHOD, {});
		assert.equal(outcome.status, 'skipped');
		assert.equal(outcome.code, 'EDGE_CDP_COMMAND_UNSUPPORTED');
	});

	test('EDGE-CDP-003d: non-snapshot methods are refused honestly (adapter is scoped)', async () => {
		const manager = createEdgeSnapshotCdpManager({ cdpService: fakeCdpService() });
		const outcome = await manager.send(fakePage(), 'DOM.getDocument', {});
		assert.equal(outcome.status, 'failed');
		assert.equal(outcome.code, 'EDGE_CDP_ADAPTER_METHOD_REFUSED');
	});

	test('adapter metadata is present (version/kind)', () => {
		const manager = createEdgeSnapshotCdpManager({ cdpService: fakeCdpService() });
		assert.equal(manager.adapterVersion, EDGE_SNAPSHOT_CDP_VERSION);
		assert.equal(manager.kind, 'edge-cdp-manager-adapter');
		assert.equal(manager.isEdgeCdpAdapter, true);
	});
});

// ---------------------------------------------------------------------------
describe('EDGE-SNP · snapshot capture service (unit, fake page)', () => {

	/** Fake evaluate that answers both script shapes used by the service. */
	function evaluateFor({ records = [], settle = { settled: true, mutations: 2, quietMs: 50 } } = {}) {
		return async (script) => {
			if (typeof script === 'string' && script.includes('MutationObserver')) {
				// settle probe
				return settle;
			}
			if (typeof script === 'string' && script.includes('createTreeWalker')) {
				// extraction walk
				return { records, counts: { discovered: records.length, inspected: records.length, excluded: 0, uninspected: 0 }, stopped: 'no', limit: 20000 };
			}
			return null;
		};
	}

	const sampleRecords = [
		{ elementId: 'e1', parentIndex: null, tagName: 'html', attributes: {}, text: '', directText: '' },
		{ elementId: 'e2', parentIndex: 0, tagName: 'body', attributes: {}, text: '', directText: '' },
		{ elementId: 'e3', parentIndex: 1, tagName: 'button', attributes: { id: 'btn' }, text: 'Click', directText: 'Click', rect: { x: 0, y: 0, width: 10, height: 10 }, computed: { display: 'block', visibility: 'visible', opacity: '1', position: 'static' } },
	];

	test('EDGE-SNP-001: initial snapshot — baseline metadata, parentSnapshotId null, status completed', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({ evaluateImpl: evaluateFor({ records: sampleRecords }) }),
			sessionId: 'edge-test-0001',
			sessionInfo: { browserName: 'Microsoft Edge', browserVersion: '124.0.2478.67', browserChannel: 'stable', headless: true },
			cdpService: null, // no CDP → evaluate fallback path
		});
		const record = await service.capture({ trigger: 'initial' });
		assert.equal(record.snapshotStatus, 'completed');
		assert.equal(record.captureTrigger, 'initial');
		assert.equal(record.parentSnapshotId, null);
		assert.equal(service.baselineId(), record.snapshotId);
		assert.ok(record.snapshotId.startsWith('edge-snap-edge-test-0001-1'));
		assert.equal(record.methodProvenance, 'playwright-evaluate');
		assert.equal(record.cdpFallbackReason, 'No CDP service bound to this Edge session.');
		assert.ok(record.edge.provenance === 'real-microsoft-edge-playwright');
		assert.equal(record.browserVersion, '124.0.2478.67');
		assert.equal(record.counts.elements, 3);
		assert.ok(record.url.startsWith('https://example.test'));
		assert.ok(record.contentHash.length === 32);
	});

	test('EDGE-SNP-002: subsequent snapshot — trigger + parentSnapshotId lineage to previous', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({ evaluateImpl: evaluateFor({ records: sampleRecords }) }),
			sessionId: 'edge-test-0002',
		});
		const first = await service.capture({ trigger: 'initial' });
		const second = await service.capture({ trigger: 'after-interaction' });
		assert.equal(second.captureTrigger, 'after-interaction');
		assert.equal(second.parentSnapshotId, first.snapshotId);
		assert.equal(service.sequence(), 2);
		// Explicit parent override wins.
		const third = await service.capture({ trigger: 'manual', parentId: first.snapshotId });
		assert.equal(third.parentSnapshotId, first.snapshotId);
	});

	test('EDGE-SNP-002b: unknown trigger falls back to manual (vocabulary honored)', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({ evaluateImpl: evaluateFor({ records: sampleRecords }) }),
			sessionId: 'edge-test-0003',
		});
		const record = await service.capture({ trigger: 'bogus-trigger' });
		assert.equal(record.captureTrigger, 'manual');
		assert.ok(EDGE_SNAPSHOT_TRIGGERS.includes('manual'));
	});

	test('EDGE-SNP-003: after-interaction trigger metadata present', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({ evaluateImpl: evaluateFor({ records: sampleRecords }) }),
			sessionId: 'edge-test-0004',
		});
		const record = await service.capture({ trigger: 'after-interaction' });
		assert.equal(record.captureTrigger, 'after-interaction');
		assert.ok(EDGE_SNAPSHOT_TRIGGERS.includes('after-interaction'));
	});

	test('EDGE-SNP-004: readiness timeout on a churning page — partial status with honest reason', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({
				evaluateImpl: evaluateFor({
					records: sampleRecords,
					settle: { settled: false, mutations: 999, quietMs: 50, reason: 'The DOM kept changing within the bounded quiet window.' },
				}),
			}),
			sessionId: 'edge-test-0005',
			quietMs: 50,
		});
		const record = await service.capture({ trigger: 'manual' });
		assert.equal(record.snapshotStatus, 'partially completed');
		assert.equal(record.code, 'EDGE_SNAPSHOT_READINESS_TIMEOUT');
		assert.match(record.reason, /kept changing/i);
		assert.equal(record.readinessState, EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT);
		assert.equal(record.truncationMetadata.truncated, true);
		assert.equal(record.truncationMetadata.reason, record.reason);
	});

	test('EDGE-SNP-005: network-idle readiness that never resolves — honest fallback, never a hang', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({
				evaluateImpl: evaluateFor({ records: sampleRecords }),
				waitForLoadState: async () => { throw new Error('Timeout 3000ms exceeded'); },
			}),
			sessionId: 'edge-test-0006',
			readiness: 'network-idle',
			networkIdleTimeoutMs: 300,
		});
		const record = await service.capture({ trigger: 'manual' });
		// NETWORK_IDLE is never the only gate: load wait failed, settle ran.
		assert.ok([EDGE_SNAPSHOT_READINESS.DOM_CONTENT_LOADED, EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT].includes(record.readinessState));
		assert.equal(record.snapshotStatus, record.readinessState === EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT ? 'partially completed' : 'completed');
		if (record.readinessState === EDGE_SNAPSHOT_READINESS.DOM_CONTENT_LOADED) {
			assert.match(record.cdpFallbackReason ?? record.reason ?? '', /networkidle was not reached|No CDP service/);
		}
	});

	test('EDGE-SNP-006: large DOM — evaluate walk hit the limit → partial with truncationMetadata', async () => {
		const manyRecords = Array.from({ length: 50 }, (_, i) => ({
			elementId: `e${i + 1}`, parentIndex: i === 0 ? null : i - 1, tagName: 'div',
			attributes: {}, text: `n${i}`, directText: `n${i}`,
		}));
		const service = createEdgeSnapshotService({
			page: fakePage({
				evaluateImpl: async (script) => {
					if (script.includes('MutationObserver')) return { settled: true, mutations: 0, quietMs: 50 };
					return { records: manyRecords.slice(0, 10), counts: { discovered: 50, inspected: 10, excluded: 0, uninspected: 40 }, stopped: 'limit', limit: 10 };
				},
			}),
			sessionId: 'edge-test-0007',
			limits: { maxNodes: 10, maxBytes: 2 * 1024 * 1024 },
			// Inject a walk-result seam so discovered reflects the fake walk
			// counts rather than re-running the shared extraction.
			_walkResult: { records: manyRecords.slice(0, 10), counts: { discovered: 50, inspected: 10, excluded: 0, uninspected: 40 }, stopped: 'limit', limit: 10 },
		});
		const record = await service.capture({ trigger: 'manual' });
		assert.equal(record.snapshotStatus, 'partially completed');
		assert.equal(record.counts.elements, 10);
		assert.equal(record.counts.discovered, 50);
		assert.equal(record.truncationMetadata.truncated, true);
		assert.match(record.reason, /limit/i);
	});

	test('EDGE-SNP-006b: closed page — honest failed record, no fabricated content', async () => {
		const service = createEdgeSnapshotService({
			page: { url: () => 'about:blank', isClosed: () => true, evaluate: async () => { throw new Error('should not run'); } },
			sessionId: 'edge-test-0008',
		});
		const record = await service.capture({ trigger: 'manual' });
		assert.equal(record.snapshotStatus, 'failed');
		assert.equal(record.code, 'EDGE_SNAPSHOT_PAGE_CLOSED');
		assert.deepEqual(record.documents, []);
		assert.equal(record.methodProvenance, 'none');
	});

	test('EDGE-SNP-006c: extraction throwing — failed record with the error, history preserved', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({
				evaluateImpl: async (script) => {
					if (script.includes('MutationObserver')) return { settled: true, mutations: 0, quietMs: 50 };
					throw new Error('Execution context was destroyed');
				},
			}),
			sessionId: 'edge-test-0009',
		});
		const record = await service.capture({ trigger: 'manual' });
		assert.equal(record.snapshotStatus, 'failed');
		assert.equal(record.code, 'EDGE_SNAPSHOT_CAPTURE_FAILED');
		assert.match(record.reason, /Execution context was destroyed/);
	});

	test('snapshot history is bounded (memory guard, honest retention to storage layer)', async () => {
		const service = createEdgeSnapshotService({
			page: fakePage({ evaluateImpl: evaluateFor({ records: sampleRecords }) }),
			sessionId: 'edge-test-0010',
		});
		for (let i = 0; i < 60; i++) await service.capture({ trigger: 'manual' });
		assert.equal(service.history().length, 50);
		assert.equal(service.sequence(), 60);
	});

	test('contentHashOfRecord: identical documents → identical hash; changed content → different hash', () => {
		const base = { documents: [{ frameId: 'main', documentURL: 'u', elements: [{ nodeName: 'DIV', attributes: { id: 'a' }, textValue: 'x' }] }] };
		assert.equal(contentHashOfRecord(base), contentHashOfRecord(structuredClone(base)));
		const changed = structuredClone(base);
		changed.documents[0].elements[0].attributes.id = 'b';
		assert.notEqual(contentHashOfRecord(base), contentHashOfRecord(changed));
	});
});

// ---------------------------------------------------------------------------
describe('EDGE-SNP · browser-gated (REAL Microsoft Edge)', () => {

	test('EDGE-SNP-B01: real Edge initial + after-interaction captures with lineage and honest status', { skip: !GATED }, async () => {
		const { ok, reason, adapter, browser } = await realEdgeBrowser();
		assert.ok(ok, reason ?? 'Edge must initialize for browser-gated tests');
		assert.ok(browser);
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.setContent('<html><body><button id="btn">One</button><span id="out"></span></body></html>', { waitUntil: 'domcontentloaded' });
			const service = createEdgeSnapshotService({
				page,
				sessionId: 'edge-b01',
				sessionInfo: { browserName: 'Microsoft Edge', browserVersion: browser.version?.(), browserChannel: 'stable', headless: true },
				quietMs: 100,
			});
			const first = await service.capture({ trigger: 'initial' });
			assert.equal(first.snapshotStatus, 'completed');
			assert.equal(first.captureTrigger, 'initial');
			assert.equal(first.parentSnapshotId, null);
			assert.equal(first.methodProvenance, 'playwright-evaluate');
			assert.equal(service.baselineId(), first.snapshotId);
			assert.ok(first.counts.elements >= 3);

			// Interaction then capture.
			await page.evaluate("document.getElementById('btn').addEventListener('click', () => { document.getElementById('out').textContent = 'clicked'; })");
			await page.click('#btn');
			const second = await service.capture({ trigger: 'after-interaction' });
			assert.equal(second.snapshotStatus, 'completed');
			assert.equal(second.captureTrigger, 'after-interaction');
			assert.equal(second.parentSnapshotId, first.snapshotId);
			assert.ok(second.counts.elements >= first.counts.elements);
			assert.notEqual(second.contentHash, first.contentHash, 'text change must alter the content hash');

			// Identical state → duplicate hash contract.
			const third = await service.capture({ trigger: 'manual' });
			assert.equal(third.contentHash, second.contentHash);
			await context.close();
		} finally {
			await adapter.cleanup();
		}
	});

	test('EDGE-SNP-B02: real Edge navigation — new document context on the new snapshot', { skip: !GATED }, async () => {
		const { ok, reason, adapter, browser } = await realEdgeBrowser();
		assert.ok(ok, reason ?? 'Edge must initialize for browser-gated tests');
		// Real navigation needs real URLs (setContent keeps about:blank) — a
		// throwaway local server provides two distinct documents.
		const http = await import('node:http');
		const server = http.createServer((req, res) => {
			const pageA = '<html><head><title>A</title></head><body><h1>Page A</h1></body></html>';
			const pageB = '<html><head><title>B</title></head><body><h1>Page B</h1><p id="b-only">b</p></body></html>';
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(req.url === '/b' ? pageB : pageA);
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const base = `http://127.0.0.1:${server.address().port}`;
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.goto(`${base}/a`, { waitUntil: 'domcontentloaded' });
			const service = createEdgeSnapshotService({ page, sessionId: 'edge-b02', quietMs: 100 });
			const before = await service.capture({ trigger: 'initial' });
			assert.equal(before.snapshotStatus, 'completed');

			await page.goto(`${base}/b`, { waitUntil: 'domcontentloaded' });
			assert.equal(await page.title(), 'B');
			const after = await service.capture({ trigger: 'after-navigation' });
			assert.equal(after.captureTrigger, 'after-navigation');
			assert.notEqual(after.documentId, before.documentId, 'new document context recorded');
			assert.equal(after.parentSnapshotId, before.snapshotId);
			assert.ok(after.counts.elements > 0);
			await context.close();
		} finally {
			server.close();
			await adapter.cleanup();
		}
	});
});
