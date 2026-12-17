/**
 * DOM Intelligence Phase 12 (#22038): report-surface regression tests.
 *
 * The four report builders must render the DOM Intelligence section when
 * session.domIntelligence exists and omit it when it doesn't (byte-identical
 * baseline for flags-off runs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReportMarkdown } from '../report.js';
import { buildReportHtml } from '../reportPdf.js';
import { buildSqaMarkdown } from '../sqa/report.js';
import { buildFounderMarkdown } from '../founder/report.js';

function stashSession() {
	return {
		targetUrl: 'https://example.test/',
		verdict: 'pass_with_issues',
		createdAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		findings: [],
		todos: [],
		report: {
			summary: 'Summary text.',
			verdict: 'pass_with_issues',
			covered: ['Page A'],
			notCovered: ['Page B'],
			findings: [{
				title: 'Broken heading', severity: 'medium', area: 'Content', url: 'https://example.test/',
				steps: ['Open the page'], expected: 'Heading', actual: 'No heading', evidence: 'see log'
			}],
			recommendations: ['Fix the heading'],
		},
		domIntelligence: {
			version: '1.0.0',
			status: 'partially completed',
			modules: [
				{ id: 'layout', status: 'completed', checks: { total: 30, passed: 28, failed: 2 }, findings: 2, reason: null },
				{ id: 'accessibility', status: 'partially completed', checks: { total: 10, passed: 8, failed: 2 }, findings: 3, reason: 'axe capped at 25 nodes' },
				{ id: 'functional', status: 'skipped', checks: null, findings: 0, reason: "dependency 'inspection' was skipped" },
			],
			findings: { total: 5, duplicatesMerged: 1 },
			evidence: ['ART-ABCD1234'],
			performance: { totalModuleMs: 1234, perModule: [{ moduleId: 'layout', durationMs: 900, outcome: 'ok' }], bottlenecks: [], pressure: [] },
		},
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
		report: { summary: 'Summary text.', verdict: 'pass', covered: ['Page A'], notCovered: [], findings: [], recommendations: [] },
	};
}

function sqaSession(plain = false) {
	const base = plain ? plainSession() : stashSession();
	return {
		...base,
		mode: 'sqa',
		sqa: {
			product: { name: 'Widget', category: 'saas', subcategory: 'b2b', summary: 'A widget.', audience: { description: 'Teams' }, regions: ['EU'], dataHandled: ['email'], evidence: [] },
			frameworks: [{ id: 'gdpr', name: 'GDPR', applicability: 'EU users', pass: 1, fail: 0, partial: 0, needsDocuments: 0, baseline: false }],
			requirements: [{ id: 'R1', frameworkId: 'gdpr', clause: '7', title: 'Consent', status: 'pass' }],
			sources: [],
			evidence: [],
		},
		report: {
			summary: 'Compliance summary.',
			verdictLabel: 'Compliance gaps found',
			ts: new Date().toISOString(),
			priorities: [],
			frameworks: [],
			notCovered: [],
			...base.report,
			summary: 'Compliance summary.',
		},
	};
}

function founderSession(plain = false) {
	const base = plain ? plainSession() : stashSession();
	return {
		...base,
		mode: 'founder',
		founder: {
			product: { name: 'Widget' },
			business: { name: 'Widget', oneLiner: 'A widget.', targetCustomer: {}, businessModel: 'subscription', primaryGoal: 'signups', stage: 'launched' },
			report: {
				summary: 'Founder summary.',
				verdict: 'Pass with issues',
				verdictLabel: 'Promising, gaps found',
				readiness: 60,
				ts: new Date().toISOString(),
				priorities: [], recommendations: [], keep: [], journeys: [], lenses: [],
				notCovered: [], sources: [],
			},
			sources: [],
			signals: [],
			lenses: {},
		},
	};
}

test('qa report.md renders the DOM Intelligence section from the stash', () => {
	const md = buildReportMarkdown(stashSession());
	assert.ok(md.includes('## DOM Intelligence Engine'), 'section present');
	assert.ok(md.includes('CSS & Layout Analysis'), 'module label');
	assert.ok(md.includes('Partially completed'), 'honest overall status');
	assert.ok(md.includes('Functional & Interaction Testing'), 'skipped module listed');
	assert.ok(md.includes('ART-ABCD1234'), 'evidence id');
	// Baseline: no stash → no section (byte-identical minus nothing).
	const plain = buildReportMarkdown(plainSession());
	assert.ok(!plain.includes('DOM Intelligence'));
});

test('qa report.pdf HTML renders the DOM Intelligence section (escaped)', () => {
	const html = buildReportHtml(stashSession());
	assert.ok(html.includes('<h2>DOM Intelligence Engine</h2>'));
	assert.ok(html.includes('CSS &amp; Layout Analysis'));
	const plain = buildReportHtml(plainSession());
	assert.ok(!plain.includes('DOM Intelligence'));
});

test('sqa markdown renders the DOM Intelligence section only with a stash', () => {
	const md = buildSqaMarkdown(sqaSession());
	assert.ok(md.includes('## DOM Intelligence Engine'));
	const plain = buildSqaMarkdown(sqaSession(true));
	assert.ok(!plain.includes('DOM Intelligence'));
});

test('founder markdown renders the DOM Intelligence section only with a stash', () => {
	const md = buildFounderMarkdown(founderSession());
	assert.ok(md.includes('## DOM Intelligence Engine'));
	const plain = buildFounderMarkdown(founderSession(true));
	assert.ok(!plain.includes('DOM Intelligence'));
});
