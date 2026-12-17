import test from 'node:test';
import assert from 'node:assert/strict';
import { describeConnection, browserCapabilities, sanitizeDiagnosticText } from './connectionResult.js';

function fakeBrowser({ engine = 'chromium', remote = false, version = '120.0.6099.109', brandedBinary = null, browserCode = null, browserLabel = null } = {}) {
	const plan = { ...(remote ? { remote: true } : {}), ...(browserCode ? { browserCode } : {}), ...(browserLabel ? { browser: browserLabel } : {}) };
	return {
		engine, version: () => version, plan,
		// Phase 09 Edge (#24365): real browsers expose brandFacts(); fakes mirror it.
		brandFacts: brandedBinary ? () => brandedBinary : () => null,
	};
}

test('connection result: Chromium local carries CDP as connectionMethod with protocol capabilities', () => {
	const info = describeConnection(fakeBrowser(), { session: { id: 'run-1', projectId: 'P1' } });
	assert.equal(info.connectionMethod, 'cdp');
	assert.equal(info.browserEngine, 'chromium');
	assert.equal(info.browserName, 'Chromium');
	assert.equal(info.browserVersion, '120.0.6099.109');
	assert.ok(info.supportedCapabilities.includes('cdp-protocol'));
	assert.ok(info.supportedCapabilities.includes('cdp-dom-snapshot'));
	assert.ok(!info.unsupportedCapabilities.some(c => c.startsWith('cdp-protocol')));
	assert.ok(info.unsupportedCapabilities.some(c => c.includes('webdriver-bidi')));
	// Playwright's browser.version() is synchronous — the contract calls it directly.
	assert.equal(info.browserVersion, '120.0.6099.109');
	// Contract fields present even when null.
	assert.equal(info.executionId, null);
	assert.equal(info.projectId, 'P1');
	assert.equal(info.sessionId, 'run-1');
	assert.equal(info.runId, 'run-1');
});

test('connection result: Firefox honestly reports CDP unsupported, playwright method', () => {
	const info = describeConnection(fakeBrowser({ engine: 'firefox' }), {});
	assert.equal(info.connectionMethod, 'playwright');
	assert.ok(info.unsupportedCapabilities.some(c => c.startsWith('cdp-protocol')));
	assert.ok(!info.supportedCapabilities.includes('cdp-protocol'));
	assert.ok(info.unsupportedCapabilities.some(c => c.includes('webdriver-bidi')));
});

test('connection result: WebKit honestly reports CDP unsupported', () => {
	const info = describeConnection(fakeBrowser({ engine: 'webkit' }), {});
	assert.equal(info.connectionMethod, 'playwright');
	assert.ok(info.unsupportedCapabilities.some(c => c.startsWith('cdp-protocol (Chromium-only)')));
});

test('connection result: remote Chromium reports CDP unsupported (connectOverCDP limitation)', () => {
	const info = describeConnection(fakeBrowser({ engine: 'chromium', remote: true }), {});
	assert.equal(info.connectionMethod, 'playwright');
	assert.ok(info.unsupportedCapabilities.some(c => c.includes('remote connectOverCDP')));
});

test('connection result: BiDi unsupported is always reported with the evidence, never simulated', () => {
	for (const engine of ['chromium', 'firefox', 'webkit']) {
		const info = describeConnection(fakeBrowser({ engine }), {});
		const bidi = info.unsupportedCapabilities.find(c => c.includes('webdriver-bidi'));
		assert.ok(bidi, `engine ${engine} must list BiDi unsupported`);
		assert.ok(bidi.includes('Playwright 1.62.0'), 'the BiDi note must cite the installed version');
	}
});

test('connection result: error details are sanitized — tokens/cookies/headers never pass through', () => {
	const info = describeConnection(fakeBrowser(), {
		healthSnapshot: { status: 'failed', errorDetails: 'authorization: Bearer abc123-secret-token failed' }
	});
	assert.ok(!JSON.stringify(info).includes('abc123-secret-token'));
	assert.ok(info.errorDetails.includes('[redacted]'));
});

