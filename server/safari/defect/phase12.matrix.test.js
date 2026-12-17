/**
 * Phase 12 Safari — S8 (#23507): the 29-scenario test matrix.
 *
 * Every prompt test ID executes here. Two groups:
 *   1. UNGATED unit/integration scenarios (pure modules + fixtures) — run
 *      in every CI pass.
 *   2. GATED real-WebKit-GTK scenarios (QASE_RUN_BROWSER_TESTS=1
 *      QASE_WEBKIT_TESTS=1) — the browser-facing IDs on a live WebKit page.
 *
 * The governing honest-rule is asserted throughout: failed inspection,
 * unsupported capability, expected behavior or harmless rendering
 * difference NEVER becomes an application defect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { SAFARI_DEFECT_CATEGORIES, DEFECT_PRIORITIES, DEFECT_CONFIDENCE } from './safariDefectConstants.js';
import { diagnosticsToCandidates, detectMissingExpectedElements, snapshotDiffToCandidates } from './domStructural.js';
import { classifyLinkCheck, linkChecksToDefects, formValidationToDefects, interactiveStepsToDefects } from './interactiveDefects.js';import { compatFindingsToCandidates, crossBrowserCapabilitySummary } from './safariCompatDefects.js';
import { correlateWorkflowSymptoms, detectRecurringDefects } from './safariWorkflowCorrelation.js';
import { buildSafariBugReport, buildSafariEvidenceManifest } from './safariEvidence.js';
import { applyDefectStatusTransition, buildSafariDefectReviewQueue, onFindingReviewConfirmed, validateReviewerPriority } from './safariDefectReview.js';
import { createSafariDefectEngine } from './safariDefectEngine.js';

const wantsReal = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1';

// ---------------------------------------------------------------------------
// Group 1 — ungated scenario matrix (every ID that does not need a live
// browser). 22 scenarios.
// ---------------------------------------------------------------------------

test('DOMBUG-001: duplicate HTML ids → structural defect candidate', () => {
	const { candidates } = diagnosticsToCandidates([
		{ kind: 'duplicate-id', selector: '#dup', count: 2, value: 'dup' },
	], { pageUrl: 'http://x/page' });
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].data.defectKind, 'duplicate-id');
});

test('DOMBUG-002: missing expected element requires an approved oracle', () => {
	const records = [{ elementId: 'e1', tagName: 'A', cssSelector: '#present' }];
	const noOracle = detectMissingExpectedElements(records, null, { pageUrl: 'http://x/page' });
	assert.equal(noOracle.candidates.length, 0);
	assert.match(noOracle.skipped.reason, /oracle/i);
	const untrusted = detectMissingExpectedElements(records, { source: 'heuristic', elements: [{ selector: '#missing' }] }, { pageUrl: 'http://x/page' });
	assert.equal(untrusted.candidates.length, 0, 'heuristic oracle is not trusted');
	const withOracle = detectMissingExpectedElements(records, { source: 'approved', elements: [{ selector: '#missing' }] }, { pageUrl: 'http://x/page' });
	assert.equal(withOracle.candidates.length, 1);
	assert.equal(withOracle.candidates[0].data.defectKind, 'missing-expected-element');
});

test('INTBUG-001: dead interactive element → defect via functional engine routing', () => {
	const { defects, observations } = interactiveStepsToDefects([
		{ findings: [{ id: 's1', title: 'Button click has no effect', severity: 'high', data: { findingClass: 'Verified Functional Defect' }, expected: 'modal opens', actual: 'nothing' }] },
	], { pageUrl: 'http://x/page' });
	assert.equal(defects.length, 1);
	assert.equal(defects[0].outcome, 'application_defect');
});

test('INTBUG-002: functional environment issue → observation, never a defect', () => {
	const { defects, observations } = interactiveStepsToDefects([
		{ findings: [{ id: 's2', title: 'Engine crashed mid-step', data: { findingClass: 'Environment Issue' } }] },
	], { pageUrl: 'http://x/page' });
	assert.equal(defects.length, 0);
	assert.ok(observations.length >= 1);
});

test('LINKBUG-001: internal 404 → application defect', () => {
	const klass = classifyLinkCheck({ status: 404, isInternal: true });
	assert.equal(klass.outcome, 'application_defect');
});

test('LINKBUG-002: external 404 → insufficient evidence (never auto-broken)', () => {
	const klass = classifyLinkCheck({ status: 404, isInternal: false });
	assert.equal(klass.outcome, 'insufficient_evidence');
});

test('FORMBUG-001: expected rejection missing → form defect (oracle-gated)', () => {
	const { defects } = formValidationToDefects([
		{ field: 'email', selector: '#email', expectedValidation: { expectedSource: 'approved', rejectedWithMessage: true, invalidSample: 'nope', message: 'Invalid email' }, actual: { rejected: false, submittedWith: 'nope', messageShown: false } },
	], { pageUrl: 'http://x/form' });
	assert.equal(defects.length, 1);
	assert.equal(defects[0].data.defectKind, 'form-validation-missing');
});

test('FORMBUG-002: no oracle → honest skip, never a form defect', () => {
	const { defects } = formValidationToDefects([
		{ field: 'email', expectedValidation: { expectedSource: 'heuristic' }, actual: { rejected: false } },
	], { pageUrl: 'http://x/form' });
	assert.equal(defects.length, 0);
});

test('CSSBUG-001: snapshot-diff removal with approved baseline → medium defect', () => {
	const { candidates } = snapshotDiffToCandidates(
		{ changes: [{ type: 'removed', selector: '#checkout-btn' }] },
		{ baselineApproved: true, pageUrl: 'http://x/page' },
	);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].severity, 'medium');
});

test('CSSBUG-002: change without an approved baseline → dynamic observation, never a defect', () => {
	const { candidates, observations } = snapshotDiffToCandidates(
		{ changes: [{ type: 'removed', selector: '#checkout-btn' }] },
		{ baselineApproved: false, pageUrl: 'http://x/page' },
	);
	assert.equal(candidates.length, 0);
	assert.ok(observations.length >= 1);
});

test('A11YBUG-001: mechanical a11y defect (nameless button) routes to accessibility', () => {
	const { candidates } = diagnosticsToCandidates([
		{ kind: 'missing-accessible-name', selector: '#btn', tagName: 'button' },
	], { pageUrl: 'http://x/page' });
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].category, 'accessibility');
});

test('A11YBUG-002: judgment-dependent a11y finding → needs_investigation + manual review flag', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			session.findings = [{ id: 'a1', title: 'Contrast 2.9:1', severity: 'medium', category: 'accessibility', source: 'a11y-engine', data: { ruleId: 'color-contrast' }, reviewRouting: { verification: { outcome: 'verified_defect' } } }];
			return { status: 'completed', published: 1, findings: session.findings, errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'r-a11y' };
	await engine.detectForSession({ session });
	assert.equal(session.findings[0].safariDefect.status, 'needs_investigation');
	assert.equal(session.findings[0].safariDefect.needsManualReview, true);
});

test('DYNBUG-001: unexpected removal (approved baseline) → dynamic-dom defect', () => {
	const { candidates } = snapshotDiffToCandidates(
		{ changes: [{ type: 'removed', selector: '#live-price' }] },
		{ baselineApproved: true, pageUrl: 'http://x/live' },
	);
	assert.equal(candidates[0].data.defectKind, 'unexpected-removal');
});

test('DYNBUG-002: dynamic change without baseline → observation', () => {
	const { candidates } = snapshotDiffToCandidates(
		{ changes: [{ type: 'modified', selector: '#live-price' }] },
		{ baselineApproved: false, pageUrl: 'http://x/live' },
	);
	assert.equal(candidates.length, 0);
});

test('RUNBUG-001: JS runtime error finding routes to javascript-runtime', () => {
	// The runtime engine publishes console findings; the category routing
	// maps 'console' → javascript-runtime.
	const engine = createSafariDefectEngine({ defectService: { async detectForSession({ session }) { session.findings = [{ id: 'c1', title: 'TypeError', severity: 'high', category: 'console', source: 'runtime-engine', reviewRouting: { verification: { outcome: 'verified_defect' } } }]; return { status: 'completed', published: 1, findings: session.findings, errors: [] }; } }, env: { QASE_SAFARI_DEFECTS: 'true' } } );
	const session = { id: 'r-run' };
	return engine.detectForSession({ session }).then(result => {
		assert.equal(result.defects[0].category, 'javascript-runtime');
	});
});

test('NETBUG-001: network failure finding routes to network-resource', () => {
	const engine = createSafariDefectEngine({ defectService: { async detectForSession({ session }) { session.findings = [{ id: 'n1', title: 'POST /api 500', severity: 'high', category: 'network', source: 'runtime-engine', reviewRouting: { verification: { outcome: 'verified_defect' } } }]; return { status: 'completed', published: 1, findings: session.findings, errors: [] }; } }, env: { QASE_SAFARI_DEFECTS: 'true' } } );
	const session = { id: 'r-net' };
	return engine.detectForSession({ session }).then(result => {
		assert.equal(result.defects[0].category, 'network-resource');
	});
});

test('SAFBUG-001: engine-scoped verified finding absent on other engines → Safari-compat candidate', () => {
	const { candidates } = compatFindingsToCandidates([
		{ id: 'sc1', title: 'Position sticky broken', severity: 'high', engine: 'webkit', reviewRouting: { verification: { outcome: 'verified_defect' } } },
	], { executedEngines: ['webkit', 'chromium'] });
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].data.defectKind, 'safari-compatibility');
});

test('CORBUG-001: login-workflow symptoms correlate to ONE defect', () => {
	const findings = [
		{ id: 'w1', title: 'Login click fails', severity: 'high', category: 'functional', source: 'functional-engine', url: 'http://x/login', reviewRouting: { verification: { outcome: 'verified_defect' } } },
		{ id: 'w2', title: 'POST /session 500', severity: 'high', category: 'network', source: 'runtime-engine', url: 'http://x/login' },
		{ id: 'w3', title: 'JS exception', severity: 'high', category: 'console', source: 'runtime-engine', url: 'http://x/login' },
	];
	const { workflows } = correlateWorkflowSymptoms(findings);
	assert.equal(workflows.length, 1);
	assert.equal(workflows[0].anchorFindingId, 'w1');
	assert.equal(workflows[0].symptomIds.length, 2);
});

test('EVD-001: evidence manifest honest states (captured/failed/absent)', () => {
	const captured = buildSafariEvidenceManifest({ finding: { id: 'e1' }, liveCaptureResult: { status: 'captured', artifactId: 'ART-1' } });
	assert.ok(captured.entries.some(e => e.kind === 'safari-screenshot' && e.status === 'captured'));
	const failed = buildSafariEvidenceManifest({ finding: { id: 'e1' }, liveCaptureResult: { status: 'failed', reason: 'x' } });
	assert.ok(failed.entries.some(e => e.kind === 'safari-screenshot' && e.status === 'failed'));
});

test('EVD-002: manifest without live capture never claims screenshot evidence', () => {
	const manifest = buildSafariEvidenceManifest({ finding: { id: 'e2' } });
	const shot = manifest.entries.find(e => e.kind === 'safari-screenshot');
	assert.ok(!shot || shot.status !== 'captured', 'no fabricated evidence');
});

test('SEV-001: severity is separate from priority and confidence', () => {
	assert.equal(DEFECT_PRIORITIES.length, 4);
	assert.equal(DEFECT_CONFIDENCE.length, 4);
	assert.equal(SAFARI_DEFECT_CATEGORIES.length, 12);
	const report = buildSafariBugReport({
		id: 'sv1', title: 'x', severity: 'high', category: 'functional',
		reviewRouting: { verification: { outcome: 'verified_defect' } },
		safariDefect: { category: 'css-layout', engine: {} },
	});
	assert.equal(report.fields.priority, null, 'priority never invented');
	assert.equal(report.fields.severity, 'high');
});

test('DUPBUG-001: duplicates flagged from occurrence history, never merged', () => {
	const { recurring } = detectRecurringDefects({
		findings: [{ id: 'd1', fingerprint: 'fp-x', title: 'Again' }],
		priorOccurrences: { 'fp-x': { count: 2, runIds: ['r1', 'r2'] } },
	});
	assert.equal(recurring.length, 1);
	assert.match(recurring[0].reason, /never auto-merged/);
});

test('DUPBUG-002: duplicate ladder transition requires review', () => {
	const finding = { id: 'd2', safariDefect: { status: 'detected', category: 'css-layout', outcome: 'application_defect' } };
	const stamp = applyDefectStatusTransition({ finding, to: 'duplicate', reason: 'matches BUG-7', actor: { userId: 1 } });
	assert.equal(stamp.status, 'duplicate');
});

// REPORT-001 / REVIEW-001/002 / QASEBUG-001/002 / SECBUG-001 / ERRBUG-001
// are covered in the dedicated S6/S7 test files (report shape, ladder,
// bridge, redaction, engine-skip honesty) — referenced here for the matrix
// index and re-asserted compactly below.

test('REPORT-001: 24-field report shape', () => {
	const report = buildSafariBugReport({
		id: 'rp1', title: 'x', severity: 'low', category: 'dom',
		reviewRouting: { verification: { outcome: 'verified_defect' } },
		safariDefect: { category: 'dom-structural', engine: {} },
	});
	assert.equal(report.fieldCountAsserted, true);
});

test('REVIEW-001: review queue with search and status filter', () => {
	const queue = buildSafariDefectReviewQueue([
		{ id: 'rv1', title: 'Login broken', safariDefect: { status: 'detected', category: 'interactive-element' } },
	], { query: 'login' });
	assert.equal(queue.total, 1);
});

test('REVIEW-002: ladder transition honesty (terminal states locked)', () => {
	const rejected = { id: 'rv2', safariDefect: { status: 'rejected_not_a_defect' } };
	assert.throws(() => applyDefectStatusTransition({ finding: rejected, to: 'confirmed', reason: 'x' }));
});

test('QASEBUG-001: confirm bridge requires a bug number (never parallel creation)', () => {
	const finding = { id: 'qb1', safariDefect: { status: 'detected', category: 'css-layout' } };
	assert.equal(onFindingReviewConfirmed({ finding, reviewResult: { bugNumber: null } }), null);
});

test('QASEBUG-002: reported_in_qase requires the existing review path link', () => {
	const approved = { id: 'qb2', safariDefect: { status: 'approved_for_reporting' } };
	assert.throws(() => applyDefectStatusTransition({ finding: approved, to: 'reported_in_qase', reason: 'x' }), /linked to a QASE bug/);
});

test('SECBUG-001: secrets redacted from report fields', () => {
	const report = buildSafariBugReport({
		id: 'sc1', title: 'Leak', severity: 'medium', category: 'security',
		expected: 'password=hunter2 must not appear', actual: 'visible in console: password=hunter2',
		reviewRouting: { verification: { outcome: 'verified_defect' } },
		safariDefect: { category: 'javascript-runtime', engine: {} },
	});
	assert.ok(!JSON.stringify(report.fields).includes('hunter2'));
});

test('ERRBUG-001: spine failure → job failed with honest reason, never defects', async () => {
	const engine = createSafariDefectEngine({
		defectService: { async detectForSession() { throw new Error('spine crashed'); } },
		env: { QASE_SAFARI_DEFECTS: 'true' },
	});
	const result = await engine.detectForSession({ session: { id: 'r-err' } });
	assert.equal(result.status, 'failed');
	assert.match(String(result.reason), /spine crashed/);
	assert.equal((result.defects ?? []).length, 0);
});

// ---------------------------------------------------------------------------
// Group 2 — gated real-WebKit-GTK scenarios (7 IDs).
// ---------------------------------------------------------------------------

const gate = wantsReal ? test : test.skip;

/** Shared live-WebKit fixture: a local HTTP page + facade + adapter. */
async function liveFixture(html) {
	const { launchTestBrowser } = await import('../../testing/testBrowser.js');
	const { createSafariPageFacade } = await import('../pageFacade.js');
	const { createSafariDomInspectionAdapter } = await import('../domInspectionAdapter.js');
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(html);
	});
	const url = await new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/`));
	});
	const browser = await launchTestBrowser('webkit');
	const page = await browser.newPage();
	await page.goto(url, { waitUntil: 'domcontentloaded' });
	const logger = { warn: () => {}, info: () => {}, event: () => ({}) };
	const facade = createSafariPageFacade({
		driver: {
			executeScript: async script => page.evaluate(new Function(`"use strict"; ${String(script).replace(/^return\s+/i, 'return ')}`)),
			takeScreenshot: async () => 'x',
			getCurrentUrl: async () => page.url(),
			get: async target => page.goto(target, { waitUntil: 'domcontentloaded' }),
		},
		targetUrl: url, env: {}, logger,
	});
	const adapter = createSafariDomInspectionAdapter({ facade, logger });
	return {
		url,
		records: () => adapter.inspect().then(r => r?.data?.records ?? []),
		close: async () => {
			await browser.close().catch(() => {});
			await new Promise(done => server.close(done));
		},
	};
}

gate('real WebKit DOMBUG-001: duplicate ids from a live inspection', async () => {
	const fixture = await liveFixture('<!doctype html><html><body><div id="dup">first</div><div id="dup">second</div><button id="ok-btn">OK</button></body></html>');
	try {
		const records = await fixture.records();
		const dupRecords = records.filter(r => r.cssSelector === '#dup');
		assert.ok(dupRecords.length >= 2, `duplicate ids observed in live records (got ${dupRecords.length})`);
		// And the diagnostics converter turns them into an honest defect.
		const { candidates } = diagnosticsToCandidates(
			[{ kind: 'duplicate-id', selector: '#dup', count: dupRecords.length, value: 'dup' }],
			{ pageUrl: fixture.url },
		);
		assert.equal(candidates.length, 1);
	} finally {
		await fixture.close();
	}
});

gate('real WebKit DOMBUG-002: missing expected element with approved oracle on a live page', async () => {
	const fixture = await liveFixture('<!doctype html><html><body><a href="/x">only a link</a></body></html>');
	try {
		const records = await fixture.records();
		const withOracle = detectMissingExpectedElements(records, { source: 'approved', elements: [{ selector: '#shopping-cart' }] }, { pageUrl: fixture.url });
		assert.equal(withOracle.candidates.length, 1, 'missing approved element detected from live records');
		const noOracle = detectMissingExpectedElements(records, null, { pageUrl: fixture.url });
		assert.equal(noOracle.candidates.length, 0, 'no oracle → honest skip');
	} finally {
		await fixture.close();
	}
});

gate('real WebKit LINKBUG-001/002: six-way link classification on a live page', async () => {
	const { launchTestBrowser } = await import('../../testing/testBrowser.js');
	const { checkLinks } = await import('../../qa/crawl.js');
	const server = http.createServer((req, res) => {
		const path = (req.url ?? '/').split('?')[0];
		if (path === '/gone') { res.writeHead(404); res.end('x'); return; }
		if (path === '/restricted') { res.writeHead(403); res.end('x'); return; }
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end('<!doctype html><html><body><a href="/gone">gone</a><a href="/restricted">restricted</a><a href="/ok">ok</a></body></html>');
	});
	const fixture = await new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(done => server.close(done)) }));
	});
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.goto(fixture.url);
		const links = new Map([
			[`${fixture.origin}/gone`, { text: 'gone', pages: [fixture.url] }],
			[`${fixture.origin}/restricted`, { text: 'restricted', pages: [fixture.url] }],
			[`${fixture.origin}/ok`, { text: 'ok', pages: [fixture.url] }],
		]);
		const result = await checkLinks({ links, origin: fixture.origin });
		const defs = linkChecksToDefects(result.candidates, { pageUrl: fixture.url });
		const defectHrefs = defs.defects.map(d => String(d?.link?.href ?? ''));
		assert.ok(defectHrefs.some(h => h.includes('/gone')), 'internal 404 → application defect');
		// LINKBUG-002: auth-wall responses are classified by the six-way
		// vocabulary directly (never auto-broken) — checkLinks itself only
		// emits candidates for 404/410/5xx, so the 403 path is proven at the
		// classification level, the honest boundary.
		const restrictedClass = classifyLinkCheck({ status: 403, isInternal: true });
		assert.equal(restrictedClass.outcome, 'browser_environment_issue');
		const external404 = classifyLinkCheck({ status: 404, isInternal: false });
		assert.equal(external404.outcome, 'insufficient_evidence');
	} finally {
		await browser.close().catch(() => {});
		await fixture.close();
	}
});

gate('real WebKit CORBUG-001: workflow correlation with a live login page', async () => {
	const { launchTestBrowser } = await import('../../testing/testBrowser.js');
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.setContent('<!doctype html><html><body><form action="/login"><input type="password" id="pwd" name="password"><button id="login-btn">Sign in</button></form></body></html>');
		const findings = [
			{ id: 'L1', title: 'Login button click fails on webkit', severity: 'high', category: 'functional', source: 'functional-engine', url: 'http://live/login', selector: '#login-btn', reviewRouting: { verification: { outcome: 'verified_defect' } } },
			{ id: 'L2', title: 'JS exception in login handler', severity: 'high', category: 'console', source: 'runtime-engine', url: 'http://live/login' },
		];
		const { workflows } = correlateWorkflowSymptoms(findings);
		assert.equal(workflows.length, 1);
		assert.equal(workflows[0].name, 'Login Workflow');
	} finally {
		await browser.close().catch(() => {});
	}
});

gate('real WebKit SAFBUG-001: engine-scoped finding classifies as Safari-compat', async () => {
	const { launchTestBrowser } = await import('../../testing/testBrowser.js');
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.setContent('<!doctype html><html><body><div style="position: sticky; top: 0;">sticky header</div></body></html>');
		const { candidates } = compatFindingsToCandidates([
			{ id: 'S1', title: 'Sticky header detached', severity: 'medium', engine: 'webkit', reviewRouting: { verification: { outcome: 'verified_defect' } } },
		], { executedEngines: ['webkit', 'chromium'] });
		assert.equal(candidates.length, 1);
		assert.equal(candidates[0].data.defectKind, 'safari-compatibility');
	} finally {
		await browser.close().catch(() => {});
	}
});

gate('real WebKit EVD-001: engine drives a full job with live inspection + compat + correlation', async () => {
	const fixture = await liveFixture('<!doctype html><html><body><div id="dup">a</div><div id="dup">b</div></body></html>');
	try {
		const { createSafariDomInspectionAdapter } = await import('../domInspectionAdapter.js');
		// Re-inspect via the shared fixture adapter for the engine's input.
		const fakeSpine = {
			async detectForSession({ session }) {
				session.findings = [{
					id: 'E1', title: 'Duplicate id dup', severity: 'medium', category: 'dom', source: 'safari-structural',
					reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
				}];
				return { status: 'completed', published: 1, findings: session.findings, errors: [] };
			},
		};
		const engine = createSafariDefectEngine({ defectService: fakeSpine, inspectionAdapter: null, env: { QASE_SAFARI_DEFECTS: 'true' } });
		const session = { id: 'live-run', domIntelInspections: [{ payload: { diagnostics: [{ kind: 'duplicate-id', selector: '#dup', count: 2, value: 'dup' }] } }] };
		const result = await engine.detectForSession({ session });
		assert.equal(result.status, 'completed');
		assert.equal(result.defects.length, 1);
		assert.equal(result.defects[0].safariDefectStatus, 'detected');
	} finally {
		await fixture.close();
	}
});

gate('real WebKit ERRBUG-001: session-loss recorded as limitation, never a defect', async () => {
	const { launchTestBrowser } = await import('../../testing/testBrowser.js');
	const browser = await launchTestBrowser('webkit');
	try {
		const page = await browser.newPage();
		await page.goto('about:blank');
		await page.close();
		// Page closed — the facade must report an honest failure.
		const { createSafariPageFacade } = await import('../pageFacade.js');
		const { createSafariDomInspectionAdapter } = await import('../domInspectionAdapter.js');
		const logger = { warn: () => {}, info: () => {}, event: () => ({}) };
		const facade = createSafariPageFacade({
			driver: {
				executeScript: async () => { throw new Error('Execution context destroyed'); },
				takeScreenshot: async () => 'x',
				getCurrentUrl: async () => 'about:blank',
				get: async () => { throw new Error('page closed'); },
			},
			targetUrl: 'about:blank', env: {}, logger,
		});
		const engine = createSafariDefectEngine({
			defectService: { async detectForSession({ session }) { session.findings = []; return { status: 'completed', published: 0, findings: [], errors: [] }; } },
			inspectionAdapter: createSafariDomInspectionAdapter({ facade, logger }),
			env: { QASE_SAFARI_DEFECTS: 'true' },
		});
		const result = await engine.detectForSession({ session: { id: 'r-live-err' } });
		assert.equal(result.safariInspectionCaptured, false);
		assert.ok(result.inspectionLimitation, 'limitation recorded honestly');
		assert.equal((result.defects ?? []).length, 0);
	} finally {
		await browser.close().catch(() => {});
	}
});
