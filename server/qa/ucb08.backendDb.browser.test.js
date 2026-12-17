/**
 * UCB-08 (#24467) — LIVE integration test against the real in-container
 * MariaDB (mysql/mariadbd is a platform service; root authenticates over
 * the Unix socket at /var/run/mysqld/mysqld.sock).
 *
 * Gated by QASE_RUN_DB_TESTS=1 so normal CI runs skip it (no live DB in a
 * bare checkout). The test is self-contained: it creates the scratch
 * tables through the mariadb CLI before running the validator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const DB_NAME = 'u208p3542_qase_2_1';
const SOCKET = '/var/run/mysqld/mysqld.sock';
const LIVE = process.env.QASE_RUN_DB_TESTS === '1' && existsSync(SOCKET);

test('live MariaDB: connectivity + schema + integrity counts pass; wrong DB name yields a connectivity candidate', { skip: !LIVE }, async () => {
	// Scratch fixtures (real DDL in the real test DB — the validator itself
	// stays read-only; fixtures are test setup, not the module under test).
	execFileSync('mariadb', ['-u', 'root', DB_NAME, '-e', [
		'DROP TABLE IF EXISTS ucb08t_orders, ucb08t_accounts;',
		'CREATE TABLE ucb08t_accounts (id INT PRIMARY KEY, name VARCHAR(64) NOT NULL, created_by INT NOT NULL, UNIQUE KEY uniq_name (name), FOREIGN KEY (created_by) REFERENCES ucb08t_accounts(id));',
		'CREATE TABLE ucb08t_orders (id INT PRIMARY KEY, account_id INT, total DECIMAL(10,2), FOREIGN KEY (account_id) REFERENCES ucb08t_accounts(id));',
		'INSERT INTO ucb08t_accounts VALUES (1,\'alpha\',1),(2,\'beta\',1);',
		'INSERT INTO ucb08t_orders VALUES (10,1,5.00),(11,2,7.50);'
	].join(' ')]);

	const env = {
		...process.env,
		QASE_BACKEND_VALIDATION: 'true',
		QASE_BACKEND_DB_ENV: 'test',
		QASE_BACKEND_DB_CLIENT: 'mysql',
		QASE_BACKEND_DB_SOCKET: SOCKET,
		QASE_BACKEND_DB_USER: 'root',
		QASE_BACKEND_DB_PASSWORD: '',
		QASE_BACKEND_DB_NAME: DB_NAME,
		QASE_BACKEND_DB_FK_PAIRS: 'ucb08t_accounts:ucb08t_orders'
	};
	const { runBackendValidation } = await import('./backendValidation.js');
	const session = { id: 'ucb08-live-it', targetUrl: 'https://example.test', scopeSelection: ['backend-db'] };

	const { report, candidates } = await runBackendValidation({ session, env });
	assert.equal(report.status, 'completed');
	assert.equal(candidates.length, 0);
	const byId = Object.fromEntries(report.checks.map(check => [check.id, check]));
	assert.equal(byId.connectivity.status, 'passed');
	assert.equal(byId.schema.status, 'passed');
	assert.ok(byId.schema.objectNames.includes('ucb08t_accounts'));
	assert.ok(byId.schema.objectNames.includes('ucb08t_orders'));
	assert.equal(byId.integrity.status, 'passed');
	const pair = byId.integrity.pairs.find(p => p.parent === 'ucb08t_accounts');
	assert.equal(pair.parentRows, 2);
	assert.equal(pair.childRows, 2);
	assert.equal(byId.persistence.status, 'skipped', 'no persistence contracts → honest skip');

	// Wrong database name → connectivity failure candidate (connect-time).
	const bad = await runBackendValidation({ session, env: { ...env, QASE_BACKEND_DB_NAME: 'no_such_db_xyz' } });
	assert.equal(bad.report.status, 'failed');
	assert.equal(bad.candidates.length, 1);
	assert.equal(bad.candidates[0].detector, 'backend.db_connectivity_failed');
	assert.equal(bad.candidates[0].severity, 'high');
});

test('live MariaDB: read-only allowlist rejects writes against the real connection', { skip: !LIVE }, async () => {
	const { isReadOnlyQuery } = await import('./backendValidation.js');
	assert.equal(isReadOnlyQuery('INSERT INTO ucb08t_accounts VALUES (9,\'x\',9)'), false);
	assert.equal(isReadOnlyQuery('DROP TABLE ucb08t_accounts'), false);
	assert.equal(isReadOnlyQuery("SELECT COUNT(*) AS n FROM ucb08t_accounts WHERE name='x'; DELETE FROM ucb08t_orders"), false);
	assert.equal(isReadOnlyQuery('SELECT COUNT(*) AS n FROM ucb08t_accounts'), true);
});
