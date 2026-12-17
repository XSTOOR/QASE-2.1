// server/qa/uiConsistency/baselines.test.js — unit tests for the baseline
// store (UIC-10, #24552). Uses an in-memory fake pool that emulates the
// uic_baselines SQL semantics from migration 073 (tenant scoping, versioning,
// one-active-per-scope partial unique rule, immutable history).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
	BASELINE_STATUSES,
	validateBaselineInput,
	createBaselineVersion,
	getActiveBaseline,
	decideBaseline,
	rollbackBaseline,
	baselineHistory
} from './baselines.js';

function fakePool() {
	const rows = [];
	let nextId = 1;
	// Transaction semantics: BEGIN snapshots state, ROLLBACK restores it,
	// COMMIT keeps it (so a crash-before-commit leaves nothing applied).
	let snapshot = null;
	const client = {
		calls: [],
		query: async (text, values) => {
			client.calls.push({ text, values });
			if (text === 'BEGIN') {
				snapshot = JSON.parse(JSON.stringify(rows));
				return { rows: [] };
			}
			if (text === 'COMMIT') {
				snapshot = null;
				return { rows: [] };
			}
			if (text === 'ROLLBACK') {
				if (snapshot) {
					rows.length = 0;
					rows.push(...snapshot);
					snapshot = null;
				}
				return { rows: [] };
			}
			const result = execute(text, values);
			return { rows: result };
		}
	};
	function execute(text, values) {
		if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return [];
		if (text.startsWith('INSERT INTO uic_baselines')) {
			const row = {
				id: nextId++,
				organization_id: values[0],
				project_id: values[1],
				component_key: values[2],
				category: values[3],
				device_class: values[4],
				engine: values[5],
				version: values[6],
				status: 'pending',
				snapshot: JSON.parse(values[7]),
				captured_from_url: values[8],
				artifact_id: values[9],
				decision_reason: null,
				created_by: values[10],
				approved_by: null,
				approved_at: null,
				created_at: new Date('2026-12-14T00:00:00Z')
			};
			rows.push(row);
			return [row];
		}
		if (text.startsWith('SELECT id, version, status FROM uic_baselines')) {
			const match = rows.filter(
				(r) =>
					r.organization_id === values[0] &&
					r.project_id === values[1] &&
					r.component_key === values[2] &&
					(r.device_class || 'default') === (values[3] || 'default') &&
					(r.engine || 'default') === (values[4] || 'default') &&
					r.version === values[5]
			);
			return match;
		}
		if (text.startsWith('UPDATE uic_baselines SET status = \'superseded\'')) {
			rows
				.filter(
					(r) =>
						r.organization_id === values[0] &&
						r.project_id === values[1] &&
						r.component_key === values[2] &&
						(r.device_class || 'default') === (values[3] || 'default') &&
						(r.engine || 'default') === (values[4] || 'default') &&
						r.status === 'approved'
				)
				.forEach((r) => {
					r.status = 'superseded';
				});
			return [];
		}
		if (text.startsWith("UPDATE uic_baselines SET status = 'rejected'")) {
			const row = rows.find((r) => r.id === values[2]);
			if (row) {
				row.status = 'rejected';
				row.approved_by = values[0];
				row.decision_reason = values[1];
				row.approved_at = new Date();
			}
			return [];
		}
		if (text.startsWith("UPDATE uic_baselines SET status = 'approved'")) {
			const row = rows.find((r) => r.id === values[2]);
			if (row) {
				row.status = 'approved';
				row.approved_by = values[0];
				row.decision_reason = values[1];
				row.approved_at = new Date();
			}
			return [];
		}
		if (text.includes('WHERE organization_id = $1') && text.includes('ORDER BY version DESC') && text.includes('status, snapshot')) {
			const match = rows
				.filter(
					(r) =>
						r.organization_id === values[0] &&
						r.project_id === values[1] &&
						r.component_key === values[2] &&
						(r.device_class || 'default') === (values[3] || 'default') &&
						(r.engine || 'default') === (values[4] || 'default') &&
						r.status === 'approved'
				)
				.sort((a, b) => b.version - a.version);
			return match.slice(0, 1);
		}
		if (text.includes('ORDER BY version DESC') && text.includes('LIMIT $6')) {
			return rows
				.filter(
					(r) =>
						r.organization_id === values[0] &&
						r.project_id === values[1] &&
						r.component_key === values[2] &&
						(r.device_class || 'default') === (values[3] || 'default') &&
						(r.engine || 'default') === (values[4] || 'default')
				)
				.sort((a, b) => b.version - a.version);
		}
		return [];
	}
	return { query: client.query, rows, calls: client.calls };
}

