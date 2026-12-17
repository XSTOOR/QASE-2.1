import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedSummary, refineWithReasoner } from './report.js';
import { choosePageTool } from './pageTools.js';
import { createQaModels, qaModelSettings } from './models.js';
import { scopedRequest, scopedScenarios, scopedOutcome, standardChecks, prioritizePageTools } from './scopedTools.js';

const url = 'https://fixture.test/';
function setup() {
	const session = { id: 'run', mode: 'qa', selectedTests: ['navigation', 'forms', 'responsive'],
		scopeSelection: ['forms', 'desktop-layout'] };
	const request = scopedRequest(session);
	const pending = scopedScenarios([url], request, session, { isMobile: false }, { page: () => ({}) })
		.map(check => ({ ...check, state: 'pending' }));
	const calls = [];
	const adapters = Object.fromEntries(['forms', 'layout', 'scroll', 'navigation'].map(tool => [tool, {
		inspect: () => { calls.push('inspect ' + tool); return { [tool === 'forms' ? 'main' : 'document']: 1 }; },
		execute: selection => { calls.push('execute ' + tool); return { ...selection }; }
	}]));
	const models = { driver: 'jev', jevActionsAvailable: () => true, decide: (context, questions) => {
		assert.deepEqual(context.available, Object.keys(questions.tool.criteria).filter(id => id !== 'skip').map(id => ({ id, targets: 1 })));
		assert.equal(context.preferred, undefined);
		calls.push(Object.keys(questions.tool.criteria));
		return { tool: { type: 'choice', choice: 'forms_main' } };
	} };
	return { session, pending, adapters, models, calls, page: { url: () => url }, inScope: () => true, deadline: Date.now() + 15000 };
}

test('eight default tests share one plan with the existing supplemental executors', () => {
	const session = { id: 'run', mode: 'qa',
		selectedTests: ['navigation', 'forms', 'authentication', 'search', 'responsive', 'console_health', 'broken_links', 'media'],
		scopeSelection: ['forms', 'navigation', 'desktop-layout', 'mobile-layout', 'console-errors', 'ui-consistency', 'content-validation', 'accessibility'] };
	const request = scopedRequest(session);
	assert.equal(request.standard, true);
	assert.deepEqual(request.tools, ['navigation', 'forms', 'layout', 'scroll']);
	const tools = scopedScenarios([url], request, session, { isMobile: false }, { page: () => ({ features: { forms: 1 } }) });
	const extra = ['search', 'media', 'links', 'history', 'persistence', 'page_audit', 'websocket', 'keyboard', 'interactions'];
	const all = [...extra, 'forms', 'viewports', 'navigation', 'explore', 'security_origin'].map(unit => ({ unit }));
	const supplemental = standardChecks(all, session);
	assert.deepEqual(supplemental.map(c => c.unit), extra);
	assert.ok(supplemental.every(c => c.standardCheck && !tools.some(t => t.unit === c.unit)));
	assert.equal(scopedRequest(session, 'Find my last order'), undefined);
	assert.equal(scopedRequest({ ...session, mode: 'founder' }), undefined);
});

test('simple combinations honor edits, custom journeys retain their existing path', () => {
	const { session, pending } = setup();
	assert.deepEqual(pending.map(c => c.unit), ['forms', 'layout', 'scroll']);
	assert.deepEqual(scopedRequest(session, 'Test navigation and forms').tools, ['forms']);
	assert.deepEqual(scopedRequest(session, 'Only check scrolling, forms and layout.').tools, ['scroll', 'forms', 'layout']);
	assert.deepEqual(scopedRequest(session, 'Only test navigation').tools, []);
	assert.deepEqual(scopedRequest(session, 'Only test layout').tools, ['layout']);
	assert.equal(scopedRequest(session, 'Save a note and verify the receipt'), undefined);
	assert.equal(scopedRequest({ ...session, mode: 'sqa' }), undefined);
	assert.equal(scopedRequest({ ...session, selectedTests: ['navigation','forms','search'], scopeSelection: ['navigation','forms','search'] }), undefined);
});

