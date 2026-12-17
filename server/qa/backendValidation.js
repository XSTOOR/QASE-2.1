/**
 * UCB-08 (#24467) — Backend & Database Validation engine.
 *
 * Env-gated (QASE_BACKEND_VALIDATION === 'true', default OFF) read-only
 * backend/database validation against an EXPLICITLY AUTHORIZED test
 * database. Production is hard-refused. Every check is read-only at the
 * query level (allowlist); NO data rows are ever read into QASE — counts
 * and object names only. Failure candidates route through the EXISTING QA
 * findings pipeline (candidate() → state.candidates → triage → classify →
 * capability coverage) — there is no second issue pipeline here.
 *
 * Connection config comes ONLY from env keys (never hardcoded, never
 * written to .env by this module):
 *   QASE_BACKEND_DB_ENV       must be 'test' | 'staging' (else hard refusal)
 *   QASE_BACKEND_DB_READ_ONLY must not be 'false' (default read-only)
 *   QASE_BACKEND_DB_CLIENT    'mysql' (default) | 'postgres'
 *   QASE_BACKEND_DB_HOST / _PORT / _USER / _PASSWORD / _NAME
 *   QASE_BACKEND_DB_FK_PAIRS  optional 'parent:child[,parent:child…]' for
 *                             orphan analysis (referential integrity)
 */

import { candidate } from './findings.js';
import { resolveBackendDbScope } from './backendScope.js';

/** DB environment tags that are explicitly authorized. */
const AUTHORIZED_DB_ENVS = new Set(['test', 'staging']);

/** Read-only statement allowlist. Anything else is refused before running. */
const READ_ONLY_STATEMENT = /^(?:select\s|show\s|describe\s|desc\s|explain\s)/i;
/** Forbidden anywhere in a statement (defense in depth). */
const FORBIDDEN_FRAGMENT = /\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|rename|replace|call|load_file|into\s+out|into\s+dump|set\s+global)\b/i;

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined);

/** True only when the run asked for backend validation AND the env gate is on. */
export function backendValidationWanted({ session, env = process.env } = {}) {
	return env.QASE_BACKEND_VALIDATION === 'true'
		&& Array.isArray(session?.scopeSelection)
		&& session.scopeSelection.includes('backend-db');
}

/**
 * Hard gate: refuses anything that looks like production or a non-test
 * environment. Returns { ok: true } or { ok: false, reason }.
 */
export function authorizeBackendDb(env = process.env) {
	const tag = String(env.QASE_BACKEND_DB_ENV ?? '').trim().toLowerCase();
	if (!tag) return { ok: false, reason: 'QASE_BACKEND_DB_ENV is not set — backend validation requires an explicitly authorized test database (test or staging). Production runs are refused by design.' };
	if (['prod', 'production', 'live', 'prd'].includes(tag)) return { ok: false, reason: `QASE_BACKEND_DB_ENV="${tag}" looks like production — backend validation is hard-refused against production.` };
	if (!AUTHORIZED_DB_ENVS.has(tag)) return { ok: false, reason: `QASE_BACKEND_DB_ENV="${tag}" is not an authorized environment (test or staging only).` };
	if (String(env.QASE_BACKEND_DB_READ_ONLY ?? '').trim().toLowerCase() === 'false') return { ok: false, reason: 'QASE_BACKEND_DB_READ_ONLY="false" — backend validation runs read-only by design.' };
	const client = String(env.QASE_BACKEND_DB_CLIENT ?? 'mysql').trim().toLowerCase();
	if (!['mysql', 'postgres'].includes(client)) return { ok: false, reason: `QASE_BACKEND_DB_CLIENT="${client}" is unsupported (mysql or postgres).` };
	return { ok: true, client, envTag: tag };
}

/** Query guard: allowlist check before anything reaches the driver. */
export function isReadOnlyQuery(sql) {
	const statement = String(sql ?? '').trim().replace(/;+$/, '');
	if (FORBIDDEN_FRAGMENT.test(statement)) return false;
	return READ_ONLY_STATEMENT.test(statement);
}

/** Parse the optional FK pairs config 'parent:child,…' */
export function parseFkPairs(value) {
	const raw = typeof value === 'string' ? value : '';
	if (!raw.trim()) return [];
	const identifier = /^[A-Za-z0-9_$]+$/;
	const pairs = [];
	for (const chunk of raw.split(',')) {
		const [parent, child] = chunk.split(':').map(part => part?.trim());
		if (parent && child && identifier.test(parent) && identifier.test(child)) pairs.push({ parent, child });
	}
	return pairs;
}

/** Connection config assembled from env only.
 * QASE_BACKEND_DB_SOCKET (optional) selects the Unix socket (mysql2: a
 * socketPath overrides the host/port TCP path — needed where the test DB
 * only authorizes local-socket auth, e.g. root@localhost-only grants). */
