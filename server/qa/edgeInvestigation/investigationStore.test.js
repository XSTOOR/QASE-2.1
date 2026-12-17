import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	INVESTIGATION_STATUSES, REVALIDATION_STATUSES, ROOT_CAUSE_CATEGORIES,
	INVESTIGATION_PRIORITIES, RESOLUTION_CLASSIFICATIONS, ROOT_CAUSE_CONFIDENCE,
	isLegalTransition, requiresInvestigationBeforeResolution,
} from './vocabularies.js';
import { createInvestigationStore, InvestigationValidationError } from './investigationStore.js';
import { runFailureAudit } from './auditRunner.js';

function tmpStorePath() {
	const dir = mkdtempSync(join(tmpdir(), 'qase-inv-store-'));
	return { dir, path: join(dir, 'edgeInvestigations.json') };
}

const BASE_FAILURE = {
	sourceKey: 'edge-orchestration-modules',
	failureDescription: 'EDGE-07 reported Not Supported during real-Edge smoke run',
	affectedPhase: 'edge-dom-07',
	failureCategory: 'module-not-supported',
	expectedResult: 'module runs wired',
	actualResult: 'Not Supported',
	errorMessage: 'no implementation wired',
};

// ── Vocabularies ─────────────────────────────────────────────────────────

test('vocab: 14 investigation statuses, frozen, in workflow order', () => {
	assert.equal(INVESTIGATION_STATUSES.length, 14);
	assert.equal(INVESTIGATION_STATUSES[0], 'New');
	assert.ok(Object.isFrozen(INVESTIGATION_STATUSES));
});

test('vocab: 10 revalidation statuses', () => {
	assert.equal(REVALIDATION_STATUSES.length, 10);
	assert.ok(REVALIDATION_STATUSES.includes('Not Started'));
	assert.ok(REVALIDATION_STATUSES.includes('Verified'));
});

test('vocab: root-cause categories — prompt-enumerated list verbatim (24 entries; prompt labels it 23)', () => {
	// The prompt enumerates 24 categories despite saying "23". The list is
	// authoritative; the count mismatch is documented in vocabularies.js.
	assert.equal(ROOT_CAUSE_CATEGORIES.length, 24);
	assert.deepEqual(ROOT_CAUSE_CATEGORIES.slice(0, 4), ['Browser Configuration', 'Browser Connection', 'CDP Compatibility', 'Session Management']);
	assert.ok(ROOT_CAUSE_CATEGORIES.includes('External Service'));
	assert.ok(Object.isFrozen(ROOT_CAUSE_CATEGORIES));
});

test('vocab: priority reuses QASE 5-value vocabulary, resolution has 7 classifications', () => {
	assert.deepEqual(INVESTIGATION_PRIORITIES, ['requires-review', 'low', 'medium', 'high', 'urgent']);
	assert.equal(RESOLUTION_CLASSIFICATIONS.length, 7);
	assert.ok(RESOLUTION_CLASSIFICATIONS.includes('Resolved and Verified'));
	assert.ok(RESOLUTION_CLASSIFICATIONS.includes('Fixed–Regression Pending'));
});

test('vocab: New → Resolved is illegal everywhere (no skips)', () => {
	assert.equal(isLegalTransition('New', 'Resolved'), false);
	assert.equal(isLegalTransition('New', 'Verified'), false);
	assert.equal(isLegalTransition('Investigation Pending', 'Resolved'), false);
	assert.equal(isLegalTransition('Investigating', 'Resolved'), false);
	assert.equal(requiresInvestigationBeforeResolution('New', 'Resolved'), true);
	assert.equal(requiresInvestigationBeforeResolution('Investigating', 'Verified'), true);
});

test('vocab: legal lifecycle path exists from New to Resolved', () => {
	// New → Investigating → RCA → Fix In Progress → Fix Implemented →
	// Regression Testing → Revalidation Required → Verified → Resolved
	const path = ['New', 'Investigating', 'Root Cause Identified', 'Fix In Progress', 'Fix Implemented', 'Regression Testing', 'Revalidation Required', 'Verified', 'Resolved'];
	for (let i = 0; i < path.length - 1; i++) {
		assert.ok(isLegalTransition(path[i], path[i + 1]), `${path[i]} → ${path[i + 1]} must be legal`);
	}
});

