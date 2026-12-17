/**
 * DAE F4 (#24622): tool-registry tests — catalog validity, permission/scope/
 * schema rejections, limit enforcement, recommendation-never-executes-as-is,
 * and an agent-selection smoke (recommendation → validation → real tool runs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validateToolCatalog, createToolRegistry, TOOL_CATALOG, TOOL_REGISTRY_VERSION } from './toolRegistry.js';

test('tool catalog is structurally valid (registry contract)', () => {
	const outcome = validateToolCatalog();
	assert.equal(outcome.ok, true, outcome.issues.join('; '));
	assert.ok(TOOL_CATALOG.length >= 9, 'expected the real tool set registered');
	const ids = new Set(TOOL_CATALOG.map(tool => tool.toolId));
	for (const expected of ['page.navigation', 'page.dom-inspection', 'page.screenshot', 'page.network-monitor', 'page.accessibility', 'page.interaction', 'site.security-headers', 'site.vision-review', 'auth.zap-scan', 'auth.backend-db-validation']) {
		assert.ok(ids.has(expected), `missing tool ${expected}`);
	}
});

test('catalog() projects descriptive entries with honest availability', () => {
	const registry = createToolRegistry({ resolvers: {} });
	const catalog = registry.catalog();
	assert.equal(catalog.registryVersion, TOOL_REGISTRY_VERSION);
	const zap = catalog.tools.find(tool => tool.toolId === 'auth.zap-scan');
	assert.equal(zap.available, false);
	assert.match(zap.unavailableReason, /no implementation|unavailable/i);
	assert.equal(zap.security, 'restricted');
	// Descriptive only — no resolver functions or module references leak.
	assert.ok(!('resolver' in zap) && !('bridge' in zap));
});

test('availability probes report honest reasons (ZAP env-gated)', () => {
	const registry = createToolRegistry({
		resolvers: { 'auth.zap-scan': async () => ({ status: 'done' }) },
		availability: { 'auth.zap-scan': { available: false, reason: 'QASE_ZAP_ACTIVE is not enabled' } }
	});
	const status = registry.statusOf('auth.zap-scan');
	assert.equal(status.available, false);
	assert.match(status.reason, /QASE_ZAP_ACTIVE/);
});

test('envGate is ENFORCED by the registry — restricted tools unavailable when the env flag is off', async () => {
	// Resolver AND availability probe both say available, but the env gate is
	// off: the registry itself must refuse (fail-closed, reviewer WARN 1).
	const registry = createToolRegistry({
		resolvers: { 'auth.zap-scan': async () => ({ status: 'done' }) },
		availability: { 'auth.zap-scan': { available: true } },
		env: { QASE_ZAP_ACTIVE: 'false' }
	});
	assert.equal(registry.statusOf('auth.zap-scan').available, false);
	const outcome = await registry.selectAndExecute(
		{ toolId: 'auth.zap-scan', operation: 'scan', input: {} },
		{ permissions: ['network.scan', 'security.authorization'], context: { targetUrl: 'https://example.test/' } }
	);
	assert.equal(outcome.code, 'TOOL_UNAVAILABLE');
	assert.match(outcome.message, /QASE_ZAP_ACTIVE/);
	// With the gate on, the same wiring becomes available.
	const enabled = createToolRegistry({
		resolvers: { 'auth.zap-scan': async () => ({ status: 'done' }) },
		availability: { 'auth.zap-scan': { available: true } },
		env: { QASE_ZAP_ACTIVE: 'true' }
	});
	assert.equal(enabled.statusOf('auth.zap-scan').available, true);
});

test('operation must be explicit — no silent default', async () => {
	const registry = createToolRegistry({ resolvers: { 'page.navigation': async () => ({}) } });
	const outcome = await registry.selectAndExecute(
		{ toolId: 'page.navigation', input: {} }, // no operation
		{ permissions: ['browser.session', 'page.write'], context: { page: {} } }
	);
	assert.equal(outcome.code, 'OPERATION_INVALID');
	assert.match(outcome.message, /explicit operation/);
});

test('PERMISSION_DENIED: missing required permissions are rejected before dispatch', async () => {
	let dispatched = false;
	const registry = createToolRegistry({ resolvers: { 'page.screenshot': async () => { dispatched = true; } } });
	const outcome = await registry.selectAndExecute(
		{ toolId: 'page.screenshot', input: { label: 'home' } },
		{ permissions: ['browser.session', 'page.read'], context: { page: {} } } // missing evidence.write
	);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.code, 'PERMISSION_DENIED');
	assert.match(outcome.message, /evidence\.write/);
	assert.equal(dispatched, false, 'must never dispatch without full permissions');
});

test('SCOPE_MISMATCH: page tools without a live page are rejected', async () => {
	let dispatched = false;
	const registry = createToolRegistry({ resolvers: { 'page.dom-inspection': async () => { dispatched = true; } } });
	const outcome = await registry.selectAndExecute(
		{ toolId: 'page.dom-inspection', input: {} },
		{ permissions: ['browser.session', 'page.read'], context: {} }
	);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.code, 'SCOPE_MISMATCH');
	assert.equal(dispatched, false);
});

test('SCOPE_MISMATCH: site tools without a target URL are rejected', async () => {
	const registry = createToolRegistry({ resolvers: { 'site.security-headers': async () => ({}) } });
	const outcome = await registry.selectAndExecute(
		{ toolId: 'site.security-headers', input: {} },
		{ permissions: ['browser.session', 'network.fetch'], context: {} }
	);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.code, 'SCOPE_MISMATCH');
});

test('SCHEMA_INVALID: wrong input shapes are rejected, never coerced', async () => {
	let dispatched = false;
	const registry = createToolRegistry({ resolvers: { 'page.navigation': async () => { dispatched = true; } } });
	const outcome = await registry.selectAndExecute(
		{ toolId: 'page.navigation', operation: 'goto', input: { url: 12345 } }, // url must be a string
		{ permissions: ['browser.session', 'page.write'], context: { page: {} } }
	);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.code, 'SCHEMA_INVALID');
	assert.ok(outcome.errors.some(error => error.path === 'input.url'));
	assert.equal(dispatched, false);
});

test('OPERATION_INVALID and TOOL_UNKNOWN rejections', async () => {
	const registry = createToolRegistry({ resolvers: { 'page.navigation': async () => ({}) } });
	const badOperation = await registry.selectAndExecute(
		{ toolId: 'page.navigation', operation: 'teleport', input: {} },
		{ permissions: ['browser.session', 'page.write'], context: { page: {} } }
	);
	assert.equal(badOperation.code, 'OPERATION_INVALID');
	const unknown = await registry.selectAndExecute({ toolId: 'page.nonexistent', input: {} }, {});
	assert.equal(unknown.code, 'TOOL_UNKNOWN');
});

test('concurrency limit is enforced', async () => {
	let release;
	let dispatched = 0;
	const slow = new Promise(resolve => { release = resolve; });
	// page.network-monitor: maxConcurrency 1, timeout 60s — the slow resolver
	// can hang safely past the second call without tripping the timeout.
	const registry = createToolRegistry({ resolvers: { 'page.network-monitor': async () => { dispatched++; await slow; } } });
	const permissions = ['browser.session', 'page.read', 'cdp.session'];
	const context = { page: {} };
	const first = registry.selectAndExecute({ toolId: 'page.network-monitor', operation: 'attach', input: {} }, { permissions, context });
	await new Promise(resolve => setImmediate(resolve)); // let 'first' reach in-flight
	const second = await registry.selectAndExecute({ toolId: 'page.network-monitor', operation: 'attach', input: {} }, { permissions, context });
	assert.equal(second.code, 'LIMIT_CONCURRENCY');
	release();
	assert.equal((await first).ok, true);
	assert.equal(dispatched, 1);
});

test('rate limit is enforced over the sliding window', async () => {
	const resolver = async () => ({});
	const registry = createToolRegistry({ resolvers: { 'auth.zap-scan': resolver }, env: { QASE_ZAP_ACTIVE: 'true' } });
	const permissions = ['network.scan', 'security.authorization'];
	// ZAP limit is 1/min — first passes, second is rejected.
	const context = { targetUrl: 'https://example.test/' };
	assert.equal((await registry.selectAndExecute({ toolId: 'auth.zap-scan', operation: 'scan', input: {} }, { permissions, context })).ok, true);
	const second = await registry.selectAndExecute({ toolId: 'auth.zap-scan', operation: 'scan', input: {} }, { permissions, context });
	assert.equal(second.code, 'LIMIT_RATE');
});

test('agent-selection smoke: recommendation → validation → REAL tool executes on fixture', async () => {
	// A real HTTP fixture standing in for the target site; the tool is a
	// REAL fetch (network.fetch), not a mock resolver — proving the
	// permission → schema → dispatch chain drives a real side effect.
	const server = http.createServer((request, response) => {
		response.setHeader('x-frame-options', 'DENY');
		response.end('<html><body>fixture</body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	test.after(() => server.close());
	const targetUrl = `http://127.0.0.1:${server.address().port}/`;

	// The "reasoning model recommendation" — untrusted input that must be
	// validated before anything runs.
	const recommendation = { toolId: 'site.security-headers', operation: 'audit', input: { url: targetUrl } };
	const rejections = [];
	const registry = createToolRegistry({
		resolvers: {
			'site.security-headers': async input => {
				// REAL execution: fetch the fixture through the permission'd path.
				const response = await fetch(input.url);
				const xfo = response.headers.get('x-frame-options');
				return { status: 'ok', checks: [{ name: 'x-frame-options', value: xfo }] };
			}
		},
		availability: { 'site.security-headers': { available: true } }
	});
	const outcome = await registry.selectAndExecute(recommendation, {
		permissions: ['browser.session', 'network.fetch'],
		context: { targetUrl },
		onValidation: rejection => rejections.push(rejection)
	});
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	assert.equal(outcome.result.checks[0].value, 'DENY');
	assert.deepEqual(rejections, []);

	// The same recommendation WITHOUT permissions is refused — recommendations
	// never bypass validation.
	const denied = await registry.selectAndExecute(recommendation, { permissions: [], context: { targetUrl } });
	assert.equal(denied.code, 'PERMISSION_DENIED');
});

test('clock jump enforces the sliding rate window honestly', async () => {
	let now = 1000;
	const registry = createToolRegistry({
		resolvers: { 'auth.zap-scan': async () => ({}) },
		clock: () => now,
		env: { QASE_ZAP_ACTIVE: 'true' }
	});
	const permissions = ['network.scan', 'security.authorization'];
	const context = { targetUrl: 'https://example.test/' };
	assert.equal((await registry.selectAndExecute({ toolId: 'auth.zap-scan', operation: 'scan', input: {} }, { permissions, context })).ok, true);
	assert.equal((await registry.selectAndExecute({ toolId: 'auth.zap-scan', operation: 'scan', input: {} }, { permissions, context })).code, 'LIMIT_RATE');
	// Advance past the 60s window — the rate budget resets honestly.
	now += 61_000;
	assert.equal((await registry.selectAndExecute({ toolId: 'auth.zap-scan', operation: 'scan', input: {} }, { permissions, context })).ok, true);
});

test('resolver failure surfaces as EXECUTION_FAILED (in-flight count recovers)', async () => {
	const registry = createToolRegistry({ resolvers: { 'page.navigation': async () => { throw new Error('page crashed'); } } });
	const outcome = await registry.selectAndExecute(
		{ toolId: 'page.navigation', operation: 'goto', input: {} },
		{ permissions: ['browser.session', 'page.write'], context: { page: {} } }
	);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.code, 'EXECUTION_FAILED');
	assert.match(outcome.message, /page crashed/);
	// In-flight count recovered — a second call is not stuck at the concurrency limit.
	const second = await registry.selectAndExecute(
		{ toolId: 'page.navigation', operation: 'goto', input: {} },
		{ permissions: ['browser.session', 'page.write'], context: { page: {} } }
	);
	assert.notEqual(second.code, 'LIMIT_CONCURRENCY');
});
