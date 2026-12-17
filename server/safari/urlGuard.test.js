/**
 * Safari DOM Intelligence Engine — Phase 14 · URL guard tests
 * (ticket #24098; Prompt 14 test matrix SEC-001..004 + guard internals).
 *
 * SAF-DOM-14xx series: scheme validation, SSRF/private networks, DNS
 * rebinding, redirect revalidation, HTTPS enforcement, audit on rejection.
 * All DNS resolution is INJECTED (labeled fakes) — no live network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariUrlGuard, SAFARI_URL_CODES } from './urlGuard.js';

/** Labeled fake resolver: hostname → addresses map, defaulting to a public IP. */
function fakeResolver(map = {}) {
	const calls = [];
	return {
		calls,
		async resolveHost(hostname) {
			calls.push(hostname);
			const addresses = map[hostname];
			if (addresses === undefined) return [{ address: '93.184.216.34', family: 4 }];
			if (addresses === null) throw new Error('ENOTFOUND');
			return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
		},
	};
}

function fakeAudit() {
	const events = [];
	return { events, record: async (event) => { events.push(event); return { auditId: `a${events.length}`, stored: true }; } };
}

const ENV = { QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: '' };

function guard(overrides = {}) {
	const resolver = overrides.resolveHost ?? fakeResolver(overrides.dns ?? {});
	return createSafariUrlGuard({
		targetUrl: 'https://example.com/target',
		env: { ...ENV, ...(overrides.env ?? {}) },
		resolveHost: (hostname) => resolver.resolveHost(hostname),
		auditLog: overrides.auditLog ?? null,
		logger: overrides.logger ?? { event() { return {}; } },
		config: overrides.config ?? { urlAllowHttp: false, urlRedirectRevalidation: true },
		...(overrides.targetUrl ? { targetUrl: overrides.targetUrl } : {}),
	});
}

// ---------------------------------------------------------------------------
// SEC-001 · scheme validation
// ---------------------------------------------------------------------------

test('SAF-DOM-1430 (SEC-001a): file:, javascript:, data: schemes rejected outright', async () => {
	const g = guard();
	for (const scheme of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,phish', 'ftp://example.com/x']) {
		const decision = await g.validate(scheme);
		assert.equal(decision.allowed, false, scheme);
		assert.equal(decision.code, SAFARI_URL_CODES.UNSAFE_SCHEME, scheme);
	}
});

test('SAF-DOM-1431 (SEC-001b): HTTPS allowed; plain HTTP rejected unless QASE_SAFARI_URL_ALLOW_HTTP', async () => {
	const g = guard();
	const https = await g.validate('https://example.com/page');
	assert.equal(https.allowed, true);
	const http = await g.validate('http://example.com/page');
	assert.equal(http.allowed, false);
	assert.equal(http.code, SAFARI_URL_CODES.HTTP_NOT_ALLOWED);
	const optedIn = guard({ config: { urlAllowHttp: true, urlRedirectRevalidation: true } });
	const allowedHttp = await optedIn.validate('http://example.com/page');
	assert.equal(allowedHttp.allowed, true);
});

test('SAF-DOM-1432 (SEC-001c): URLs with embedded credentials rejected', async () => {
	const g = guard();
	const decision = await g.validate('https://user:pass@example.com/');
	assert.equal(decision.allowed, false);
	assert.equal(decision.code, SAFARI_URL_CODES.EMBEDDED_CREDENTIALS);
});

test('SAF-DOM-1433: unparseable URLs are blocked, never guessed', async () => {
	const g = guard();
	const decision = await g.validate('not a url at all');
	assert.equal(decision.allowed, false);
	assert.equal(decision.code, SAFARI_URL_CODES.INVALID_URL);
});

// ---------------------------------------------------------------------------
// SEC-002 · SSRF / private networks / metadata
// ---------------------------------------------------------------------------