test('JEV sees only pending in-scope sections and duplicate dispatch runs once', async () => {
	const args = setup();
	args.pending.push({ id: 'unexpected', unit: 'navigation', page: url, state: 'pending' });
	args.pending.find(item => item.unit === 'layout').state = 'passed';
	const decision = await choosePageTool(args);
	assert.equal(decision.check.unit, 'forms');
	decision.check.state = 'running';
	const [first, second] = await Promise.all([decision.execute(), decision.execute()]);
	assert.equal(first.status, 'dispatched');
	assert.equal(second.status, 'blocked');
	assert.deepEqual(args.calls, ['inspect forms', 'inspect scroll', ['forms_main', 'scroll_document', 'skip'], 'execute forms']);
});

test('reasoner priorities guide JEV without widening a saved plan or dictating its action', async () => {
	const args = setup();
	const before = structuredClone(args.pending);
	const result = await prioritizePageTools([...args.pending, { unit: 'links', standardCheck: true }], {
		reasonerAvailable: () => true,
		json: async (messages, options) => {
			assert.equal(options.purpose, 'planning');
			assert.deepEqual(JSON.parse(messages[1].content), { availableChecksByUnit: { forms: 1, layout: 1, scroll: 1 } });
			return { order: ['layout', 'scroll', 'forms'] };
		}
	});
	assert.equal(result.source, 'reasoner');
	args.models.decide = context => {
		assert.equal(context.preferred, 'layout_scroll_document');
		return { tool: { type: 'choice', choice: 'forms_main' } };
	};
	const decision = await choosePageTool({ ...args, priorities: result.order });
	assert.equal(decision.check.unit, 'forms');
	assert.deepEqual(args.pending, before);
});

test('planning budgets for reasoning and rejects even parseable truncated or refused replies', async () => {
	const { pending } = setup();
	const order = ['layout', 'scroll', 'forms'];
	for (const [finish_reason, refusal, valid] of [['length', null, false], ['stop', 'refused', false], ['stop', null, true]]) {
		const requests = [];
		const models = createQaModels({
			settings: qaModelSettings({ QASE_API_KEY: 'fixture', QASE_REASONER_MODEL: 'z-ai/glm-5.2' }, {}),
			async fetchImpl(url, init) {
				requests.push(JSON.parse(init.body));
				return Response.json({ choices: [{ finish_reason, message: { refusal, content: JSON.stringify({ order }) } }],
					usage: { completion_tokens: 1100 } });
			}
		});
		const priority = await prioritizePageTools(pending, models);
		assert.equal(priority.source, valid ? 'reasoner' : 'deterministic');
		assert.deepEqual(priority.order, valid ? order : pending.map(item => item.unit));
		assert.equal(requests.length, 1);
		assert.ok(requests[0].max_tokens >= 1100 && requests[0].max_tokens <= 2500);
		assert.equal(models.state.reasoner.outputTokens, 1100);
	}
});

test('unavailable, incomplete, invented or duplicated priorities retain the original order', async () => {
	const { pending } = setup();
	for (const order of [null, [], ['forms'], ['forms', 'layout', 'send'], ['forms', 'forms', 'layout'], 'error']) {
		const result = await prioritizePageTools(pending, {
			reasonerAvailable: () => order !== null,
			json: async () => {
				if (order === 'error') throw Error('offline');
				return { order };
			}
		});
		assert.equal(result.source, 'deterministic');
		assert.deepEqual(result.order, ['forms', 'layout', 'scroll']);
	}
});

test('an inconclusive check can be summarized without any confirmed findings', async () => {
	const models = { reasonerAvailable: () => true, json: async (messages, options) => {
		assert.equal(options.purpose, 'report');
		assert.match(messages[1].content, /"navigation":\{"inconclusive":1\}/);
		assert.doesNotMatch(messages[1].content, /sensitive-page-text/);
		return { summary: 'Navigation still needs review.' };
	} };
	const checks = [{ unit: 'navigation', state: 'inconclusive', evidence: ['sensitive-page-text'] }];
	assert.equal((await refineWithReasoner({ models, target: url, findings: [], checks })).summary, 'Navigation still needs review.');
	assert.deepEqual(await refineWithReasoner({ models, target: url, findings: [] }), {});
});

