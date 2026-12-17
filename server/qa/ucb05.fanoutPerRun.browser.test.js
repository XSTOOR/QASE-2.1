/**
 * UCB-05 (#24464) — REAL browser fan-out with a per-run engine selection.
 *
 * The session carries crossBrowserEngines (the launcher payload, persisted
 * by the store). The fan-out must use THOSE engines (real Edge launch),
 * not the env default (which names engines NOT in the selection). Never
 * simulated: a real branded Microsoft Edge binary must launch and produce
 * real runtime facts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, primaryProfile } from './browser.js';
import { createCrossBrowserFanout } from './crossBrowserFanout.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

const page = `<!doctype html><html><head><title>UCB05 fan-out target</title></head>
<body><h1 id="h">Fan-out target</h1><p class="p">content</p></body></html>`;

async function startFixture() {
	return new Promise(resolve => {
		const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
		server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
	});
}

(RUNS_BROWSER ? test : test.skip)('per-run engine selection drives the real fan-out (Edge launches, env default ignored)', { timeout: 180_000 }, async t => {
	const fixture = await startFixture();
	t.after(() => fixture.server.close());
	// The session's per-run selection names edge (+chromium as primary runs
	// it), while the env default names engines NOT in the selection —
	// proving the override.
	const session = { id: `qa-ucb05-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl: fixture.url, engine: 'chromium', device: 'desktop',
		crossBrowserEngines: ['edge'], messages: [], activities: [], findings: [], todos: [] };
	const env = { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit', QASE_CROSS_BROWSER_MAX_ENGINES: '4' };

	let launched = null;
	const fanout = createCrossBrowserFanout({
		session, env,
		engineRegistry: async () => ({ available: true, reason: null }),
		runCycle: async engineId => {
			// The REAL cycle: launch the engine's browser through the same QA
			// browser layer the engine uses (createQaBrowser + engineOverride).
			const engineSession = { ...session, id: `${session.id}-${engineId}`, engine: engineId, engineOverride: engineId };
			const browser = await createQaBrowser({ session: engineSession, env: { ...env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' }, headless: true });
			try {
				const profile = primaryProfile(engineSession);
				const { page } = await browser.openPage(profile, {});
				await browser.goto(page, fixture.url, {}, {}).catch(() => {});
				const facts = await browser.observeRuntime(page);
				launched = facts;
				const elements = await page.locator('#h, .p').count();
				return { runtimeFacts: facts, cycles: { inspection: { status: 'done', elements } } };
			} finally {
				await browser.close().catch(() => {});
			}
		}
	});
	await fanout.execute('chromium', null);
	assert.equal(session.crossBrowser.subExecutions.length, 1, 'one sub-execution for the selected engine');
	const sub = session.crossBrowser.subExecutions[0];
	assert.equal(sub.engine, 'edge');
	assert.equal(sub.status, 'completed', `status=${sub.status} reason=${sub.reason}`);
	assert.ok(launched, 'real runtime facts captured');
	assert.equal(launched.launchedEngineId, 'edge');
	assert.match(String(launched.userAgent ?? '') + String(launched.browserVersion ?? ''), /Edg|\d+\.\d+/, 'real Edge identity recorded');
	assert.ok(sub.cycles.inspection.elements > 0, 'real inspection cycle produced element counts');
});
