/**
 * Tests: Safari test-case browser-compatibility classification
 * (Phase 13 S4, #23583).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	classifyBrowserCompatibility,
	executionBrowserEnvironment,
	BROWSER_COMPATIBILITY_CLASSES
} from './browserCompatibility.js';

test('S4: webkit browserScope → safari-specific', () => {
	assert.equal(classifyBrowserCompatibility({ browserScope: 'webkit', title: 'Login flow' }), 'safari-specific');
	assert.equal(classifyBrowserCompatibility({ domTarget: { browserScope: 'webkit' } }), 'safari-specific');
});

test('S4: safari-compat category without scope → safari-specific', () => {
	assert.equal(classifyBrowserCompatibility({ category: 'safari-compat' }), 'safari-specific');
});

test('S4: text evidence of Safari steps → safari-specific', () => {
	assert.equal(classifyBrowserCompatibility({
		title: 'Cart total updates',
		steps: ['Navigate to https://example.com in Safari', 'Add item']
	}), 'safari-specific');
});

test('S4: no browser evidence at all → browser-independent', () => {
	assert.equal(classifyBrowserCompatibility({ title: 'Login flow', steps: ['Open page', 'Submit form'] }), 'browser-independent');
	assert.equal(classifyBrowserCompatibility({}), 'browser-independent');
});

test('S4: scoped to chromium/firefox → engine-scoped (honest, not mislabeled safari)', () => {
	assert.equal(classifyBrowserCompatibility({ browserScope: 'chromium' }), 'engine-scoped');
	assert.equal(classifyBrowserCompatibility({ browserScope: 'firefox' }), 'engine-scoped');
});

test('S4: classification never mutates or invents fields on the record', () => {
	const record = { title: 'X', steps: ['a'] };
	classifyBrowserCompatibility(record);
	assert.deepEqual(Object.keys(record), ['title', 'steps']);
});

test('S4: execution browser environment derives from session facts with honest nulls', () => {
	const env = executionBrowserEnvironment({
		environmentSnapshot: { browserCode: 'safari', browser: 'Safari', os: 'macOS', osVersion: 'Tahoe' },
		runtimeFacts: { launchedEngineId: 'webkit', browserVersion: '26.0', viewport: { width: 1440, height: 900 } },
		id: 'run-1',
		startedAt: '2026-12-08T10:00:00Z',
		completedAt: '2026-12-08T10:05:00Z'
	});
	assert.equal(env.browserType, 'safari');
	assert.equal(env.browserVersion, '26.0');
	assert.equal(env.safariExecutionLevel, 'engine-equivalent-webkit');
	assert.deepEqual(env.viewport, { width: 1440, height: 900 });
	assert.equal(env.executionId, 'run-1');
});

test('S4: real-Safari session records the real execution level', () => {
	const env = executionBrowserEnvironment({
		environmentSnapshot: { browserCode: 'safari', browserSupport: { realSafari: true } },
		runtimeFacts: { launchedEngineId: 'webkit' }
	});
	assert.equal(env.safariExecutionLevel, 'real-safari-webdriver');
});

test('S4: Chrome sessions carry no Safari demand — safariExecutionLevel null', () => {
	const env = executionBrowserEnvironment({
		environmentSnapshot: { browserCode: 'chrome' },
		runtimeFacts: { launchedEngineId: 'chromium' }
	});
	assert.equal(env.browserType, 'chrome');
	assert.equal(env.safariExecutionLevel, null);
});

test('S4: vocabulary is frozen and complete', () => {
	assert.deepEqual([...BROWSER_COMPATIBILITY_CLASSES], ['safari-specific', 'browser-independent', 'engine-scoped', 'unknown']);
});