const validInput = () => ({
	organizationId: '11111111-1111-1111-1111-111111111111',
	projectId: '22222222-2222-2222-2222-222222222222',
	componentKey: 'button.primary',
	category: 'buttons',
	deviceClass: null,
	engine: null,
	version: 1,
	snapshot: { 'font-size': '14px', 'background-color': 'rgb(0, 116, 217)' },
	capturedFromUrl: 'https://example.test/page-a',
	artifactId: 'ART-00000001',
	createdBy: 'user-1'
});

test('snapshot lifecycle: pending → approved → superseded, history kept', async () => {
	const db = fakePool();
	const v1 = await createBaselineVersion(db, validInput());
	assert.equal(v1.ok, true);
	assert.equal(v1.baseline.status, 'pending'); // never auto-approved
	const active0 = await getActiveBaseline(db, {
		organizationId: v1.baseline.organizationId,
		projectId: v1.baseline.projectId,
		componentKey: v1.baseline.componentKey
	});
	assert.equal(active0.ok, true);
	assert.equal(active0.baseline, null); // honest: no approved baseline yet

	const approved = await decideBaseline(db, {
		organizationId: v1.baseline.organizationId,
		projectId: v1.baseline.projectId,
		componentKey: v1.baseline.componentKey,
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: 'design sign-off 2026-12-14'
	});
	assert.equal(approved.ok, true);
	assert.equal(approved.baseline.status, 'approved');
	assert.equal(approved.baseline.decisionReason, 'design sign-off 2026-12-14');

	const v2 = await createBaselineVersion(db, { ...validInput(), version: 2 });
	assert.equal(v2.ok, true);
	assert.equal(v2.baseline.status, 'pending');
	const activeMid = await getActiveBaseline(db, {
		organizationId: v2.baseline.organizationId,
		projectId: v2.baseline.projectId,
		componentKey: v2.baseline.componentKey
	});
	assert.equal(activeMid.baseline.version, 1); // v2 pending does NOT replace v1

	const approved2 = await decideBaseline(db, {
		organizationId: v2.baseline.organizationId,
		projectId: v2.baseline.projectId,
		componentKey: v2.baseline.componentKey,
		version: 2,
		decision: 'approve',
		decidedBy: 'user-2',
		reason: 'rebrand — token palette v2'
	});
	assert.equal(approved2.ok, true);
	const active2 = await getActiveBaseline(db, {
		organizationId: v2.baseline.organizationId,
		projectId: v2.baseline.projectId,
		componentKey: v2.baseline.componentKey
	});
	assert.equal(active2.baseline.version, 2);
	assert.equal(db.rows.filter((r) => r.status === 'superseded').length, 1); // v1 kept

	const history = await baselineHistory(db, {
		organizationId: v2.baseline.organizationId,
		projectId: v2.baseline.projectId,
		componentKey: v2.baseline.componentKey
	});
	assert.equal(history.ok, true);
	assert.equal(history.history.length, 2); // append-only history
	assert.equal(history.history[0].version, 2); // newest first
});

test('rollback restores an older version as active while keeping history', async () => {
	const db = fakePool();
	await createBaselineVersion(db, validInput());
	await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: 'initial approval'
	});
	await createBaselineVersion(db, { ...validInput(), version: 2 });
	await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 2,
		decision: 'approve',
		decidedBy: 'user-2',
		reason: 'v2 rebrand'
	});

	const rollback = await rollbackBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decidedBy: 'user-3',
		reason: 'v2 shipped a regression — restore v1'
	});
	assert.equal(rollback.ok, true);
	assert.equal(rollback.action, 'rolled-back');
	assert.equal(rollback.baseline.status, 'approved');

	const active = await getActiveBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary'
	});
	assert.equal(active.baseline.version, 1);
	const history = await baselineHistory(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary'
	});
	assert.equal(history.history.length, 2); // both versions retained
	assert.equal(db.rows.filter((r) => r.status === 'superseded').length, 1);

	// Already-active refused; pending refused
	const again = await rollbackBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decidedBy: 'user-3',
		reason: 'redundant'
	});
	assert.equal(again.ok, false);
	await createBaselineVersion(db, { ...validInput(), version: 3 });
	const pendingRollback = await rollbackBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 3,
		decidedBy: 'user-3',
		reason: 'try rollback to pending'
	});
	assert.equal(pendingRollback.ok, false);
});

test('decisions are never anonymous and reasons are always persisted', async () => {
	const db = fakePool();
	await createBaselineVersion(db, validInput());
	const noUser = await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: '   ',
		reason: 'some reason'
	});
	assert.equal(noUser.ok, false);
	const noReason = await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: ''
	});
	assert.equal(noReason.ok, false);
	const ok = await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: 'signed off'
	});
	assert.equal(ok.ok, true);
	const row = db.rows.find((r) => r.version === 1);
	assert.equal(row.decision_reason, 'signed off'); // persisted, not just returned
	assert.equal(row.approved_by, 'user-1');
});

