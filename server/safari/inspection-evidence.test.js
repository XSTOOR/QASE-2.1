'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariPageFacade } from './pageFacade.js';
import { createSafariUrlGuard } from './urlGuard.js';
import { createSafariDomInspectionAdapter, SAFARI_DOM_EXTRACTION_SCRIPT } from './domInspectionAdapter.js';
import { createSafariScreenshotAdapter } from './screenshotAdapter.js';
import { detectSafariCapabilities } from './capabilities.js';
import { safariResult } from './errors.js';

// ---------------------------------------------------------------------------
// Fake WebDriver + facade tests
// ---------------------------------------------------------------------------

/** Minimal fake driver: W3C-ish command surface the facade uses. */
function fakeDriver(overrides = {}) {
	return Object.assign({
		executeScript(script) { this.lastScript = script; return { ok: true, status: 'initialized', value: undefined }; },
		takeScreenshot() { return { ok: true, status: 'initialized', value: 'ZmFrZS1wbmc=' }; }, // base64 'fake-png'
		get(url) { this.lastGoto = url; return { ok: true, status: 'initialized', value: url }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/page' }; }
	}, overrides);
}

const ALLOWED = ['https://example.com'];

function facadeFor(driver, extra = {}) {
	return createSafariPageFacade({
		driver,
		targetUrl: 'https://example.com/target',
		env: {},
		allowedOriginsOverride: ALLOWED,
		logger: { info() {}, event() { return {}; } },
		...extra
	});
}

test('facade.evaluate passes the script through and returns the W3C result', async () => {
	const driver = fakeDriver();
	const facade = facadeFor(driver);
	const result = await facade.evaluate('return document.title;');
	assert.equal(result.ok, true);
	assert.equal(driver.lastScript, 'return document.title;');
});

test('facade.evaluate blocks destructive scripts (write-blocking convention)', async () => {
	const facade = facadeFor(fakeDriver());
	const blocked = await facade.evaluate('localStorage.clear();');
	assert.equal(blocked.status, 'capability_unsupported');
	assert.match(blocked.reason, /write-blocking/);
	const cookie = await facade.evaluate('document.cookie = "x=y";');
	assert.equal(cookie.status, 'capability_unsupported');
});

test('facade.evaluate rejects empty and oversized scripts', async () => {
	const facade = facadeFor(fakeDriver());
	assert.equal((await facade.evaluate('')).status, 'capability_unsupported');
	assert.equal((await facade.evaluate('x'.repeat(2_000_001))).status, 'capability_unsupported');
});

test('facade.goto allows allowed origins and blocks unauthorized navigation', async () => {
	const driver = fakeDriver();
	// resolveHost injection (#24142): the URL-guard gate wraps the REAL
	// browserPolicy; injecting the resolver keeps the test offline while
	// exercising the real DNS-path decision logic.
	const facade = facadeFor(driver, {
		urlGuard: createSafariUrlGuard({
			targetUrl: 'https://example.com/target',
			env: {},
			resolveHost: async () => [{ address: '93.184.216.34' }]
		})
	});
	const ok = await facade.goto('https://example.com/next');
	assert.equal(ok.ok, true);
	const blocked = await facade.goto('https://evil.example.net/');
	assert.equal(blocked.status, 'capability_unsupported');
	// Either gate can legitimately block a foreign origin: the full-policy
	// URL guard (gate 1, decision.code SAFARI_URL_*) or the string-origin
	// allowlist (gate 2). Assert the block reason names the origin guard.
	assert.match(blocked.reason, /URL guard|allowed origins/);
	assert.equal(driver.lastGoto, 'https://example.com/next', 'blocked navigation must not reach the driver');
});

test('facade.goto blocks private-network and metadata targets through the full policy (#24142)', async () => {
	const driver = fakeDriver();
	const facade = facadeFor(driver, {
		urlGuard: createSafariUrlGuard({
			targetUrl: 'https://example.com/target',
			env: { QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: 'internal.ok.example' },
			resolveHost: async (hostname) => [{ address: hostname === 'internal.ok.example' ? '10.1.1.1' : '93.184.216.34' }]
		})
	});
	// Private IP literally — blocked even though it is not in the origin list.
	const privateIp = await facade.goto('https://10.0.0.5/login');
	assert.equal(privateIp.status, 'capability_unsupported');
	assert.match(privateIp.reason, /private|reserved/i);
	// Cloud metadata — blocked before the driver is touched.
	const metadata = await facade.goto('http://169.254.169.254/latest/meta-data/');
	assert.equal(metadata.status, 'capability_unsupported');
	// Allowlisted private host passes the private-network gate (origin gate 2
	// then still decides — defense in depth, unchanged).
	const allowlisted = await facade.goto('https://internal.ok.example/');
	assert.notEqual(allowlisted.reason ?? '', /private|reserved/);
	assert.equal(driver.lastGoto, undefined, 'no blocked navigation reached the driver');
});

test('facade.addScriptTag requires content and executes it', async () => {
	const driver = fakeDriver();
	const facade = facadeFor(driver);
	const missing = await facade.addScriptTag({});
	assert.equal(missing.status, 'capability_unsupported');
	const injected = await facade.addScriptTag({ content: 'window.axe = {};' });
	assert.equal(injected.ok, true);
	assert.match(driver.lastScript, /window\.axe/);
});

test('facade.screenshot returns the W3C base64 payload', async () => {
	const facade = facadeFor(fakeDriver());
	const result = await facade.screenshot();
	assert.equal(result.ok, true);
	assert.equal(result.data?.value ?? result.value, 'ZmFrZS1wbmc=');
});

test('facade.frames marks cross-origin frames restricted, never silent', async () => {
	const driver = fakeDriver({
		executeScript() {
			return { ok: true, status: 'initialized', value: [
				{ index: 0, url: 'https://example.com/embed', sameOrigin: true },
				{ index: 1, url: 'https://other-origin.net/frame', sameOrigin: false }
			] };
		}
	});
	const facade = facadeFor(driver);
	const result = await facade.frames();
	const frames = result.data.value;
	assert.equal(frames[0].restricted, false);
	assert.equal(frames[1].restricted, true);
	assert.match(frames[1].restriction.reason, /cross-origin iframe/);
	const restrictions = facade.restrictions();
	assert.equal(restrictions.length, 1, 'the restriction must be recorded, not silently skipped');
});

test('facade requires a live driver', () => {
	assert.throws(() => createSafariPageFacade({ driver: null }), /live WebDriver driver/);
});

// ---------------------------------------------------------------------------
// DOM inspection adapter
// ---------------------------------------------------------------------------

/** Fake driver whose executeScript actually runs the extraction script on a synthetic DOM payload. */
function inspectionDriver() {
	return fakeDriver({
		executeScript(script) {
			if (!/safari-el-/.test(script)) return { ok: true, status: 'initialized', value: undefined };
			return { ok: true, status: 'initialized', value: {
				records: [
					{ elementId: 'safari-el-0', tagName: 'button', elementType: 'submit', attributes: { id: 'submit-btn', 'aria-label': 'Submit' }, text: 'Submit', cssSelector: '#submit-btn', xpathSelector: '//*[@id="submit-btn"]', rect: { x: 10, y: 20, width: 100, height: 40 }, visibilityState: 'visible', contextId: 'document' },
					{ elementId: 'safari-el-1', tagName: 'div', elementType: '', attributes: { class: 'card' }, text: 'Card content', cssSelector: 'body > div.card', xpathSelector: '/html/body/div[1]', rect: { x: 0, y: 0, width: 800, height: 600 }, visibilityState: 'visible', contextId: 'document' }
				],
				restrictions: [{ frame: 'https://other-origin.net/frame', reason: 'cross-origin iframe: access restricted by browser security policy' }],
				documentUrl: 'https://example.com/target',
				extractedAt: '2026-12-07T15:00:00.000Z'
			} };
		}
	});
}

test('inspection output validates against the standardized element record shape', async () => {
	const facade = facadeFor(inspectionDriver());
	const adapter = createSafariDomInspectionAdapter({ facade, logger: { info() {}, event() { return {}; } } });
	const result = await adapter.inspect();
	assert.equal(result.ok, true);
	const { records, restrictions, inspectionStatus } = result.data;
	assert.equal(records.length, 2);
	// Contract fields (subset of dom/inspection.js FIELD_TYPES present at initialization)
	for (const field of ['pageUrl', 'frameId', 'elementId', 'tagName', 'elementType', 'attributes', 'text', 'cssSelector', 'xpathSelector', 'rect', 'visibilityState', 'contextId', 'inspectionStatus', 'timestamp']) {
		assert.ok(field in records[0], `record must carry ${field}`);
	}
	assert.equal(records[0].frameId, 'main');
	assert.equal(records[0].pageUrl, 'https://example.com/target');
	// Restrictions honest
	assert.equal(restrictions.length, 1);
	assert.match(restrictions[0].reason, /cross-origin iframe/);
	// Phase 03 engine: the page-level status lives on the summary; the payload
	// restriction count still downgrades it honestly to 'partially completed'.
	assert.equal(result.data.summary.inspectionStatus, 'partially completed', 'restrictions downgrade the status honestly');
});

test('inspection propagates facade failures honestly', async () => {
	const facade = facadeFor(fakeDriver({ executeScript() { return { ok: false, status: 'capability_unsupported', reason: 'script blocked' }; } }));
	const adapter = createSafariDomInspectionAdapter({ facade, logger: { info() {}, event() { return {}; } } });
	const result = await adapter.inspect();
	assert.equal(result.ok, false);
	assert.equal(result.status, 'capability_unsupported');
});

test('inspection rejects unexpected payload shapes', async () => {
	const facade = facadeFor(fakeDriver({ executeScript() { return { ok: true, status: 'initialized', value: 'not-an-object' }; } }));
	const adapter = createSafariDomInspectionAdapter({ facade, logger: { info() {}, event() { return {}; } } });
	const result = await adapter.inspect();
	assert.equal(result.status, 'initialization_failed');
	assert.match(result.reason, /unexpected payload shape/);
});

test('closed shadow root restriction is documented, not claimed inspectable', () => {
	const adapter = createSafariDomInspectionAdapter({ facade: facadeFor(fakeDriver()), logger: { info() {}, event() { return {}; } } });
	const restriction = adapter.closedShadowRootRestriction('host div#app');
	assert.match(restriction.reason, /closed shadow root/);
	assert.match(restriction.alternative, /open shadow DOM/);
});

test('extraction script is self-contained JS-DOM-API code (no CDP/Chromium APIs)', () => {
	assert.match(SAFARI_DOM_EXTRACTION_SCRIPT, /document\.querySelectorAll/);
	assert.equal(/CDP|Chrome\.devtools|chrome\.|sendMessage/i.test(SAFARI_DOM_EXTRACTION_SCRIPT), false);
});

// ---------------------------------------------------------------------------
// Screenshot adapter
// ---------------------------------------------------------------------------

const liveCapabilities = () => detectSafariCapabilities({ env: {}, endpoint: { connected: true } }).reports;

function fakeArtifactStore() {
	const saved = [];
	return {
		saved,
		save(session, meta) {
			const artifactId = `ART-${saved.length + 1}`;
			const record = { artifactId, ...meta, sessionId: session.id, browser: session.runtimeFacts?.brandedBinary?.brand ?? null, launchedEngine: session.runtimeFacts?.launchedEngineId ?? null };
			saved.push(record);
			return record;
		}
	};
}

test('viewport screenshot saves through the existing artifact store with safari identity', async () => {
	const store = fakeArtifactStore();
	const facade = facadeFor(fakeDriver());
	const adapter = createSafariScreenshotAdapter({ facade, artifactStore: store, capabilityReports: liveCapabilities(), logger: { info() {}, event() { return {}; } } });
	const session = { id: 'run-safari-1' };
	const result = await adapter.captureViewport(session);
	assert.equal(result.ok, true);
	assert.equal(store.saved.length, 1);
	const saved = store.saved[0];
	assert.equal(saved.type, 'screenshot');
	assert.equal(saved.browser, 'Safari', 'evidence identity must be safari');
	assert.equal(saved.launchedEngine, 'safari');
	assert.ok(saved.bytes.length > 0);
});

test('no live capability → no artifact written, honest status', async () => {
	const store = fakeArtifactStore();
	const facade = facadeFor(fakeDriver());
	const envCaps = detectSafariCapabilities({ env: {} }).reports; // environment unavailable
	const adapter = createSafariScreenshotAdapter({ facade, artifactStore: store, capabilityReports: envCaps, logger: { info() {}, event() { return {}; } } });
	const result = await adapter.captureViewport({ id: 'run-safari-2' });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'capability_unsupported');
	assert.equal(store.saved.length, 0, 'nothing fabricated when capture is unavailable');
});

