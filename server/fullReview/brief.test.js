import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFullReviewReport } from './report.js';
import { buildFinalBrief, briefText, plainRequirement, shortLawNames, topFixes, actionItems, pointerMessage } from './brief.js';
import { buildFullReviewHtml } from './pdf.js';

const qaFinding = (id, title, extra = {}) => ({ id, title, severity: 'medium', category: 'functional', url: 'https://shop.test/', status: 'open', expected: 'It works', actual: 'It does not', ...extra });
const sqaFinding = (id, requirement, headline, extra = {}) => ({ id, title: requirement, severity: 'high', category: 'compliance', url: 'https://shop.test/', status: 'open', actual: `${headline} — details from the page`, recommendation: 'Fix it in the site settings.', ...extra });

/** A finished review shaped like a real one: each part found something, and two findings overlap. */
function finishedReview() {
	const parent = { id: 'parent', mode: 'full', targetUrl: 'https://shop.test/' };
	const qa = { id: 'q', mode: 'qa', status: 'done', report: { verdict: 'pass_with_issues', summary: 'Checked 10 pages. One button does nothing.' }, findings: [
		qaFinding('q1', 'Start button does nothing', { severity: 'high' }),
		qaFinding('q2', 'Missing Content-Security-Policy header', { severity: 'critical', category: 'security' }),
		qaFinding('q3', 'Footer link colour is low contrast', { severity: 'low', category: 'accessibility' })
	] };
	const sqa = { id: 's', mode: 'sqa', status: 'done', report: { verdict: 'gaps_found', verdictLabel: 'Compliance gaps found', summary: 'Checked against GDPR and PCI DSS.' }, findings: [
		sqaFinding('s1', 'General Data Protection Regulation: consent before tracking', 'No cookie consent notice', { severity: 'critical' }),
		sqaFinding('s2', 'Payment Card Industry Data Security Standard: content security policy', 'No Content-Security-Policy header', { severity: 'critical', category: 'security' })
	] };
	const founder = { id: 'f', mode: 'founder', status: 'done', founder: { report: { verdict: 'polish', verdictLabel: 'Needs polish', readiness: 66, summary: 'The core is there.',
		keep: [{ title: 'Keep the clear headline', why: 'Visitors understand the offer in seconds.' }] } }, findings: [
		qaFinding('f1', 'Do now: Show pricing on the home page', { severity: 'high', category: 'business', actual: 'Visitors leave before finding the price.' })
	] };
	const children = [{ mode: 'qa', sessionId: 'q', session: qa }, { mode: 'sqa', sessionId: 's', session: sqa }, { mode: 'founder', sessionId: 'f', session: founder }];
	const report = buildFullReviewReport({ parent, children, now: new Date('2026-12-11T00:00:00Z') });
	return { parent, children, report, brief: buildFinalBrief({ parent, report, children }) };
}

test('requirements and law names read plainly', () => {
	assert.match(plainRequirement('General Data Protection Regulation: consent before tracking'), /consent before tracking/i);
	assert.equal(shortLawNames('EU Artificial Intelligence Act'), 'EU AI Act');
});

test('the brief answers the three questions, says what to do first, and never loses a finding', () => {
	const { brief, report } = finishedReview();
	assert.equal(brief.host, 'shop.test');
	assert.ok(brief.headline && brief.meaning, 'a headline and what it means');
	assert.deepEqual(brief.glance.map(part => part.mode ?? part.part ?? part.question).length, 3);
	for (const part of brief.glance) assert.ok(part.question && part.fact, 'each part says what was asked and what was found');
	const plan = brief.plan;
	const planned = plan.beforeLaunch + plan.soonAfter + plan.whenYouCan;
	assert.equal(planned, brief.totals.toFix, 'every thing to fix is in the plan');
	assert.ok(brief.totals.toFix <= report.issues.length, 'duplicates are merged, never invented');
	assert.ok(brief.working.length >= 1, 'it says what is working');
	assert.match(brief.disclaimer, /not legal advice/i);
});

test('the overlapping security header is one fix, and the top fixes include every part', () => {
	const { brief } = finishedReview();
	const csp = brief.topFixes.filter(fix => /content-security-policy/i.test(fix.title));
	assert.equal(csp.length, 1, 'found by QA and compliance, listed once');
	const foundBy = new Set(brief.topFixes.flatMap(fix => fix.foundBy ?? []));
	for (const part of ['QA testing', 'Compliance', 'Founder review']) assert.ok([...foundBy].some(name => name.includes(part)), `${part} is represented`);
	for (const fix of brief.topFixes) assert.ok(fix.why && fix.owner, 'each fix says why it matters and who owns it');
	assert.ok(brief.topFixes.length <= 5);
});

test('top fixes rank by severity after the per-part picks', () => {
	const items = actionItems([
		{ title: 'A', severity: 'low', modes: ['qa'], sources: [{ mode: 'qa' }] },
		{ title: 'B', severity: 'critical', modes: ['qa'], sources: [{ mode: 'qa' }] },
		{ title: 'C', severity: 'high', modes: ['qa'], sources: [{ mode: 'qa' }] }
	]);
	assert.deepEqual(topFixes(items, 2).map(item => item.title), ['B', 'C']);
});

test('the plain-text version, the pointer note and the PDF all carry the verdict', () => {
	const { parent, report, brief } = finishedReview();
	assert.match(briefText(brief), new RegExp(brief.headline));
	const pointer = pointerMessage('parent', brief);
	assert.equal(pointer.kind, 'full-review-pointer');
	assert.equal(pointer.parentRunId, 'parent');
	assert.match(pointer.text, /shop\.test/);
	const html = buildFullReviewHtml({ ...parent, fullReview: { report: { ...report, brief } } });
	assert.match(html, new RegExp(brief.headline));
	assert.match(html, /Fix these first/);
	assert.doesNotMatch(html, /undefined|\[object Object\]/);
});
