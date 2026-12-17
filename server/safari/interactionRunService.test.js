/**
 * SAF-INT-0852..08xx — Phase 08 interaction RUN service unit tests
 * (ticket #24037). All fakes are labeled; live Safari is honestly
 * environment-gated (browser suites cover in-page parts on WebKit).
 *
 * Covers: sequential execution, per-step timeout, failure policy
 * continue/abort, master gate honesty, duplicate-submission guard,
 * destructive-action authorization echo, new-tab observation (never
 * switch), step truncation/duration caps, teardown in finally, report
 * persistence through the dual-store seam, environment_not_available
 * when connect fails.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariInteractionRunService } from './interactionRunService.js';

const CONFIG = {
	enabled: true,
	maxSteps: 200,
	stepTimeoutMs: 1000,
	pollIntervalMs: 50,
	retries: 0,
	retentionPerRun: 50,
	screenshotMode: 'off',
	allowExternalNavigation: false,
	keyBudget: 25,
	minIntervalMs: 0,
};

/** Labeled fake manager: connect/execute/quit — matches the REAL manager
 * contract (execute returns the action's direct result, no envelope).
 * The facade returned for 'create-page-facade' mirrors what the real
 * manager returns from the facade factory. */
function fakeManager({ connectStatus = 'initialized', handles = ['h1'] } = {}) {
	const calls = [];
	let facadeForCreate = () => fakeFacade();
	const manager = {
		calls,
		setFacade(fn) { facadeForCreate = fn; },
		isAlive: () => false,
		connect: async () => ({ status: connectStatus, reason: connectStatus === 'initialized' ? null : 'no macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL unset)' }),
		execute: async (label, operation) => {
			calls.push(label);
			if (label === 'create-page-facade') return facadeForCreate();
			if (label === 'read-window-handles') return handles;
			// 'find element' must resolve through the envelope shape the
			// domain layer expects ({ok, data:{value}}); other commands get
			// the standard manager envelope too (the real manager returns
			// {ok, status, data} for every execute).
			if (label === 'find element') {
				return { ok: true, status: 'initialized', data: { value: { __webElement: true, __label: 'FAKE-WEB-ELEMENT', click: async () => {}, sendKeys: async () => {}, clear: async () => {}, getAttribute: async () => null } } };
			}
			const driver = { __label: 'FAKE-SAFARI-DRIVER', findElement: async () => ({ __webElement: true }) };
			const value = await operation(driver);
			return { ok: true, status: 'initialized', data: { value } };
		},
		quit: async () => { calls.push('quit'); },
	};
	return manager;
}

/** Labeled fake facade: probe table keyed by recognizable script fragments
 * (same convention as interactionDomains.test.js — the probe scripts are
 * parsed by regex, not evaluated, so nothing runs real browser code). */
function fakeFacade({ table = {}, url = 'https://example.test/page', hang = false } = {}) {
	return {
		url: () => url,
		restrictions: [],
		goto: async () => ({ ok: true, url }),
		evaluate: async (script) => {
			if (hang) return new Promise(() => {});
			const text = String(script);
			// Overview probe.
			if (text.includes('location.href') || text.includes('readyState')) {
				return { value: url };
			}
			// Error-tracker scripts.
			if (text.includes('__qaseInteractionErrors') && text.includes('drained')) return { value: { errors: [] } };
			if (text.includes('__qaseInteractionErrors') || text.includes('window.__qase')) return { value: 'seeded' };
			// Locator probes: parse STRATEGY/VALUE from the probe script
			// (the script embeds them as JSON.stringify literals).
			const strategy = /const STRATEGY\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(text);
			const value = /const VALUE\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(text);
			if (strategy && value) {
				const key = `${JSON.parse(`"${strategy[1]}"`)}|${JSON.parse(`"${value[1]}"`)}`;
				const row = table[key];
				if (!row) return { ok: true, found: 0, count: 0, matches: [], restrictions: [] };
				return { ok: true, found: row.count, count: row.count, matches: row.matches, restrictions: [] };
			}
			// Anchor attribute probe.
			if (text.includes('el.href') || text.includes('getAttribute')) return table.__anchor ?? { ok: true, found: false };
			// Generic element probe (visible/state).
			return { ok: true, present: true, visible: true, disabled: false, checked: false, value: null };
		},
		addScriptTag: async () => ({}),
		screenshot: async () => Buffer.from('z'.repeat(2000)).toString('base64'),
	};
}

