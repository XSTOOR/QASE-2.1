/**
 * SAF-INT-0871..08xx — Phase 08 evidence/classification/storage/API/
 * report unit tests (ticket #24036).
 *
 * Labeled fakes only (no browser needed); live-Safari behavior is
 * honestly environment-gated and covered by the browser suites.
 * Honest properties asserted: never fabricate, masked values at the
 * source, screenshot failure never fails a test, automation failure
 * never an app defect, no zero-step 'completed' runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariInteractionLog, maskRecordFragment } from './interactionLog.js';
import { createSafariInteractionEvidence, shouldCapture } from './interactionEvidence.js';
import { createSafariBrowserErrorMonitor, SAFARI_ERROR_SOURCES } from './interactionErrors.js';
import {
	createSafariInteractionClassifier,
	classifyInteractionFailure,
	summarizeClassifications,
	SAFARI_INTERACTION_FAILURE_CATEGORIES,
	SAFARI_INTERACTION_SEVERITIES,
} from './interactionClassify.js';
import { createSafariInteractionStorage, interactionReportHash } from './interactionStorage.js';
import { createSafariInteractionReportService, aggregateRunStatus } from './interactionReport.js';
import { createSafariInteractionRoutes } from './interactionApi.js';

function fakeLogger() {
	const events = [];
	return { events, event: (name, status, data) => events.push({ name, status, data }), warn: (name, data) => events.push({ name, warn: true, data }) };
}

// ---------------------------------------------------------------- LOG

test('SAF-INT-0871: log record carries the prompt §10 field set with honest nulls when session info is absent', () => {
	const logService = createSafariInteractionLog({ runId: 'run-1', sessionInfo: null, config: { retentionPerRun: 50 } });
	const entry = logService.record({
		testCaseId: 'INT-001',
		interactionType: 'button',
		url: 'https://example.test/page',
		element: { tagName: 'button', id: 'save', classes: 'btn primary', accessibleName: 'Save', role: 'button' },
		locatorStrategy: 'id',
		status: 'Passed',
		reason: 'The dispatched action produced the expected observable outcome.',
		evidence: { dispatched: true, observations: { urlContains: 'https://example.test/page' } },
	}, { durationMs: 1234, startedAt: new Date('2026-12-10T10:00:00Z').getTime() });
	assert.equal(entry.testCaseId, 'INT-001');
	assert.equal(entry.runId, 'run-1');
	assert.equal(entry.browser, null); // honest — never fabricated
	assert.equal(entry.browserVersion, null);
	assert.equal(entry.os, null);
	assert.equal(entry.interactionType, 'button');
	assert.equal(entry.element.tagName, 'button');
	assert.equal(entry.element.id, 'save');
	assert.equal(entry.element.accessibleName, 'Save');
	assert.equal(entry.locatorStrategy, 'id');
	assert.equal(entry.status, 'Passed');
	assert.equal(entry.durationMs, 1234);
	assert.ok(entry.timestamp);
});

test('SAF-INT-0872: log layer masks sensitive values as the last line of defense', () => {
	const logService = createSafariInteractionLog({ runId: 'run-1' });
	const entry = logService.record({
		testCaseId: 'INT-005',
		interactionType: 'input',
		status: 'Failed',
		reason: 'value mismatch',
		evidence: { observations: { value: 'hunter2-secret-password', password: 'raw', nested: [{ token: 'tok-abc' }] } },
	});
	// Any leaked sensitive key is masked by the log layer.
	assert.equal(entry.actual.observations.value, '[masked]');
	assert.equal(entry.actual.observations.password, '[masked]');
	assert.equal(entry.actual.observations.nested[0].token, '[masked]');
	assert.ok(!JSON.stringify(entry).includes('hunter2-secret-password'));
	assert.ok(!JSON.stringify(entry).includes('raw'));
});

test('SAF-INT-0873: retention FIFO with logged reason — never a silent drop', () => {
	const logger = fakeLogger();
	const logService = createSafariInteractionLog({ runId: 'run-1', config: { retentionPerRun: 3 }, logger });
	for (let i = 0; i < 5; i++) logService.record({ testCaseId: `INT-${i}`, status: 'Passed' });
	assert.equal(logService.count(), 3);
	assert.equal(logService.records()[0].testCaseId, 'INT-2'); // oldest evicted
	assert.ok(logger.events.some(e => e.name === 'interaction-log.retention-evicted'));
});

test('SAF-INT-0874: maskRecordFragment masks arbitrary fragments', () => {
	const masked = maskRecordFragment({ a: 'text', password: 'x', nested: { secret: 'y', ok: 'z' } });
	assert.equal(masked.password, '[masked]');
	assert.equal(masked.nested.secret, '[masked]');
	assert.equal(masked.nested.ok, 'z');
});

test('SAF-INT-0905: attachEvidence wires capture artifact ids onto step records (the seam is real, not null-by-construction)', () => {
	const logService = createSafariInteractionLog({ runId: 'run-1' });
	const entry = logService.record({ testCaseId: 'INT-024', status: 'Failed', interactionType: 'button' });
	assert.equal(entry.evidenceReferences, null); // honest null before evidence lands
	logService.attachEvidence(entry, [{ artifactId: 'art-9', kind: 'screenshot' }, { noId: true }]);
	assert.equal(entry.evidenceReferences.length, 1);
	assert.equal(entry.evidenceReferences[0].artifactId, 'art-9');
	assert.equal(entry.evidenceReferences[0].kind, 'screenshot');
	// No-op guards: empty/invalid references never mutate the record.
	const other = logService.record({ testCaseId: 'INT-025', status: 'Passed' });
	logService.attachEvidence(other, []);
	logService.attachEvidence(other, null);
	assert.equal(other.evidenceReferences, null);
});

test('SAF-INT-0906: failures mode never captures a before-phase image (comment/behavior agreement)', () => {
	assert.equal(shouldCapture('failures', 'before', 'Failed'), false);
	assert.equal(shouldCapture('failures', 'before', 'Passed'), false);
	assert.equal(shouldCapture('failures', 'before', 'Error'), false);
});

// ---------------------------------------------------------------- EVIDENCE

test('SAF-INT-0875: shouldCapture honors off/failures/always modes', () => {
	assert.equal(shouldCapture('off', 'before', 'Passed'), false);
	assert.equal(shouldCapture('off', 'after', 'Failed'), false);
	assert.equal(shouldCapture('failures', 'after', 'Failed'), true);
	assert.equal(shouldCapture('failures', 'after', 'Error'), true);
	assert.equal(shouldCapture('failures', 'after', 'Passed'), false);
	assert.equal(shouldCapture('failures', 'before', 'Passed'), false);
	assert.equal(shouldCapture('always', 'before', 'Passed'), true);
	assert.equal(shouldCapture('always', 'after', 'Passed'), true);
});

test('SAF-INT-0876: screenshot failure NEVER fails the step — honest evidence limitation', async () => {
	const facade = { screenshot: async () => { throw new Error('safari screenshot failed'); } };
	const evidence = createSafariInteractionEvidence({ facade, config: { screenshotMode: 'failures' } });
	const result = await evidence.capture({ step: { testCaseId: 'INT-024' }, phase: 'after', stepStatus: 'Failed', runId: 'run-1' });
	assert.equal(result.captured, false);
	assert.equal(result.failed, true);
	assert.match(result.reason, /Screenshot capture failed/);
	assert.match(result.reason, /the step outcome is unaffected/);
});

test('SAF-INT-0877: no facade → honest unavailable record, never fabricated', async () => {
	const evidence = createSafariInteractionEvidence({ facade: null, config: { screenshotMode: 'always' } });
	const result = await evidence.capture({ step: { testCaseId: 'INT-024' }, phase: 'before', stepStatus: 'Passed' });
	assert.equal(result.captured, false);
	assert.equal(result.unavailable, true);
	assert.match(result.reason, /No page facade/);
});

test('SAF-INT-0878: successful capture persists through the artifact seam (Safari identity)', async () => {
	const png = Buffer.from('x'.repeat(2000)).toString('base64'); // > 64 chars
	const saves = [];
	const artifactStore = { save: (session, artifact) => { saves.push({ session, artifact }); return { artifactId: 'art-1' }; } };
	const evidence = createSafariInteractionEvidence({
		facade: { screenshot: async () => png },
		artifactStore,
		config: { screenshotMode: 'always' },
		sessionRecord: { id: 'session-1' },
	});
	const result = await evidence.capture({ step: { testCaseId: 'INT-001' }, phase: 'before', stepStatus: 'Passed', runId: 'run-1' });
	assert.equal(result.captured, true);
	assert.equal(result.artifactId, 'art-1');
	assert.equal(saves.length, 1);
	assert.equal(saves[0].artifact.type, 'screenshot');
	assert.equal(saves[0].artifact.contentType, 'image/png');
	assert.equal(saves[0].artifact.identity.browser, 'Safari');
});

test('SAF-INT-0879: artifact persistence failure is recorded, the capture survives, the step is unaffected', async () => {
	const png = Buffer.from('y'.repeat(2000)).toString('base64');
	const evidence = createSafariInteractionEvidence({
		facade: { screenshot: async () => png },
		artifactStore: { save: () => { throw new Error('disk full'); } },
		config: { screenshotMode: 'always' },
	});
	const result = await evidence.capture({ step: { testCaseId: 'INT-001' }, phase: 'before', stepStatus: 'Passed' });
	assert.equal(result.captured, true);
	assert.equal(result.persistFailed, true);
	assert.match(result.reason, /disk full/);
});

// ---------------------------------------------------------------- ERRORS

test('SAF-INT-0880: capability report is honest — no console channel, no cross-origin frames', () => {
	assert.equal(SAFARI_ERROR_SOURCES.consoleChannel, false);
	assert.equal(SAFARI_ERROR_SOURCES.crossOriginFrames, false);
	assert.equal(SAFARI_ERROR_SOURCES.pageScript, true);
	const monitor = createSafariBrowserErrorMonitor({ facade: null });
	const caps = monitor.capabilities();
	assert.match(caps.notes.join(' '), /no console\/CDP channel/);
	assert.match(caps.notes.join(' '), /never accessed/);
});

test('SAF-INT-0881: seed + drain collect in-page errors through the facade', async () => {
	const calls = [];
	const facade = {
		addScriptTag: async ({ content }) => { calls.push(['addScriptTag', content]); },
		evaluate: async (script) => {
			calls.push(['evaluate', script]);
			if (/__qaseInteractionErrors/.test(script) && /drained/.test(script)) {
				return { value: { ok: true, errors: [{ source: 'error', message: 'TypeError: boom', at: Date.now() }] } };
			}
			return { value: 'seeded' };
		},
	};
	const monitor = createSafariBrowserErrorMonitor({ facade });
	const seedResult = await monitor.seed();
	assert.equal(seedResult.seeded, true);
	assert.equal(calls[0][0], 'addScriptTag');
	const drained = await monitor.drain();
	assert.equal(drained.available, true);
	assert.equal(drained.errors.length, 1);
	assert.equal(drained.errors[0].message, 'TypeError: boom');
});

test('SAF-INT-0882: seed failure is honest — monitoring limited to WebDriver exceptions', async () => {
	const monitor = createSafariBrowserErrorMonitor({ facade: { addScriptTag: async () => { throw new Error('inject refused'); } } });
	const result = await monitor.seed();
	assert.equal(result.seeded, false);
	assert.match(result.reason, /inject refused/);
});

// ---------------------------------------------------------------- CLASSIFY

test('SAF-INT-0883: the 15 categories × 5 severities are frozen and complete', () => {
	assert.equal(SAFARI_INTERACTION_FAILURE_CATEGORIES.length, 15);
	assert.equal(SAFARI_INTERACTION_SEVERITIES.length, 5);
	assert.ok(SAFARI_INTERACTION_FAILURE_CATEGORIES.includes('Browser Automation'));
	assert.ok(SAFARI_INTERACTION_FAILURE_CATEGORIES.includes('Interaction-Effect'));
	assert.deepEqual(SAFARI_INTERACTION_SEVERITIES, ['Critical', 'High', 'Medium', 'Low', 'Informational']);
});

test('SAF-INT-0884: automation failures are Browser Automation, NEVER an app defect', () => {
	const classification = classifyInteractionFailure({
		status: 'Error',
		automationError: 'disconnected',
		reason: 'WebDriver session lost mid-click',
	});
	assert.equal(classification.category, 'Browser Automation');
	assert.equal(classification.severity, 'Critical'); // disconnection is Critical
	assert.equal(classification.isAppDefect, false);
});

test('SAF-INT-0885: wait timeout classifies Synchronization, not an app defect', () => {
	const classification = classifyInteractionFailure({
		status: 'Failed',
		waitResult: { status: 'timeout' },
		reason: 'expected effect not observed',
	});
	assert.equal(classification.category, 'Synchronization');
	assert.equal(classification.isAppDefect, false);
});

test('SAF-INT-0886: unexpected navigation classifies Navigation (app defect, high severity)', () => {
	const classification = classifyInteractionFailure({
		status: 'Failed',
		interactionType: 'button',
		reason: 'noNavigation: expected to stay on "https://a.test/", observed "https://b.test/"',
	});
	assert.equal(classification.category, 'Navigation');
	assert.equal(classification.isAppDefect, true);
});

test('SAF-INT-0887: unclassifiable record maps to Interaction-Effect, low confidence — never dropped', () => {
	const classification = classifyInteractionFailure({ status: 'Failed', reason: 'weird' });
	assert.equal(classification.category, 'Interaction-Effect');
	assert.equal(classification.confidence, 'low');
	assert.equal(classification.isAppDefect, true);
});

test('SAF-INT-0888: Passed/Skipped/Needs Review records are never classified as failures', () => {
	assert.equal(classifyInteractionFailure({ status: 'Passed' }), null);
	assert.equal(classifyInteractionFailure({ status: 'Skipped' }), null);
	assert.equal(classifyInteractionFailure({ status: 'Needs Review' }), null);
});

test('SAF-INT-0889: summarize splits app defects vs automation failures with honest zeros', () => {
	const summary = summarizeClassifications([
		{ category: 'Navigation', severity: 'High', isAppDefect: true },
		{ category: 'Browser Automation', severity: 'Critical', isAppDefect: false },
		null,
	]);
	assert.equal(summary.appDefects, 1);
	assert.equal(summary.automationFailures, 1);
	assert.equal(summary.total, 2);
	assert.deepEqual(summary.byCategory, { Navigation: 1, 'Browser Automation': 1 });
	const empty = summarizeClassifications([]);
	assert.equal(empty.total, 0);
	assert.equal(empty.appDefects, 0);
});

// ---------------------------------------------------------------- STORAGE

function fakeRunStore() {
	const commits = [];
	return {
		commits,
		commit: async (session, type, payload) => { commits.push({ session, type, payload }); },
	};
}

test('SAF-INT-0890: local-mode save commits an interaction-run with Safari identity', async () => {
	const store = fakeRunStore();
	const storage = createSafariInteractionStorage({ runStore: store });
	const result = await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1', status: 'completed', steps: [{ testCaseId: 'INT-001' }] } });
	assert.equal(result.status, 'stored');
	assert.equal(store.commits.length, 1);
	assert.equal(store.commits[0].type, 'interaction-run');
	assert.equal(store.commits[0].payload.report.browser, 'Safari');
	assert.equal(storage.get('ir-1').interactionRunId, 'ir-1');
});

test('SAF-INT-0891: duplicate run id is idempotent — never stored twice', async () => {
	const store = fakeRunStore();
	const storage = createSafariInteractionStorage({ runStore: store });
	await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1' } });
	const second = await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1' } });
	assert.equal(second.status, 'duplicate');
	assert.equal(store.commits.length, 1);
	assert.equal(storage.stats().duplicateSaves, 1);
});

test('SAF-INT-0892: FIFO retention evicts the oldest entry with a logged reason', async () => {
	const store = fakeRunStore();
	const storage = createSafariInteractionStorage({ runStore: store, config: { retentionPerRun: 2 } });
	for (let i = 1; i <= 3; i++) {
		await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: `ir-${i}`, runId: 'run-1' } });
	}
	assert.equal(storage.list({ runId: 'run-1' }).length, 2);
	assert.equal(storage.get('ir-1'), null); // evicted
	assert.ok(storage.get('ir-3'));
	assert.equal(storage.stats().evicted, 1);
});

test('SAF-INT-0893: persistence failure is on the record — in-memory copy survives', async () => {
	const store = { commit: async () => { throw new Error('disk full'); } };
	const storage = createSafariInteractionStorage({ runStore: store });
	const result = await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1' } });
	assert.equal(result.status, 'stored-with-failure');
	assert.match(result.persistFailureReason, /disk full/);
	assert.ok(storage.get('ir-1')); // session copy survives
});

test('SAF-INT-0894: postgres mode without persistInteractionRun reports honestly (no silent local fallback)', async () => {
	const repository = {}; // no persistInteractionRun
	const storage = createSafariInteractionStorage({ repository });
	const result = await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1' } });
	assert.equal(result.status, 'stored-with-failure');
	assert.match(result.persistFailureReason, /persistInteractionRun/);
	assert.equal(storage.isPostgres, true);
});

test('SAF-INT-0895: report hash is stable for identical reports, differs on change', () => {
	const report = { interactionRunId: 'ir-1', executionId: 'e-1', status: 'completed', summary: { steps: 1 }, steps: [{ testCaseId: 'INT-001', status: 'Passed', reason: 'r', timestamp: 't' }] };
	assert.equal(interactionReportHash(report), interactionReportHash({ ...report }));
	assert.notEqual(interactionReportHash(report), interactionReportHash({ ...report, status: 'failed' }));
});

// ---------------------------------------------------------------- REPORT

test('SAF-INT-0896: aggregateRunStatus honest precedence (zero steps → blocked, all Passed → completed)', () => {
	assert.equal(aggregateRunStatus([]).status, 'blocked');
	assert.equal(aggregateRunStatus(['Passed']).status, 'completed');
	assert.equal(aggregateRunStatus(['Passed', 'Failed']).status, 'failed');
	assert.equal(aggregateRunStatus(['Passed', 'Blocked']).status, 'blocked');
	assert.equal(aggregateRunStatus(['Passed', 'Skipped']).status, 'partially-completed');
	assert.equal(aggregateRunStatus(['Error']).status, 'error');
});

test('SAF-INT-0897: report carries the no-synthetic-pass claim and honest capabilities', () => {
	const logService = createSafariInteractionLog({ runId: 'run-1' });
	logService.record({ testCaseId: 'INT-001', status: 'Passed', interactionType: 'button' });
	const reportService = createSafariInteractionReportService({ classify: classifyInteractionFailure });
	const report = reportService.buildReport({
		interactionRunId: 'ir-1',
		runId: 'run-1',
		logService,
		startedAt: new Date('2026-12-10T10:00:00Z').getTime(),
		finishedAt: new Date('2026-12-10T10:00:02Z').getTime(),
	});
	assert.equal(report.status, 'completed');
	assert.equal(report.summary.steps, 1);
	assert.equal(report.summary.byStatus.Passed, 1);
	assert.equal(report.summary.durationMs, 2000);
	assert.match(report.noSyntheticPassClaim, /dispatch ≠ success/);
	assert.match(report.capabilities.automation, /no CDP assumptions/);
	assert.match(report.capabilities.browserErrors, /never accessed/);
	assert.ok(report.summary.byCategory['Navigation'] === undefined); // no failures
});

test('SAF-INT-0898: failed run report classifies failures and splits app vs automation', () => {
	const logService = createSafariInteractionLog({ runId: 'run-1' });
	logService.record({ testCaseId: 'INT-001', status: 'Failed', interactionType: 'button', reason: 'noNavigation: expected to stay on "https://a.test/", observed "https://b.test/"' });
	logService.record({ testCaseId: 'INT-028', status: 'Error', automationError: 'disconnected', reason: 'session lost' });
	const reportService = createSafariInteractionReportService({ classify: classifyInteractionFailure });
	const report = reportService.buildReport({ interactionRunId: 'ir-1', runId: 'run-1', logService });
	assert.equal(report.status, 'failed');
	assert.equal(report.summary.appDefects, 1);
	assert.equal(report.summary.automationFailures, 1);
	assert.equal(report.summary.byCategory.Navigation, 1);
	assert.equal(report.summary.byCategory['Browser Automation'], 1);
});

// ---------------------------------------------------------------- API

function fakeApp() {
	const routes = [];
	const handlers = {};
	const app = {
		get: (path, handler) => { routes.push(path); handlers[`GET ${path}`] = handler; },
	};
	return { app, routes, handlers };
}

function fakeRes() {
	const out = { status: null, body: null, headers: {} };
	return {
		status(code) { out.status = code; return this; },
		json(body) { out.body = body; return this; },
		set(name, value) { out.headers[name] = value; return this; },
		out,
	};
}

async function runRoute(handlers, path, params = {}, query = {}, auth = { userId: 'u1', role: 'developer' }) {
	const res = fakeRes();
	await handlers[path]({ params, query, auth }, res);
	return res.out;
}

test('SAF-INT-0899: empty storage → honest not_executed body, never fabricated', async () => {
	const { handlers } = fakeApp();
	createSafariInteractionRoutes({ storage: { list: () => [] } })(appShim(handlers));
	const out = await runRoute(handlers, 'GET /api/safari/interactions');
	assert.equal(out.body.executed, false);
	assert.equal(out.body.runs.length, 0);
	assert.match(out.body.reason, /No Safari interaction runs have been stored/);
});

test('SAF-INT-0900: stored runs list with stats + no-store cache header', async () => {
	const { handlers } = fakeApp();
	const storage = createSafariInteractionStorage({ runStore: fakeRunStore() });
	await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1', status: 'completed', steps: [{ testCaseId: 'INT-001', status: 'Passed' }] } });
	createSafariInteractionRoutes({ storage })(appShim(handlers));
	const out = await runRoute(handlers, 'GET /api/safari/interactions');
	assert.equal(out.body.executed, true);
	assert.equal(out.body.count, 1);
	assert.equal(out.body.runs[0].runRecordId, 'ir-1');
	assert.equal(out.headers['Cache-Control'], 'no-store');
});

test('SAF-INT-0901: unknown run id → 404 honest, nothing fabricated', async () => {
	const { handlers } = fakeApp();
	const storage = createSafariInteractionStorage({ runStore: fakeRunStore() });
	createSafariInteractionRoutes({ storage })(appShim(handlers));
	const out = await runRoute(handlers, 'GET /api/safari/interactions/:interactionRunId', { interactionRunId: 'nope' });
	assert.equal(out.status, 404);
	assert.match(out.body.error, /Nothing is fabricated/);
});

test('SAF-INT-0902: steps endpoint paginates and filters by status', async () => {
	const { handlers } = fakeApp();
	const storage = createSafariInteractionStorage({ runStore: fakeRunStore() });
	await storage.save({ session: { id: 'run-1' }, report: { interactionRunId: 'ir-1', runId: 'run-1', steps: [
		{ testCaseId: 'INT-001', status: 'Passed' },
		{ testCaseId: 'INT-002', status: 'Failed' },
		{ testCaseId: 'INT-003', status: 'Passed' },
	] } });
	createSafariInteractionRoutes({ storage })(appShim(handlers));
	const out = await runRoute(handlers, 'GET /api/safari/interactions/:interactionRunId/steps', { interactionRunId: 'ir-1' }, { pageSize: '2' });
	assert.equal(out.body.total, 3);
	assert.equal(out.body.steps.length, 2);
	const filtered = await runRoute(handlers, 'GET /api/safari/interactions/:interactionRunId/steps', { interactionRunId: 'ir-1' }, { status: 'Failed' });
	assert.equal(filtered.body.steps.length, 1);
	assert.equal(filtered.body.steps[0].testCaseId, 'INT-002');
});

test('SAF-INT-0903: auth required + role gate on every route', async () => {
	const { handlers } = fakeApp();
	createSafariInteractionRoutes({ storage: { list: () => [] } })(appShim(handlers));
	const anon = await runRoute(handlers, 'GET /api/safari/interactions', {}, {}, { userId: null, role: null });
	assert.equal(anon.status, 401);
	const forbidden = await runRoute(handlers, 'GET /api/safari/interactions', {}, {}, { userId: 'u1', role: 'guest' });
	assert.equal(forbidden.status, 403);
	assert.equal(forbidden.body.code, 'SAFARI_FORBIDDEN');
});

test('SAF-INT-0904: missing storage → 503 honest unavailability', async () => {
	const { handlers } = fakeApp();
	createSafariInteractionRoutes({ storage: null })(appShim(handlers));
	const out = await runRoute(handlers, 'GET /api/safari/interactions');
	assert.equal(out.status, 503);
	assert.equal(out.body.code, 'SAFARI_INTERACTION_UNAVAILABLE');
});

function appShim(handlers) {
	return {
		get(path, handler) { handlers[`GET ${path}`] = handler; },
	};
}
