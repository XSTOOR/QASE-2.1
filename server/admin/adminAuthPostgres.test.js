import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPostgresAdminAuthStore } from './adminAuthPostgres.js';

/**
 * Parity tests for the Postgres admin identity store against an in-memory
 * SQL-free fake pool. These verify the interface contract and transaction
 * discipline of the store; real-SQL behavior is covered by the gated
 * integration tests (QASE_TEST_DATABASE_URL) per the repo convention.
 *
 * The fake pool records queries and returns canned rows per test, letting us
 * assert: BEGIN/COMMIT/ROLLBACK sequencing, token-hash-only persistence (the
 * raw token never reaches SQL), suspended admins fail closed, revoked
 * sessions never authenticate, and provisional tokens are single-use.
 */

class FakeClient {
	constructor(script = []) {
		this.script = script;
		this.calls = [];
		this.released = false;
	}

	async query(text, values) {
		this.calls.push({ text, values });
		if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };
		const next = this.script.shift();
		if (next?.error) throw next.error;
		return { rows: next?.rows ?? [], rowCount: next?.rowCount ?? (next?.rows?.length ?? 0) };
	}

	async release() { this.released = true; }

	matched(text) {
		return this.calls.filter(call => call.text.includes(text));
	}
}

class FakePool {
	constructor(script = []) {
		this.client = new FakeClient(script);
		this.queries = [];
	}

	async connect() { return this.client; }

	async query(text, values) {
		this.queries.push({ text, values });
		if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };
		const next = this.client.script.shift();
		if (next?.error) throw next.error;
		return { rows: next?.rows ?? [], rowCount: next?.rowCount ?? (next?.rows?.length ?? 0) };
	}
}

function adminRow(overrides = {}) {
	return {
		id: '8f2f5d16-3f90-4d0e-9a0c-2b7f5a3e6c11',
		email: 'admin@example.com',
		display_name: 'Admin',
		password_hash: null, // replaced by tests
		role: 'super_admin',
		status: 'active',
		mfa_totp_secret: null,
		mfa_enrolled: null,
		mfa_attempts: 0,
		mfa_attempts_at: 0,
		mfa_recovery_codes: [],
		login_attempts: 0,
		locked_until: null,
		last_login_at: null,
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z',
		...overrides
	};
}

test('authenticate returns undefined for revoked sessions and suspended admins', async () => {
	const row = adminRow();
	const revokedPool = new FakePool([
		{ rows: [sessionRow('revoked', { revoked_at: '2026-01-02T00:00:00Z' })] }
	]);
	const revokedStore = createPostgresAdminAuthStore({ pool: revokedPool });
	assert.equal(await revokedStore.authenticate('x'.repeat(40) + 'revoked'), undefined);

	const suspendedPool = new FakePool([
		{ rows: [sessionRow('sus', { status: 'suspended' })] }
	]);
	const suspendedStore = createPostgresAdminAuthStore({ pool: suspendedPool });
	assert.equal(await suspendedStore.authenticate('x'.repeat(40) + 'sus'), undefined);

	const expiredPool = new FakePool([
		{ rows: [sessionRow('exp', { expires_at: '2000-01-01T00:00:00Z' })] }
	]);
	const expiredStore = createPostgresAdminAuthStore({ pool: expiredPool });
	assert.equal(await expiredStore.authenticate('x'.repeat(40) + 'exp'), undefined);

	function sessionRow(tag, overrides = {}) {
		const base = {
			session_id: `${tag}-session`,
			token_hash: 'unused',
			expires_at: '2027-01-01T00:00:00Z',
			revoked_at: null,
			admin_id: row.id,
			email: row.email,
			role: row.role,
			status: row.status,
			mfa_enrolled: true,
			created_at: row.created_at,
			last_login_at: null,
			display_name: 'Admin'
		};
		return { ...base, ...overrides };
	}
});

test('authenticate short tokens never touch the database', async () => {
	const pool = new FakePool([]);
	const store = createPostgresAdminAuthStore({ pool });
	assert.equal(await store.authenticate('short'), undefined);
	assert.equal(await store.authenticate(undefined), undefined);
	assert.equal(pool.queries.length, 0, 'no queries for invalid tokens');
});

