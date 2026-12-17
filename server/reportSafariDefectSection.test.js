/**
 * Tests: Safari defect ladder report section + queue severity filter
 * (Phase 13 S7, #23586).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReportMarkdown, buildSafariDefectSectionMarkdown } from './report.js';
import { buildSafariDefectReviewQueue } from './safari/defect/safariDefectReview.js';

function sessionWith(overrides = {}) {
	return {
		id: 'run-1',
		title: 'Login workflow',
		targetUrl: 'https://example.test/login',
		createdAt: '2027-02-10T10:00:00.000Z',
		todos: [],
		findings: [],
		report: { verdict: 'pass', summary: 'ok' },
		...overrides
	};
}

const stampedFinding = over => ({
	id: 'f-1',
	title: 'Login button unresponsive <script>alert(1)</script>',
	severity: 'high',
	url: 'https://example.test/login',
	safariDefect: { status: 'pending_review', outcome: 'application_defect', category: 'interactive', needsManualReview: false, priority: null },
	evidenceManifest: { entries: [{ kind: 'safari-screenshot', status: 'captured', artifactId: 'ART-1' }] },
	linkedBugNumber: null,
	...over,
});

test('S7: report keeps byte-identical shape for unstamped runs', () => {
	assert.equal(buildSafariDefectSectionMarkdown(sessionWith()), '');
	const plain = buildReportMarkdown(sessionWith({ findings: [{ id: 'f', title: 't', severity: 'low', expected: 'e', actual: 'a' }] }));
	assert.equal(plain.includes('## Safari defect review'), false);
});

test('S7: section renders ladder summary, one line per stamped finding, sanitized', () => {
	const session = sessionWith({
		findings: [
			stampedFinding(),
			stampedFinding({ id: 'f-2', title: 'Menu animation jank', severity: 'medium', safariDefect: { status: 'confirmed', outcome: 'application_defect', category: 'dynamic', needsManualReview: false }, linkedBugNumber: 'BUG-9' }),
		],
	});
	const section = buildSafariDefectSectionMarkdown(session);
	assert.match(section, /## Safari defect review/);
	assert.match(section, /2 Safari-stamped findings/);
	assert.match(section, /Ladder: 1 pending review, 1 confirmed\./);
	assert.match(section, /outcome: application defect/);
	assert.match(section, /bug: BUG-9/);
	assert.match(section, /evidence: safari-screenshot \(captured · ART-1\)/);
	// XSS in the title is stripped by the sanitizer
	assert.equal(section.includes('<script>'), false);
	// Full report embeds the section
	assert.match(buildReportMarkdown(session), /## Safari defect review/);
});

test('S7: needs-manual-review and priority-null honesty render', () => {
	const session = sessionWith({
		findings: [stampedFinding({ safariDefect: { status: 'needs_investigation', outcome: 'inspection_limitation', needsManualReview: true } })],
	});
	const section = buildSafariDefectSectionMarkdown(session);
	assert.match(section, /needs manual review/);
	assert.match(section, /needs investigation/);
});

test('S7: queue severity filter narrows rows; status and search still work', () => {
	const findings = [
		stampedFinding(),
		stampedFinding({ id: 'f-2', severity: 'low', title: 'Low severity item' }),
	];
	const severe = buildSafariDefectReviewQueue(findings, { severity: 'high' });
	assert.equal(severe.total, 1);
	assert.equal(severe.queue[0].findingId, 'f-1');
	const lows = buildSafariDefectReviewQueue(findings, { severity: 'low' });
	assert.equal(lows.total, 1);
	const unfiltered = buildSafariDefectReviewQueue(findings, {});
	assert.equal(unfiltered.total, 2);
	const byStatus = buildSafariDefectReviewQueue(findings, { status: 'confirmed' });
	assert.equal(byStatus.total, 0);
	const bySearch = buildSafariDefectReviewQueue(findings, { query: 'login button' });
	assert.equal(bySearch.total, 1);
});
