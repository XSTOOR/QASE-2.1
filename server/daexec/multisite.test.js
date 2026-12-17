/**
 * DAE F12 (#24690) unit tests: multi-site admission guards + scheduling.
 *
 * Pure functions — no browser, no network (the probe is injected). The
 * browser-gated e2e (e2e.test.js) covers the real path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	parseSiteAllowlist, siteConcurrency, validateTargets,
	planSiteSchedule, runSitePool, SiteAdmissionError
} from './multisite.js';
import { normalizeExecutionRequest } from './controller.js';

const okProbe = async () => ({ ok: true });

test('parseSiteAllowlist: null when unconfigured, exact + wildcard rules parsed', () => {
	assert.equal(parseSiteAllowlist(undefined), null);
	assert.equal(parseSiteAllowlist(''), null);
	assert.equal(parseSiteAllowlist('   '), null);
	assert.equal(parseSiteAllowlist('garbage, junk, ,'), null); // junk-only → no valid rules → null
	const rules = parseSiteAllowlist('https://a.test, https://*.b.test:8443, garbage,,');
	assert.deepEqual(rules, [
		{ origin: 'https://a.test' },
		{ protocol: 'https:', hostSuffix: 'b.test', port: '8443' }
	]);
});

test('siteConcurrency: default 2, clamped 1..5, junk → default', () => {
	assert.equal(siteConcurrency({}), 2);
	assert.equal(siteConcurrency({ QASE_EXECUTION_SITE_CONCURRENCY: '4' }), 4);
	assert.equal(siteConcurrency({ QASE_EXECUTION_SITE_CONCURRENCY: '99' }), 5);
	assert.equal(siteConcurrency({ QASE_EXECUTION_SITE_CONCURRENCY: '0' }), 2);
	assert.equal(siteConcurrency({ QASE_EXECUTION_SITE_CONCURRENCY: '-3' }), 2);
	assert.equal(siteConcurrency({ QASE_EXECUTION_SITE_CONCURRENCY: 'banana' }), 2);
});

test('validateTargets: SSRF probe refusal is fail-closed and names the host', async () => {
	const normalized = normalizeExecutionRequest({ targets: ['https://good.test', 'https://evil.test'] });
	const probe = async url => url.startsWith('https://evil') ? { ok: false, reason: 'private-network' } : { ok: true };
	await assert.rejects(
		validateTargets({ normalized, probe }),
		error => error instanceof SiteAdmissionError &&
			error.statusCode === 422 &&
			error.code === 'ssrf-blocked' &&
			/evil\.test/.test(error.message) &&
			/private-network/.test(error.message)
	);
});

test('validateTargets: allowlist configured → non-covered site refused 403; wildcard covered', async () => {
	const normalized = normalizeExecutionRequest({ targets: ['https://a.test', 'https://sub.b.test:8443', 'https://c.test'] });
	const environment = { QASE_BROWSER_ALLOWED_ORIGINS: 'https://a.test,https://*.b.test:8443' };
	await assert.rejects(
		validateTargets({ normalized, environment, probe: okProbe }),
		error => error instanceof SiteAdmissionError &&
			error.statusCode === 403 &&
			error.code === 'site-not-allowed' &&
			/c\.test/.test(error.message) &&
			!/a\.test|b\.test/.test(error.message)
	);
	// Only allowed sites → passes.
	const allowed = normalizeExecutionRequest({ targets: ['https://a.test', 'https://sub.b.test:8443/'] });
	const result = await validateTargets({ normalized: allowed, environment, probe: okProbe });
	assert.equal(result.targets.length, 2);
});

test('validateTargets: no allowlist configured → probe is the only gate', async () => {
	const normalized = normalizeExecutionRequest({ targets: ['https://anywhere.test'] });
	const result = await validateTargets({ normalized, environment: {}, probe: okProbe });
	assert.equal(result.targets.length, 1);
	assert.equal(result.deduped, false);
});

test('validateTargets: duplicate origins collapse (first URL wins)', async () => {
	const normalized = normalizeExecutionRequest({ targets: ['https://a.test/one', 'https://a.test/two', 'https://b.test'] });
	const result = await validateTargets({ normalized, environment: {}, probe: okProbe });
	assert.equal(result.targets.length, 2);
	assert.equal(result.targets[0].url, 'https://a.test/one');
	assert.equal(result.deduped, true);
});

test('planSiteSchedule: one entry per site, modes copied', () => {
	const targets = [
		{ url: 'https://a.test/', siteOrigin: 'https://a.test' },
		{ url: 'https://b.test/x', siteOrigin: 'https://b.test' }
	];
	const schedule = planSiteSchedule({ targets, modes: ['qa', 'sqa'] });
	assert.deepEqual(schedule, [
		{ siteOrigin: 'https://a.test', url: 'https://a.test/', modes: ['qa', 'sqa'] },
		{ siteOrigin: 'https://b.test', url: 'https://b.test/x', modes: ['qa', 'sqa'] }
	]);
});

test('runSitePool: bounded concurrency, site crash never stops the pool', async () => {
	const running = { now: 0, peak: 0 };
	const order = [];
	const sites = [1, 2, 3, 4, 5].map(n => ({ n }));
	await runSitePool({
		sites, concurrency: 2,
		runSite: async site => {
			running.now++; running.peak = Math.max(running.peak, running.now);
			await new Promise(resolve => setTimeout(resolve, 5));
			order.push(site.n);
			running.now--;
			if (site.n === 2) throw new Error('site 2 exploded');
		},
		onSiteError: (site, error) => { assert.match(error.message, /site 2/); }
	});
	assert.equal(running.peak, 2, 'at most 2 sites in flight');
	assert.deepEqual([...order].sort(), [1, 2, 3, 4, 5], 'every site attempted, order irrelevant');
});

test('runSitePool: concurrency 1 → strictly sequential', async () => {
	const order = [];
	const sites = [1, 2, 3].map(n => ({ n }));
	await runSitePool({
		sites, concurrency: 1,
		runSite: async site => { order.push(`start-${site.n}`); await new Promise(r => setTimeout(r, 2)); order.push(`end-${site.n}`); }
	});
	assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});
