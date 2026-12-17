/**
 * Phase 10 SFN2 (#23330) — provider monitor unit tests.
 *
 * Covers: provider registry, coverage aggregation honesty (unavailable
 * never upgrades), provider failure isolation, cross-provider dedupe,
 * drain/merge into one log shape, dispose lifecycle, proxy placeholder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkRuntimeMonitor, createInPageProvider, createBrowserLogProvider, createProxyProviderPlaceholder, MONITOR_STATES } from './providerMonitor.js';

function fakeInPageProvider(events) {
	let installed = false;
	return {
		id: 'in-page-test',
		capabilities: { requests: 'full', runtimeErrors: 'full', security: 'partial', performance: 'full' },
		async attach() { installed = true; },
		async drain() { return installed ? events : null; },
		async dispose() { installed = false; return { disposed: true }; },
		status: () => ({ state: installed ? 'monitoring' : 'pending', notes: [] }),
		health: () => ({ ok: installed, details: {} }),
	};
}

test('monitor registers providers and aggregates coverage honestly', () => {
	const monitor = createNetworkRuntimeMonitor({ providers: [createInPageProvider(), createBrowserLogProvider({ log: {} })] });
	const status = monitor.status();
	assert.deepEqual(status.providers, ['in-page', 'browser-layer']);
	assert.equal(status.coverage.requests.aggregate, 'full');
	assert.equal(status.coverage.runtimeErrors.aggregate, 'full');
	assert.equal(status.coverage.security.aggregate, 'partial');
});

test('unavailable proxy is documented per-provider, never inflates coverage', () => {
	const monitor = createNetworkRuntimeMonitor({ providers: [createInPageProvider(), createProxyProviderPlaceholder()] });
	const coverage = monitor.status().coverage;
	assert.equal(coverage.requests.aggregate, 'full', 'real provider level wins');
	assert.equal(coverage.performance.aggregate, 'full');
	assert.deepEqual(coverage.requests.unavailableProviders, ['proxy'], 'unavailable slot documented');
	assert.ok(coverage.security.providers.some(p => p.provider === 'proxy' && p.level === 'none'), 'proxy security level is honest none');
});

test('provider failure is isolated — others still drain', async () => {
	const good = fakeInPageProvider({ net: [{ kind: 'net', source: 'fetch-instrumentation', url: 'https://a.example/ok', method: 'GET', resourceType: 'xhr', startedAt: 1, durationMs: 5, status: 200, ts: 2 }], errors: [], security: [], dropped: 0, limitations: [] });
	const bad = { id: 'bad', capabilities: { requests: 'full' }, attach() {}, drain() { throw new Error('provider exploded'); }, dispose() {}, status: () => ({ state: 'pending', notes: [] }), health: () => ({ ok: false, details: {} }) };
	const monitor = createNetworkRuntimeMonitor({ providers: [good, bad] });
	await monitor.attach({});
	const merged = await monitor.drain({});
	assert.ok(merged, 'good provider still drained');
	assert.equal(merged.responses.length, 1);
	const status = monitor.status();
	assert.equal(status.providerErrors['bad'], 1);
	assert.ok(status.limitations.some(l => l.includes('provider "bad" failed')), 'failure surfaced as limitation');
});

test('drain merges and dedupes across providers (same request from two providers)', async () => {
	const event = { kind: 'net', source: 'fetch-instrumentation', url: 'https://a.example/api', method: 'GET', resourceType: 'xhr', startedAt: 1000, durationMs: 30, status: 200, ts: 1030 };
	const p1 = fakeInPageProvider({ net: [event], errors: [], security: [], dropped: 0, limitations: [] });
	const p2 = fakeInPageProvider({ net: [{ ...event }], errors: [], security: [], dropped: 0, limitations: [] });
	const monitor = createNetworkRuntimeMonitor({ providers: [p1, p2] });
	await monitor.attach({});
	const merged = await monitor.drain({});
	assert.equal(merged.responses.length, 1, 'same request from two providers collapses');
	assert.equal(merged.summary.requests, 1);
});

test('monitor drain returns null when no provider produced events', async () => {
	const monitor = createNetworkRuntimeMonitor({ providers: [fakeInPageProvider(null), createProxyProviderPlaceholder()] });
	await monitor.attach({});
	assert.equal(await monitor.drain({}), null);
});

test('monitor lifecycle: pending → monitoring → disposed; dispose never throws', async () => {
	const provider = fakeInPageProvider({ net: [], errors: [], security: [], dropped: 0, limitations: [] });
	const monitor = createNetworkRuntimeMonitor({ providers: [provider] });
	assert.equal(monitor.status().state, MONITOR_STATES.PENDING);
	await monitor.attach({});
	assert.equal(monitor.status().state, MONITOR_STATES.MONITORING);
	await monitor.drain({});
	const disposed = await monitor.dispose({});
	assert.equal(disposed.state, MONITOR_STATES.DISPOSED);
	assert.equal(await monitor.drain({}), null, 'no drain after dispose');
	// Disposing again must not throw.
	await monitor.dispose({});
});

test('health aggregates provider health and never throws', async () => {
	const monitor = createNetworkRuntimeMonitor({ providers: [createInPageProvider(), createProxyProviderPlaceholder()] });
	const health = await monitor.health();
	assert.equal(health.ok, false, 'proxy unavailable makes overall health false');
	assert.equal(health.providers['in-page'].ok, false, 'in-page not yet attached → not ok');
});

test('browser log provider drains the existing page log as Layer 3', async () => {
	const log = { console: [], pageErrors: [{ message: 'old error', ts: 1 }], failedRequests: [], responses: [{ url: 'https://a.example/one', status: 200, ts: 1 }] };
	const monitor = createNetworkRuntimeMonitor({ providers: [createBrowserLogProvider({ log })] });
	await monitor.attach({});
	const merged = await monitor.drain({});
	assert.equal(merged.responses.length, 1);
	assert.equal(merged.pageErrors.length, 1);
	assert.ok(merged.console, 'console channel present');
});
