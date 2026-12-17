'use strict';
/**
 * PROMPT C · C5 (#25050) — regressionEngine tests.
 *
 * Pins the honesty rules:
 *  - no auto-resolve (engine only PROPOSES transitions, never applies);
 *  - Verified impossible without a browser-behavior check (no
 *    compilation-only verification);
 *  - missing runners → honest Blocked, never Passed/skipped;
 *  - throwing runner → Blocked with the real error, never Failed/Passed;
 *  - original evidence never overwritten (revalidations append-only);
 *  - aggregate mapping is exact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRegressionEngine } from './regressionEngine.js';
import { createInvestigationStore } from './investigationStore.js';

const BASE_FAILURE = {
	sourceKey: 'orchestration-contract-probe',
	failureDescription: 'F-01 module-selection contract mismatch',
	failureCategory: 'data-contract-mismatch',
	affectedPhase: 'orchestration',
};

function setup() {
	const dir = mkdtempSync(join(tmpdir(), 'qase-reg-eng-'));
	const store = createInvestigationStore({ localPath: join(dir, 'inv.json') });
	const engine = createRegressionEngine({ store });
	return { dir, store, engine, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('engine: constructor requires a store facade', () => {
	assert.throws(() => createRegressionEngine({}), /investigationStore facade is required/);
	assert.throws(() => createRegressionEngine({ store: { get() {} } }), /investigationStore facade is required/);
});

test('engine: all-pass run records Passed and PROPOSES (never applies) the transition', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		await store.transition(inv.id, 'Investigating', { actor: 't' });
		await store.transition(inv.id, 'Root Cause Identified', { actor: 't' });
		await store.transition(inv.id, 'Fix In Progress', { actor: 't' });
		await store.transition(inv.id, 'Fix Implemented', { actor: 't' });
		await store.transition(inv.id, 'Regression Testing', { actor: 't' });

		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'edgeExecutionControllerContract.test.js', kind: 'unit', run: async () => ({ status: 'Passed', evidence: { tests: 5, pass: 5 } }) },
				related: [{ name: 'edgeOrchestration suite', kind: 'integration', run: async () => ({ status: 'Passed' }) }],
				dependencies: [],
			},
			browserCheck: async () => ({ status: 'Passed', evidence: { browser: 'Microsoft Edge 142.0.3595.94', note: '5 real modules, no stub' } }),
			evidence: { beforeRef: 'ART-before-1', afterRef: 'ART-after-1' },
		});

		assert.equal(out.status, 'Passed');
		assert.equal(out.proposedTransition, 'Revalidation Required');
		// The engine NEVER transitions the record itself.
		const after = await store.get(inv.id);
		assert.equal(after.status, 'Regression Testing', 'no auto-resolve — status untouched by the engine');
		// The revalidation was appended with the browser gate satisfied.
		assert.equal(after.revalidations.at(-1).status, 'Passed');
		assert.equal(after.revalidations.at(-1).attemptedOn, 'real-edge', 'browser gate passed → stamped real-edge');
		assert.equal(after.revalidations.at(-1).beforeEvidenceRef, 'ART-before-1');
		assert.equal(after.revalidations.at(-1).afterEvidenceRef, 'ART-after-1');
		assert.match(after.revalidations.at(-1).summary, /edgeExecutionControllerContract\.test\.js: Passed/);
		assert.match(after.revalidations.at(-1).summary, /browser behavior verification: Passed/);
	} finally { cleanup(); }
});

test('engine: NO browserCheck → revalidation Blocked (Verified unreachable, no compile-only verification)', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'unit suite', run: async () => ({ status: 'Passed' }) },
			},
			// browserCheck deliberately absent.
		});
		assert.equal(out.status, 'Blocked');
		assert.equal(out.proposedTransition, null);
		const after = await store.get(inv.id);
		assert.equal(after.revalidations.at(-1).status, 'Blocked');
		assert.equal(after.revalidations.at(-1).attemptedOn, 'real-edge-blocked', 'no browser executed → browserResult Blocked → stamped real-edge-blocked, never real-edge');
		assert.match(after.revalidations.at(-1).summary, /browserCheck was not supplied/);
		// And the C2 lifecycle REFUSES Verified without a passing revalidation.
		// (New → Verified is also illegal via the generic lifecycle guard; the
		// revalidation guard fires for legal predecessors like Regression Testing.)
		await assert.rejects(() => store.transition(inv.id, 'Verified'), /illegal transition New → Verified/);
		await store.transition(inv.id, 'Investigating', { actor: 't' });
		await store.transition(inv.id, 'Root Cause Identified', { actor: 't' });
		await store.transition(inv.id, 'Fix In Progress', { actor: 't' });
		await store.transition(inv.id, 'Fix Implemented', { actor: 't' });
		await store.transition(inv.id, 'Revalidation Required', { actor: 't' });
		await assert.rejects(() => store.transition(inv.id, 'Verified'), /cannot mark .* Verified without a passing engine-authored real-Edge revalidation/);
	} finally { cleanup(); }
});

test('engine: any Failed test → revalidation Failed, proposes Fix In Progress', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'original failing test', run: async () => ({ status: 'Failed', evidence: 'assertion mismatch' }) },
				related: [{ name: 'related', run: async () => ({ status: 'Passed' }) }],
			},
			browserCheck: async () => ({ status: 'Passed' }),
		});
		assert.equal(out.status, 'Failed');
		assert.equal(out.proposedTransition, 'Fix In Progress');
		const after = await store.get(inv.id);
		assert.equal(after.revalidations.at(-1).status, 'Failed');
		// Browser gate passed in this test → 'real-edge' (attemptedOn follows
		// the actual browser outcome, not the aggregate).
	} finally { cleanup(); }
});

test('engine: missing runner → honest Blocked with reason, never a silent skip', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'phantom test' }, // no run function
				related: [null], // even null
			},
			browserCheck: async () => ({ status: 'Passed' }),
		});
		assert.equal(out.results[0].status, 'Blocked');
		assert.match(out.results[0].notes[0], /no run function supplied — the test cannot be invented/);
		assert.equal(out.status, 'Blocked');
	} finally { cleanup(); }
});

test('engine: throwing runner → Blocked with the real error (never Failed, never Passed)', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'exploding test', run: async () => { throw new Error('boom: process out of memory'); } },
			},
			browserCheck: async () => ({ status: 'Passed' }),
		});
		assert.equal(out.results[0].status, 'Blocked');
		assert.match(out.results[0].notes[0], /runner threw: boom: process out of memory/);
	} finally { cleanup(); }
});

test('engine: Inconclusive-only run maps to Inconclusive + proposes Revalidation Required', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'flaky test', run: async () => ({ status: 'Inconclusive' }) },
			},
			browserCheck: async () => ({ status: 'Inconclusive' }),
		});
		assert.equal(out.status, 'Inconclusive');
		assert.equal(out.proposedTransition, 'Revalidation Required');
	} finally { cleanup(); }
});

test('engine: Not Supported present (no failures) maps honestly', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const out = await engine.runSequence({
			investigationId: inv.id,
			tasks: {
				original: { name: 'unsupported capability test', kind: 'browser', run: async () => ({ status: 'Not Supported' }) },
			},
			browserCheck: async () => ({ status: 'Not Supported' }),
		});
		assert.equal(out.status, 'Not Supported');
		assert.equal(out.proposedTransition, null);
	} finally { cleanup(); }
});

test('engine: revalidations are append-only — original evidence fields never touched', async () => {
	const { store, engine, cleanup } = setup();
	try {
		const inv = await store.create(BASE_FAILURE);
		const originalEvidence = inv.originalEvidence;
		await engine.runSequence({ investigationId: inv.id, tasks: { original: { name: 'a', run: async () => ({ status: 'Passed' }) } }, browserCheck: async () => ({ status: 'Passed' }) });
		await engine.runSequence({ investigationId: inv.id, tasks: { original: { name: 'b', run: async () => ({ status: 'Failed' }) } }, browserCheck: async () => ({ status: 'Failed' }) });
		const after = await store.get(inv.id);
		assert.equal(after.revalidations.length, 2);
		assert.deepEqual(after.originalEvidence, originalEvidence, 'original evidence preserved verbatim');
		assert.equal(after.revalidations[0].status, 'Passed');
		assert.equal(after.revalidations[1].status, 'Failed');
	} finally { cleanup(); }
});

test('engine: unknown investigation id → INVESTIGATION_NOT_FOUND', async () => {
	const { engine, cleanup } = setup();
	try {
		await assert.rejects(() => engine.runSequence({ investigationId: 'INV-NOPE' }), /not found/);
	} finally { cleanup(); }
});
