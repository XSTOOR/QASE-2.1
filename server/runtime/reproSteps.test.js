import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReproSteps, reproStepsToMarkdown } from './reproSteps.js';

test('every captured fact lands in the block; absent facts render not recorded', () => {
	const repro = buildReproSteps(
		{ stepId: 's1', method: 'POST', url: 'https://a.test/api/save', status: 500, text: 'handler crashed', diagnosticId: 'rt-1' },
		{ pageUrl: 'https://a.test/form', testCaseId: 'TC-7' },
	);
	const byKey = Object.fromEntries(repro.steps.map(s => [s.key, s.detail]));
	assert.equal(byKey.start, 'https://a.test/form');
	assert.equal(byKey.execution, 'TC-7 / s1');
	assert.equal(byKey.event, 'POST https://a.test/api/save → HTTP 500');
	assert.equal(byKey.actual, 'handler crashed');
	assert.equal(byKey.interaction, 'not recorded');
	assert.equal(byKey.expected, 'not recorded');
	assert.equal(byKey.error, 'not recorded');
	assert.equal(repro.generatedFrom, 'captured-monitoring-facts');
});

test('interaction facts render when correlated', () => {
	const repro = buildReproSteps(
		{ interaction: { action: 'click', selector: '#save' } },
		{},
	);
	const byKey = Object.fromEntries(repro.steps.map(s => [s.key, s.detail]));
	assert.equal(byKey.interaction, 'click on #save');
});

test('stack traces are carried bounded', () => {
	const repro = buildReproSteps({ stack: 'x'.repeat(2000) }, {});
	const byKey = Object.fromEntries(repro.steps.map(s => [s.key, s.detail]));
	assert.equal(byKey.error.length, 800);
});

test('markdown rendering includes all steps and confidence', () => {
	const markdown = reproStepsToMarkdown(buildReproSteps({ confidence: 'medium', url: 'https://a.test/x' }, {}));
	assert.ok(markdown.startsWith('**Reproduction steps** (correlation confidence: medium)'));
	assert.match(markdown, /1\. \*\*Starting page:\*\* not recorded/);
	assert.match(markdown, /8\. \*\*Evidence references:\*\*/);
});
