'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotTriggerPolicy } from './engine.js';

// Phase 05.1 — the QA engine's snapshot trigger policy is env-configurable
// and keeps the Phase 4 defaults exactly when nothing is configured.

test('default trigger policy is the Phase 4 set (existing runs unchanged)', () => {
	assert.deepEqual(snapshotTriggerPolicy({}), ['initial', 'after-navigation', 'after-action', 'checkpoint']);
	assert.deepEqual(snapshotTriggerPolicy({ QASE_QA_SNAPSHOT_TRIGGERS: '' }), ['initial', 'after-navigation', 'after-action', 'checkpoint']);
});

test('QASE_QA_SNAPSHOT_TRIGGERS adds opt-in Phase 05 checkpoints', () => {
	const policy = snapshotTriggerPolicy({ QASE_QA_SNAPSHOT_TRIGGERS: 'before-action,form-submit' });
	assert.deepEqual(policy, ['initial', 'after-navigation', 'after-action', 'checkpoint', 'before-action', 'form-submit']);
});

test('all Phase 05 triggers are accepted and deduplicated', () => {
	const policy = snapshotTriggerPolicy({ QASE_QA_SNAPSHOT_TRIGGERS: 'readiness,dynamic-wait,spa-route,end-of-run,before-action,before-action' });
	assert.deepEqual(policy, ['initial', 'after-navigation', 'after-action', 'checkpoint', 'readiness', 'dynamic-wait', 'spa-route', 'end-of-run', 'before-action']);
});

test('unknown trigger names are ignored, never silently enabled', () => {
	const policy = snapshotTriggerPolicy({ QASE_QA_SNAPSHOT_TRIGGERS: 'nonsense,before-action' });
	assert.deepEqual(policy, ['initial', 'after-navigation', 'after-action', 'checkpoint', 'before-action']);
});

test('whitespace and empty segments are tolerated', () => {
	const policy = snapshotTriggerPolicy({ QASE_QA_SNAPSHOT_TRIGGERS: ' form-submit , ,end-of-run' });
	assert.deepEqual(policy, ['initial', 'after-navigation', 'after-action', 'checkpoint', 'form-submit', 'end-of-run']);
});
