import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	RunVersionConflictError,
	TenantInactiveError,
	createPostgresRunRepository
} from './runRepository.js';
import { createFounderRunState } from '../founder/engine.js';

const TENANT = Object.freeze({
	organizationId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88c01',
	organizationSlug: 'qase-local',
	organizationName: 'Qase Local',
	projectId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88c02',
	projectSlug: 'default-project',
	projectName: 'Default Project',
	actorUserId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88c03',
	actorEmail: 'owner@example.com',
	actorName: 'Qase Owner',
	actorRole: 'owner'
});
const OTHER_TENANT = Object.freeze({
	organizationId: 'c21e52a3-1211-4efc-8ea7-8bb4d0aa93d1',
	organizationSlug: 'other-org',
	organizationName: 'Other Org',
	projectId: '8e83ab2e-40c8-42fd-a069-504c4265487d',
	projectSlug: 'other-project',
	projectName: 'Other Project',
	actorUserId: '9524d3b1-cfa8-413d-a627-840ad2355639',
	actorEmail: 'other@example.com',
	actorName: 'Other Owner',
	actorRole: 'owner'
});

const RUN_ID = 'fb13e42d-9f18-4ca1-9da4-60a3be3f0863';
const MESSAGE_ID = '34f1f4eb-e914-4eb7-a8df-b13c1215d42f';
const FINDING_ID = '0d9156f8-b0f3-4f35-ae55-74070310de64';
const CORRELATION_ID = '08ddf3b0-4499-4101-a20f-d87d3eebcd52';
const SOURCE_HASH = 'a'.repeat(64);
const NOW = Date.parse('2026-08-06T10:00:00.000Z');

