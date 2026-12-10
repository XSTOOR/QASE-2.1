import test from 'node:test';
import assert from 'node:assert/strict';
import { createFullReviewState, normalizeFullReviewState, childSummary, fullReviewConcurrency } from './state.js';
import { mergeFindings, buildFullReviewReport, buildFullReviewMarkdown, findingTopics } from './report.js';
import { createFullReviewCoordinator, INTERRUPTED_GRACE_MS } from './coordinator.js';

const finding = (id, title, extra = {}) => ({ id, title, severity: 'medium', url: 'https://shop.test/', status: 'open', ...extra });

test('the same problem found by QA and compliance is one issue; unrelated ones stay separate', () => {
	const issues = mergeFindings([
		{ mode: 'qa', sessionId: 'q', findings: [finding('q1', 'Text has low contrast', { url: 'https://shop.test/pricing', severity: 'high' }), finding('q2', 'Search returns nothing')] },
		{ mode: 'sqa', sessionId: 's', findings: [finding('s1', 'WCAG 2.2 1.4.3: Text contrast is below 4.5:1', { url: 'https://shop.test/' }), finding('s2', 'GDPR Art. 13: Privacy policy does not name the controller')] },
		{ mode: 'founder', sessionId: 'f', findings: [finding('f1', 'Do now: Explain pricing above the fold')] }
	]);
	const contrast = issues.find(issue => issue.topics.includes('contrast'));
	assert.equal(contrast.merged, true);
	assert.deepEqual(contrast.modes.sort(), ['qa', 'sqa']);
	assert.equal(contrast.severity, 'high', 'the merged issue keeps the most serious severity');
	assert.equal(contrast.sources.length, 2);
	assert.equal(issues.length, 4);
	assert.ok(issues.find(issue => issue.title.startsWith('Search')).merged === false);
});

test('two findings from the same mode are never merged, and business advice merges only on speed or policy topics', () => {
	const sameMode = mergeFindings([{ mode: 'qa', sessionId: 'q', findings: [finding('a', 'Low contrast on header'), finding('b', 'Low contrast on footer')] }]);
	assert.equal(sameMode.length, 2);
	const founderContrast = mergeFindings([
		{ mode: 'qa', sessionId: 'q', findings: [finding('a', 'Low contrast on the hero')] },
		{ mode: 'founder', sessionId: 'f', findings: [finding('b', 'Do now: fix low contrast on the hero')] }
	]);
	assert.equal(founderContrast.length, 2, 'a Founder recommendation is not a duplicate of a QA accessibility bug');
	const founderSpeed = mergeFindings([
		{ mode: 'qa', sessionId: 'q', findings: [finding('a', 'Home page is slow: largest contentful paint 6.2 s')] },
		{ mode: 'founder', sessionId: 'f', findings: [finding('b', 'Do now: The home page is slow to load')] }
	]);
	assert.equal(founderSpeed.length, 1);
});

test('different pages are not merged unless one finding is about the whole site', () => {
	const issues = mergeFindings([
		{ mode: 'qa', sessionId: 'q', findings: [finding('a', 'Images missing alt text', { url: 'https://shop.test/blog' })] },
		{ mode: 'sqa', sessionId: 's', findings: [finding('b', 'WCAG 1.1.1: images without text alternatives', { url: 'https://shop.test/checkout' })] }
	]);
	assert.equal(issues.length, 2);
	assert.deepEqual(findingTopics({ title: 'Form field has no label' }), ['form_labels']);
	assert.deepEqual(findingTopics({ title: 'Press Alt key to open' }), []);
});

const finished = (mode, extra = {}) => ({ id: `${mode}-run`, mode, status: 'done', findings: [], ...extra });

