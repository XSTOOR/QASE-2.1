import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCardReviews, cardConflicts, reviewNavigationIntent } from './navigationIntent.js';
import { navigationSnapshot } from './navigationTool.js';
import { createQaModels, qaModelSettings } from './models.js';

const control = extra => ({
	label: 'DPA', actual: '/legal/dpa/', declared: '/legal/dpa/', status: 200, title: 'Data Processing Addendum — Site',
	heading: 'Data Processing Addendum', verdict: 'inconclusive', reviewable: true, reason: 'Review', ...extra
});
function fixture(controls = [control()]) {
	const session = { id: 'run', mode: 'qa', selectedTests: ['navigation'] };
	const check = { id: 'nav', unit: 'navigation', state: 'inconclusive',
		navigation: { controls, eligible: controls.length, runId: 'run', checkId: 'nav', verdict: 'inconclusive' } };
	const requests = [];
	const models = { reasonerAvailable: () => true, reasonerModel: 'fixture', json: async (messages, options) => {
		const batch = JSON.parse(messages[1].content);
		requests.push({ batch, options });
		return { matches: batch.map(row => row.id) };
	} };
	const opts = { session, checks: [check], models, deadline: Date.now() + 15000, callsLeft: 3, redact: value => value };
	return { opts, check, requests };
}

test('the same observed destination is reviewed once without sharing a click or a screenshot', async () => {
	const { opts, check, requests } = fixture([control({ artifactId: 'a' }), control({ artifactId: 'b' })]);
	const changed = await reviewNavigationIntent(opts);
	assert.deepEqual([...changed], [check]);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].batch.length, 1);
	assert.equal(requests[0].options.singleAttempt, true);
	const result = navigationSnapshot(check.navigation);
	assert.equal(result.verdict, 'passed');
	assert.deepEqual(result.controls.map(c => c.artifactId), ['a', 'b']);
	assert.ok(result.controls.every(c => c.intent.model === 'fixture' && !c.reason));
	assert.equal(navigationSnapshot({ ...check.navigation, eligible: 3 }).verdict, 'inconclusive');
	assert.equal(navigationSnapshot({ ...check.navigation, truncated: true }).verdict, 'inconclusive');
});

test('repeated article cards require a separate confirmed content finding, not HTTP success', () => {
	const card = 'A better way to write software';
	const article = { heading: 'What makes a great company culture', title: 'What makes a great company culture | News', artifactId: 'a' };
	const { check } = fixture([control({ ...article, card, label: card, index: 3 }), control({ ...article, label: 'News ' + card, index: 5 })]);
	check.evidence = ['0 of 2 link outcomes verified.'];
	check.page = 'https://fixture.test/';
	assert.deepEqual(cardConflicts(check, 'old'), []);
	const issues = cardConflicts(check, 'run');
	assert.equal(issues.length, 1);
	applyCardReviews(check, [], 'run');
	assert.equal(check.state, 'inconclusive');
	applyCardReviews(check, [{ ...issues[0], scenarioIds: [check.id] }], 'run');
	assert.equal(check.state, 'failed');
	assert.deepEqual(check.navigation.controls.map(i => i.verdict), ['failed', 'failed']);
	assert.match(check.evidence[0], /2 of 2/);
});

test('a contact CTA or price requires independent page content and reviewed evidence', async () => {
	const contact = { label: 'Talk to us live', title: 'Contact our team: live room', heading: 'The team', declared: '/contact/', actual: '/contact/' };
	const price = { label: "See how it's priced", title: 'Pricing: plans', heading: 'Pick a plan', actual: '/pricing/', declared: '/pricing/' };
	const trust = { label: 'Trust & Security Our policy', title: 'Privacy and security', heading: 'Your rights', actual: '/trust/', declared: '/trust/' };
	const { opts, check } = fixture([control(contact), control(price), control(trust), control({ ...contact, topic: 'TALK TO US LIVE' }),
		control({ ...price, price: '$20' }), control({ ...trust, topic: 'Trust & Security' })]);
	await reviewNavigationIntent(opts);
	assert.deepEqual(check.navigation.controls.map(c => c.verdict), ['inconclusive','inconclusive','inconclusive','passed','passed','passed']);
	assert.match(check.navigation.controls[3].intent.proof, /navigation only/);
});

test('a positive answer cannot authorize a conflicting page, redirect, action, error or unsupported destination', async () => {
	const { opts, check, requests } = fixture([control(), ...[
		{ actual: '/other/' }, { status: 404 }, { heading: '' }, { heading: 'Page not found' },
		{ heading: 'About us', title: 'About us', label: 'Contact us' }, { label: 'Talk to us live', heading: 'Talk to us live now' },
		{ reviewable: false }, { status: undefined }, { actual: undefined }, { title: '' }
	].map(control)]);
	await reviewNavigationIntent(opts);
	assert.equal(requests[0].batch.length, 1);
	const result = navigationSnapshot(check.navigation);
	assert.equal(result.verdict, 'inconclusive');
	assert.equal(result.controls.filter(c => c.verdict === 'passed').length, 1);
	assert.equal(result.reason, 'Review');
});

test('a section needs actual visible child links and a positive review', async () => {
	const blog = { label: 'Blog', actual: '/blog/', declared: '/blog/', heading: 'Latest writing', title: 'Essays and analysis' };
	const { opts, check, requests } = fixture([control({ ...blog, childLinks: 5 }), control({ ...blog, childLinks: 0 })]);
	await reviewNavigationIntent(opts);
	assert.equal(requests[0].batch.length, 1);
	assert.deepEqual(check.navigation.controls.map(c => c.verdict), ['passed', 'inconclusive']);
});

test('no promotion for an outage, rejection, malformed reply, duplicate or unknown ID', async () => {
	for (const reply of [undefined, {}, { matches: [] }, { matches: ['n1','n1'] }, { matches: ['n1','n2'] }, { matches: 'n1' }]) {
		const { opts, check } = fixture();
		opts.models.json = async () => { if (!reply) throw new Error('offline'); return reply; };
		assert.equal((await reviewNavigationIntent(opts)).size, 0);
		assert.equal(check.navigation.controls[0].verdict, 'inconclusive');
	}
});

test('no request for a stale run, private data, missing scope or an exhausted reserve', async () => {
	for (const change of [o => { o.session.id = 'other'; }, o => { o.session.selectedTests = []; },
		o => { o.session.hybrid = { signedIn: true }; }, o => { o.callsLeft = 2; }, o => { o.deadline = Date.now(); },
		o => { o.redact = () => ({}); }, o => { o.signal = AbortSignal.abort(); }]) {
		const { opts, requests } = fixture();
		change(opts);
		await reviewNavigationIntent(opts);
		assert.equal(requests.length, 0);
	}
});

test('scope is checked again after the model returns', async () => {
	const { opts, check } = fixture();
	opts.models.json = async () => { opts.session.selectedTests = []; return { matches: ['n1'] }; };
	assert.equal((await reviewNavigationIntent(opts)).size, 0);
	assert.equal(check.navigation.controls[0].verdict, 'inconclusive');
});

test('a transient gateway failure spends one call and leaves the check unresolved', async () => {
	const { opts, check } = fixture();
	const settings = qaModelSettings({ QASE_REASONER_API_KEY: 'fixture', QASE_QA_REASONER_CALLS: '3' }, {});
	let calls = 0;
	opts.models = createQaModels({ settings, fetchImpl: async () => { calls++; return new Response('unavailable', { status: 503 }); } });
	await reviewNavigationIntent(opts);
	assert.equal(calls, 1);
	assert.equal(check.navigation.controls[0].verdict, 'inconclusive');
});
