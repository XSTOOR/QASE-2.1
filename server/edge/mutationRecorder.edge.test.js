/**
 * Edge Phase 05 tests — MutationObserver integration (ticket #24480).
 * EDGE-MUT-001..008. Unit tests use a fake page seam around the REAL
 * recorder script contract; browser-gated EDGE-MUT-B01/B02 run against
 * REAL Microsoft Edge (QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeMutationRecorder, summarizeMutationHistory, EDGE_MUTATION_RECORDER_VERSION } from './mutationRecorder.js';

const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

/**
 * Fake page implementing the recorder-script contract surface the Edge
 * wiring uses: installRecorder (evaluate of the script → {installed,already}),
 * readRecorder (evaluate of the read thunk), recorderState, framenavigated
 * events, evaluate for disconnect.
 */
function fakePage({ mutations = [], dropped = 0, documentKey = 'doc-1', shadowCoverage = { openObserved: 1, closedDetected: 0 } } = {}) {
	const listeners = { framenavigated: [] };
	// Playwright returns the SAME main-frame object instance across events —
	// identity checks (frame === page.mainFrame()) depend on it.
	const mainFrame = { id: 1 };
	let installed = false;
	let disconnected = false;
	let readCount = 0;
	return {
		listeners,
		readCount: () => readCount,
		isInstalled: () => installed,
		isDisconnected: () => disconnected,
		url: () => 'https://example.test/page',
		isClosed: () => false,
		mainFrame: () => mainFrame,
		frame: mainFrame,
		on: (event, handler) => { listeners[event] ??= []; listeners[event].push(handler); },
		removeListener: (event, handler) => { listeners[event] = (listeners[event] ?? []).filter(h => h !== handler); },
		evaluate: async (script) => {
			const source = typeof script === 'string' ? script : String(script ?? '');
			if (source.includes('__qaseMutRec.read')) {
				readCount++;
				if (!installed || disconnected) return null;
				const records = mutations.splice(0, mutations.length);
				return { records, dropped, batches: readCount, documentKey, cap: 500, paused: false, disconnected, shadowCoverage };
			}
			if (source.includes('__qaseMutRec.disconnect')) {
				disconnected = true;
				return undefined;
			}
			// Install script (MUTATION_RECORDER_SCRIPT — contains MutationObserver
			// and the install-once guard). MUST be checked before the state probe:
			// the install script itself contains 'window.__qaseMutRec &&'.
			if (source.includes('MutationObserver')) {
				if (installed && !disconnected) return { installed: false, already: true };
				installed = true;
				disconnected = false;
				return { installed: true };
			}
			if (source.includes('__qaseMutRec.state') || source.includes('window.__qaseMutRec &&')) {
				if (!installed) return null;
				return { documentKey, disconnected, shadowCoverage, records: mutations.length };
			}
			throw new Error(`fake page cannot evaluate this script: ${source.slice(0, 60)}`);
		},
	};
}

const sampleMutation = (type, overrides = {}) => ({
	batch: 1,
	timestamp: Date.now(),
	documentKey: 'doc-1',
	mutationType: type,
	target: { nodeType: 'element', tag: 'div', id: 'x' },
	...overrides,
});

