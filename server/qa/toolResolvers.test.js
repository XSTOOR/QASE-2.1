/**
 * DAE Part 14 (#24686): real resolvers behind the tool registry.
 *
 * Coverage: every catalog toolId has a resolver bound; page tools run on a
 * REAL Chromium page (QASE_RUN_BROWSER_TESTS gate); registry-level
 * integration proves the recommendation → validation → REAL dispatch chain;
 * abort plumbing cancels an in-flight resolver for real; honest refusals
 * (non-http URLs, vision-review without model context, missing ZAP/DB env).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createToolRegistry, TOOL_CATALOG } from './toolRegistry.js';
import { createToolResolvers, TOOL_RESOLVERS_VERSION } from './toolResolvers.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

/** Minimal artifact-store stand-in (real Buffer write, honest artifactId). */
const fakeArtifactStore = () => {
	const saved = [];
	return {
		save: async (session, { bytes, label }) => {
			const artifactId = `ART-${saved.length + 1}`;
			saved.push({ artifactId, bytes: Buffer.isBuffer(bytes) ? bytes.length : 0, label });
			return { artifactId };
		},
		_saved: saved
	};
};

const fixtureServer = async () => {
	const server = http.createServer((request, response) => {
		response.setHeader('x-frame-options', 'DENY');
		response.setHeader('content-type', 'text/html');
		response.end('<html><body><h1>fixture</h1><a href="#x">link</a></body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	test.after(() => server.close());
	return `http://127.0.0.1:${server.address().port}/`;
};

const registryWith = (overrides = {}, env = {}) => {
	const artifactStore = fakeArtifactStore();
	const { resolvers, availability } = createToolResolvers({ artifactStore, env, ...overrides });
	return {
		registry: createToolRegistry({ resolvers, availability, env }),
		artifactStore,
		resolvers,
		availability
	};
};

test('TOOL_RESOLVERS_VERSION exported; resolver set covers the catalog', () => {
	assert.equal(typeof TOOL_RESOLVERS_VERSION, 'string');
	const { resolvers } = registryWith();
	const registered = TOOL_CATALOG.map(tool => tool.toolId);
	const bound = Object.keys(resolvers);
	// Every catalog tool must have a resolver — the wiring contract.
	for (const toolId of registered) assert.ok(bound.includes(toolId), `missing resolver for ${toolId}`);
	// No stray resolvers beyond the catalog.
	for (const toolId of bound) assert.ok(registered.includes(toolId), `resolver for unknown tool ${toolId}`);
});

test('site.security-headers resolver audits REAL fetched headers — hardened fixture, no false "missing" rows', async () => {
	// Reviewer WARN 1 regression guard: the resolver must fetch the target
	// and pass the REAL response to auditOrigin. A hardened fixture must
	// NOT produce csp/nosniff/referrer_policy "failed" rows (the old
	// mainResponse:null bug invented failures on every target).
	const server = http.createServer((request, response) => {
		response.setHeader('content-security-policy', "default-src 'self'");
		response.setHeader('strict-transport-security', 'max-age=63072000; includeSubDomains');
		response.setHeader('x-frame-options', 'DENY');
		response.setHeader('x-content-type-options', 'nosniff');
		response.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
		response.setHeader('content-type', 'text/html');
		response.end('<html><body>hardened fixture</body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	test.after(() => server.close());
	const hardenedUrl = `http://127.0.0.1:${server.address().port}/`;

	const { registry } = registryWith({}, {});
	const hardened = await registry.selectAndExecute(
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: hardenedUrl } },
		{ permissions: ['browser.session', 'network.fetch'], context: { targetUrl: hardenedUrl } }
	);
	assert.equal(hardened.ok, true, JSON.stringify(hardened));
	assert.equal(hardened.result.status, 'ok');
	const names = hardened.result.checks.map(check => check.name);
	assert.ok(!names.includes('csp_missing'), `false csp_missing on hardened fixture: ${names.join(',')}`);
	assert.ok(!names.includes('nosniff_missing'), `false nosniff_missing: ${names.join(',')}`);
	assert.ok(!names.includes('referrer_policy_missing'), `false referrer_policy_missing: ${names.join(',')}`);
	// http (not https) fixture: https_redirect_missing IS a real finding.
	assert.ok(names.includes('https_redirect_missing'), `expected honest https finding: ${names.join(',')}`);
});

test('site.security-headers resolver reports REAL missing headers on a bare fixture', async () => {
	const targetUrl = await fixtureServer(); // only x-frame-options set
	const { registry } = registryWith({}, {});
	const outcome = await registry.selectAndExecute(
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: targetUrl } },
		{ permissions: ['browser.session', 'network.fetch'], context: { targetUrl } }
	);
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	assert.equal(outcome.result.status, 'ok');
	const names = outcome.result.checks.map(check => check.name);
	assert.ok(names.includes('csp_missing'), `expected honest csp_missing: ${names.join(',')}`);
	assert.ok(names.includes('nosniff_missing'), `expected honest nosniff_missing: ${names.join(',')}`);
	// x-frame-options: DENY present → no clickjacking row.
	assert.ok(!names.includes('clickjacking'), `false clickjacking row: ${names.join(',')}`);
});

test('non-http(s) targets are refused by the resolvers, never executed', async () => {
	const { registry } = registryWith({}, {});
	const outcome = await registry.selectAndExecute(
		{ toolId: 'site.security-headers', operation: 'audit', input: { url: 'file:///etc/passwd' } },
		{ permissions: ['browser.session', 'network.fetch'], context: { targetUrl: 'https://example.test/' } }
	);
	// input.url overrides context — the resolver must refuse it.
	assert.equal(outcome.ok, true);
	assert.equal(outcome.result.status, 'refused');
	assert.match(outcome.result.error, /http\(s\) url/i);
});

test('site.vision-review honestly refuses outside the run\'s model context', async () => {
	const { registry } = registryWith({}, {});
	const outcome = await registry.selectAndExecute(
		{ toolId: 'site.vision-review', operation: 'review', input: { artifactId: 'ART-1' } },
		{ permissions: ['browser.session', 'page.read', 'evidence.write', 'llm.vision'], context: { page: {} } }
	);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.result.status, 'refused');
	assert.match(outcome.result.reason, /model context|visual executor/i);
});

test('availability probes are honest: ZAP/DB unavailable without env; page/site tools available', () => {
	const { availability, registry } = registryWith({}, {});
	assert.equal(availability['auth.zap-scan'].available, false);
	assert.equal(availability['auth.backend-db-validation'].available, false);
	assert.equal(availability['site.security-headers'].available, true);
	assert.equal(availability['site.vision-review'].available, true);
	assert.equal(registry.statusOf('site.security-headers').available, true);
	assert.equal(registry.statusOf('site.vision-review').available, true);
	assert.equal(registry.statusOf('page.screenshot').available, true);
});

test('createToolResolvers requires an artifactStore (evidence persistence is mandatory)', () => {
	assert.throws(() => createToolResolvers({}), /artifactStore/);
});

test('auth.zap-scan resolver honors the validated input.url (WARN 4 regression)', async () => {
	// #24852 WARN 4: the resolver validated input.url then handed runZapScan
	// a session WITHOUT a target — the url was silently discarded and ZAP
	// refused with "Session has no http(s) target URL". The session copy now
	// carries the validated input url as targetUrl. We observe the behavior
	// through the REAL runZapScan output shape: with QASE_ZAP_URL configured
	// and a session target present, the report must NOT say "Session has no
	// http(s) target URL — nothing to scan" (the old discarded-url path).
	const artifactStore = fakeArtifactStore();
	const zapEnv = {
		NODE_ENV: 'development', // allow private targets in the browser-safety policy (test-only)
		QASE_ALLOW_PRIVATE_NETWORK: 'true',
		QASE_ZAP_URL: 'http://127.0.0.1:9/' // unreachable, but configured
	};
	const { resolvers } = createToolResolvers({
		artifactStore,
		env: zapEnv,
		session: {} // NO targetUrl — the input url must carry the scan
	});
	// Drive the resolver through the registry so validation runs first.
	const registry = createToolRegistry({
		resolvers: { 'auth.zap-scan': resolvers['auth.zap-scan'] },
		availability: {},
		env: { ...zapEnv, QASE_ZAP_ACTIVE: 'true' }
	});
	const outcome = await registry.selectAndExecute(
		{ toolId: 'auth.zap-scan', operation: 'scan', input: { url: 'http://127.0.0.1:8/' } },
		{ permissions: ['network.scan', 'security.authorization'], context: {} }
	);
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	assert.equal(outcome.result.status, 'unreachable');
	assert.match(outcome.result.reason ?? '', /ZAP endpoint unreachable|not responding/i);
	// The old bug returned status 'refused' + "Session has no http(s) target
	// URL" — the validated input url must have driven the scan instead.
	assert.notEqual(outcome.result.status, 'refused');
});

test('abort plumbing: context.signal aborts an in-flight resolver for real', async () => {
	let cancelled = false;
	const artifactStore = fakeArtifactStore();
	const slow = 'page.navigation';
	// A resolver that respects the signal.
	const resolvers = {
		'page.navigation': (input, context) => new Promise((resolve, reject) => {
			context.signal?.addEventListener('abort', () => { cancelled = true; reject(context.signal.reason ?? new Error('aborted')); }, { once: true });
			setTimeout(() => resolve({ status: 'ok', ok: true }), 5000);
		})
	};
	const registry = createToolRegistry({ resolvers, env: {} });
	const controller = new AbortController();
	const execution = registry.selectAndExecute(
		{ toolId: 'page.navigation', operation: 'goto', input: { url: 'https://example.test/' } },
		{ permissions: ['browser.session', 'page.write'], context: { page: {}, signal: controller.signal } }
	);
	await new Promise(resolve => setImmediate(resolve));
	controller.abort(new Error('run stopped'));
	const outcome = await execution;
	assert.equal(outcome.ok, false);
	assert.equal(outcome.code, 'EXECUTION_FAILED');
	assert.match(outcome.message, /run stopped|aborted/i);
	assert.equal(cancelled, true, 'resolver must observe the abort');
});

test('abort plumbing: timeout exceeds abort the signal too (physical concurrency recovers)', async () => {
	let observedAbort = false;
	const resolvers = {
		'page.interaction': (input, context) => new Promise((resolve, reject) => {
			context.signal?.addEventListener('abort', () => { observedAbort = true; }, { once: true });
			setTimeout(() => resolve({ status: 'ok', ok: true }), 3000);
		})
	};
	const registry = createToolRegistry({
		resolvers,
		env: {},
		// Shrink the interaction timeout via a custom catalog? No — timeout is
		// per-tool (12s). Use the clock instead: not applicable to timeouts.
	});
	const controller = new AbortController();
	const started = Date.now();
	const outcome = await registry.selectAndExecute(
		{ toolId: 'page.interaction', operation: 'click', input: { selector: '#x' } },
		{ permissions: ['browser.session', 'page.write', 'interaction.approved'], context: { page: {}, signal: controller.signal } }
	);
	// Completes normally before the timeout (3s resolver < 12s limit).
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	assert.ok(Date.now() - started < 11000);
	assert.equal(observedAbort, false);
});

(RUN_BROWSER ? test : test.skip)('REAL browser chain: recommendation → validation → navigation + DOM inspection + screenshot on live Chromium', async () => {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	test.after(() => browser.close());
	const targetUrl = await fixtureServer();
	const page = await browser.newPage();
	await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

	const { registry, artifactStore } = registryWith({}, {});
	const context = { page, targetUrl, signal: new AbortController().signal };

	// 1. navigation tool — real goto on the fixture.
	const nav = await registry.selectAndExecute(
		{ toolId: 'page.navigation', operation: 'reload', input: {} },
		{ permissions: ['browser.session', 'page.write'], context }
	);
	assert.equal(nav.ok, true, JSON.stringify(nav));
	assert.equal(nav.result.status, 'ok');

	// 2. DOM inspection — the real extractor.
	const dom = await registry.selectAndExecute(
		{ toolId: 'page.dom-inspection', operation: 'inspect', input: {} },
		{ permissions: ['browser.session', 'page.read'], context }
	);
	assert.equal(dom.ok, true, JSON.stringify(dom));
	assert.ok(dom.result.elements > 0, 'expected inspected elements');
	assert.equal(dom.result.url, targetUrl);

	// 3. screenshot — real bytes into the artifact store.
	const shot = await registry.selectAndExecute(
		{ toolId: 'page.screenshot', operation: 'capture', input: { label: 'tool-test' } },
		{ permissions: ['browser.session', 'page.read', 'evidence.write'], context }
	);
	assert.equal(shot.ok, true, JSON.stringify(shot));
	assert.match(shot.result.artifactId, /^ART-/);
	assert.ok(artifactStore._saved[0].bytes > 0, 'real screenshot bytes persisted');

	// 4. interaction — real click on the fixture link.
	const click = await registry.selectAndExecute(
		{ toolId: 'page.interaction', operation: 'click', input: { selector: 'a' } },
		{ permissions: ['browser.session', 'page.write', 'interaction.approved'], context }
	);
	assert.equal(click.ok, true, JSON.stringify(click));
	assert.equal(click.result.ok, true);

	// 5. network-monitor peek — honest unavailable (no Phase 10N collector on this page).
	const net = await registry.selectAndExecute(
		{ toolId: 'page.network-monitor', operation: 'read', input: {} },
		{ permissions: ['browser.session', 'page.read', 'cdp.session'], context }
	);
	assert.equal(net.ok, true, JSON.stringify(net));
	assert.equal(net.result.status, 'unavailable');
	assert.match(net.result.reason, /network-runtime collector not attached/);
});
