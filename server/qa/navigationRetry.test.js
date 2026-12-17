/**
 * #24398: observe-stage navigation retry policy — transient categories get
 * bounded retries, permanent categories stop immediately with the original
 * error preserved and land in state.navigationFailure / the report.
 * Runs the real observe stage against a browser stub so the retry loop,
 * classification and diagnostics assembly are exercised end-to-end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '2', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '2', QASE_QA_ASK_CREDENTIALS: 'false'
};

function harness(targetUrl) {
	const session = { id: `qa-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const statuses = [];
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; statuses.push({ status, detail }); },
		publish() {}
	};
	return { session, runStore, statuses, artifactStore: { save: () => ({ artifactId: 'ART-x' }) } };
}

/** Serves 200 for control, and whatever is scripted for the target port. */
async function serve(handler) {
	const server = http.createServer(handler);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return server;
}

// The QA engine talks to a real browser; to script navigation outcomes without
// a browser we point the target at a server we control and use chromium against
// a port that (a) refuses connections, (b) does not exist in DNS — the REAL
// network failure classes, in the REAL engine, with no browser stubbing.

test('permanent failure (connection refused → http_error_status) does NOT retry', async t => {
	// Refused port: nothing listens → ERR_CONNECTION_REFUSED (http_error_status, non-transient).
	const server = await serve((req, res) => { res.end('unused'); });
	const port = server.address().port;
	await new Promise(resolve => server.close(resolve)); // ensure nothing listens
	t.after(() => server.closeAllConnections?.());
	const { session, runStore, artifactStore } = harness(`http://127.0.0.1:${port}/`);
	const started = Date.now();
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
	const elapsed = Date.now() - started;
	const report = session.report;
	assert.equal(report.verdict, 'blocked');
	assert.ok(report.navigationFailure, 'navigationFailure record must exist');
	assert.equal(report.navigationFailure.category, 'http_error_status');
	assert.equal(report.navigationFailure.attemptCount, 1, 'permanent failure must stop after 1 attempt');
	assert.match(report.navigationFailure.originalError, /ERR_CONNECTION_REFUSED/);
	assert.match(report.summary, /http_error_status/);
	assert.ok(elapsed < 30_000, `should not burn retry backoff time (${elapsed}ms)`);
});

test('dns failure (nonexistent host) is classified and reported', async t => {
	const { session, runStore, artifactStore } = harness('http://nonexistent-host-qa-test.invalid/');
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
	const report = session.report;
	assert.equal(report.verdict, 'blocked');
	assert.ok(report.navigationFailure, 'navigationFailure record must exist');
	assert.equal(report.navigationFailure.category, 'dns_failure');
	// dns_failure is transient → bounded retries (≤4 attempts total)
	assert.ok(report.navigationFailure.attemptCount >= 1 && report.navigationFailure.attemptCount <= 4, `attemptCount=${report.navigationFailure.attemptCount}`);
	assert.match(report.navigationFailure.reportText, /Retry attempts: \d+/);
	assert.match(report.navigationFailure.recommendedAction, /DNS/);
});

test('successful load produces NO navigationFailure record (legacy shape)', async t => {
	const server = await serve((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end('<meta name="viewport" content="width=device-width"><title>Home</title><h1>Home</h1>');
	});
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness(`http://127.0.0.1:${server.address().port}/`);
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
	assert.equal(session.report.navigationFailure, undefined);
	assert.notEqual(session.report.verdict, 'blocked');
});
