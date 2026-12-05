import test from 'node:test';
import assert from 'node:assert/strict';
import { nextScenario, PAGE_ORDER } from './planner.js';

test('on a page, quick checks run before slow ones and the journey runs last', () => {
	const units = ['explore', 'ui_map', 'interactions', 'viewports', 'forms', 'media', 'keyboard', 'dom_idle', 'page_audit'];
	const plan = { scenarios: units.map((unit, index) => ({ id: `${unit}:/`, unit, phase: 'page', page: 'https://a.test/', state: 'pending', priority: 1, pageRank: 0, order: PAGE_ORDER[unit] })) };
	const order = [];
	for (let item = nextScenario(plan); item; item = nextScenario(plan)) { order.push(item.unit); item.state = 'passed'; }
	assert.deepEqual(order.slice(0, 4), ['page_audit', 'media', 'keyboard', 'dom_idle']);
	assert.ok(order.indexOf('media') < order.indexOf('ui_map') && order.indexOf('keyboard') < order.indexOf('interactions'));
	assert.equal(order.at(-1), 'explore');
});
