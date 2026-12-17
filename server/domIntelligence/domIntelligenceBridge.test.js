/**
 * DOM Intelligence Phase 12 (#22038): bridge + reporting unit tests.
 *
 * Verifies the wiring contract end-to-end at unit level:
 *  - default OFF: attachDomIntelligenceMonitor returns null, reports
 *    byte-identical (no session.domIntelligence, empty report sections)
 *  - module flags ON: orchestrator tracks the existing bridges' phase
 *    reports, finish() stashes session.domIntelligence in the reporting
 *    shape, and bugDetection's input (phaseReports) is preserved
 *  - markdown/PDF sections render only when the stash exists
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachDomIntelligenceMonitor, domIntelligenceEnabled } from './domIntelligenceBridge.js';
import { domIntelligenceMarkdown, domIntelligenceHtml, domIntelligenceReportBlock } from './reporting.js';

const BASE_ENV = {};

test('default OFF: enabled() false in every mode and monitor is null', () => {
	for (const mode of ['qa', 'sqa', 'founder']) {
		assert.equal(domIntelligenceEnabled(BASE_ENV, mode), false, `${mode} default off`);
	}
	const session = { id: 'run-1' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env: BASE_ENV, browser: {} });
	assert.equal(monitor, null);
	// No stash → report sections absent → reports byte-identical.
	assert.equal(session.domIntelligence, undefined);
	assert.equal(domIntelligenceMarkdown(session), '');
	assert.equal(domIntelligenceHtml(session), '');
	assert.equal(domIntelligenceReportBlock(session), null);
});

test('per-phase flag ON: phaseCompleted + finish produce session.domIntelligence', async () => {
	const env = { QASE_QA_LAYOUT_ANALYSIS: 'true', QASE_QA_ACCESSIBILITY_ANALYSIS: 'true', QASE_QA_RUNTIME_DIAGNOSTICS: 'true' };
	const session = { id: 'run-2' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env, browser: { engine: 'chromium' } });
	assert.ok(monitor, 'monitor attached when a module flag is on');
	await monitor.init();
	assert.ok(monitor.summary().initialized);

	// A layout report in the phase engines' canonical shape.
	await monitor.phaseCompleted('layout', {
		status: 'partially completed',
		summary: { properties: 40, elements: 120, defects: 3, findings: 2 },
		findings: [
			{ id: 'f1', title: 'Overlap', severity: 'medium', category: 'layout', url: 'https://x.test/', selector: '#a', evidence: '' },
			{ id: 'f2', title: 'Overflow', severity: 'low', category: 'layout', url: 'https://x.test/', selector: '#b', evidence: '' },
		],
		reasons: ['CDP styles unavailable'],
	});
	// Duplicate phaseCompleted is a no-op (idempotent).
	await monitor.phaseCompleted('layout', { status: 'completed', summary: {}, findings: [] });

	const result = await monitor.finish({});
	assert.ok(result, 'finish returns the aggregate');
	assert.equal(session.domIntelligence.version, '1.0.0');
	const modules = session.domIntelligence.modules;
	assert.equal(modules.length, 10, 'all registry modules appear in the aggregate (10, incl. #25103 interaction)');
	const layout = modules.find(m => m.id === 'layout');
	assert.equal(layout.status, 'partially completed');
	assert.equal(layout.findings, 2);
	assert.ok(layout.reason.includes('CDP styles unavailable'));
	// runtime/a11y enabled but never ran → honest 'not reached' skip.
	const runtime = modules.find(m => m.id === 'runtime');
	assert.ok(['skipped', 'cancelled', 'partially completed', 'failed'].includes(runtime.status), `runtime not silently completed: ${runtime.status}`);
	const functional = modules.find(m => m.id === 'functional');
	assert.equal(functional.status, 'skipped');
	assert.equal(session.domIntelligence.status, 'partially completed');
});

test('markdown + html sections render from the stash and escape content', async () => {
	const env = { QASE_QA_LAYOUT_ANALYSIS: 'true' };
	const session = { id: 'run-3' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env, browser: { engine: 'chromium' } });
	await monitor.init();
	await monitor.phaseCompleted('layout', {
		status: 'completed',
		summary: { properties: 10, elements: 20, findings: 1 },
		findings: [{ id: 'f1', title: 'Overlap <script>alert(1)</script>', severity: 'high', category: 'layout', url: 'https://x.test/', selector: '#a', evidence: '' }],
	});
	await monitor.finish({});

	const md = domIntelligenceMarkdown(session);
	assert.ok(md.includes('## DOM Intelligence Engine'));
	assert.ok(md.includes('CSS & Layout Analysis'));
	assert.ok(md.includes('Completed'));
	// Findings detail lines carry the raw title in markdown (markdown
	// renderer of the app escapes at render time) — but the HTML must escape.
	const html = domIntelligenceHtml(session);
	assert.ok(html.includes('<h2>DOM Intelligence Engine</h2>'));
	assert.ok(!html.includes('<script>alert'));
	assert.ok(!html.includes('</script>'));
});

test('finish is honest when a phase report has failed status', async () => {
	const env = { QASE_QA_LAYOUT_ANALYSIS: 'true' };
	const session = { id: 'run-4' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env, browser: { engine: 'chromium' } });
	await monitor.init();
	await monitor.phaseCompleted('layout', { status: 'failed', errors: ['mutation recorder failed to install'], summary: {}, findings: [] });
	await monitor.finish({});
	assert.equal(session.domIntelligence.status, 'failed');
	const layout = session.domIntelligence.modules.find(m => m.id === 'layout');
	assert.equal(layout.status, 'failed');
	assert.ok(String(layout.reason).includes('mutation recorder failed'));
});

test('bridge never throws into the engine: finish after failed moduleCompleted', async () => {
	const env = { QASE_QA_LAYOUT_ANALYSIS: 'true' };
	const session = { id: 'run-5' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env, browser: {} });
	await monitor.init();
	// Direct orchestrator failure path: completing an unknown module is
	// rejected (ok:false) — never throws — and finish still works.
	const bad = await monitor.orchestrator.moduleCompleted('nonexistent', { status: 'completed' });
	assert.equal(bad.ok, false);
	// finish still works and stashes an aggregate.
	const result = await monitor.finish({});
	assert.ok(result);
	assert.ok(session.domIntelligence.modules.length);
});

test('phaseCompleted ignores modules not enabled in this execution', async () => {
	const env = { QASE_QA_LAYOUT_ANALYSIS: 'true' };
	const session = { id: 'run-6' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env, browser: {} });
	await monitor.init();
	// functional is not enabled — this call must be ignored, not crash.
	const out = await monitor.phaseCompleted('functional', { status: 'completed', summary: {}, findings: [] });
	assert.equal(out, null);
	await monitor.finish({});
	const functional = session.domIntelligence.modules.find(m => m.id === 'functional');
	assert.equal(functional.status, 'skipped');
});

// ---- Phase 09 D (#22753) regression: runtime checks must stay reachable ----
// An earlier Phase 09 D edit accidentally deleted the `case 'runtime':` label
// in moduleOutcomeFromReport, making the runtime diagnostics body dead code
// (totals silently 0). This test pins the runtime check totals.

test('runtime report carries diagnostics totals (case-label regression, #22753)', async () => {
	const env = { QASE_QA_RUNTIME_DIAGNOSTICS: 'true' };
	const session = { id: 'run-rt' };
	const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, env, browser: { engine: 'chromium' } });
	await monitor.init();
	await monitor.phaseCompleted('runtime', {
		status: 'completed',
		summary: { diagnostics: 25, findings: 5 },
		findings: [],
	});
	const result = await monitor.finish({});
	assert.ok(result, 'finish returns the aggregate');
	const runtime = session.domIntelligence.modules.find(m => m.id === 'runtime');
	assert.equal(runtime.status, 'completed');
	// The diagnostics totals MUST be non-zero when the runtime report ran —
	// zero here means the case label was deleted again.
	assert.equal(runtime.checks.total, 25, 'runtime total reflects diagnostics');
	assert.equal(runtime.checks.passed, 20, 'passed = diagnostics - findings');
	assert.equal(runtime.checks.failed, 5, 'failed = findings');
});
