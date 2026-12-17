/**
 * DAE F7 (#24626): recording replay integration — REAL Chromium.
 * Scenario A: record steps against a fixture; unchanged DOM → valid verdict,
 * replay passes. Scenario B: mutate the fixture DOM (selector changes,
 * fingerprint changes, text preserved) → minor verdict, selector recovered,
 * replay passes with repaired selector. Scenario C: element removed entirely
 * → major verdict, approval requested, no silent regeneration.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { replayRecording, collectLiveElements, assessReplay } from './recordings.js';

const V1 = `<!doctype html><html><head><title>R</title></head><body>
	<h1>Fixture</h1>
	<button id="save" class="primary">Save</button>
	<a href="/next" class="link">Next</a>
</body></html>`;
// Scenario B: same text, new id/classes — fingerprint changes, text survives.
const V2 = `<!doctype html><html><head><title>R</title></head><body>
	<h1>Fixture</h1>
	<button id="save2" class="cta">Save</button>
	<a href="/next" class="link">Next</a>
</body></html>`;
// Scenario C: the Save control is GONE.
const V3 = `<!doctype html><html><head><title>R</title></head><body>
	<h1>Fixture</h1>
	<a href="/next" class="link">Next</a>
</body></html>`;

function startSite(variant) {
	let html = variant;
	return new Promise(resolve => {
		const server = http.createServer((request, response) => {
			response.setHeader('Content-Type', 'text/html');
			response.end(html);
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}`, set: next => { html = next; } }));
	});
}

// A minimal in-memory repository stand-in honoring the real contract:
// version allocation, immutable steps, status-only updates, execution rows.
function memoryRepository() {
	let nextId = 1;
	const recordings = [];
	const executions = [];
	return {
		async createRecording({ siteOrigin, label, steps, engine, device }) {
			const version = recordings.filter(r => r.site_origin === siteOrigin && r.label === label).length + 1;
			const row = { id: nextId++, site_origin: siteOrigin, label, version, steps: JSON.parse(JSON.stringify(steps)), status: 'not_started', engine, device };
			recordings.push(row);
			return row;
		},
		async getRecording(id) { return recordings.find(r => r.id === Number(id)) ?? null; },
		async getRecordingHistory({ siteOrigin, label }) { return recordings.filter(r => r.site_origin === siteOrigin && r.label === label); },
		async updateRecordingStatus({ id, status, lastExecutionId }) { const row = recordings.find(r => r.id === id); if (row) { row.status = status; row.last_execution_id = lastExecutionId ?? null; } return row ?? null; },
		async recordExecution({ recordingId, verdict, status, stepRepairs, approvalRequested }) { const row = { id: nextId++, recording_id: recordingId, verdict, status, step_repairs: stepRepairs ?? [], approval_requested: Boolean(approvalRequested) }; executions.push(row); return row; },
		async updateExecution(id, { status, detail, evidenceRefs, finished }) { const row = executions.find(e => e.id === Number(id)); if (row) { if (status) row.status = status; if (detail) row.detail = detail; if (evidenceRefs) row.evidence_refs = evidenceRefs; if (finished) row.finished = true; } return row ?? null; },
		async listExecutions(recordingId) { return executions.filter(e => e.recording_id === Number(recordingId)); }
	};
}

async function recordFixtureSteps(page, origin) {
	// Capture a real recording from the live V1 DOM: navigate + click Save.
	const live = await collectLiveElements(page);
	const save = [...live.values()].find(el => el.tag === 'button' && el.text === 'Save');
	assert.ok(save, 'fixture V1 exposes the Save button');
	const next = [...live.values()].find(el => el.tag === 'a' && el.text === 'Next');
	assert.ok(next);
	return [
		{ url: origin + '/', action: 'navigate' },
		{ url: origin + '/', action: 'click', selector: save.css, fingerprint: save.fingerprint },
		{ url: origin + '/', action: 'click', selector: next.css, fingerprint: next.fingerprint }
	];
}

test('replay: unchanged DOM → valid verdict, replay passes (real Chromium)', { timeout: 120_000 }, async t => {
	const { server, origin } = await startSite(V1);
	t.after(() => server.close());
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(origin + '/');
	const steps = await recordFixtureSteps(page, origin);
	const repository = memoryRepository();
	const recording = await repository.createRecording({ siteOrigin: origin, label: 'save flow', steps });
	const result = await replayRecording({ recording, repository, page });
	assert.equal(result.verdict, 'valid');
	assert.equal(result.status, 'passed');
	assert.deepEqual(result.repairs, []);
	const executions = await repository.listExecutions(recording.id);
	assert.equal(executions.length, 1);
	assert.equal(executions[0].verdict, 'valid');
	assert.equal(executions[0].approval_requested, false);
	const updated = await repository.getRecording(recording.id);
	assert.equal(updated.status, 'passed');
});

test('replay: mutated DOM with preserved text → minor verdict, selector recovered and repaired step replayed', { timeout: 120_000 }, async t => {
	const { server, origin, set } = await startSite(V1);
	t.after(() => server.close());
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(origin + '/');
	const steps = await recordFixtureSteps(page, origin);
	const repository = memoryRepository();
	const recording = await repository.createRecording({ siteOrigin: origin, label: 'save flow', steps });
	// Mutate the fixture: id/class changed → fingerprint changes, text survives.
	set(V2);
	const result = await replayRecording({ recording, repository, page });
	assert.equal(result.verdict, 'minor', `expected minor, got ${result.verdict}`);
	assert.equal(result.status, 'passed', 'replay passes with the repaired selector');
	const repair = result.repairs.find(repair => repair?.kind === 'selector_recovered');
	assert.ok(repair, 'a selector recovery was recorded with a reason');
	assert.match(repair.reason, /text match/);
	// Execution row persisted the repair; no approval requested.
	const executions = await repository.listExecutions(recording.id);
	assert.equal(executions[0].verdict, 'minor');
	assert.equal(executions[0].approval_requested, false);
	assert.equal(executions[0].step_repairs.length >= 1, true);
	// The original version's steps were NOT rewritten.
	const history = await repository.getRecordingHistory({ siteOrigin: origin, label: 'save flow' });
	assert.equal(history.length, 1, 'no new version was silently created by the minor path');
	assert.deepEqual(history[0].steps, steps, 'original steps are immutable');
});

test('replay: element removed → major verdict, approval requested, no silent regeneration', { timeout: 120_000 }, async t => {
	const { server, origin, set } = await startSite(V1);
	t.after(() => server.close());
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(origin + '/');
	const steps = await recordFixtureSteps(page, origin);
	const repository = memoryRepository();
	const recording = await repository.createRecording({ siteOrigin: origin, label: 'save flow', steps });
	set(V3);
	let approval = null;
	const result = await replayRecording({ recording, repository, page, onApprovalRequired: async (event) => { approval = event; } });
	assert.equal(result.verdict, 'major');
	assert.equal(result.status, 'inconclusive', 'major is never a pass');
	assert.ok(result.reason, 'honest reason for the major verdict');
	assert.ok(approval, 'approval was requested through the callback');
	const executions = await repository.listExecutions(recording.id);
	assert.equal(executions[0].verdict, 'major');
	assert.equal(executions[0].approval_requested, true);
	// No replay happened: no new version, recording not marked passed.
	const history = await repository.getRecordingHistory({ siteOrigin: origin, label: 'save flow' });
	assert.equal(history.length, 1);
	assert.notEqual(history[0].status, 'passed');
});

test('assessReplay on live V2 DOM classifies the Save step as minor (real Chromium)', { timeout: 120_000 }, async t => {
	const { server, origin, set } = await startSite(V1);
	t.after(() => server.close());
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(origin + '/');
	const steps = await recordFixtureSteps(page, origin);
	set(V2);
	await page.goto(origin + '/'); // reload so the mutated DOM is live
	const live = await collectLiveElements(page);
	const assessment = assessReplay({ recordedSteps: steps, liveByFingerprint: live });
	assert.equal(assessment.verdict, 'minor');
	assert.ok(assessment.repairs.some(repair => repair?.kind === 'selector_recovered'));
});
