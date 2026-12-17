/**
 * Edge Orchestration view tests (PROMPT A · O7, ticket #24976).
 *
 * Pure-compute models (dependency auto-include, group presets, control
 * gating matrix, dashboard model, no-percentage-invention) plus fake-DOM
 * view wiring: real route calls only, honest empty/error states,
 * textContent-only rendering, read-only-role behavior.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createEdgeOrchestrationView,
	withDependencies,
	selectionWarnings,
	controlState,
	dashboardModel,
} from './edgeOrchestrationView.js';

// ── Registry fixture (the real route shape) ────────────────────────────

function registryFixture() {
	const rows = [
		{ id: 'EDGE-01', name: 'Browser Connection', readiness: 'Ready for Integration', enabled: true, gateName: 'QASE_EDGE_ENABLED', disabledReason: null, requiredDependencies: [], optionalDependencies: [], pageChanging: false, timeoutMs: 20000, maxRetries: 0 },
		{ id: 'EDGE-02', name: 'DOM Inspection', readiness: 'Ready for Integration', enabled: true, gateName: 'QASE_EDGE_ENABLED', disabledReason: null, requiredDependencies: ['EDGE-01'], optionalDependencies: [], pageChanging: false, timeoutMs: 30000, maxRetries: 2 },
		{ id: 'EDGE-03', name: 'Shadow DOM', readiness: 'Ready for Integration', enabled: true, gateName: 'QASE_EDGE_ENABLED', disabledReason: null, requiredDependencies: ['EDGE-01', 'EDGE-02'], optionalDependencies: [], pageChanging: false, timeoutMs: 20000, maxRetries: 2 },
		{ id: 'EDGE-06', name: 'Accessibility Analysis', readiness: 'Ready for Integration', enabled: true, gateName: 'QASE_EDGE_ENABLED', disabledReason: null, requiredDependencies: ['EDGE-01', 'EDGE-02'], optionalDependencies: [], pageChanging: false, timeoutMs: 30000, maxRetries: 2 },
		{ id: 'EDGE-07', name: 'Interaction Testing', readiness: 'Partially Implemented', enabled: true, gateName: 'QASE_EDGE_INTERACTION_ENABLED', disabledReason: null, requiredDependencies: ['EDGE-01', 'EDGE-02'], optionalDependencies: [], pageChanging: true, timeoutMs: 60000, maxRetries: 0 },
		{ id: 'EDGE-10', name: 'AI Test Generation', readiness: 'Integration Validated', enabled: false, gateName: 'QASE_AI_TEST_GENERATION', disabledReason: 'QASE_AI_TEST_GENERATION is not set to true — module disabled by configuration', requiredDependencies: ['EDGE-02'], optionalDependencies: ['EDGE-03', 'EDGE-06'], pageChanging: false, timeoutMs: 120000, maxRetries: 2 },
		{ id: 'EDGE-11', name: 'Bug Detection and Evidence', readiness: 'Partially Implemented', enabled: true, gateName: 'QASE_BUG_DETECTION', disabledReason: null, requiredDependencies: ['EDGE-02', 'EDGE-10'], optionalDependencies: [], pageChanging: false, timeoutMs: 60000, maxRetries: 2 },
	];
	return new Map(rows.map(m => [m.id, m]));
}

// ── withDependencies (§16.2 auto-include) ──────────────────────────────

test('EO-VIEW-001 selecting EDGE-06 auto-includes EDGE-01+EDGE-02 (transitive)', () => {
	const { selected, autoIncluded } = withDependencies(['EDGE-06'], registryFixture());
	assert.deepEqual([...selected].sort(), ['EDGE-01', 'EDGE-02', 'EDGE-06']);
	assert.deepEqual([...autoIncluded].sort(), ['EDGE-01', 'EDGE-02']);
});

test('EO-VIEW-002 selecting EDGE-11 auto-includes the full required chain EDGE-01→02→10', () => {
	const { selected, autoIncluded } = withDependencies(['EDGE-11'], registryFixture());
	assert.ok(selected.includes('EDGE-10'), 'EDGE-10 (direct dep) included');
	assert.ok(selected.includes('EDGE-01'), 'EDGE-01 (transitive dep of EDGE-02) included');
	assert.equal(autoIncluded.length, 3); // 01, 02, 10 — never the module itself
});

test('EO-VIEW-003 empty selection stays empty (full sweep is the server default)', () => {
	const { selected, autoIncluded } = withDependencies([], registryFixture());
	assert.deepEqual(selected, []);
	assert.deepEqual(autoIncluded, []);
});

test('EO-VIEW-004 already-selected deps are not duplicated in autoIncluded', () => {
	const { selected, autoIncluded } = withDependencies(['EDGE-02', 'EDGE-06'], registryFixture());
	assert.deepEqual(autoIncluded, ['EDGE-01']);
	assert.equal(selected.filter(x => x === 'EDGE-01').length, 1);
});

// ── selectionWarnings (disabled dependency → Blocked-eligible) ─────────

test('EO-VIEW-005 disabled dependency produces a Blocked-eligible warning naming both modules', () => {
	// EDGE-10 (a required dep of EDGE-11) is gated off in the fixture.
	const warnings = selectionWarnings(['EDGE-11', 'EDGE-02', 'EDGE-01'], registryFixture());
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /EDGE-10/);
	assert.match(warnings[0], /EDGE-11 will be Blocked/);
});

test('EO-VIEW-006 selecting a gated-off module itself warns (server rejects the start)', () => {
	const warnings = selectionWarnings(['EDGE-10', 'EDGE-02', 'EDGE-01'], registryFixture());
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /disabled by its gate/);
});

// ── controlState (§16.5 gating matrix) ────────────────────────────────

const GOOD_CONFIG = { runId: 'run-1', targetUrl: 'https://example.test/', modules: ['EDGE-01', 'EDGE-02'] };

test('EO-VIEW-007 start gated by role, running state, config validity and module readiness', () => {
	const modules = registryFixture();
	// happy path
	assert.equal(controlState({ state: null, modulesById: modules, config: GOOD_CONFIG, role: 'developer' }).start, true);
	// read-only role
	assert.equal(controlState({ state: null, modulesById: modules, config: GOOD_CONFIG, role: 'viewer' }).start, false);
	// bad URL
	assert.equal(controlState({ state: null, modulesById: modules, config: { ...GOOD_CONFIG, targetUrl: 'nope' }, role: 'owner' }).start, false);
	// missing run id
	assert.equal(controlState({ state: null, modulesById: modules, config: { ...GOOD_CONFIG, runId: '' }, role: 'owner' }).start, false);
	// a selected module is disabled → not ready
	assert.equal(controlState({ state: null, modulesById: modules, config: { ...GOOD_CONFIG, modules: ['EDGE-10'] }, role: 'owner' }).start, false);
});

test('EO-VIEW-008 cancel only while non-terminal', () => {
	const modules = registryFixture();
	const running = { overallState: 'Running Modules', moduleStates: {}, live: true };
	const terminal = { overallState: 'Completed', moduleStates: {}, live: true };
	assert.equal(controlState({ state: running, modulesById: modules, config: GOOD_CONFIG, role: 'owner' }).cancel, true);
	assert.equal(controlState({ state: terminal, modulesById: modules, config: GOOD_CONFIG, role: 'owner' }).cancel, false);
	assert.equal(controlState({ state: running, modulesById: modules, config: GOOD_CONFIG, role: 'viewer' }).cancel, false);
});

test('EO-VIEW-009 retry-module/rerun-failed only for failed results on a terminal live execution', () => {
	const modules = registryFixture();
	const state = {
		overallState: 'Partially Completed', isTerminal: true, live: true,
		moduleStates: {
			'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed' },
			'EDGE-02': { moduleId: 'EDGE-02', status: 'Failed' },
			'EDGE-03': { moduleId: 'EDGE-03', status: 'Timed Out' },
		},
	};
	const controls = controlState({ state, modulesById: modules, config: GOOD_CONFIG, role: 'owner' });
	assert.equal(controls.retryModule, true);
	assert.deepEqual(controls.retryModuleIds.sort(), ['EDGE-02', 'EDGE-03']);
	assert.equal(controls.rerunFailed, true);
	// No failed modules → controls off
	const clean = { ...state, moduleStates: { 'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed' } } };
	const off = controlState({ state: clean, modulesById: modules, config: GOOD_CONFIG, role: 'owner' });
	assert.equal(off.retryModule, false);
	assert.equal(off.rerunFailed, false);
	// Still running → no retry
	assert.equal(controlState({ state: { ...state, overallState: 'Running Modules', isTerminal: false }, modulesById: modules, config: GOOD_CONFIG, role: 'owner' }).retryModule, false);
	// Passed module is never rerunnable
	const onlyPassed = { ...state, moduleStates: { 'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed' } } };
	assert.equal(controlState({ state: onlyPassed, modulesById: modules, config: GOOD_CONFIG, role: 'owner' }).retryModuleIds.length, 0);
});

test('EO-VIEW-010 generate-report gated to terminal + live + mutating role', () => {
	const modules = registryFixture();
	assert.equal(controlState({ state: { overallState: 'Completed', moduleStates: {}, live: true, }, modulesById: modules, config: GOOD_CONFIG, role: 'owner' }).generateReport, true);
	assert.equal(controlState({ state: { overallState: 'Completed', moduleStates: {}, live: true }, modulesById: modules, config: GOOD_CONFIG, role: 'viewer' }).generateReport, false);
	assert.equal(controlState({ state: { overallState: 'Running Modules', moduleStates: {}, live: true }, modulesById: modules, config: GOOD_CONFIG, role: 'owner' }).generateReport, false);
});

// ── dashboardModel (§16.4, no-percentage-invention) ────────────────────

test('EO-VIEW-011 dashboard model derives counts from real module records only; percentage is null', () => {
	const state = {
		executionId: 'edge-orch-1', runId: 'run-1', overallState: 'Partially Completed', isTerminal: true, live: true,
		progress: { completedModules: 2, totalModules: 3 },
		moduleStates: {
			'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed', findingsCount: 0, evidenceCount: 2, durationMs: 800, attempts: 1 },
			'EDGE-02': { moduleId: 'EDGE-02', status: 'Failed', findingsCount: 3, evidenceCount: 1, error: 'boom', attempts: 2 },
			'EDGE-03': { moduleId: 'EDGE-03', status: 'Never Ran', durationMs: null, attempts: 0 },
		},
	};
	const model = dashboardModel(state);
	assert.equal(model.percentage, null, 'percentage is NEVER invented');
	assert.equal(model.findingsCount, 3, 'only finite findingsCount values sum');
	assert.equal(model.evidenceCount, 3);
	assert.equal(model.retriedModules, 1, 'attempts>1 counts as retried');
	assert.equal(model.errorCount, 1);
	assert.equal(model.modules.find(m => m.moduleId === 'EDGE-03').findingsCount, null, 'never-ran module has null counts, not zeros');
	assert.equal(model.progress.completedModules, 2);
});

test('EO-VIEW-012 no module findings → honest empty counts (0 findings with 0 records), not fabricated zeros per module', () => {
	const model = dashboardModel({ executionId: 'e', runId: 'r', overallState: 'Completed', isTerminal: true, live: true, moduleStates: {} });
	assert.equal(model.findingsCount, 0);
	assert.equal(model.modules.length, 0);
	assert.equal(model.percentage, null);
});

test('EO-VIEW-013 browser connection status follows observed overall state', () => {
	assert.equal(dashboardModel({ overallState: 'Running Modules', moduleStates: {} }).browserConnection.status, 'connected');
	assert.equal(dashboardModel({ overallState: 'Initializing Browser', moduleStates: {} }).browserConnection.status, 'connected');
	assert.equal(dashboardModel({ overallState: 'Completed', moduleStates: {} }).browserConnection.status, 'closed');
	assert.equal(dashboardModel({ overallState: 'Failed', moduleStates: {}, note: 'engine unavailable' }).browserConnection.status, 'unavailable');
	assert.equal(dashboardModel(null), null);
});

// ── View wiring (fake DOM, injected api) ───────────────────────────────

function fakeDocument() {
	const make = tag => {
		const node = {
			tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, className: '', textContent: '', value: '', hidden: false, disabled: false, type: '', classes: [],
			setAttribute(name, value) { node.attributes[name] = value; },
			addEventListener(type, listener) { node.listeners[type] = listener; },
			append(...items) { node.children.push(...items); },
			replaceChildren(...items) { node.children = [...items]; },
			appendChild(item) { node.children.push(item); return node; },
		};
		node.classList = { contains: cls => node.classes.includes(cls) };
		return node;
	};
	const doc = { createElement: make };
	doc.addEventListener = (type, listener) => { globalListeners[type] = listener; };
	return doc;
}

let globalListeners = {};

function makeElements(doc) {
	const el = () => doc.createElement('div');
	return {
		notice: el(), selectionSummary: el(), selectionWarning: el(), roleNotice: el(),
		moduleTbody: el(), runId: Object.assign(el(), { value: 'run-1' }), targetUrl: Object.assign(el(), { value: 'https://example.test/' }),
		mode: Object.assign(el(), { value: 'hybrid' }),
		start: el(), cancel: el(), retryModule: Object.assign(el(), { value: '' }), rerunFailed: el(), refresh: el(),
		viewLogs: el(), viewDependencies: el(), viewFindings: el(), viewEvidence: el(), generateReport: el(),
		downloadReport: Object.assign(el(), { disabled: true }),
		reportRender: el(),
		groupInspection: el(), groupFull: el(), groupFailed: el(),
		dashboard: el(), dashboardEmpty: el(), stateChip: el(), executionLine: el(), progressLine: el(),
		browserStatus: el(), countsLine: el(), errorsList: el(), resultTbody: el(), resultEmpty: el(),
		logView: el(), planView: el(), reportView: el(),
	};
}

function makeApi(calls, routes) {
	return async (path, options = {}) => {
		calls.push({ path, options });
		for (const route of routes) {
			if (typeof route.match === 'string' ? path === route.match : route.match.test(path)) {
				if (route.throw) throw route.throw;
				return typeof route.respond === 'function' ? route.respond(path, options) : route.respond;
			}
		}
		throw new Error(`no route for ${path}`);
	};
}

function selectionEvent(id, checked, classes = ['eo-module-check']) {
	return { target: { classList: { contains: cls => classes.includes(cls) }, dataset: { moduleId: id }, checked } };
}

test('EO-VIEW-014 load() fetches the registry and renders 11 rows via the modules route', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = [];
	const modulesPayload = {
		registryVersion: '1.0.0',
		modules: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => ({
			id: `EDGE-${String(i + 1).padStart(2, '0')}`, name: `Module ${i}`, readiness: 'Ready for Integration',
			enabled: true, gateName: 'QASE_EDGE_ENABLED', disabledReason: null, requiredDependencies: i === 0 ? [] : ['EDGE-01'],
			optionalDependencies: [], timeoutMs: 1000, maxRetries: 1,
		})),
	};
	const view = createEdgeOrchestrationView({ documentRef: doc, elements, api: makeApi(calls, [{ match: /^\/edge-orchestrations\/modules$/, respond: modulesPayload }]), role: () => 'owner' });
	view.bind();
	await view.load();
	assert.ok(calls.some(c => c.path === '/edge-orchestrations/modules'));
	assert.equal(elements.moduleTbody.children.length, 11);
});

test('EO-VIEW-015 toggling EDGE-06 shows "will also execute" with its required deps', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [{ match: /^\/edge-orchestrations\/modules$/, respond: { registryVersion: '1.0.0', modules: fixture } }]),
		role: () => 'owner',
	});
	view.bind();
	await view.load();
	globalListeners.change?.(selectionEvent('EDGE-06', true));
	assert.match(elements.selectionSummary.textContent, /will also execute: EDGE-01, EDGE-02/);
	assert.match(elements.selectionSummary.textContent, /3 module\(s\) selected/);
	// The expanded selection is what start would send.
	const config = view.readConfig();
	assert.deepEqual([...config.modules].sort(), ['EDGE-01', 'EDGE-02', 'EDGE-06']);
});

test('EO-VIEW-016 disabled dependency surfaces the Blocked-eligible warning', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } }]),
		role: () => 'owner',
	});
	view.bind();
	await view.load();
	globalListeners.change?.(selectionEvent('EDGE-11', true));
	assert.equal(elements.selectionWarning.hidden, false);
	assert.match(elements.selectionWarning.textContent, /EDGE-10/);
	assert.match(elements.selectionWarning.textContent, /Blocked/);
});

test('EO-VIEW-017 group presets: inspection-only, full-sweep, failed-only from execution state', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const failedState = { overallState: 'Partially Completed', isTerminal: true, live: true, moduleStates: { 'EDGE-02': { moduleId: 'EDGE-02', status: 'Failed' } } };
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations\/[^/]+$/, respond: failedState },
		]),
		role: () => 'owner',
	});
	view.bind();
	await view.load();
	// Establish the failed-module state via the stream signal (state route is the source).
	view.onStreamEvent({ type: 'edge-orchestration-progress', executionId: 'edge-orch-f1' });
	await new Promise(r => setTimeout(r, 20));
	// failed-only picks the failed module; required dep EDGE-01 auto-includes.
	elements.groupFailed.listeners.click();
	assert.deepEqual([...view.readConfig().modules].sort(), ['EDGE-01', 'EDGE-02']);
	// inspection-only group
	elements.groupInspection.listeners.click();
	const inspection = view.readConfig().modules;
	assert.ok(inspection.includes('EDGE-01'));
	assert.ok(!inspection.includes('EDGE-07'));
	assert.ok(!inspection.includes('EDGE-11'));
	// full-sweep group
	elements.groupFull.listeners.click();
	assert.ok(view.readConfig().modules.includes('EDGE-10'));
});

test('EO-VIEW-018 start posts the expanded module set; 409 duplicate surfaces its server message', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const calls = [];
	const duplicate = Object.assign(new Error('An Edge orchestration is already active for run run-1.'), { status: 409 });
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi(calls, [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations$/, throw: duplicate },
		]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	await view.load();
	globalListeners.change?.(selectionEvent('EDGE-06', true));
	await elements.start.listeners.click();
	const post = calls.find(c => c.path === '/edge-orchestrations' && c.options?.method === 'POST');
	assert.ok(post, 'start performed a real POST');
	const body = JSON.parse(post.options.body);
	assert.deepEqual([...body.modules].sort(), ['EDGE-01', 'EDGE-02', 'EDGE-06']);
	assert.equal(body.mode, 'hybrid');
	assert.match(elements.notice.textContent, /already active/);
});

test('EO-VIEW-024 empty selection starts the full sweep — modules key omitted, server default applies', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const calls = [];
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi(calls, [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations$/, respond: { executionId: 'edge-orch-full', state: 'Created', mode: 'hybrid' } },
			{ match: /^\/edge-orchestrations\/edge-orch-full$/, respond: { executionId: 'edge-orch-full', overallState: 'Created', moduleStates: {} } },
		]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	await view.load();
	// No module selected — the empty-selection = full-sweep contract.
	elements.runId.value = 'run-1';
	await elements.runId.listeners.input();
	elements.targetUrl.value = 'https://example.test/';
	await elements.targetUrl.listeners.input();
	await elements.start.listeners.click();
	const post = calls.find(c => c.path === '/edge-orchestrations' && c.options?.method === 'POST');
	assert.ok(post, 'start performed a real POST');
	const body = JSON.parse(post.options.body);
	assert.equal('modules' in body, false, 'modules key omitted → server plans the full sweep');
	assert.equal(body.runId, 'run-1');
	assert.equal(body.mode, 'hybrid');
});

test('EO-VIEW-019 onStreamEvent follows a new execution id and refreshes via GET (SSE signal, state route is the source)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const calls = [];
	const liveState = { executionId: 'edge-orch-new', runId: 'run-1', overallState: 'Running Modules', isTerminal: false, live: true, progress: { completedModules: 1, totalModules: 3 }, moduleStates: { 'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed', findingsCount: 2, evidenceCount: 4 } } };
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi(calls, [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations\/[^/]+$/, respond: liveState },
		]),
		role: () => 'owner', fail: () => {},
	});
	await view.load();
	view.onStreamEvent({ type: 'edge-orchestration-progress', executionId: 'edge-orch-new', runId: 'run-1' });
	await new Promise(r => setTimeout(r, 20));
	assert.ok(calls.some(c => /^\/edge-orchestrations\/edge-orch-new$/.test(c.path)), 'state fetched for the streamed execution id');
	assert.match(elements.progressLine.textContent, /1\/3/);
	assert.match(elements.browserStatus.textContent, /connected/);
});

test('EO-VIEW-020 cancel / retryModule / rerunFailed call the real routes', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const calls = [];
	const terminalState = {
		executionId: 'edge-orch-9', runId: 'run-1', overallState: 'Partially Completed', isTerminal: true, live: true,
		moduleStates: { 'EDGE-02': { moduleId: 'EDGE-02', status: 'Failed' }, 'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed' } },
	};
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi(calls, [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations\/[^/]+$/, respond: terminalState },
			{ match: /^\/edge-orchestrations\/[^/]+\/cancel$/, respond: { cancelled: true } },
			{ match: /^\/edge-orchestrations\/[^/]+\/modules\/[^/]+\/rerun$/, respond: { executionId: 'edge-orch-10', moduleId: 'EDGE-02', rerun: true } },
			{ match: /^\/edge-orchestrations\/[^/]+\/retry$/, respond: { executionId: 'edge-orch-11', retried: ['EDGE-02'] } },
		]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	await view.load();
	// cancel (state is terminal in the fixture → controller would refuse; drive via running state instead)
	view.onStreamEvent({ type: 'x', executionId: 'edge-orch-9' });
	await new Promise(r => setTimeout(r, 10));
	await elements.cancel.listeners.click();
	await elements.retryModule.listeners.click();
	await elements.rerunFailed.listeners.click();
	assert.ok(calls.some(c => /\/cancel$/.test(c.path) && c.options?.method === 'POST'));
	assert.ok(calls.some(c => /modules\/EDGE-02\/rerun$/.test(c.path) && c.options?.method === 'POST'));
	assert.ok(calls.some(c => /\/retry$/.test(c.path) && c.options?.method === 'POST'));
});

test('EO-VIEW-021 read-only role: controls render but start is disabled locally + notice shown; server 403 is the enforcement point', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } }]),
		role: () => 'viewer', fail: () => {},
	});
	view.bind();
	await view.load();
	globalListeners.change?.({ target: { classList: { contains: () => true }, dataset: { moduleId: 'EDGE-06' }, checked: true } });
	assert.equal(elements.start.disabled, true);
	assert.equal(elements.roleNotice.hidden, false);
	assert.match(elements.roleNotice.textContent, /viewer/);
});

test('EO-VIEW-022 dashboard renders module rows with textContent only (never-ran shows "—" duration and null counts as "—")', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const state = {
		executionId: 'edge-orch-77', runId: 'run-1', overallState: 'Completed', isTerminal: true, live: true,
		progress: { completedModules: 2, totalModules: 2 },
		moduleStates: {
			'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed', durationMs: 1500, findingsCount: 0, evidenceCount: 2, attempts: 1 },
			'EDGE-02': { moduleId: 'EDGE-02', status: 'Never Ran', durationMs: null, attempts: 0 },
		},
	};
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations\/[^/]+$/, respond: state },
		]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	await view.load();
	view.onStreamEvent({ type: 'edge-orchestration-progress', executionId: 'edge-orch-77' });
	await new Promise(r => setTimeout(r, 20));
	assert.equal(elements.dashboard.hidden, false);
	assert.equal(elements.resultTbody.children.length, 2);
	const neverRanRow = elements.resultTbody.children[1];
	assert.equal(neverRanRow.children[2].textContent, '—', 'duration "—" for never-ran');
	assert.equal(neverRanRow.children[3].textContent, '—', 'findings "—" when count is unknown/null');
	assert.match(elements.countsLine.textContent, /Findings: 0 · Evidence: 2/);
});

test('EO-VIEW-023 no execution yet → dashboard hidden + honest empty state, never fabricated', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } }]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	await view.load();
	assert.equal(elements.dashboard.hidden, true);
	assert.equal(elements.dashboardEmpty.hidden, false);
	assert.match(elements.dashboardEmpty.textContent, /No execution/);
});

test('EO-VIEW-025 generateReport renders the 22-section consolidated form and enables download', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const fixture = [...registryFixture().values()];
	const calls = [];
	const consolidated = {
		reportType: 'edge-orchestration-consolidated',
		executionId: 'edge-orch-x',
		runId: 'run-1',
		overallStatus: 'Partially Completed',
		sectionCount: 22,
		metrics: { registered: 11, executed: 4, findings: 3, confirmedDefects: 1, testsGenerated: 5, testsExecuted: 0, evidenceFiles: 4 },
		sections: Array.from({ length: 22 }, (_, i) => ({ number: i + 1, title: `Section ${i + 1}`, body: i === 0 ? { executionId: 'edge-orch-x', mode: 'hybrid' } : { modules: [{ moduleId: 'EDGE-01', status: 'Passed' }] } })),
	};
	const liveState = { executionId: 'edge-orch-x', runId: 'run-1', overallState: 'Partially Completed', isTerminal: true, live: true, moduleStates: { 'EDGE-01': { moduleId: 'EDGE-01', status: 'Passed', findingsCount: 2, evidenceCount: 4 } } };
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi(calls, [
			{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: fixture } },
			{ match: /^\/edge-orchestrations\/edge-orch-x$/, respond: liveState },
			{ match: /^\/edge-orchestrations\/edge-orch-x\/report$/, respond: consolidated },
			{ match: /^\/edge-orchestrations\/edge-orch-x\/report\?format=markdown$/, respond: '# Edge Orchestration Report — edge-orch-x' },
		]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	await view.load();
	// Execution id arrives via the SSE signal (the follow-new-execution path).
	view.onStreamEvent({ type: 'edge-orchestration-created', executionId: 'edge-orch-x', runId: 'run-1' });
	await new Promise(r => setTimeout(r, 20));
	await elements.generateReport.listeners.click();
	// Rendered host visible, structured header + 22 section blocks.
	assert.equal(elements.reportRender.hidden, false);
	assert.match(elements.reportRender.children[0].textContent, /Edge Orchestration Report — edge-orch-x/);
	const sectionBlocks = elements.reportRender.children.filter(c => c.className === 'eo-report-section');
	assert.equal(sectionBlocks.length, 22);
	assert.match(sectionBlocks[0].children[0].textContent, /^1\. Section 1$/);
	assert.match(elements.reportRender.children.at(-1).textContent, /Modules 4\/11 executed/);
	assert.match(elements.reportRender.children.at(-1).textContent, /generated 5\/executed 0/);
	// Download enabled after render.
	assert.equal(elements.downloadReport.disabled, false);
	// Markdown fetched for the download path.
	assert.ok(calls.some(c => /report\?format=markdown/.test(c.path)), 'markdown form fetched');
});

test('EO-VIEW-026 downloadReport records the download URL intent (no real DOM anchor here)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: [] } }]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	// No execution id set yet — click is a no-op.
	await elements.downloadReport.listeners.click();
	assert.equal(view.__internals.downloadRequested, null);
});

test('EO-VIEW-027 report renders evidence artifact rows as <img> and <a> links, only for real ART- session URLs', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const consolidated = {
		reportType: 'edge-orchestration-consolidated',
		executionId: 'edge-orch-y', overallStatus: 'Completed', sectionCount: 2,
		metrics: { registered: 11, executed: 2, findings: 0, confirmedDefects: 0, testsGenerated: 0, testsExecuted: 0, evidenceFiles: 2 },
		sections: [
			{ number: 1, title: 'Overview', body: { executionId: 'edge-orch-y' } },
			{ number: 2, title: 'Evidence', body: { artifacts: [
				{ artifactId: 'ART-img0001', url: '/api/sessions/edge-orch-y/artifacts/ART-img0001', kind: 'screenshot', missing: false },
				{ artifactId: 'ART-txt0002', url: '/api/sessions/edge-orch-y/artifacts/ART-txt0002', kind: 'console-log', missing: false },
				{ artifactId: 'ART-miss003', url: '/api/evidence/ART-miss003', kind: 'screenshot', missing: false }, // legacy/fake path — must NOT link
			] } },
		],
	};
	const view = createEdgeOrchestrationView({
		documentRef: doc, elements,
		api: makeApi([], [{ match: /^\/edge-orchestrations\/modules$/, respond: { modules: [] } }]),
		role: () => 'owner', fail: () => {},
	});
	view.bind();
	view.onStreamEvent({ type: 'edge-orchestration-created', executionId: 'edge-orch-y', runId: 'run-1' });
	await new Promise(r => setTimeout(r, 20));
	view.renderReport(consolidated);
	const section2 = elements.reportRender.children.filter(c => c.className === 'eo-report-section')[1];
	const dl = section2.children.find(c => c.tagName === 'DL');
	assert.ok(dl, 'dl body exists');
	const dd = dl.children.find(c => c.tagName === 'DD');
	assert.ok(dd, 'dd row exists');
	const images = dd.children.filter(c => c.tagName === 'IMG');
	const links = dd.children.filter(c => c.tagName === 'A');
	assert.equal(images.length, 1, 'one <img> for the screenshot artifact');
	assert.equal(images[0].src, '/api/sessions/edge-orch-y/artifacts/ART-img0001');
	assert.match(images[0].alt, /Evidence artifact ART-img0001/);
	assert.equal(links.length, 1, 'one <a> for the console-log artifact');
	assert.match(links[0].textContent, /Open artifact ART-txt0002/);
	// The legacy /api/evidence/ fake path produces neither.
	assert.ok(!dd.children.some(c => (c.textContent ?? '').includes('ART-miss003')), 'fabricated /api/evidence/ URL not linked');
});
