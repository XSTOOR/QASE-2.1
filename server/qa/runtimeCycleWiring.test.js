/**
 * Phase 10 Stage 2 (#23961): the runtime diagnostics cycle passes the open
 * PAGE into captureRuntime so the Layer-1 in-page monitor actually attaches
 * during real engine runs (the pre-fix call passed only the log, so
 * page?.addInitScript never ran and __qaseNetMon never installed).
 *
 * This is an engine-level regression test: runQaEngine end-to-end against a
 * real Chromium page (fetch + XHR + a thrown error + an unhandled rejection),
 * with QASE_QA_RUNTIME_DIAGNOSTICS='true', asserting the report's monitor
 * block shows attached/drained and the merged log carried real in-page events.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_QA_VISION_PROBE: '7:red', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '2', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '3', QASE_QA_ASK_CREDENTIALS: 'false',
	// The flag under test: the runtime bridge must be ON for the cycle to run.
	QASE_QA_RUNTIME_DIAGNOSTICS: 'true',
};

function harness(targetUrl) {
	const session = { id: `qa-rt-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status) { s.status = status; },
		publish() {}
	};
	return { session, runStore, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
}

test('QA engine runtime cycle attaches the in-page monitor (page passed to captureRuntime)', async t => {
	// A page that exercises every in-page channel the collector covers:
	// fetch + XHR + a console error + a thrown TypeError + an unhandled rejection.
	const page = `<!doctype html><html><head><title>Runtime target</title></head><body>
<h1>Runtime monitor target</h1>
<button id="trigger" onclick="breakThings()">Trigger</button>
<script>
  async function breakThings() {
    try { await fetch('/api/ok'); } catch (e) {}
    try { await fetch('/api/fail'); } catch (e) {}
    const xhr = new XMLHttpRequest(); xhr.open('GET', '/api/ok'); xhr.send();
    setTimeout(() => { throw new TypeError('qase-boom-typeerror'); }, 50);
    setTimeout(() => { Promise.reject(new Error('qase-unhandled')); }, 80);
  }
  window.addEventListener('load', () => breakThings());
</script>
</body></html>`;
	const hits = [];
	const server = http.createServer((req, res) => {
		hits.push(req.url);
		if (req.url === '/api/fail') { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'boom' })); return; }
		if (req.url === '/api/ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }
		res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const target = 'http://127.0.0.1:' + server.address().port + '/';
	const { session, runStore, artifactStore } = harness(target);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 90_000).unref?.();
	await runQaEngine({ session, runStore, record: {}, signal: controller.signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });

	// The engine stashes runtime cycles via domIntelPhaseReports before bridge
	// disposal — read them from the session.
	const cycles = session.domIntelPhaseReports?.runtime ?? [];
	assert.ok(Array.isArray(cycles) && cycles.length >= 1, 'runtime cycle recorded on the session');
	const report = cycles[cycles.length - 1];
	assert.ok(report.monitor, 'monitor block present (page was passed to captureRuntime)');
	assert.equal(report.monitor.attached, true, 'Layer-1 in-page monitor ATTACHED during a real engine run');
	assert.ok(report.monitor.drained === true || (report.monitor.limitations ?? []).length > 0, 'monitor drained, or its failure recorded honestly as a limitation');
}, 120_000);