test('the combined report names each part, and an unfinished part makes it incomplete', () => {
	const parent = { fullReview: { targetUrl: 'https://shop.test/' } };
	const ok = buildFullReviewReport({ parent, children: [
		{ mode: 'qa', sessionId: 'q', session: finished('qa', { report: { verdict: 'pass_with_issues', summary: 'Two bugs.' }, findings: [finding('q1', 'Broken link')] }) },
		{ mode: 'sqa', sessionId: 's', session: finished('sqa', { report: { verdict: 'gaps_found', verdictLabel: 'Compliance gaps found', summary: 'GDPR gaps.' }, findings: [finding('s1', 'Privacy policy missing')] }) },
		{ mode: 'founder', sessionId: 'f', session: finished('founder', { founder: { report: { verdict: 'polish', verdictLabel: 'Needs polish', readiness: 68, summary: 'Good core.' } } }) }
	] });
	assert.equal(ok.overall, 'issues_found');
	assert.equal(ok.parts.length, 3);
	assert.equal(ok.parts[2].readiness, 68);
	assert.match(ok.summary, /Founder review: Needs polish \(68\/100\)/);
	const broken = buildFullReviewReport({ parent, children: [
		{ mode: 'qa', sessionId: 'q', session: finished('qa', { report: { verdict: 'fail' }, findings: [finding('q1', 'Checkout crashes', { severity: 'critical' })] }) },
		{ mode: 'sqa', sessionId: 's', session: { id: 's', status: 'error', statusDetail: 'The model is unavailable.', findings: [] } },
		{ mode: 'founder', sessionId: 'f', session: finished('founder', { founder: { report: { verdict: 'ready', verdictLabel: 'Ready to grow', readiness: 85 } } }) }
	] });
	assert.equal(broken.overall, 'incomplete');
	assert.match(broken.notCovered[0], /Compliance did not finish: The model is unavailable/);
	const markdown = buildFullReviewMarkdown({ title: 'x', fullReview: { report: broken } });
	assert.match(markdown, /\| QA testing \| Failed \| 1 \|/);
	assert.match(markdown, /## Not covered/);
});

test('state survives a store round-trip and drops unknown children', () => {
	const state = createFullReviewState({ targetUrl: 'https://shop.test/', children: { qa: 'a', sqa: 'b', founder: 'c' }, concurrency: 2 });
	assert.deepEqual(state.children.map(child => child.mode), ['qa', 'sqa', 'founder']);
	const restored = normalizeFullReviewState(JSON.parse(JSON.stringify({ ...state, children: [...state.children, { mode: 'evil', sessionId: 'x' }] })));
	assert.equal(restored.children.length, 3);
	assert.equal(restored.concurrency, 2);
	assert.equal(fullReviewConcurrency({ QASE_FULL_REVIEW_CONCURRENCY: '9' }), 3);
	assert.equal(fullReviewConcurrency({}), 3);
	assert.equal(fullReviewConcurrency({ QASE_FULL_REVIEW_CONCURRENCY: '2' }), 2);
	assert.equal(childSummary({ mode: 'qa', sessionId: 'a' }, undefined).status, 'missing');
});

/** A fake run store and children that the test moves through their lifecycle. */
function harness({ concurrency = 2 } = {}) {
	const sessions = new Map();
	const events = [];
	const make = (id, extra) => { const session = { id, status: 'awaiting_input', findings: [], messages: [], ...extra }; sessions.set(id, session); return session; };
	const qa = make('qa-run', { mode: 'qa' });
	const sqa = make('sqa-run', { mode: 'sqa' });
	const founder = make('founder-run', { mode: 'founder' });
	const parent = make('parent', { mode: 'full', status: 'running', fullReview: createFullReviewState({ targetUrl: 'https://shop.test/', children: { qa: qa.id, sqa: sqa.id, founder: founder.id }, concurrency }) });
	const calls = { started: [], stopped: [], shared: [], answered: [], briefs: [] };
	const runs = {
		getAny: async id => sessions.get(id),
		commit: async (session, type, payload) => { events.push([session.id, type, payload]); },
		setStatus: async (session, status, detail) => { session.status = status; session.statusDetail = detail; },
		addMessage: async (session, message) => { session.messages.push(message); }
	};
	const coordinator = createFullReviewCoordinator({
		runs, pollMs: 10_000,
		startChild: async child => { calls.started.push(child.mode); child.status = 'running'; },
		stopChild: async child => { calls.stopped.push(child.id); child.status = 'done'; },
		shareAccount: async (child, account) => { calls.shared.push([child.id, account.username]); child.qaAuth = { authorized: true }; },
		answerChildCredentials: async (child, answer) => { calls.answered.push([child.id, answer.stored ? 'stored' : 'skip']); },
		answerChildBrief: async (child, text) => { calls.briefs.push([child.id, text]); }
	});
	const finish = (session, extra) => Object.assign(session, { status: 'done', ...extra });
	return { sessions, parent, qa, sqa, founder, coordinator, calls, events, finish };
}

test('children start QA first, at most `concurrency` at a time, and the report is published when all finish', async () => {
	const h = harness({ concurrency: 2 });
	await h.coordinator.tickNow('parent');
	assert.deepEqual(h.calls.started, ['qa', 'sqa'], 'Founder waits for a free slot');
	assert.match(h.parent.statusDetail, /0 of 3 parts done · running: QA, compliance/);
	h.finish(h.sqa, { report: { verdict: 'no_gaps_found', verdictLabel: 'No gaps found in the tested requirements' } });
	await h.coordinator.tickNow('parent');
	assert.deepEqual(h.calls.started, ['qa', 'sqa', 'founder']);
	h.finish(h.qa, { report: { verdict: 'pass' } });
	h.finish(h.founder, { founder: { report: { verdict: 'ready', verdictLabel: 'Ready to grow', readiness: 90 } } });
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.status, 'done');
	assert.equal(h.parent.fullReview.report.overall, 'clean');
	assert.ok(h.parent.fullReview.finalizedAt);
	assert.equal(h.coordinator.isWatching('parent'), false);
});

