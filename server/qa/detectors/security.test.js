/**
 * Phase 14 S1 (#22766): the security detectors' server-side probes are
 * SSRF-gated. Every fetch goes through the browser-safety policy —
 * http/https only, private/reserved destinations blocked, DNS resolved
 * before connect, fail-closed on any policy failure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverAuthRoutes, probeRedirects, setProbePolicyEnvironment } from './security.js';

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

function trackingFetch(calls) {
	return async (url) => {
		calls.push(String(url));
		return { status: 200, headers: new Headers({ location: '' }), url: String(url) };
	};
}

test('probe gate blocks private and reserved destinations fail-closed (no fetch issued)', async () => {
	setProbePolicyEnvironment({ ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '' });
	const calls = [];
	const fetchImpl = trackingFetch(calls);
	for (const origin of ['http://127.0.0.1:3317', 'http://10.0.0.1', 'http://169.254.169.254', 'http://[::1]']) {
		const routes = await discoverAuthRoutes(origin, { fetchImpl });
		assert.deepEqual(routes, [], `${origin} produces no routes`);
	}
	assert.deepEqual(calls, [], 'no fetch call is made to a blocked destination');
});

test('probe gate allows the explicitly allowed loopback host', async () => {
	setProbePolicyEnvironment(ENV);
	const calls = [];
	const fetchImpl = trackingFetch(calls);
	const routes = await discoverAuthRoutes('http://127.0.0.1:3317', { fetchImpl });
	assert.equal(routes.length, 3, 'allowed loopback probing proceeds');
	assert.equal(calls.length, 3, 'three auth paths probed');
});

test('probe gate rejects non-HTTP schemes and unresolvable hosts', async () => {
	setProbePolicyEnvironment(ENV);
	const calls = [];
	const fetchImpl = trackingFetch(calls);
	const routes = await discoverAuthRoutes('file:///etc', { fetchImpl });
	assert.deepEqual(routes, [], 'file:// never probed');
	const redirects = await probeRedirects({ urls: ['https://qase-does-not-resolve-xyz.test/'], fetchImpl });
	assert.deepEqual(redirects, [], 'unresolvable host probed to nothing');
	assert.deepEqual(calls, [], 'no fetch issued for blocked/unresolvable destinations');
});

test('open-redirect detection still works on an allowed origin with a custom resolver', async () => {
	setProbePolicyEnvironment({ ...ENV, NODE_ENV: 'test' });
	// The policy DNS check resolves the host first; point the allowed
	// private-host allowance at the fixture host used here.
	const calls = [];
	const fetchImpl = async (url) => {
		calls.push(String(url));
		return { status: 302, headers: new Headers({ location: 'https://example.org/qase-redirect-probe' }), url: String(url), body: '' };
	};
	const out = await probeRedirects({ urls: ['http://127.0.0.1:3317/login'], fetchImpl });
	assert.equal(out.length >= 1, true, 'redirect candidate still detected through the gate');
});

test('setProbePolicyEnvironment restores gate defaults per environment', async () => {
	setProbePolicyEnvironment({ ...process.env, NODE_ENV: 'production', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '' });
	const calls = [];
	const fetchImpl = trackingFetch(calls);
	await discoverAuthRoutes('http://192.168.0.1', { fetchImpl });
	assert.deepEqual(calls, [], 'production env blocks CGNAT/private ranges');
	setProbePolicyEnvironment(ENV); // restore for other suites in this process
});

test('follow-mode redirects are re-gated per hop: a redirect to a private address is blocked', async () => {
	// Reviewer WARN fix: a server must never steer a probe into unvalidated
	// space via 3xx. Hop 1 (allowed loopback) succeeds; the hop to
	// 169.254.169.254 must be refused — the allowlist covers 127.0.0.1 only.
	setProbePolicyEnvironment({ ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' });
	const probe = (await import('./security.js')).probeForTest();
	const calls = [];
	const fetchImpl = async (url) => {
		calls.push(String(url));
		return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
	};
	const response = await probe('http://127.0.0.1:3317/start', { fetchImpl, redirect: 'follow', maxRedirects: 3 });
	assert.equal(response.blocked, true, 'the redirect hop is blocked');
	assert.match(response.error, /Redirect blocked by browser safety policy/);
	assert.deepEqual(calls, ['http://127.0.0.1:3317/start'], 'only the first, policy-approved hop was fetched');
	setProbePolicyEnvironment(ENV);
});

test('follow-mode redirects still reach the final destination when every hop is allowed', async () => {
	setProbePolicyEnvironment(ENV);
	const probe = (await import('./security.js')).probeForTest();
	const calls = [];
	const fetchImpl = async (url) => {
		calls.push(String(url));
		if (url.endsWith('/start')) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3317/login' } });
		return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });
	};
	const response = await probe('http://127.0.0.1:3317/start', { fetchImpl, redirect: 'follow', maxRedirects: 3 });
	assert.equal(response.status, 200, 'final hop 200');
	assert.deepEqual(calls, ['http://127.0.0.1:3317/start', 'http://127.0.0.1:3317/login'], 'both hops fetched');
	assert.match(response.body, /ok/);
});

test('follow-mode redirects stop at the redirect bound instead of looping', async () => {
	setProbePolicyEnvironment(ENV);
	const probe = (await import('./security.js')).probeForTest();
	const calls = [];
	const fetchImpl = async (url) => {
		calls.push(String(url));
		return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3317/loop' } });
	};
	const response = await probe('http://127.0.0.1:3317/start', { fetchImpl, redirect: 'follow', maxRedirects: 2 });
	assert.match(response.error, /Too many redirects \(max 2\)/);
	assert.equal(calls.length, 3, 'initial + 2 bounded hops');
});