test('history is immutable: decided rows can never be re-decided', async () => {
	const db = fakePool();
	await createBaselineVersion(db, validInput());
	await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'reject',
		decidedBy: 'user-1',
		reason: 'off-brand palette'
	});
	const reDecide = await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: 'change of mind'
	});
	assert.equal(reDecide.ok, false);
	assert.match(reDecide.reason, /immutable/);
});

test('new pending version never overwrites an approved baseline', async () => {
	const db = fakePool();
	await createBaselineVersion(db, validInput());
	await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: 'approved'
	});
	const capture = await createBaselineVersion(db, { ...validInput(), version: 2, snapshot: { 'font-size': '16px' } });
	assert.equal(capture.ok, true);
	const active = await getActiveBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary'
	});
	assert.equal(active.baseline.version, 1);
	assert.equal(active.baseline.snapshot['font-size'], '14px'); // v1 styles intact
});

test('tenant scoping: different organizations never see each other', async () => {
	const db = fakePool();
	const orgA = 'aaaaaaaa-1111-1111-1111-111111111111';
	const orgB = 'aaaaaaaa-2222-2222-2222-222222222222';
	await createBaselineVersion(db, { ...validInput(), organizationId: orgA });
	await createBaselineVersion(db, { ...validInput(), organizationId: orgB });
	await decideBaseline(db, {
		organizationId: orgA,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-a',
		reason: 'org A sign-off'
	});
	const forB = await getActiveBaseline(db, {
		organizationId: orgB,
		projectId: validInput().projectId,
		componentKey: 'button.primary'
	});
	assert.equal(forB.ok, true);
	assert.equal(forB.baseline, null); // org B has no approved baseline
});

test('degenerate inputs: honest refusal, never crash', async () => {
	const db = fakePool();
	const nullInput = await createBaselineVersion(db, null);
	assert.equal(nullInput.ok, false);
	const noProject = await createBaselineVersion(db, { ...validInput(), projectId: '' });
	assert.equal(noProject.ok, false);
	const noOrg = await createBaselineVersion(db, { ...validInput(), organizationId: '' });
	assert.equal(noOrg.ok, false);
	const hugeSnapshot = await createBaselineVersion(db, {
		...validInput(),
		snapshot: { big: 'x'.repeat(512 * 1024 + 1) }
	});
	assert.equal(hugeSnapshot.ok, false);
	const emptySnapshot = await createBaselineVersion(db, { ...validInput(), snapshot: {} });
	assert.equal(emptySnapshot.ok, false);
	const arraySnapshot = await createBaselineVersion(db, { ...validInput(), snapshot: ['not', 'an', 'object'] });
	assert.equal(arraySnapshot.ok, false);
	const badVersion = await createBaselineVersion(db, { ...validInput(), version: 0 });
	assert.equal(badVersion.ok, false);
	const badDecision = await decideBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'nonsense',
		decidedBy: 'user-1',
		reason: 'x'
	});
	assert.equal(badDecision.ok, false);
});

test('decision transactionality: a failed COMMIT never approves', async () => {
	const db = fakePool();
	await createBaselineVersion(db, validInput());
	// Wrapper that throws on the second COMMIT (inside decideBaseline)
	let commits = 0;
	const failing = {
		query: async (text, values) => {
			if (text === 'COMMIT') {
				commits += 1;
				if (commits === 1) throw new Error('simulated crash before commit');
			}
			return db.query(text, values);
		}
	};
	const result = await decideBaseline(failing, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary',
		version: 1,
		decision: 'approve',
		decidedBy: 'user-1',
		reason: 'should not land'
	});
	assert.equal(result.ok, false);
	const active = await getActiveBaseline(db, {
		organizationId: validInput().organizationId,
		projectId: validInput().projectId,
		componentKey: 'button.primary'
	});
	assert.equal(active.baseline, null); // nothing approved — atomic
});

test('BASELINE_STATUSES exposes the full vocabulary', () => {
	assert.deepEqual(BASELINE_STATUSES, ['pending', 'approved', 'rejected', 'superseded']);
});

test('validateBaselineInput bounds and garbage rules', () => {
	assert.equal(validateBaselineInput(null).ok, false);
	assert.equal(validateBaselineInput({}).ok, false);
	assert.equal(validateBaselineInput({ ...validInput(), snapshot: {} }).ok, false);
	assert.equal(validateBaselineInput(validInput()).ok, true);
});
