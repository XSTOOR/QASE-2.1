/**
 * #23844 / Prompt C RCA-001 — regression test.
 *
 * Live QA matrix run fa92562a recorded firefox AND webkit sub-executions
 * with runtimeFacts.launchedEngineId "chromium" (browserVersion
 * 156.0.8078.47 for all three): the fan-out's runCycle spread the session's
 * environmentSnapshot (Windows/Chrome → chromium) into the engine session,
 * and resolveRunRuntime let engineForEnvironment(environment) override the
 * deliberately-set session.engine. All three "engines" were the same
 * Chromium under three labels — multi-engine coexistence was never proven.
 *
 * Fix: engineOverride on the session wins over the environment mapping
 * (resolveRunRuntime / runtimePlan / runCycle). The environmentSnapshot is
 * kept for emulation (viewport/UA) — only the engine assignment changes.
 *
 * This test asserts, at resolver level and browser level:
 *  1. resolveRunRuntime honors engineOverride above engineForEnvironment;
 *  2. with NO override, behavior is unchanged (environment still wins) —
 *     the primary-run path is untouched;
 *  3. a real createQaBrowser with an environmentSnapshot + engineOverride
 *     launches the overridden engine and reports it in runtimeFacts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRunRuntime } from '../runRuntime.js';
import { createQaBrowser, primaryProfile } from './browser.js';

const CHROME_ENVIRONMENT = {
	id: 'env-win-chrome', platform: 'windows', os: 'Windows', osVersion: '11',
	browser: 'Chrome', browserCode: 'chrome', browserVersion: '151', deviceType: 'desktop'
};

test('engineOverride wins over the environment mapping (#23844, R1)', async () => {
	const plan = await resolveRunRuntime({ environment: CHROME_ENVIRONMENT, engine: 'chromium', engineOverride: 'firefox' });
	assert.equal(plan.engineId, 'firefox', 'override beats engineForEnvironment(chrome→chromium)');
	const plan2 = await resolveRunRuntime({ environment: CHROME_ENVIRONMENT, engine: 'chromium', engineOverride: 'webkit' });
	assert.equal(plan2.engineId, 'webkit', 'override beats engineForEnvironment for webkit too');
});

test('without an override the primary-run behavior is unchanged (R2)', async () => {
	const plan = await resolveRunRuntime({ environment: CHROME_ENVIRONMENT, engine: 'chromium' });
	assert.equal(plan.engineId, 'chromium', 'environment still maps chrome→chromium');
	const plan2 = await resolveRunRuntime({ environment: null, engine: 'firefox' });
	assert.equal(plan2.engineId, 'firefox', 'no environment: explicit engine honored as before');
	const plan3 = await resolveRunRuntime({ environment: CHROME_ENVIRONMENT, engine: 'chromium', engineOverride: 'not-an-engine' });
	assert.equal(plan3.engineId, 'chromium', 'an invalid override is ignored, not honored');
	// Emulation is preserved under an override: the environment's UA still applies.
	const plan4 = await resolveRunRuntime({ environment: CHROME_ENVIRONMENT, engine: 'chromium', engineOverride: 'firefox' });
	assert.match(String(plan4.userAgent ?? ''), /Windows NT 10/, 'environment UA kept for emulation under override');
});

test('createQaBrowser with environmentSnapshot + engineOverride launches the overridden engine (R3)', { timeout: 120_000 }, async () => {
	const session = {
		id: `qa-rca001-${Math.random().toString(16).slice(2)}`, mode: 'qa',
		targetUrl: 'about:blank', engine: 'chromium', device: 'desktop',
		environmentSnapshot: CHROME_ENVIRONMENT, engineOverride: 'webkit',
		messages: [], activities: [], findings: [], todos: []
	};
	const browser = await createQaBrowser({ session, env: { ...process.env, NODE_ENV: 'test' }, headless: true });
	try {
		assert.equal(browser.engine, 'webkit', `the overridden engine actually launched (got ${browser.engine})`);
		const facts = await browser.observeRuntime(primaryProfile(session));
		assert.equal(facts.launchedEngineId, 'webkit', 'runtimeFacts record the real engine');
		assert.ok(facts.browserVersion, 'a real browser version is recorded');
	} finally {
		await browser.close().catch(() => {});
	}
});
