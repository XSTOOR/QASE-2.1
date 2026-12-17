/**
 * UCB-07 (#24466) — cross-browser performance on REAL engine sessions.
 *
 * The fan-out cycle (chromium primary + real branded Edge) collects the
 * Phase 10N vitals per engine; the report gains a lab-labeled
 * crossBrowserPerformance section. Nothing simulated: both browsers are
 * real launches; the vitals values come from real PerformanceObserver data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '10', QASE_QA_MAX_PAGES: '2', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '3', QASE_QA_ASK_CREDENTIALS: 'false',
	// Fan-out: one additional engine — the REAL branded Edge binary.
	QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'edge', QASE_CROSS_BROWSER_MAX_ENGINES: '1'
};

// A page with real paint content so FCP/LCP have something to measure.
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>UCB07 target</title>
<style>h1 { font-size: 3rem; } .hero { width: 600px; height: 300px; background: linear-gradient(#369, #eee); }</style></head>
<body><h1>UCB07 performance target</h1><div class="hero"></div><p>content for paint timing</p></body></html>`;

function harness() {
	return {
		session: { id: `qa-ucb07-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl: '', engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] },
		runStore: {
			async commit() {}, async addMessage(s, m) { s.messages.push(m); },
			async addActivity(s, a) { s.activities.push(a); return a; },
			async updateActivity(s, id, p) { Object.assign(s.activities.find(i => i.id === id) ?? {}, p); },
			async setStatus(s, st) { s.status = st; }, publish() {}
		}
	};
}

(RUNS_BROWSER ? test : test.skip)('engine run with edge fan-out publishes the cross-browser performance section', { timeout: 300_000 }, async t => {
	const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const { session, runStore } = harness();
	session.targetUrl = `http://127.0.0.1:${server.address().port}/`;
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } });

	// Both engines ran and the edge sub-execution carries its vitals.
	assert.ok(session.crossBrowser?.subExecutions?.some(s => s.engine === 'edge' && s.status === 'completed'), 'edge sub-execution completed');
	const edgeSub = session.crossBrowser.subExecutions.find(s => s.engine === 'edge');
	assert.ok(edgeSub.performanceVitals, 'edge vitals snapshot present');
	// REAL PerformanceObserver data — not fabricated
	assert.ok(edgeSub.performanceVitals.paint || edgeSub.performanceVitals.navigation, 'edge vitals contain real paint/nav timing');
	if (edgeSub.performanceVitals.paint) {
		assert.ok(edgeSub.performanceVitals.paint.fcpMs > 0, `real FCP value: ${edgeSub.performanceVitals.paint.fcpMs}ms`);
	}

	const performance = session.report?.crossBrowserPerformance;
	assert.ok(performance, 'report.crossBrowserPerformance present');
	assert.equal(performance.lab, true);
	assert.equal(performance.label, 'Cross-browser performance (lab)');
	assert.ok(performance.engines.includes('chromium') && performance.engines.includes('edge'), 'both engines in the section');
	// Rows are engine-stamped and lab-labeled
	assert.ok(performance.rows.every(r => r.lab === true));
	const comparisonsByMetric = Object.fromEntries(performance.comparisons.map(c => [c.metric, c]));
	// FCP should be comparable when both engines report paint timing (both are Chromium-family here)
	if (comparisonsByMetric.fcp?.compared) {
		assert.ok(comparisonsByMetric.fcp.engines.length >= 2);
		assert.ok(comparisonsByMetric.fcp.slowest.value >= comparisonsByMetric.fcp.fastest.value);
	}
	// honest support is carried: no metric claims a value the engine lacks
	assert.ok(performance.comparisons.every(c => c.compared || c.reason), 'uncompared metrics carry honest reasons');
});

(RUNS_BROWSER ? test : test.skip)('single-engine run publishes NO performance section', { timeout: 240_000 }, async t => {
	const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const { session, runStore } = harness();
	session.targetUrl = `http://127.0.0.1:${server.address().port}/`;
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: { ...ENV, QASE_CROSS_BROWSER: 'false' }, settings: qaModelSettings({}, {}), artifactStore: { save: () => ({ artifactId: 'ART-1' }) } });
	assert.equal(session.report?.crossBrowserPerformance, undefined, 'no performance section fabricated');
});