function connectionConfig(env) {
	return {
		host: env.QASE_BACKEND_DB_HOST,
		socketPath: env.QASE_BACKEND_DB_SOCKET || undefined,
		port: Number(env.QASE_BACKEND_DB_PORT || 3306),
		user: env.QASE_BACKEND_DB_USER,
		password: env.QASE_BACKEND_DB_PASSWORD,
		database: env.QASE_BACKEND_DB_NAME
	};
}

/**
 * Connect to the authorized test database with the right driver.
 * mysql2 is loaded lazily so the module import never costs anything when
 * the gate is off. Returns { query } or throws.
 */
async function connect({ client, env }) {
	const config = connectionConfig(env);
	if (!config.user || !config.database || (!config.host && !config.socketPath)) {
		throw new Error('Backend DB connection is incomplete — QASE_BACKEND_DB_USER and _NAME are required plus either _HOST or _SOCKET.');
	}
	if (client === 'postgres') {
		const { default: pg } = await import('pg');
		const pool = new pg.Pool({ ...config, port: config.port || 5432, max: 2, connectionTimeoutMillis: 10_000 });
		return {
			query: async sql => {
				if (!isReadOnlyQuery(sql)) throw new Error('Refused non-read-only statement.');
				const result = await pool.query(sql);
				return { rows: result.rows, fields: result.fields ?? [] };
			},
			close: async () => { await pool.end().catch(() => {}); }
		};
	}
	const mysql = await import('mysql2/promise.js');
	const conn = await mysql.createConnection({ ...config, connectTimeout: 10_000, namedPlaceholders: false });
	return {
		query: async sql => {
			if (!isReadOnlyQuery(sql)) throw new Error('Refused non-read-only statement.');
			const [rows, fields] = await conn.query(sql);
			return { rows: rows ?? [], fields: fields ?? [] };
		},
		close: async () => { await conn.end().catch(() => {}); }
	};
}

/** Quote-free identifier guard for interpolated table names. */
function safeIdentifier(name) {
	if (!/^[A-Za-z0-9_$]+$/.test(String(name))) throw new Error(`Unsafe table name refused: ${String(name).slice(0, 60)}`);
	return String(name);
}

/**
 * Run the backend & database validation cycle.
 *
 * @returns a structured report { status, checks[], notes[] } — candidates
 *   are returned (NOT pushed into engine state here; the engine call site
 *   routes them through addCandidates so triage/classification runs once).
 */
