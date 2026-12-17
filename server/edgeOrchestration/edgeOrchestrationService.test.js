/**
 * Edge orchestration service facade tests (PROMPT A · O5, ticket #24974).
 * End-to-end over a MOCK O3 controller (real session browser launch is
 * covered by the controller suite + real-Edge E2E in O9): start → state →
 * report → cancel → duplicate guard → rerun/retry semantics → SSE bus
 * publishing → persistence through a fake repository.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeOrchestrationService } from './edgeOrchestrationService.js';

function makeController({ runResult, failCreate = false } = {}) {
	const created = [];
	const cancels = [];
	const state = { state: 'Created', moduleResults: {} };
	return {
		created,
		cancels,
		state, // exposed (same reference getState reads) so overrides can mutate it
		async create(request) {
			if (failCreate) return null;
			const id = `ctrl-${created.length + 1}`;
			created.push({ id, request });
			return id;
		},
		async run(id) {
			state.state = 'Running Modules';
			state.moduleResults = {};
			return runResult ?? {
				executionId: id,
				finalState: 'Completed',
				moduleResults: [
					{ moduleId: 'EDGE-01', status: 'Passed' },
					{ moduleId: 'EDGE-02', status: 'Passed' },
					{ moduleId: 'EDGE-10', status: 'Blocked', summary: 'dep failed' },
				],
				overall: 'Completed',
			};
		},
		getState(id) { return state; },
		cancel(id) { cancels.push(id); },
		__setState(next) { state.state = next; },
	};
}

function makeBus() {
	const events = [];
	return { events, emit: (sessionId, event) => { events.push({ sessionId, event }); } };
}

function makeRepo() {
	const rows = new Map();
	const events = [];
	return {
		rows, events,
		create: async e => { if (rows.has(e.executionId)) return { created: false }; rows.set(e.executionId, { ...e, module_states: {}, overall_state: 'created' }); return { created: true }; },
		// Mirrors the real repository's update(): patch keys map to row
		// fields; unmapped keys are ignored (withClient query binds only
		// known columns). report_available is the durable column.
		update: async (id, patch) => {
			const r = rows.get(id); if (!r) return { updated: false };
			if (patch.overallState !== undefined) r.overall_state = patch.overallState;
			if (patch.moduleStates !== undefined) r.module_states = patch.moduleStates;
			if (patch.reportAvailable !== undefined) r.report_available = patch.reportAvailable === true;
			if (patch.endedAt !== undefined) r.ended_at = patch.endedAt;
			if (patch.durationMs !== undefined) r.duration_ms = patch.durationMs;
			return { updated: true };
		},
		read: async id => rows.get(id) ?? null,
		listForRun: async () => [],
		listRecent: async () => [],
		appendEvent: async e => { events.push(e); return { id: events.length }; },
		readEvents: async () => [],
	};
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('EDGE-SVC-001 start → drive → terminal state with module results, report, persistence row', async () => {
	const controller = makeController();
	const bus = makeBus();
	const repo = makeRepo();
	const service = createEdgeOrchestrationService({ executionController: controller, repository: repo, eventsBus: bus, registryEnv: {} });
	const result = await service.start({ runId: 'run-1', targetUrl: 'https://x.io', requestedBy: 'qa@x.io' });
	assert.equal(result.status, 202);
	assert.ok(result.executionId.startsWith('edge-orch-'));
	// The controller was driven asynchronously — wait for completion.
	await sleep(80);
	const state = await service.getState(result.executionId);
	assert.ok(state);
	assert.ok(['Completed', 'Partially Completed'].includes(state.overallState), `terminal (${state.overallState})`);
	assert.equal(state.moduleStates['EDGE-01'].status, 'Passed');
	assert.equal(state.moduleStates['EDGE-10'].status, 'Blocked');
	assert.equal(state.progress.completedModules, 3);
	assert.equal(controller.created.length, 1, 'ONE controller execution');
	// Report: O8 consolidated 22-section form (raw controller report rides
	// `controllerReport` — the consolidated form is the route surface).
	const report = await service.getReport(result.executionId);
	assert.equal(report.reportType, 'edge-orchestration-consolidated');
	assert.equal(report.sectionCount, 22);
	assert.equal(report.overallStatus, 'Partially Completed'); // EDGE-10 Blocked
	const raw = report.controllerReport ?? null;
	if (raw) assert.equal(raw.finalState, 'Completed');
	// Persistence: row exists, report_available true.
	const row = repo.rows.get(result.executionId);
	assert.ok(row);
	assert.equal(row.report_available, true);
	// Bus: created + finished events keyed by runId.
	const types = bus.events.map(e => e.event.type);
	assert.ok(types.includes('edge-orchestration-created'));
	assert.ok(types.includes('edge-orchestration-finished'));
	// O8 (#24977): markdown download form available for the same execution.
	const md = service.getReportMarkdown(result.executionId);
	assert.match(md, /# Edge Orchestration Report/);
	assert.match(md, /22\. Final Execution Summary/);
});

test('EDGE-SVC-002 duplicate: active orchestration for the same run → 409 with active id', async () => {
	const controller = makeController();
	// Long-running module so the first execution stays active.
	let release;
	const gate = new Promise(r => { release = r; });
	const svc = makeController({ runResult: null });
	svc.state = { state: 'Running Modules', moduleResults: {} };
	svc.run = async () => { await gate; return { finalState: 'Completed', moduleResults: [] }; };
	const service = createEdgeOrchestrationService({ executionController: svc, registryEnv: {} });
	const first = await service.start({ runId: 'dup-run', targetUrl: 'https://x.io' });
	assert.equal(first.status, 202);
	const second = await service.start({ runId: 'dup-run', targetUrl: 'https://x.io' });
	assert.equal(second.status, 409);
	assert.equal(second.activeExecutionId, first.executionId);
	release();
	await sleep(10);
});

test('EDGE-SVC-003 cancel: real controller cancel, Cancelled state, terminal no-op after', async () => {
	let release;
	const gate = new Promise(r => { release = r; });
	const controller = makeController();
	controller.run = async () => { await gate; return { finalState: 'Cancelled', moduleResults: [] }; };
	const service = createEdgeOrchestrationService({ executionController: controller, registryEnv: {} });
	const started = await service.start({ runId: 'run-cancel', targetUrl: 'https://x.io' });
	assert.equal(started.status, 202);
	const cancelled = await service.cancel(started.executionId, { actor: 'qa@x.io' });
	assert.equal(cancelled.status, 202);
	assert.equal(cancelled.state, 'Cancelled');
	assert.equal(controller.cancels.length, 1, 'controller cancel invoked');
	await sleep(20);
	// Cancel again after terminal — no-op with note.
	const again = await service.cancel(started.executionId, {});
	assert.equal(again.status, 200);
	assert.equal(again.noop, true);
	release();
});

test('EDGE-SVC-004 rerun refused while running; failed-only rerun after terminal; passed module refused', async () => {
	const controller = makeController();
	controller.run = async () => {
		controller.state.state = 'Running Modules';
		await sleep(30);
		return {
			finalState: 'Completed',
			moduleResults: [
				{ moduleId: 'EDGE-01', status: 'Passed' },
				{ moduleId: 'EDGE-02', status: 'Failed', summary: 'DOM unreadable' },
			],
		};
	};
	const service = createEdgeOrchestrationService({ executionController: controller, registryEnv: {} });
	const started = await service.start({ runId: 'run-rerun', targetUrl: 'https://x.io' });
	// While running: 409.
	const whileRunning = await service.rerunModule(started.executionId, 'EDGE-02', { actor: 'qa@x.io' });
	assert.equal(whileRunning.status, 409);
	await sleep(80);
	// Passed module: 409.
	const passed = await service.rerunModule(started.executionId, 'EDGE-01', { actor: 'qa@x.io' });
	assert.equal(passed.status, 409);
	assert.match(passed.error, /already passed/);
	// Failed module: 202 — a NEW selective execution with auto-included deps.
	const rerun = await service.rerunModule(started.executionId, 'EDGE-02', { actor: 'qa@x.io' });
	assert.equal(rerun.status, 202);
	assert.ok(rerun.executionId !== started.executionId, 'rerun is a new execution');
	// The spawned rerun is ACTIVE for this run — a concurrent retryFailed
	// (or another rerun) must hit the one-active-per-run guard 409.
	const concurrent = await service.rerunModule(started.executionId, 'EDGE-02', { actor: 'qa@x.io' });
	assert.equal(concurrent.status, 409);
	assert.match(concurrent.error, /already active/);
	await sleep(80);
	// After the rerun finishes, retryFailed on the ORIGINAL execution lists
	// only its failed module.
	const retry = await service.retryFailed(started.executionId, { actor: 'qa@x.io' });
	assert.equal(retry.status, 202);
	assert.deepEqual(retry.modules, ['EDGE-02']);
	await sleep(80);
});

test('EDGE-SVC-005 getState for a durable-only id (after restart): last durable state + honest note', async () => {
	const repo = makeRepo();
	await repo.create({ executionId: 'edge-orch-old', runId: 'run-old', overallState: 'running-modules' });
	const service = createEdgeOrchestrationService({ executionController: makeController(), repository: repo, registryEnv: {} });
	const state = await service.getState('edge-orch-old');
	assert.ok(state);
	assert.equal(state.live, false);
	assert.match(state.note, /not recoverable/);
	const missing = await service.getState('edge-orch-none');
	assert.equal(missing, null);
});

test('EDGE-SVC-006 controller create rejected (duplicate at controller level) → honest Failed state', async () => {
	const controller = makeController({ failCreate: true });
	const bus = makeBus();
	const service = createEdgeOrchestrationService({ executionController: controller, registryEnv: {}, eventsBus: bus });
	const started = await service.start({ runId: 'run-rejected', targetUrl: 'https://x.io' });
	assert.equal(started.status, 202);
	await sleep(30);
	const state = await service.getState(started.executionId);
	assert.equal(state.overallState, 'Failed');
	assert.ok(bus.events.some(e => e.event.overallState === 'Failed'));
});

test('EDGE-SVC-007 start validation: missing runId/targetUrl; invalid mode; unknown module', async () => {
	const service = createEdgeOrchestrationService({ executionController: makeController(), registryEnv: {} });
	assert.equal((await service.start({ targetUrl: 'https://x.io' })).status, 400);
	assert.equal((await service.start({ runId: 'r' })).status, 400);
	assert.equal((await service.start({ runId: 'r', targetUrl: 'https://x.io', mode: 'turbo' })).status, 400);
	assert.equal((await service.start({ runId: 'r', targetUrl: 'https://x.io', modules: ['EDGE-99'] })).status, 400);
});

test('EDGE-SVC-008 fatal controller run error (engine unavailable) → Failed, error surfaced', async () => {
	const controller = makeController();
	controller.run = async () => {
		throw Object.assign(new Error('The branded Microsoft Edge browser is not available.'), { code: 'ENGINE_UNAVAILABLE' });
	};
	const service = createEdgeOrchestrationService({ executionController: controller, registryEnv: {} });
	const started = await service.start({ runId: 'run-engine', targetUrl: 'https://x.io' });
	await sleep(30);
	const state = await service.getState(started.executionId);
	assert.equal(state.overallState, 'Failed');
});

test('EDGE-SVC-009 P13-3 channel pin: browserChannel threads to the controller sessionConfig (spec step 4)', async () => {
	const controller = makeController();
	const service = createEdgeOrchestrationService({ executionController: controller, registryEnv: {} });
	// With a channel pin: controller.create receives sessionConfig.channel.
	await service.start({ runId: 'run-chan', targetUrl: 'https://x.io', browserChannel: 'msedge-beta' });
	await sleep(10);
	assert.equal(controller.created.length, 1);
	assert.deepEqual(controller.created[0].request.sessionConfig, { channel: 'msedge-beta' });
	// Without a pin: sessionConfig is the empty object (no channel key) —
	// env default 'msedge' applies downstream, never a fabricated pin.
	const controller2 = makeController();
	const service2 = createEdgeOrchestrationService({ executionController: controller2, registryEnv: {} });
	await service2.start({ runId: 'run-nochan', targetUrl: 'https://x.io' });
	await sleep(10);
	assert.deepEqual(controller2.created[0].request.sessionConfig, {});
});
