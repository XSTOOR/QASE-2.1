import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedCoverage } from '../../public/qaSelectedCoverage.js';

test('the same recorded viewport twice cannot establish responsive coverage', () => {
	const playerViews = [{ key: 'wide', viewport: { width: 1504, height: 1003 } },
		{ key: 'phone', viewport: { width: 390, height: 844 } }];
	const auditedViews = [{ key: 'wide' }, { key: 'wide' }];
	const scenarios = [{ id: 'page-0', unit: 'page', toolEvidence: { page_audit: { tested: 2, auditedViews } } }];
	const check = () => selectedCoverage({ selectedTests: ['responsive'], playerViews, scenarios })[0];
	assert.equal(check().gap, true);
	auditedViews[1] = { key: 'phone' };
	assert.equal(check().gap, false);
	scenarios.push({ id: 'page-1', unit: 'page', toolEvidence: { page_audit: { tested: 0 } } });
	assert.equal(check().status, 'Partial');
	assert.equal(check().gap, true);
	scenarios[1].toolEvidence.page_audit = { tested: 2 };
	assert.equal(check().gap, true);
});

test('player reports unverified media and a discovered sign-in as coverage gaps', () => {
	const playerViews = [{ key: 'desktop', viewport: { width: 1440, height: 900 } }];
	const graph = { pages: [{ status: 200 }], auth: { detected: true }, features: { media: true } };
	const scenarios = [
		{ id: 'page-0', unit: 'page', mediaObserved: 1, toolEvidence: { media: { tested: 1 } } },
		{ id: 'page-1', unit: 'page', mediaObserved: 1, toolEvidence: { media: { tested: 0, inconclusive: 'Media metadata did not load.' } } }
	];
	const rows = selectedCoverage({ selectedTests: ['media', 'authentication'], playerViews, graph, scenarios });
	assert.deepEqual(rows.map(row => row.status), ['Partial', 'Blocked']);
	assert.ok(rows.every(row => row.gap));
	scenarios[1].toolEvidence.media = { tested: 1 };
	assert.equal(selectedCoverage({ selectedTests: ['media'], playerViews, graph, scenarios })[0].status, 'Executed');
});

test('player selection coverage reflects individual tools without counting another page pass', () => {
	const scenarios = [
		{ id: 'page-0', unit: 'page', state: 'passed', toolEvidence: {
			page_audit: { tested: 1 }, navigation: { tested: 3 }, forms: { tested: 0 }
		} },
		{ id: 'page-1', unit: 'page', state: 'failed', toolEvidence: {
			page_audit: { tested: 1 }, navigation: { tested: 1, inconclusive: 'Link response unavailable.' }
		} },
		{ id: 'site', unit: 'site', state: 'passed', tested: 3 }
	];
	const selectedTests = ['navigation', 'forms', 'responsive', 'console_health', 'broken_links', 'search'];
	const playerViews = [{ viewport: { width: 1440, height: 900 } }];
	const rows = selectedCoverage({ selectedTests, scenarios, playerViews });
	assert.deepEqual(rows.map(row => row.status), ['Partial', 'Not run', 'Limited', 'Monitored', 'Executed', 'Not run']);
	assert.deepEqual(rows[0].checkIds, ['page-0', 'page-1']);
	assert.match(rows[0].reason, /Link response unavailable/);
	assert.deepEqual(rows[4].checkIds, ['site']);
	assert.equal(rows[4].gap, false);
	assert.equal(rows[2].gap, true);
});
import { createQaModels, qaModelSettings } from './models.js';
import { executionQueue, navigationReviewMs, pageDeadline, reviewReserve } from './engine.js';
import { evaluateCompletion } from './completionGate.js';

const graph = { pages: { '/': { status: 200 } }, auth: { detected: false }, features: { forms: 1 } };

test('a repeated Firefox drain never consumes the final navigation review window', () => {
	assert.equal(navigationReviewMs(400000), 30000);
	assert.equal(navigationReviewMs(150000), 18000);
	assert.equal(navigationReviewMs(35000), 15000);
	assert.equal(navigationReviewMs(15000), 15000);
	assert.equal(navigationReviewMs(4900), 4900);
	assert.equal(navigationReviewMs(-5), 0);
});
const form = { id: 'forms:/', unit: 'forms', phase: 'page', tested: 1, state: 'passed' };

test('every choice gets a row without inventing checks, including security and missing targets', () => {
	const selectedTests = ['navigation', 'forms', 'authentication', 'search', 'responsive', 'console_health', 'broken_links', 'media',
		'security_authentication', 'security_authorization', 'security_input_validation', 'security_sql_injection'];
	const scenarios = [{ ...form, evidence: ['Checked form for client-side validation.'] }, { ...form, id: 'forms:/two', state: 'not_executed', tested: 0, reason: 'Time expired' },
		{ ...form, id: 'page_audit:/', unit: 'page_audit', state: 'inconclusive', reason: 'Contrast', evidence: ['Audited / (console, network).'] },
		{ ...form, id: 'injection:/', unit: 'injection', evidence: ['SQL-error observations recorded.'] }];
	const rows = selectedCoverage({ selectedTests, scenarios, graph });
	assert.deepEqual(rows.map(row => row.id), selectedTests);
	assert.deepEqual(rows.map(row => row.status), ['Not run', 'Partial', 'No target', 'No target', 'Not run', 'Monitored',
		'Not run', 'No target', 'No target', 'No target', 'Partial', 'Limited']);
	assert.match(rows[1].reason, /Time expired/);
	assert.deepEqual(rows[1].checkIds, ['forms:/', 'forms:/two']);
	assert.ok(rows.slice(8).every(row => row.gap));
	assert.deepEqual(rows[10].observations.map(item => item.status), ['Observed', 'Unverified']);
	assert.equal(rows[11].observations[1].status, 'Unverified');
	assert.equal(scenarios.length, 4);
});

