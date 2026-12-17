/**
 * Phase 12 (#22884): confirmed-bugs report-surface regression tests.
 *
 * buildReportMarkdown / buildReportHtml must render the "Confirmed bugs"
 * section ONLY when the server injected session.reportedBugs (the per-run
 * review-confirm outcome), and stay byte-identical (no section) otherwise.
 * Every displayed field comes from the injected bug records; untrusted
 * strings are sanitized/escaped.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReportMarkdown } from '../report.js';
import { buildReportHtml } from '../reportPdf.js';

function reportedBug(overrides = {}) {
	return {
		bugNumber: 'BUG-0007',
		title: 'Save button does nothing when clicked',
		severity: 'high',
		priority: 'urgent',
		status: 'open',
		defectCategory: 'functional-interaction',
		verificationStatus: 'verified_defect',
		sourceModule: 'dom-intelligence-bug-detection',
		occurrences: [{ runId: 'run-1', ts: 1 }, { runId: 'run-2', ts: 2 }],
		createdAt: new Date('2026-06-01T10:00:00Z').toISOString(),
		...overrides
	};
}

function bugsSession(bugs) {
	return {
		targetUrl: 'https://example.test/cart',
		verdict: 'pass_with_issues',
		createdAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		findings: [],
		todos: [],
		report: { summary: 'Summary text.', verdict: 'pass_with_issues', covered: ['Cart'], notCovered: [], findings: [], recommendations: [] },
		reportedBugs: bugs
	};
}

function plainSession() {
	return {
		targetUrl: 'https://example.test/',
		verdict: 'pass',
		createdAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		findings: [],
		todos: [],
		report: { summary: 'Summary text.', verdict: 'pass', covered: ['Page A'], notCovered: [], findings: [], recommendations: [] }
	};
}

test('qa report.md renders the confirmed-bugs section from injected bug records', () => {
	const md = buildReportMarkdown(bugsSession([reportedBug()]));
	assert.match(md, /## Confirmed bugs/);
	assert.match(md, /1 bug was confirmed by review from this run's findings/);
	assert.match(md, /\*\*BUG-0007:\*\* Save button does nothing when clicked/);
	assert.match(md, /severity high/);
	assert.match(md, /priority urgent \(reviewer-set\)/);
	assert.match(md, /status open/);
	assert.match(md, /category functional-interaction/);
	assert.match(md, /observed 2 times across runs \(append-only history\)/);
	assert.match(md, /verification: verified_defect/);
	assert.match(md, /source: dom-intelligence-bug-detection/);
	// Baseline: no injected bugs → no section, byte-identical.
	const plain = buildReportMarkdown(plainSession());
	assert.ok(!plain.includes('Confirmed bugs'));
});

test('qa report.md bug section sanitizes untrusted bug strings and strips tags', () => {
	const md = buildReportMarkdown(bugsSession([reportedBug({
		title: 'Save <script>alert("x")</script> leaks api_key=sk_1a2b3c4d5e6f7g8h9i0j and admin@example.com'
	})]));
	assert.ok(!md.includes('<script>'), 'tags stripped');
	assert.ok(!md.includes('sk_1a2b3c4d5e6f7g8h9i0j'), 'api-key value masked by the shared sanitizer');
	assert.ok(!md.includes('admin@example.com'), 'email masked by the shared sanitizer');
	assert.match(md, /## Confirmed bugs/);
});

test('qa report.md bug section is capped and counts overflow honestly', () => {
	const many = Array.from({ length: 23 }, (_, index) => reportedBug({ bugNumber: `BUG-${String(10 + index).padStart(4, '0')}` }));
	const md = buildReportMarkdown(bugsSession(many));
	assert.match(md, /23 bugs were confirmed by review/);
	assert.match(md, /…and 3 more in the bug tracker\./);
});

test('qa report.md bug section omits absent fields (never fabricated)', () => {
	const md = buildReportMarkdown(bugsSession([reportedBug({ priority: undefined, defectCategory: undefined, verificationStatus: undefined, sourceModule: undefined, occurrences: undefined })]));
	assert.match(md, /## Confirmed bugs/);
	assert.ok(!md.includes('priority'), 'no priority line when absent');
	assert.ok(!md.includes('priority requires-review'), 'no invented default priority');
	assert.ok(!md.includes('observed'), 'no invented occurrence count');
	assert.ok(!md.includes('verification:'), 'no invented verification');
	assert.ok(!md.includes('source:'), 'no invented source');
});

test('qa report.pdf HTML renders the confirmed-bugs section (escaped)', () => {
	const html = buildReportHtml(bugsSession([reportedBug({ title: 'Cart "save" <b>fails</b> & leaks' })]));
	assert.match(html, /<h2>Confirmed bugs<\/h2>/);
	assert.ok(html.includes('&lt;b&gt;fails&lt;/b&gt;'), 'title escaped');
	assert.ok(html.includes('Priority') && html.includes('urgent'), 'priority row');
	assert.ok(html.includes('Observed') && html.includes('2 times'), 'occurrence row');
	// Baseline: absent → absent.
	const plain = buildReportHtml(plainSession());
	assert.ok(!plain.includes('Confirmed bugs'));
});

test('pdf bug section omits absent provenance rows and caps at 20', () => {
	const minimal = buildReportHtml(bugsSession([reportedBug({ defectCategory: undefined, verificationStatus: undefined, sourceModule: undefined, occurrences: undefined, priority: undefined })]));
	assert.match(minimal, /<h2>Confirmed bugs<\/h2>/);
	assert.ok(!minimal.includes('Verification'), 'no verification row when absent');
	assert.ok(!minimal.includes('Priority'), 'no priority row when absent — never a fabricated default');
	assert.ok(!minimal.includes('requires-review'), 'no invented default priority');
	assert.ok(!minimal.includes('Observed'), 'no invented occurrence count');
	const many = buildReportHtml(bugsSession(Array.from({ length: 25 }, (_, index) => reportedBug({ bugNumber: `BUG-${String(100 + index).padStart(4, '0')}` }))));
	assert.match(many, /…and 5 more in the bug tracker\./);
});
