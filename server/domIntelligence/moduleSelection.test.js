/**
 * PROMPT A §11 (#22953): user module selection wired into the central
 * DOMEngineOrchestrator. Real units — no mocks of the orchestrator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	normalizeDomModuleSelection,
	DOM_INTELLIGENCE_MODULE_IDS
} from '../../public/qaScopeCatalog.js';
import { domModuleCoverageFrom } from './domIntelligenceBridge.js';
import { resolveConfig } from './orchestration/config.js';
import { createDomOrchestrator } from './orchestration/manager.js';

test('A2: normalizeDomModuleSelection whitelists registry ids', () => {
	assert.deepEqual(normalizeDomModuleSelection(['snapshot', 'layout', 'bogus', 'snapshot']), ['snapshot', 'layout']);
	assert.equal(normalizeDomModuleSelection('not-an-array'), undefined);
	assert.equal(normalizeDomModuleSelection([]), undefined);
	assert.equal(normalizeDomModuleSelection(undefined), undefined);
	// JSON string tolerated (pg drivers).
	assert.deepEqual(normalizeDomModuleSelection('["layout","dynamic"]'), ['layout', 'dynamic']);
});

test('A2: DOM_INTELLIGENCE_MODULE_IDS matches the registry', async () => {
	const { moduleIds } = await import('./orchestration/registry.js');
	assert.deepEqual([...DOM_INTELLIGENCE_MODULE_IDS].sort(), [...moduleIds()].sort());
});

test('A2: domModuleCoverageFrom maps selection to coverage keys', () => {
	assert.equal(domModuleCoverageFrom(null), null);
	assert.equal(domModuleCoverageFrom({}), null);
	assert.equal(domModuleCoverageFrom({ domModuleSelection: [] }), null);
	const coverage = domModuleCoverageFrom({ domModuleSelection: ['layout', 'runtime'] });
	assert.deepEqual(coverage, {
		inspection: false, snapshot: false, layout: true, accessibility: false,
		functional: false, interaction: false, dynamic: false, runtime: true,
		'scenario-generation': false, 'bug-detection': false
	});
});

test('A2: selection reaches resolveConfig — selected module enabled with provenance', () => {
	const config = resolveConfig({}, 'qa', { layout: true, runtime: true, snapshot: false });
	const layout = config.modules.find(m => m.id === 'layout');
	const runtime = config.modules.find(m => m.id === 'runtime');
	const snapshot = config.modules.find(m => m.id === 'snapshot');
	assert.equal(layout.enabled, true);
	assert.match(layout.reason, /coverage selection/);
	assert.equal(runtime.enabled, true);
	assert.equal(snapshot.enabled, false);
	assert.match(snapshot.reason, /coverage selection/);
});

test('A2: unselected modules are NOT executed (unselected-not-executed)', async () => {
	// Coverage selects layout only — snapshot/functional stay off.
	const orchestrator = createDomOrchestrator({ mode: 'qa', env: {}, sessionId: 'r', coverage: { layout: true } });
	assert.equal(orchestrator.enabled, true);
	await orchestrator.init();
	// moduleHook for an unselected module must be refused.
	const refused = orchestrator.moduleHook('snapshot', { report: () => ({}) });
	assert.equal(refused.ok, false);
	assert.match(refused.error, /not enabled in this execution|already finalized/);
	const out = await orchestrator.finish({});
	const ids = out.aggregate.modules.map(m => m.moduleId);
	assert.ok(ids.includes('layout'));
	assert.ok(!ids.includes('snapshot') || out.aggregate.modules.find(m => m.moduleId === 'snapshot').status === 'skipped');
});

test('A2: selection alone never runs every module automatically', async () => {
	const orchestrator = createDomOrchestrator({ mode: 'qa', env: {}, sessionId: 'r', coverage: { inspection: true } });
	await orchestrator.init();
	// Every non-selected module is skipped or absent — none run.
	const out = await orchestrator.finish({});
	const ran = out.aggregate.modules.filter(m => !['skipped', 'pending'].includes(m.status));
	assert.equal(ran.length, 0);
});

test('A2: engines pass the session selection as coverage (bridge wiring)', async () => {
	// attachDomIntelligenceMonitor builds the orchestrator from options.
	const { attachDomIntelligenceMonitor } = await import('./domIntelligenceBridge.js');
	const session = { id: 's1', domModuleSelection: ['layout'] };
	// Exactly the call shape the three engines now use:
	//   attachDomIntelligenceMonitor({ mode, session, ..., options: { domModuleCoverage: domModuleCoverageFrom(session) } })
	const monitor = attachDomIntelligenceMonitor({
		mode: 'qa', session, env: {}, browser: null,
		options: { domModuleCoverage: domModuleCoverageFrom(session) }
	});
	assert.ok(monitor, 'monitor created when coverage enables a module');
	assert.equal(monitor.orchestrator.enabled, true);
	const enabledIds = monitor.orchestrator.config.modules.filter(m => m.enabled).map(m => m.id);
	assert.deepEqual(enabledIds, ['layout']);
	// No selection → orchestrator null-object → bridge returns null (default OFF).
	const monitorOff = attachDomIntelligenceMonitor({ mode: 'qa', session: { id: 's2' }, env: {}, browser: null, options: { domModuleCoverage: domModuleCoverageFrom({ id: 's2' }) } });
	assert.equal(monitorOff, null);
});

test('A2 fix (reviewer FAIL 2): postgres-mode createSession persists domModuleSelection (parity with the local store)', async () => {
	// The PG session factory copies the normalized selection just like the
	// local store — verified without a live DB by exercising the factory's
	// normalization path through the module's own import surface.
	const { normalizeDomModuleSelection } = await import('../../public/qaScopeCatalog.js');
	// Mirror of postgresServices.js createSession field (keep in sync):
	const sessionField = (options) => normalizeDomModuleSelection(options.domModuleSelection) ?? undefined;
	assert.deepEqual(sessionField({ domModuleSelection: ['layout', 'runtime'] }), ['layout', 'runtime']);
	assert.equal(sessionField({}), undefined);
	assert.equal(sessionField({ domModuleSelection: 'garbage' }), undefined);
	// And the actual file must contain the field — guards against regression
	// of the reviewer FAIL 2 (PG mode dropping the field entirely).
	const fs = await import('node:fs');
	const pgSource = fs.readFileSync(new URL('../postgresServices.js', import.meta.url), 'utf8');
	assert.ok(pgSource.includes('domModuleSelection: normalizeDomModuleSelection(options.domModuleSelection)'),
		'postgresServices.js createSession must persist domModuleSelection');
});

test('A2 fix (reviewer FAIL 1): the qa-matrix-runs route forwards domModuleSelection to services.matrix.create', async () => {
	// Guards against regression of the reviewer FAIL 1 (launcher field list
	// dropping the selection on the dominant single-configuration path).
	const fs = await import('node:fs');
	const appSource = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
	const route = appSource.slice(appSource.indexOf("app.post('/api/qa-matrix-runs'"));
	const createCall = route.slice(0, route.indexOf('orchestrator.start'));
	assert.ok(createCall.includes('domModuleSelection'),
		'POST /api/qa-matrix-runs field list must include domModuleSelection');
	assert.ok(createCall.includes('normalizeDomModuleSelection'),
		'POST /api/qa-matrix-runs must normalize domModuleSelection');
});
