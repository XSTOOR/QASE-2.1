import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreBenchmark, compareBenchmarks, benchmarkReport, matchesSeeded } from './benchmark.js';

const seeded = [
	{ id: 'overlap', detector: 'page.text_overlap', where: '/' },
	{ id: 'email', detector: 'forms.invalid_email_accepted', where: '/contact' },
	{ id: 'env', detector: 'security.exposed_file', where: '/.env' },
	{ id: 'csp', detector: 'security.csp_missing', where: 'headers' }
];
const base = 'http://127.0.0.1:9/';

test('a finding matches a seeded defect by detector and page; header defects match anywhere', () => {
	assert.equal(matchesSeeded({ detector: 'page.text_overlap', url: base }, seeded[0]), true);
	assert.equal(matchesSeeded({ detector: 'page.text_overlap', url: `${base}clean` }, seeded[0]), false);
	assert.equal(matchesSeeded({ detector: 'security.exposed_file', url: `${base}.env` }, seeded[2]), true);
	assert.equal(matchesSeeded({ detector: 'security.csp_missing', url: `${base}anything` }, seeded[3]), true);
});

test('scores found, missed, false findings on /clean and unlisted findings', () => {
	const findings = [
		{ id: '1', detector: 'page.text_overlap', url: base, title: 'Overlap' },
		{ id: '2', detector: 'page.text_overlap', url: base, title: 'Overlap (mobile)' },
		{ id: '3', detector: 'security.csp_missing', url: base, title: 'No CSP' },
		{ id: '4', detector: 'page.low_contrast', url: `${base}clean`, title: 'Contrast on clean page' },
		{ id: '5', detector: 'page.page_error', url: `${base}about`, title: 'JS error on about' }
	];
	const score = scoreBenchmark(findings, { seeded, minutes: 7.34, tokens: 1200 });
	assert.equal(score.found, 2);
	assert.equal(score.missed, 2);
	assert.equal(score.recall, 50);
	assert.equal(score.falsePositives, 1);
	assert.equal(score.falseRate, 20);
	assert.equal(score.unlisted, 1);
	assert.equal(score.minutes, 7.3);
	assert.deepEqual(score.details.missed.map(item => item.id), ['email', 'env']);
});

test('comparison names regressions, and the report says it plainly', () => {
	const before = scoreBenchmark([{ id: 'a', detector: 'page.text_overlap', url: base }, { id: 'b', detector: 'forms.invalid_email_accepted', url: `${base}contact` }], { seeded, minutes: 8 });
	const now = scoreBenchmark([{ id: 'a', detector: 'page.text_overlap', url: base }, { id: 'c', detector: 'security.csp_missing', url: base }], { seeded, minutes: 6 });
	const change = compareBenchmarks(now, before);
	assert.deepEqual(change.newlyMissed, ['email']);
	assert.deepEqual(change.newlyFound, ['csp']);
	assert.equal(change.minutes, -2);
	const text = benchmarkReport(now, change);
	assert.match(text, /Found 2\/4 seeded defects \(50% recall\)/);
	assert.match(text, /Now missed \(regression\): email/);
	assert.equal(compareBenchmarks(now, undefined), undefined);
});