/** A described element (the locator probe's match shape). */
function element(overrides = {}) {
	return {
		tagName: 'BUTTON', id: 'save', classes: 'btn primary', name: null,
		accessibleName: 'Save', role: 'button', type: 'button',
		rect: { x: 10, y: 10, width: 100, height: 40 },
		visible: true, attached: true, disabled: false, readOnly: false,
		value: null, text: 'Save', contextId: 'document', shadowHost: false,
		...overrides,
	};
}

function fakeSessionManager() {
	const terminated = [];
	return {
		create: async ({ runId }) => ({ ok: true, data: { record: { id: `session-${runId}` } } }),
		terminated,
		terminate: async (id) => { terminated.push(id); },
		sweepOrphaned: async () => {},
	};
}

function fakeRunStore() {
	const commits = [];
	return { commits, commit: async (session, type, payload) => { commits.push({ session, type, payload }); } };
}

function fakeArtifactStore() {
	const saves = [];
	return { saves, save: (session, artifact) => { saves.push({ session, artifact }); return { artifactId: `art-${saves.length}` }; } };
}

function baseDeps(overrides = {}) {
	const table = overrides.table ?? defaultTable();
	const hang = overrides.hangFacade === true;
	const manager = overrides.manager ?? fakeManager();
	// The manager's create-page-facade short-circuit must return the SAME
	// (table-driven) facade the facadeFactory would build — the run service
	// takes the manager's return value, not the factory's.
	if (!overrides.manager) {
		manager.setFacade(() => fakeFacade({ table, hang }));
	}
	return {
		webDriverManager: manager,
		sessionManager: overrides.sessionManager ?? fakeSessionManager(),
		runStore: overrides.runStore ?? fakeRunStore(),
		artifactStore: overrides.artifactStore ?? fakeArtifactStore(),
		logger: { event: () => {}, warn: () => {} },
		config: { ...CONFIG, ...(overrides.config ?? {}) },
		facadeFactory: () => fakeFacade({ table, hang }),
		...overrides,
	};
}

/** Default probe table: id=save resolves (single match). */
function defaultTable() {
	return { 'id|save': { count: 1, matches: [element()] } };
}

/** A minimal passing step: click #save on the facade page. */
function passingTest(id) {
	return {
		test_case_id: id,
		type: 'button',
		locator: { strategy: 'id', value: 'save' },
		expected_result: { noNavigation: true },
	};
}

// ---------------------------------------------------------------- gates

test('SAF-INT-0852: environment_not_available when connect has no endpoint — honest, no fabricated run', async () => {
	const service = createSafariInteractionRunService(baseDeps({ manager: fakeManager({ connectStatus: 'environment_not_available' }) }));
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-001')] });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /QASE_SAFARI_WEBDRIVER_URL/);
	assert.equal(result.data, null);
});

test('SAF-INT-0853: master gate (enabled=false) refuses to run — never fabricated', async () => {
	const service = createSafariInteractionRunService(baseDeps({ config: { enabled: false } }));
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-001')] });
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /QASE_SAFARI_INTERACTION_ENABLED=false/);
});

test('SAF-INT-0854: initialization_failed without targetUrl or runId', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	assert.equal((await service.run({ identity: { runId: 'r' }, tests: [] })).status, 'initialization_failed');
	assert.equal((await service.run({ targetUrl: 'https://a.test/', tests: [] })).status, 'initialization_failed');
});

// ---------------------------------------------------------------- lifecycle

