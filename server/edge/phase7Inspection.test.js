/**
 * Edge Phase 07 (#24486) — a11y orchestrator unit tests (fake page/facade).
 *
 * HONESTY: fake pages/engines are labeled fakes — no Edge behavior claimed
 * here; live validation lives in phase7Inspection.edge.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EDGE_A11Y_CATEGORIES,
	createEdgeA11yCdpAdapter,
	resolveEdgeA11yAxeTags,
	validateEdgeA11yScanRequest,
	tagEdgeProvenance,
	runEdgePhase7A11yInspection,
} from './phase7Inspection.js';

/* ── request validation ───────────────────────────────────────────────── */

test('categories: full scan when none requested', () => {
	const plan = validateEdgeA11yScanRequest({});
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.categories, [...EDGE_A11Y_CATEGORIES]);
	assert.equal(plan.check, null);
});

test('categories: subset normalizes and dedupes', () => {
	const plan = validateEdgeA11yScanRequest({ categories: ['Contrast', 'contrast', ' names '] });
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.categories, ['contrast', 'names']);
});

test('categories: unknown category → honest 422-style failure', () => {
	const plan = validateEdgeA11yScanRequest({ categories: ['contrast', 'nonsense'] });
	assert.equal(plan.ok, false);
	assert.equal(plan.code, 'EDGE_PHASE7_INVALID_CATEGORIES');
	assert.match(plan.reason, /nonsense/);
});

test('check: single rerun normalizes; unknown check fails honestly', () => {
	const ok = validateEdgeA11yScanRequest({ check: 'Contrast' });
	assert.equal(ok.ok, true);
	assert.deepEqual(ok.categories, ['contrast']);
	const bad = validateEdgeA11yScanRequest({ check: 'nope' });
	assert.equal(bad.ok, false);
	assert.equal(bad.code, 'EDGE_PHASE7_INVALID_CHECK');
});

/* ── axe tags ──────────────────────────────────────────────────────────── */

test('axe tags: AA default, AAA only explicit, env override, explicit list wins', () => {
	assert.match(resolveEdgeA11yAxeTags({ env: {} }).join(','), /wcag2aa/);
	assert.match(resolveEdgeA11yAxeTags({ wcagLevel: 'AAA', env: {} }).join(','), /wcag2aaa/);
	assert.match(resolveEdgeA11yAxeTags({ wcagLevel: 'A', env: {} }).join(','), /wcag2a(?!a)/);
	assert.deepEqual(resolveEdgeA11yAxeTags({ axeTags: ['color-contrast'], env: {} }), ['color-contrast']);
});

/* ── CDP adapter ───────────────────────────────────────────────────────── */

test('cdp adapter: supported() honest for SUPPORTED / UNSUPPORTED / UNKNOWN / absent', () => {
	const okService = { send: async () => ({ ok: true, result: {} }), capability: () => ({ area: 'Accessibility', status: 'SUPPORTED' }) };
	assert.deepEqual(createEdgeA11yCdpAdapter(okService).supported(), { supported: true });
	const unsupported = { send: async () => ({ ok: true }), capability: () => ({ area: 'Accessibility', status: 'UNSUPPORTED', reason: 'probed unsupported' }) };
	assert.equal(createEdgeA11yCdpAdapter(unsupported).supported().supported, false);
	assert.match(createEdgeA11yCdpAdapter(unsupported).supported().reason, /probed unsupported/);
	const unknown = { send: async () => ({ ok: true }), capability: () => ({ area: 'Accessibility', status: 'UNKNOWN', reason: 'not probed' }) };
	assert.equal(createEdgeA11yCdpAdapter(unknown).supported().supported, false);
	assert.equal(createEdgeA11yCdpAdapter(null), null);
	assert.equal(createEdgeA11yCdpAdapter({}), null);
});