test('vocab: Reopened only from Verified/Resolved; terminal absorbing rules', () => {
	assert.ok(isLegalTransition('Verified', 'Reopened'));
	assert.ok(isLegalTransition('Resolved', 'Reopened'));
	assert.equal(isLegalTransition('Resolved', 'New'), false);
	assert.equal(isLegalTransition('Verified', 'New'), false);
});

// ── Store (local mode) ───────────────────────────────────────────────────

test('store: create requires the real failure fields — rejects empty', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		await assert.rejects(() => store.create({}), InvestigationValidationError);
		await assert.rejects(() => store.create({ failureDescription: 'x' }), InvestigationValidationError); // missing phase + category + source
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: create → INV- id with 30+ prompt fields, persisted locally', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create(BASE_FAILURE);
		assert.match(rec.id, /^INV-[A-Z0-9]{6}$/);
		assert.equal(rec.status, 'New');
		assert.equal(rec.priority, 'requires-review');
		assert.equal(rec.rootCause, null, 'root cause never fabricated at creation');
		assert.equal(rec.rootCauseCategory, null);
		assert.equal(rec.resolutionClassification, null);
		// 30+ fields present
		const fieldCount = Object.keys(rec).filter(k => !['events', 'revalidations'].includes(k)).length;
		assert.ok(fieldCount >= 30, `record must carry 30+ prompt fields (got ${fieldCount})`);
		['originalQaRunId', 'failedTestCaseId', 'executionId', 'browserName', 'browserChannel',
		 'browserVersion', 'os', 'affectedPhase', 'affectedModule', 'failureCategory',
		 'failureDescription', 'expectedResult', 'actualResult', 'errorMessage', 'stackTrace',
		 'pageUrl', 'screenshotRef', 'domSnapshotRef', 'relatedLogRefs', 'rootCause',
		 'rootCauseCategory', 'rootCauseConfidence', 'resolutionDescription', 'regressionTestRef',
		 'verificationResult', 'status', 'priority', 'assignedUser', 'resolutionClassification',
		 'relatedBugId', 'relatedFindingId', 'createdAt', 'updatedAt'].forEach(k => assert.ok(k in rec, `field ${k} present`));
		const onDisk = JSON.parse(readFileSync(p, 'utf8'));
		assert.equal(onDisk.length, 1);
		assert.equal(onDisk[0].id, rec.id);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: transition enforces lifecycle — New→Resolved rejected with 409-class message', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create(BASE_FAILURE);
		await assert.rejects(() => store.transition(rec.id, 'Resolved'), /illegal transition/);
		await assert.rejects(() => store.transition(rec.id, 'Verified'), /illegal transition/);
		await assert.rejects(() => store.transition(rec.id, 'Nope'), /unknown status/);
		const moved = await store.transition(rec.id, 'Investigating', { actor: 'qa@x', note: 'started' });
		assert.equal(moved.status, 'Investigating');
		assert.equal(moved.events.at(-1).actor, 'qa@x');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: Verified requires a PASSING revalidation on record — never self-declared', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create(BASE_FAILURE);
		await store.transition(rec.id, 'Investigating');
		await store.transition(rec.id, 'Root Cause Identified');
		await store.transition(rec.id, 'Fix In Progress');
		await store.transition(rec.id, 'Fix Implemented');
		await store.transition(rec.id, 'Regression Testing');
		await store.transition(rec.id, 'Revalidation Required');
		// FAILED revalidation on record — Verified must be rejected
		await store.appendRevalidation(rec.id, { status: 'Failed', summary: 'still broken' });
		await assert.rejects(() => store.transition(rec.id, 'Verified'), /passing engine-authored real-Edge revalidation/);
		// BLOCKED — also not passing
		await store.appendRevalidation(rec.id, { status: 'Blocked', summary: 'edge binary unavailable' });
		await assert.rejects(() => store.transition(rec.id, 'Verified'), /passing engine-authored real-Edge revalidation/);
		// PASSING — but hand-written (no browser facts): the WARN-1 seam —
		// a caller-supplied 'Passed' must NOT satisfy the Verified gate.
		await store.appendRevalidation(rec.id, { status: 'Passed', summary: 'self-declared pass' });
		await assert.rejects(() => store.transition(rec.id, 'Verified'), /passing engine-authored real-Edge revalidation/);
		// PASSING and engine-authored (browser facts with engine edge) — allowed
		await store.appendRevalidation(rec.id, { status: 'Passed', summary: 'fix verified on real Edge', afterEvidenceRef: 'ART-1', attemptedOn: 'real-edge', browser: { status: 'Passed', engine: 'edge' } });
		const verified = await store.transition(rec.id, 'Verified');
		assert.equal(verified.status, 'Verified');
		const resolved = await store.transition(rec.id, 'Resolved');
		assert.equal(resolved.status, 'Resolved');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: revalidations are append-only; original evidence never overwritten', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create(BASE_FAILURE);
		const first = await store.appendRevalidation(rec.id, { status: 'Failed', summary: 'original failure evidence intact' });
		const second = await store.appendRevalidation(rec.id, { status: 'Passed', summary: 'after fix' });
		assert.equal(second.revalidations.length, 2);
		assert.equal(second.revalidations[0].status, 'Failed', 'original revalidation record preserved');
		assert.equal(second.revalidations[1].status, 'Passed');
		// Original failure description untouched
		assert.equal(second.failureDescription, BASE_FAILURE.failureDescription);
		// Events also append-only
		assert.ok(second.events.length >= 3);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: updateAnalysis edits only analysis fields — never status or original evidence', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create(BASE_FAILURE);
		const updated = await store.updateAnalysis(rec.id, {
			rootCause: 'field-name mismatch between caller and controller',
			rootCauseCategory: 'Orchestration',
			rootCauseConfidence: 'confirmed',
			assignedUser: 'dev@x',
		});
		assert.equal(updated.rootCauseCategory, 'Orchestration');
		assert.equal(updated.status, 'New', 'status untouched by analysis update');
		assert.equal(updated.failureDescription, BASE_FAILURE.failureDescription);
		await assert.rejects(() => store.updateAnalysis(rec.id, { status: 'Resolved' }), /no editable fields|InvestigationValidationError/);
		await assert.rejects(() => store.updateAnalysis('INV-NOPE', { rootCause: 'x' }), /not found/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: list filters by status/phase/category/priority with bounded limit', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		await store.create(BASE_FAILURE);
		await store.create({ ...BASE_FAILURE, failureCategory: 'test-failure', affectedPhase: 'edge-dom-02' });
		assert.equal((await store.list()).length, 2);
		assert.equal((await store.list({ category: 'test-failure' })).length, 1);
		assert.equal((await store.list({ phase: 'edge-dom-07' })).length, 1);
		assert.equal((await store.list({ status: 'New' })).length, 2);
		assert.equal((await store.list({ priority: 'urgent' })).length, 0);
		assert.equal((await store.list({ limit: 1 })).length, 1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: createFromAudit imports the C1 audit records, dedupes by fingerprint', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		// The live audit reports F-01 as FIXED on this tree (C4 #25049), so
		// this test imports the HISTORICAL F-01 record shape — the same fields
		// the C1 probe produced while the defect was live.
		const records = [{
			sourceKey: 'orchestration-contract-probe', sourceKind: 'execution', occurredAt: new Date().toISOString(),
			phaseOrModule: 'orchestration', category: 'data-contract-mismatch',
			description: 'F-01 orchestration module-selection contract mismatch (live-probed)',
			expected: 'requested modules constrain the plan', actual: 'all enabled modules planned',
			errorMessage: 'edgeExecutionController.create destructures moduleIds; callers pass modules',
			impact: 'selective mode plans all modules', evidenceRefs: ['probe-evidence-1'], raw: { probe: 'orchestration-contract' },
			fingerprint: 'f01-orchestration-contract',
		}];
		const result = await store.createFromAudit(records, { actor: 'auditor' });
		assert.equal(result.created.length, 1, 'F-01 record imports');
		assert.match(result.created[0].id, /^INV-/);
		assert.equal(result.created[0].failureFingerprint, 'f01-orchestration-contract');
		// Second import: fingerprint already exists → skipped, no duplicate
		const second = await store.createFromAudit(records);
		assert.equal(second.created.length, 0);
		assert.equal(second.skipped.length, 1);
		assert.match(second.skipped[0].reason, /duplicate failure fingerprint/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: persists availability is honest on write failure', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		// Make the target a DIRECTORY so writes fail
		mkdirSync(p, { recursive: true });
		const store = createInvestigationStore({ localPath: p, logger: () => {} });
		await store.create(BASE_FAILURE);
		assert.equal(store.store.persistenceAvailable, false, 'honest unavailable flag after write failure');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: browser facts accepted both nested and flat', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create({ ...BASE_FAILURE, browser: { name: 'Microsoft Edge', channel: 'stable', version: '131.0.2903.86', os: 'linux' } });
		assert.equal(rec.browserName, 'Microsoft Edge');
		assert.equal(rec.browserVersion, '131.0.2903.86');
		const flat = await store.create({ ...BASE_FAILURE, browserName: 'Safari', browserVersion: '18.0' });
		assert.equal(flat.browserName, 'Safari');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Fake repository — captures update + appendEvent calls (PG-mode shape). */
function fakeRepository() {
	const calls = { create: [], update: [], appendEvent: [] };
	return {
		calls,
		async create(record) { calls.create.push(record); return record.id; },
		async update(id, record) { calls.update.push({ id, record }); return true; },
		async read(id) { return calls.create.find(r => r.id === id) ?? null; },
		async listAll() { return calls.create; },
		async appendEvent(ev) { calls.appendEvent.push(ev); return true; },
	};
}

test('store (PG mode): transitions ALSO insert append-only event rows after create', async () => {
	const repo = fakeRepository();
	const store = createInvestigationStore({ repository: repo, logger: () => {} });
	const rec = await store.create(BASE_FAILURE);
	assert.equal(repo.calls.create.length, 1);
	assert.equal(rec.eventsPersisted, 1, 'create() marks its one event as persisted');
	const moved = await store.transition(rec.id, 'Investigating', { actor: 'qa@x', note: 'started' });
	assert.equal(repo.calls.update.length, 1, 'payload updated');
	assert.equal(repo.calls.appendEvent.length, 1, 'new transition event inserted as an event row');
	assert.equal(repo.calls.appendEvent[1 - 1].investigationId, rec.id);
	assert.equal(repo.calls.appendEvent[0].to, 'Investigating');
	assert.equal(repo.calls.appendEvent[0].actor, 'qa@x');
	// Second transition → second event row, no re-insert of old ones
	await store.transition(rec.id, 'Root Cause Identified');
	assert.equal(repo.calls.appendEvent.length, 2);
	assert.equal(repo.calls.appendEvent[1].to, 'Root Cause Identified');
	// appendRevalidation also lands an event row
	await store.appendRevalidation(rec.id, { status: 'Failed', summary: 'still broken' });
	assert.equal(repo.calls.appendEvent.length, 3);
	assert.equal(repo.calls.appendEvent[2].event, 'revalidation');
});

test('store (PG mode): event-append failure never breaks the primary write', async () => {
	const repo = fakeRepository();
	const logs = [];
	repo.appendEvent = async () => { throw new Error('audit table down'); };
	const store = createInvestigationStore({ repository: repo, logger: (e) => logs.push(e) });
	const rec = await store.create(BASE_FAILURE);
	const moved = await store.transition(rec.id, 'Investigating');
	assert.equal(moved.status, 'Investigating', 'transition still succeeds');
	assert.ok(logs.some(l => l.event === 'investigation-event-append-failed'));
});

test('store: event history cap is honest — oldest entries dropped, never silently unbounded', async () => {
	const { dir, path: p } = tmpStorePath();
	try {
		const store = createInvestigationStore({ localPath: p });
		const rec = await store.create(BASE_FAILURE);
		// Walk a legal cycle to generate >200 events: Blocked ↔ Investigating is legal.
		let current = rec;
		current = await store.transition(rec.id, 'Investigation Pending');
		current = await store.transition(rec.id, 'Investigating');
		let flip = true;
		for (let i = 0; i < 210; i++) {
			// Investigating → Blocked → Investigating ... (Blocked → Investigating is legal)
			current = await store.transition(rec.id, flip ? 'Blocked' : 'Investigating');
			flip = !flip;
		}
		const capped = await store.get(rec.id);
		assert.ok(capped.events.length <= 200, `events capped at 200 (got ${capped.events.length})`);
		// The MOST RECENT event survives (the cap keeps the tail).
		assert.equal(capped.events.at(-1).to, flip ? 'Investigating' : 'Blocked');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
