/**
 * Phase 12 T10 — DOM summary section rendering (markdown + PDF).
 * Byte-identical guarantee: no domSummary → no section anywhere.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReportMarkdown, buildDomSectionMarkdown } from '../../report.js';
import { buildReportHtml } from '../../reportPdf.js';

const DOM_SUMMARY = {
	pages: 2,
	moduleIds: ['snapshot', 'css_layout'],
	statusCounts: { completed: 1, 'partially-completed': 1 },
	moduleStatusCounts: { 'snapshot:completed': 2, 'css_layout:completed': 1, 'css_layout:failed': 1 },
	coverageReasons: ['Full coverage (no scope narrowing) — DOM Engine runs with all modules.'],
	structure: { elements: 240, interactive: 28, forms: 2, topTags: { div: 80 } },
	rows: [
		{ url: 'https://x/a', status: 'completed', modules: { snapshot: 'completed', css_layout: 'completed' }, metrics: {} },
		{ url: 'https://x/b', status: 'partially-completed', modules: { snapshot: 'completed', css_layout: 'failed' }, reasons: { css_layout: 'boom' }, metrics: {} }
	]
};

const baseSession = {
	id: 's1', title: 'Run', targetUrl: 'https://x/', findings: [], todos: [],
	createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:05:00Z',
	report: { verdict: 'pass', summary: 'Fine.', covered: [], notCovered: [] }
};

test('no domSummary → no DOM section, markdown unchanged', () => {
	const markdown = buildReportMarkdown(baseSession);
	assert.doesNotMatch(markdown, /DOM Engine/);
	assert.equal(buildDomSectionMarkdown(baseSession), '');
});

test('markdown DOM section: stored counts, module outcomes, honest failures', () => {
	const markdown = buildReportMarkdown({ ...baseSession, report: { ...baseSession.report, domSummary: DOM_SUMMARY } });
	assert.match(markdown, /## DOM Engine/);
	assert.match(markdown, /inspected \*\*2 pages\*\* \(modules: snapshot, css_layout\)/);
	assert.match(markdown, /1 completed, 1 partially completed/);
	assert.match(markdown, /240 elements, 28 interactive controls, 2 forms/);
	// The failed module is listed with its reason — never hidden.
	assert.match(markdown, /css_layout failed/);
	assert.match(markdown, /boom/);
	assert.match(markdown, /not reported as successful/);
});

test('PDF body: no domSummary → no DOM section', () => {
	const html = buildReportHtml(baseSession);
	assert.ok(/QA report/.test(html));
	assert.doesNotMatch(html, /<h2>DOM Engine<\/h2>/);
});

test('PDF body: domSummary renders the section with stored counts', () => {
	const html = buildReportHtml({ ...baseSession, report: { ...baseSession.report, domSummary: DOM_SUMMARY } });
	assert.match(html, /<h2>DOM Engine<\/h2>/);
	assert.match(html, /stored audit records/);
	assert.match(html, /240 elements, 28 interactive controls, 2 forms/);
	assert.match(html, /css_layout failed/);
});

test('XSS: hostile values in the summary are escaped in both renderers', async () => {
	const hostile = {
		pages: 1,
		moduleIds: ['snapshot'],
		statusCounts: { completed: 1 },
		structure: { elements: 1, interactive: 0, forms: 0 },
		rows: [{ url: 'https://x/<script>alert(1)</script>', status: 'partially-completed', modules: { snapshot: 'failed' }, reasons: { snapshot: '<img src=x onerror=alert(1)>' }, metrics: {} }]
	};
	const markdown = buildReportMarkdown({ ...baseSession, report: { ...baseSession.report, domSummary: hostile } });
	assert.doesNotMatch(markdown, /<script>/);
	const html = buildReportHtml({ ...baseSession, report: { ...baseSession.report, domSummary: hostile } });
	assert.doesNotMatch(html, /<script>alert/);
});
