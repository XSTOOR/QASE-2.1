/**
 * Phase 3 (#25116): a11y findings routing + dead-key fix — unit coverage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { phaseOutputsFromSession } from '../domIntelligence/bugDetection.js';
import { attachAccessibilityMonitor, accessibilityEnabled } from './accessibilityBridge.js';

const QA_FINDING = { source: 'a11y', detector: 'a11y.heading-skip', category: 'accessibility', severity: 'high', confidence: 0.85, title: 'Heading level skipped', url: 'https://example.test/page', selector: 'h3', data: { key: 'fp-1', ignoreSelector: true, ruleId: 'heading-skip' } };

function fakeSession(mode = 'sqa') {
	return { id: 'sess-phase3', mode, targetUrl: 'https://example.test/', domIntelPhaseReports: {} };
}

test('phase 3: dead-key — bugDetection reads session.accessibilityAnalysis (channel live)', () => {
	const session = fakeSession();
	session.accessibilityAnalysis = { status: 'completed', url: 'https://example.test/', findings: [QA_FINDING] };
	const outputs = phaseOutputsFromSession({ session, bridges: {}, reports: {} });
	const a11y = outputs.find(o => o.source === 'a11y-engine');
	assert.ok(a11y, 'a11y-engine channel present');
	assert.equal(a11y.findings.length, 1);
	assert.equal(a11y.findings[0].detector, 'a11y.heading-skip');
});

test('phase 3: bridge report rows carry candidate arrays (harvestable), not just counts', () => {
	const session = fakeSession();
	session.domIntelPhaseReports.a11y = [{ url: 'https://example.test/', status: 'completed', findings: 1, candidates: [QA_FINDING] }];
	const outputs = phaseOutputsFromSession({ session, bridges: {}, reports: session.domIntelPhaseReports });
	const bridgeChannel = outputs.find(o => o.source === 'a11y-bridge');
	assert.ok(bridgeChannel, 'a11y-bridge channel present');
	assert.equal(bridgeChannel.findings.length, 1);
	assert.equal(bridgeChannel.findings[0].data.key, 'fp-1');
});

test('phase 3: edgeA11y + safariA11y harvest channels are additive', () => {
	const session = fakeSession();
	const edgeRow = { ...QA_FINDING, detector: 'a11y.contrast.text_insufficient', data: { ...QA_FINDING.data, key: 'edge-fp' } };
	const safariRow = { ...QA_FINDING, detector: 'a11y.dialog.name_missing', data: { ...QA_FINDING.data, key: 'safari-fp' } };
	session.domIntelPhaseReports.edgeA11y = [{ findings: [edgeRow] }];
	session.domIntelPhaseReports.safariA11y = [{ findings: [safariRow] }];
	const outputs = phaseOutputsFromSession({ session, bridges: {}, reports: session.domIntelPhaseReports });
	const edge = outputs.find(o => o.source === 'edge-a11y');
	const safari = outputs.find(o => o.source === 'safari-a11y');
	assert.ok(edge && safari, 'both new channels present');
	assert.equal(edge.findings[0].data.key, 'edge-fp');
	assert.equal(safari.findings[0].data.key, 'safari-fp');
});

test('phase 3: absent a11y channels change nothing (additive contract)', () => {
	const session = fakeSession();
	const outputs = phaseOutputsFromSession({ session, bridges: {}, reports: {} });
	assert.equal(outputs.find(o => String(o.source).includes('a11y')), undefined, 'no a11y channels when nothing stashed');
});

test('phase 3: bridge monitor accessors start empty and stats are honest', () => {
	const runStore = { commit: async () => {} };
	const session = fakeSession();
	const bridge = attachAccessibilityMonitor({
		enabled: true,
		session,
		runStore,
		browser: {},
		env: {},
		options: { executorPathActive: false }
	});
	assert.ok(bridge, 'bridge attached');
	assert.deepEqual(bridge.reports(), [], 'no reports before capture');
	assert.deepEqual(bridge.candidates(), [], 'no candidates before capture');
	const stats = bridge.stats();
	assert.equal(stats.cycles, 0);
	assert.equal(stats.candidates, 0);
	assert.equal(stats.version, '1.1.0');
});

test('phase 3: accessibilityEnabled literal-true-only flags unchanged', () => {
	assert.equal(accessibilityEnabled({ QASE_SQA_ACCESSIBILITY_ANALYSIS: 'true' }, 'sqa'), true);
	assert.equal(accessibilityEnabled({ QASE_SQA_ACCESSIBILITY_ANALYSIS: 'false' }, 'sqa'), false);
	assert.equal(accessibilityEnabled({}, 'sqa'), false);
	assert.equal(accessibilityEnabled({ QASE_FOUNDER_ACCESSIBILITY_ANALYSIS: 'true' }, 'founder'), true);
	assert.equal(accessibilityEnabled({ QASE_QA_ACCESSIBILITY_ANALYSIS: 'true' }, 'qa'), true);
});

test('phase 3 WARN-1 regression: sync (non-promise) artifactStore does not break the scan', async () => {
	// The LOCAL artifact store's save() returns a plain object (synchronous).
	// Round-1 bug: the bridge called .catch() on it → whole scan failed.
	const { runAccessibilityAnalysis } = await import('./engine.js');
	const session = { id: 'sess-sync', mode: 'sqa', targetUrl: 'https://example.test/' };
	const savedTypes = [];
	const syncStore = {
		save: (s, payload) => { savedTypes.push(payload.type); return { artifactId: `art-${savedTypes.length}`, fileName: payload.fileName }; }
	};
	const rawRecords = [
		{ elementId: 1, parentElementId: null, depth: 0, tagName: 'h1', elementType: 'heading', attributes: {}, directText: 'Title', state: { visible: true }, computed: { display: 'block' } },
		{ elementId: 2, parentElementId: null, depth: 0, tagName: 'h3', elementType: 'heading', attributes: {}, directText: 'Skipped', state: { visible: true }, computed: { display: 'block' } },
	];
	const fakePage = {
		url: () => 'https://example.test/',
		isClosed: () => false,
		evaluate: async () => ({ records: rawRecords, stopped: null, limit: 20000, nodeCount: 2, remaining: 0 }),
		screenshot: async () => Buffer.from('jpeg'),
		waitForTimeout: async () => {},
		ariaSnapshot: async () => 'h1 "Title"\nh3 "Skipped"',
	};
	const report = await runAccessibilityAnalysis({
		session,
		runStore: { commit: async () => {} },
		page: fakePage,
		env: { QASE_A11Y_KEYBOARD: 'false', QASE_A11Y_AXE: 'false' },
		artifactStore: syncStore
	});
	assert.notEqual(report.status, 'failed', `scan failed: ${report.error}`);
	assert.ok(report.candidates.length > 0, 'candidates produced');
	assert.ok(savedTypes.includes('document'), 'audit document artifact saved');
	// WARN-2: the session key carries the CANDIDATE shape (data.key + ignoreSelector)
	const keyFindings = session.accessibilityAnalysis?.findings ?? [];
	assert.equal(keyFindings.length, report.candidates.length, 'session key stores candidate rows');
	assert.ok(keyFindings[0]?.data?.ignoreSelector === true, 'merge-key semantics on the session key');
	// Phase 5 (#25217, review WARN): scan identity on the report + session
	// stash — the production writer must carry scanId/durationMs/ruleTags/
	// timestamp, not the pre-fix {status,url,summary,findings,ts} shape, or
	// the report section / API projection degrade to nulls.
	assert.ok(report.scanId, 'report carries scanId');
	assert.equal(typeof report.durationMs, 'number');
	assert.equal(session.accessibilityAnalysis.scanId, report.scanId, 'session stash scanId matches report');
	assert.ok(Array.isArray(session.accessibilityAnalysis.ruleTags), 'stash carries ruleTags');
	assert.ok(session.accessibilityAnalysis.timestamp, 'stash carries timestamp');
});