test('cdp adapter: sendCommand maps ok/unsupported/thrown to the engine contract', async () => {
	const service = {
		send: async (method, params) => method === 'Accessibility.getFullAXTree'
			? { ok: true, result: { nodes: [{ nodeId: 1 }] } }
			: { ok: false, unsupported: true, reason: 'no such domain' },
		capability: () => ({ status: 'SUPPORTED' }),
	};
	const adapter = createEdgeA11yCdpAdapter(service);
	const page = {};
	const tree = await adapter.sendCommand(page, 'Accessibility.getFullAXTree', {}, { timeoutMs: 10000 });
	assert.deepEqual(tree, { nodes: [{ nodeId: 1 }] });
	const blocked = await adapter.sendCommand(page, 'Some.Other', {});
	assert.deepEqual(blocked, { unsupported: true, reason: 'no such domain' });
	const throwing = createEdgeA11yCdpAdapter({ send: async () => { throw new Error('wire dead'); }, capability: () => ({ status: 'SUPPORTED' }) });
	const failed = await throwing.sendCommand(page, 'X', {});
	assert.match(failed.error.message, /wire dead/);
});

/* ── provenance tagging ────────────────────────────────────────────────── */

test('provenance: playwright findings gain edge-playwright; others untouched', () => {
	const out = tagEdgeProvenance([
		{ rule: 'a', data: { sources: ['playwright'] } },
		{ rule: 'b', data: { sources: ['axe'] } },
		{ rule: 'c', data: { sources: ['playwright', 'edge-playwright'] } },
		{ rule: 'd', data: {} },
	]);
	assert.deepEqual(out[0].data.sources, ['playwright', 'edge-playwright']);
	assert.deepEqual(out[1].data.sources, ['axe']);
	assert.deepEqual(out[2].data.sources, ['playwright', 'edge-playwright']);
	assert.deepEqual(out[3].data, {});
});

test('classify (regression): edge-playwright token earns verified_violation for keyboard.trap', async () => {
	const { classifyFindings } = await import('../qa/accessibility/classify.js');
	const [out] = classifyFindings([{
		rule: 'keyboard.trap',
		data: { ruleId: 'keyboard.trap', sources: ['edge-playwright'] },
	}]);
	assert.equal(out.classification, 'verified_violation');
	assert.equal(out.severity, 'critical');
	const [axe] = classifyFindings([{ rule: 'x', data: { ruleId: 'x', sources: ['axe'], axeStatus: 'violations' } }]);
	assert.equal(axe.classification, 'potential_violation');
});

/* ── fake page harness ─────────────────────────────────────────────────── */

function fakePage({ evaluateResults = {}, evaluateImpl = null, axe = true } = {}) {
	const calls = { evaluate: 0, screenshots: 0, addScriptTag: 0 };
	const keyboard = {
		press: async () => { calls.evaluate += 0; return true; },
	};
	const page = {
		url: () => 'http://fixture.test/page',
		title: () => 'fixture',
		keyboard,
		evaluate: async (script) => {
			calls.evaluate += 1;
			if (evaluateImpl) return evaluateImpl(String(script), calls);
			const source = String(script);
			if (source.includes('getFullAXTree')) return { nodes: [] };
			if (source.includes('axe.run')) return axeResults();
			return evaluateResults.default ?? { ok: true, records: [], restrictions: [], documentUrl: 'http://fixture.test/page' };
		},
		addScriptTag: async ({ path } = {}) => { calls.addScriptTag += 1; if (!axe) throw new Error('injection blocked (test)'); return { path }; },
		screenshot: async () => { calls.screenshots += 1; return Buffer.from('jpeg-bytes'); },
	};
	return { page, calls };
}

function axeResults() {
	return {
		testEngine: { name: 'axe-core', version: '4.14.1' },
		violations: [{
			id: 'image-alt', impact: 'serious', help: 'Images must have alt',
			helpUrl: 'https://deque.com/x', tags: ['cat.text-alternatives', 'wcag2a', 'wcag111', 'wcag21a'],
			nodes: [{ target: ['img'], html: '<img src="x.jpg">' }],
		}],
		incomplete: [], passes: [],
	};
}

function fakeEdgeLayer({ page, record } = {}) {
	return {
		session: async () => record,
		pageForSession: async () => page,
		attachCdp: async () => null, // honest: no CDP in the unit harness
	};
}

