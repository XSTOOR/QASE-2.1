import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBrowsers, browserLabel } from './crossBrowser.js';

const run = (id, states, findings = []) => ({ id, mode: 'qa', status: 'done', report: {}, findings, hybrid: { plan: { scenarios: Object.entries(states).map(([sid, state]) => ({ id: sid, unit: sid.split(':')[0], title: sid, state })) } } });

test('the same checks line up across browsers, and differences come first', () => {
	const items = [
		{ id: 'chrome', browser: 'Chrome', browserVersion: '151', device: 'MacBook Air', status: 'PASSED', sessionId: 's1' },
		{ id: 'safari', browser: 'Safari', browserVersion: '26', device: 'MacBook Air', status: 'FAILED', sessionId: 's2' },
		{ id: 'edge', browser: 'Edge', status: 'PENDING', sessionId: null }
	];
	const sessions = new Map([
		['s1', run('s1', { 'page_audit:/': 'passed', 'forms:/': 'passed', 'links': 'passed' })],
		['s2', run('s2', { 'page_audit:/': 'failed', 'forms:/': 'blocked', 'links': 'passed' }, [{ id: 'f', title: 'Menu covers the button', severity: 'high', scenarioIds: ['page_audit:/'] }])]
	]);
	const result = compareBrowsers(items, sessions);
	assert.deepEqual(result.summary, { checks: 3, differ: 2, failSomewhere: 1, browsersRun: 2 });
	assert.equal(result.rows[0].id, 'page_audit:/', 'a check failing in one browser comes first');
	assert.equal(result.rows[0].cells.safari.outcome, 'failed');
	assert.equal(result.rows[0].cells.safari.findings[0].title, 'Menu covers the button');
	assert.equal(result.rows[0].cells.chrome.outcome, 'passed');
	assert.equal(result.rows.at(-1).differs, false);
	assert.equal(result.browsers.find(column => column.id === 'edge').ran, false);
});

test('browser labels read naturally', () => {
	assert.equal(browserLabel({ browser: 'Safari', browserVersion: '26', device: 'iPhone 17 Pro' }), 'Safari 26 · iPhone 17 Pro');
	assert.equal(browserLabel({ engine: 'webkit' }), 'webkit');
});
