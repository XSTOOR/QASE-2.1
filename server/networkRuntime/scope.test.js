/**
 * PHASE 10N #24353 — Network & Runtime scope wiring units.
 * Verifies the subcategory catalog, resolution semantics and the full
 * backend wiring list (store, postgresServices, app routes, matrix
 * service, repositories) via source-grep guards — same pattern as
 * moduleSelection.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
	NETWORK_RUNTIME_SCOPE_VALUE,
	NETWORK_RUNTIME_SUBCATEGORIES,
	NETWORK_RUNTIME_SUBCATEGORY_IDS,
	NETWORK_RUNTIME_CATEGORY,
	resolveNetworkRuntimeScope,
	resolveNetworkRuntimeRunOptions
} from './scope.js';
import {
	QA_SCOPE_OPTIONS,
	normalizeQaScopeSelection,
	normalizeNetworkRuntimeSelection
} from '../../public/qaScopeCatalog.js';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');

test('#24353/#24928: exactly 21 subcategories (spec §11 + media/worker family) with unique ids', () => {
	assert.equal(NETWORK_RUNTIME_SUBCATEGORIES.length, 21);
	assert.equal(new Set(NETWORK_RUNTIME_SUBCATEGORY_IDS).size, 21);
	const labels = NETWORK_RUNTIME_SUBCATEGORIES.map(sub => sub.label);
	for (const expected of [
		'HTTP Request Monitoring', 'HTTP Response Validation', 'Failed Network Request Detection',
		'HTTP 4xx/5xx Detection', 'JavaScript Resource Validation', 'CSS Resource Validation',
		'Image Resource Validation', 'Font Resource Validation',
		'Media / Worker / Manifest Resource Validation',
		'Console Error Monitoring',
		'Uncaught Exception Detection', 'Unhandled Promise Rejection Detection', 'CORS Validation',
		'Mixed Content Detection', 'WebSocket Monitoring', 'Streaming Connection Monitoring',
		'API Response Validation', 'Network Performance Analysis', 'Page Loading Performance',
		'Resource Size Analysis', 'Browser Runtime Diagnostics'
	]) {
		assert.ok(labels.includes(expected), `subcategory label "${expected}" present`);
	}
});

test('#24353: the category rides QA_SCOPE_OPTIONS (single definition)', () => {
	const option = QA_SCOPE_OPTIONS.find(option => option.value === NETWORK_RUNTIME_SCOPE_VALUE);
	assert.ok(option, 'network-runtime is a selectable scope value');
	assert.deepEqual(option.subcategories.map(sub => sub.id), NETWORK_RUNTIME_SUBCATEGORY_IDS);
	// Scope whitelist accepts it.
	assert.deepEqual(normalizeQaScopeSelection([NETWORK_RUNTIME_SCOPE_VALUE]), [NETWORK_RUNTIME_SCOPE_VALUE]);
});

test('#24353: resolveNetworkRuntimeScope — undefined means full scan', () => {
	const resolved = resolveNetworkRuntimeScope(undefined);
	assert.equal(resolved.mode, 'full-scan');
	assert.equal(resolved.subcategoryIds.length, 21);
});

test('#24353: resolveNetworkRuntimeScope — a subset is preserved in order', () => {
	const resolved = resolveNetworkRuntimeScope(['console-error', 'cors-validation']);
	assert.equal(resolved.mode, 'selected');
	assert.deepEqual(resolved.subcategoryIds, ['console-error', 'cors-validation']);
	// Unknown ids dropped, never invented.
	const filtered = resolveNetworkRuntimeScope(['bogus', 'mixed-content']);
	assert.deepEqual(filtered.subcategoryIds, ['mixed-content']);
});

test('#24353: resolveNetworkRuntimeScope — empty or all-unknown selections are none, not invented', () => {
	assert.equal(resolveNetworkRuntimeScope([]).mode, 'none');
	assert.equal(resolveNetworkRuntimeScope(['bogus']).mode, 'none');
	// All 20 selected collapses to full-scan semantics (the normalizer does
	// this; the resolver itself reports the count honestly).
	const all = resolveNetworkRuntimeScope(NETWORK_RUNTIME_SUBCATEGORY_IDS);
	assert.equal(all.subcategoryIds.length, 21);
});

test('#24353 wiring: local store persists networkRuntimeSelection', () => {
	const source = read('../store.js');
	assert.ok(source.includes('networkRuntimeSelection: normalizeNetworkRuntimeSelection(options.networkRuntimeSelection)'),
		'store.js createSession must persist the normalized selection');
});

test('#24353 wiring: postgres-mode createSession persists networkRuntimeSelection (parity)', () => {
	const source = read('../postgresServices.js');
	assert.ok(source.includes('networkRuntimeSelection: normalizeNetworkRuntimeSelection(options.networkRuntimeSelection)'),
		'postgresServices.js createSession must persist the selection');
});

test('#24353 wiring: both run-creation routes forward the selection', () => {
	const appSource = read('../app.js');
	const matrixRoute = appSource.slice(appSource.indexOf("app.post('/api/qa-matrix-runs'"));
	const matrixCreateCall = matrixRoute.slice(0, matrixRoute.indexOf('orchestrator.start'));
	assert.ok(matrixCreateCall.includes('networkRuntimeSelection'),
		'POST /api/qa-matrix-runs must forward networkRuntimeSelection');
	assert.ok(matrixCreateCall.includes('normalizeNetworkRuntimeSelection'),
		'POST /api/qa-matrix-runs must normalize it');
	const sessionsRoute = appSource.slice(appSource.indexOf("app.post('/api/sessions'"));
	assert.ok(sessionsRoute.includes('normalizeNetworkRuntimeSelection(request.body?.networkRuntimeSelection)'),
		'POST /api/sessions must normalize networkRuntimeSelection');
	assert.ok(sessionsRoute.includes('...(networkRuntimeSelection ? { networkRuntimeSelection } : {})'),
		'POST /api/sessions must spread the selection into services.runs.create');
	// Matrix → child session inheritance.
	assert.ok(appSource.includes('networkRuntimeSelection: matrixRun.networkRuntimeSelection ?? undefined'),
		'matrix child sessions must inherit the selection');
});

test('#24353 wiring: runRepository persists + hydrates network_runtime_selection', () => {
	const source = read('../postgres/runRepository.js');
	assert.ok(source.includes('function networkRuntimeSelectionJson(session)'),
		'runRepository.js must have the json helper');
	assert.ok(source.includes('network_runtime_selection'),
		'runRepository.js column plumbing must include network_runtime_selection');
	assert.ok(source.includes('networkRuntimeSelection: normalizeNetworkRuntimeSelection(row.network_runtime_selection)'),
		'hydrateRun must map the column back');
});

test('#24353 wiring: matrix service + matrix repository carry the selection', () => {
	const service = read('../matrixService.js');
	assert.ok(service.includes('networkRuntimeSelection: normalizeNetworkRuntimeSelection(input?.networkRuntimeSelection)'),
		'matrixService.create must persist the normalized selection');
	const repo = read('../postgres/matrixRunRepository.js');
	assert.ok(repo.includes('network_runtime_selection'),
		'matrixRunRepository must persist the column');
});

test('#24353 wiring: migration 064 adds the columns with array CHECKs', () => {
	const migration = read('../postgres/migrations/064_network_runtime_selection.sql');
	assert.ok(migration.includes('ALTER TABLE qa_runs'), 'qa_runs column');
	assert.ok(migration.includes('ALTER TABLE matrix_runs'), 'matrix_runs column');
	assert.ok(migration.includes("jsonb_typeof(network_runtime_selection) = 'array'"),
		'array-only CHECK constraint');
});

test('#24353 regression: no public/ module imports from ../server/ (browser module graph must resolve via static serving)', () => {
	// The frontend is served by express.static('public/') only — any import of
	// a ../server/ path from public/ would 404 in the browser and break the
	// whole app module graph (review finding on the first build).
	const publicFiles = fs.readdirSync(new URL('../../public', import.meta.url))
		.filter(f => f.endsWith('.js') && !f.endsWith('.test.js'));
	for (const file of publicFiles) {
		const source = fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), 'utf8');
		const offender = source.match(/from\s+'(\.\.\/|\.\.\/\.\.\/)+server\//);
		assert.ok(!offender, `${file} must not import server code (${offender?.[1]}) — browsers cannot resolve it`);
	}
	// And the canonical shared file is browser-safe with no imports at all.
	const shared = fs.readFileSync(new URL('../../public/networkRuntimeScope.js', import.meta.url), 'utf8');
	assert.ok(!shared.includes('import '), 'public/networkRuntimeScope.js must have no imports');
	// qaScopeCatalog pulls the shared definitions from the public-local file.
	const catalog = read('../../public/qaScopeCatalog.js');
	assert.ok(catalog.includes("from './networkRuntimeScope.js'"), 'catalog imports the browser-safe module');
	assert.ok(!catalog.includes('../server/'), 'catalog never imports server paths');
});

// ── #24513 P2: run-level option resolution (launcher → store → engine) ──

test('#24513: resolveNetworkRuntimeRunOptions clamps values, drops junk and unknown keys', () => {
	const out = resolveNetworkRuntimeRunOptions({ monitoringDurationMs: 5, slowResponseMs: 500, bogusKey: 42, largeResourceBytes: '99999999999999' });
	assert.equal(out.monitoringDurationMs, 1000, 'below-min clamps up');
	assert.equal(out.slowResponseMs, 500);
	assert.equal(out.largeResourceBytes, 500_000_000, 'above-max clamps down');
	assert.ok(!('bogusKey' in out), 'unknown keys dropped');
	assert.equal(resolveNetworkRuntimeRunOptions('junk'), null, 'non-object → null');
	assert.equal(resolveNetworkRuntimeRunOptions({}), null, 'empty → null');
	assert.equal(resolveNetworkRuntimeRunOptions({ slowResponseMs: 'abc' }), null, 'garbage values dropped → null');
});

test('#24513: execution mode + requestUrl ride along honestly', () => {
	const runtimeOnly = resolveNetworkRuntimeRunOptions({ mode: 'runtime-only' });
	assert.equal(runtimeOnly.mode, 'runtime-only');
	assert.equal(resolveNetworkRuntimeRunOptions({ mode: 'full-scan' }), null, 'full-scan is the default — not stored');
	assert.equal(resolveNetworkRuntimeRunOptions({ mode: 'made-up-mode' }), null, 'unknown modes dropped');
	const individual = resolveNetworkRuntimeRunOptions({ mode: 'individual-request', requestUrl: 'https://x.test/api/users' });
	assert.equal(individual.mode, 'individual-request');
	assert.equal(individual.requestUrl, 'https://x.test/api/users');
	assert.equal(resolveNetworkRuntimeRunOptions({ mode: 'individual-request', requestUrl: 'javascript:alert(1)' }).requestUrl, 'invalid', 'non-http(s) requestUrl marked invalid (engine rejects honestly)');
});

// ── #24925: execution modes + regression baseline admission ──

test('#24925: regression and api-validation modes are admitted with companions', () => {
	const regression = resolveNetworkRuntimeRunOptions({ mode: 'regression', baselineRunId: 'run-42' });
	assert.equal(regression.mode, 'regression');
	assert.equal(regression.baselineRunId, 'run-42');
	const apiValidation = resolveNetworkRuntimeRunOptions({ mode: 'api-validation' });
	assert.equal(apiValidation.mode, 'api-validation');
	// No baseline id → honest omission (engine records 'no baseline').
	const noBaseline = resolveNetworkRuntimeRunOptions({ mode: 'regression' });
	assert.equal('baselineRunId' in noBaseline, false);
	// Non-regression mode: baselineRunId never stored.
	const stray = resolveNetworkRuntimeRunOptions({ mode: 'runtime-only', baselineRunId: 'run-9' });
	assert.equal('baselineRunId' in stray, false);
});

test('#24513: clsWarning is a float bound (0.01–1)', () => {
	const out = resolveNetworkRuntimeRunOptions({ clsWarning: 0.25 });
	assert.equal(out.clsWarning, 0.25);
	assert.equal(resolveNetworkRuntimeRunOptions({ clsWarning: 42 }).clsWarning, 1, 'clamped to max');
});
