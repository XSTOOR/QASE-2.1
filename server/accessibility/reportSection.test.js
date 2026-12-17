/**
 * Phase 5 (#25217) — dedicated accessibility report sections (.md + .pdf).
 * Unit tests for the shared section builder (server/accessibility/
 * reportSection.js) plus integration through the three report paths:
 * QA (server/report.js buildReportMarkdown), SQA (sqa/report.js
 * buildSqaMarkdown), Founder (founder/report.js buildFounderMarkdown) and
 * the PDF HTML assembly (reportPdf.js buildReportHtml — HTML only; actual
 * PDF rasterization is browser-gated in the integration test below).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildA11ySectionMarkdown, buildA11ySectionHtml, a11yReportRecords } from './reportSection.js';
import { buildReportMarkdown } from '../report.js';
import { buildSqaMarkdown } from '../sqa/report.js';
import { buildFounderMarkdown } from '../founder/report.js';
import { buildReportHtml } from '../reportPdf.js';

function executorScan(scanId = 'sc1') {
	return {
		scanId, url: 'https://example.com/pricing', stepId: 'step-2',
		scanStatus: 'completed', axeVersion: null, ruleTags: ['wcag2a'],
		counts: { verifiedViolations: 1 }, comparison: {}, reasons: [],
		durationMs: 1250, timestamp: '2026-12-17T00:00:00.000Z',
		findings: [{
			findingId: `${scanId}-f1`, rule: 'img.alt_missing', severity: 'high',
			classification: 'violation',
			wcag: [{ version: '2.1', sc: '1.1.1', level: 'A' }],
			element: { tag: 'IMG', cssSelector: 'img.hero' },
			evidence: { evidence: 'img.hero has no alt attribute' },
		}],
	};
}

function qaSession(stashes = {}) {
	return { mode: 'qa', id: 'run-1', targetUrl: 'https://example.com/',
		createdAt: Date.now(), updatedAt: Date.now(),
		report: { verdict: 'pass', summary: 'ok', ts: Date.now() }, findings: [], todos: [], ...stashes };
}

test('#25217 U1: markdown section — per-scan summary + finding table + disclaimer', () => {
	const md = buildA11ySectionMarkdown({ a11yScans: [executorScan()] });
	assert.match(md, /^## Accessibility$/m);
	assert.match(md, /1 scan performed · 1 finding recorded/);
	assert.match(md, /scan `sc1` on https:\/\/example.com\/pricing \(step step-2\)/);
	assert.match(md, /- \*\*Status:\*\* completed/);
	assert.match(md, /- \*\*Rule tags:\*\* wcag2a/);
	assert.match(md, /- \*\*Duration:\*\* 1.3s/);
	assert.match(md, /\| high \| img\.alt_missing \| 1\.1\.1 \(A\) \| IMG \| img\.hero has no alt attribute \|/);
	assert.match(md, /not a full WCAG conformance audit/);
});

test('#25217 U2: unstamped session → no section at all (byte-stable reports)', () => {
	assert.equal(buildA11ySectionMarkdown({}), '');
	assert.equal(buildA11ySectionHtml({}), '');
	// Integration: full QA markdown without a11y stashes has no section.
	const md = buildReportMarkdown(qaSession());
	assert.ok(!md.includes('## Accessibility'), 'QA report must stay byte-identical without a11y stashes');
});

test('#25217 U3: QA .md report gains the section when executor scans are stashed', () => {
	const md = buildReportMarkdown(qaSession({ a11yScans: [executorScan()] }));
	assert.match(md, /## Accessibility/);
	assert.match(md, /\| high \| img\.alt_missing \| 1\.1\.1 \(A\) \| IMG \|/);
});

test('#25217 U4: bridge stash (SQA/Founder shape, candidate findings) surfaces in the section', () => {
	const stash = {
		scanId: 'bs1', status: 'partially completed', url: 'https://example.com/',
		ruleTags: ['wcag2aa'], durationMs: 400, timestamp: '2026-12-17T00:00:00.000Z',
		reasons: ['axe skipped: CSP'],
		findings: [{ // Phase 3 candidate row shape
			title: 'Nameless button', severity: 'high', selector: 'button.save',
			data: { rule: 'names.interactive_unnamed' },
		}],
		ts: Date.now(),
	};
	const md = buildA11ySectionMarkdown({ accessibilityAnalysis: stash });
	assert.match(md, /1 scan performed/);
	assert.match(md, /- \*\*Status:\*\* partially completed/);
	assert.match(md, /- _Reason:_ axe skipped: CSP/);
	// Candidate rows: rule falls back to data.rule, evidence to title.
	assert.match(md, /\| high \| names\.interactive_unnamed \|/);
	assert.match(md, /Nameless button/);
});

test('#25217 U5: partial/failed scans show their reason, never "completed"', () => {
	const scan = executorScan('sc-p');
	scan.scanStatus = 'failed';
	scan.reasons = ['chromium crashed mid-scan'];
	const md = buildA11ySectionMarkdown({ a11yScans: [scan] });
	assert.match(md, /- \*\*Status:\*\* failed/);
	assert.match(md, /- _Reason:_ chromium crashed mid-scan/);
	assert.ok(!md.includes('**Status:** completed'), 'failed scan must not render as completed');
});

test('#25217 U6: empty scan list with an attempted stash renders honest 0-finding section, no fabricated rows', () => {
	const md = buildA11ySectionMarkdown({ accessibilityAnalysis: { scanId: 'e1', status: 'completed', findings: [] } });
	assert.match(md, /1 scan performed · 0 findings recorded/);
	assert.ok(!md.match(/\| (high|medium|low|critical) \|/), 'no fabricated finding rows');
	assert.match(md, /not a full WCAG conformance audit/);
});

test('#25217 U7: scan caps — 20 scans shown, overflow note, findings capped at 20', () => {
	const scans = Array.from({ length: 25 }, (_, index) => {
		const scan = executorScan(`sc-${index}`);
		scan.findings = Array.from({ length: 30 }, (_, f) => ({
			findingId: `f-${f}`, rule: `rule.${f}`, severity: 'low',
			element: { tag: 'DIV' }, evidence: { evidence: 'x' },
		}));
		return scan;
	});
	const md = buildA11ySectionMarkdown({ a11yScans: scans });
	assert.match(md, /25 scans performed/);
	assert.match(md, /…and 5 earlier scans not shown/);
	assert.ok(!md.includes('### scan `sc-0`'), 'oldest scans dropped');
	assert.match(md, /### scan `sc-24`/);
	// 20 findings per scan max — 21st rule id never rendered.
	assert.ok(!md.includes('rule.29'), 'finding cap enforced');
});

test('#25217 U8: untrusted strings are sanitized + bounded (emails masked, long tokens cut)', () => {
	const scan = executorScan('sc-x');
	const token = 'sk-' + 'a'.repeat(48);
	scan.findings[0].evidence = { evidence: 'contact admin@example.com for token ' + token };
	const md = buildA11ySectionMarkdown({ a11yScans: [scan] });
	assert.ok(!md.includes('admin@example.com'), 'email masked');
	assert.ok(!md.includes(token), 'token masked');
	const html = buildA11ySectionHtml({ a11yScans: [scan] });
	assert.ok(!html.includes('admin@example.com'), 'html path masked too');
});

test('#25217 U14: md table cells survive pipes, newlines and tags in evidence (review WARN)', () => {
	const scan = executorScan('sc-pipe');
	scan.findings[0].evidence = { evidence: 'attr | value\n<script>x</script>\nline3' };
	const md = buildA11ySectionMarkdown({ a11yScans: [scan] });
	// The finding row must still be ONE table row (no raw newlines between
	// pipes), tags stripped, pipes escaped.
	const row = md.split('\n').find(line => line.includes('img.alt_missing'));
	assert.ok(row, 'finding row rendered');
	assert.match(row, /^\| high \|/);
	assert.match(row, /attr \\| value/);
	assert.ok(!row.includes('<script>'), 'tags stripped from md cells');
	// And the row is followed by a real newline (table not broken).
	assert.ok(md.split('\n').filter(l => l.trim().startsWith('|')).length >= 2, 'table structure intact');
});

test('#25217 U9: HTML section — escaped, styled with shared classes, no script injection', () => {
	const scan = executorScan('sc-h');
	scan.findings[0].evidence = { evidence: '<script>alert(1)</script> unescaped' };
	const html = buildA11ySectionHtml({ a11yScans: [scan] });
	assert.match(html, /<h2>Accessibility<\/h2>/);
	assert.ok(!html.includes('<script>'), 'script tag never reaches html raw');
	// clean() strips tags outright (bug-section contract) — the payload text
	// survives, the tag does not, in either raw or escaped form.
	assert.match(html, /alert\(1\) unescaped/);
	assert.match(html, /<table class="meta">/);
	assert.match(html, /<table class="result-table">/);
	assert.match(html, /<p class="muted">/);
});

test('#25217 U10: QA PDF HTML gains the section (buildReportHtml)', () => {
	const html = buildReportHtml(qaSession({ a11yScans: [executorScan()] }));
	assert.match(html, /<h2>Accessibility<\/h2>/);
	assert.match(html, /img\.alt_missing/);
	// Unstamped → absent.
	const plain = buildReportHtml(qaSession());
	assert.ok(!plain.includes('<h2>Accessibility</h2>'), 'unstamped PDF HTML byte-stable');
});

	test('#25217 U11: SQA .md report gains the section from the bridge stash', () => {
	const sqaReport = { ts: Date.now(), verdict: 'pass', verdictLabel: 'Pass', summary: 'ok', priorities: [], frameworks: [], counts: {}, gaps: [], notCovered: [], disclaimer: 'd', targetUrl: 'https://example.com/' };
	const session = {
		mode: 'sqa', id: 'run-sqa', targetUrl: 'https://example.com/', createdAt: Date.now(), updatedAt: Date.now(),
		sqa: {
			product: { name: 'Widget', subcategory: 'tool', category: 'web', summary: 's', audience: { description: 'adults' }, regions: [], dataHandled: [], evidence: [] },
			frameworks: [], requirements: [], evidence: [], limitations: [],
		},
		report: sqaReport,
		accessibilityAnalysis: {
			scanId: 'sqa-scan', status: 'completed', url: 'https://example.com/',
			findings: [{ rule: 'img.alt_missing', severity: 'high', wcag: [{ sc: '1.1.1', level: 'A' }], element: { tag: 'IMG', cssSelector: 'img.logo' }, evidence: { evidence: 'no alt' } }],
			ts: Date.now(),
		},
	};
	const md = buildSqaMarkdown(session);
	assert.match(md, /## Accessibility/);
	assert.match(md, /img\.alt_missing/);
	// No stash → no section.
	const withoutA11y = buildSqaMarkdown({ ...session, accessibilityAnalysis: undefined });
	assert.ok(!withoutA11y.includes('## Accessibility'));
});

test('#25227 U12: Founder .md report gains the section from the bridge stash', () => {
	const session = {
		mode: 'founder', id: 'run-founder', targetUrl: 'https://example.com/',
		founder: {
			report: { readiness: 60, verdictLabel: 'Promising', summary: 'ok', priorities: [], lenses: [], recommendations: [], keep: [], disclaimer: 'd', notCovered: [], ts: Date.now() },
			state: {},
		},
		accessibilityAnalysis: {
			scanId: 'fdr-scan', status: 'completed', url: 'https://example.com/',
			findings: [{ rule: 'contrast.text_insufficient', severity: 'medium', wcag: [{ sc: '1.4.3', level: 'AA' }], element: { tag: 'A', cssSelector: 'a.cta' }, evidence: { evidence: '2.8:1' } }],
			ts: Date.now(),
		},
	};
	const md = buildFounderMarkdown(session);
	assert.match(md, /## Accessibility/);
	assert.match(md, /contrast\.text_insufficient/);
	const withoutA11y = buildFounderMarkdown({ ...session, accessibilityAnalysis: undefined });
	assert.ok(!withoutA11y.includes('## Accessibility'));
});

test('#25217 U13: dedupe — executor scan and bridge stash with the same scanId surface once', () => {
	const scan = executorScan('dup-1');
	const records = a11yReportRecords({ a11yScans: [scan], accessibilityAnalysis: { ...scan, ts: Date.now() } });
	assert.equal(records.length, 1);
	const md = buildA11ySectionMarkdown({ a11yScans: [scan], accessibilityAnalysis: { ...scan } });
	assert.match(md, /1 scan performed/);
	assert.ok(!md.includes('2 scans performed'));
});
