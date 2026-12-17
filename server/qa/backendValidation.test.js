/**
 * UCB-08 (#24467) — backend & database validation unit tests.
 * Gate logic, hard-refusal of production, read-only query allowlist,
 * FK-pair parsing, candidate shape, normalizer, capability coverage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeBackendDb, isReadOnlyQuery, parseFkPairs, backendValidationWanted } from './backendValidation.js';
import { BACKEND_DB_SUBCATEGORY_IDS, normalizeBackendDbSelection } from '../../public/backendScope.js';
import { resolveBackendDbScope } from './backendScope.js';
import { CAPABILITIES, capabilityCoverage } from './capabilities.js';

test('backendValidationWanted: env gate AND scope selection', () => {
	const session = { scopeSelection: ['backend-db'] };
	assert.equal(backendValidationWanted({ session, env: { QASE_BACKEND_VALIDATION: 'true' } }), true);
	assert.equal(backendValidationWanted({ session, env: {} }), false, 'default off');
	assert.equal(backendValidationWanted({ session: { scopeSelection: ['forms'] }, env: { QASE_BACKEND_VALIDATION: 'true' } }), false);
	assert.equal(backendValidationWanted({ session: {}, env: { QASE_BACKEND_VALIDATION: 'true' } }), false);
});

test('authorizeBackendDb: production is hard-refused', () => {
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'prod' }).ok, false);
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'production' }).ok, false);
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'live' }).ok, false);
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'PROD' }).ok, false);
});

test('authorizeBackendDb: unset or unknown env tags are refused', () => {
	const unset = authorizeBackendDb({});
	assert.equal(unset.ok, false);
	assert.match(unset.reason, /not set/i);
	const unknown = authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'dev' });
	assert.equal(unknown.ok, false);
	assert.match(unknown.reason, /not an authorized environment/i);
});

test('authorizeBackendDb: test and staging pass, read-only enforced', () => {
	assert.deepEqual(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'test', QASE_BACKEND_DB_CLIENT: 'mysql' }), { ok: true, client: 'mysql', envTag: 'test' });
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'staging' }).client, 'mysql');
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'test', QASE_BACKEND_DB_READ_ONLY: 'false' }).ok, false, 'read-only cannot be disabled');
	assert.equal(authorizeBackendDb({ QASE_BACKEND_DB_ENV: 'test', QASE_BACKEND_DB_CLIENT: 'sqlite' }).ok, false, 'unknown client refused');
});

test('isReadOnlyQuery: allowlist accepts reads and refuses writes', () => {
	assert.equal(isReadOnlyQuery('SELECT 1'), true);
	assert.equal(isReadOnlyQuery('  show tables; '), true);
	assert.equal(isReadOnlyQuery('DESCRIBE users'), true);
	assert.equal(isReadOnlyQuery('EXPLAIN SELECT 1'), true);
	assert.equal(isReadOnlyQuery('DELETE FROM users'), false);
	assert.equal(isReadOnlyQuery('DROP TABLE users'), false);
	assert.equal(isReadOnlyQuery('INSERT INTO users VALUES (1)'), false);
	assert.equal(isReadOnlyQuery('SELECT * FROM t; DROP TABLE t'), false, 'stacked write refused');
	assert.equal(isReadOnlyQuery("SELECT load_file('/etc/passwd')"), false);
	assert.equal(isReadOnlyQuery('UPDATE t SET x = 1 WHERE id = 2'), false);
});

test('parseFkPairs: whitelisted identifiers only', () => {
	assert.deepEqual(parseFkPairs('orders:order_items'), [{ parent: 'orders', child: 'order_items' }]);
	assert.deepEqual(parseFkPairs('orders:order_items, users:audit_log'), [
		{ parent: 'orders', child: 'order_items' },
		{ parent: 'users', child: 'audit_log' }
	]);
	assert.deepEqual(parseFkPairs('a b:c'), [], 'spaces refuse the pair');
	assert.deepEqual(parseFkPairs('users;drop:x'), [], 'injection refused');
	assert.deepEqual(parseFkPairs(''), []);
	assert.deepEqual(parseFkPairs(undefined), []);
});

test('scope normalizer: 4 known subcategories, all-4 = full scan', () => {
	assert.deepEqual(BACKEND_DB_SUBCATEGORY_IDS, ['connectivity', 'schema', 'integrity', 'persistence']);
	assert.deepEqual(normalizeBackendDbSelection(['connectivity', 'junk', 'connectivity']), ['connectivity']);
	assert.equal(normalizeBackendDbSelection(['connectivity', 'schema', 'integrity', 'persistence']), undefined);
	assert.equal(normalizeBackendDbSelection(undefined), undefined);
	const scope = resolveBackendDbScope(['connectivity', 'schema']);
	assert.equal(scope.mode, 'selected');
	assert.equal(scope.subcategoryIds.length, 2);
	assert.equal(resolveBackendDbScope(undefined).mode, 'full-scan');
});

test('capability registry: 3 backend rows in the backend group', () => {
	const rows = CAPABILITIES.filter(row => row.group === 'backend');
	assert.equal(rows.length, 3);
	assert.deepEqual(rows.map(row => row.id).sort(), ['backend_connectivity', 'backend_integrity', 'backend_schema'].sort());
	for (const row of rows) assert.deepEqual(row.units, ['backend'], 'backend unit drives coverage');
});

test('capability coverage: backend rows are honest when the cycle did not run', () => {
	const graph = { pages: [{}] };
	const diagnostics = { status: 'Completed', events: [] };
	const rows = capabilityCoverage({ graph, diagnostics, units: new Map(), findings: [], dismissed: [], signedIn: false, viewportsTested: [] });
	const backendRows = rows.filter(row => row.group === 'backend');
	for (const row of backendRows) {
		assert.ok(['not_executed', 'unsupported', 'not_applicable'].includes(row.state), `gate-off rows never claim passed: ${row.id} → ${row.state}`);
	}
});

test('capability coverage: backend unit executed flips the rows to passed', () => {
	const graph = { pages: [{}] };
	const diagnostics = { status: 'Completed', events: [] };
	const units = new Map([['backend', { executed: 1, errored: 0, notExecuted: 0, reasons: [] }]]);
	const rows = capabilityCoverage({ graph, diagnostics, units, findings: [], dismissed: [], signedIn: false, viewportsTested: [] });
	const backendRows = rows.filter(row => row.group === 'backend');
	assert.equal(backendRows.length, 3);
	for (const row of backendRows) assert.equal(row.state, 'passed', `executed unit → passed: ${row.id}`);
});

test('capability coverage: backend detector findings fail the matching row', () => {
	const graph = { pages: [{}] };
	const diagnostics = { status: 'Completed', events: [] };
	const units = new Map([['backend', { executed: 1, errored: 0, notExecuted: 0, reasons: [] }]]);
	const findings = [{ id: 'f1', detector: 'backend.db_connectivity_failed', severity: 'high' }];
	const rows = capabilityCoverage({ graph, diagnostics, units, findings, dismissed: [], signedIn: false, viewportsTested: [] });
	const connectivity = rows.find(row => row.id === 'backend_connectivity');
	assert.equal(connectivity.state, 'failed');
	assert.equal(connectivity.findings, 1);
});
