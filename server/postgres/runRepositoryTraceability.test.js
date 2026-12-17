import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPostgresRunRepository } from './runRepository.js';

const TENANT = Object.freeze({
	organizationId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88a01',
	organizationSlug: 'trace-org',
	organizationName: 'Trace Org',
	projectId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88a02',
	projectSlug: 'trace-project',
	projectName: 'Trace Project',
	actorUserId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88a03',
	actorEmail: 'owner@trace.test',
	actorName: 'Trace Owner',
	actorRole: 'owner'
});
const RUN_ID = 'fb13e42d-9f18-4ca1-9da4-60a3be3f0863';
const NOW = Date.parse('2026-12-12T00:00:00Z');

function sqlText(value) {
	return String(value).replace(/\s+/g, ' ').trim();
}

function scriptedPool(handler = () => ({ rows: [], rowCount: 0 })) {
	const calls = [];
	const client = {
		async query(text, params = []) {
			const call = { text: sqlText(text), params };
			calls.push(call);
			return handler(call, calls) ?? { rows: [], rowCount: 0 };
		},
		release() {}
	};
	const pool = {
		async connect() { return client; },
		async end() {}
	};
	return { pool, calls };
}

function findingSession(findings) {
	return {
		id: RUN_ID,
		title: 'trace.test',
		createdAt: NOW - 1000,
		updatedAt: NOW,
		status: 'done',
		targetUrl: 'https://trace.test/',
		messages: [],
		activities: [],
		todos: [],
		findings,
		report: null
	};
}

test('UCB-03: findings with a traceability block persist the new columns', async () => {
	const finding = {
		id: '9f1f6b81-6a95-4f92-9c33-08c5aabb0011',
		ts: NOW,
		title: 'Traceability finding',
		severity: 'high',
		category: 'layout',
		url: 'https://trace.test/page',
		steps: ['step one'],
		expected: 'expected behavior',
		actual: 'actual behavior',
		status: 'open',
		traceability: {
			testCaseId: 'TC-42',
			runId: RUN_ID,
			browser: 'chromium',
			browserVersion: '156.0.8078.47',
			os: 'Linux',
			module: 'layout',
			timestamp: NOW,
			expected: 'expected behavior',
			actual: 'actual behavior',
			error: null,
			evidenceRef: ['shot-1234'],
			logsRef: 'run/logs#finding-1',
			defectRef: 'BUG-7',
			executionStatus: 'In Progress'
		}
	};
	const fake = scriptedPool(call => (call.text.startsWith('INSERT INTO qa_runs') ? { rows: [{ lock_version: 0, updated_at: NOW }], rowCount: 1 } : { rows: [], rowCount: 0 }));
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	await repository.create(findingSession([finding]));
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_findings'));
	assert.ok(insert, 'finding insert issued');
	assert.match(insert.text, /test_case_ref, module, os, logs_ref, defect_ref, execution_status/);
	// Param positions: 16 legacy columns then the six traceability columns.
	assert.equal(insert.params[17], 'TC-42');
	assert.equal(insert.params[18], 'layout');
	assert.equal(insert.params[19], 'Linux');
	assert.equal(insert.params[20], 'run/logs#finding-1');
	assert.equal(insert.params[21], 'BUG-7');
	assert.equal(insert.params[22], 'In Progress');
});

test('UCB-03: legacy findings (no traceability) persist nulls, not guesses', async () => {
	const finding = {
		id: '9f1f6b81-6a95-4f92-9c33-08c5aabb0012',
		ts: NOW,
		title: 'Legacy finding',
		severity: 'medium',
		category: 'functional',
		url: 'https://trace.test/legacy',
		steps: [],
		expected: 'e',
		actual: 'a',
		status: 'open'
	};
	const fake = scriptedPool(call => (call.text.startsWith('INSERT INTO qa_runs') ? { rows: [{ lock_version: 0, updated_at: NOW }], rowCount: 1 } : { rows: [], rowCount: 0 }));
	const repository = createPostgresRunRepository({ pool: fake.pool, tenantContext: TENANT, now: () => NOW });
	await repository.create(findingSession([finding]));
	const insert = fake.calls.find(call => call.text.startsWith('INSERT INTO qa_findings'));
	assert.ok(insert);
	assert.equal(insert.params.length, 23);
	assert.equal(insert.params[17], null);
	assert.equal(insert.params[18], null);
	assert.equal(insert.params[19], null);
	assert.equal(insert.params[20], null);
	assert.equal(insert.params[21], null);
	assert.equal(insert.params[22], null);
});
