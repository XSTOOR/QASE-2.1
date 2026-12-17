/**
 * UIC-13 (#24555) — report section tests (unit).
 *
 * Verifies the reporting trio against synthetic-but-shape-accurate cycle
 * records (the runner stashes exactly this shape): presence-guarding
 * (byte-identical reports without cycles), subcategory verdict rendering
 * with honest statuses (planned/skipped never render as passed), note
 * sanitization/bounding, multi-cycle aggregation, and HTML escaping.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { uiConsistencyReportBlock, uiConsistencyMarkdown, uiConsistencyHtml } from './reporting.js';

function fakeCycle(overrides = {}) {
	return {
		status: 'completed',
		steps: [{ id: 'component-identification', status: 'completed', note: 'identified 12 components across 3 pages' }],
		subcategories: [
			{ id: 'component-identification', status: 'completed', note: '3 page(s) scanned; 5 component group(s)' },
			{ id: 'cross-browser-consistency', status: 'planned', note: 'pair comparisons executed by the cross-browser fan-out' },
			{ id: 'visual-screenshot-comparison', status: 'skipped', note: 'not requested' }
		],
		summary: { subcategories: 15, completed: 11, inconclusive: 2, skipped: 2, groups: 5, pagesConsidered: 3, findings: 1, informational: 1 },
		candidates: [],
		notes: ['page list capped at 10 (got 12 mapped page(s))'],
		...overrides
	};
}

test('no cycles → all three surfaces are absent (byte-identical report)', () => {
	const session = { domIntelPhaseReports: { networkRuntime: [{ steps: [] }] } };
	assert.equal(uiConsistencyReportBlock(session), null);
	assert.equal(uiConsistencyMarkdown(session), '');
	assert.equal(uiConsistencyHtml(session), '');
	assert.equal(uiConsistencyReportBlock({}), null);
	assert.equal(uiConsistencyReportBlock(undefined), null);
});

test('markdown renders the section with honest statuses', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [fakeCycle()] } };
	const md = uiConsistencyMarkdown(session);
	assert.match(md, /^## Cross-Page UI Consistency/);
	assert.match(md, /3 mapped page\(s\)/);
	assert.match(md, /5 cross-page component group\(s\)/);
	assert.match(md, /1 consistency defect finding\(s\)/);
	// honest statuses, never "passed"
	assert.match(md, /✓ \*\*Component Identification & Grouping\*\* — Completed/);
	assert.match(md, /◌ \*\*Cross-Browser Consistency\*\* — Planned/);
	assert.match(md, /— \*\*Screenshot Comparison & Overlays\*\* — Skipped/);
	assert.doesNotMatch(md, /passed/i);
});

test('markdown renders honest limitations from cycle notes', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [fakeCycle()] } };
	const md = uiConsistencyMarkdown(session);
	assert.match(md, /### Honest limitations/);
	assert.match(md, /page list capped at 10/);
});

test('untrusted note text is stripped and bounded in markdown', () => {
	const session = {
		domIntelPhaseReports: {
			uiConsistency: [fakeCycle({
				subcategories: [{ id: 'component-identification', status: 'completed', note: '<script>alert(1)</script>' + 'x'.repeat(400) }]
			})]
		}
	};
	const md = uiConsistencyMarkdown(session);
	assert.doesNotMatch(md, /<script>/);
	assert.ok(md.length < 2000, 'bounded output');
});

test('multiple cycles aggregate; last cycle summary leads', () => {
	const session = {
		domIntelPhaseReports: {
			uiConsistency: [
				fakeCycle({ summary: { subcategories: 15, completed: 10, inconclusive: 5, skipped: 0, groups: 2, pagesConsidered: 2, findings: 0, informational: 0 } }),
				fakeCycle()
			]
		}
	};
	const md = uiConsistencyMarkdown(session);
	const block = uiConsistencyReportBlock(session);
	assert.equal(block.cycles, 2);
	assert.equal(block.summary.pagesConsidered, 3, 'last cycle summary leads');
	// subcategory verdicts from BOTH cycles render
	assert.match(md, /## Cross-Page UI Consistency/);
	assert.equal(block.subcategoryVerdicts.length, 6);
});

test('non-completed last cycle status is reported, never hidden', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [fakeCycle({ status: 'refused', summary: { subcategories: 0 } })] } };
	const md = uiConsistencyMarkdown(session);
	assert.match(md, /Last cycle ended \*\*Refused\*\*/);
});

test('JSON block shape matches the evidence surface contract', () => {
	const session = { domIntelPhaseReports: { uiConsistency: [fakeCycle()] } };
	const block = uiConsistencyReportBlock(session);
	assert.equal(block.kind, 'cross-page-consistency');
	assert.equal(block.runStatus, 'completed');
	assert.deepEqual(block.statusCounts, { completed: 1, planned: 1, skipped: 1 });
	assert.equal(block.subcategoryVerdicts[1].statusLabel, 'Planned (executed by the cross-browser fan-out)');
});

test('HTML section escapes untrusted content', () => {
	const session = {
		domIntelPhaseReports: {
			uiConsistency: [fakeCycle({
				subcategories: [{ id: 'component-identification', status: 'completed', note: '<img src=x onerror=alert(1)>' }]
			})]
		}
	};
	const html = uiConsistencyHtml(session);
	assert.match(html, /<h2>Cross-Page UI Consistency<\/h2>/);
	assert.doesNotMatch(html, /onerror=/);
	assert.doesNotMatch(html, /<img /);
});

test('unknown subcategory ids render with a clean label, never crash', () => {
	const session = {
		domIntelPhaseReports: {
			uiConsistency: [fakeCycle({ subcategories: [{ id: 'mystery-sub', status: 'completed', note: null }] })]
		}
	};
	const md = uiConsistencyMarkdown(session);
	assert.match(md, /mystery-sub/);
	assert.match(md, /Completed/);
});
