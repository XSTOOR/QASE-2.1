/**
 * Phase 09 Edge P1 (#24365) — brand-honest identity unit tests.
 *
 * deriveBrowserBrand / describeFallbackBrand / brandLabelForCode contract:
 * a branded binary that genuinely launched on chromium → brand label + real
 * version; fallback → honest note, never the brand; plain engine runs →
 * engine label with null brand. Never invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBrowserBrand, describeFallbackBrand, brandLabelForCode } from './browserBrand.js';

const BASE = { browserEngine: 'chromium', browserVersion: '120.0.2212.61' };

test('brand: genuinely-launched Edge binary → Microsoft Edge label with version', () => {
	const identity = deriveBrowserBrand({
		...BASE,
		brandedBinary: { path: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge', fallbackUsed: false },
		browserCode: 'edge',
	});
	assert.equal(identity.browserBrand, 'edge');
	assert.equal(identity.browserName, 'Microsoft Edge 120.0.2212.61');
	assert.equal(identity.branded, true);
	assert.equal(identity.brandFallback, false);
	assert.equal(identity.engine, 'chromium');
});

test('brand: genuinely-launched binary without version → brand label only', () => {
	const identity = deriveBrowserBrand({
		browserEngine: 'chromium', browserVersion: null,
		brandedBinary: { path: '/x/msedge', fallbackUsed: false },
		browserCode: 'edge',
	});
	assert.equal(identity.browserName, 'Microsoft Edge');
});

test('brand: fallback binary → browserBrand null (never claims the brand)', () => {
	const identity = deriveBrowserBrand({
		...BASE,
		brandedBinary: { path: '/x/msedge', fallbackUsed: true, error: 'launch failed' },
		browserCode: 'edge',
	});
	assert.equal(identity.browserBrand, null);
	assert.equal(identity.branded, false);
	assert.equal(identity.brandFallback, true);
	// engine label stands; the fallback note is describeFallbackBrand's job
	assert.equal(identity.browserName, 'Chromium');
});

test('brand: fallback description is honest and includes the reason', () => {
	const fallback = describeFallbackBrand({ requestedBrowserName: 'Microsoft Edge', error: 'Process failed to spawn' });
	assert.equal(fallback.browserBrand, null);
	assert.equal(fallback.brandFallback, true);
	assert.ok(fallback.browserName.startsWith('Microsoft Edge (fallback: bundled Chromium engine'));
	assert.ok(fallback.browserName.includes('Process failed to spawn'));
});

test('brand: no branded binary at all → plain engine label, null brand', () => {
	for (const engine of ['chromium', 'firefox', 'webkit']) {
		const identity = deriveBrowserBrand({ ...BASE, browserEngine: engine, brandedBinary: null, browserCode: engine === 'chromium' ? 'edge' : null });
		assert.equal(identity.browserBrand, null, `${engine} must never get a brand without a branded binary`);
		assert.equal(identity.browserName, engine === 'chromium' ? 'Chromium' : engine === 'firefox' ? 'Firefox' : 'WebKit');
	}
	// null engine → 'unknown', still no brand
	const unknown = deriveBrowserBrand({ brandedBinary: null });
	assert.equal(unknown.browserName, 'unknown');
	assert.equal(unknown.browserBrand, null);
});

test('brand: branded binary on a non-chromium engine → no brand (branded builds are chromium-only)', () => {
	const identity = deriveBrowserBrand({
		browserEngine: 'firefox', browserVersion: '131.0',
		brandedBinary: { path: '/x/msedge', fallbackUsed: false },
		browserCode: 'edge',
	});
	assert.equal(identity.browserBrand, null);
	assert.equal(identity.browserName, 'Firefox');
});

test('brand: unknown brand code on a genuinely-launched branded binary falls back safely', () => {
	const identity = deriveBrowserBrand({
		...BASE,
		brandedBinary: { path: '/x/mystery-browser', fallbackUsed: false },
		browserCode: 'mystery',
		browserName: 'Mystery Browser',
	});
	// unknown code → generic brand token, display name from environment
	assert.equal(identity.browserBrand, 'chromium-brand');
	assert.equal(identity.browserName, 'Mystery Browser 120.0.2212.61');
});

test('brand: other known brands label correctly', () => {
	for (const [code, label] of [['chrome', 'Google Chrome'], ['brave', 'Brave'], ['opera', 'Opera'], ['edge', 'Microsoft Edge']]) {
		assert.equal(brandLabelForCode(code), label, `brandLabelForCode(${code})`);
	}
	assert.equal(brandLabelForCode(''), null);
	assert.equal(brandLabelForCode(null), null);
});
