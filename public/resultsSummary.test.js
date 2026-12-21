import test from 'node:test';
import assert from 'node:assert/strict';
import { renderResultsSummary, resultsSummaryModel } from './resultsSummary.js';

const run = (overrides = {}) => ({
	id: 'run-1', status: 'done', report: { verdict: 'fail' },
	hybrid: { plan: { scenarios: [
		{ id: 'page_audit:/', unit: 'page_audit', title: 'Page audit — /', page: 'https://a.test/', state: 'failed', evidence: ['Audited /'], startedAt: 0, endedAt: 4000 },
		{ id: 'forms:/', unit: 'forms', title: 'Forms — /', state: 'failed', evidence: ['1 form tested'] },
		{ id: 'links', unit: 'links', title: 'Broken links', state: 'passed', evidence: ['12 links requested'] },
		{ id: 'injection:/', unit: 'injection', title: 'Injection — /', state: 'blocked', reason: 'The page needs a sign-in.' },
		{ id: 'offline', unit: 'offline', title: 'Offline', state: 'not_applicable' },
		{ id: 'explore:1', unit: 'explore', title: 'Journey — checkout', state: 'not_executed', reason: 'Time budget ended.' }
	] } },
	findings: [{ id: 'f1', title: 'Hero text overlaps the menu', severity: 'high', artifactId: 'a1', scenarioIds: ['page_audit:/'] }],
	...overrides
});

test('a heading detail and its screenshot belong to one page check', () => {
	const session = run({ findings: [], hybrid: { plan: { scenarios: [
		{ id: 'page-0', unit: 'page', state: 'passed', artifactId: 'viewport', headingArtifactId: 'detail',
			additionalScreenshots: [{ label: 'Mobile', artifactId: 'phone', headingArtifactId: 'phone-detail' }] }
	] } } });
	const model = resultsSummaryModel(session);
	assert.equal(model.counts.passed, 1);
	assert.equal(model.checks[0].screenshot, 'viewport');
	assert.equal(model.checks[0].headingScreenshot, 'detail');
	assert.equal(model.checks[0].additionalScreenshots[0].headingArtifactId, 'phone-detail');
});

test('each check gets one result: its persisted verdict survives missing or dismissed findings', () => {
	const model = resultsSummaryModel(run());
	const by = Object.fromEntries(model.checks.map(check => [check.id, check.outcome]));
	assert.deepEqual(by, { 'page_audit:/': 'failed', 'forms:/': 'failed', links: 'passed', 'injection:/': 'blocked', offline: 'not_applicable', 'explore:1': 'not_executed' });
	assert.deepEqual(model.counts, { failed: 2, blocked: 1, running: 0, passed: 1, not_executed: 1, not_applicable: 1, unsupported: 0, inconclusive: 0, pending: 0 });
	assert.equal(model.total, 6);
});

test('failed checks come first and carry their evidence, findings and screenshot', () => {
	const [first] = resultsSummaryModel(run()).checks;
	assert.equal(first.id, 'page_audit:/');
	assert.equal(first.kind, 'Page audit');
	assert.equal(first.ms, 4000);
	assert.deepEqual(first.evidence, ['Audited /']);
	assert.equal(first.findings[0].artifactId, 'a1');
	const blocked = resultsSummaryModel(run()).checks.find(check => check.outcome === 'blocked');
	assert.equal(blocked.reason, 'The page needs a sign-in.');
});

test('while running, a check with unverified candidates retains its saved state and verification detail', () => {
	const model = resultsSummaryModel(run({ status: 'running', report: undefined, findings: [] }));
	const forms = model.checks.find(check => check.id === 'forms:/');
	assert.equal(forms.outcome, 'failed');
	assert.equal(forms.verifying, true);
	assert.equal(model.counts.failed, 2);
});

test('no plan, no summary', () => {
	assert.equal(resultsSummaryModel({}).total, 0);
});

test('a report lists every unvisited path and its reason even if there are no test outcomes', () => {
	const document = { createElement: tag => ({
		tag, children: [], setAttribute() {},
		append(...nodes) { this.children.push(...nodes); }
	}) };
	const session = { report: { qaEngine: { unvisitedPages: [
		{ path: '/about', reason: 'page limit' }, { path: '/pricing', reason: 'time limit' }
	] } } };
	const card = renderResultsSummary(session, { document });
	const panel = card.children.find(node => node.tag === 'details');
	assert.equal(panel.children[0].textContent, 'Unvisited pages (2)');
	assert.deepEqual(panel.children[1].children.map(row => row.textContent), [
		'/about · page limit', '/pricing · time limit'
	]);
});

test('recorded Drytis distribution survives a stale live projection and unlinked findings', () => {
	const distribution = { passed: 7, failed: 6, inconclusive: 17, not_applicable: 1 };
	const scenarios = Object.entries(distribution).flatMap(([state, count]) =>
		Array.from({ length: count }, (_, i) => ({ id: state + i, state })));
	const model = resultsSummaryModel(run({ report: { qaEngine: { plan: { scenarios } } } }));
	assert.equal(model.total, 31);
	for (const [state, count] of Object.entries(distribution)) {
		assert.equal(model.counts[state], count);
		assert.equal(model.checks.filter(row => row.outcome === state).length, count);
	}
	assert.equal(model.counts.blocked, 0);
});