test('authenticate maps a live session to the public admin shape', async () => {
	const pool = new FakePool([
		{ rows: [{
			session_id: 'sess-1',
			token_hash: 'h',
			expires_at: '2027-01-01T00:00:00Z',
			revoked_at: null,
			admin_id: 'a-1',
			email: 'admin@example.com',
			role: 'security_admin',
			status: 'active',
			mfa_enrolled: true,
			created_at: '2026-01-01T00:00:00Z',
			last_login_at: '2026-06-01T00:00:00Z',
			display_name: 'Sec'
		}] }
	]);
	const store = createPostgresAdminAuthStore({ pool });
	const result = await store.authenticate('t'.repeat(40));
	assert.equal(result.admin.email, 'admin@example.com');
	assert.equal(result.admin.role, 'security_admin');
	assert.equal(result.sessionId, 'sess-1');
	// The token itself must never appear in any SQL parameter — only its digest.
	const serialized = JSON.stringify(pool.queries);
	assert.ok(!serialized.includes('t'.repeat(40)), 'raw token must not reach SQL');
});

test('login with unknown email throws invalid_credentials (oracle parity with local)', async () => {
	const pool = new FakePool([{ rows: [] }]);
	const store = createPostgresAdminAuthStore({ pool });
	// Same contract as the local backend: 401 invalid_credentials, never a
	// distinguishable "no such admin" response.
	await assert.rejects(
		() => store.login({ email: 'ghost@example.com', password: 'whatever-long-password' }),
		error => error.code === 'invalid_credentials' && error.status === 401
	);
	// The attempt is wrapped in a transaction that rolls back (no write path
	// for an unknown account) and the client is released.
	assert.ok(pool.client.matched('BEGIN').length >= 1);
	assert.ok(pool.client.matched('ROLLBACK').length >= 1);
	assert.equal(pool.client.released, true);
});

test('provision rejects requireMfaEnrollment=false with mfa_required', async () => {
	const pool = new FakePool();
	const store = createPostgresAdminAuthStore({ pool });
	await assert.rejects(
		() => store.provision({ email: 'x@example.com', password: 'long-enough-password', requireMfaEnrollment: false }),
		error => error.code === 'mfa_required' && error.status === 400
	);
	// The guard fires before any SQL runs.
	assert.equal(pool.client.calls.length, 0);
});

test('provision inserts only a password hash, never the password', async () => {
	const inserted = { rows: [] };
	const pool = new FakePool([
		{ rows: [] }, // existence check
		{
			rows: [{
				id: 'new-1', email: 'new@example.com', display_name: 'New', role: 'super_admin',
				status: 'active', mfa_enrolled: false, created_at: '2026-01-01T00:00:00Z', last_login_at: null
			}]
		}
	]);
	const store = createPostgresAdminAuthStore({ pool });
	const admin = await store.provision({ email: 'new@example.com', password: 'long-enough-password' });
	assert.equal(admin.email, 'new@example.com');
	assert.equal(admin.mfaEnrolled, false);
	const insertCall = pool.client.calls.find(call => call.text.startsWith('INSERT INTO qase_admins'));
	assert.ok(insertCall, 'provision must insert the admin row');
	assert.match(insertCall.values[3], /^scrypt\$/);
	assert.ok(!JSON.stringify(insertCall.values).includes('long-enough-password'));
});

test('setStatus suspends and revokes all sessions in one transaction', async () => {
	const pool = new FakePool([
		{ rows: [adminRow()] },        // SELECT ... FOR UPDATE
		{ rows: [] },                  // UPDATE admins
		{ rows: [] }                   // UPDATE sessions revoke
	]);
	const store = createPostgresAdminAuthStore({ pool });
	const result = await store.setStatus('8f2f5d16-3f90-4d0e-9a0c-2b7f5a3e6c11', 'suspended');
	assert.equal(result.status, 'suspended');
	const revokeCall = pool.client.calls.find(call => call.text.includes('UPDATE qase_admin_sessions SET revoked_at'));
	assert.ok(revokeCall, 'suspension must revoke live sessions');
	assert.ok(pool.client.matched('BEGIN').length === 1);
	assert.ok(pool.client.matched('COMMIT').length === 1);
});

