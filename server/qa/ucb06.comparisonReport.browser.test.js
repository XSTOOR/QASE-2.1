/**
 * UCB-06 (#24465) — the QA engine produces the structured cross-browser
 * comparison report on a REAL multi-engine run (chromium primary + real
 * branded Edge sub-execution). Nothing simulated: the fan-out launches the
 * genuine Microsoft Edge binary through the same QA browser layer.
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

const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>UCB06 target</title></head>
<body><h1>UCB06 target</h1><nav><a href="/">Home</a></nav></body></html>`;

(RUNS_BROWSER ? test : test.skip)('engine run with edge fan-out publishes the comparison report', { timeout: 240_000 }, async t => {
	const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const target = `http://127.0.0.1:${server.address().port}/`;

	const session = { id: `qa-ucb06-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl: target, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status) { s.status = status; },
		publish() {}
	};
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } });

	// The sub-execution ran (real Edge) and the comparison was built.
	assert.ok(session.crossBrowser?.subExecutions?.length >= 1, 'at least one sub-execution recorded');
	const edgeSub = session.crossBrowser.subExecutions.find(s => s.engine === 'edge');
	assert.ok(edgeSub, 'edge sub-execution exists');
	assert.equal(edgeSub.status, 'completed');
	assert.match(edgeSub.runtimeFacts?.browserVersion ?? '', /^142\./, 'real branded Edge version');

	const comparison = session.report?.crossBrowserComparison;
	assert.ok(comparison, 'report.crossBrowserComparison present');
	assert.ok(comparison.engines.length >= 2, 'engine coverage rows for primary + edge');
	const edgeRow = comparison.engines.find(e => e.engine === 'edge');
	assert.equal(edgeRow.status, 'completed');
	assert.equal(edgeRow.label, 'Microsoft Edge');
	assert.equal(comparison.executedEngines.includes('edge'), true);
	assert.equal(comparison.comparisonPolicy.images, 'same-engine-family-and-viewport-only');
	// classification present (even when empty — honest zero, not absent)
	assert.ok(comparison.classification);
	assert.equal(typeof comparison.totals.applicationWide, 'number');
	assert.match(comparison.compatibilityNote, /engines? completed their cycles/);
});

(RUNS_BROWSER ? test : test.skip)('single-engine run publishes NO comparison (absent, not fabricated)', { timeout: 240_000 }, async t => {
	const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const target = `http://127.0.0.1:${server.address().port}/`;

	const session = { id: `qa-ucb06b-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl: target, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {}, async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status) { s.status = status; }, publish() {}
	};
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: { ...ENV, QASE_CROSS_BROWSER: 'false' }, settings: qaModelSettings({}, {}), artifactStore: { save: () => ({ artifactId: 'ART-1' }) } });
	assert.equal(session.report?.crossBrowserComparison, undefined, 'no comparison fabricated for a single-engine run');
	assert.equal(session.crossBrowser?.subExecutions?.length ?? 0, 0);
});
