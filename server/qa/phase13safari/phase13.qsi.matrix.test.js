/**
 * Phase 13 Safari QASE integration — QSI consolidated verification matrix
 * (S8, #23587). Verifies the INTEGRATION surfaces built in S1-S7 against
 * the existing app:
 *
 *  - QSI-04  Safari config / availability behavior (S2 surfaces)
 *  - QSI-07  phase-status projection (9-state vocabulary)
 *  - QSI-08  AI test case browser-compatibility classification (S4)
 *  - QSI-10  defect draft only from verified findings (S5 wiring rules)
 *  - QSI-11  screenshot evidence states (S5 card surfaces)
 *  - QSI-12  DOM snapshot viewer open/limits (S6)
 *  - QSI-13  consolidated report embeds the Safari section (S7)
 *  - QSI-14  severity/status filters on the review queue (S7)
 *  - QSI-17  evidence restriction in the viewer (no closed-shadow data)
 *  - QSI-18  permissions: transitions are developer+ only (view layer)
 *  - QSI-19  Chrome regression: unstamped surfaces render nothing
 *
 * Full-browser QSI entries (real Safari WebDriver sessions, run start,
 * module execution against the live app) are the browser-gated suites
 * (safariDefectEngine.webkit.browser.test.js, interactiveDefects.webkit,
 * domStructural.webkit) and the PEC suite — not duplicated here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSafariDefectSectionMarkdown } from '../../report.js';
import { buildSafariDefectReviewQueue } from '../../safari/defect/safariDefectReview.js';
import { classifyBrowserCompatibility, executionBrowserEnvironment } from '../../qa/domTestGen/browserCompatibility.js';
import { safariPhaseStatuses, safariBrowserMetadata, SAFARI_PHASE_DISPLAY_STATUSES } from '../../../public/safariRunProvenance.js';
import { appendDomSnapshotViewer } from '../../../public/domSnapshotViewer.js';
import { appendSafariDefectLadderSection, allowedTransitions } from '../../../public/safariDefectLadderView.js';

/* Minimal factories for the view-layer checks (fake DOM). */
const create = (tag, className, text) => {
	const node = {
		tagName: tag.toUpperCase(), className: className ?? '', textContent: text ?? '', children: [], dataset: {}, hidden: false,
		listeners: {},
		append(...items) { node.children.push(...items.map(i => typeof i === 'string' ? { textContent: i, children: [] } : i)); },
		addEventListener(type, listener) { node.listeners[type] = listener; },
	};
	return node;
};
const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};

test('QSI-04: Safari config — real availability only upgrades with a reachable WebDriver endpoint', async () => {
	const { resolveSafariRealAvailability, resetSafariRealAvailabilityCache } = await import('../../safari/realAvailability.js');
	const env = { QASE_SAFARI_ENABLED: 'true', QASE_SAFARI_WEBDRIVER_URL: 'http://mac-driver.test:4444/' };
	resetSafariRealAvailabilityCache();
	const down = await resolveSafariRealAvailability({ env, force: true, fetchImpl: async () => { throw new Error('refused'); } });
	assert.equal(down.ready, false);
	assert.match(down.reason, /Cannot reach the remote Safari WebDriver endpoint/);
	resetSafariRealAvailabilityCache();
	const up = await resolveSafariRealAvailability({ env, force: true, fetchImpl: async () => ({ ok: true, status: 200 }) });
	assert.equal(up.ready, true);
	assert.match(up.reason, /reachable/);
	resetSafariRealAvailabilityCache();
	const disabled = await resolveSafariRealAvailability({ env: {}, force: true });
	assert.equal(disabled.ready, false);
	assert.match(disabled.reason, /not enabled/);
});

test('QSI-07: phase statuses project the 9-state vocabulary from actual results', () => {
	assert.equal(SAFARI_PHASE_DISPLAY_STATUSES.length, 9);
	const rows = safariPhaseStatuses({
		domIntelligence: { modules: [
			{ id: 'inspection', status: 'completed', checks: { total: 10, passed: 10 } },
			{ id: 'dynamic', status: 'completed', reason: 'layout-shift: no Layout Instability API — geometry approximation used' },
			{ id: 'network', status: 'failed', reason: 'probe timeout' },
			{ id: 'css', status: 'pending' },
		] },
		status: 'done',
	});
	const byModule = new Map(rows.map(row => [row.moduleId, row.status]));
	assert.equal(byModule.get('inspection'), 'Passed');
	assert.equal(byModule.get('dynamic'), 'Completed with Warnings');
	assert.equal(byModule.get('network'), 'Failed');
	assert.equal(byModule.get('css'), 'Queued');
});

test('QSI-08: AI test cases classify safari-specific vs browser-independent honestly', () => {
	assert.equal(classifyBrowserCompatibility({ browserScope: 'webkit' }), 'safari-specific');
	assert.equal(classifyBrowserCompatibility({ browserScope: 'chromium' }), 'engine-scoped');
	assert.equal(classifyBrowserCompatibility({ title: 'Login flow' }), 'browser-independent');
	assert.equal(classifyBrowserCompatibility(null), null);
});

