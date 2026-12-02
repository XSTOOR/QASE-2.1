import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaModels, parseModelJson, qaModelSettings } from './models.js';
import { journeyCallBudget } from './planner.js';
import { candidate, mergeCandidates } from './findings.js';
import { triage, HARNESS_NOTE } from './triage.js';
import { describeCandidates } from './engine.js';
import { buildReport, verdictFor } from './report.js';
import { createFrontier } from './crawl.js';
import { buildFindingFixPrompt } from '../../public/fixPromptBuilder.js';

const settings = (overrides = {}) => {
	const base = qaModelSettings({ QASE_API_KEY: 'test-key' }, {});
	return { reasoner: { ...base.reasoner, ...overrides.reasoner }, jev: { ...base.jev, ...overrides.jev } };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('small budgets fund a journey while leaving calls for later stages', async () => {
	assert.deepEqual(journeyCallBudget(12, 2, 1), { allocation: 9, reserve: 1 });
	assert.deepEqual(journeyCallBudget(12, 2, 2), { allocation: 4, reserve: 1 });
	assert.deepEqual(journeyCallBudget(12, 11, 1), { allocation: 0, reserve: 1 });
	assert.equal(journeyCallBudget(1, 0, 1).allocation, 1);
	assert.equal(journeyCallBudget(300, 5, 1).reserve, 25);
	const models = createQaModels({ settings: settings({reasoner:{maxCalls:12}}), fetchImpl: async () => json({}, 503) });
	await models.chat([], {callLimit:1});
	assert.equal(models.state.reasoner.calls, 1, 'a retry cannot spend the next stage’s call');
	await models.chat([], {callLimit:1});
	assert.equal(models.state.reasoner.calls, 1);
	assert.equal(models.reasonerAvailable(), true);
});

test('parseModelJson reads fenced, bare and embedded JSON', () => {
	assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 });
	assert.deepEqual(parseModelJson('Sure! {"issues":[]} hope that helps'), { issues: [] });
	assert.equal(parseModelJson('no json here'), undefined);
});

test('model settings: no key means both models are disabled, never an error', () => {
	const resolved = qaModelSettings({}, {});
	assert.equal(resolved.reasoner.enabled, false);
	assert.equal(resolved.jev.enabled, false);
	const models = createQaModels({ settings: resolved, state: {} });
	assert.equal(models.reasonerAvailable(), false);
	assert.equal(models.jevAvailable(), false);
});

test('reasoner retries transient failures, then opens a circuit instead of throwing', async () => {
	let calls = 0;
	const models = createQaModels({ settings: settings(), state: {}, fetchImpl: async () => { calls++; return json({ error: 'busy' }, 503); } });
	const first = await models.chat([{ role: 'user', content: 'hi' }]);
	assert.equal(first, undefined);
	assert.equal(calls, 3);
	assert.equal(models.reasonerAvailable(), false, 'three consecutive failures open the circuit');
	assert.equal(await models.chat([{ role: 'user', content: 'again' }]), undefined);
	assert.equal(calls, 3, 'an open circuit makes no further requests');
});

