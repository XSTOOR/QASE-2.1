/**
 * DAE F8 (#24627): Jev frontend issue detection engine — unit tests.
 * Shape mapping, evidence requirement (no real evidence → rejected),
 * schema validation, dedup-compatible fingerprints, honest rejections.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildJevFrontendFindings, toJevFrontendIssue, toCandidate, JEV_FRONTEND_SOURCE } from './jevEngine.js';
import { fingerprint } from './findings.js';

const baseFinding = (overrides = {}) => ({
	id: 'f-001',
	detector: 'layout:overlapping-interactive',
	category: 'layout',
	severity: 'medium',
	title: 'Two buttons overlap on the pricing card',
	url: 'https://a.test/pricing',
	viewport: '1440x900',
	selector: '.pricing-card button.buy',
	expected: 'Buttons render side by side with a gap',
	actual: 'The Buy and Compare buttons overlap by 34px',
	fix: 'Add flex gap or margin between the two actions.',
	engine: 'chromium',
	artifactId: 'ART-screenshot-001',
	evidenceRefs: [{ type: 'screenshot', id: 'ART-screenshot-001' }, { type: 'dom_snapshot', id: 'ART-dom-001' }],
	...overrides
});

test('toJevFrontendIssue maps a candidate into the Part-10 shape with real evidence', () => {
	const { issue, reason } = toJevFrontendIssue(baseFinding());
	assert.equal(reason, null);
	assert.equal(issue.category, 'frontend');
	assert.equal(issue.finding_id, 'f-001');
	assert.equal(issue.severity, 'medium');
	assert.equal(issue.browser, 'chromium');
	assert.deepEqual(issue.viewport, { width: 1440, height: 900 });
	assert.equal(issue.element.selector, '.pricing-card button.buy');
	assert.equal(issue.element.tag, 'button');
	assert.equal(issue.evidence.screenshot, 'ART-screenshot-001');
	assert.equal(issue.evidence.dom_snapshot, 'ART-dom-001');
	assert.equal(issue.recommendation, 'Add flex gap or margin between the two actions.');
});

test('a finding without real evidence references is REJECTED, never passed through', () => {
	const noEvidence = baseFinding({ artifactId: undefined, evidenceRefs: undefined });
	const { issue, reason } = toJevFrontendIssue(noEvidence);
	assert.equal(issue, null);
	assert.match(reason, /no real evidence references/);

	const emptyRefs = baseFinding({ artifactId: undefined, evidenceRefs: [] });
	const rejected = toJevFrontendIssue(emptyRefs);
	assert.equal(rejected.issue, null);
});

test('viewports without pixel dimensions degrade honestly (label only, never fabricated numbers)', () => {
	const { issue } = toJevFrontendIssue(baseFinding({ viewport: 'mobile' }));
	assert.deepEqual(issue.viewport, { label: 'mobile' });
	const none = toJevFrontendIssue(baseFinding({ viewport: undefined }));
	assert.equal(none.issue.viewport, undefined);
});

test('toCandidate funnels back into the findings.candidate shape with the jev source', () => {
	const { issue } = toJevFrontendIssue(baseFinding());
	const row = toCandidate(issue, { pageTitle: 'Pricing' });
	assert.equal(row.source, JEV_FRONTEND_SOURCE);
	assert.equal(row.detector, 'jev.frontend');
	assert.equal(row.title, 'Two buttons overlap on the pricing card');
	assert.equal(row.pageTitle, 'Pricing');
	assert.equal(row.artifactId, 'ART-screenshot-001');
	assert.ok(row.evidenceRefs?.length === 2);
	assert.equal(row.data.jevFrontend, true);
	assert.ok(fingerprint(row), 'dedup-compatible fingerprint computed by the existing fingerprint()');
});

test('buildJevFrontendFindings reports rejections honestly and validates the schema', () => {
	const good = baseFinding();
	const bad = baseFinding({ id: 'f-002', artifactId: undefined, evidenceRefs: undefined });
	const { candidates, rejections } = buildJevFrontendFindings([good, bad, null], { url: 'https://a.test/pricing' });
	assert.equal(candidates.length, 1, 'only the evidenced finding becomes a candidate');
	assert.equal(candidates[0].source, JEV_FRONTEND_SOURCE);
	assert.equal(rejections.length, 2);
	assert.equal(rejections[0].id, 'f-002');
	assert.match(rejections[0].reason, /no real evidence references/);
});

test('schema-invalid issues are rejected with the validation reason', () => {
	const badTitle = baseFinding({ title: '' });
	const { candidates, rejections } = buildJevFrontendFindings([badTitle], {});
	assert.equal(candidates.length, 0);
	assert.equal(rejections.length, 1);
	assert.match(rejections[0].reason, /schema validation failed/);
});

test('two identical defects collapse to the same fingerprint (existing dedup path, no new dedup)', () => {
	const { issue } = toJevFrontendIssue(baseFinding());
	const { issue: issue2 } = toJevFrontendIssue(baseFinding({ id: 'f-003' }));
	const a = toCandidate(issue);
	const b = toCandidate(issue2);
	assert.equal(fingerprint(a), fingerprint(b), 'id differences do not change the dedup key');
});

test('an empty batch produces zero candidates and zero rejections, never an error', () => {
	const result = buildJevFrontendFindings([], {});
	assert.deepEqual(result, { candidates: [], rejections: [] });
	const notArray = buildJevFrontendFindings(undefined, {});
	assert.deepEqual(notArray, { candidates: [], rejections: [] });
});