test('SAF-DOM-1434 (SEC-002a): literal private/loopback/link-local/metadata IPs blocked', async () => {
	const g = guard();
	for (const url of [
		'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://192.168.1.10/x',
		'https://169.254.169.254/latest/meta-data', 'https://[::1]/x',
		'https://100.64.0.1/x', 'https://192.0.2.9/x',
	]) {
		const decision = await g.validate(url);
		assert.equal(decision.allowed, false, url);
		assert.equal(decision.code, SAFARI_URL_CODES.PRIVATE_NETWORK, url);
	}
});

test('SAF-DOM-1435 (SEC-002b): local/internal hostnames blocked before DNS', async () => {
	const resolver = fakeResolver();
	const g = guard({ resolveHost: resolver });
	for (const url of ['https://localhost/x', 'https://api.internal/x', 'https://printer.local/x', 'https://metadata.google.internal/x']) {
		const decision = await g.validate(url);
		assert.equal(decision.allowed, false, url);
		assert.equal(decision.code, SAFARI_URL_CODES.PRIVATE_NETWORK, url);
	}
	assert.equal(resolver.calls.length, 0, 'local hostnames never hit DNS');
});

test('SAF-DOM-1436 (SEC-002c): DNS rebinding — a public-looking host resolving into private space is blocked', async () => {
	const g = guard({ dns: { 'rebind.attacker.example': ['93.184.216.34', '192.168.0.1'] } });
	const decision = await g.validate('https://rebind.attacker.example/steal');
	assert.equal(decision.allowed, false);
	assert.equal(decision.code, SAFARI_URL_CODES.PRIVATE_NETWORK);
	assert.match(decision.message, /resolves to private or reserved network space/);
});

test('SAF-DOM-1437 (SEC-002d): DNS resolution failure blocks honestly (DNS_FAILED, never skipped)', async () => {
	const g = guard({ dns: { 'gone.example': null } });
	const decision = await g.validate('https://gone.example/');
	assert.equal(decision.allowed, false);
	assert.equal(decision.code, SAFARI_URL_CODES.DNS_FAILED);
});

test('SAF-DOM-1438 (SEC-002e): the Safari private-host allowlist overrides the block (authorized hosts)', async () => {
	const g = guard({ env: { QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: 'qa-host.internal, 10.0.0.9' } });
	const byName = await g.validate('https://qa-host.internal/target');
	assert.equal(byName.allowed, true);
	assert.equal(byName.via, 'private-allowlist');
	const byIp = await g.validate('https://10.0.0.9/target');
	assert.equal(byIp.allowed, true);
	const stillBlocked = await g.validate('https://10.0.0.10/target');
	assert.equal(stillBlocked.allowed, false);
});

test('SAF-DOM-1439: the Safari list, when unset, inherits QASE_BROWSER_ALLOWED_PRIVATE_HOSTS', async () => {
	const g = guard({ env: { QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS: '', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: 'inherited.host' } });
	const decision = await g.validate('https://inherited.host/x');
	assert.equal(decision.allowed, true);
	assert.deepEqual(g.allowedPrivateHosts, ['inherited.host']);
});

// ---------------------------------------------------------------------------
// SEC-003 · scope (out-of-origin) + redirect revalidation
// ---------------------------------------------------------------------------

test('SAF-DOM-1440 (SEC-003a): navigation outside the declared target origin is blocked', async () => {
	const g = guard();
	const decision = await g.validate('https://other-site.example.net/');
	assert.equal(decision.allowed, false);
	assert.equal(decision.code, SAFARI_URL_CODES.OUT_OF_SCOPE_NAVIGATION);
});

test('SAF-DOM-1441 (SEC-003b): QASE_BROWSER_ALLOWED_ORIGINS widens the scope (wildcards too)', async () => {
	const g = guard({ env: { QASE_BROWSER_ALLOWED_ORIGINS: 'https://*.partner.example' } });
	const sub = await g.validate('https://cdn.partner.example/x');
	assert.equal(sub.allowed, true);
	const apex = await g.validate('https://partner.example/x');
	assert.equal(apex.allowed, false, 'wildcard matches subdomains only');
});

