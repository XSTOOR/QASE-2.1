/**
 * DAE F3 (#24621): round-trip test — run a REAL Chromium mini-run via
 * runQaEngine against a live fixture site, then build the report.json
 * projection exactly as the export route does and validate it with
 * validateExecutionReport. Proves the schema accepts the REAL shapes the
 * engine emits today (legacy candidate funnel output included).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { validateExecutionReport, validateFinding } from './reportingSchema.js';
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '10', QASE_QA_MAX_PAGES: '3', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '4', QASE_QA_ASK_CREDENTIALS: 'false'
};

function harness(targetUrl) {
	const session = { id: `qa-schema-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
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

test('real Chromium mini-run → findings + report.json projection validate against the versioned schema', { timeout: 240_000 }, async t => {
	const server = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end(req.url === '/' || req.url === ''
			? '<meta name="viewport" content="width=device-width"><title>Home</title><h1>Home</h1><nav><a href="/page2/">Page 2</a></nav><button aria-controls="drawer" onclick="drawer.hidden=!drawer.hidden">Menu</button><nav id="drawer" hidden><a href="/help">Help</a></nav>'
			: '<title>Page 2</title><h1>Page 2</h1>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness('http://127.0.0.1:' + server.address().port + '/');
	await runQaEngine({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({}, {}), artifactStore });

	// Every stored finding must pass the strict finding schema — the real
	// funnel output, not a fixture.
	assert.ok(Array.isArray(session.findings));
	for (const finding of session.findings) {
		const outcome = validateFinding(finding);
		assert.equal(outcome.ok, true, `finding ${finding?.id} failed: ${JSON.stringify(outcome.errors)}`);
		assert.equal(outcome.value.schemaVersion, '1.0.0');
	}

	// The report.json projection exactly as the export route builds it.
	const findings = (session.findings ?? []).slice(0, 200);
	const bySeverity = {};
	for (const finding of findings) bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
	const coverage = session.report?.qaEngine?.coverage;
	const rawReport = {
		executionId: session.id,
		mode: session.mode ?? 'qa',
		status: session.status ?? 'completed',
		target: session.targetUrl,
		createdAt: session.startedAt ?? Date.now(),
		counts: { total: findings.length, ...bySeverity },
		...(coverage ? { coverage: { pages: coverage.pages, viewports: coverage.viewports } } : {}),
		findings,
		reports: [
			{ type: 'markdown', link: `/api/sessions/${session.id}/report.md` },
			{ type: 'pdf', link: `/api/sessions/${session.id}/report.pdf` }
		]
	};
	const outcome = validateExecutionReport(rawReport);
	assert.equal(outcome.ok, true, `report failed: ${JSON.stringify(outcome.errors.slice(0, 5))}`);
	assert.equal(outcome.value.schemaVersion, '1.0.0');
	assert.equal(outcome.value.findings.length, findings.length);
});