const RECORD = {
	status: 'ACTIVE', sessionId: 'sess-1',
	browserName: 'Microsoft Edge', browserVersion: '124.0.2478.67', browserChannel: 'stable',
};

/* ── orchestrator honest failure paths ─────────────────────────────────── */

test('no live session → honest failed report with code', async () => {
	const report = await runEdgePhase7A11yInspection({ edgeLayer: { session: async () => null, pageForSession: async () => null }, sessionId: 'missing' });
	assert.equal(report.executed, false);
	assert.equal(report.status, 'failed');
	assert.equal(report.code, 'EDGE_PHASE7_SESSION_NOT_FOUND');
	assert.equal(report.phase7, null);
});

test('page without evaluate → honest failure', async () => {
	const report = await runEdgePhase7A11yInspection({ page: {} });
	assert.equal(report.status, 'failed');
	assert.match(report.reason, /evaluate/);
});

test('invalid axe tags → refused scan (never zero rules silently)', async () => {
	const { page } = fakePage();
	const report = await runEdgePhase7A11yInspection({ edgeLayer: fakeEdgeLayer({ page, record: RECORD }), sessionId: 'sess-1', axeTags: ['not-a-real-tag'] });
	assert.equal(report.status, 'failed');
	assert.equal(report.code, 'EDGE_PHASE7_INVALID_AXE_TAGS');
	assert.match(report.reason, /zero rules/);
});

/* ── subset scan composition ───────────────────────────────────────────── */

test('subset scan: categories=[contrast] runs only the contrast extension (mapped records required)', async () => {
	const { page, calls } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['contrast'], env: {} });
	assert.equal(report.executed !== false, true, `unexpected failure: ${report.code} ${report.reason}`);
	assert.equal(report.phase7.mode, 'categories');
	assert.deepEqual(report.phase7.categories, ['contrast']);
	assert.equal(report.edge.provenance, 'real-microsoft-edge-playwright');
	assert.equal(report.edge.browserVersion, '124.0.2478.67');
	// The extraction script ran (in-page a11y extraction for the mapper).
	assert.ok(calls.evaluate >= 1, 'in-page extraction expected');
	// Only contrast-adjacent checks are present — axe/keyboard/landmarks ABSENT
	// (honest subset, never counted as passed).
	assert.ok(report.phase7.checks.contrast, 'contrast check present');
	assert.equal(report.phase7.checks.axe, undefined);
	assert.equal(report.phase7.checks.keyboard, undefined);
	assert.equal(report.phase7.checks.landmarks, undefined);
});

test('subset scan: keyboard disabled via env → skipped with honest reason', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['keyboard'], env: { QASE_A11Y_KEYBOARD: 'false' } });
	assert.equal(report.phase7.checks.keyboard.status, 'skipped');
	assert.match(report.phase7.checks.keyboard.issues[0].reason, /Not Executed/);
	assert.equal(report.phase7.checks['keyboard-activation'], undefined);
	assert.equal(report.phase7.summary.checksExecuted, 0);
	assert.equal(report.phase7.summary.checksBlocked, 1);
});

test('subset scan: check rerun (single check) uses the same composition', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', check: 'names', env: {} });
	assert.equal(report.phase7.mode, 'check-rerun');
	assert.equal(report.phase7.check, 'names');
	assert.ok(report.phase7.checks.names);
});

test('subset scan: DOM extraction failure marks static checks failed honestly', async () => {
	const { page } = fakePage({ evaluateImpl: () => { throw new Error('DOM gone'); } });
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['headings'], env: {} });
	assert.equal(report.status, 'failed');
	assert.match(report.phase7.checks.headings.issues[0].reason, /DOM inventory unavailable/);
});

/* ── screenshot budget honesty ─────────────────────────────────────────── */

function findingStore() {
	return null; // no artifact store by default
}

test('screenshot evidence: no artifact store → honest unsupported, never placeholders', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['aria'], env: {} });
	assert.equal(report.phase7.screenshots.supported, false);
	assert.match(report.phase7.screenshots.reason, /never placeholder/);
});

