import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHybridRuntime } from './hybridQaRuntime.js';
import { hybridProfile } from './hybridConfig.js';
import { createHybridScenarioTool } from './hybridQaTools.js';
import { createBrowserTools } from './browserTools.js';
import { recordInferenceProgress } from './qaInferenceProgress.js';

// #19535: a meeting-link run stalled in a console-health close-loop must not
// walk into HYBRID_NO_PROGRESS with the meeting/media plan unexecuted. The
// host dispatches the missing browser_diagnostics call itself (bounded, once
// per scenario), mirroring the stalled-route intervention; and the close
// refusal names the exact remedy so the model stops retrying.
function fixture(checks = ['navigation', 'console_health', 'media']) {
	const session = { id: randomUUID(), mode: 'qa', qaExecutionMode: 'hybrid', ownerUserId: 'owner', targetUrl: 'https://meeting.fixture.test/meeting/mtg-x', selectedTests: checks, messages: [{ role: 'user', text: 'test the meeting link' }], findings: [], todos: [] };
	const record = { bridge: { authorizeHybridAction: async () => {} } };
	const runtime = createHybridRuntime({ session, record, profile: hybridProfile({ apiKey: 'fixture' }, {}), runStore: { async commit() {} } });
	const scenarioTool = runtime.wrapTool(createHybridScenarioTool(createBrowserTools(() => record.bridge).find(t => t.name === 'browser_qa_check')));
	return { session, runtime, ledger: runtime.ledger, state: session.hybrid, scenarioTool };
}

test('stalled running console-health scenario gets a host browser_diagnostics dispatch instead of a no-progress pause', async () => {
	const f = fixture();
	const consoleScenario = f.state.scenarios.find(s => s.category === 'console_health');
	await f.ledger.start(consoleScenario.id);
	f.state.currentScenarioId = consoleScenario.id;
	// Simulate the close-loop: repeated inference turns with no fresh keys.
	recordInferenceProgress(f.state); recordInferenceProgress(f.state); recordInferenceProgress(f.state); recordInferenceProgress(f.state);
	assert.equal(f.state.inferenceProgress.stagnantTurns, 3, 'fixture reaches the stagnation threshold naturally');
	const service = { async chat() { throw new Error('The host must schedule the diagnostics call, not spend another model turn.'); } };
	f.runtime.wrapChat(service);
	const parts = [];
	for await (const part of await service.chat([], { tools: f.runtime.tools })) parts.push(part);
	assert.equal(parts[0].call.toolName, 'browser_diagnostics', 'host dispatches the exact missing tool');
	assert.deepEqual(parts[0].call.input, {});
	const dispatch = f.state.scheduler.hostDispatches.at(-1);
	assert.equal(dispatch.reason, 'stalled_console_diagnostics');
	assert.equal(dispatch.scenarioId, consoleScenario.id);
	assert.equal(f.state.scheduler.hostDispatches.filter(d => d.reason === 'stalled_console_diagnostics').length, 1, 'bounded to one dispatch per run segment');
	assert.equal(f.state.telemetry.reasoner.calls, 0, 'no model budget spent on the rescue');
});

test('below the stagnation threshold no dispatch is recorded and the pause cannot fire', async () => {
	const f = fixture();
	const consoleScenario = f.state.scenarios.find(s => s.category === 'console_health');
	await f.ledger.start(consoleScenario.id);
	f.state.currentScenarioId = consoleScenario.id;
	recordInferenceProgress(f.state);
	const below = recordInferenceProgress(f.state);
	assert.equal(below.stagnantTurns, 1, 'below threshold (needs >=3)');
	assert.equal(below.stalled, false, 'below threshold: the pause cannot fire');
	assert.equal((f.state.scheduler.hostDispatches || []).some(d => d.reason === 'stalled_console_diagnostics'), false);
});

test('the dispatch is bounded to once per scenario: with the dispatch spent, stagnation reaches the honest pause', async () => {
	const f = fixture();
	const consoleScenario = f.state.scenarios.find(s => s.category === 'console_health');
	await f.ledger.start(consoleScenario.id);
	f.state.currentScenarioId = consoleScenario.id;
	f.state.scheduler.hostDispatches = [{ callId: 'prior', reason: 'stalled_console_diagnostics', scenarioId: consoleScenario.id, at: Date.now() }];
	let stalledResult; for (let i = 0; i < 9; i++) stalledResult = recordInferenceProgress(f.state);
	assert.equal(stalledResult.stalled, true, 'stagnation threshold reached (8 stagnant turns)');
	assert.equal(f.state.scheduler.hostDispatches.filter(d => d.reason === 'stalled_console_diagnostics').length, 1, 'pre-existing dispatch remains the only one — the host does not loop');
});

test('non-console-health running scenarios never get the diagnostics dispatch', async () => {
	const f = fixture(['navigation', 'console_health', 'media']);
	const media = f.state.scenarios.find(s => s.category === 'media');
	await f.ledger.start(media.id);
	f.state.currentScenarioId = media.id;
	let stagnant; for (let i = 0; i < 9; i++) stagnant = recordInferenceProgress(f.state);
	assert.equal(stagnant.stalled, true, 'stagnation threshold reached');
	const service = { async chat() { throw new Error('unreached'); } };
	f.runtime.wrapChat(service);
	await assert.rejects(
		() => service.chat([], { tools: f.runtime.tools }),
		{ code: 'HYBRID_NO_PROGRESS' },
		'a stalled media scenario (not console-health) still hits the honest pause — no misdirected diagnostics dispatch'
	);
	assert.equal((f.state.scheduler.hostDispatches || []).some(d => d.reason === 'stalled_console_diagnostics'), false);
});

test('console-health close refusal names the exact remedy (no opaque category error)', async () => {
	const f = fixture(['navigation', 'console_health', 'media', 'accessibility']);
	const consoleScenario = f.state.scenarios.find(s => s.category === 'console_health');
	await f.ledger.start(consoleScenario.id);
	f.state.currentScenarioId = consoleScenario.id;
	await assert.rejects(
		() => f.scenarioTool.run({ scenario_id: consoleScenario.id, action: 'accessibility' }),
		/browser_diagnostics \+ qa_assert_diagnostics/,
		'refusal names the exact console-health remedy'
	);
});
