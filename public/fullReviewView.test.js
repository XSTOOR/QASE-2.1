import test from 'node:test';
import assert from 'node:assert/strict';
import { renderFullReview, fullReviewBadge, partState, isFullReviewRun, renderFinalBrief, renderFullReviewPointer } from './fullReviewView.js';

/** The handful of DOM features the view uses. */
function fakeDocument() {
	const make = tag => ({
		tag, children: [], dataset: {}, attributes: {}, className: '', textContent: '',
		append(...nodes) { this.children.push(...nodes); },
		setAttribute(name, value) { this.attributes[name] = value; }
	});
	return { createElement: make, createTextNode: text => ({ tag: '#text', textContent: text, children: [] }) };
}
const text = node => `${node.textContent ?? ''} ${(node.children ?? []).map(text).join(' ')}`.replace(/\s+/g, ' ').trim();
const find = (node, predicate) => predicate(node) ? node : (node.children ?? []).map(child => find(child, predicate)).find(Boolean);
const all = (node, predicate, out = []) => { if (predicate(node)) out.push(node); for (const child of node.children ?? []) all(child, predicate, out); return out; };

const running = {
	id: 'p', mode: 'full', status: 'running', targetUrl: 'https://shop.test/',
	fullReview: { targetUrl: 'https://shop.test/', children: [
		{ mode: 'qa', sessionId: 'q', phase: 'running', status: 'running', detail: 'Testing the site', findings: 2 },
		{ mode: 'sqa', sessionId: 's', phase: 'running', status: 'awaiting_input', waitingFor: 'qa_credentials', findings: 0 },
		{ mode: 'founder', sessionId: 'f', phase: 'waiting', status: 'waiting' }
	] }
};