test('connection result: health snapshot fields carry through', () => {
	const info = describeConnection(fakeBrowser(), {
		healthSnapshot: {
			status: 'unresponsive',
			connectedAt: 111,
			lastHealthCheck: 222,
			lastSuccessfulCommunication: 222,
			lastResponseTimeMs: 45,
			healthPollEnabled: true
		}
	});
	assert.equal(info.connectionStatus, 'unresponsive');
	assert.equal(info.connectedAt, 111);
	assert.equal(info.lastHealthCheck, 222);
	assert.equal(info.lastResponseTimeMs, 45);
	assert.equal(info.healthPollEnabled, true);
});

test('connection result: capabilities helper separates supported from unsupported', () => {
	const localChromium = browserCapabilities({ engineId: 'chromium' });
	assert.ok(localChromium.supported.includes('cdp-protocol'));
	assert.ok(localChromium.supported.includes('playwright-automation'));
	const firefox = browserCapabilities({ engineId: 'firefox' });
	assert.ok(firefox.supported.includes('playwright-automation'));
	assert.ok(firefox.unsupported.some(c => c.startsWith('cdp-protocol')));
});

test('connection result: sanitizeDiagnosticText trims and scrubs', () => {
	assert.equal(sanitizeDiagnosticText(null), null);
	assert.equal(sanitizeDiagnosticText(''), null);
	const long = 'x'.repeat(500);
	assert.equal(sanitizeDiagnosticText(long).length, 300);
	assert.ok(sanitizeDiagnosticText('Cookie: session=secret').includes('[redacted]'));
});

// Phase 09 Edge P1 (#24365) — brand-honest browserName.
test('connection result: branded Edge binary genuinely launched → Microsoft Edge name, brand facts set', () => {
	const info = describeConnection(fakeBrowser({
		brandedBinary: { path: '/workspace/.local-browsers/edge/.../microsoft-edge', fallbackUsed: false, browserCode: 'edge' },
		browserCode: 'edge',
	}), { session: { id: 'run-1' } });
	assert.equal(info.browserName, 'Microsoft Edge');
	assert.equal(info.browserBrand, 'edge');
	assert.equal(info.brandFallback, false);
	assert.equal(info.browserEngine, 'chromium'); // engine honesty preserved
});

test('connection result: branded binary that fell back → honest fallback note, never the brand', () => {
	const info = describeConnection(fakeBrowser({
		brandedBinary: { path: '/x/msedge', fallbackUsed: true, error: 'spawn failed', browserCode: 'edge' },
		browserCode: 'edge',
	}), {});
	assert.equal(info.browserBrand, null);
	assert.equal(info.brandFallback, true);
	assert.ok(info.browserName.startsWith('Microsoft Edge (fallback: bundled Chromium engine'));
	assert.ok(info.browserName.includes('spawn failed'));
});

test('connection result: no branded binary → legacy engine labels, brand fields null/false', () => {
	for (const engine of ['chromium', 'firefox', 'webkit']) {
		const info = describeConnection(fakeBrowser({ engine }), {});
		assert.equal(info.browserBrand, null, engine);
		assert.equal(info.brandFallback, false, engine);
		assert.equal(info.browserName, engine === 'chromium' ? 'Chromium' : engine === 'firefox' ? 'Firefox' : 'WebKit');
	}
});

test('connection result: other branded builds label correctly (chrome/brave/opera)', () => {
	for (const [code, label] of [['chrome', 'Google Chrome'], ['brave', 'Brave'], ['opera', 'Opera']]) {
		const info = describeConnection(fakeBrowser({
			brandedBinary: { path: '/x/' + code, fallbackUsed: false, browserCode: code },
			browserCode: code,
		}), {});
		assert.equal(info.browserName, label, code);
		assert.equal(info.browserBrand, code);
	}
});

test('connection result: legacy browser object without brandFacts() keeps the exact legacy shape', () => {
	const info = describeConnection({ engine: 'chromium', version: () => '120', plan: {} }, {});
	assert.equal(info.browserName, 'Chromium');
	assert.equal(info.browserBrand, null);
	assert.equal(info.brandFallback, false);
});
