import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	createEdgeExecutionStateStore, createModuleRecord,
	OVERALL_STATES, dbStateOf,
} from './edgeExecutionState.js';

const MODULES = ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-10'];

function makeStore(overrides = {}) {
	const events = [];
	const bus = { publish: (runId, type, payload) => { events.push({ runId, type, payload }); } };
	const store = createEdgeExecutionStateStore({
		executionId: 'edge-orch-1',
		runId: 'run-1',
		moduleIds: MODULES,
		totalModules: MODULES.length,
		eventsBus: bus,
		repository: null,
		...overrides,
	});
	return { store, events, bus };
}

test('EDGE-STATE-001 13-state vocabulary, distinct, with legal transitions', () => {
	assert.equal(OVERALL_STATES.length, 13);
	assert.deepEqual([...OVERALL_STATES].slice(0, 9), [
		'Created', 'Validating', 'Planning Execution', 'Initializing Browser', 'Running Modules',
		'Processing Findings', 'Collecting Evidence', 'Consolidating Results', 'Generating Report',
	]);
	assert.deepEqual([...OVERALL_STATES].slice(9), ['Completed', 'Partially Completed', 'Failed', 'Cancelled']);
	assert.equal(new Set(OVERALL_STATES).size, 13, 'distinct');
});

test('EDGE-STATE-002 happy-path walk reaches Completed', async () => {
	const { store } = makeStore();
	await store.initialize();
	for (const s of ['Validating', 'Planning Execution', 'Initializing Browser', 'Running Modules', 'Consolidating Results', 'Generating Report', 'Completed']) {
		await store.transitionTo(s);
	}
	const snap = store.snapshot();
	assert.equal(snap.overallState, 'Completed');
	assert.ok(snap.isTerminal);
});

test('EDGE-STATE-003 illegal transitions throw with the legal set named', async () => {
	const { store } = makeStore();
	await store.initialize();
	await assert.rejects(() => store.transitionTo('Running Modules'), /illegal transition Created → Running Modules/);
});

test('EDGE-STATE-004 terminal states are absorbing — later terminal returns false, non-terminal throws', async () => {
	const { store } = makeStore();
	await store.initialize();
	await store.transitionTo('Validating');
	await store.transitionTo('Failed', 'engine unavailable');
	assert.equal(await store.transitionTo('Completed'), false, 'later terminal ignored');
	assert.equal(store.snapshot().overallState, 'Failed');
	await assert.rejects(() => store.transitionTo('Validating'), /absorbing/);
});

test('EDGE-STATE-005 db state mapping is total and lowercase', () => {
	assert.equal(dbStateOf('Partially Completed'), 'partially-completed');
	assert.equal(dbStateOf('Running Modules'), 'running-modules');
	assert.throws(() => dbStateOf('Merged'), /unknown overall state/);
});

test('EDGE-STATE-006 module events track §9.2 fields; statuses validated', async () => {
	const { store } = makeStore();
	await store.initialize();
	await store.moduleEvent('EDGE-01', { type: 'started', operation: 'connecting' });
	let m = store.snapshot().modules['EDGE-01'];
	assert.equal(m.status, 'Interrupted');
	assert.equal(m.attempts, 1);
	assert.ok(m.startedAt);
	assert.equal(m.currentOperation, 'connecting');
	await store.moduleEvent('EDGE-01', { type: 'finished', status: 'Passed', summary: 'connected', findingsCount: 0, evidenceCount: 2 });
	m = store.snapshot().modules['EDGE-01'];
	assert.equal(m.status, 'Passed');
	assert.ok(m.durationMs >= 0);
	assert.equal(m.evidenceCount, 2);
	assert.equal(m.completionSummary, 'connected');
	assert.equal(m.currentOperation, null);
	await assert.rejects(() => store.moduleEvent('EDGE-01', { type: 'finished', status: 'Bogus' }), /unknown module result status/);
	await assert.rejects(() => store.moduleEvent('EDGE-99', { type: 'started' }), /not part of this execution/);
});

test('EDGE-STATE-007 progress is measurable counts — never a percentage', async () => {
	const { store } = makeStore();
	await store.initialize();
	await store.moduleEvent('EDGE-01', { type: 'finished', status: 'Passed' });
	await store.moduleEvent('EDGE-02', { type: 'finished', status: 'Blocked' });
	await store.moduleEvent('EDGE-03', { type: 'finished', status: 'Failed' });
	const p = store.snapshot().progress;
	assert.equal(p.completedModules, 3);
	assert.equal(p.totalModules, 4);
	assert.equal('percent' in p, false, 'no invented percentage');
	assert.equal('percentage' in p, false);
});

test('EDGE-STATE-008 events bus publishes state + module events keyed by runId', async () => {
	const { store, events } = makeStore();
	await store.initialize();
	await store.transitionTo('Validating');
	await store.moduleEvent('EDGE-01', { type: 'finished', status: 'Passed' });
	const types = events.map(e => e.type);
	assert.ok(types.includes('edge-orchestration-created'));
	assert.ok(types.includes('edge-orchestration-state'));
	assert.ok(events.some(e => e.type === 'edge-orchestration-module' && e.payload.moduleId === 'EDGE-01'));
	assert.ok(events.every(e => e.runId === 'run-1'));
});

test('EDGE-STATE-009 persistence: repository.create + update + appendEvent invoked; failures never break the run', async () => {
	const calls = { create: 0, update: 0, event: 0 };
	const repository = {
		create: async () => { calls.create += 1; return { created: true }; },
		update: async () => { calls.update += 1; return { updated: true }; },
		appendEvent: async () => { calls.event += 1; if (calls.event === 1) throw new Error('db hiccup'); return { id: 1 }; },
	};
	const { store } = makeStore({ repository });
	await store.initialize();
	await store.transitionTo('Validating');
	await store.moduleEvent('EDGE-01', { type: 'finished', status: 'Passed' });
	assert.equal(calls.create, 1);
	assert.ok(calls.update >= 2);
	assert.ok(calls.event >= 2, 'event failure swallowed, later events still persist');
	assert.equal(store.snapshot().persistence, 'postgres');
});

test('EDGE-STATE-010 local mode (no repository): honest persistence unavailable surface', async () => {
	const { store } = makeStore();
	await store.initialize();
	assert.equal(store.snapshot().persistence, 'unavailable');
	assert.match(store.surfacePersistenceUnavailable(), /unavailable/);
});

test('EDGE-STATE-011 markInterrupted records the note for restart recovery views', () => {
	const { store } = makeStore();
	store.markInterrupted('container replaced mid-execution');
	assert.match(store.snapshot().interruptedNote, /container replaced/);
});