test('one confirmed finding explains multiple failed keyboard checks without sending their page IDs', async () => {
	const checks = ['a', 'b', 'c'].map(id => ({ id: 'private-' + id, page: 'private-' + id, unit: 'keyboard', state: 'failed' }));
	const findings = [{ title: 'Page has no main landmark', actual: 'No main', severity: 'low',
		scenarioIds: [...checks.map(c => c.id), checks[0].id] }];
	let prompt;
	const models = { reasonerAvailable: () => true, json: async messages => { prompt = messages[1].content; } };
	await refineWithReasoner({ models, target: url, findings, checks });
	assert.match(prompt, /Page has no main landmark \(linked checks \{"keyboard":3\}\)/);
	assert.doesNotMatch(prompt, /private-/);
	assert.match(prompt, /Verified on 3 distinct page/);
	const reply = summary => refineWithReasoner({ target: url, findings, checks, coverage: { pages: 4 },
		models: { reasonerAvailable: () => true, json: async () => ({ summary }) } });
	const fallback = 'QASE recorded 3 checks. 3 failed and 0 were inconclusive. QASE confirmed 1 distinct finding.';
	assert.equal((await reply('No main landmark on all four pages.')).summary, fallback);
	assert.equal((await reply('Four issues explain all 15 failed checks.')).summary, fallback);
	assert.equal((await reply('The issue affects every page.')).summary, fallback);
	assert.equal((await reply('Verified on three pages.')).summary, 'Verified on three pages.');
});

test('a summary cannot undercount unresolved checks after a partial navigation run', async () => {
	const checks = ['navigation', 'keyboard', 'page_audit'].flatMap((unit, i) =>
		Array.from({ length: [6, 3, 2][i] }, () => ({ unit, state: 'inconclusive' })));
	const review = async summary => (await refineWithReasoner({ target: url, checks, findings: [],
		models: { reasonerAvailable: () => true, json: async () => ({ summary }) }
	})).summary;
	for (const count of ['9 checks are unresolved', '9 inconclusive checks', '9 checks were inconclusive']) {
		assert.match(await review(count), /11 were inconclusive/);
	}
	assert.equal(await review('11 checks are unresolved.'), '11 checks are unresolved.');
	assert.equal(await review('6 navigation checks were inconclusive.'), '6 navigation checks were inconclusive.');
});

test('recorded browser outcomes need only one compact request for optional guidance', async () => {
	let calls = 0;
	const models = { reasonerAvailable: () => true, json: async (messages, options) => {
		calls++;
		assert.equal(options.singleAttempt, true);
		assert.ok(options.maxTokens < 3000);
		assert.doesNotMatch(messages[1].content, /unused detail/);
		assert.match(messages[1].content, /Example issue/);
		assert.match(messages[1].content, /verification step per index/);
		assert.doesNotMatch(messages[1].content, /Recorded check outcomes by unit/);
		return { fixes: [{ index: 0, fix: 'Check the destination' }] };
	} };
	const result = await refineWithReasoner({ models, target: url, findings: [{ title: 'Example issue', actual: 'Missing' }],
		checks: [{ unit: 'navigation', state: 'passed', navigation: { controls: [{ actual: '/' }] } }],
		limitations: [{ message: 'unused detail' }] });
	assert.equal(calls, 1);
	assert.equal(result.fixes.get(0), 'Check the destination');
});

test('the report distinguishes link clicks from distinct URL requests', async () => {
	const coverage = { navigationClicks: 4, linksChecked: 3 };
	const checks = [{ unit: 'navigation', state: 'inconclusive' }];
	const models = { reasonerAvailable: () => true, json: async messages => {
		assert.match(messages[1].content, /4 navigation controls.*3 distinct URLs/);
		return { summary: 'Only 3 links were checked.' };
	} };
	const result = await refineWithReasoner({ models, target: url, findings: [], coverage, checks });
	assert.match(result.summary, /4 navigation controls.*3 distinct URLs/);
	assert.doesNotMatch(result.summary, /Only 3 links/);
});