test('full-page capture honestly reports the safaridriver limitation (no silent viewport substitution)', async () => {
	const store = fakeArtifactStore();
	const facade = facadeFor(fakeDriver());
	const adapter = createSafariScreenshotAdapter({ facade, artifactStore: store, capabilityReports: liveCapabilities(), logger: { info() {}, event() { return {}; } } });
	const result = await adapter.captureFullPage({ id: 'run-safari-3' });
	assert.equal(result.status, 'partially_supported');
	assert.match(result.data.limitation, /no native full-page screenshot/);
	assert.match(result.data.alternative, /scroll/i);
	assert.equal(store.saved.length, 0, 'no viewport substitution without explicit opt-in');
	// Explicit fallback is allowed
	const fallback = await adapter.captureFullPage({ id: 'run-safari-3' }, { allowViewportFallback: true });
	assert.equal(fallback.ok, true);
	assert.equal(store.saved.length, 1);
	assert.match(store.saved[0].label, /viewport-fallback/);
});

test('empty screenshot payload → initialization_failed, no artifact', async () => {
	const store = fakeArtifactStore();
	const facade = facadeFor(fakeDriver({ takeScreenshot() { return { ok: true, status: 'initialized', value: '' }; } }));
	const adapter = createSafariScreenshotAdapter({ facade, artifactStore: store, capabilityReports: liveCapabilities(), logger: { info() {}, event() { return {}; } } });
	const result = await adapter.captureViewport({ id: 'run-safari-4' });
	assert.equal(result.status, 'initialization_failed');
	assert.equal(store.saved.length, 0);
});

test('base64 data-URL screenshots normalize to PNG buffers', async () => {
	const store = fakeArtifactStore();
	const facade = facadeFor(fakeDriver({ takeScreenshot() { return { ok: true, status: 'initialized', value: 'data:image/png;base64,ZmFrZS1wbmc=' }; } }));
	const adapter = createSafariScreenshotAdapter({ facade, artifactStore: store, capabilityReports: liveCapabilities(), logger: { info() {}, event() { return {}; } } });
	const result = await adapter.captureViewport({ id: 'run-safari-5' });
	assert.equal(result.ok, true);
	assert.ok(Buffer.isBuffer(store.saved[0].bytes));
});

test('adapters require their dependencies', () => {
	assert.throws(() => createSafariScreenshotAdapter({ facade: null, artifactStore: {} }), /page facade/);
	assert.throws(() => createSafariScreenshotAdapter({ facade: facadeFor(fakeDriver()), artifactStore: {} }), /artifact store/);
	assert.throws(() => createSafariDomInspectionAdapter({ facade: null }), /page facade/);
});
