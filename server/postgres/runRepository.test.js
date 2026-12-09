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
    if (call.text.startsWith('UPDATE qa_runs')) { stored = call.params.at(-1); return { rows: [{ lock_version: 1, updated_at: NOW, next_event_sequence: 3 }] }; }
    if (call.text.includes('FROM qa_runs')) return { rows: [{ id: RUN_ID, run_mode: 'qa', status: 'interrupted', title: 'Hybrid', created_at: NOW, updated_at: NOW, hybrid_qa: JSON.parse(stored), created_by_user_id: TENANT.actorUserId }] };
    return { rows: [] };
  });
  const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
  const run = session({ mode: 'qa', qaExecutionMode: 'hybrid', hybrid: { version: 1, scenarios: [{ id: 'host-scenario', status: 'inconclusive' }], actions: [{ id: 'pending', status: 'uncertain' }] } });
  await repository.create(run);
  assert.match(fake.calls.find(call => call.text.startsWith('INSERT INTO qa_runs')).text, /hybrid_qa/);
  await repository.save(run, { expectedVersion: 0, eventType: 'hybrid.state', payload: { status: 'paused' } });
  const update = fake.calls.find(call => call.text.startsWith('UPDATE qa_runs'));
  assert.match(update.text, /hybrid_qa = \$39/); assert.equal(update.params.length, 39);
  const loaded = await repository.get(RUN_ID);
  assert.equal(loaded.session.qaExecutionMode, 'hybrid');
  assert.equal(loaded.session.hybrid.actions[0].status, 'uncertain');
  assert.match(fake.calls.find(call => call.text.includes('FROM qa_runs')).text, /to_jsonb\(qa_runs\)->'hybrid_qa'/);
  const legacy = scriptedPool(call => ({ rows: [{ lock_version: 0, updated_at: NOW }] }));
  await createPostgresRunRepository({ pool: legacy.pool, tenantContext: TENANT, now: () => NOW }).create(session());
  assert.doesNotMatch(legacy.calls.find(call => call.text.startsWith('INSERT INTO qa_runs')).text, /hybrid_qa/);
});
const CHILD_TABLE_NAMES = [
	'qa_messages', 'qa_activities', 'qa_plan_items', 'qa_findings', 'qa_reports'
];

test('a completed QA chat retry link survives a normalized message read', async () => {
	const childId = '057c7692-6861-4ee4-9190-223e3b8e03a5';
	let checkpoint, storedMessage;
	const fake = scriptedPool(({text, params}) => {
		if (text.startsWith('INSERT INTO qa_runs')) {
			checkpoint = JSON.parse(params.at(-1));
			return {rows:[{lock_version:0, updated_at:NOW}]};
		}
		if (text.startsWith('INSERT INTO qa_messages')) {
			storedMessage = {run_id:params[2], id:params[3], role:params[5], kind:params[6], content:params[7], created_at:params[9]};
		}
		if (text.includes('FROM qa_runs')) return {rows:[{id:RUN_ID, run_mode:'qa', status:'done', hybrid_qa:checkpoint, created_at:NOW, updated_at:NOW}]};
		if (text.includes('FROM qa_messages')) return {rows:[storedMessage]};
	});
	const repository = createPostgresRunRepository({pool:fake.pool, tenantContext:TENANT, now:() => NOW});
	const message = {id:MESSAGE_ID, ts:NOW, role:'agent', kind:'qa-step', text:'Retry for Reload', qaLinkedRunId:childId, qaScenarioId:'persistence:/'};
	await repository.create(session({mode:'qa', qaExecutionMode:'hybrid', hybrid:{version:2}, messages:[message]}));
	assert.deepEqual((await repository.get(RUN_ID)).session.messages, [message]);
});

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

test('loadAll hydrates the exact current aggregate shape and keeps version separate', async () => {
	const fake = scriptedPool(call => {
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