test('one failed part does not stop the others, and the report says what is missing', async () => {
	const h = harness({ concurrency: 3 });
	await h.coordinator.tickNow('parent');
	h.qa.status = 'error'; h.qa.statusDetail = 'Browser crashed.';
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.status, 'running');
	h.finish(h.sqa, { report: { verdict: 'gaps_found', verdictLabel: 'Compliance gaps found' }, findings: [finding('s1', 'Cookie banner missing')] });
	h.finish(h.founder, { founder: { report: { verdict: 'polish', verdictLabel: 'Needs polish', readiness: 70 } } });
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.status, 'done');
	assert.equal(h.parent.fullReview.report.overall, 'incomplete');
	assert.match(h.parent.fullReview.report.notCovered.join(' '), /QA testing did not finish: Browser crashed/);
});

test('one sign-in card on the parent serves every part; later questions are answered from it', async () => {
	const h = harness({ concurrency: 3 });
	await h.coordinator.tickNow('parent');
	h.qa.status = 'awaiting_input'; h.qa.pendingQuestion = { kind: 'qa_credentials', question: 'shop.test has a sign-in page. Should I test the signed-in part too?' };
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.pendingQuestion.kind, 'qa_credentials');
	assert.equal(h.parent.pendingQuestion.fullReview.mode, 'qa');
	assert.equal(h.parent.status, 'awaiting_input');
	await h.coordinator.answerCredentials(h.parent, { credentials: { username: 'tester', password: 'never-logged', loginUrl: 'https://shop.test/login' } });
	assert.deepEqual(h.calls.shared.map(([id]) => id).sort(), ['founder-run', 'qa-run', 'sqa-run'], 'every part gets the account in its own vault');
	assert.deepEqual(h.calls.answered, [['qa-run', 'stored']]);
	assert.equal(h.parent.pendingQuestion, undefined);
	assert.doesNotMatch(JSON.stringify(h.parent), /never-logged/, 'the parent keeps no password');
	assert.doesNotMatch(JSON.stringify(h.events), /never-logged/);
	// The same question still showing on the child is not answered twice.
	await h.coordinator.tickNow('parent');
	assert.equal(h.calls.answered.length, 1);
	// A part that asks later is answered at once, without showing the card again.
	h.sqa.status = 'awaiting_input'; h.sqa.pendingQuestion = { kind: 'qa_credentials', question: 'shop.test has a sign-in page. Should I assess the signed-in part too?' };
	await h.coordinator.tickNow('parent');
	assert.deepEqual(h.calls.answered.at(-1), ['sqa-run', 'stored']);
	assert.equal(h.parent.pendingQuestion, undefined);
	// A failed sign-in is shown to the person rather than retried with the same account.
	h.sqa.status = 'awaiting_input'; h.sqa.pendingQuestion = { kind: 'qa_credentials', question: 'Signing in didn\'t work. Try another test account?' };
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.pendingQuestion?.fullReview.mode, 'sqa');
});

test('skipping sign-in once skips it for every part', async () => {
	const h = harness({ concurrency: 3 });
	await h.coordinator.tickNow('parent');
	h.founder.status = 'awaiting_input'; h.founder.pendingQuestion = { kind: 'qa_credentials', question: 'Sign in?' };
	await h.coordinator.tickNow('parent');
	await h.coordinator.answerCredentials(h.parent, { skip: true });
	assert.deepEqual(h.calls.answered, [['founder-run', 'skip']]);
	h.qa.status = 'awaiting_input'; h.qa.pendingQuestion = { kind: 'qa_credentials', question: 'Sign in to QA?' };
	await h.coordinator.tickNow('parent');
	assert.deepEqual(h.calls.answered.at(-1), ['qa-run', 'skip']);
});

test('the Founder brief question is relayed and answered through the parent', async () => {
	const h = harness({ concurrency: 3 });
	await h.coordinator.tickNow('parent');
	h.founder.status = 'awaiting_input'; h.founder.pendingQuestion = { kind: 'founder_brief', question: 'What should it achieve?' };
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.pendingQuestion.kind, 'founder_brief');
	await h.coordinator.answerBrief(h.parent, 'More trial sign-ups from agencies');
	assert.deepEqual(h.calls.briefs, [['founder-run', 'More trial sign-ups from agencies']]);
});

