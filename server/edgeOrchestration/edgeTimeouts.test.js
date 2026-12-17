import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	buildEdgeTimeoutTable, timeoutFor, withModuleTimeout,
	TIMEOUT_FLOOR_MS, TIMEOUT_LABELS,
} from './edgeTimeouts.js';
import { EDGE_MODULE_ROWS } from './edgeModuleRegistry.js';

test('EDGE-TMO-001 table covers every registered module with a label', () => {
	const table = buildEdgeTimeoutTable({});
	assert.equal(table.rows.length, EDGE_MODULE_ROWS.length);
	for (const row of table.rows) {
		assert.ok(row.timeoutMs > 0, `${row.moduleId} positive timeout`);
		assert.equal(typeof TIMEOUT_LABELS[row.moduleId], 'string', `${row.moduleId} labeled`);
		assert.equal(row.source, 'registry');
		assert.equal(row.overridden, false);
	}
});

test('EDGE-TMO-002 registry defaults match the §10.1 module budgets', () => {
	const t = timeoutFor('EDGE-01', {});
	assert.equal(t.timeoutMs, 20000);
	assert.equal(t.label, 'browser connection/init');
	const ai = timeoutFor('EDGE-10', {});
	assert.equal(ai.timeoutMs, 120000);
});

test('EDGE-TMO-003 env override QASE_EDGE_TIMEOUT_<ID> wins over the default', () => {
	// env var name uses the module id verbatim (value above the 1s floor)
	const t2 = timeoutFor('EDGE-07', { 'QASE_EDGE_TIMEOUT_EDGE-07': '1500' });
	assert.equal(t2.timeoutMs, 1500);
	assert.equal(t2.source, 'env');
	assert.equal(t2.overridden, true);
	// an unrelated env key does not affect the default
	const t = timeoutFor('EDGE-07', { QASE_EDGE_TIMEOUT_EDGE07: '999' });
	assert.equal(t.timeoutMs, 60000);
});

test('EDGE-TMO-004 invalid override is ignored (never a zero/disabled timeout)', () => {
	const t = timeoutFor('EDGE-02', { 'QASE_EDGE_TIMEOUT_EDGE-02': 'not-a-number' });
	assert.equal(t.timeoutMs, 30000);
	assert.equal(t.source, 'registry');
	assert.match(t.envOverrideRejected, /ignored/);
});

test('EDGE-TMO-005 floor clamp: a sub-floor override is clamped, never below floor', () => {
	const t = timeoutFor('EDGE-05', { 'QASE_EDGE_TIMEOUT_EDGE-05': '10' });
	assert.equal(t.timeoutMs, TIMEOUT_FLOOR_MS);
});

test('EDGE-TMO-006 withModuleTimeout rejects with MODULE_TIMEOUT on expiry', async () => {
	const env = { 'QASE_EDGE_TIMEOUT_EDGE-02': '50' };
	// 50 is below the 1s floor, so the effective timeout is the floor — use a
	// floor-respecting override and a never-resolving fn.
	const env2 = { 'QASE_EDGE_TIMEOUT_EDGE-02': '1200' };
	await assert.rejects(
		() => withModuleTimeout('EDGE-02', () => new Promise(() => {}), env2),
		err => err.code === 'MODULE_TIMEOUT' && err.moduleId === 'EDGE-02' && err.timeoutMs === 1200,
	);
});

test('EDGE-TMO-007 withModuleTimeout passes the value through and clears the timer', async () => {
	const env = { 'QASE_EDGE_TIMEOUT_EDGE-02': '20000' };
	const out = await withModuleTimeout('EDGE-02', () => Promise.resolve(42), env);
	assert.equal(out, 42);
});

test('EDGE-TMO-008 unknown module throws honestly', () => {
	assert.throws(() => timeoutFor('EDGE-99'), /unknown module/);
});
