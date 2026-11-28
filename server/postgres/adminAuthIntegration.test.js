import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';

/**
 * Real-database integration coverage for the admin identity store
 * (QASE 2.1 admin control plane, Phase 3).
 *
 * Gated on QASE_TEST_DATABASE_URL exactly like the existing postgres
 * integration suite: skipped entirely when unset. The test role must be
 * non-superuser without BYPASSRLS (asserted below, same as the main suite).
 *
 * Applies migrations 001..052 into a unique throwaway schema, then exercises
 * the full admin identity lifecycle through the Postgres store:
 * provision → login (provisional token) → MFA enroll/activate → verifyMfa
 * (session) → authenticate → logout → revoked session fails closed; plus
 * wrong-password lockout counting and noteLoginFailure persistence against
 * the REAL 047 + 052 column set.
 */

const { Pool } = pg;
const DATABASE_URL = String(process.env.QASE_TEST_DATABASE_URL ?? '').trim();
const runIntegration = Boolean(DATABASE_URL);

function uniqueSchema() {
	const suffix = Math.random().toString(36).slice(2, 10);
	return `admin_auth_it_${suffix}`;
}

async function withSchema(work) {
	const schema = uniqueSchema();
	const administrationPool = new Pool({
		connectionString: DATABASE_URL,
		max: 1,
		application_name: 'qase-admin-auth-integration-admin'
	});
	const options = `-c search_path=${schema},public`;
	let workPool;
	try {
		await administrationPool.query(`CREATE SCHEMA ${schema}`);
		const { runPostgresMigrations } = await import('./migrations.js');
		workPool = new Pool({
			connectionString: DATABASE_URL,
			max: 1,
			options,
			application_name: 'qase-admin-auth-integration'
		});
		await runPostgresMigrations(workPool);
		return await work(workPool, schema);
	} finally {
		if (workPool) await workPool.end().catch(() => undefined);
		await administrationPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
		await administrationPool.end().catch(() => undefined);
	}
}

test(
	'admin identity store round-trips against the real 047+052 schema',
	{ skip: !runIntegration },
	async t => {
		// Guard: the connection must not be a superuser (mirrors the main suite).
		const guardPool = new Pool({ connectionString: DATABASE_URL, max: 1 });
		const role = await guardPool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
		await guardPool.end();
		assert.equal(role.rows[0]?.rolsuper, false, 'QASE_TEST_DATABASE_URL must not use a superuser role');
		assert.equal(role.rows[0]?.rolbypassrls, false, 'QASE_TEST_DATABASE_URL role must not have BYPASSRLS');

		await withSchema(async pool => {
			const { createPostgresAdminAuthStore } = await import('../admin/adminAuthPostgres.js');
			const { createAdminAuthService } = await import('../admin/adminAuth.js');
			const store = createPostgresAdminAuthStore({ pool });

			// 1. provision against the real column set (047 + 052 parity columns).
			const admin = await store.provision({
				email: 'integration@example.com',
				password: 'integration-password-123',
				displayName: 'Integration Admin',
				role: 'super_admin'
			});
			assert.equal(admin.email, 'integration@example.com');
			assert.equal(admin.displayName, 'Integration Admin');
			assert.equal(admin.mfaEnrolled, false);

			// 2. login issues a provisional token; unknown accounts 401.
			await assert.rejects(
				() => store.login({ email: 'ghost@example.com', password: 'nope-nope-nope' }),
				error => error.code === 'invalid_credentials' && error.status === 401
			);
			const loginResult = await store.login({
				email: 'integration@example.com',
				password: 'integration-password-123'
			});
			assert.equal(loginResult.requiresMfa, true);
			assert.ok(loginResult.provisionalToken);

			// 3. wrong password increments the counter via noteLoginFailure,
			//    persisted through the real login_attempts column.
			await assert.rejects(
				() => store.login({ email: 'integration@example.com', password: 'wrong-password-123' }),
				error => error.code === 'invalid_credentials'
			);
			await store.noteLoginFailure('integration@example.com');
			const counter = await pool.query(
				'SELECT login_attempts FROM qase_admins WHERE email = $1',
				['integration@example.com']
			);
			assert.equal(counter.rows[0].login_attempts, 1);

			// 4. MFA enroll + activate with a real TOTP secret.
			const enrolled = await store.enrollMfa(loginResult.admin.id);
			assert.ok(enrolled.secret);
			assert.match(enrolled.otpauthUri, /^otpauth:\/\//);
			const { totpAt } = await import('../admin/mfa.js');
			const code = String(totpAt(enrolled.secret, Math.floor(Date.now() / 1000))).padStart(6, '0');
			const activated = await store.activateMfa(loginResult.admin.id, code);
			assert.equal(activated.recoveryCodes.length, 10);

			// 5. verifyMfa consumes the provisional token and issues a session.
			const session = await store.verifyMfa({
				provisionalToken: loginResult.provisionalToken,
				code: String(totpAt(enrolled.secret, Math.floor(Date.now() / 1000))).padStart(6, '0')
			});
			assert.ok(session.token);
			assert.ok(session.csrf);

			// 6. authenticate resolves the session; raw token never stored.
			const resolved = await store.authenticate(session.token);
			assert.equal(resolved.admin.email, 'integration@example.com');
			const stored = await pool.query('SELECT token_hash FROM qase_admin_sessions');
			assert.ok(stored.rows.every(row => !row.token_hash.includes(session.token)));

			// 7. logout revokes; the same token then fails closed.
			await store.logout(session.token);
			assert.equal(await store.authenticate(session.token), undefined);

			// 8. parity with the local backend's public shape.
			const local = createAdminAuthService({ file: `/tmp/admin-auth-parity-${Date.now()}.json` });
			const localAdmin = await local.provision({
				email: 'parity@example.com',
				password: 'parity-password-123'
			});
			assert.deepEqual(
				Object.keys(localAdmin).sort(),
				Object.keys(admin).sort()
			);
		});
	}
);