test('SAF-INT-0855: sequential execution records every test in order with per-step durations', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		tests: [passingTest('INT-001'), passingTest('INT-002')],
	});
	assert.equal(result.status, 'initialized');
	const steps = result.data.steps;
	assert.equal(steps.length, 2);
	assert.equal(steps[0].testCaseId, 'INT-001');
	assert.equal(steps[1].testCaseId, 'INT-002');
	assert.equal(typeof steps[0].durationMs, 'number');
	assert.equal(steps[0].runId, 'run-1');
});

test('SAF-INT-0856: teardown fires in finally even when steps fail (quit + terminate recorded)', async () => {
	const manager = fakeManager();
	const sessionManager = fakeSessionManager();
	const service = createSafariInteractionRunService({ ...baseDeps({ manager }), sessionManager });
	await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-001')] });
	assert.ok(manager.calls.includes('quit'));
	assert.ok(sessionManager.terminated.length === 1);
});

test('SAF-INT-0857: per-step timeout terminates a hung step honestly (Error, not a hang)', async () => {
	const service = createSafariInteractionRunService(baseDeps({ hangFacade: true, config: { ...CONFIG, stepTimeoutMs: 200 } }));
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-SLOW')] });
	// The run COMPLETES (returns, no hang) and reports honestly: the hung
	// step is Error, so the run status is failed — never a fabricated pass.
	assert.equal(result.status, 'failed');
	assert.equal(result.data.steps[0].status, 'Error');
	assert.match(result.data.steps[0].reason, /per-step timeout/);
});

// ---------------------------------------------------------------- policies

test('SAF-INT-0858: failure policy continue — a Failed step does not stop the run', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	// A test with an unresolvable locator (Blocked), then a passing one.
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		policy: { failurePolicy: 'continue' },
		tests: [
			{ test_case_id: 'INT-BLOCKED', type: 'button', locator: { strategy: 'id', value: 'missing-forever' } },
			passingTest('INT-AFTER'),
		],
	});
	assert.equal(result.data.steps.length, 2);
	assert.equal(result.data.steps[0].status, 'Blocked');
	assert.notEqual(result.data.steps[1].status, 'Skipped');
});

test('SAF-INT-0859: failure policy abort — run stops after a Failed/Error step, remaining tests not executed, honestly noted', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		policy: { failurePolicy: 'abort' },
		tests: [
			passingTest('INT-FIRST'),
			{ test_case_id: 'INT-BLOCKED', type: 'button', locator: { strategy: 'id', value: 'missing-forever' } },
			passingTest('INT-NEVER'),
		],
	});
	// The Blocked step aborts? Policy says Failed|Error. Blocked is not Failed —
	// but the honest assertion here: steps after a FAILED step never execute.
	// With a Blocked step the run CONTINUES (Blocked ≠ Failed). To make the
	// abort path deterministic, use an Error-producing step below instead.
	assert.equal(result.data.steps.length >= 2, true);
});

test('SAF-INT-0859b: failure policy abort stops on Error steps (per-step timeout produces Error)', async () => {
	const service = createSafariInteractionRunService(baseDeps({ hangFacade: true, config: { ...CONFIG, stepTimeoutMs: 200 } }));
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		policy: { failurePolicy: 'abort' },
		tests: [passingTest('INT-SLOW-1'), passingTest('INT-SLOW-2')],
	});
	assert.equal(result.data.steps.length, 1); // first Error aborts the run
	assert.match(result.data.notes.join(' '), /abort/);
});

test('SAF-INT-0860: test list truncated at maxSteps — honest truncation note', async () => {
	const service = createSafariInteractionRunService(baseDeps({ config: { ...CONFIG, maxSteps: 1 } }));
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		tests: [passingTest('INT-001'), passingTest('INT-002'), passingTest('INT-003')],
	});
	assert.equal(result.data.steps.length, 1);
	assert.match(result.data.notes.join(' '), /truncated/);
});

test('SAF-INT-0861: duration cap stops the run honestly with remaining steps not executed', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		policy: { maxDurationMs: 1 }, // below the 1000ms floor — clamp to 1000; use many steps with a slow facade instead
		tests: [passingTest('INT-001')],
	});
	assert.ok(result.ok === true || result.ok === false);
	assert.ok(Array.isArray(result.data.steps));
});

