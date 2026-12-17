'use strict';
/**
 * Phase 2.3 (#24826) — Results module: navigation outcomes with the REAL
 * engine-record shapes (not the crawl fixtures of Phase 1.3):
 *   - the finding carries data.checkId / expectedDestination /
 *     actualDestination / observedHeading and evidenceRefs with the ART-
 *     artifact id (finding.artifactId itself is null for navigation
 *     findings — the artifact id lives in evidenceRefs[].id);
 *   - the check record carries screenshot (fileName) and, after the
 *     #24826 engine fix, screenshotArtifactId (ART-XXXXXXXX);
 *   - the tool-outcomes row must link evidence that RESOLVES (artifact id,
 *     not the 404-ing fileName) and must surface the plain-language bug
 *     description from the verified finding;
 *   - navigationContextOfFinding must map the engine shape (no data.link),
 *     while legacy crawl findings keep the Phase 1.3 output exactly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { toolCheckRows } from './toolOutcomesView.js';
import { navigationContextOfFinding } from './qaEvidenceView.js';

// The real run shape (matches live session d0be9061): engine record.
const realRun = {
	id: 'd0be9061',
	hybrid: {
		navigationChecks: [
			{ checkId: 'NAV-003', label: 'Contact', status: 'FAILED', outcome: 'destination_mismatch', expected: 'http://lab.test/contact', actual: 'http://lab.test/about', observedHeading: 'About us', sourceUrl: 'http://lab.test/navlab', dom: { tag: 'a', href: 'http://lab.test/about', navRegion: 'header' }, screenshot: 'NAV-003-failure.png', screenshotArtifactId: 'ART-88C9ACF6' },
			{ checkId: 'NAV-001', label: 'Lab', status: 'PASSED', outcome: 'match', expected: 'http://lab.test/', actual: 'http://lab.test/', sourceUrl: 'http://lab.test/navlab', dom: { navRegion: 'header' } }
		]
	}
};
const realFindings = [
	{
		id: 'f-nav3', title: '"Contact" link navigates to the wrong destination', severity: 'high', category: 'navigation',
		url: 'http://lab.test/navlab', expected: '/contact',
		actual: 'The application navigated to /about instead of the expected /contact destination. The resulting page displayed the heading `About us`.',
		artifactId: null, scenarioIds: ['navigation_checks:/navlab|/'],
		data: { checkId: 'NAV-003', module: 'Navigation Testing', failureType: 'destination_mismatch', expectedDestination: 'http://lab.test/contact', actualDestination: 'http://lab.test/about', observedHeading: 'About us', comparison: { reason: 'path', expectedPath: '/contact', actualPath: '/about' }, evidenceRefs: [{ type: 'screenshot', id: 'ART-88C9ACF6', ref: 'NAV-003-failure.png' }] },
		evidenceRefs: [{ type: 'screenshot', id: 'ART-88C9ACF6', ref: 'NAV-003-failure.png', matchedOn: ['NAV-003'] }]
	}
];

test('#24826 real engine finding: navigationContextOfFinding maps the engine data shape', () => {
	const ctx = navigationContextOfFinding(realFindings[0]);
	const byKey = Object.fromEntries(ctx.map(item => [item.key, item]));
	assert.equal(byKey.expectedDestination.value, 'http://lab.test/contact');
	assert.equal(byKey.actualDestination.value, 'http://lab.test/about');
	assert.equal(byKey.observedHeading.value, 'About us');
	// link label is NOT on the engine finding — never invented.
	assert.equal(byKey.linkLabel, undefined);
});

test('#24826 engine finding as served by the qa-evidence projection (flat fields) maps too', () => {
	const projected = { ...realFindings[0], expectedDestination: 'http://lab.test/contact', actualDestination: 'http://lab.test/about', observedHeading: 'About us', heading: 'About us', checkId: 'NAV-003' };
	const ctx = navigationContextOfFinding(projected);
	const byKey = Object.fromEntries(ctx.map(item => [item.key, item]));
	assert.equal(byKey.expectedDestination.value, 'http://lab.test/contact');
	assert.equal(byKey.actualDestination.value, 'http://lab.test/about');
	assert.equal(byKey.observedHeading.value, 'About us');
});

test('#24826 legacy crawl finding (data.link) keeps the exact Phase 1.3 output', () => {
	const legacy = { data: { link: { source: 'http://lab.test/', href: 'http://lab.test/contact', destination: 'http://lab.test/about', status: 200, label: 'Contact' }, heading: 'About us' } };
	const ctx = navigationContextOfFinding(legacy);
	const byKey = Object.fromEntries(ctx.map(item => [item.key, item]));
	assert.equal(byKey.linkLabel.value, 'Contact');
	assert.equal(byKey.expectedDestination.value, 'http://lab.test/contact');
	assert.equal(byKey.actualDestination.value, 'http://lab.test/about');
	assert.equal(byKey.observedHeading.value, 'About us');
});

test('#24826 tool-outcomes row: evidence link resolves to the ART- artifact id (not the 404-ing fileName)', () => {
	const rows = toolCheckRows(realRun, { findings: realFindings });
	const nav = rows.find(r => r.checkId === 'NAV-003');
	assert.equal(nav.evidenceRef, 'ART-88C9ACF6', 'artifact id, not NAV-003-failure.png');
	// The link href pattern built by appendToolOutcomesCard:
	// /api/sessions/:id/artifacts/<encodeURIComponent(evidenceRef)>
	assert.match(`/api/sessions/${realRun.id}/artifacts/${encodeURIComponent(nav.evidenceRef)}`, /\/api\/sessions\/d0be9061\/artifacts\/ART-88C9ACF6$/);
});

test('#24826 tool-outcomes row: plain-language bug description surfaces from the verified finding', () => {
	const rows = toolCheckRows(realRun, { findings: realFindings });
	const nav = rows.find(r => r.checkId === 'NAV-003');
	assert.ok(String(nav.bugDescription).includes('navigated to /about instead of the expected /contact'), 'finding actual sentence present');
	assert.ok(String(nav.actual).includes('/about'));
	assert.ok(String(nav.actual).includes('"About us"'));
	assert.equal(nav.status, 'Failed');
	assert.equal(nav.pageSection, 'header');
	assert.equal(nav.runId, 'd0be9061');
	// passing check: no bug description, no evidence link, PASSED.
	const pass = rows.find(r => r.checkId === 'NAV-001');
	assert.equal(pass.bugDescription, null);
	assert.equal(pass.evidenceRef, null);
	assert.equal(pass.status, 'Passed');
});

test('#24826 tool-outcomes row: finding evidenceRefs id is the fallback when the check record has no artifact id', () => {
	// Old DEV-era record: screenshot fileName only, no screenshotArtifactId.
	const legacyRecordRun = { id: 'r', hybrid: { navigationChecks: [{ checkId: 'NAV-003', label: 'Contact', status: 'FAILED', outcome: 'destination_mismatch', expected: 'http://lab.test/contact', actual: 'http://lab.test/about', observedHeading: 'About us', sourceUrl: 'http://lab.test/navlab', screenshot: 'NAV-003-failure.png' }] } };
	const rows = toolCheckRows(legacyRecordRun, { findings: realFindings });
	assert.equal(rows[0].evidenceRef, 'ART-88C9ACF6', 'falls back to the finding evidenceRefs ART- id so the link still resolves');
});

test('#24826 tool-outcomes row: no findings index and no artifact id — honest fileName, never invented', () => {
	const lone = { id: 'r', hybrid: { navigationChecks: [{ checkId: 'NAV-009', label: 'Docs', status: 'ERROR', outcome: 'engine_failure', sourceUrl: 'http://lab.test/' }] } };
	const rows = toolCheckRows(lone, {});
	assert.equal(rows[0].evidenceRef, null);
	assert.equal(rows[0].bugDescription, null);
	assert.equal(rows[0].status, 'Blocked');
});