test('QSI-10: defect drafts only exist on Safari-stamped findings; unstamped renders nothing', () => {
	const unstamped = { findings: [{ id: 'f', title: 't', severity: 'low', expected: 'e', actual: 'a' }] };
	assert.equal(buildSafariDefectSectionMarkdown(unstamped), '');
	const body = create('div');
	const out = appendSafariDefectLadderSection(body, create, {
		session: { id: 'r' }, finding: { id: 'f', safariDefect: null }, api: async () => ({}), canAct: true,
	});
	assert.equal(out, undefined);
	assert.equal(body.children.length, 0);
});

test('QSI-11: screenshot evidence states surface in the ladder detail, honest statuses kept', () => {
	const body = create('div');
	appendSafariDefectLadderSection(body, create, {
		session: { id: 'r' },
		finding: {
			id: 'f', safariDefect: { status: 'pending_review', outcome: 'application_defect' },
			evidenceManifest: { entries: [
				{ kind: 'safari-screenshot', status: 'captured', artifactId: 'ART-1' },
				{ kind: 'dom-snapshot', status: 'skipped', reason: 'viewport-only mode' },
			] },
		},
		api: async () => ({}), canAct: true,
	});
	const all = text(body);
	assert.match(all, /safari-screenshot \(captured · ART-1\)/);
	assert.match(all, /dom-snapshot \(skipped\)/);
});

test('QSI-12: DOM snapshot viewer opens with hierarchy and states frame limits', () => {
	const card = create('section');
	appendDomSnapshotViewer(card, create, {
		counts: { documents: 1, elements: 3, discovered: 3 },
		documents: [{ frameId: 'main', title: 'page', elements: [
			{ nodeIndex: 0, parentIndex: null, nodeName: 'html', attributes: {} },
			{ nodeIndex: 1, parentIndex: 0, nodeName: 'button', attributes: { id: 'go' } },
		] }],
	}, { summary: { snapshotId: 'DS-9', capturedAt: 1 } });
	const all = text(card);
	assert.match(all, /DOM snapshot viewer/);
	assert.match(all, /#go/);
	assert.match(all, /not inspectable by any engine/);
});

test('QSI-13: consolidated report embeds the Safari section only for stamped runs', () => {
	const stamped = {
		id: 'r', title: 't', targetUrl: 'https://x.test', createdAt: 1, todos: [], findings: [
			{ id: 'f1', title: 'Dead login button', severity: 'high', expected: 'e', actual: 'a', safariDefect: { status: 'pending_review', outcome: 'application_defect' } },
		], report: { verdict: 'pass' },
	};
	assert.match(buildSafariDefectSectionMarkdown(stamped), /## Safari defect review/);
});

test('QSI-14: severity and status filters narrow the Safari review queue', () => {
	const findings = [
		{ id: 'a', title: 'A', severity: 'high', safariDefect: { status: 'pending_review' } },
		{ id: 'b', title: 'B', severity: 'low', safariDefect: { status: 'confirmed' } },
	];
	assert.equal(buildSafariDefectReviewQueue(findings, { severity: 'high' }).total, 1);
	assert.equal(buildSafariDefectReviewQueue(findings, { status: 'confirmed' }).total, 1);
	assert.equal(buildSafariDefectReviewQueue(findings, { severity: 'high', status: 'confirmed' }).total, 0);
});

test('QSI-17: viewer renders no closed-shadow/cross-origin content as inspected', () => {
	const card = create('section');
	appendDomSnapshotViewer(card, create, {
		counts: { documents: 1, elements: 1, discovered: 1 },
		documents: [{ frameId: 'frame-x', title: 'cross', elements: [{ nodeIndex: 0, parentIndex: null, nodeName: 'html', attributes: {} }] }],
	}, {});
	const all = text(card);
	assert.match(all, /cross-origin frame contents may be limited/);
});

test('QSI-18: permissions — read-only roles see no transition form; developer+ sees one', () => {
	const viewer = create('div');
	appendSafariDefectLadderSection(viewer, create, {
		session: { id: 'r' }, finding: { id: 'f', safariDefect: { status: 'pending_review' } }, api: async () => ({}), canAct: false,
	});
	assert.equal(findAll(viewer, n => n.tagName === 'FORM').length, 0);
	assert.match(text(viewer), /Read-only/);

	const actor = create('div');
	appendSafariDefectLadderSection(actor, create, {
		session: { id: 'r' }, finding: { id: 'f', safariDefect: { status: 'pending_review' } }, api: async () => ({}), canAct: true,
	});
	assert.equal(findAll(actor, n => n.tagName === 'FORM').length, 1);
	// Server-side enforcement mirrors: the frozen ladder allows only valid moves
	assert.deepEqual(allowedTransitions('pending_review'), ['needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate']);
});

test('QSI-19: Chrome regression — Safari metadata and ladder surfaces never fire for Chrome runs', () => {
	const chromeSession = { environmentSnapshot: { browserCode: 'chrome' }, runtimeFacts: { launchedEngineId: 'chromium' }, engine: 'chromium' };
	assert.equal(safariBrowserMetadata(chromeSession).safariProvenance, null);
	assert.equal(safariBrowserMetadata(chromeSession).webdriverStatus, null);
	const env = executionBrowserEnvironment(chromeSession);
	assert.equal(env.safariExecutionLevel, null);
});