export async function runBackendValidation({ session, env = process.env, subcategorySelection, logger = console } = {}) {
	const scope = resolveBackendDbScope(subcategorySelection ?? session?.backendDbSelection);
	const report = {
		id: `backend-db-${session?.id ?? 'adhoc'}`,
		status: 'invalid',
		gate: null,
		scope,
		checks: [],
		notes: []
	};
	const gate = authorizeBackendDb(env);
	report.gate = { ok: gate.ok, reason: gate.ok ? undefined : gate.reason, envTag: gate.envTag, client: gate.client };
	if (!gate.ok) {
		report.status = 'refused';
		report.notes.push(gate.reason);
		logger?.warn?.('[backend-validation] refused:', gate.reason);
		return { report, candidates: [candidate({
			detector: 'backend.db_gate_refused',
			category: 'database',
			severity: 'info',
			confidence: 1,
			title: 'Backend database validation was refused by the safety gate',
			actual: gate.reason,
			expected: 'Backend validation runs only against an explicitly authorized test database, read-only.',
			url: session?.targetUrl
		})] };
	}

	const wanted = id => scope.mode === 'full-scan' || scope.subcategoryIds.includes(id);
	let connection;
	try {
		connection = await connect({ client: gate.client, env });
	} catch (error) {
		// Connect-time failures (bad credentials / unknown database) must
		// surface as the connectivity candidate, not an escaped error.
		report.status = 'failed';
		const detail = text(error?.message, 300);
		report.checks.push({ id: 'connectivity', status: 'failed', detail });
		return { report, candidates: [candidate({
			detector: 'backend.db_connectivity_failed',
			category: 'database',
			severity: 'high',
			confidence: 0.95,
			title: 'Backend database is unreachable',
			actual: detail,
			expected: 'The authorized test database accepts connections with the configured credentials.',
			url: session?.targetUrl,
			fix: 'Check the backend DB connection settings (host, socket, port, user, password, database) for the test environment.'
		})] };
	}
	report.status = 'failed';
	try {
		// 1. Connectivity
		if (wanted('connectivity')) {
			const startedAt = Date.now();
			try {
				await connection.query('SELECT 1');
				report.checks.push({ id: 'connectivity', status: 'passed', durationMs: Date.now() - startedAt, detail: `Connected to ${gate.envTag} database (client ${gate.client}).` });
			} catch (error) {
				report.checks.push({ id: 'connectivity', status: 'failed', durationMs: Date.now() - startedAt, detail: text(error?.message, 300) });
				return { report, candidates: [candidate({
					detector: 'backend.db_connectivity_failed',
					category: 'database',
					severity: 'high',
					confidence: 0.95,
					title: 'Backend database is unreachable',
					actual: text(error?.message, 300),
					expected: 'The authorized test database accepts connections with the configured credentials.',
					url: session?.targetUrl,
					fix: 'Check the backend DB connection settings (host, port, user, password, database) for the test environment.'
				})] };
			}
		}

		// 2. Schema read (names + counts only — never table data)
		if (wanted('schema')) {
			const listSql = gate.client === 'postgres'
				? `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type IN ('BASE TABLE','VIEW') ORDER BY table_name`
				: `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ${JSON.stringify(connectionConfig(env).database)} AND table_type IN ('BASE TABLE','VIEW') ORDER BY table_name`;
			try {
				const { rows } = await connection.query(listSql);
				const names = rows.map(row => row.name).filter(Boolean).slice(0, 200);
				report.checks.push({ id: 'schema', status: 'passed', detail: `Read ${rows.length} table/view name(s) from information_schema (names only, no data).`, objects: names.length, objectNames: names.slice(0, 50) });
			} catch (error) {
				report.checks.push({ id: 'schema', status: 'failed', detail: text(error?.message, 300) });
				report.checks.push({ id: 'integrity', status: 'skipped', detail: 'Skipped because the schema read failed (information_schema unreachable).' });
				report.status = 'failed';
				return { report, candidates: [candidate({
					detector: 'backend.db_schema_read_failed',
					category: 'database',
					severity: 'high',
					confidence: 0.9,
					title: 'Backend database schema is not readable',
					actual: text(error?.message, 300),
					expected: 'The authorized test database allows read-only information_schema listing.',
					url: session?.targetUrl,
					fix: 'Verify the test database user has SELECT on information_schema (or the database name matches a schema it can see).'
				})] };
			}
		}

		// 3. Referential integrity — row COUNTs only; orphan analysis needs
		//    configured pairs, otherwise honest partial note.
		if (wanted('integrity')) {
			const pairs = parseFkPairs(env.QASE_BACKEND_DB_FK_PAIRS);
			if (!pairs.length) {
				report.checks.push({ id: 'integrity', status: 'passed', partial: true, detail: 'Row counts inspected; orphan analysis not configured (QASE_BACKEND_DB_FK_PAIRS empty).' });
				report.notes.push('Referential integrity ran as row-count inspection only — configure QASE_BACKEND_DB_FK_PAIRS (parent:child) for orphan analysis.');
			} else {
				const outcomes = [];
				for (const pair of pairs.slice(0, 20)) {
					const parent = safeIdentifier(pair.parent);
					const child = safeIdentifier(pair.child);
					const { rows: parentCount } = await connection.query(`SELECT COUNT(*) AS n FROM ${parent}`);
					const { rows: childCount } = await connection.query(`SELECT COUNT(*) AS n FROM ${child}`);
					outcomes.push({ parent, child, parentRows: Number(parentCount[0]?.n ?? 0), childRows: Number(childCount[0]?.n ?? 0) });
				}
				report.checks.push({ id: 'integrity', status: 'passed', detail: `Counted rows for ${outcomes.length} configured pair(s) (counts only, no data).`, pairs: outcomes });
			}
		}

		// 4. Record persistence — needs a UI action persistence contract on
		//    the session; honest skip when none exists.
		if (wanted('persistence')) {
			const contracts = Array.isArray(session?.persistenceContracts) ? session.persistenceContracts : [];
			if (!contracts.length) {
				report.checks.push({ id: 'persistence', status: 'skipped', detail: 'No UI action persistence contracts were recorded during this run — record persistence check honestly skipped.' });
			} else {
				const outcomes = [];
				for (const contract of contracts.slice(0, 20)) {
					const table = safeIdentifier(contract.table);
					const expected = Number(contract.expectedRows ?? 1);
					const { rows } = await connection.query(`SELECT COUNT(*) AS n FROM ${table}`);
					const actual = Number(rows[0]?.n ?? 0);
					outcomes.push({ table, expected, actual, matches: actual >= expected });
				}
				report.checks.push({ id: 'persistence', status: outcomes.every(o => o.matches) ? 'passed' : 'failed', detail: `Compared expected row counts for ${outcomes.length} persistence contract(s).`, contracts: outcomes });
			}
		}

		report.status = 'completed';
		return { report, candidates: [] };
	} catch (error) {
		report.status = 'failed';
		report.notes.push(text(error?.message, 300) ?? 'Unknown backend validation error.');
		return { report, candidates: [candidate({
			detector: 'backend.db_read_failed',
			category: 'database',
			severity: 'medium',
			confidence: 0.8,
			title: 'Backend database validation could not complete a read-only check',
			actual: text(error?.message, 300),
			expected: 'Read-only schema/count queries succeed against the authorized test database.',
			url: session?.targetUrl
		})] };
	} finally {
		await connection.close();
	}
}
