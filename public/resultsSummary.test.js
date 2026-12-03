import test from 'node:test';
import assert from 'node:assert/strict';
import { resultsSummaryModel } from './resultsSummary.js';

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

test('each check gets one result: a verified finding fails it, dismissed candidates pass it', () => {
	const model = resultsSummaryModel(run());
	const by = Object.fromEntries(model.checks.map(check => [check.id, check.outcome]));
	assert.deepEqual(by, { 'page_audit:/': 'failed', 'forms:/': 'passed', links: 'passed', 'injection:/': 'blocked', offline: 'passed', 'explore:1': 'skipped' });
	assert.deepEqual(model.counts, { failed: 1, blocked: 1, running: 0, passed: 3, skipped: 1, pending: 0 });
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

test('while running, a check with unverified candidates shows as verifying, not failed', () => {
	const model = resultsSummaryModel(run({ status: 'running', report: undefined, findings: [] }));
	const forms = model.checks.find(check => check.id === 'forms:/');
	assert.equal(forms.outcome, 'running');
	assert.equal(forms.verifying, true);
	assert.equal(model.counts.failed, 0);
});

test('no plan, no summary', () => {
	assert.equal(resultsSummaryModel({}).total, 0);
});
