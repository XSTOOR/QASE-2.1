/**
 * UIC-11 (#24553) — findings adapter unit tests.
 *
 * Verifies the UIC → findings funnel contract:
 *   - defect verdicts → real candidates with rule severity, never info
 *   - variant/excepted/rule-vacated/no-rule → informational, never defects
 *   - dedup: same component+property across pages collapses via
 *     mergeCandidates (existing fingerprint/occurrence funnel)
 *   - cross-engine separation preserved (XB1 contract)
 *   - 067 traceability block attached via withTraceability
 *   - bugDetection labels produced for merged candidates
 *   - bug-report payload carries component context
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	uicCandidate,
	stateCandidate,
	responsiveCandidate,
	screenshotCandidate,
	mergeUicCandidates,
	integrateWithBugDetection,
	bugReportPayload
} from './findingsAdapter.js';
import { fingerprint } from '../findings.js';

const baseContext = () => ({
	componentKey: 'button.primary',
	componentLabel: 'Primary button',
	groupId: 'group-001',
	category: 'buttons',
	selector: 'button.primary',
	deviceClass: null,
	engine: null
});

const baseRunContext = () => ({
	url: 'https://example.test/page-b',
	pageTitle: 'Page B',
	viewport: '1280x800',
	testCaseRef: 'TC-UIC-001'
});

const defectVerdict = () => ({
	verdict: 'defect',
	ruleId: 'rule-color-001',
	severity: 'high',
	property: 'background-color',
	expected: 'rgb(0, 116, 217)',
	actual: 'rgb(255, 0, 0)'
});

const diffFor = (baselinePage, candidatePage) => ({
	property: 'background-color',
	group: 'B_colors',
	expected: 'rgb(0, 116, 217)',
	actual: 'rgb(255, 0, 0)',
	difference: 'color distance 255',
	delta: 255,
	severityHint: 'high',
	pages: { baseline: baselinePage, candidate: candidatePage }
});

test('defect verdict becomes a real candidate with rule severity', () => {
	const item = uicCandidate({
		verdict: defectVerdict(),
		diff: diffFor('https://example.test/page-a', 'https://example.test/page-b'),
		context: baseContext(),
		runContext: baseRunContext()
	});
	assert.ok(item, 'candidate produced');
	assert.equal(item.detector, 'uic.style');
	assert.equal(item.severity, 'high'); // from the rule, never blanket
	assert.equal(item.category, 'layout');
	assert.equal(item.confidence, 0.85);
	assert.match(item.title, /Primary button \[button\.primary\]: inconsistent background-color/);
	assert.match(item.actual, /rgb\(255, 0, 0\)/);
	assert.match(item.actual, /rule rule-color-001/);
	assert.equal(item.data.uic.kind, 'defect');
	assert.equal(item.data.uic.ruleId, 'rule-color-001');
	assert.equal(item.data.uic.componentKey, 'button.primary');
	assert.ok(item.fix, 'recommended correction present');
	assert.equal(item.fingerprint.length, 24); // findings.js fingerprint
	// 067 traceability attached
	assert.equal(item.traceability.module, 'uiConsistency');
	assert.equal(item.traceability.testCaseId, 'TC-UIC-001');
	assert.equal(item.traceability.url, 'https://example.test/page-b');
	assert.ok(item.traceability.timestamp);
});

test('variant/excepted/rule-vacated/no-rule are never defects', () => {
	for (const verdict of [
		{ verdict: 'variant', variantId: 'var-1', reason: 'approved hero variant' },
		{ verdict: 'excepted', exceptionId: 'exc-2', reason: 'known legacy page' },
		{ verdict: 'rule-vacated', ruleId: 'rule-3' },
		{ verdict: 'no-rule' }
	]) {
		const item = uicCandidate({
			verdict,
			diff: diffFor('https://example.test/page-a', 'https://example.test/page-b'),
			context: baseContext(),
			runContext: baseRunContext()
		});
		assert.ok(item);
		assert.equal(item.severity, 'info');
		assert.equal(item.data.uic.kind, verdict.verdict);
		assert.equal(item.data.uic.approved, verdict.verdict === 'variant' || verdict.verdict === 'excepted');
		assert.equal(item.fix, undefined, 'no recommended fix for non-defects');
	}
});

test('dedup: same component+property across pages collapses to one candidate', () => {
	const ctx = baseContext();
	const diffA = diffFor('https://example.test/page-a', 'https://example.test/page-b');
	const diffB = diffFor('https://example.test/page-a', 'https://example.test/page-c');
	const first = uicCandidate({
		verdict: defectVerdict(),
		diff: diffA,
		context: ctx,
		runContext: { ...baseRunContext(), url: 'https://example.test/page-b' }
	});
	const second = uicCandidate({
		verdict: defectVerdict(),
		diff: diffB,
		context: ctx,
		runContext: { ...baseRunContext(), url: 'https://example.test/page-c' }
	});
	// Same component+property: title-collapse (the designed multi-page lens)
	// merges them even though URL scope keeps fingerprints distinct.
	assert.notEqual(first.fingerprint, second.fingerprint); // page scope in the key
	assert.equal(first.title, second.title); // deterministic title per component+property

	const merged = mergeUicCandidates([first, second]);
	assert.equal(merged.length, 1); // collapsed via mergeCandidates
	assert.equal(merged[0].occurrences, 2);
	assert.ok(merged[0].urls.length >= 2); // both pages recorded
	assert.equal(merged[0].data.uic.componentKey, 'button.primary');
});

test('different components or properties never collapse together', () => {
	const ctx = baseContext();
	const run = baseRunContext();
	const color = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: run });
	const font = uicCandidate({
		verdict: { ...defectVerdict(), property: 'font-size' },
		diff: { ...diffFor('a', 'b'), property: 'font-size' },
		context: ctx,
		runContext: run
	});
	const other = uicCandidate({
		verdict: defectVerdict(),
		diff: diffFor('a', 'b'),
		context: { ...ctx, componentKey: 'button.secondary' },
		runContext: run
	});
	const merged = mergeUicCandidates([color, font, other]);
	assert.equal(merged.length, 3); // three distinct defects, no collapse
});

test('cross-engine separation preserved (XB1 contract)', () => {
	const ctx = baseContext();
	const runChromium = { ...baseRunContext(), engine: 'chromium' };
	const runFirefox = { ...baseRunContext(), engine: 'firefox' };
	const a = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: runChromium });
	const b = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: runFirefox });
	assert.notEqual(a.fingerprint, b.fingerprint); // engine in the key
	const merged = mergeUicCandidates([a, b]);
	assert.equal(merged.length, 2); // two engine-specific findings
});

test('state candidates carry state semantics and bounded severity', () => {
	const item = stateCandidate({
		verdict: {
			verdict: 'defect',
			state: 'hover',
			property: 'background-color',
			expected: 'rgb(0, 116, 217)',
			actual: 'rgb(200, 0, 0)',
			pages: { baseline: 'https://example.test/a', candidate: 'https://example.test/b' }
		},
		context: baseContext(),
		runContext: baseRunContext()
	});
	assert.ok(item);
	assert.equal(item.detector, 'uic.state.defect');
	assert.equal(item.severity, 'low'); // hover → STATE_SEVERITY mapping
	assert.equal(item.data.uic.state, 'hover');
	assert.equal(item.data.uic.kind, 'state.defect');
	assert.equal(item.traceability.module, 'uiConsistency');

	const informational = stateCandidate({
		verdict: { verdict: 'excepted', state: 'focus', property: 'outline' },
		context: baseContext(),
		runContext: baseRunContext()
	});
	assert.equal(informational.severity, 'info');
	assert.equal(informational.fix, undefined);
});

test('responsive and screenshot candidates shape correctly', () => {
	const responsive = responsiveCandidate({
		verdict: {
			verdict: 'defect',
			deviceClass: 'mobile',
			level: 'font-size',
			expected: '13px',
			actual: '11px',
			notes: ['media query divergence']
		},
		context: baseContext(),
		runContext: baseRunContext()
	});
	assert.ok(responsive);
	assert.equal(responsive.detector, 'uic.responsive.defect');
	assert.equal(responsive.viewport, 'mobile');
	assert.equal(responsive.data.uic.deviceClass, 'mobile');

	const shot = screenshotCandidate({
		verdict: {
			verdict: 'defect',
			ratio: 0.02,
			threshold: 0.001,
			severity: 'low',
			pages: { baseline: 'a', candidate: 'b' }
		},
		context: baseContext(),
		runContext: baseRunContext()
	});
	assert.ok(shot);
	assert.equal(shot.detector, 'uic.screenshot.defect');
	assert.equal(shot.category, 'visual');
	assert.equal(shot.data.uic.ratio, 0.02);
});

test('degenerate inputs are refused, never guessed', () => {
	assert.equal(uicCandidate(null), null);
	assert.equal(uicCandidate({ verdict: null }), null);
	assert.equal(uicCandidate({ verdict: defectVerdict(), diff: null }), null);
	assert.equal(stateCandidate(null), null);
	assert.equal(responsiveCandidate(null), null);
	assert.equal(screenshotCandidate(null), null);
	assert.deepEqual(mergeUicCandidates(null), []);
	assert.deepEqual(mergeUicCandidates([null, undefined]), []);
});

test('bugDetection labels attach with existing taxonomy', () => {
	const ctx = baseContext();
	const run = baseRunContext();
	const item = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: run });
	const merged = mergeUicCandidates([item]);

	// No stored findings → Unique
	const fresh = integrateWithBugDetection({ candidates: merged, existingFindings: [], existingBugs: [] });
	assert.equal(fresh.labels.length, 1);
	assert.equal(fresh.labels[0].label, 'Unique');
	assert.equal(fresh.labels[0].verdictKind, 'defect');

	// Same finding stored again → exact duplicate
	const stored = integrateWithBugDetection({
		candidates: merged,
		existingFindings: [merged[0]],
		existingBugs: []
	});
	assert.equal(stored.labels[0].label, 'Exact Duplicate');
	assert.equal(stored.defectCount, 1); // defect candidates counted
});

test('bug report payload carries component context for the bug funnel', () => {
	const ctx = baseContext();
	const run = baseRunContext();
	const merged = mergeUicCandidates([
		uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: run })
	]);
	const payload = bugReportPayload(merged[0]);
	assert.ok(payload);
	assert.match(payload.title, /Primary button/);
	assert.equal(payload.severity, 'high');
	assert.match(payload.notes, /button\.primary/);
	assert.match(payload.notes, /rule-color-001/);
	assert.equal(bugReportPayload({ title: 'not uic' }), null);
});

test('engine dimension flows to traceability browser field', () => {
	const ctx = baseContext();
	const run = { ...baseRunContext(), engine: 'firefox' };
	const item = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: run });
	assert.equal(item.engine, 'firefox');
	assert.equal(item.traceability.browser, 'firefox');
});

test('fingerprint stability: rule id changes never alter the dedup key', () => {
	const ctx = baseContext();
	const run = baseRunContext();
	const a = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: run });
	const b = uicCandidate({
		verdict: { ...defectVerdict(), ruleId: 'rule-other-999' },
		diff: diffFor('a', 'b'),
		context: ctx,
		runContext: run
	});
	assert.equal(a.fingerprint, b.fingerprint); // rule id NOT in the key
});

test('defectCount counts fresh UNIQUE defects (reviewer WARN fix)', () => {
	const ctx = baseContext();
	const run = baseRunContext();
	const a = uicCandidate({ verdict: defectVerdict(), diff: diffFor('a', 'b'), context: ctx, runContext: run });
	const b = uicCandidate({
		verdict: { ...defectVerdict(), property: 'font-size' },
		diff: { ...diffFor('a', 'b'), property: 'font-size' },
		context: ctx,
		runContext: run
	});
	const merged = mergeUicCandidates([a, b]);
	const fresh = integrateWithBugDetection({ candidates: merged, existingFindings: [], existingBugs: [] });
	// Both are unique (no stored matches) AND defects — both must count.
	assert.equal(fresh.labels.filter(l => l.label === 'Unique').length, 2);
	assert.equal(fresh.defectCount, 2);
});

test('deviceClass scoping: desktop and mobile defects stay separate findings', () => {
	const ctx = baseContext();
	const run = baseRunContext();
	const diff = diffFor('https://example.test/a', 'https://example.test/b');
	const desktop = uicCandidate({
		verdict: defectVerdict(),
		diff,
		context: { ...ctx, deviceClass: 'desktop' },
		runContext: { ...run, viewport: '1280x800' }
	});
	const mobile = uicCandidate({
		verdict: defectVerdict(),
		diff,
		context: { ...ctx, deviceClass: 'mobile' },
		runContext: { ...run, viewport: '375x667' }
	});
	assert.match(desktop.title, /on desktop/);
	assert.match(mobile.title, /on mobile/);
	assert.notEqual(desktop.title, mobile.title); // title-collapse lens keeps them apart
	const merged = mergeUicCandidates([desktop, mobile]);
	assert.equal(merged.length, 2); // never merged into one
	assert.ok(merged.some(m => m.viewports.includes('desktop')));
	assert.ok(merged.some(m => m.viewports.includes('mobile')));
});