test('while running: the three parts with what each is doing, and a way to open each', () => {
	const opened = [];
	const view = renderFullReview(running, { openRun: id => opened.push(id) }, fakeDocument());
	const content = text(view);
	assert.match(content, /Reviewing https:\/\/shop.test\//);
	assert.match(content, /0 of 3 parts done/);
	assert.match(content, /QA testing .*Testing the site .*2 findings/);
	assert.match(content, /Compliance .*Waiting for your answer/);
	assert.match(content, /Founder review .*Waiting to start/);
	const buttons = all(view, node => node.tag === 'button');
	assert.equal(buttons.length, 3);
	buttons[1].onclick();
	assert.deepEqual(opened, ['s']);
	assert.equal(fullReviewBadge(running), '0/3');
});

test('when finished: the overall result, each part\'s verdict, and merged issues shown once', () => {
	const done = { ...running, status: 'done', fullReview: { ...running.fullReview,
		children: running.fullReview.children.map(child => ({ ...child, phase: 'finished', status: 'done', waitingFor: undefined })),
		report: {
			overall: 'action_needed', overallLabel: 'Action needed before launch',
			summary: 'Action needed before launch. QA testing: Failed, 2 findings. 3 issues to act on (1 found by more than one part of the review, shown once).',
			parts: [
				{ mode: 'qa', verdictLabel: 'Failed', finished: true }, { mode: 'sqa', verdictLabel: 'Compliance gaps found', finished: true },
				{ mode: 'founder', verdictLabel: 'Needs polish', readiness: 64, finished: true }
			],
			issues: [
				{ title: 'Text has low contrast', severity: 'high', url: 'https://shop.test/', merged: true, fix: 'Darken the text.', sources: [
					{ mode: 'qa', label: 'QA testing', sessionId: 'q', findingId: 'q1', title: 'Text has low contrast' },
					{ mode: 'sqa', label: 'Compliance', sessionId: 's', findingId: 's1', title: 'WCAG 1.4.3: contrast below 4.5:1' }] },
				{ title: 'Search returns nothing', severity: 'medium', merged: false, sources: [{ mode: 'qa', label: 'QA testing', sessionId: 'q', findingId: 'q2', title: 'Search returns nothing' }] }
			],
			totals: { merged: 1 }, notCovered: []
		} } };
	const downloads = [];
	const view = renderFullReview(done, { openRun: () => {}, downloadMarkdown: () => downloads.push(1) }, fakeDocument());
	const content = text(view);
	assert.equal(find(view, node => node.className === 'fr-title').dataset.tone, 'fail');
	assert.match(content, /Action needed before launch/);
	assert.match(content, /Needs polish · 64\/100/);
	assert.match(content, /Issues to act on \(2\)/);
	assert.match(content, /Found by QA testing and Compliance/);
	assert.match(content, /1 finding was reported by more than one part and is shown once/);
	find(view, node => node.className === 'fr-download').onclick();
	assert.equal(downloads.length, 1);
	assert.equal(fullReviewBadge(done), '2');
});

test('part states read plainly, including failures and restarts', () => {
	assert.deepEqual(partState({ phase: 'finished', status: 'error', detail: 'Browser crashed.' }), { tone: 'fail', label: 'Did not finish: Browser crashed.' });
	assert.equal(partState({ phase: 'running', status: 'interrupted' }).label, 'Resuming after a restart');
	assert.equal(partState({ phase: 'finished', status: 'idle', detail: 'Not started: the review was stopped.' }).label, 'Not started: the review was stopped.');
	assert.equal(isFullReviewRun({ mode: 'qa' }), false);
});

const brief = {
	host: 'shop.test', overall: 'issues', headline: 'Fix the most serious problems before launch', meaning: 'We checked shop.test three ways.',
	glance: [
		{ mode: 'qa', sessionId: 'q', question: 'Does it work?', status: 'Works, with problems to fix', tone: 'warn', fact: '3 problems across 10 pages' },
		{ mode: 'sqa', sessionId: 's', question: 'Is it compliant?', status: 'Serious compliance gaps', tone: 'bad', fact: '2 requirements not met' },
		{ mode: 'founder', sessionId: 'f', question: 'Will it win customers?', status: 'Needs polish', tone: 'warn', fact: 'Readiness 66/100' }
	],
	topFixes: [1, 2, 3, 4, 5].map(n => ({ title: `Fix ${n}`, severity: n === 1 ? 'critical' : 'high', why: 'Because.', owner: 'Developer', laws: ['GDPR'], foundBy: ['QA testing'], fix: 'Do this.' })),
	plan: { beforeLaunch: 4, soonAfter: 1, whenYouCan: 2, owners: [{ owner: 'Developer', count: 5 }] },
	working: ['Clear headline'], checked: ['10 pages'], notChecked: ['Payments'], totals: { toFix: 7, findings: 9 },
	disclaimer: 'This is an automated review. It is not legal advice.'
};

test('the chat card leads with the verdict, shows three fixes, and its buttons do what they say', () => {
	const calls = [];
	const card = renderFinalBrief(brief, { openRun: id => calls.push(['open', id]), openReport: () => calls.push(['report']), downloadPdf: () => calls.push(['pdf']), downloadMarkdown: () => calls.push(['md']) }, { variant: 'chat', doc: fakeDocument() });
	const words = text(card);
	assert.ok(words.indexOf(brief.headline) < words.indexOf('Does it work?'), 'the verdict comes first');
	for (const part of brief.glance) assert.match(words, new RegExp(part.fact));
	const fixes = find(card, n => String(n.className).includes('fr-fix-list'));
	assert.equal(fixes.children.length, 3, 'chat shows the top three');
	assert.match(words, /not legal advice/);
	const buttons = all(card, n => n.tag === 'button');
	for (const label of ['Open the full report', 'Download PDF', 'Download Markdown']) buttons.find(b => b.textContent === label).onclick();
	buttons.filter(b => b.textContent === 'Open')[1].onclick();
	assert.deepEqual(calls, [['report'], ['pdf'], ['md'], ['open', 's']]);
});

test('the report tab shows all five fixes; a part shows a note that opens the review', () => {
	const panel = renderFinalBrief(brief, {}, { variant: 'panel', doc: fakeDocument() });
	assert.equal(find(panel, n => String(n.className).includes('fr-fix-list')).children.length, 5);
	let opened = false;
	const note = renderFullReviewPointer({ text: 'This run was part of a Full review of shop.test.' }, { openParent: () => { opened = true; }, doc: fakeDocument() });
	assert.match(text(note), /part of a Full review/);
	find(note, n => n.tag === 'button').onclick();
	assert.ok(opened);
});