test('shared scenarios only credit findings specific to the selected security outcome', () => {
	const injection = { ...form, id: 'combined', unit: 'injection', state: 'failed', evidence: ['SQL-error observations recorded.'] };
	const selectedTests = ['security_sql_injection'];
	const classify = findings => selectedCoverage({ graph, selectedTests, scenarios: [injection], findings })[0];
	assert.equal(classify([{ detector: 'security.sql_error', scenarioIds: ['old-check'] }]).status, 'Limited');
	assert.equal(classify([{ detector: 'security.hsts_missing', scenarioIds: ['combined'] }]).status, 'Limited');
	const specific = classify([{ detector: 'security.sql_error', scenarioIds: ['combined'] }]);
	assert.equal(specific.status, 'Finding recorded');
	assert.deepEqual(specific.observations[0].checkIds, ['combined']);
	assert.equal(specific.observations[1].status, 'Unverified');
});

test('unknown or unsupported selections and zero work cannot silently clear the completion gate', () => {
	const args = { graph, state: { loaded: true, observation: { at: 1 } }, plan: { scenarios: [form] },
		coverageRows: [{ state: 'passed' }], triaged: true };
	const gate = (selectedTests, scenarios = [form]) => evaluateCompletion({ ...args, selections: selectedCoverage({ graph, selectedTests, scenarios }) });
	assert.equal(gate(['forms']).status, 'complete');
	assert.deepEqual(gate(['forms', 'unknown']).failed, ['selected_tests_accounted']);
	assert.equal(gate(['forms'], [{ ...form, tested: 0 }]).status, 'partial');
	assert.equal(gate(['forms'], [{ ...form, state: 'blocked' }]).status, 'partial');
	assert.equal(gate(['forms', 'forms']).status, 'complete');
});

test('an unloaded page cannot prove a missing target and login alone cannot satisfy a security check', () => {
	const selectedTests = ['authentication', 'security_authentication'];
	assert.ok(selectedCoverage({ selectedTests, graph, loaded: false }).every(row => row.gap));
	assert.deepEqual(selectedCoverage({ selectedTests, graph, signedIn: true }).map(row => row.status), ['Executed', 'Limited']);
});

test('related menu activity is not a substitute for verifying navigation destinations', () => {
	const [row] = selectedCoverage({ selectedTests: ['navigation'], graph: { ...graph, features: { navigation: 1 } },
		scenarios: [{ ...form, id: 'interactions:/', unit: 'interactions' }] });
	assert.equal(row.status, 'Limited');
	assert.equal(row.gap, true);
	assert.deepEqual(row.checkIds, ['interactions:/']);
});

test('the home page starts forms and interactions before the journey can exhaust its time', () => {
	const batch = ['explore', 'keyboard', 'viewports', 'forms', 'interactions', 'hover'].map(unit => ({ unit, phase: 'page' }));
	const queue = executionQueue(batch);
	assert.deepEqual(queue.slice(0, 3).map(item => item.unit), ['forms', 'interactions', 'explore']);
	assert.equal(new Set(queue).size, batch.length);
	const budget = { now: 0, end: 400000, first: true, checks: batch, share: 65000, remainingPages: 5, parallel: 3 };
	assert.equal(pageDeadline(budget), 135000);
	assert.equal(pageDeadline({ ...budget, end: 350000 }), 100000);
	assert.equal(pageDeadline({ ...budget, end: 9000 }), 9000);
});

test('five calls protect final review, triage and reporting under concurrent screen requests', async () => {
	let phase = 'execute';
	const settings = qaModelSettings({ QASE_API_KEY: 'fixture', QASE_QA_REASONER_CALLS: '5', QASE_REASONER_BASE_URL: 'https://llm.test/v1' }, {});
	const models = createQaModels({ settings, reservedCalls: () => reviewReserve(5, phase),
		fetchImpl: async () => Response.json({ choices: [{ message: { content: 'ok' } }] }) });
	const ask = purpose => models.chat([{ role: 'user', content: 'test' }], { purpose });
	const results = await Promise.all(Array.from({ length: 5 }, () => ask('screen')));
	assert.equal(results.filter(Boolean).length, 2);
	for (const next of ['review', 'triage', 'publish']) {
		phase = next;
		assert.ok(await ask(next));
		assert.equal(await ask(next), undefined);
	}
	assert.equal(models.state.reasoner.calls, 5);
	assert.equal(models.state.reasoner.failures, 0);
	assert.equal(reviewReserve(1, 'execute'), 0);
	assert.equal(reviewReserve(2, 'execute'), 1);
	assert.equal(reviewReserve(2, 'triage'), 0);
});

test('a resumed screen review cannot spend the final calls on retries', async () => {
	const settings = qaModelSettings({ QASE_API_KEY: 'fixture', QASE_QA_REASONER_CALLS: '5', QASE_REASONER_BASE_URL: 'https://llm.test/v1' }, {});
	const state = { reasoner: { calls: 1, inputTokens: 0, outputTokens: 0, failures: 0 } };
	const models = createQaModels({ settings, state, reservedCalls: () => reviewReserve(5, 'execute'),
		fetchImpl: async () => new Response('unavailable', { status: 503 }) });
	assert.equal(await models.chat([], { purpose: 'screen' }), undefined);
	assert.equal(state.reasoner.calls, 2);
	assert.equal(state.reasoner.failures, 1);
	assert.equal(models.reasonerAvailable(), false);
});
