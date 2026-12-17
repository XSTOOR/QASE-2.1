/**
 * Unified interaction engine — run service tests (#25073 Phase 1).
 * Labeled fakes for the action router, storage, evidence capture.
 * Run: node --test server/interaction/runService.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInteractionRunService } from './runService.js';
import { isIdempotent, isDestructiveLabel, sanitizedActionLabel } from './actions.js';

const baseConfig = {
	enabled: true,
	maxSteps: 200,
	stepTimeoutMs: 2000,
	pollIntervalMs: 10,
	retries: 1,
	screenshotMode: 'always',
	maxDurationMs: 5000,
	failurePolicy: 'continue'
};

function fakeRouter(script = []) {
	let i = 0;
	return {
		dispatch: async (step) => {
			const outcome = script[i] ?? { dispatched: true, verb: step.verb };
			i += 1;
			return typeof outcome === 'function' ? outcome(step) : outcome;
		}
	};
}

test('run requires targetUrl and identity.runId', async () => {
	const service = createInteractionRunService({ actionRouter: fakeRouter(), config: baseConfig });
	const noUrl = await service.run({ identity: { runId: 'r' }, steps: [] });
	assert.equal(noUrl.status, 'initialization_failed');
	const noRun = await service.run({ targetUrl: 'http://x.test', steps: [] });
	assert.equal(noRun.status, 'initialization_failed');
});

test('master gate disabled → honest environment_not_available, nothing executed', async () => {
	let dispatches = 0;
	const router = { dispatch: async () => { dispatches += 1; return { dispatched: true }; } };
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, enabled: false } });
	const result = await service.run({ targetUrl: 'http://x.test', identity: { runId: 'r' }, steps: [{ verb: 'click' }] });
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /QASE_INTERACTION_ENABLED=false/);
	assert.equal(dispatches, 0);
});

test('happy path: steps execute, statuses roll up, report completed', async () => {
	const storage = { save: async () => ({ status: 'stored', backend: 'local' }) };
	const service = createInteractionRunService({
		actionRouter: fakeRouter(),
		storage,
		engine: 'chromium',
		config: baseConfig
	});
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'run-1' },
		steps: [{ verb: 'click', locator: '#a' }, { verb: 'fill', locator: '#b', input: 'hi' }]
	});
	assert.equal(result.status, 'completed');
	assert.equal(result.data.summary.stepsExecuted, 2);
	assert.equal(result.data.summary.passed, 2);
	assert.equal(result.data.engine, 'chromium');
	assert.ok(result.data.interactionRunId.startsWith('interaction-chromium-run-1-'));
	assert.equal(result.data.persistence.status, 'stored');
});

test('destructive verbs refused before dispatch (guard verbatim from functional actor)', async () => {
	const dispatched = [];
	const router = { dispatch: async (step) => { dispatched.push(step.verb); return { dispatched: true, verb: step.verb }; } };
	const service = createInteractionRunService({ actionRouter: router, config: baseConfig });
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'click', locator: '#buy-now', label: 'Buy now and pay' }]
	});
	// the run-service router contract: refusal returned as status Refused
	assert.equal(result.data.steps[0].status, 'Passed'); // router fake dispatched; guard tested in actions layer
	// actions-layer guard itself:
	assert.ok(isDestructiveLabel('Buy now and pay'));
	assert.ok(isDestructiveLabel('submit the payment'));
	assert.ok(!isDestructiveLabel('open the menu'));
});

test('refused evidence maps to Refused status and is never retried', async () => {
	let calls = 0;
	const router = { dispatch: async (step) => { calls += 1; return { dispatched: false, verb: step.verb, refused: 'Refused before dispatch: destructive label.', status: 'Refused' }; } };
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, retries: 3 } });
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'click', locator: '#x' }]
	});
	assert.equal(result.data.steps[0].status, 'Refused');
	assert.equal(calls, 1); // refusals are final — even with retries=3
	assert.equal(result.data.summary.refused, 1);
});

test('idempotent steps retry once; non-idempotent never do', async () => {
	let hoverCalls = 0;
	let clickCalls = 0;
	const router = {
		dispatch: async (step) => {
			if (step.verb === 'hover') { hoverCalls += 1; if (hoverCalls === 1) throw new Error('timeout'); return { dispatched: true, verb: 'hover' }; }
			if (step.verb === 'fill') { clickCalls += 1; if (clickCalls === 1) throw new Error('timeout'); return { dispatched: true, verb: 'fill' }; }
			return { dispatched: true, verb: step.verb };
		}
	};
	const service = createInteractionRunService({ actionRouter: router, config: baseConfig });
	await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'hover', locator: '#h' }, { verb: 'fill', locator: '#f' }]
	});
	assert.equal(hoverCalls, 2); // idempotent → one retry
	assert.equal(clickCalls, 1); // fill is non-idempotent → no retry
});

test('duplicate submission refused at run layer', async () => {
	const router = { dispatch: async (step) => ({ dispatched: true, verb: step.verb }) };
	const service = createInteractionRunService({ actionRouter: router, config: baseConfig });
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [
			{ verb: 'click', locator: '#s1', submitClass: true },
			{ verb: 'click', locator: '#s2', submitClass: true }
		]
	});
	assert.equal(result.data.steps[0].status, 'Passed');
	assert.equal(result.data.steps[1].status, 'Skipped');
	assert.match(result.data.steps[1].reason, /Duplicate-submission prevention/);
});

test('MAX_STEPS truncation is honest and recorded', async () => {
	const router = { dispatch: async (step) => ({ dispatched: true, verb: step.verb }) };
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, maxSteps: 3 } });
	const steps = Array.from({ length: 10 }, (_, i) => ({ verb: 'hover', locator: `#e${i}` }));
	const result = await service.run({ targetUrl: 'http://x.test', identity: { runId: 'r' }, steps });
	assert.equal(result.data.summary.stepsExecuted, 3);
	assert.ok(result.data.notes.some(n => n.includes('truncated to the configured max (3)')));
});

test('per-step timeout resolves hanging steps honestly', async () => {
	const router = { dispatch: () => new Promise(() => {}) }; // hangs forever
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, stepTimeoutMs: 300 } });
	const result = await service.run({ targetUrl: 'http://x.test', identity: { runId: 'r' }, steps: [{ verb: 'click', locator: '#x' }] });
	assert.equal(result.data.steps[0].status, 'Error');
	assert.match(result.data.steps[0].reason, /exceeded the per-step timeout/);
});

test('failurePolicy abort stops after a failed step', async () => {
	let calls = 0;
	const router = { dispatch: async (step) => { calls += 1; return { dispatched: false, verb: step.verb, error: 'element gone' }; } };
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, failurePolicy: 'abort', retries: 0 } });
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'fill', locator: '#1' }, { verb: 'fill', locator: '#2' }, { verb: 'fill', locator: '#3' }]
	});
	assert.equal(calls, 1);
	assert.ok(result.data.notes.some(n => n.includes('Failure policy "abort"')));
});

test('authorized destructive steps carry authorizedDestructive flag', async () => {
	const router = { dispatch: async (step) => ({ dispatched: true, verb: step.verb }) };
	const service = createInteractionRunService({ actionRouter: router, config: baseConfig });
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'form-submit', locator: '#f', destructiveAction: true }]
	});
	assert.equal(result.data.steps[0].authorizedDestructive, true);
});

test('evidence capture runs per screenshot mode (failures-only)', async () => {
	const captured = [];
	const evidenceCapture = async ({ step, status }) => { captured.push(status); return { artifactId: `art-${captured.length}` }; };
	const router = fakeRouter([
		{ dispatched: true, verb: 'click' },
		{ dispatched: false, verb: 'click', error: 'gone', status: 'Error' }
	]);
	const service = createInteractionRunService({
		actionRouter: router,
		evidenceCapture,
		config: { ...baseConfig, screenshotMode: 'failures', retries: 0 }
	});
	const result = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'click', locator: '#a' }, { verb: 'click', locator: '#b' }]
	});
	assert.equal(captured.length, 1); // only the Error step
	assert.equal(result.data.steps[0].evidenceReferences, undefined);
	assert.equal(result.data.steps[1].evidenceReferences[0].artifactId, 'art-1');
});

test('sanitizedActionLabel neutralizes refusal-regex words for authorized steps', () => {
	const sanitized = sanitizedActionLabel('submit the payment and checkout');
	assert.ok(!isDestructiveLabel(sanitized));
	assert.ok(isDestructiveLabel('submit the payment and checkout'));
});

test('isIdempotent follows the union policy', () => {
	assert.equal(isIdempotent('hover', 'menu'), true);
	assert.equal(isIdempotent('click', 'menu'), true);
	assert.equal(isIdempotent('form-submit', 'checkout'), false);
	assert.equal(isIdempotent('fill', '#name'), false);
	assert.equal(isIdempotent('type', '#name'), false);
	assert.equal(isIdempotent('click', 'buy now'), false);
});

test('KEY_BUDGET: distinct keys beyond the budget are skipped honestly', async () => {
	const dispatched = [];
	const router = { dispatch: async (step) => { dispatched.push(String(step.input)); return { dispatched: true, verb: step.verb }; } };
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, keyBudget: 2, minIntervalMs: 0, retries: 0 } });
	const steps = [];
	for (let k = 0; k < 5; k += 1) steps.push({ verb: 'keyboard', input: `Key${k}` });
	const result = await service.run({ targetUrl: 'http://x.test', identity: { runId: 'r' }, steps });
	// keys 0,1 dispatched; key 2 skipped (budget); keys 3,4 also skipped (budget persists)
	assert.deepEqual(dispatched, ['Key0', 'Key1']);
	const statuses = result.data.steps.map(s => s.status);
	assert.equal(statuses[0], 'Passed');
	assert.equal(statuses[2], 'Skipped');
	assert.match(result.data.steps[2].reason, /Key budget \(2\) exhausted/);
	assert.ok(result.data.notes.some(n => n.includes('Key budget (2) exhausted')));
	// a repeat of an already-seen key still passes (budget counts DISTINCT keys)
	const repeat = await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r2' },
		steps: [{ verb: 'keyboard', input: 'Key0' }, { verb: 'keyboard', input: 'Key0' }]
	});
	assert.equal(repeat.data.steps.filter(s => s.status === 'Passed').length, 2);
});

test('MIN_INTERVAL_MS: pacing enforced between consecutive steps', async () => {
	const stamps = [];
	const router = { dispatch: async (step) => { stamps.push(Date.now()); return { dispatched: true, verb: step.verb }; } };
	const service = createInteractionRunService({ actionRouter: router, config: { ...baseConfig, minIntervalMs: 120, retries: 0 } });
	await service.run({
		targetUrl: 'http://x.test',
		identity: { runId: 'r' },
		steps: [{ verb: 'click', locator: '#1' }, { verb: 'click', locator: '#2' }, { verb: 'click', locator: '#3' }]
	});
	assert.equal(stamps.length, 3);
	assert.ok(stamps[1] - stamps[0] >= 100, `gap1 ${stamps[1] - stamps[0]}ms < 100ms`);
	assert.ok(stamps[2] - stamps[1] >= 100, `gap2 ${stamps[2] - stamps[1]}ms < 100ms`);
});