test('SAF-DOM-1442 (SEC-003c): redirect revalidation re-runs the FULL guard on the landed URL', async () => {
	const g = guard();
	// Target redirects to a private IP — the revalidation catches it.
	const recheck = await g.revalidateRedirect('https://169.254.169.254/latest/meta-data', { originalUrl: 'https://example.com/target' });
	assert.equal(recheck.allowed, false);
	assert.equal(recheck.code, SAFARI_URL_CODES.REDIRECT_REVALIDATION_FAILED);
	assert.match(recheck.message, /DNS rebinding/);
});

test('SAF-DOM-1443: redirect revalidation is honestly skipped when disabled by config', async () => {
	const g = guard({ config: { urlAllowHttp: false, urlRedirectRevalidation: false } });
	const recheck = await g.revalidateRedirect('https://169.254.169.254/x');
	assert.equal(recheck.allowed, true);
	assert.equal(recheck.skipped, true);
	assert.equal(recheck.via, 'redirect-revalidation-disabled');
});

// ---------------------------------------------------------------------------
// SEC-004 · audit integration
// ---------------------------------------------------------------------------

test('SAF-DOM-1444 (SEC-010a): every rejection is audited as url.validationFailure (no sensitive URL in details)', async () => {
	const audit = fakeAudit();
	const g = guard({ auditLog: audit });
	await g.validate('https://10.0.0.1/x?token=secret-value');
	assert.equal(audit.events.length, 1);
	assert.equal(audit.events[0].action, 'url.validationFailure');
	assert.equal(audit.events[0].result, 'failure');
	assert.ok(audit.events[0].reason.includes('PRIVATE_NETWORK'));
	const stored = JSON.stringify(audit.events[0]);
	assert.ok(!stored.includes('secret-value'), 'query strings never reach audit details');
});

test('SAF-DOM-1445: allowed decisions are NOT audited (noise floor stays low)', async () => {
	const audit = fakeAudit();
	const g = guard({ auditLog: audit });
	await g.validate('https://example.com/page');
	assert.equal(audit.events.length, 0);
});

// ---------------------------------------------------------------------------
// facade integration — the goto() path actually consults the guard
// ---------------------------------------------------------------------------

test('SAF-DOM-1446: facade.goto blocks an SSRF target before the driver navigates', async () => {
	const { createSafariPageFacade } = await import('./pageFacade.js');
	const navigated = [];
	const driver = {
		executeScript: async () => ({ ok: true, status: 'initialized', value: undefined }),
		takeScreenshot: async () => ({ ok: true, value: 'ZmFrZQ==' }),
		get: async (url) => { navigated.push(url); return { ok: true, status: 'initialized', value: url }; },
		getCurrentUrl: async () => ({ ok: true, status: 'initialized', value: 'https://example.com/page' }),
	};
	const urlGuard = guard({ dns: { 'metadata.google.internal': null } });
	const facade = createSafariPageFacade({
		driver,
		targetUrl: 'https://metadata.google.internal/latest',
		env: {},
		urlGuard,
		logger: { event() { return {}; } },
	});
	const result = await facade.goto('https://metadata.google.internal/latest');
	assert.equal(result.status, 'capability_unsupported');
	assert.equal(result.data?.limitation, SAFARI_URL_CODES.PRIVATE_NETWORK);
	assert.equal(navigated.length, 0, 'the driver never received the navigation');
});

test('SAF-DOM-1447: facade.goto revalidates the landed URL (redirect to private space blocked)', async () => {
	const { createSafariPageFacade } = await import('./pageFacade.js');
	const driver = {
		executeScript: async () => ({ ok: true, status: 'initialized', value: undefined }),
		takeScreenshot: async () => ({ ok: true, value: 'ZmFrZQ==' }),
		get: async (url) => ({ ok: true, status: 'initialized', value: url }),
		// The page "redirected" to the metadata endpoint.
		getCurrentUrl: async () => ({ ok: true, status: 'initialized', value: 'https://169.254.169.254/latest/meta-data' }),
	};
	const facade = createSafariPageFacade({
		driver,
		targetUrl: 'https://example.com/target',
		env: {},
		urlGuard: guard(),
		logger: { event() { return {}; } },
	});
	const result = await facade.goto('https://example.com/target');
	assert.equal(result.status, 'capability_unsupported');
	assert.equal(result.data?.limitation, SAFARI_URL_CODES.REDIRECT_REVALIDATION_FAILED);
});