test('SQA list summaries preserve the assurance verdict without loading report evidence', async () => {
	const fake = scriptedPool(call => call.text.startsWith('SELECT id, title, status')
		? { rows: [{ id: RUN_ID, run_mode: 'sqa', status: 'done', title: 'Completed quality review', sqa_verdict: 'blocked', created_at: NOW, updated_at: NOW }] }
		: { rows: [] });
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const [item] = await repository.list();
	assert.equal(item.mode, 'sqa');
	assert.equal(item.status, 'done');
	assert.equal(item.sqaVerdict, 'blocked');
	assert.equal(item.sqa, undefined);
	assert.match(fake.calls.find(call => call.text.startsWith('SELECT id, title, status')).text, /sqa_assessment #>> '\{assessment,verdict\}'/);
});

test('hybrid state uses optional additive storage and survives authoritative reads without affecting legacy writes', async () => {
  let stored;
  const fake = scriptedPool(call => {
    if (call.text.startsWith('INSERT INTO qa_runs')) { stored = call.params.at(-1); return { rows: [{ lock_version: 0, updated_at: NOW }] }; }
    // UCB-05 (#24464): $42 hybrid_qa is no longer the LAST param (cross_browser_engines $43 follows) —
    // locate it by position of the hybrid marker in the UPDATE text.
    if (call.text.startsWith('UPDATE qa_runs')) { stored = call.text.includes('hybrid_qa = $42') ? call.params[41] : call.params.at(-1); return { rows: [{ lock_version: 1, updated_at: NOW, next_event_sequence: 3 }] }; }
    if (call.text.includes('FROM qa_runs')) return { rows: [{ id: RUN_ID, run_mode: 'qa', status: 'interrupted', title: 'Hybrid', created_at: NOW, updated_at: NOW, hybrid_qa: JSON.parse(stored), created_by_user_id: TENANT.actorUserId }] };
    return { rows: [] };
  });
  const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
  const run = session({ mode: 'qa', qaExecutionMode: 'hybrid', hybrid: { version: 1, scenarios: [{ id: 'host-scenario', status: 'inconclusive' }], actions: [{ id: 'pending', status: 'uncertain' }] } });
  await repository.create(run);
  assert.match(fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs')).text, /hybrid_qa/);
  await repository.save(run, { expectedVersion: 0, eventType: 'hybrid.state', payload: { status: 'paused' } });
  const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs'));
  assert.match(update.text, /hybrid_qa = \$42/); assert.equal(update.params.length, 47);
  // Phase 10N (#24353): save() also persists the network runtime selection.
  assert.match(update.text, /network_runtime_selection = \$40/);
  // Phase 09 (#24366): save() also persists the Edge Dynamic DOM selection
  // (edge_dyn_selection $41 sits BEFORE the optional hybrid_qa $42 so the
  // non-hybrid param tail stays contiguous).
  assert.match(update.text, /edge_dyn_selection = \$41/);
  // UCB-05 (#24464): save() also persists the cross-browser fan-out engines
  // ($43 AFTER the optional hybrid_qa $42 — same contiguity convention).
  assert.match(update.text, /cross_browser_engines = \$43/);
  // UCB-08 (#24467): save() also persists the Backend & Database selection
  // ($44, after cross_browser_engines; hybrid_qa stays at $42).
  assert.match(update.text, /backend_db_selection = \$44/);
  // UCB-10 (#24469): save() also persists explicit API expectations
  // ($45, after backend_db_selection; hybrid_qa stays at $42).
  assert.match(update.text, /api_expectations = \$45/);
  // UIC-01 (#24543): save() also persists the Cross-Page UI Consistency
  // selection ($46, after api_expectations; hybrid_qa stays at $42).
  assert.match(update.text, /ui_consistency_selection = \$46/);
  // Phase 09 completion (#24914): edge_dyn_run_options rides the tail at
  // $47 (hybrid) / $46 (non-hybrid).
  assert.match(update.text, /edge_dyn_run_options = \$47/);
  assert.equal(update.params.length, 47);
  const loaded = await repository.get(RUN_ID);
  assert.equal(loaded.session.qaExecutionMode, 'hybrid');
  assert.equal(loaded.session.hybrid.actions[0].status, 'uncertain');
  assert.match(fake.calls.find(call => call.text.includes('FROM qa_runs')).text, /to_jsonb\(qa_runs\)->'hybrid_qa'/);
  const legacy = scriptedPool(call => ({ rows: [{ lock_version: 0, updated_at: NOW }] }));
  await createPostgresRunRepository({ pool: legacy.pool, tenantContext: TENANT, now: () => NOW }).create(session());
  assert.doesNotMatch(legacy.calls.find(call => call.text.startsWith('INSERT INTO qa_runs')).text, /hybrid_qa/);
});

// DAE #24696: BIND-PARITY REGRESSION TESTS — the UPDATE tail's placeholder
// numbering is hybrid-conditional (the $42 hybrid_qa slot exists only when
// hybrid), so the non-hybrid tail must bind $42..$45. A static $46 in the
// non-hybrid UPDATE shipped 46 referenced placeholders with 45 params and
// SHIFTED every trailing value (crossBrowserEngines → $42-that-doesn't-bind,
// etc.) — a real-Postgres bind failure the INSERT parity checks caught for
// the INSERT but nothing caught for the UPDATE. These assertions pin the
// invariant for BOTH paths, forever.
test('non-hybrid UPDATE binds every placeholder it references — no shifted params (DAE #24696)', async () => {
  const fake = scriptedPool(call => {
    if (call.text.startsWith('INSERT INTO qa_runs')) return { rows: [{ lock_version: 0, updated_at: NOW }] };
    if (call.text.startsWith('UPDATE qa_runs')) return { rows: [{ lock_version: 1, updated_at: NOW, next_event_sequence: 3 }] };
    return { rows: [] };
  });
  const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
  // A plain non-hybrid QA run — the default path every standard save takes.
  const run = session({ mode: 'qa', crossBrowserEngines: ['chromium'], scopeSelection: { kind: 'page', pages: ['/'] } });
  await repository.create(run, { eventType: 'run.created', actorType: 'user' });
  await repository.save(run, { expectedVersion: 0, eventType: 'run.updated', payload: {} });
  const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs'));
  // No hybrid slot in the non-hybrid statement.
  assert.doesNotMatch(update.text, /hybrid_qa/);
  // The tail binds $42..$45 — NOT $46 (which would reference a param the
  // array never supplies).
  assert.match(update.text, /cross_browser_engines = \$42/);
  assert.match(update.text, /backend_db_selection = \$43/);
  assert.match(update.text, /api_expectations = \$44/);
  assert.match(update.text, /ui_consistency_selection = \$45/);
  assert.match(update.text, /edge_dyn_run_options = \$46/);
  // BIND PARITY — the invariant that failed in production shape:
  // every $n referenced by the statement must be supplied by the params
  // array, and the highest must equal params length (no phantom tail).
  const placeholders = [...update.text.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
  const maxPlaceholder = Math.max(...placeholders);
  assert.equal(
    new Set(placeholders).size,
    update.params.length,
    `distinct placeholders (${new Set(placeholders).size}) must equal params length (${update.params.length})`
  );
  assert.equal(
    maxPlaceholder,
    update.params.length,
    `highest placeholder $${maxPlaceholder} must equal params length (${update.params.length})`
  );
  // The values are POSITIONALLY CORRECT: the params at the tail positions
  // carry the matching payloads (not shifted one slot). The jsonb helpers
  // serialize to JSON strings (crossBrowserEnginesJson) — compare parsed.
  assert.deepEqual(JSON.parse(update.params[41]), ['chromium'], 'cross_browser_engines param at $42');
  assert.equal(update.params.length, 46, 'non-hybrid UPDATE param count');
});

// Same parity invariant for the hybrid UPDATE (already covered by the
// hybrid test above for count; here the positional values are pinned).
test('hybrid UPDATE tail stays positionally aligned after the hybrid slot (DAE #24696)', async () => {
  let stored;
  const fake = scriptedPool(call => {
    if (call.text.startsWith('INSERT INTO qa_runs')) { stored = call.params.at(-1); return { rows: [{ lock_version: 0, updated_at: NOW }] }; }
    if (call.text.startsWith('UPDATE qa_runs')) { return { rows: [{ lock_version: 1, updated_at: NOW, next_event_sequence: 3 }] }; }
    return { rows: [] };
  });
  const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
  const run = session({
    mode: 'qa', qaExecutionMode: 'hybrid', crossBrowserEngines: ['firefox'],
    hybrid: { version: 1, scenarios: [], actions: [] }
  });
  await repository.create(run, { eventType: 'run.created', actorType: 'user' });
  await repository.save(run, { expectedVersion: 0, eventType: 'hybrid.state', payload: { status: 'paused' } });
  const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs'));
  assert.match(update.text, /hybrid_qa = \$42/);
  const placeholders = [...update.text.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
  assert.equal(new Set(placeholders).size, update.params.length, 'distinct placeholders = params length');
  assert.equal(Math.max(...placeholders), update.params.length, 'highest placeholder = params length');
  // Positional correctness: $43 = crossBrowserEngines payload (jsonb string).
  assert.deepEqual(JSON.parse(update.params[42]), ['firefox'], 'cross_browser_engines param at $43');
  assert.equal(update.params.length, 47, 'hybrid UPDATE param count (+1 edge_dyn_run_options #24914)');
});
const CHILD_TABLE_NAMES = [
	'qa_messages', 'qa_activities', 'qa_plan_items', 'qa_findings', 'qa_reports'
];

function sqlText(value) {
	return String(value).replace(/\s+/g, ' ').trim();
}

function scriptedPool(handler = () => ({ rows: [], rowCount: 0 })) {
	const calls = [];
	const state = { connectCalls: 0, releases: 0, endCalls: 0 };
	const client = {
		async query(text, params = []) {
			const call = { text: sqlText(text), params };
			calls.push(call);
			const result = await handler(call, calls);
			return result ?? { rows: [], rowCount: 0 };
		},
		release() {
			state.releases++;
		}
	};
	const pool = {
		async connect() {
			state.connectCalls++;
			return client;
		},
		async end() {
			state.endCalls++;
		}
	};
	return { pool, calls, state };
}

test('Founder action updates lock the trusted project before reading and roll back conflicts without writing', async () => {
	let stored = { schemaVersion: 2, actionRecords: [], revision: 2 };
	const fake = scriptedPool(call => {
		if (call.text.startsWith('SELECT state FROM founder_project_state')) return { rows: [{ state: structuredClone(stored) }] };
		if (call.text.startsWith('INSERT INTO founder_project_state')) stored = JSON.parse(call.params[2]);
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const updated = await repository.updateFounderProjectState(state => ({ ...state, revision: state.revision + 1 }));
	assert.equal(updated.revision, 3);
	const lock = fake.calls.findIndex(call => call.text.includes('pg_advisory_xact_lock'));
	assert.deepEqual(fake.calls[lock].params, [`founder:${TENANT.organizationId}:${TENANT.projectId}`]);
	assert.match(fake.calls[lock + 1].text, /FOR UPDATE$/);
	assert.deepEqual(fake.calls[lock + 1].params, [TENANT.organizationId, TENANT.projectId]);
	assert.equal(fake.calls.at(-1).text, 'COMMIT');
	const writes = fake.calls.filter(call => call.text.startsWith('INSERT INTO founder_project_state')).length;
	await assert.rejects(repository.updateFounderProjectState(() => { throw new Error('Revision conflict'); }), /Revision conflict/);
	assert.equal(fake.calls.at(-1).text, 'ROLLBACK');
	assert.equal(fake.calls.filter(call => call.text.startsWith('INSERT INTO founder_project_state')).length, writes);
	assert.equal(stored.revision, 3); assert.equal(fake.state.releases, 2);
});

function session(overrides = {}) {
	return {
		id: RUN_ID,
		title: 'studio.drytis.ai',
		createdAt: NOW - 1_000,
		updatedAt: NOW,
		status: 'done',
		targetUrl: 'https://studio.drytis.ai/',
		pendingQuestion: undefined,
		contextUsage: { used: 12, limit: 100 },
		tokenUsage: {
			inputTokens: 15_000,
			outputTokens: 3_500,
			totalTokens: 18_500,
			cachedInputTokens: 900,
			estimated: false,
			updatedAt: NOW
		},
		secretNames: ['QA_PASSWORD'],
		messages: [{ id: MESSAGE_ID, ts: NOW - 900, role: 'user', text: 'Test this page.' }],
		activities: [{ id: 'tool-1', ts: NOW - 800, type: 'tool', label: 'Opened page', status: 'done' }],
		todos: [{ text: 'Open the page', status: 'completed' }],
		findings: [{
			id: FINDING_ID,
			ts: NOW - 700,
			title: 'Broken action',
			severity: 'high',
			category: 'forms',
			url: 'https://studio.drytis.ai/form',
			steps: ['Open form', 'Submit'],
			expected: 'Saved',
			actual: 'Failed'
		}],
		report: {
			ts: NOW - 600,
			verdict: 'fail',
			summary: 'A core action failed.',
			covered: ['forms'],
			notCovered: [],
			recommendations: ['Fix submit'],
			targetUrl: 'https://studio.drytis.ai/',
			findings: 1,
			bySeverity: { high: 1 }
		},
		...overrides
	};
}

function founderSession(overrides = {}) {
	return session({
		mode: 'founder',
		founder: createFounderRunState({ targetUrl: 'https://studio.test/', name: 'Drytis Studio', brief: { stage: 'growth', audience: 'Software teams' } }),
		...overrides
	});
}

test('repository requires a frozen trusted tenant context', () => {
	const { pool } = scriptedPool();
	assert.throws(
		() => createPostgresRunRepository({ pool, tenantContext: { ...TENANT } }),
		/frozen trusted tenant context/
	);
	assert.throws(
		() => createPostgresRunRepository({
			pool,
			tenantContext: Object.freeze({ ...TENANT, request: {} })
		}),
		/rejects request-supplied tenant context/
	);
});

test('bootstrap uses transaction-local scope and creates owner tenancy in one transaction', async () => {
	const fake = scriptedPool(call => /INSERT INTO (organizations|users|organization_memberships|projects)|UPDATE users/.test(call.text)
		? { rows: [{ status: 'active' }], rowCount: 1 }
		: { rows: [], rowCount: 0 });
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const result = await repository.bootstrapTenant();

	assert.deepEqual(result, {
		ready: true,
		organizationId: TENANT.organizationId,
		projectId: TENANT.projectId,
		actorUserId: TENANT.actorUserId
	});
	assert.equal(fake.calls[0].text, 'BEGIN');
	assert.match(fake.calls[1].text, /set_config\('qase\.organization_id'/);
	assert.deepEqual(fake.calls[1].params, [TENANT.organizationId, TENANT.projectId, TENANT.actorUserId]);
	assert.match(fake.calls[2].text, /INSERT INTO organizations/);
	assert.match(fake.calls[3].text, /INSERT INTO users/);
	assert.match(fake.calls[4].text, /INSERT INTO organization_memberships/);
	assert.match(fake.calls[5].text, /UPDATE users/);
	assert.match(fake.calls[6].text, /INSERT INTO projects/);
	assert.equal(fake.calls.at(-1).text, 'COMMIT');
	assert.equal(fake.state.releases, 1);
});

test('bootstrap never reactivates a suspended or deleted tenant', async () => {
	const fake = scriptedPool(call => call.text.startsWith('INSERT INTO organizations')
		? { rows: [], rowCount: 0 }
		: { rows: [{ status: 'active' }], rowCount: 1 });
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });

	await assert.rejects(
		repository.bootstrapTenant(),
		error => error instanceof TenantInactiveError
			&& error.code === 'QASE_TENANT_INACTIVE'
			&& error.resource === 'organization'
	);
	assert.match(fake.calls.find(call => call.text.startsWith('INSERT INTO organizations')).text,
		/WHERE organizations\.status = 'active'/);
	assert.equal(fake.calls.some(call => call.text.startsWith('INSERT INTO users')), false);
	assert.equal(fake.calls.at(-1).text, 'ROLLBACK');
});

test('create replaces normalized children and commits its durable event before success', async () => {
	const fake = scriptedPool(call => {
		if (call.text.startsWith('INSERT INTO qa_runs')) {
			return { rows: [{ lock_version: '0', updated_at: new Date(NOW) }], rowCount: 1 };
		}
		return { rows: [], rowCount: 1 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const aggregate = session({ credentials: { QA_PASSWORD: 'must-never-be-persisted' } });
	const result = await repository.create(aggregate, {
		eventType: 'run.created',
		payload: { source: 'test' },
		actorType: 'user',
		actorUserId: TENANT.actorUserId
	});

	assert.deepEqual(result, { version: 0, updatedAt: NOW });
	const runInsert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs'));
	assert.deepEqual(runInsert.params.slice(0, 4), [
		RUN_ID, TENANT.organizationId, TENANT.projectId, TENANT.actorUserId
	]);
	for (const table of ['qa_messages', 'qa_activities', 'qa_plan_items', 'qa_findings', 'qa_reports']) {
		assert.ok(fake.calls.some(call => call.text.startsWith(`DELETE FROM ${table}`)), `expected ${table} replacement`);
		assert.ok(fake.calls.some(call => call.text.startsWith(`INSERT INTO ${table}`)), `expected ${table} insert`);
	}
	const eventIndex = fake.calls.findIndex(call => call.text.startsWith('INSERT INTO qa_run_events'));
	const commitIndex = fake.calls.findIndex(call => call.text === 'COMMIT');
	assert.ok(eventIndex > 0 && eventIndex < commitIndex);
	assert.equal(fake.calls[eventIndex].params[3], 1);
	assert.equal(fake.calls[eventIndex].params[6], 'user');
	assert.equal(fake.calls[eventIndex].params[7], TENANT.actorUserId);
	assert.doesNotMatch(JSON.stringify(fake.calls), /must-never-be-persisted/);
	assert.equal(fake.calls.at(-1).text, 'COMMIT');
});

test('Full review persists its child references in the run transaction alongside DOM and browser options', async () => {
	const { createFullReviewState } = await import('../fullReview/state.js');
	const fake = scriptedPool(call => call.text.startsWith('INSERT INTO qa_runs')
		? { rows: [{ lock_version: '0', updated_at: new Date(NOW) }], rowCount: 1 }
		: { rows: [], rowCount: 1 });
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const fullReview = createFullReviewState({ targetUrl: 'https://studio.test/', children: { qa: 'test-child' } });
	const parent = session({ mode: 'full', fullReview });
	await repository.create(parent, { eventType: 'full_review.state', actorType: 'user', actorUserId: TENANT.actorUserId });
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs'));
	assert.equal(insert.params[7], 'full');
	assert.match(insert.text, /edge_dyn_run_options, browser_channel/);
	const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs SET full_review'));
	assert.deepEqual(update.params, [TENANT.organizationId, TENANT.projectId, parent.id, JSON.stringify(fullReview)]);
	assert.ok(fake.calls.indexOf(insert) < fake.calls.indexOf(update));
	assert.equal(fake.calls.at(-1).text, 'COMMIT');
});

test('Founder Mode persists in its isolated bounded aggregate column', async () => {
	const fake = scriptedPool(call => call.text.startsWith('INSERT INTO qa_runs')
		? { rows: [{ lock_version: '0', updated_at: new Date(NOW) }], rowCount: 1 }
		: { rows: [], rowCount: 1 });
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const aggregate = founderSession();

	await repository.create(aggregate, {
		eventType: 'founder.created', actorType: 'user', actorUserId: TENANT.actorUserId
	});
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs'));
	assert.equal(insert.params[7], 'founder');
	assert.deepEqual(insert.params[8], []);
	assert.equal(insert.params[9], null);
	assert.deepEqual(insert.params[10], aggregate.founder);

	// {"payload":""} contributes 14 UTF-8 bytes, so this aggregate is exactly
	// the authoritative 1,000,000-byte application boundary and must fail.
	await assert.rejects(
		repository.save(founderSession({ founder: { payload: 'x'.repeat(999_986) } }), {
			expectedVersion: 0, eventType: 'founder.observation'
		}),
		/one-megabyte storage limit/
	);
	await assert.rejects(
		repository.save(founderSession({ sqa: {} }), { expectedVersion: 0 }),
		/cannot contain an SQA assessment/
	);
});

test('Drytis integration persists only bounded derived metadata on QA runs', async () => {
	const fake = scriptedPool(call => call.text.startsWith('INSERT INTO qa_runs')
		? { rows: [{ lock_version: '0', updated_at: new Date(NOW) }], rowCount: 1 }
		: { rows: [], rowCount: 1 });
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const integration = {
		schemaVersion: '2026-08-1',
		externalReviewId: RUN_ID,
		whiteBox: { snapshotSha256: `sha256:${'b'.repeat(64)}`, summary: { high: 1 } }
	};
	await repository.create(session({ mode: 'qa', drytisIntegration: integration }), {
		eventType: 'drytis.review.created', actorType: 'system'
	});
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs'));
	assert.equal(insert.params[7], 'qa');
	assert.deepEqual(insert.params[11], integration);
	assert.doesNotMatch(JSON.stringify(insert.params[11]), /sourceSnapshot|fileContent/);

	await assert.rejects(
		repository.create(session({ mode: 'sqa', sqa: { scope: { profiles: ['core'] } }, drytisIntegration: integration })),
		/Drytis integration can only be attached to a QA run/
	);
	await assert.rejects(
		repository.create(session({ drytisIntegration: { payload: 'x'.repeat(1_000_000) } })),
		/bounded JSON object/
	);
});

test('event attribution requires canonical trusted user IDs and forbids user IDs on agent/system events', async () => {
	const fake = scriptedPool();
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	await assert.rejects(
		repository.create(session(), {
			eventType: 'run.created',
			actorType: 'user',
			actorUserId: 'not-a-trusted-uuid'
		}),
		/trusted canonical actor UUID/
	);
	assert.equal(fake.calls.at(-1).text, 'ROLLBACK');

	const systemFake = scriptedPool();
	const systemRepository = createPostgresRunRepository({
		pool: systemFake.pool, tenantContext: TENANT, now: () => NOW
	});
	await assert.rejects(
		systemRepository.create(session(), {
			eventType: 'run.created',
			actorType: 'agent',
			actorUserId: TENANT.actorUserId
		}),
		/cannot carry a user actor ID/
	);
	assert.equal(systemFake.calls.at(-1).text, 'ROLLBACK');

	const invalidFake = scriptedPool();
	const invalidRepository = createPostgresRunRepository({
		pool: invalidFake.pool, tenantContext: TENANT, now: () => NOW
	});
	await assert.rejects(
		invalidRepository.create(session(), { eventType: 'run.created', actorType: 'browser' }),
		/actorType must be user, agent, or system/
	);
	assert.equal(invalidFake.calls.at(-1).text, 'ROLLBACK');
});

test('save enforces optimistic lock version and rolls back without an event on conflict', async () => {
	const fake = scriptedPool(call => {
		if (call.text.startsWith('UPDATE qa_runs')) return { rows: [], rowCount: 0 };
		return { rows: [], rowCount: 0 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });

	await assert.rejects(
		repository.save(session(), { expectedVersion: 4, eventType: 'run.updated' }),
		error => error instanceof RunVersionConflictError
			&& error.runId === RUN_ID
			&& error.expectedVersion === 4
	);
	const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs'));
	assert.deepEqual(update.params.slice(0, 3), [TENANT.organizationId, TENANT.projectId, RUN_ID]);
	// After the DEV merge the save UPDATE binds $1-$36 (feedback $19, timing
	// $22-$32, engine/device/landscape/cohort $33-$36) and the optimistic-lock
	// version at $37 (params[36]).
	assert.equal(update.params[18], null, 'feedback $19 is null on plain save');
	assert.equal(update.params[36], 4, 'expectedVersion at $37');
	assert.equal(fake.calls.some(call => call.text.startsWith('INSERT INTO qa_run_events')), false);
	assert.equal(fake.calls.at(-1).text, 'ROLLBACK');
	assert.equal(fake.state.releases, 1);
});

test('save rewrites only the normalized child group owned by a known child event', async t => {
	const cases = [
		['message', 'qa_messages'],
		['message_done', 'qa_messages'],
		['activity', 'qa_activities'],
		['todos', 'qa_plan_items'],
		['finding', 'qa_findings'],
		['report', 'qa_reports']
	];
	for (const [eventType, expectedTable] of cases) {
		await t.test(eventType, async () => {
			const fake = scriptedPool(call => call.text.startsWith('UPDATE qa_runs')
				? {
					rows: [{ lock_version: '3', updated_at: new Date(NOW), next_event_sequence: '7' }],
					rowCount: 1
				}
				: { rows: [], rowCount: 1 });
			const repository = createPostgresRunRepository({
				pool: fake.pool, tenantContext: TENANT, now: () => NOW
			});

			await repository.save(session(), { expectedVersion: 2, eventType });

			for (const table of CHILD_TABLE_NAMES) {
				const expected = table === expectedTable;
				assert.equal(
					fake.calls.some(call => call.text.startsWith(`DELETE FROM ${table}`)),
					expected,
					`${eventType} DELETE ownership for ${table}`
				);
				assert.equal(
					fake.calls.some(call => call.text.startsWith(`INSERT INTO ${table}`)),
					expected,
					`${eventType} INSERT ownership for ${table}`
				);
			}
			const childIndex = fake.calls.findIndex(call => call.text.startsWith(`DELETE FROM ${expectedTable}`));
			const eventIndex = fake.calls.findIndex(call => call.text.startsWith('INSERT INTO qa_run_events'));
			const commitIndex = fake.calls.findIndex(call => call.text === 'COMMIT');
			assert.ok(childIndex < eventIndex && eventIndex < commitIndex,
				'child state and its durable event must commit atomically');
		});
	}
});

test('known metadata events skip child writes while unknown events retain the safe full fallback', async t => {
	const metadataEvents = [
		'browser', 'context', 'question', 'run.recovered', 'run.stop_requested',
		'secrets', 'session', 'sqa', 'sqa.created', 'founder.created', 'founder.target_bound',
		'founder.state', 'founder.finalized', 'status', 'task_complete',
		'drytis.review.created', 'drytis.review.start_requested', 'drytis.review.start_completed', 'drytis.review.start_failed',
		'drytis.review.stop_requested', 'drytis.review.stopped',
		'drytis.blackbox.started', 'drytis.blackbox.queued', 'drytis.blackbox.failed', 'drytis.blackbox.settled',
		'drytis.delivery.requested', 'drytis.delivery.completed', 'drytis.delivery.failed'
	];
	for (const eventType of metadataEvents) {
		await t.test(`${eventType} skips children`, async () => {
			const fake = scriptedPool(call => call.text.startsWith('UPDATE qa_runs')
				? {
					rows: [{ lock_version: '3', updated_at: new Date(NOW), next_event_sequence: '7' }],
					rowCount: 1
				}
				: { rows: [], rowCount: 1 });
			const repository = createPostgresRunRepository({
				pool: fake.pool, tenantContext: TENANT, now: () => NOW
			});

			await repository.save(session(), { expectedVersion: 2, eventType });

			for (const table of CHILD_TABLE_NAMES) {
				assert.equal(fake.calls.some(call => call.text.startsWith(`DELETE FROM ${table}`)), false);
				assert.equal(fake.calls.some(call => call.text.startsWith(`INSERT INTO ${table}`)), false);
			}
			const eventIndex = fake.calls.findIndex(call => call.text.startsWith('INSERT INTO qa_run_events'));
			const commitIndex = fake.calls.findIndex(call => call.text === 'COMMIT');
			assert.ok(eventIndex > 0 && eventIndex < commitIndex);
		});
	}

	await t.test('unknown event replaces every child group', async () => {
		const fake = scriptedPool(call => call.text.startsWith('UPDATE qa_runs')
			? {
				rows: [{ lock_version: '3', updated_at: new Date(NOW), next_event_sequence: '7' }],
				rowCount: 1
			}
			: { rows: [], rowCount: 1 });
		const repository = createPostgresRunRepository({
			pool: fake.pool, tenantContext: TENANT, now: () => NOW
		});

		await repository.save(session(), { expectedVersion: 2, eventType: 'extension.aggregate_changed' });

		for (const table of CHILD_TABLE_NAMES) {
			assert.ok(fake.calls.some(call => call.text.startsWith(`DELETE FROM ${table}`)));
			assert.ok(fake.calls.some(call => call.text.startsWith(`INSERT INTO ${table}`)));
		}
		const eventIndex = fake.calls.findIndex(call => call.text.startsWith('INSERT INTO qa_run_events'));
		const commitIndex = fake.calls.findIndex(call => call.text === 'COMMIT');
		assert.ok(eventIndex > 0 && eventIndex < commitIndex);
	});
});

test('a normalized child failure rolls back the run update and always releases the client', async () => {
	const fake = scriptedPool(call => {
		if (call.text.startsWith('UPDATE qa_runs')) {
			return {
				rows: [{ lock_version: '3', updated_at: new Date(NOW), next_event_sequence: '7' }],
				rowCount: 1
			};
		}
		if (call.text.startsWith('INSERT INTO qa_findings')) throw new Error('finding insert failed');
		return { rows: [], rowCount: 1 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });

	await assert.rejects(
		repository.save(session(), { expectedVersion: 2, eventType: 'finding' }),
		/finding insert failed/
	);
	for (const table of CHILD_TABLE_NAMES.filter(table => table !== 'qa_findings')) {
		assert.equal(fake.calls.some(call => call.text.startsWith(`DELETE FROM ${table}`)), false);
		assert.equal(fake.calls.some(call => call.text.startsWith(`INSERT INTO ${table}`)), false);
	}
	assert.equal(fake.calls.at(-1).text, 'ROLLBACK');
	assert.equal(fake.calls.some(call => call.text === 'COMMIT'), false);
	assert.equal(fake.state.releases, 1);
});

test('delete is an auditable tenant-scoped tombstone and distinguishes a version conflict', async () => {
	const deleted = scriptedPool(call => {
		if (call.text.startsWith('SELECT lock_version, next_event_sequence')) {
			return { rows: [{ lock_version: '4', next_event_sequence: '8', deleted_at: null }], rowCount: 1 };
		}
		if (call.text === 'SELECT CURRENT_TIMESTAMP AS lifecycle_now') {
			return { rows: [{ lifecycle_now: new Date(NOW) }], rowCount: 1 };
		}
		if (call.text.startsWith('SELECT (SELECT COUNT(*)::int FROM qa_messages')) {
			return { rows: [{
				messages: 2, activities: 3, plan_items: 4, findings: 5,
				reports: 1, run_events: 6, execution_jobs: 7
			}], rowCount: 1 };
		}
		if (call.text.startsWith('UPDATE qa_runs SET')) {
			return { rows: [{ next_event_sequence: '9' }], rowCount: 1 };
		}
		return { rows: [], rowCount: 1 };
	});
	const repository = createPostgresRunRepository({
		pool: deleted.pool, tenantContext: TENANT,
		now: () => NOW - 365 * 24 * 60 * 60 * 1000,
		runRetentionDays: 7
	});
	assert.equal(await repository.delete(RUN_ID), true);
	const deletion = deleted.calls.find(call => call.text.startsWith('UPDATE qa_runs SET'));
	assert.match(deletion.text, /organization_id = \$1 AND project_id = \$2 AND id = \$3/);
	assert.deepEqual(deletion.params.slice(0, 3), [TENANT.organizationId, TENANT.projectId, RUN_ID]);
	assert.match(deletion.text, /deleted_at = \$4/);
	assert.equal(deleted.calls.some(call => call.text.startsWith('DELETE FROM qa_runs')), false);
	assert.ok(deleted.calls.some(call => call.text.startsWith('UPDATE qa_execution_jobs SET')));
	const event = deleted.calls.find(call => call.text.startsWith('INSERT INTO qa_run_events'));
	assert.equal(event.params[3], 8);
	assert.equal(event.params[4], 'run.deleted');
	const request = deleted.calls.find(call => call.text.startsWith('INSERT INTO qase_lifecycle_requests'));
	assert.deepEqual(request.params.slice(1, 4), [TENANT.organizationId, TENANT.projectId, RUN_ID]);
	assert.equal(request.params[7], 'qase-data-lifecycle/v1');
	assert.equal(request.params[8].getTime(), NOW + 7 * 24 * 60 * 60 * 1000);
	const cleanup = deleted.calls.find(call => call.text.startsWith('INSERT INTO qase_run_cleanup'));
	assert.match(cleanup.text, /request_reference_id/);
	assert.doesNotMatch(cleanup.text, /attestation_reference_id/,
		'new cleanup records must start without an attestation reference');
	assert.deepEqual(cleanup.params.slice(0, 3), [TENANT.organizationId, TENANT.projectId, RUN_ID]);
	assert.equal(cleanup.params[3].getTime(), NOW,
		'deletion eligibility must use the database clock instead of the API host clock');
	assert.match(cleanup.params[5], /^cleanup\/[0-9a-f-]{36}$/,
		'pending cleanup is bound to a content-free durable request reference');
	assert.equal(cleanup.params[6], 'qase-data-lifecycle/v1');
	const lifecycleEvent = deleted.calls.find(call => call.text.startsWith('INSERT INTO qase_lifecycle_events'));
	assert.deepEqual(lifecycleEvent.params.slice(0, 2), [TENANT.organizationId, TENANT.projectId]);
	assert.equal(lifecycleEvent.params[3], RUN_ID);
	assert.deepEqual(lifecycleEvent.params[6], {
		messages: 2, activities: 3, planItems: 4, findings: 5,
		reports: 1, runEvents: 6, executionJobs: 7, executionJobsFenced: 1
	});
	assert.match(lifecycleEvent.params[7], /^[0-9a-f]{64}$/);

	const stale = scriptedPool(call => {
		if (call.text.startsWith('SELECT lock_version, next_event_sequence')) {
			return { rows: [{ lock_version: '9', next_event_sequence: '3', deleted_at: null }], rowCount: 1 };
		}
		return { rows: [], rowCount: 0 };
	});
	const staleRepository = createPostgresRunRepository({ pool: stale.pool, tenantContext: TENANT });
	await assert.rejects(
		staleRepository.delete(RUN_ID, { expectedVersion: 8 }),
		error => error instanceof RunVersionConflictError && error.expectedVersion === 8
	);
	assert.equal(stale.calls.at(-1).text, 'ROLLBACK');
});

test('cleanup attempts are tenant-scoped, database-clocked, audited, and idempotent', async () => {
	const target = scriptedPool(call => {
		if (call.text.startsWith('SELECT status, attempts, completed_at')) {
			return { rows: [{
				status: 'pending', attempts: '0', completed_at: null,
				correlation_id: CORRELATION_ID,
				request_reference_id: 'cleanup/08ddf3b0-4499-4101-a20f-d87d3eebcd52',
				attestation_reference_id: null,
				policy_version: 'qase-data-lifecycle/v1'
			}], rowCount: 1 };
		}
		if (call.text === 'SELECT CURRENT_TIMESTAMP AS lifecycle_now') {
			return { rows: [{ lifecycle_now: new Date(NOW) }], rowCount: 1 };
		}
		if (call.text.startsWith('UPDATE qase_run_cleanup')) {
			return { rows: [{
				status: 'completed', attempts: '1', completed_at: new Date(NOW),
				correlation_id: CORRELATION_ID, attestation_reference_id: 'CHG-42',
				policy_version: 'qase-data-lifecycle/v1'
			}], rowCount: 1 };
		}
		return { rows: [], rowCount: 1 };
	});
	const repository = createPostgresRunRepository({
		pool: target.pool, tenantContext: TENANT,
		now: () => NOW - 365 * 24 * 60 * 60 * 1000
	});
	const result = await repository.recordCleanup(RUN_ID, {
		status: 'completed', actorType: 'worker', referenceId: 'CHG-42'
	});
	assert.deepEqual(result, {
		recorded: true, runId: RUN_ID, status: 'completed', attempts: 1, completedAt: NOW
	});
	const update = target.calls.find(call => call.text.startsWith('UPDATE qase_run_cleanup'));
	assert.match(update.text, /organization_id = \$1 AND project_id = \$2 AND run_id = \$3/);
	assert.deepEqual(update.params.slice(0, 3), [TENANT.organizationId, TENANT.projectId, RUN_ID]);
	assert.equal(update.params[4].getTime(), NOW,
		'cleanup attempts must use the PostgreSQL transaction clock');
	assert.equal(update.params[6], 'CHG-42');
	assert.match(update.text, /attestation_reference_id = CASE/);
	const event = target.calls.find(call => call.text.startsWith('INSERT INTO qase_lifecycle_events'));
	assert.equal(event.params[3], 'run.cleanup_completed');
	assert.equal(event.params[4], null,
		'cleanup pending is omitted because lifecycle audit states do not include pending');
	assert.equal(event.params[6], 'worker');
	assert.equal(event.params[8], 'CHG-42');
	assert.deepEqual(event.params[9], { attempt: 1 });
	assert.equal(target.calls.at(-1).text, 'COMMIT');

	const duplicate = scriptedPool(call => {
		if (call.text.startsWith('SELECT status, attempts, completed_at')) {
			return { rows: [{
				status: 'completed', attempts: '1', completed_at: new Date(NOW),
				correlation_id: CORRELATION_ID,
				request_reference_id: 'cleanup/08ddf3b0-4499-4101-a20f-d87d3eebcd52',
				attestation_reference_id: 'CHG-42',
				policy_version: 'qase-data-lifecycle/v1'
			}], rowCount: 1 };
		}
		return { rows: [], rowCount: 1 };
	});
	const duplicateRepository = createPostgresRunRepository({
		pool: duplicate.pool, tenantContext: TENANT
	});
	const duplicateResult = await duplicateRepository.recordCleanup(RUN_ID, {
		status: 'completed', actorType: 'system', referenceId: 'CHG-42'
	});
	assert.equal(duplicateResult.recorded, false);
	assert.equal(duplicateResult.reason, 'already_completed');
	assert.equal(duplicate.calls.some(call => call.text.startsWith('UPDATE qase_run_cleanup')), false);
	assert.equal(duplicate.calls.some(call => call.text.startsWith('INSERT INTO qase_lifecycle_events')), false);
	await assert.rejects(
		duplicateRepository.recordCleanup(RUN_ID, {
			status: 'completed', actorType: 'system', referenceId: 'CHG-99'
		}),
		error => error.code === 'QASE_CLEANUP_ATTESTATION_CONFLICT'
	);

	await assert.rejects(
		repository.recordCleanup(RUN_ID, { status: 'completed', actorType: 'worker' }),
		/requires an attestation referenceId/
	);
	await assert.rejects(
		repository.recordCleanup(RUN_ID, { status: 'failed', errorCode: 'contains secret text' }),
		/bounded machine-readable code/
	);
});

test('token usage round-trips on the run row and surfaces in list summaries', async () => {
	const usage = {
		inputTokens: 15_000,
		outputTokens: 3_500,
		totalTokens: 18_500,
		cachedInputTokens: 900,
		estimated: true,
		updatedAt: NOW
	};
	const fake = scriptedPool(call => {
		if (call.text.startsWith('INSERT INTO qa_runs')) {
			return { rows: [{ lock_version: '0', updated_at: new Date(NOW) }], rowCount: 1 };
		}
		if (call.text.startsWith('UPDATE qa_runs SET')) {
			return {
				rows: [{ lock_version: '1', updated_at: new Date(NOW), next_event_sequence: '2' }],
				rowCount: 1
			};
		}
		if (call.text.includes('FROM qa_runs')) return { rows: [{
			id: RUN_ID,
			title: 'Counted run',
			target_url: 'https://example.com/',
			status: 'done',
			pending_question: null,
			context_usage: null,
			token_usage: usage,
			report_verdict: 'blocked',
			coverage_incomplete: true,
			secret_names: [],
			created_at: new Date(NOW - 1_000),
			updated_at: new Date(NOW),
			lock_version: '2'
		}], rowCount: 1 };
		return { rows: [], rowCount: 0 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });

	// create: token_usage rides in the run INSERT alongside context_usage;
	// pausedAt, selected_tests (standard-QA test selection) and
	// security_authorization are the trailing write-once columns.
	await repository.create(session({ tokenUsage: usage }), { eventType: 'run.created', actorType: 'user' });
	const runInsert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs'));
	assert.match(runInsert.text, /token_usage/);
	// Structural integrity of the INSERT: the number of target columns must
	// equal the number of VALUES expressions, and the highest placeholder must
	// bind every param. (A fake pool never parses SQL, so an off-by-one here
	// would otherwise pass silently and break real Postgres at parse time.)
	const columnList = runInsert.text.match(/INSERT INTO qa_runs \(([\s\S]*?)\)\s*VALUES/)?.[1] ?? '';
	const columnCount = columnList.split(',').length;
	// Expressions include literals (NULL, 0), so the real invariant is:
	// (placeholders bound = params.length) and (columns = placeholders + literals).
	const placeholders = [...runInsert.text.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
	const maxPlaceholder = Math.max(...placeholders);
	const literalCount = columnCount - placeholders.length;
	assert.equal(
		new Set(placeholders).size,
		runInsert.params.length,
		`distinct placeholders (${new Set(placeholders).size}) must equal params length (${runInsert.params.length})`
	);
	assert.equal(
		maxPlaceholder,
		runInsert.params.length,
		`highest placeholder $${maxPlaceholder} must equal params length (${runInsert.params.length})`
	);
	assert.ok(
		literalCount === 2,
		`expected exactly 2 literal VALUES expressions (NULL, 0), found ${literalCount} — column/expr imbalance?`
	);
	// Param tail after cohort, mapped BY COLUMN NAME (parsed from the INSERT
	// itself) so trailing columns — retried_from_run_id was added after
	// matrix_run_id and shifted every position — can never break this again.
	const namedParams = new Map();
	for (const column of columnList.split(',').map(name => name.trim())) {
		namedParams.set(column, null);
	}
	const tailColumns = (runInsert.text.match(/VALUES \(([\s\S]*?)\)\s*RETURNING/) ?? [])[1]?.split(',') ?? [];
	// Column list and VALUES expressions correspond 1:1 (literals included).
	for (let i = 0; i < tailColumns.length; i++) {
		const expr = tailColumns[i].trim();
		const column = [...namedParams.keys()][i];
		if (expr.startsWith('$')) namedParams.set(column, runInsert.params[Number(expr.slice(1)) - 1]);
	}
	assert.equal(namedParams.get('matrix_run_id'), null, 'matrix_run_id param');
	assert.equal(namedParams.get('retried_from_run_id'), null, 'retried_from_run_id param');
	assert.equal(namedParams.get('runtime_facts'), null, 'runtime_facts param');
	assert.equal(namedParams.get('execution_provider_actual'), null, 'execution_provider_actual param');
	assert.equal(namedParams.get('execution_level_actual'), null, 'execution_level_actual param');
	assert.equal(namedParams.get('queued_at'), null, 'queued_at param');
	assert.equal(namedParams.get('paused_at'), null, 'paused_at param');
	// Phase 09 (#24366): edge_dyn_selection rides the run INSERT (jsonb).
	assert.equal(namedParams.get('edge_dyn_selection'), null, 'edge_dyn_selection param');
	assert.equal(
		namedParams.get('updated_at')?.getTime(),
		new Date(NOW).getTime(),
		'updated_at param'
	);

	// save: token_usage is updated on the run row (append-only usage rows stay untouched).
	const saveStart = fake.calls.length;
	await repository.save(session({ tokenUsage: usage }), {
		expectedVersion: 0, eventType: 'usage', payload: { usage }
	});
	const update = fake.calls.slice(saveStart).find(call => call.text.startsWith('UPDATE qa_runs SET'));
	assert.match(update.text, /token_usage/);
	const usageEvent = fake.calls.slice(saveStart).find(call => call.text.startsWith('INSERT INTO qa_run_events')
		&& call.params[4] === 'usage');
	assert.ok(usageEvent, 'usage event is durable');
	for (const table of CHILD_TABLE_NAMES) {
		assert.equal(fake.calls.slice(saveStart).some(call => call.text.startsWith(`DELETE FROM ${table}`)), false);
		assert.equal(fake.calls.slice(saveStart).some(call => call.text.startsWith(`INSERT INTO ${table}`)), false);
	}

	// hydrate: the jsonb column lands back on the session aggregate.
	const [record] = await repository.loadAll();
	assert.deepEqual(record.session.tokenUsage, usage);

	// list: totals ride the summary payload.
	const summaries = await repository.list();
	assert.deepEqual(summaries[0].tokenUsage, usage);
	assert.equal(summaries[0].reportVerdict, 'blocked');
	assert.equal(summaries[0].coverageIncomplete, true);
	const verdictQuery = fake.calls.find(call => call.text.includes('FROM qa_runs') && call.text.includes('AS report_verdict'));
	assert.ok(verdictQuery, 'list SELECT carries the current report verdict for blocked-run presentation');

	// list: plan progress rides the summary payload, derived from the child table.
	const listCall = fake.calls.find(call => call.text.includes('FROM qa_runs') && call.text.includes('todo_total'));
	assert.ok(listCall, 'list SELECT derives todo counts from qa_plan_items');
	assert.match(listCall.text, /qa_plan_items .*AND status = 'completed'/);

	// Old rows without token usage hydrate to undefined — never a zero.
	const legacy = scriptedPool(call => {
		if (call.text.includes('FROM qa_runs')) return { rows: [{
			id: RUN_ID,
			title: 'Legacy run',
			target_url: null,
			status: 'idle',
			pending_question: null,
			context_usage: { used: 5 },
			token_usage: null,
			secret_names: [],
			created_at: new Date(NOW - 1_000),
			updated_at: new Date(NOW),
			lock_version: '1'
		}], rowCount: 1 };
		return { rows: [], rowCount: 0 };
	});
	const legacyRepository = createPostgresRunRepository({ pool: legacy.pool, tenantContext: TENANT, now: () => NOW });
	const [legacyRecord] = await legacyRepository.loadAll();
	assert.equal(legacyRecord.session.tokenUsage, undefined);
});

// Phase 09 completion (#24914): edge_dyn_run_options round-trips through the
// Postgres run row — INSERT binds the jsonb object, UPDATE keeps positional
// parity, and loadAll hydrates it back onto the session aggregate. NULL
// (legacy runs, engine defaults) stays undefined, never a fabricated object.
test('edge_dyn_run_options round-trips on the run row (Phase 09 #24914)', async () => {
	const options = {
		monitoringDurationMs: 15_000,
		animationTimeoutMs: 5_000,
		renderThresholdMs: 2_000,
		viewportWidth: 1280,
		viewportHeight: 800
	};
	const fake = scriptedPool(call => {
		if (call.text.startsWith('INSERT INTO qa_runs')) return { rows: [{ lock_version: 0, updated_at: NOW }] };
		if (call.text.startsWith('UPDATE qa_runs')) return { rows: [{ lock_version: 1, updated_at: NOW, next_event_sequence: 3 }] };
		if (call.text.includes('FROM qa_runs')) return { rows: [{
			id: RUN_ID,
			title: 'Edge dynamic run',
			target_url: 'https://example.com/',
			status: 'done',
			pending_question: null,
			context_usage: { used: 5 },
			secret_names: [],
			edge_dyn_run_options: { ...options },
			created_at: new Date(NOW - 1_000),
			updated_at: new Date(NOW),
			lock_version: '1'
		}], rowCount: 1 };
		return { rows: [], rowCount: 0 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });

	// create: the INSERT column list carries the new column and binds the
	// clamped options object as jsonb.
	await repository.create(session({ edgeDynRunOptions: { ...options } }), { eventType: 'run.created', actorType: 'user' });
	const runInsert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs'));
	assert.match(runInsert.text, /edge_dyn_run_options/);
	const columnList = (runInsert.text.match(/INSERT INTO qa_runs \(([\s\S]*?)\)\s*VALUES/) ?? [])[1] ?? '';
	const columns = columnList.split(',').map(name => name.trim());
	const valuesList = (runInsert.text.match(/VALUES \(([\s\S]*?)\)\s*RETURNING/) ?? [])[1]?.split(',') ?? [];
	const optionsIndex = columns.indexOf('edge_dyn_run_options');
	assert.ok(optionsIndex >= 0, 'edge_dyn_run_options present in INSERT columns');
	const optionsExpr = valuesList[optionsIndex]?.trim();
	assert.match(optionsExpr, /^\$\d+$/, 'options column is bound (not a literal)');
	assert.deepEqual(JSON.parse(runInsert.params[Number(optionsExpr.slice(1)) - 1]), options, 'INSERT binds the options jsonb');

	// save: the UPDATE tail keeps bind parity with the new $46 slot.
	await repository.save(session({ edgeDynRunOptions: { ...options } }), { expectedVersion: 0, eventType: 'run.updated', payload: {} });
	const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs'));
	assert.match(update.text, /edge_dyn_run_options = \$46/);
	const placeholders = [...update.text.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
	assert.equal(Math.max(...placeholders), update.params.length, 'highest placeholder equals params length (no phantom tail)');
	assert.deepEqual(JSON.parse(update.params[45]), options, 'UPDATE binds the options at $46');

	// hydrate: the jsonb column lands back on the session aggregate.
	const [record] = await repository.loadAll();
	assert.deepEqual(record.session.edgeDynRunOptions, options);

	// legacy: NULL hydrates to undefined — never a zero-filled object.
	const legacy = scriptedPool(call => {
		if (call.text.includes('FROM qa_runs')) return { rows: [{
			id: RUN_ID, title: 'Legacy run', target_url: null, status: 'idle',
			pending_question: null, context_usage: { used: 5 }, secret_names: [],
			edge_dyn_run_options: null,
			created_at: new Date(NOW - 1_000), updated_at: new Date(NOW), lock_version: '1'
		}], rowCount: 1 };
		return { rows: [], rowCount: 0 };
	});
	const legacyRepository = createPostgresRunRepository({ pool: legacy.pool, tenantContext: TENANT, now: () => NOW });
	const [legacyRecord] = await legacyRepository.loadAll();
	assert.equal(legacyRecord.session.edgeDynRunOptions, undefined, 'NULL column hydrates to undefined');
});

test('loadAll hydrates the exact current aggregate shape and keeps version separate', async () => {	const fake = scriptedPool(call => {
		if (call.text.includes('FROM qa_runs')) return { rows: [{
			id: RUN_ID,
			title: 'Hydrated run',
			target_url: 'https://example.com/',
			status: 'done',
			pending_question: null,
			context_usage: { used: 5 },
			secret_names: ['QA_USER'],
			created_at: new Date(NOW - 1_000),
			updated_at: new Date(NOW),
			lock_version: '8'
		}], rowCount: 1 };
		if (call.text.includes('FROM qa_messages')) return { rows: [{
			run_id: RUN_ID, id: MESSAGE_ID, role: 'agent', kind: 'final', content: 'Finished.', created_at: new Date(NOW - 800)
		}] };
		if (call.text.includes('FROM qa_activities')) return { rows: [{
			run_id: RUN_ID, id: 'tool-1', type: 'tool', label: 'Opened', status: 'done', created_at: new Date(NOW - 700)
		}] };
		if (call.text.includes('FROM qa_plan_items')) return { rows: [{
			run_id: RUN_ID, position: 0, text: 'Open page', status: 'completed'
		}] };
		if (call.text.includes('FROM qa_findings')) return { rows: [{
			run_id: RUN_ID, id: FINDING_ID, title: 'Issue', severity: 'high', category: 'forms',
			page_url: 'https://example.com/form', steps: ['Submit'], expected: 'Saved', actual: 'Failed', created_at: new Date(NOW - 600)
		}] };
		if (call.text.includes('FROM qa_reports')) return { rows: [{
			run_id: RUN_ID, verdict: 'fail', summary: 'Issue found', covered: ['forms'],
			not_covered: [], recommendations: ['Fix it'], target_url: 'https://example.com/',
			finding_count: '1', severity_counts: { high: 1 }, published_at: new Date(NOW - 500)
		}] };
		return { rows: [], rowCount: 0 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT });
	const loaded = await repository.loadAll();

	assert.equal(loaded.length, 1);
	assert.equal(loaded[0].version, 8);
	assert.equal(Object.hasOwn(loaded[0].session, 'lockVersion'), false);
	assert.equal(loaded[0].session.messages[0].text, 'Finished.');
	assert.equal(loaded[0].session.activities[0].label, 'Opened');
	assert.deepEqual(loaded[0].session.todos, [{ text: 'Open page', status: 'completed' }]);
	assert.equal(loaded[0].session.findings[0].url, 'https://example.com/form');
	assert.equal(loaded[0].session.report.findings, 1);
	assert.deepEqual(loaded[0].session.secretNames, ['QA_USER']);
	for (const call of fake.calls.filter(entry => /FROM qa_(runs|messages|activities|plan_items|findings|reports)/.test(entry.text))) {
		assert.match(call.text, /organization_id = \$1 AND project_id = \$2/);
		assert.deepEqual(call.params.slice(0, 2), [TENANT.organizationId, TENANT.projectId]);
	}
	assert.equal(fake.calls.at(-1).text, 'COMMIT');
});

test('loadAll hydrates Founder Mode state without leaking SQA shape', async () => {
	const founder = founderSession().founder;
	const fake = scriptedPool(call => {
		if (call.text.includes('FROM qa_runs')) return { rows: [{
			id: RUN_ID,
			title: 'Founder — Drytis Studio',
			target_url: 'https://studio.drytis.ai/',
			status: 'idle',
			run_mode: 'founder',
			sqa_profiles: [],
			sqa_assessment: null,
			founder_assessment: founder,
			pending_question: null,
			context_usage: null,
			secret_names: [],
			created_at: new Date(NOW - 1_000),
			updated_at: new Date(NOW),
			lock_version: '4'
		}], rowCount: 1 };
		return { rows: [], rowCount: 0 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT });
	const [record] = await repository.loadAll();

	assert.equal(record.version, 4);
	assert.equal(record.session.mode, 'founder');
	assert.deepEqual(record.session.founder, founder);
	assert.equal(record.session.sqa, undefined);
});

test('get and list read PostgreSQL authoritatively without crossing tenant scope', async () => {
	const row = {
		id: RUN_ID,
		title: 'Other tenant run',
		target_url: 'https://other.example/',
		status: 'idle',
		pending_question: null,
		context_usage: null,
		token_usage: null,
		secret_names: [],
		created_at: new Date(NOW - 1_000),
		updated_at: new Date(NOW),
		lock_version: '2',
		message_count: '3',
		finding_count: '1'
	};
	const fake = scriptedPool(call => {
		if (call.text.includes('FROM qa_runs') && call.params[0] === OTHER_TENANT.organizationId) {
			return { rows: [row], rowCount: 1 };
		}
		return { rows: [], rowCount: 0 };
	});
	const tenantA = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT });
	const tenantB = createPostgresRunRepository({ pool: fake.pool, tenantContext: OTHER_TENANT });

	assert.equal(await tenantA.get(RUN_ID), undefined);
	const visible = await tenantB.get(RUN_ID);
	assert.equal(visible.version, 2);
	assert.equal(visible.session.title, 'Other tenant run');
	const summaries = await tenantB.list();
	assert.deepEqual(summaries, [{
		id: RUN_ID,
		title: 'Other tenant run',
		status: 'idle',
		mode: 'qa',
		targetUrl: 'https://other.example/',
		engine: 'chromium',
		device: 'desktop',
		deviceLandscape: false,
		createdAt: NOW - 1_000,
		updatedAt: NOW,
		startedAt: undefined,
		completedAt: undefined,
		pausedAt: undefined,
		pausedSeconds: 0,
		durationSeconds: undefined,
		queueDurationSeconds: undefined,
		setupDurationSeconds: undefined,
		executionDurationSeconds: undefined,
		reportDurationSeconds: undefined,
		findingCount: 1,
		criticalCount: 0,
		messageCount: 3,
		todoTotal: 0,
		todoCompleted: 0,
		tokenUsage: undefined,
		executionLevel: undefined,
		executionProviderActual: undefined,
		runtimeFacts: undefined
	}]);
	const scopedRunReads = fake.calls.filter(call => call.text.includes('FROM qa_runs'));
	assert.ok(scopedRunReads.every(call => /organization_id = \$1 AND project_id = \$2/.test(call.text)));
	assert.deepEqual(scopedRunReads[0].params.slice(0, 2), [TENANT.organizationId, TENANT.projectId]);
	assert.ok(scopedRunReads.some(call => call.params[0] === OTHER_TENANT.organizationId));
	assert.match(scopedRunReads.at(-1).text, /ORDER BY updated_at DESC, id ASC/);
});

test('legacy import is idempotent and writes its marker only after every aggregate event', async () => {
	const fake = scriptedPool(call => {
		if (call.text.includes('FROM qa_legacy_imports')) return { rows: [], rowCount: 0 };
		if (call.text.startsWith('SELECT id FROM qa_runs')) return { rows: [], rowCount: 0 };
		if (call.text.startsWith('INSERT INTO qa_runs')) {
			return { rows: [{ lock_version: '0', updated_at: new Date(NOW) }], rowCount: 1 };
		}
		return { rows: [], rowCount: 1 };
	});
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const result = await repository.importBatch({
		sourceHash: SOURCE_HASH,
		sourcePath: '.qase/sessions.json',
		importerVersion: '1',
		runs: [session()]
	});

	assert.deepEqual(result, { alreadyImported: false, imported: 1 });
	const eventIndex = fake.calls.findIndex(call => call.text.startsWith('INSERT INTO qa_run_events'));
	const markerIndex = fake.calls.findIndex(call => call.text.startsWith('INSERT INTO qa_legacy_imports'));
	const commitIndex = fake.calls.findIndex(call => call.text === 'COMMIT');
	assert.ok(eventIndex < markerIndex && markerIndex < commitIndex);
	assert.equal(fake.calls[eventIndex].params[4], 'legacy.run_imported');
	assert.equal(fake.calls[eventIndex].params[6], 'system');
	assert.equal(fake.calls[eventIndex].params[7], null);

	const existing = scriptedPool(call => call.text.includes('FROM qa_legacy_imports')
		? { rows: [{ run_count: '1' }], rowCount: 1 }
		: { rows: [], rowCount: 0 });
	const second = createPostgresRunRepository({ pool: existing.pool, tenantContext: TENANT });
	assert.deepEqual(await second.importBatch({
		sourceHash: SOURCE_HASH, sourcePath: '.qase/sessions.json', importerVersion: '1', runs: [session()]
	}), { alreadyImported: true, imported: 0 });
	assert.equal(existing.calls.some(call => call.text.startsWith('INSERT INTO qa_runs')), false);
});

test('close is idempotent', async () => {
	const fake = scriptedPool();
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT });
	const first = repository.close();
	const second = repository.close();
	assert.strictEqual(first, second);
	await first;
	assert.equal(fake.state.endCalls, 1);
});

test('finding_status events rewrite findings and the lifecycle columns round-trip', async () => {
	// Event-group ownership: a status transition must rewrite qa_findings (the
	// child table carrying status), not any other group.
	const fake = scriptedPool(call => call.text.startsWith('UPDATE qa_runs')
		? {
			rows: [{ lock_version: '4', updated_at: new Date(NOW), next_event_sequence: '9' }],
			rowCount: 1
		}
		: { rows: [], rowCount: 1 });
	const repository = createPostgresRunRepository({
		pool: fake.pool, tenantContext: TENANT, now: () => NOW
	});
	const tracked = session({
		findings: [{
			id: FINDING_ID,
			ts: NOW - 700,
			title: 'Broken action',
			severity: 'high',
			category: 'forms',
			url: 'https://studio.drytis.ai/form',
			steps: ['Open form', 'Submit'],
			expected: 'Saved',
			actual: 'Failed',
			status: 'in_progress',
			statusTs: NOW - 100,
			statusNote: 'assigned to platform team'
		}]
	});
	await repository.save(tracked, { expectedVersion: 3, eventType: 'finding_status' });

	assert.equal(
		fake.calls.some(call => call.text.startsWith('DELETE FROM qa_findings')),
		true,
		'finding_status must own the findings rewrite'
	);
	for (const table of CHILD_TABLE_NAMES.filter(table => table !== 'qa_findings')) {
		assert.equal(
			fake.calls.some(call => call.text.startsWith(`DELETE FROM ${table}`)),
			false,
			`finding_status must not rewrite ${table}`
		);
	}
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_findings'));
	assert.ok(insert, 'finding insert recorded');
	const paramIndex = sqlText(insert.text).split(',').map(part => part.trim()).indexOf('status');
	assert.equal(insert.params[paramIndex], 'in_progress');
	assert.equal(insert.params[paramIndex + 1], 'assigned to platform team');
	assert.equal(insert.params[paramIndex + 2], NOW - 100);

	// Hydration: a legacy row (no status columns yet) reads back as open; a
	// tracked row round-trips its lifecycle exactly.
	const hydrate = scriptedPool(call => {
		if (call.text.includes('FROM qa_runs')) return {
			rows: [{
				id: RUN_ID, title: 'Run', target_url: 'https://example.com/', status: 'idle',
				run_mode: 'qa', sqa_profiles: [], sqa_assessment: null, founder_assessment: null,
				pending_question: null, context_usage: null, token_usage: null, secret_names: [],
				next_event_sequence: '5', created_at: new Date(NOW - 1_000), updated_at: new Date(NOW),
				lock_version: '6'
			}], rowCount: 1
		};
		if (call.text.includes('FROM qa_findings')) return { rows: [
			{
				run_id: RUN_ID, id: FINDING_ID, title: 'Legacy', severity: 'medium', category: 'general',
				page_url: null, steps: [], expected: 'x', actual: 'y', created_at: new Date(NOW - 600),
				status: null, status_note: null, status_at: null
			},
			{
				run_id: RUN_ID, id: '11111111-2222-4333-8444-555555555555', title: 'Tracked', severity: 'low',
				category: 'ui', page_url: null, steps: [], expected: 'x', actual: 'y',
				created_at: new Date(NOW - 500), status: 'wont_fix', status_note: 'by design',
				status_at: String(NOW - 200)
			}
		] };
		return { rows: [], rowCount: 0 };
	});
	const hydrated = await createPostgresRunRepository({
		pool: hydrate.pool, tenantContext: TENANT
	}).loadAll();

	const [legacy, trackedRow] = hydrated[0].session.findings;
	assert.equal(legacy.status, 'open');
	assert.equal(legacy.statusNote, '');
	assert.equal(legacy.statusTs, NOW - 600, 'legacy statusTs defaults to the filing time');
	assert.equal(trackedRow.status, 'wont_fix');
	assert.equal(trackedRow.statusNote, 'by design');
	assert.equal(trackedRow.statusTs, NOW - 200);
});

// Phase 03 (#22428): the dormant Postgres DOM-inspection insert must be
// structurally valid SQL — matching column and value-expression counts
// (the pre-existing off-by-one on the id column is fixed by migration 052's
// gen_random_uuid() default) and the three new columns bound in order.
test('persistDomInspection generates balanced INSERT SQL with the selector-status columns (#22428)', async () => {
	const fake = scriptedPool(call => ({ rows: [], rowCount: 1 }));
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const element = {
		elementId: 'e1', parentElementId: null, tagName: 'button', elementType: 'button',
		attributes: { id: 'go' }, text: 'Go', cssSelector: '#go', xpathSelector: '//*[@id="go"]',
		fingerprint: 'a'.repeat(32), fingerprintConfidence: 'high',
		rect: { x: 0, y: 0, width: 10, height: 10 }, visibilityState: 'visible',
		interactionState: {}, selectorReliability: { score: 'high' },
		selectorStatuses: { css: { status: 'valid-unique' }, xpath: { status: 'valid-unique' }, combined: 'valid-unique' }
	};
	const result = await repository.persistDomInspection({ runId: RUN_ID, payload: { inspectionId: '0.run.1', pageUrl: 'https://x.test/', elements: [element] } });
	assert.equal(result.inserted, 1);
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_dom_inspections'));
	assert.ok(insert, 'insert captured');
	// Column list vs value expression count, per row tuple.
	const columnList = insert.text.match(/INSERT INTO qa_dom_inspections\s*\(([^)]+)\)/)[1].split(',').map(s => s.trim());
	const tuple = insert.text.slice(insert.text.indexOf('VALUES ') + 7, insert.text.indexOf('ON CONFLICT')).replace(/,\s*\(/, '').replace(/\)\s*,\s*$/, '').trim();
	const placeholders = (tuple.match(/\$\d+/g) ?? []).length;
	const hasUuidFn = /gen_random_uuid\(\)/.test(tuple);
	assert.equal(placeholders + (hasUuidFn ? 1 : 0), columnList.length,
		`every column has exactly one value expression (${columnList.length} columns, ${placeholders} params${hasUuidFn ? ' + gen_random_uuid()' : ''})`);
	// The new columns are present and bound in order.
	assert.ok(columnList.includes('fingerprint') && columnList.includes('fingerprint_confidence') && columnList.includes('selector_statuses'));
	const fingerprintIndex = columnList.indexOf('fingerprint');
	assert.equal(insert.params[7 + fingerprintIndex - 8], 'a'.repeat(32), 'fingerprint param bound after the 8 base params');
	// The persisted selectorStatuses jsonb validates against migration 052's
	// CHECK shape (css/xpath entries carry .status; combined is a plain string).
	const statuses = JSON.parse(insert.params[insert.params.length - 1]);
	assert.equal(statuses.css.status, 'valid-unique');
	assert.equal(statuses.combined, 'valid-unique');
	assert.match(columnList.join(','), /selector_reliability,\s*selector_statuses/);
});

test('persistDynamicEvents generates balanced INSERT SQL with the context-complete columns (#22715)', async () => {
	const fake = scriptedPool(call => ({ rows: [], rowCount: 1 }));
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const event = {
		eventId: 'de-1-0000-aaaa', sequence: 0, pageUrl: 'https://x.test/',
		testStep: 'step-1', dynamicClass: 'Expected Dynamic Change', severity: null,
		priority: null, source: 'mutation', eventStatus: 'completed',
		dynamicVersion: '1.0.0', snapshotRef: null, evidenceRef: null,
		animationId: null, animationType: null, animationState: null,
		elementFingerprint: 'li|#item||Item', observedAt: '2026-12-03T00:00:00.000Z',
		executionId: 'exec-1', testRunId: null, browserEngine: 'chromium', browserVersion: '131',
		contextKind: 'shadow', contextId: null, frameId: 'main',
		shadowHostFingerprint: 'live-list|#live-list||', triggerRef: null,
		verificationStatus: 'unverified', noiseRulesApplied: ['timer-driven'],
		details: { reason: 'UI update' }, prevState: { visible: true },
		currState: { visible: false }, reason: 'UI update: became-hidden.',
		// Phase 09 D (#22753): taxonomy + lifecycle fields.
		findingLifecycle: 'expected behavior', evidenceStages: ['completion'],
	};
	const result = await repository.persistDynamicEvents({ runId: RUN_ID, payload: { events: [event] } });
	assert.equal(result.inserted, 1);
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_dynamic_events'));
	assert.ok(insert, 'insert captured');
	const columnList = insert.text.match(/INSERT INTO qa_dynamic_events\s*\(([^)]+)\)/)[1].split(',').map(s => s.trim());
	const tuple = insert.text.slice(insert.text.indexOf('VALUES ') + 7, insert.text.indexOf('ON CONFLICT')).replace(/,\s*\(/, '').replace(/\)\s*,\s*$/, '').trim();
	const placeholders = (tuple.match(/\$\d+/g) ?? []).length;
	const hasUuidFn = /gen_random_uuid\(\)/.test(tuple);
	assert.equal(placeholders + (hasUuidFn ? 1 : 0), columnList.length,
		`every column has exactly one value expression (${columnList.length} columns, ${placeholders} params${hasUuidFn ? ' + gen_random_uuid()' : ''})`);
	// Params bound = one per numbered placeholder (tenant $1-$3 included).
	assert.equal(insert.params.length, placeholders, 'param count matches numbered placeholders');
	// The Phase 09 B columns exist and bind in order (contextKind at its index).
	for (const col of ['execution_id', 'test_run_id', 'browser_engine', 'browser_version', 'context_kind', 'context_id', 'frame_id', 'shadow_host_fingerprint', 'trigger_ref', 'verification_status', 'prev_state', 'curr_state']) {
		assert.ok(columnList.includes(col), `column ${col} present`);
	}
	// Phase 09 D columns present and bound.
	for (const col of ['finding_lifecycle', 'evidence_stages']) {
		assert.ok(columnList.includes(col), `column ${col} present`);
	}
	// Old columns keep their writers (noise_rules_applied, details).
	assert.ok(columnList.includes('noise_rules_applied') && columnList.includes('details'));
	// context_kind is column index 25 (0-based) in the full 38-column list; its
	// event param lands at params[24] — same column-minus-one convention as the
	// #22428 dom-inspection balance test (tenant params occupy indices 0-2).
	const contextKindIndex = columnList.indexOf('context_kind');
	assert.equal(insert.params[contextKindIndex - 1], 'shadow', 'contextKind param bound at its column position (tenant params occupy indices 0-2)');
	// Verification status default honored from the record.
	const verificationIndex = columnList.indexOf('verification_status');
	assert.equal(insert.params[verificationIndex - 1], 'unverified');
	// Phase 09 D: lifecycle + evidence stages bound at their column positions.
	const lifecycleIndex = columnList.indexOf('finding_lifecycle');
	assert.equal(insert.params[lifecycleIndex - 1], 'expected behavior', 'findingLifecycle param bound at its column position');
	const stagesIndex = columnList.indexOf('evidence_stages');
	assert.equal(insert.params[stagesIndex - 1], JSON.stringify(['completion']), 'evidenceStages param bound as jsonb string');
	// jsonb cast markers on the five jsonb columns (details, noise rules,
	// state pair, evidence stages).
	assert.equal((tuple.match(/::jsonb/g) ?? []).length, 5, 'five jsonb-cast placeholders');
});

test('persistDynamicEvents carries brand identity inside details jsonb (#24365)', async () => {	const fake = scriptedPool(call => ({ rows: [], rowCount: 1 }));
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const branded = {
		eventId: 'de-9-0000-aaaa', sequence: 0, pageUrl: 'https://x.test/',
		dynamicClass: 'Informational', source: 'spa', eventStatus: 'completed',
		browserEngine: 'chromium', browserVersion: '120.0.2',
		browserName: 'Microsoft Edge 120.0.2', browserBrand: 'edge', brandFallback: false,
		details: { reason: 'obs' },
	};
	await repository.persistDynamicEvents({ runId: RUN_ID, payload: { events: [branded] } });
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_dynamic_events'));
	const detailsIndex = insert.text.match(/INSERT INTO qa_dynamic_events\s*\(([^)]+)\)/)[1].split(',').map(s => s.trim()).indexOf('details');
	const details = JSON.parse(insert.params[detailsIndex - 1]);
	assert.equal(details.browserName, 'Microsoft Edge 120.0.2');
	assert.equal(details.browserBrand, 'edge');
	assert.equal(details.brandFallback, false);
	assert.equal(details.reason, 'obs', 'original details preserved alongside brand facts');

	// Plain engine run (no brand fields) → details untouched.
	const plain = {
		eventId: 'de-9-0001-bbbb', sequence: 1, pageUrl: 'https://x.test/',
		dynamicClass: 'Informational', source: 'spa', eventStatus: 'completed',
		browserEngine: 'chromium', details: { reason: 'obs' },
	};
	await repository.persistDynamicEvents({ runId: RUN_ID, payload: { events: [plain] } });
	const insert2 = fake.calls.filter(call => call.text.startsWith('INSERT INTO qa_dynamic_events')).pop();
	const details2 = JSON.parse(insert2.params[detailsIndex - 1]);
	assert.equal(details2.reason, 'obs');
	assert.equal(details2.browserName, undefined, 'no brand keys invented on plain runs');
});

// #25073 Phase 1: the unified interaction-run insert must be structurally
// valid SQL — matching column and value-expression counts on BOTH tables
// (run row + step rows), with the jsonb columns bound in order, following
// the #22428/#22715 balance-test convention.
test('persistInteractionRun generates balanced INSERT SQL for runs and steps (#25073)', async () => {
	const fake = scriptedPool(call => ({ rows: [], rowCount: 1 }));
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	const step = {
		stepId: 's-1', stepIndex: 0, verb: 'click', locator: '#go', frame: 'main',
		status: 'Passed', input: null, expected: 'form reacts', timings: { durationMs: 12 },
		evidence: { dispatched: true }, evidenceReferences: [{ artifactId: 'art-1', kind: 'screenshot' }],
		authorizedDestructive: false, domDiff: null, failureClassification: null, reason: null
	};
	const result = await repository.persistInteractionRun({
		runId: RUN_ID,
		payload: {
			interactionRunId: 'interaction-chromium-r1-1', executionId: 'exec-1', engine: 'chromium',
			pageUrl: 'https://x.test/', mode: 'qa', status: 'completed',
			summary: { stepsTotal: 1, stepsExecuted: 1, passed: 1, failed: 0, error: 0, refused: 0, skipped: 0 },
			restrictions: ['no external navigation'], notes: ['All steps executed.'],
			steps: [step]
		}
	});
	assert.deepEqual(result, { interactionRunId: 'interaction-chromium-r1-1', insertedRuns: 1, insertedSteps: 1 });

	const runInsert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_interaction_runs'));
	assert.ok(runInsert, 'run insert captured');
	const runColumns = runInsert.text.match(/INSERT INTO qa_interaction_runs\s*\(([^)]+)\)/)[1].split(',').map(s => s.trim());
	const runPlaceholders = (runInsert.text.match(/\$\d+/g) ?? []).length;
	assert.equal(runPlaceholders, runColumns.length, `run row: one placeholder per column (${runColumns.length})`);
	assert.equal(runInsert.params.length, runColumns.length, 'run row param count matches');
	// jsonb casts on the four jsonb columns.
	assert.equal((runInsert.text.match(/::jsonb/g) ?? []).length, 4, 'four jsonb-cast placeholders (summary/restrictions/notes/payload)');
	const summaryIndex = runColumns.indexOf('summary');
	assert.equal(JSON.parse(runInsert.params[summaryIndex]).passed, 1, 'summary jsonb bound at its column position');
	const restrictionsIndex = runColumns.indexOf('restrictions');
	assert.equal(JSON.parse(runInsert.params[restrictionsIndex])[0], 'no external navigation');

	const stepInsert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_interaction_steps'));
	assert.ok(stepInsert, 'step insert captured');
	const stepColumns = stepInsert.text.match(/INSERT INTO qa_interaction_steps\s*\(([^)]+)\)/)[1].split(',').map(s => s.trim());
	const tuple = stepInsert.text.slice(stepInsert.text.indexOf('VALUES ') + 7, stepInsert.text.indexOf('ON CONFLICT')).replace(/,\s*\(/, '').replace(/\)\s*,\s*$/, '').trim();
	const stepPlaceholders = (tuple.match(/\$\d+/g) ?? []).length;
	const hasUuidFn = /gen_random_uuid\(\)/.test(tuple);
	assert.equal(stepPlaceholders + (hasUuidFn ? 1 : 0), stepColumns.length,
		`step tuple: every column has exactly one value expression (${stepColumns.length} columns, ${stepPlaceholders} params${hasUuidFn ? ' + gen_random_uuid()' : ''})`);
	// 4 base params (org/project/run/interaction_run_id) + one per step-specific
	// placeholder; the tuple's $1-$4 ARE the base params, so the count matches 1:1.
	assert.equal(stepInsert.params.length, stepPlaceholders, 'step param count matches numbered placeholders');
	const baseParams = 4;
	const verbIndex = stepColumns.indexOf('verb');
	assert.equal(stepInsert.params[baseParams + (verbIndex - 5)], 'click', 'verb bound at its tuple position');
	const statusIndex = stepColumns.indexOf('step_status');
	assert.equal(stepInsert.params[baseParams + (statusIndex - 5)], 'Passed', 'status bound at its tuple position');
	const evidenceIndex = stepColumns.indexOf('evidence');
	const evidence = JSON.parse(stepInsert.params[baseParams + (evidenceIndex - 5)]);
	assert.equal(evidence.evidence.dispatched, true);
	assert.equal(evidence.evidenceReferences[0].artifactId, 'art-1');
	assert.equal((tuple.match(/::jsonb/g) ?? []).length, 3, 'three jsonb-cast placeholders (locator/timings/evidence)');

	// Idempotent skip when the payload carries no interactionRunId.
	const skipped = await repository.persistInteractionRun({ runId: RUN_ID, payload: { steps: [] } });
	assert.deepEqual(skipped, { interactionRunId: null, inserted: 0, skipped: true, reason: 'no interactionRunId' });
});
