/**
 * Tests: qaBrowserStatus Edge availability provenance (Phase 02, #24437).
 * Mirrors the Safari S2 contract: real-Edge rows (browserSupport.realEdge)
 * show the REAL Microsoft Edge detail; engine-equivalent rows stay honest;
 * chrome and safari rows are regression-guarded.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { qaBrowserStatus, browserExecutionEngine } from '../public/qaBrowserStatus.js';

function edgeRow(overrides = {}) {
	return {
		envId: 'env-edge',
		browser: 'Microsoft Edge',
		browserCode: 'edge',
		browserVersion: '124',
		device: 'Desktop',
		os: 'Linux',
		osVersion: '',
		platform: 'linux',
		availability: 'AVAILABLE',
		executionType: 'browser_emulation',
		browserSupport: {
			status: 'engine_equivalent',
			reason: 'Executed on the Playwright Chromium engine — engine-equivalent to Edge.',
			engine: 'chromium'
		},
		...overrides
	};
}

const CONFIG_READY = { hybridQa: { status: 'enabled', available: true } };

function base(browserSupport) {
	return {
		fetchState: 'loaded',
		configurations: [edgeRow({ browserSupport })],
		envIds: ['env-edge'],
		mode: 'hybrid',
		config: CONFIG_READY
	};
}

test('EDGE-PRV-001: engine-equivalent Edge rows show the honest engine-equivalent detail', () => {
	const model = qaBrowserStatus(base({
		status: 'engine_equivalent',
		reason: 'Executed on the Playwright Chromium engine — engine-equivalent to Edge.',
		engine: 'chromium'
	}));
	assert.equal(model.state, 'ready');
	assert.match(model.detail, /Chromium engine label \(engine-equivalent — real Edge requires the Edge connection layer\)/);
	assert.doesNotMatch(model.detail, /REAL Microsoft Edge/);
});

test('EDGE-PRV-002: real-Edge rows (realEdge) show the REAL Edge + connection layer detail', () => {
	const model = qaBrowserStatus(base({
		status: 'real_browser',
		reason: 'Executed on the real Microsoft Edge binary via the Edge connection layer.',
		engine: 'chromium',
		realEdge: true
	}));
	assert.equal(model.state, 'ready');
	assert.match(model.detail, /REAL Microsoft Edge via the Edge connection layer \(Playwright msedge channel\)/);
});

test('EDGE-PRV-003: browserExecutionEngine still maps edge rows to chromium — engine vocabulary untouched', () => {
	assert.equal(browserExecutionEngine(edgeRow()), 'chromium');
});

test('EDGE-PRV-004: chrome rows render exactly as before (regression guard)', () => {
	const model = qaBrowserStatus({
		fetchState: 'loaded',
		config: CONFIG_READY,
		configurations: [{
			envId: 'env-chrome',
			browser: 'Chrome',
			browserCode: 'chrome',
			browserVersion: '141',
			device: 'Desktop',
			os: 'Linux',
			osVersion: '',
			platform: 'linux',
			availability: 'AVAILABLE',
			executionType: 'browser_emulation',
			browserSupport: { status: 'engine_equivalent', reason: 'Chromium engine.', engine: 'chromium' }
		}],
		envIds: ['env-chrome'],
		mode: 'hybrid'
	});
	assert.equal(model.state, 'ready');
	assert.doesNotMatch(model.detail, /Edge/);
});

test('EDGE-PRV-005: safari rows render exactly as before (regression guard)', () => {
	const model = qaBrowserStatus({
		fetchState: 'loaded',
		config: CONFIG_READY,
		configurations: [{
			envId: 'env-safari',
			browser: 'Safari',
			browserCode: 'safari',
			browserVersion: '26',
			device: 'MacBook Pro',
			os: 'macOS',
			osVersion: 'Tahoe',
			platform: 'macos',
			availability: 'AVAILABLE',
			executionType: 'browser_emulation',
			browserSupport: { status: 'engine_equivalent', reason: 'WebKit engine.', engine: 'webkit' }
		}],
		envIds: ['env-safari'],
		mode: 'hybrid'
	});
	assert.equal(model.state, 'ready');
	assert.match(model.detail, /Safari engine label/);
	assert.doesNotMatch(model.detail, /Edge/);
});
