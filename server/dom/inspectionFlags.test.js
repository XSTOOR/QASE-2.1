/**
 * Phase 03 (#22430): unit tests for the inspection flag wiring —
 * inspectionFlag/resolveInspectionMode semantics and the functional engine's
 * honest degradation when inspection is explicitly OFF.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectionFlag, resolveInspectionMode } from './inspectionFlags.js';
import { runFunctionalTests } from '../functional/engine.js';

test('inspectionFlag: unset inherits, true enables, false opts out — per mode', () => {
	assert.equal(inspectionFlag({}, 'qa'), 'inherit');
	assert.equal(inspectionFlag({ QASE_QA_DOM_INSPECTION: 'true' }, 'qa'), true);
	assert.equal(inspectionFlag({ QASE_QA_DOM_INSPECTION: 'TRUE' }, 'qa'), true);
	assert.equal(inspectionFlag({ QASE_QA_DOM_INSPECTION: 'false' }, 'qa'), false);
	assert.equal(inspectionFlag({ QASE_QA_DOM_INSPECTION: 'false' }, 'sqa'), 'inherit', 'mode-scoped, not global');
	assert.equal(inspectionFlag({ QASE_SQA_DOM_INSPECTION: 'true' }, 'sqa'), true);
	assert.equal(inspectionFlag({ QASE_FOUNDER_DOM_INSPECTION: 'false' }, 'founder'), false);
});

test('resolveInspectionMode maps flags to standalone/consumer/off', () => {
	assert.equal(resolveInspectionMode({}, 'qa'), 'consumer', 'default: consumers drive inspection');
	assert.equal(resolveInspectionMode({ QASE_QA_DOM_INSPECTION: 'true' }, 'qa'), 'standalone');
	assert.equal(resolveInspectionMode({ QASE_SQA_DOM_INSPECTION: 'false' }, 'sqa'), 'off');
	assert.equal(resolveInspectionMode({ QASE_FOUNDER_DOM_INSPECTION: 'true' }, 'founder'), 'standalone');
});

test('functional engine degrades honestly when inspection is explicitly OFF', async () => {
	const report = await runFunctionalTests({
		session: { id: 'run-f1', projectId: 'prj', mode: 'qa' },
		runStore: null,
		page: { evaluate: async () => { throw new Error('must not be called'); } },
		url: 'http://site.test/',
		env: { QASE_QA_DOM_INSPECTION: 'false' },
	});
	assert.equal(report.status, 'failed');
	assert.match(report.error, /QASE_\*_DOM_INSPECTION=false/i);
	assert.match(report.error, /cannot identify elements/i);
	// No steps executed, no fabricated summary.
	assert.equal(report.steps.length, 0);
	assert.equal(report.summary.findings, 0);
});

test('functional engine still inspects when the flag is unset (consumer default)', async () => {
	let inspected = false;
	const report = await runFunctionalTests({
		session: { id: 'run-f2', projectId: 'prj', mode: 'qa' },
		runStore: null,
		page: { evaluate: async source => {
			if (String(source).startsWith('(quietMs')) return { settled: true, mutations: 0, quietMs: 5 };
			if (String(source).startsWith('((doctype')) return { doctype: { name: 'html' }, title: 'T', readyState: 'complete', url: 'http://site.test/' };
			inspected = true; // the extraction pass — proof the engine did NOT skip inspection
			return { records: [], stopped: 'no', remaining: 0 };
		}, viewportSize: () => ({ width: 1, height: 1 }) },
		url: 'http://site.test/',
		env: {},
	});
	assert.equal(inspected, true, 'the extraction pass ran — unset flag does not disable inspection');
	assert.ok(report, 'report produced without flag-driven failure');
	assert.ok(!/QASE_\*_DOM_INSPECTION=false/.test(report.error ?? ''), 'no flag-driven failure on the consumer default');
});