test('a failed fragment, a successful HTTP request and an unverified animation remain separate', () => {
	const checks = [{ unit: 'navigation', state: 'passed', navigation: { controls: [{ actual: '/ok', verdict: 'passed' }] } },
		{ unit: 'interactions', state: 'inconclusive', reason: 'Animation timing inconclusive' },
		{ unit: 'page_audit', tested: 1, state: 'failed' }];
	const summary = checkedSummary(checks, [{ title: 'Missing #example section' }], { pages: 1, linksChecked: 1, visualReviews: 0 });
	assert.match(summary, /1 passed, 1 failed and 1 was inconclusive/);
	assert.match(summary, /Missing #example section/);
	assert.match(summary, /Review 1 interaction check/);
	assert.match(summary, /Browser page audits ran/);
	assert.doesNotMatch(summary, /could not confirm|no broken links|Review 1 navigation/i);
});

test('a paired JEV choice produces two separate dispatches and rechecks scope for the second', async () => {
	for (const revoked of [false, true]) {
		const args = setup();
		args.models.decide = (_, questions) => {
			assert.deepEqual(Object.keys(questions.tool.criteria).sort(), ['forms_main', 'layout_scroll_document', 'skip']);
			return { tool: { type: 'choice', choice: 'layout_scroll_document' } };
		};
		const decision = await choosePageTool(args);
		assert.equal(decision.check.unit, 'layout');
		assert.equal(decision.next.check.unit, 'scroll');
		assert.notEqual(decision.selection.checkId, decision.next.selection.checkId);
		assert.equal((await decision.execute()).status, 'dispatched');
		if (revoked) args.session.scopeSelection = ['forms'];
		assert.equal((await decision.next.execute()).status, revoked ? 'blocked' : 'dispatched');
		assert.equal((await decision.next.execute()).status, 'blocked');
		assert.deepEqual(args.calls.filter(c => c.startsWith('execute')), revoked ? ['execute layout'] : ['execute layout', 'execute scroll']);
	}
});

test('a different profile, removed check or side effect prevents a paired action', async () => {
	for (const change of [{ profile: 'mobile' }, { state: 'passed' }, { sideEffects: true }]) {
		const args = setup();
		Object.assign(args.pending.find(c => c.unit === 'scroll'), change);
		args.models.decide = (_, questions) => {
			assert.ok(!questions.tool.criteria.layout_scroll_document);
			return { tool: { type: 'choice', choice: 'layout_scroll_document' } };
		};
		assert.equal((await choosePageTool(args)).status, 'blocked');
		assert.ok(args.calls.every(c => c.startsWith('inspect')));
	}
});

test('an expired budget, cancelled run or unregistered tool cannot trigger a fallback action', async () => {
	const args = setup();
	args.models.jevActionsAvailable = () => false;
	assert.match((await choosePageTool(args)).reason, /budget/);
	await assert.rejects(choosePageTool({ ...args, signal: AbortSignal.abort() }), { name: 'AbortError' });
	assert.equal((await choosePageTool({ ...args, adapters: {} })).status, 'blocked');
	assert.equal((await choosePageTool({ ...args, deadline: Date.now() - 1 })).status, 'blocked');
	assert.ok(args.calls.every(item => item.startsWith('inspect')));
});

test('a changed check, scope or viewport invalidates a queued choice', async () => {
	for (const change of [{ id: 'other' }, { state: 'passed' }, { profile: 'mobile' }, { page: url + 'new' }]) {
		const args = setup();
		const decision = await choosePageTool(args);
		Object.assign(decision.check, change);
		assert.equal((await decision.execute()).status, 'blocked');
		assert.ok(!args.calls.includes('execute forms'));
	}
	const args = setup();
	const decide = args.models.decide;
	args.models.decide = (...params) => {
		args.session.scopeSelection = ['desktop-layout'];
		return decide(...params);
	};
	assert.equal((await choosePageTool(args)).status, 'blocked');
});

test('no tool gets a pass for selection alone or a layout finding for unrelated evidence', () => {
	for (const result of [{}, { verdict: 'passed' }, { verdict: 'failed', expected: 'required', actual: 'unknown' }]) {
		const dispatch = { status: 'dispatched', selection: { tool: 'forms', section: 'main' }, result };
		const outcome = scopedOutcome(dispatch, {}, { viewport: { width: 400, height: 800 } }, 'webkit', assert.fail, {});
		assert.equal(outcome.tested, 0);
		assert.ok(outcome.inconclusive);
	}
});
