import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminApi } from './adminApi.js';

/**
 * Backend selection for the admin control plane (Phase 3):
 * QASE_RUN_STORE=postgres must swap the identity store to the Postgres
 * repository and fail closed without a connection string; every other
 * value (or absence) keeps the local JSON store.
 *
 * createAdminApi creates stores in an isolated temporary working directory
 * (its own option), so these tests never touch the live .qase state.
 */

test('createAdminApi with QASE_RUN_STORE=postgres fails closed without a database URL', () => {
	assert.throws(
		() => createAdminApi({ environment: { QASE_RUN_STORE: 'postgres' } }),
		/PostgreSQL storage requires/
	);
});

test('createAdminApi with the default environment stays local', async () => {
	const api = createAdminApi({ environment: {} });
	assert.equal(typeof api.mount, 'function');
	const status = await api.adminAuth.check();
	assert.equal(status.backend, 'local');
	assert.equal(status.ready, true);
});

test('createAdminApi with QASE_RUN_STORE=local stays local', async () => {
	const api = createAdminApi({ environment: { QASE_RUN_STORE: 'local' } });
	const status = await api.adminAuth.check();
	assert.equal(status.backend, 'local');
});

test('createAdminApi with an unknown QASE_RUN_STORE keeps the local backend', async () => {
	// The admin plane is deliberately lenient: serviceFactory enforces the
	// strict local|postgres contract for the app services; the admin store
	// only switches on the exact value 'postgres' (fail-safe default).
	const api = createAdminApi({ environment: { QASE_RUN_STORE: 'redis' } });
	const status = await api.adminAuth.check();
	assert.equal(status.backend, 'local');
});