test('screenshot evidence: budget cap leaves honest line, budget 0 captures nothing', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const artifactStore = {
		save: (session, meta) => ({ artifactId: `ART-TEST${String(Math.random()).slice(2, 8)}`, ...meta }),
	};
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['aria'], env: {}, artifactStore, screenshotBudget: 0 });
	assert.equal(report.phase7.screenshots.captured, 0);
	for (const finding of report.phase7.findings) {
		assert.equal(finding.screenshotArtifactId, undefined);
	}
});

test('screenshot evidence: capture failure → honest line, no artifact id', async () => {
	const { page } = fakePage();
	page.screenshot = async () => { throw new Error('capture blocked (test)'); };
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const artifactStore = { save: () => ({ artifactId: 'ART-X1' }) };
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['aria'], env: {}, artifactStore });
	// findings may be empty on the fake page; the contract is: any finding
	// that failed capture carries screenshotEvidence, never an id.
	for (const finding of report.phase7.findings) {
		assert.ok(!finding.screenshotArtifactId);
		if (finding.screenshotEvidence) assert.match(finding.screenshotEvidence, /capture failed/);
	}
	assert.equal(report.phase7.screenshots.captured, 0);
});

/* ── runStore commit seam ──────────────────────────────────────────────── */

test('runStore commit: dom-inspection accessibility-scan phase 7 with Edge identity', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const commits = [];
	const runStore = {
		commit: async (session, kind, payload) => { commits.push({ session, kind, payload }); },
	};
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['contrast'], env: {}, runStore });
	assert.equal(commits.length, 1);
	assert.equal(commits[0].kind, 'dom-inspection');
	assert.equal(commits[0].payload.kind, 'accessibility-scan');
	assert.equal(commits[0].payload.phase, 7);
	assert.equal(commits[0].payload.identity.browser, 'Microsoft Edge');
	assert.equal(commits[0].payload.inspectionId, report.inspectionId);
});

test('runStore failure never breaks the scan', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const runStore = { commit: async () => { throw new Error('store down'); } };
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['contrast'], env: {}, runStore });
	assert.notEqual(report.status, 'failed');
});

/* ── honesty contracts on the report shape ─────────────────────────────── */

test('report: summary severity vocabulary separate from WCAG level and axe impact; no conformance claim', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['contrast'], env: {} });
	const summary = report.phase7.summary;
	assert.deepEqual(Object.keys(summary.bySeverity), ['critical', 'high', 'medium', 'low', 'informational']);
	assert.ok(report.phase7.noConformanceClaim.includes('NOT a certification'));
	for (const finding of report.phase7.findings) {
		assert.ok(!['A', 'AA', 'AAA'].includes(finding.severity), 'severity must never be a WCAG level');
		if (finding.data?.axeImpact) assert.ok(finding.severity !== finding.data.axeImpact, 'severity is not a copy of axe impact');
	}
	assert.ok(report.phase7.treeCapability);
	// no CDP in the unit harness → honest unsupported
	assert.equal(report.phase7.treeCapability.supported, false);
});

test('report: keyboard evidence records the Escape limitation honestly', async () => {
	const { page } = fakePage();
	const layer = fakeEdgeLayer({ page, record: RECORD });
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['keyboard'], env: {} });
	const evidence = report.phase7.keyboardEvidence;
	assert.ok(evidence);
	assert.equal(evidence.source, 'playwright-real-keys');
	if (evidence.activation) assert.equal(evidence.activation.escapeTested, false);
});

test('report: cdp=false skips attach entirely (honest, no CDP claims)', async () => {
	const { page } = fakePage();
	let attached = 0;
	const layer = {
		session: async () => RECORD,
		pageForSession: async () => page,
		attachCdp: async () => { attached += 1; return null; },
	};
	const report = await runEdgePhase7A11yInspection({ edgeLayer: layer, sessionId: 'sess-1', categories: ['contrast'], env: {}, cdp: false });
	assert.equal(attached, 0);
	assert.equal(report.phase7.treeCapability.supported, false);
});