test('reasoner records usage and returns text and tool calls', async () => {
	const state = {};
	const usage = [];
	const models = createQaModels({ settings: settings(), state, onUsage: entry => usage.push(entry), fetchImpl: async () => json({
		choices: [{ message: { content: 'ok', tool_calls: [{ id: 't1', function: { name: 'finish', arguments: '{}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 }
	}) });
	const reply = await models.chat([{ role: 'user', content: 'x' }]);
	assert.equal(reply.text, 'ok');
	assert.equal(reply.toolCalls[0].function.name, 'finish');
	assert.equal(state.reasoner.inputTokens, 10);
	assert.equal(usage[0].totalTokens, 15);
});

test('JEV keeps valid answers when the usage receipt is missing or one answer is malformed', async () => {
	const models = createQaModels({ settings: settings(), state: {}, fetchImpl: async () => json({ model: 'jev-1.13', answers: { a: { type: 'noul', noul: 0.8 }, b: { type: 'noul', noul: 7 } } }) });
	const answers = await models.decide({}, { a: { type: 'noul', instructions: 'x' }, b: { type: 'noul', instructions: 'y' } });
	assert.deepEqual(answers, { a: { type: 'noul', noul: 0.8 } });
});

test('JEV rejection (4xx) is not retried and does not throw', async () => {
	let calls = 0;
	const models = createQaModels({ settings: settings(), state: {}, fetchImpl: async () => { calls++; return json({}, 401); } });
	assert.equal(await models.decide({}, { a: { type: 'noul', instructions: 'x' } }), undefined);
	assert.equal(calls, 1);
});

test('candidates from several viewports merge into one finding', () => {
	const base = { detector: 'page.text_overlap', category: 'layout', title: 'Text overlaps', url: 'https://x.test/a', selector: 'h1', actual: 'x', data: { key: 'h1|p' } };
	const merged = mergeCandidates([candidate({ ...base, viewport: 'desktop', severity: 'medium' }), candidate({ ...base, viewport: 'mobile', severity: 'high' })]);
	assert.equal(merged.length, 1);
	assert.deepEqual(merged[0].viewports, ['desktop', 'mobile']);
	assert.equal(merged[0].severity, 'high');
});

test('triage: JEV verdicts promote or dismiss; detector severity moves at most one step', async () => {
	const strong = candidate({ detector: 'page.control_obscured', category: 'layout', severity: 'high', confidence: 0.85, title: 'Button covered', actual: 'covered', url: 'https://x.test/' });
	const weak = candidate({ source: 'visual', detector: 'visual.review', category: 'visual', severity: 'medium', confidence: 0.6, title: 'Maybe misaligned', actual: 'hmm', url: 'https://x.test/' });
	const fetchImpl = async (_url, init) => {
		const body = JSON.parse(init.body);
		const answers = {};
		for (const id of Object.keys(body.questions)) answers[id] = id.startsWith('g') ? { type: 'noul', noul: id === 'g0' ? 0.9 : 0.2 } : { type: 'score', score: 0 };
		return json({ model: 'jev-1.13', answers, usage: { input_tokens: 5, output_tokens: 5 } });
	};
	const models = createQaModels({ settings: settings({ reasoner: { enabled: false } }), state: {}, fetchImpl });
	const result = await triage({ candidates: [strong, weak], models, context: { target: 'https://x.test/' } });
	assert.deepEqual(result.findings.map(item => item.title), ['Button covered']);
	assert.equal(result.findings[0].severity, 'medium', 'graded info → detector severity drops one step only');
	assert.deepEqual(result.dismissed.map(item => item.title), ['Maybe misaligned']);
	assert.deepEqual(result.stats.verifiedBy, ['jev']);
});

test('triage without any model falls back to detector confidence', async () => {
	const models = createQaModels({ settings: qaModelSettings({}, {}), state: {} });
	const result = await triage({ candidates: [
		candidate({ detector: 'page.broken_image', category: 'content', severity: 'medium', confidence: 0.9, title: 'Broken', actual: 'x', url: 'https://x.test/' }),
		candidate({ detector: 'page.missing_h1', category: 'seo', severity: 'info', confidence: 0.4, title: 'No h1', actual: 'x', url: 'https://x.test/' })
	], models, context: { target: 'https://x.test/' } });
	assert.deepEqual(result.findings.map(item => item.title), ['Broken']);
	assert.equal(result.stats.unverified, 2);
});

test('verdicts are deterministic', () => {
	assert.equal(verdictFor({ findings: [], loaded: false }), 'blocked');
	assert.equal(verdictFor({ findings: [{ severity: 'high' }], loaded: true }), 'fail');
	assert.equal(verdictFor({ findings: [{ severity: 'low' }], loaded: true }), 'pass_with_issues');
	assert.equal(verdictFor({ findings: [], loaded: true, coverageGaps: true }), 'partial');
	assert.equal(verdictFor({ findings: [], loaded: true }), 'pass');
});

test('a markup-only indicator stays in the review notes without changing the verdict', async () => {
	const models = createQaModels({settings:qaModelSettings({}, {}),state:{}});
	const result = await triage({models, context:{}, candidates:[candidate({
		detector:'security.csrf_token_missing', category:'security', severity:'low', confidence:0.5,
		title:'Missing form token', actual:'No token in markup', url:'https://app.test/'
	})]});
	assert.equal(result.findings.length,0);
	assert.match(result.dismissed[0].reviewReason,/Server-side request protection was not assessed/);
});

test('report distinguishes widget checks from recorded journey actions and links a completed save', () => {
	const event = {type:'interaction', scenarioId:'explore:save', element:'e1', executed:true, action:'click'};
	const events = [event,{...event,element:'e0',action:'type'},event,{...event,executed:false},{...event,scenarioId:'forms:/new'}];
	const session = {targetUrl:'https://app.test/',hybrid:{runtimeDiagnostics:{events},plan:{scenarios:[{
		formOutcomes:[{path:'/new',form:1,receipt:{heading:'Record saved'}}]
	}]}}};
	const report = buildReport({session,coverage:{pages:1,viewports:['desktop'],interactions:0,forms:1},
		models:createQaModels({settings:qaModelSettings({}, {})}),findings:[],dismissed:[],limitations:[],loaded:true});
	assert.equal(report.qaEngine.coverage.journeyActions,3);
	assert.match(report.summary,/3 recorded journey actions on controls, 1 form/);
	assert.ok(report.covered.some(text => text.includes('Record saved')));
});

test('report lists coverage, limitations and model usage', () => {
	const models = createQaModels({ settings: qaModelSettings({}, {}), state: {} });
	const report = buildReport({ session: { targetUrl: 'https://x.test/' }, findings: [{ title: 'A', severity: 'low' }], dismissed: [], loaded: true, models, triageStats: {},
		coverage: { pages: 3, viewports: ['desktop', 'mobile'], interactions: 4, forms: 1, securityChecks: 30, injectionUrls: 2 },
		limitations: [{ message: 'Exploration skipped', affectsCoverage: false }] });
	assert.equal(report.verdict, 'pass_with_issues');
	assert.deepEqual(report.notCovered, ['Exploration skipped']);
	assert.ok(report.covered.some(line => line.includes('3 pages')));
	assert.equal(report.qaEngine.models.reasoner.used, false);
});

test('a planned save stays a report gap until its own validated form has a receipt', () => {
	const scenario = {saveTarget:{path:'/notes',form:1},state:'passed'};
	const session = {targetUrl:'https://app.test/',hybrid:{plan:{scenarios:[scenario]}}};
	const args = {session, models:createQaModels({settings:qaModelSettings({}, {})}), findings:[], dismissed:[], limitations:[],
		coverage:{pages:1,viewports:['desktop']}, loaded:true, triageStats:{}};
	const other = {path:'/other',form:1,validation:'Required',submitted:true,receipt:{heading:'Note saved'}};
	for (const outcomes of [[],[other],[{...other,path:'/notes',receipt:undefined}]]) {
		scenario.formOutcomes = outcomes;
		const report = buildReport(args);
		assert.equal(report.verdict,'partial');
		assert.match(report.qaEngine.formSaveGaps[0],/Planned save on \/notes/);
		assert.ok(report.notCovered.includes(report.qaEngine.formSaveGaps[0]));
	}
	scenario.formOutcomes = [{...other,path:'/notes'}];
	assert.equal(buildReport(args).verdict,'pass');
});

test('fix prompts include element, viewports and the suggested fix', () => {
	const prompt = buildFindingFixPrompt({ title: 'Menu behind content', severity: 'high', category: 'layout', url: 'https://x.test/', expected: 'On top', actual: 'Behind', selector: '#menu', viewports: ['desktop'], fix: 'Raise the z-index.' });
	assert.match(prompt, /Element: #menu/);
	assert.match(prompt, /Viewports: desktop/);
	assert.match(prompt, /## Suggested fix\nRaise the z-index\./);
});

test('crawl frontier stays in scope, skips destructive and binary URLs, and caps URL patterns', () => {
	const frontier = createFrontier({ start: 'https://x.test/', inScope: url => url.startsWith('https://x.test/'), maxPages: 10 });
	assert.equal(frontier.add('https://other.test/'), false);
	assert.equal(frontier.add('/logout'), false);
	assert.equal(frontier.add('/file.pdf'), false);
	assert.equal(frontier.add('/item/1'), true);
	assert.equal(frontier.add('/item/2'), true);
	assert.equal(frontier.add('/item/3'), false, 'at most two URLs per pattern');
});

test('triage: a verifier confident it is a false positive dismisses even a high-confidence detector', async () => {
	const toggle = candidate({ detector: 'motion.slow_animation', category: 'animation', severity: 'low', confidence: 0.85, title: '"Google" animation takes 1.0 s', actual: 'spinner', url: 'https://x.test/login' });
	const header = candidate({ detector: 'security.csp_missing', category: 'security', severity: 'medium', confidence: 0.95, title: 'No CSP', actual: 'missing', url: 'https://x.test/' });
	let seenContext;
	const fetchImpl = async (_url, init) => {
		const body = JSON.parse(init.body);
		seenContext = body;
		const answers = {};
		for (const [id, question] of Object.entries(body.questions)) answers[id] = question.type === 'noul' ? { type: 'noul', noul: id === 'g0' ? 0.8 : 0.2 } : { type: 'score', score: 3 };
		return json({ model: 'jev-1.13', answers, usage: { input_tokens: 5, output_tokens: 5 } });
	};
	const models = createQaModels({ settings: settings({ reasoner: { enabled: false } }), state: {}, fetchImpl });
	const result = await triage({ candidates: [toggle, header], models, context: { target: 'https://x.test/', blocked: '3 write requests were blocked.' } });
	assert.deepEqual(result.findings.map(item => item.title), ['No CSP']);
	assert.equal(result.findings[0].severity, 'medium', 'a one-step-higher grade does not inflate a measured severity');
	assert.deepEqual(result.dismissed.map(item => item.title), ['"Google" animation takes 1.0 s']);
	assert.ok(JSON.stringify(seenContext).includes('blocks every write request'), 'JEV is told how the harness works');
	assert.match(HARNESS_NOTE, /Failed to fetch/);
});

test('the same automated finding on several pages becomes one finding listing every page', () => {
	const make = path => candidate({ detector: 'page.zoom_disabled', category: 'accessibility', severity: 'medium', confidence: 0.95, title: 'Pinch-zoom is disabled', actual: 'meta', url: `https://x.test${path}`, viewport: 'desktop', data: { key: 'zoom' } });
	const merged = mergeCandidates([make('/login'), make('/register'), make('/forgot-password')]);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].urls.length, 3);
	const explorer = [candidate({ source: 'explorer', detector: 'agent.exploration', title: 'A', actual: 'a', url: 'https://x.test/a' }), candidate({ source: 'explorer', detector: 'agent.exploration', title: 'B', actual: 'b', url: 'https://x.test/b' })];
	assert.equal(mergeCandidates(explorer).length, 2, 'distinct model findings are kept apart');
});

test('narration summarises candidates by category', () => {
	assert.equal(describeCandidates([]), 'nothing suspicious');
	const list = ['layout', 'accessibility', 'accessibility'].map(category => ({ category }));
	assert.equal(describeCandidates(list), '3 possible issues (2 accessibility, 1 layout)');
});