// ---------------------------------------------------------------------------
describe('EDGE-MUT · mutation recorder wiring (unit, fake page)', () => {

	test('EDGE-MUT-001: insert (childList added) mutations drained with sequence + session association', async () => {
		const page = fakePage({ mutations: [sampleMutation('added', { added: { tag: 'div', id: 'inserted' } })] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-1' });
		const install = await recorder.install();
		assert.equal(install.ok, true);
		const drain = await recorder.drain();
		assert.equal(drain.mutations.length, 1);
		assert.equal(drain.mutations[0].mutationType, 'added');
		assert.equal(drain.mutations[0].sessionId, 'edge-mut-1');
		assert.equal(drain.mutations[0].sequence, 1);
		assert.ok(drain.batchId.startsWith('mut-edge-mut-1-'));
	});

	test('EDGE-MUT-002: removal mutations drained', async () => {
		const page = fakePage({ mutations: [sampleMutation('removed', { removed: { tag: 'span', id: 'gone' } })] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-2' });
		await recorder.install();
		const drain = await recorder.drain();
		assert.equal(drain.mutations[0].mutationType, 'removed');
	});

	test('EDGE-MUT-003: attribute mutations drained with attributeName + oldValue', async () => {
		const page = fakePage({ mutations: [sampleMutation('attribute', { attributeName: 'class', oldValue: 'a', currentValue: 'b' })] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-3' });
		await recorder.install();
		const drain = await recorder.drain();
		assert.equal(drain.mutations[0].attributeName, 'class');
		assert.equal(drain.mutations[0].oldValue, 'a');
	});

	test('EDGE-MUT-004: characterData mutations drained', async () => {
		const page = fakePage({ mutations: [sampleMutation('characterData', { oldValue: 'before', currentValue: 'after' })] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-4' });
		await recorder.install();
		const drain = await recorder.drain();
		assert.equal(drain.mutations[0].mutationType, 'characterData');
	});

	test('EDGE-MUT-005: shadow coverage reported honestly (open observed, closed detected never bypassed)', async () => {
		const page = fakePage({ mutations: [sampleMutation('added')], shadowCoverage: { openObserved: 3, closedDetected: 2 } });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-5' });
		await recorder.install();
		const drain = await recorder.drain();
		assert.equal(drain.coverage.shadowRoots, 3);
		assert.equal(drain.coverage.closedShadowRoots, 2);
		assert.match(drain.coverage.closedRootPolicy, /INACCESSIBLE/);
		assert.match(drain.coverage.crossOriginPolicy, /never injected/);
	});

	test('EDGE-MUT-006: main-document navigation drains + reinstalls + records an honest gap note', async () => {
		const page = fakePage({ mutations: [sampleMutation('attribute')] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-6' });
		await recorder.install();
		// Fire the main-frame navigation event like Playwright would. The
		// recorder's handler is deliberately fire-and-forget (it must never
		// block navigation), so give its async drain/reinstall a tick to settle.
		const handler = page.listeners.framenavigated[0];
		assert.ok(handler, 'framenavigated listener registered');
		await handler(page.frame);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const history = recorder.history();
		assert.ok(history.some(batch => batch.batchKind === 'navigation-drain'), 'outgoing document records drained');
		assert.ok(history.some(batch => batch.batchKind === 'navigation-gap'), 'honest gap note recorded');
		assert.ok(history.every(batch => batch.note === undefined || !batch.note?.includes('captured across')), 'no claim of capturing across the navigation');
		const state = await recorder.state();
		assert.equal(state.installed, true, 'recorder reinstalled on the new document');
		// Child-frame navigation must NOT trigger reinstallation.
		const before = (await recorder.state()).installCount;
		await handler({ id: 99 });
		assert.equal((await recorder.state()).installCount, before);
	});

	test('EDGE-MUT-007: overflow reported honestly — dropped count never zeroed silently', async () => {
		const page = fakePage({ mutations: [], dropped: 37 });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-7' });
		await recorder.install();
		const drain = await recorder.drain();
		assert.equal(drain.mutations.length, 0);
		assert.equal(drain.dropped, 37);
		const summary = summarizeMutationHistory(recorder.history());
		assert.equal(summary.dropped, 37);
	});

	test('EDGE-MUT-008: release disconnects the in-page recorder and removes the listener; second release safe', async () => {
		const page = fakePage({ mutations: [sampleMutation('added')] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-8' });
		await recorder.install();
		assert.ok(page.listeners.framenavigated.length === 1);
		const release = await recorder.release();
		assert.equal(release.ok, true);
		assert.equal(page.isDisconnected(), true, 'in-page disconnect() was invoked');
		assert.equal(page.listeners.framenavigated.length, 0, 'listener removed');
		const second = await recorder.release();
		assert.equal(second.ok, true);
		assert.equal(second.alreadyReleased, true);
		const post = await recorder.install();
		assert.equal(post.ok, false);
		assert.equal(post.code, 'EDGE_MUT_RECORDER_RELEASED');
	});

	test('drained history is bounded (memory guard)', async () => {
		const page = fakePage({ mutations: [sampleMutation('added')] });
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-9' });
		await recorder.install();
		for (let i = 0; i < 260; i++) await recorder.drain();
		assert.ok(recorder.history().length <= 200);
	});

	test('summarizeMutationHistory aggregates types, dropped, and navigation gaps honestly', () => {
		const batches = [
			{ batchKind: 'drain', at: '2026-01-01T00:00:01Z', dropped: 2, records: [sampleMutation('added'), sampleMutation('removed')] },
			{ batchKind: 'navigation-gap', at: '2026-01-01T00:00:02Z' },
			{ batchKind: 'drain', at: '2026-01-01T00:00:03Z', dropped: 0, records: [sampleMutation('attribute'), sampleMutation('characterData')] },
		];
		const summary = summarizeMutationHistory(batches);
		assert.equal(summary.batches, 2);
		assert.equal(summary.mutations, 4);
		assert.equal(summary.dropped, 2);
		assert.equal(summary.navigationGaps, 1);
		assert.equal(summary.byType.added, 1);
		assert.equal(summary.byType.removed, 1);
		assert.equal(summary.byType.attribute, 1);
		assert.equal(summary.byType.characterData, 1);
		assert.equal(summary.firstAt, '2026-01-01T00:00:01Z');
		assert.equal(summary.lastAt, '2026-01-01T00:00:03Z');
	});

	test('closed page: install and drain fail honestly, never throw', async () => {
		const page = { url: () => 'about:blank', isClosed: () => true, evaluate: async () => { throw new Error('should not run'); } };
		const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-10' });
		assert.equal((await recorder.install()).code, 'EDGE_MUT_RECORDER_PAGE_CLOSED');
		const drain = await recorder.drain();
		assert.equal(drain.code, 'EDGE_MUT_RECORDER_PAGE_CLOSED');
	});

	test('version is exported', () => {
		assert.equal(EDGE_MUTATION_RECORDER_VERSION, '1.0.0');
	});
});

// ---------------------------------------------------------------------------
describe('EDGE-MUT · browser-gated (REAL Microsoft Edge)', () => {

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

	test('EDGE-MUT-B01: real Edge — main-document + open shadow root mutations recorded', { skip: !GATED }, async () => {
		const { ok, reason, adapter, browser } = await realEdgeBrowser();
		assert.ok(ok, reason ?? 'Edge must initialize');
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.setContent('<html><body><div id="host"></div><div id="out"></div></body></html>', { waitUntil: 'domcontentloaded' });
			// Open shadow root on #host.
			await page.evaluate(() => {
				const host = document.getElementById('host');
				const root = host.attachShadow({ mode: 'open' });
				root.innerHTML = '<p id="shadow-p">inside</p>';
			});
			const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-b01', cap: 500 });
			const install = await recorder.install();
			assert.equal(install.ok, true);
			assert.ok(install.shadowCoverage?.openObserved >= 1, `open shadow root observed (got ${JSON.stringify(install.shadowCoverage)})`);
			// Wait for the recorder's shadow rescan cadence (500ms interval).
			await new Promise((resolve) => setTimeout(resolve, 700));
			// Main-document + shadow mutations.
			await page.evaluate(() => {
				const out = document.getElementById('out');
				const child = document.createElement('span');
				child.id = 'added-span';
				child.textContent = 'added';
				out.appendChild(child);
				out.firstChild?.remove?.();
				document.getElementById('host').shadowRoot.getElementById('shadow-p').textContent = 'changed inside';
			});
			await new Promise((resolve) => setTimeout(resolve, 250));
			const drain = await recorder.drain();
			assert.ok(drain.mutations.length >= 2, `expected main + shadow mutations, got ${drain.mutations.length}`);
			assert.equal(drain.dropped, 0);
			const types = new Set(drain.mutations.map(m => m.mutationType));
			assert.ok(types.has('added') || types.has('removed'), 'childList mutations recorded');
			// Shadow provenance: at least one record must carry host metadata.
			const shadowRecord = drain.mutations.find(m => m.target?.shadow || m.added?.shadow || m.shadow);
			assert.ok(shadowRecord, `a shadow-root mutation is attributed to its host: ${JSON.stringify(drain.mutations.map(m => m.target))}`);
			const release = await recorder.release();
			assert.equal(release.ok, true);
			await context.close();
		} finally {
			await adapter.cleanup();
		}
	});

	test('EDGE-MUT-B02: real Edge — navigation reinstalls the recorder (new-document mutations still captured)', { skip: !GATED }, async () => {
		const { ok, reason, adapter, browser } = await realEdgeBrowser();
		assert.ok(ok, reason ?? 'Edge must initialize');
		const http = await import('node:http');
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end(req.url === '/b'
				? '<html><head><title>B</title></head><body><div id="host2"></div></body></html>'
				: '<html><head><title>A</title></head><body><div id="host1"></div></body></html>');
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const base = `http://127.0.0.1:${server.address().port}`;
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.goto(`${base}/a`, { waitUntil: 'domcontentloaded' });
			const recorder = createEdgeMutationRecorder({ page, sessionId: 'edge-mut-b02' });
			await recorder.install();
			await page.evaluate(() => { const d = document.createElement('i'); d.id = 'a-marker'; document.body.appendChild(d); });
			await new Promise((resolve) => setTimeout(resolve, 150));
			const drainA = await recorder.drain();
			assert.ok(drainA.mutations.length >= 1, 'pre-navigation mutations captured');
			// Navigate: framenavigated fires → drain + reinstall + gap note.
			await page.goto(`${base}/b`, { waitUntil: 'domcontentloaded' });
			await new Promise((resolve) => setTimeout(resolve, 400));
			const state = await recorder.state();
			assert.equal(state.installed, true, 'recorder present on the new document');
			assert.ok(state.navigationReinstalls >= 1, 'reinstallation happened');
			await page.evaluate(() => { const d = document.createElement('b'); d.id = 'b-marker'; document.body.appendChild(d); });
			await new Promise((resolve) => setTimeout(resolve, 150));
			const drainB = await recorder.drain();
			assert.ok(drainB.mutations.length >= 1, 'post-navigation mutations captured after reinstall');
			const summary = summarizeMutationHistory(recorder.history());
			assert.ok(summary.navigationGaps >= 1, 'honest navigation-gap note retained');
			await recorder.release();
			await context.close();
		} finally {
			server.close();
			await adapter.cleanup();
		}
	});
});
