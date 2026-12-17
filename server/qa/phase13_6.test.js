/**
 * Phase 13.6 — PDF/report depth: per-module results, findings summary,
 * evidence references.
 *
 * Matrix:
 *  A · DOM-off byte-identity: no domSummary + no domIntelligence → the new
 *    blocks contribute nothing (section absent, string unchanged).
 *  B · per-module results: honest nulls ('not measured'), statuses, bounded.
 *  C · findings summary: counts by severity from published findings; no
 *    findings → honest statement, not silence.
 *  D · evidence references: artifact ids surfaced, missing evidence says
 *    'not captured', bounded to 30 rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDomSectionMarkdown } from '../report.js';

// The PDF section functions are module-private; test through the exported
// markdown builder (same content contract) and through the PDF's exported
// report html via a small reflection: the PDF html builder renders the same
// session shape. For the PDF we assert on renderReportPdf's html source via
// the exported function when available; otherwise assert the markdown.
const domSession = extra => ({
	id: 'run-1', mode: 'qa', targetUrl: 'https://x/app',
	report: {
		domSummary: {
			pages: 2,
			statusCounts: { completed: 2 },
			moduleIds: ['snapshot', 'css_layout'],
			moduleStatusCounts: { 'snapshot:completed': 2, 'css_layout:completed': 1 },
			structure: { elements: 100, interactive: 10, forms: 2 },
			rows: [
				{ url: 'https://x/app', scenarioId: 's1', status: 'completed', moduleIds: ['snapshot'], modules: { snapshot: 'completed' }, metrics: {}, artifactId: 'art-1' },
				{ url: 'https://x/app/b', scenarioId: 's2', status: 'completed', moduleIds: ['css_layout'], modules: { css_layout: 'completed' }, metrics: {} }
			]
		}
	},
	domIntelligence: {
		status: 'completed',
		modules: [
			{ id: 'snapshot', status: 'completed', checks: { total: 12, passed: 10, failed: 2, skipped: 0 }, findings: 2 },
			{ id: 'layout', status: 'skipped', checks: null, findings: 0 }
		],
		findings: { total: 2 }
	},
	findings: [
		{ title: 'Overlap on hero', category: 'layout', severity: 'high' },
		{ title: 'Missing alt', category: 'accessibility', severity: 'medium' },
		{ title: 'Unrelated functional finding', category: 'functional', severity: 'low' }
	],
	...extra
});

test('A · DOM-off session renders no DOM section (byte-identity preserved)', () => {
	const plain = { id: 'run-2', mode: 'qa', targetUrl: 'https://x/', report: { summary: 'done' }, findings: [] };
	assert.equal(buildDomSectionMarkdown(plain), '');
	const noSummary = domSession({ report: {} });
	// domIntelligence content rides the separate Phase 12 section; the
	// domSummary-driven section must be absent without the summary.
	assert.equal(buildDomSectionMarkdown(noSummary), '');
});

test('B · module results: statuses, check counts, honest not-measured', () => {
	const md = buildDomSectionMarkdown(domSession());
	assert.match(md, /snapshot: completed — 10\/12 checks passed, 2 failed, 2 finding\(s\)/);
	assert.match(md, /layout: skipped — checks not measured, 0 finding\(s\)/);
});

test('C · findings summary: severity counts from published DOM-category findings only', () => {
	const md = buildDomSectionMarkdown(domSession());
	assert.match(md, /DOM findings summary.*2 total.*1 high, 1 medium/);
	assert.match(md, /- Missing alt/);
	assert.ok(!md.includes('Unrelated functional finding'), 'non-DOM findings not counted');
});

test('C · no DOM findings → honest statement, not silence', () => {
	const md = buildDomSectionMarkdown(domSession({
		findings: [{ title: 'functional only', category: 'functional', severity: 'low' }],
		domIntelligence: { status: 'completed', modules: [{ id: 'snapshot', status: 'completed', checks: { total: 1, passed: 1, failed: 0 }, findings: 0 }], findings: { total: 0 } }
	}));
	assert.match(md, /modules completed with no findings/);
});

test('D · evidence references: artifact ids surfaced, missing evidence honest', () => {
	const md = buildDomSectionMarkdown(domSession());
	assert.match(md, /DOM evidence references/);
	assert.match(md, /https:\/\/x\/app — art-1/);
	assert.match(md, /1 page run\(s\) stored no evidence artifact/);
	// The row without artifactId says 'evidence not captured'.
	assert.match(md, /evidence not captured/);
});

test('B · bounded: 40 evidence rows → 30 listed', () => {
	const rows = Array.from({ length: 40 }, (_, i) => ({ url: `https://x/p${i}`, scenarioId: `s${i}`, status: 'completed', modules: { snapshot: 'completed' }, artifactId: `art-${i}` }));
	const md = buildDomSectionMarkdown(domSession({ report: { domSummary: { pages: 40, statusCounts: { completed: 40 }, rows } } }));
	const listed = (md.match(/— art-/g) ?? []).length;
	assert.equal(listed, 30);
});
