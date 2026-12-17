/**
 * UCB-08 (#24467) — Backend & Database Validation subcategory scope.
 *
 * Browser-safe shared definition (networkRuntimeScope.js pattern: lives in
 * public/, imports nothing outside public/). The server-side helper
 * (server/qa/backendScope.js) re-exports from here; qaScopeCatalog.js
 * imports THIS file, never a server path.
 *
 * HONESTY CONTRACT
 * - The validation is env-flag gated (QASE_BACKEND_VALIDATION, default
 *   off) and additionally requires an explicitly authorized TEST database
 *   (QASE_BACKEND_DB_ENV='test'|'staging'; production is hard-refused).
 * - Every check is READ-ONLY (query allowlist; no data rows are ever
 *   persisted — counts and object names only).
 * - A subcategory without a real executable surface today is honestly
 *   marked so: 'record_persistence' needs a UI action persistence contract
 *   recorded on the session; 'referential_integrity' orphan analysis needs
 *   configured table pairs (QASE_BACKEND_DB_FK_PAIRS). Both are selectable
 *   and report honestly when unconfigured.
 */

/** Parent scope value (added to QA_SCOPE_OPTIONS by qaScopeCatalog.js). */
export const BACKEND_DB_SCOPE_VALUE = 'backend-db';

/**
 * The 4 subcategories. `monitored` describes the real executable surface:
 * 'live' = a real read-only check runs against the authorized test DB;
 * 'config' = needs explicit configuration, honestly reported otherwise.
 */
export const BACKEND_DB_SUBCATEGORIES = [
	{ id: 'connectivity', label: 'Database Connectivity', monitored: 'live' },
	{ id: 'schema',       label: 'Schema Read (tables, views)', monitored: 'live' },
	{ id: 'integrity',    label: 'Referential Integrity (row counts)', monitored: 'live' },
	{ id: 'persistence',  label: 'Record Persistence After UI Actions', monitored: 'config' }
];

/** Whitelist ids (canonical order preserved). */
export const BACKEND_DB_SUBCATEGORY_IDS = BACKEND_DB_SUBCATEGORIES.map(sub => sub.id);

/** Parent category entry carried in QA_SCOPE_OPTIONS (qaScopeCatalog.js). */
export const BACKEND_DB_CATEGORY = {
	value: BACKEND_DB_SCOPE_VALUE,
	label: 'backend and database validation against an authorized test database (connectivity, schema read, referential integrity row counts, record persistence) — read-only',
	friendly: 'Backend & Database Validation',
	group: 'other',
	subcategories: BACKEND_DB_SUBCATEGORIES
};

/**
 * Normalizes a backend subcategory selection from the launcher. Unknown
 * ids are dropped; duplicates collapse; empty/invalid returns undefined
 * ("category selected, run all subcategories"). Selecting all 4 is also
 * undefined (full-scan semantics).
 */
export function normalizeBackendDbSelection(values) {
	let input = values;
	if (typeof input === 'string') {
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	if (!Array.isArray(input)) return undefined;
	const known = new Set(BACKEND_DB_SUBCATEGORY_IDS);
	const out = [];
	for (const value of input) {
		if (typeof value === 'string' && known.has(value) && !out.includes(value)) out.push(value);
	}
	if (out.length === 0 || out.length === BACKEND_DB_SUBCATEGORY_IDS.length) return undefined;
	return out;
}