test('transaction failures roll back and release the client', async () => {
	const pool = new FakePool([{ error: new Error('db exploded') }]);
	const store = createPostgresAdminAuthStore({ pool });
	await assert.rejects(() => store.login({ email: 'a@example.com', password: 'whatever-password-123' }), /db exploded/);
	assert.ok(pool.client.matched('ROLLBACK').length === 1);
	assert.equal(pool.client.released, true);
});

test('logout marks only the matching session revoked', async () => {
	const pool = new FakePool([{ rowCount: 1 }]);
	const store = createPostgresAdminAuthStore({ pool });
	await store.logout('t'.repeat(40));
	const call = pool.queries[0];
	assert.match(call.text, /UPDATE qase_admin_sessions SET revoked_at/);
	assert.match(call.text, /token_hash = \$1 AND revoked_at IS NULL/);
	assert.equal(call.values[0].length, 64, 'token stored as sha256 hex digest');
	assert.ok(!call.values[0].includes('t'.repeat(40)));
});

test('check reports the postgres backend and admin count', async () => {
	const pool = new FakePool([{ rows: [{ count: 3 }] }]);
	const store = createPostgresAdminAuthStore({ pool });
	assert.deepEqual(await store.check(), { ready: true, backend: 'postgres', admins: 3 });
});

test('unknown role is rejected at provisioning before any write', async () => {
	const pool = new FakePool();
	const store = createPostgresAdminAuthStore({ pool });
	await assert.rejects(
		() => store.provision({ email: 'r@example.com', password: 'long-enough-password', role: 'root' }),
		error => error.code === 'invalid_role'
	);
	// The guard fires inside the transaction (BEGIN/SELECT-check/ROLLBACK)
	// but no INSERT ever runs and the transaction is discarded.
	assert.ok(pool.client.matched('BEGIN').length === 1);
	assert.ok(pool.client.matched('ROLLBACK').length === 1);
	assert.equal(pool.client.calls.filter(call => call.text.startsWith('INSERT')).length, 0);
});

test('noteLoginFailure persists the counter via the schema columns', async () => {
	const pool = new FakePool([
		{ rows: [adminRow({ login_attempts: 2 })] },   // SELECT FOR UPDATE
		{ rows: [] }                                   // UPDATE
	]);
	const store = createPostgresAdminAuthStore({ pool });
	await store.noteLoginFailure('admin@example.com');
	const update = pool.client.calls.find(call => call.text.startsWith('UPDATE qase_admins SET'));
	assert.ok(update, 'noteLoginFailure must persist the counter');
	// Column list must exist in migration 047 + 052 (schema reconciliation).
	for (const column of ['login_attempts', 'login_attempt_at', 'mfa_attempts', 'mfa_attempts_at',
		'recovery_attempts', 'recovery_attempts_at', 'display_name']) {
		assert.match(update.text, new RegExp(`\\b${column}\\b`), `UPDATE must write ${column}`);
	}
	// Counter increment observed in the written values (rowToAdmin read
	// login_attempts=2, noteLoginFailure increments to 3; the UPDATE binds
	// parameters in column order — index 9 is login_attempts).
	assert.equal(update.values[9], 3);
});

test('noteLoginFailure skips unknown accounts without writing', async () => {
	const pool = new FakePool([{ rows: [] }]);
	const store = createPostgresAdminAuthStore({ pool });
	await store.noteLoginFailure('ghost@example.com');
	assert.equal(pool.client.calls.filter(call => call.text.startsWith('UPDATE')).length, 0);
});

test('login throws invalid_credentials on a wrong password (API contract parity)', async () => {
	const { passwordRecord } = await import('./adminAuth.js');
	const hash = await passwordRecord('correct-horse-battery');
	const pool = new FakePool([{ rows: [adminRow({ password_hash: hash })] }]);
	const store = createPostgresAdminAuthStore({ pool });
	await assert.rejects(
		() => store.login({ email: 'admin@example.com', password: 'wrong-password-entirely' }),
		error => error.code === 'invalid_credentials' && error.status === 401
	);
});
