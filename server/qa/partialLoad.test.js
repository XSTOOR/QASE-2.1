/**
 * #24399 Phase 3 — engine `loaded` determination with partial load.
 * A page that commits its body but keeps subresources pending forever
 * ('load' and networkidle never reached) must still produce a completed
 * observe (loaded), via the DOM-accessibility rescue, with an honest
 * limitation recorded — not a blocked run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	// Small budget: observe (the stage under test) completes well within it;
	// the engine then wraps up early instead of running the whole plan
	// against a deliberately-hanging server for many minutes.
	QASE_QA_MAX_MINUTES: '1', QASE_QA_MAX_PAGES: '1', QASE_QA_VIEWPORT_PAGES: '0', QASE_QA_INTERACTION_PAGES: '0', QASE_QA_EXPLORE_STEPS: '0', QASE_QA_ASK_CREDENTIALS: 'false'
};

function harness(targetUrl) {
	const session = { id: `qa-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus() {},
		publish() {}
	};
	return { session, runStore, artifactStore: { save: () => ({ artifactId: 'ART-x' }) } };
}

test('partial load (DOM accessible, load event never fires) → run proceeds, not blocked', { timeout: 600_000 }, async t => {
	const server = http.createServer((req, res) => {
		if (req.url.endsWith('hang.png')) return; // subresource that never completes → 'load' never fires
		res.writeHead(200, { 'content-type': 'text/html' });
		// Pending IMAGE at the end of body: parsing completes and DOMContentLoaded
		// fires (DOM accessible), but the 'load' event never fires. A pending
		// <script> in <head> would block parsing itself — not the case we want.
		res.end('<!doctype html><html><head><title>partial</title></head><body><h1>committed body</h1><a href="#">link</a><img src="hang.png"></body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections?.(); return server.close(); });
	const { session, runStore, artifactStore } = harness(`http://127.0.0.1:${server.address().port}/`);
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
	const report = session.report;
	assert.notEqual(report.verdict, 'blocked', 'partial load is not a blocked run');
	assert.equal(report.navigationFailure, undefined, 'no navigationFailure for a DOM-accessible page');
});