test('stopping the review stops running parts and never starts waiting ones', async () => {
	const h = harness({ concurrency: 1 });
	await h.coordinator.tickNow('parent');
	assert.deepEqual(h.calls.started, ['qa']);
	await h.coordinator.stop(h.parent);
	assert.deepEqual(h.calls.stopped, ['qa-run']);
	await h.coordinator.tickNow('parent');
	assert.deepEqual(h.calls.started, ['qa'], 'compliance and Founder never start');
	assert.equal(h.parent.status, 'done');
	assert.equal(h.parent.fullReview.report.overall, 'incomplete');
});

test('a part left interrupted after a restart counts as finished after the grace period', async () => {
	let clock = 1_000_000;
	const h = harness({ concurrency: 3 });
	const coordinator = createFullReviewCoordinator({
		runs: { getAny: async id => h.sessions.get(id), commit: async () => {}, setStatus: async (session, status) => { session.status = status; }, addMessage: async () => {} },
		startChild: async child => { child.status = 'running'; }, stopChild: async () => {}, shareAccount: async () => {}, answerChildCredentials: async () => {}, answerChildBrief: async () => {},
		now: () => clock, pollMs: 10_000
	});
	await coordinator.tickNow('parent');
	h.finish(h.sqa, { report: { verdict: 'not_assessed' } });
	h.finish(h.founder, { founder: { report: { verdict: 'ready' } } });
	h.qa.status = 'interrupted';
	await coordinator.tickNow('parent');
	assert.notEqual(h.parent.status, 'done');
	clock += INTERRUPTED_GRACE_MS + 1;
	await coordinator.tickNow('parent');
	assert.equal(h.parent.status, 'done');
});

test('a question a part already moved past is not relayed again', async () => {
	const h = harness({ concurrency: 3 });
	await h.coordinator.tickNow('parent');
	h.qa.status = 'running';
	h.qa.pendingQuestion = { kind: 'qa_credentials', question: 'Sign in?' };
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.pendingQuestion, undefined, 'a running part is not waiting for anyone');
	assert.equal(h.parent.fullReview.children[0].waitingFor, undefined);
});

test('a compliance finding leads with the problem found, and keeps its requirement', () => {
	const [issue] = mergeFindings([{ mode: 'sqa', sessionId: 's', findings: [finding('s1', 'WCAG 2.2 Level AA 1.4.3: Text has sufficient contrast', { actual: '1 text element has insufficient colour contrast — Examples: "Hello" 1.7:1' })] }]);
	assert.equal(issue.title, '1 text element has insufficient colour contrast');
	assert.equal(issue.requirement, 'WCAG 2.2 Level AA 1.4.3: Text has sufficient contrast');
	const [plain] = mergeFindings([{ mode: 'sqa', sessionId: 's', findings: [finding('s2', 'GDPR Art. 13: Privacy notice names the controller')] }]);
	assert.equal(plain.title, 'GDPR Art. 13: Privacy notice names the controller', 'no observed problem text: keep the requirement');
});

test('when the review finishes, its chat gets the final report and each part gets a note pointing to it', async () => {
	const h = harness({ concurrency: 3 });
	await h.coordinator.tickNow('parent');
	h.finish(h.qa, { report: { verdict: 'pass_with_issues' }, findings: [finding('q1', 'Start button does nothing', { severity: 'high' })] });
	h.finish(h.sqa, { report: { verdict: 'gaps_found', verdictLabel: 'Compliance gaps found' }, findings: [finding('s1', 'Cookie banner missing', { severity: 'critical' })] });
	h.finish(h.founder, { founder: { report: { verdict: 'polish', verdictLabel: 'Needs polish', readiness: 70 } } });
	await h.coordinator.tickNow('parent');
	const brief = h.parent.fullReview.report.brief;
	assert.ok(brief?.headline, 'the report carries a plain-language brief');
	const card = h.parent.messages.filter(message => message.kind === 'full-review-report');
	assert.equal(card.length, 1, 'one final report in the review chat');
	assert.match(card[0].text, new RegExp(brief.headline));
	for (const part of [h.qa, h.sqa, h.founder]) {
		const notes = part.messages.filter(message => message.kind === 'full-review-pointer');
		assert.equal(notes.length, 1, `${part.mode} gets one note`);
		assert.equal(notes[0].parentRunId, 'parent');
	}
	await h.coordinator.tickNow('parent');
	assert.equal(h.parent.messages.filter(message => message.kind === 'full-review-report').length, 1, 'never published twice');
});