test('SAF-DOM-1448: facade.goto with a non-string getCurrentUrl envelope records an honest restriction (no crash, no silent pass)', async () => {
	const { createSafariPageFacade } = await import('./pageFacade.js');
	const driver = {
		executeScript: async () => ({ ok: true, status: 'initialized', value: undefined }),
		takeScreenshot: async () => ({ ok: true, value: 'ZmFrZQ==' }),
		get: async (url) => ({ ok: true, status: 'initialized', value: url }),
		getCurrentUrl: async () => ({ ok: false, status: 'unknown_error' }), // no value at all
	};
	const facade = createSafariPageFacade({
		driver,
		targetUrl: 'https://example.com/target',
		env: {},
		urlGuard: guard(),
		logger: { event() { return {}; } },
	});
	const result = await facade.goto('https://example.com/target');
	// Navigation itself succeeded (the pre-navigation guard held); the
	// rebinding re-check could not run — recorded honestly, never silent.
	assert.equal(result.ok, true);
	const restrictions = facade.restrictions();
	assert.equal(restrictions.length, 1, 'unavailable landed URL surfaces as a restriction');
	assert.match(restrictions[0].reason, /redirect revalidation not performed/);
});

test('SAF-DOM-1448c: a throwing getCurrentUrl also records the honest restriction (no crash, no silent pass)', async () => {
	const { createSafariPageFacade } = await import('./pageFacade.js');
	const driver = {
		executeScript: async () => ({ ok: true, status: 'initialized', value: undefined }),
		takeScreenshot: async () => ({ ok: true, value: 'ZmFrZQ==' }),
		get: async (url) => ({ ok: true, status: 'initialized', value: url }),
		getCurrentUrl: async () => { throw new Error('stale element reference'); },
	};
	const facade = createSafariPageFacade({
		driver,
		targetUrl: 'https://example.com/target',
		env: {},
		urlGuard: guard(),
		logger: { event() { return {}; } },
	});
	const result = await facade.goto('https://example.com/target');
	assert.equal(result.ok, true, 'navigation itself succeeded');
	const restrictions = facade.restrictions();
	assert.equal(restrictions.length, 1, 'throwing getCurrentUrl surfaces the same restriction');
	assert.match(restrictions[0].reason, /redirect revalidation not performed/);
});

test('SAF-DOM-1448b: the run-service facade wiring attaches the audit log to the URL guard (production rejections persisted)', async () => {
	const { safariUrlGuardFacadeOptions } = await import('./urlGuardWiring.js');
	const committed = [];
	const runStore = { async commit(session, kind, payload) { committed.push({ kind, payload }); return { ok: true }; } };
	const { urlGuard } = safariUrlGuardFacadeOptions({ targetUrl: 'https://example.com/target', runStore });
	assert.ok(urlGuard, 'guard constructed with runStore-backed audit');
	const decision = await urlGuard.validate('https://10.99.0.1/x?token=zzz');
	assert.equal(decision.allowed, false);
	await new Promise((resolve) => setImmediate(resolve)); // audit record() microtask
	assert.equal(committed.length, 1, 'url.validationFailure persisted');
	assert.equal(committed[0].kind, 'safari-audit');
	assert.equal(committed[0].payload.audit.action, 'url.validationFailure');
	assert.ok(!JSON.stringify(committed).includes('token=zzz'), 'query string masked out');
});

test('SAF-DOM-1449: chrome-shared primitives are reused (same reserved-address semantics)', async () => {
	const { isPrivateOrReservedAddress } = await import('../browserPolicy.js');
	assert.equal(isPrivateOrReservedAddress('169.254.169.254'), true);
	assert.equal(isPrivateOrReservedAddress('93.184.216.34'), false);
	assert.equal(isPrivateOrReservedAddress('::ffff:127.0.0.1'), true);
	const g = guard();
	assert.equal(g.allowedPrivateHosts.length, 0);
});
