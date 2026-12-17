/**
 * Phase 14 P14-6 (#25133) — /readyz Edge-fold contract tests.
 * Reuses the app.test.js memory-services fixture; the edgeRegistryProbe is
 * stubbed per test: no real registry read, no browser launch. Verifies
 * degraded-not-unhealthy semantics, the QASE_EDGE_REQUIRED=true hard
 * posture, fail-closed probe errors, and the 30s TTL cache.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from './app.js';
import { createMemoryServices, TEST_TENANT } from './app.test.js';
import { createInstanceAccess } from './instanceAccess.js';

const createTestAccess = () => createInstanceAccess({ tenantContext: TEST_TENANT });

async function probeApp({ env = {}, registry } = {}) {
	let probeCalls = 0;
	const wrapped = async () => {
		probeCalls += 1;
		if (registry === 'throw') throw new Error('registry unavailable');
		return registry ?? null;
	};
	const memory = createMemoryServices();
	const application = createApplication({
		services: memory.services,
		access: createTestAccess(),
		environment: { ...env },
		edgeRegistryProbe: wrapped,
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000,
	});
	let server;
	await new Promise(resolve => {
		server = application.app.listen(0, '127.0.0.1', () => resolve());
	});
	const address = server.address();
	const origin = `http://127.0.0.1:${address.port}`;
	const close = async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	};
	return { origin, close, probeCalls: () => probeCalls };
}

test('absent Edge + not required → degraded-not-unhealthy, /readyz stays 200', async () => {
	const { origin, close } = await probeApp({ registry: null });
	try {
		const response = await fetch(`${origin}/readyz`);
		assert.equal(response.status, 200);
		const payload = await response.json();
		assert.equal(payload.status, 'ready');
		assert.equal(payload.checks.edge, 'degraded-edge-unavailable');
	} finally { await close(); }
});

test('absent Edge + QASE_EDGE_REQUIRED=true → /readyz 503 with the hard posture', async () => {
	const { origin, close } = await probeApp({ registry: null, env: { QASE_EDGE_REQUIRED: 'true' } });
	try {
		const response = await fetch(`${origin}/readyz`);
		assert.equal(response.status, 503);
		const payload = await response.json();
		assert.equal(payload.status, 'not_ready');
		assert.equal(payload.checks.edge, 'edge-required-unavailable');
	} finally { await close(); }
});

test('present Edge → /readyz 200 with edge: ready', async () => {
	const { origin, close } = await probeApp({
		registry: { code: 'edge', executablePath: '/x/msedge', status: 'present', version: '142.0.3595.94' },
	});
	try {
		const response = await fetch(`${origin}/readyz`);
		assert.equal(response.status, 200);
		const payload = await response.json();
		assert.equal(payload.checks.edge, 'ready');
	} finally { await close(); }
});

test('a throwing registry probe fails closed only under the required posture', async () => {
	const required = await probeApp({ registry: 'throw', env: { QASE_EDGE_REQUIRED: 'true' } });
	try {
		const response = await fetch(`${required.origin}/readyz`);
		assert.equal(response.status, 503);
		assert.equal((await response.json()).checks.edge, 'degraded-edge-unmeasurable');
	} finally { await required.close(); }

	const optional = await probeApp({ registry: 'throw' });
	try {
		const response = await fetch(`${optional.origin}/readyz`);
		assert.equal(response.status, 200);
		assert.equal((await response.json()).checks.edge, 'degraded-edge-unmeasurable');
	} finally { await optional.close(); }
});

test('the registry probe is cached (second /readyz call does not re-probe)', async () => {
	const { origin, close, probeCalls } = await probeApp({ registry: null });
	try {
		await fetch(`${origin}/readyz`);
		await fetch(`${origin}/readyz`);
		assert.equal(probeCalls(), 1, '30s TTL cache holds across immediate re-polls');
	} finally { await close(); }
});

test('reviewer WARN fix: a cached advisory observation re-derives under a fresh required posture', async () => {
	// Cold-probe under advisory, then flip QASE_EDGE_REQUIRED=true within the
	// TTL window: the cache HIT must honor the fresh posture (not-ready),
	// never leak the advisory verdict.
	let env = {};
	const memory = createMemoryServices();
	const application = createApplication({
		services: memory.services,
		access: createTestAccess(),
		environment: env,
		edgeRegistryProbe: async () => null,
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000,
	});
	let server;
	await new Promise(resolve => {
		server = application.app.listen(0, '127.0.0.1', () => resolve());
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	try {
		const advisory = await (await fetch(`${origin}/readyz`)).json();
		assert.equal(advisory.checks.edge, 'degraded-edge-unavailable');

		env.QASE_EDGE_REQUIRED = 'true';
		const required = await (await fetch(`${origin}/readyz`)).json();
		assert.equal(required.checks.edge, 'edge-required-unavailable', 'cache hit re-derives the posture');
		const requiredStatus = await fetch(`${origin}/readyz`);
		assert.equal(requiredStatus.status, 503, 'fresh required posture flips /readyz to not-ready');
	} finally {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	}
});