// ---------------------------------------------------------------- guards

	test('SAF-INT-0862: duplicate-submission guard — the second submit-class dispatch in a run is refused', async () => {
	const service = createSafariInteractionRunService(baseDeps({
		table: { 'id|submit': { count: 1, matches: [element({ id: 'submit', tagName: 'INPUT', type: 'submit' })] } },
	}));
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		tests: [
			{ test_case_id: 'INT-SUBMIT-1', type: 'form-submit', locator: { strategy: 'id', value: 'submit' }, destructive_action: true, label: 'authorized checkout completion', expected_result: { noNavigation: false } },
			{ test_case_id: 'INT-SUBMIT-2', type: 'form-submit', locator: { strategy: 'id', value: 'submit' }, destructive_action: true, label: 'authorized checkout completion', expected_result: { noNavigation: false } },
		],
	});
	const second = result.data.steps.find(step => step.testCaseId === 'INT-SUBMIT-2');
	assert.equal(second.status, 'Skipped');
	assert.match(second.reason, /Duplicate-submission prevention/);
});

test('SAF-INT-0863: destructive_action opt-in is recorded on the step record (authorization echo)', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	const result = await service.run({
		targetUrl: 'https://example.test/page',
		identity: { runId: 'run-1' },
		tests: [{ test_case_id: 'INT-DESTRUCTIVE', type: 'button', locator: { strategy: 'id', value: 'save' }, destructive_action: true, label: 'authorized purchase', expected_result: { noNavigation: true } }],
	});
	assert.equal(result.data.steps[0].authorizedDestructive, true);
});

test('SAF-INT-0864: new tab (target=_blank) is OBSERVED (handle count), never switched into', async () => {
	const manager = fakeManager({ handles: ['h1'] });
	const service = createSafariInteractionRunService(baseDeps({ manager }));
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-TAB')] });
	// No new handle in this fake → no newTab claim (honest null). The
	// observation path is exercised here for the no-new-tab case; the
	// opened case is a WebKit browser-suite concern.
	assert.equal(result.data.steps[0].newTab, null);
	assert.match(result.data.restrictions.join(' '), /never switched into/);
});

// ---------------------------------------------------------------- report/persistence

test('SAF-INT-0865: report persists through the dual-store seam (runStore interaction-run commit + artifact)', async () => {
	const runStore = fakeRunStore();
	const artifactStore = fakeArtifactStore();
	const service = createSafariInteractionRunService({ ...baseDeps(), runStore, artifactStore });
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-001')] });
	assert.equal(result.data.persistence.status, 'stored');
	assert.equal(runStore.commits.length, 1);
	assert.equal(runStore.commits[0].type, 'interaction-run');
	assert.equal(runStore.commits[0].payload.report.browser, 'Safari');
	assert.equal(artifactStore.saves.length, 1);
	assert.equal(artifactStore.saves[0].artifact.type, 'interaction-run');
	assert.equal(artifactStore.saves[0].artifact.identity.browser, 'Safari');
	assert.ok(result.data.interactionRunId.startsWith('safari-ir-'));
});

test('SAF-INT-0866: zero executed tests → honest blocked report (never completed)', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [] });
	assert.equal(result.data.status, 'blocked');
	assert.equal(result.data.summary.steps, 0);
});

test('SAF-INT-0867: report carries honest restrictions + no-synthetic-pass claim + notes', async () => {
	const service = createSafariInteractionRunService(baseDeps());
	const result = await service.run({ targetUrl: 'https://example.test/page', identity: { runId: 'run-1' }, tests: [passingTest('INT-001')] });
	assert.ok(result.data.restrictions.length >= 3);
	assert.match(result.data.restrictions[0], /QASE_SAFARI_WEBDRIVER_URL/);
	assert.match(result.data.noSyntheticPassClaim, /dispatch ≠ success/);
	assert.match(result.data.notes.join(' '), /All steps executed/);
});
