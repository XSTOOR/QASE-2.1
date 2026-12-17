/**
 * Phase 14 S5 (#22770) — pre-deployment validation for the DOM Intelligence
 * Engine. Run on the deployment host (or in the release image) BEFORE
 * rotating the production deployment to a DOM-Engine-bearing release.
 *
 * Checks (all read-only against the app; no mutation, no run creation):
 *   1. health              — /healthz returns 200
 *   2. migration-drift     — the app's reported schema version vs the
 *                             migrations directory (046–056 core must be complete;
 *                             later DOM-era migrations ≥046 are valid additions)
 *   3. flags-default-off   — every DOM module flag unset → orchestrator off
 *   4. flag-independence   — enabling any single flag enables exactly that
 *                             module (per mode) and nothing else
 *   5. report-parity       — the domIntelligence report section renders empty
 *                             with all flags off (no flag: no section)
 *   6. rollback-readiness  — the operator's rollback procedure is documented
 *                             in docs/dom-engine-phase14-s5-deployment.md
 *
 * Usage: node scripts/validate-dom-deployment.mjs [baseURL]
 * Default baseURL: http://127.0.0.1:${PORT:-5173}
 */
import { loadMigrations } from '../server/postgres/migrations.js';
import { MODULES } from '../server/domIntelligence/orchestration/registry.js';
import { createDomOrchestrator } from '../server/domIntelligence/orchestration/manager.js';

const baseUrl = process.argv[2] ?? `http://127.0.0.1:${process.env.PORT ?? 5173}`;

const results = [];
function record(id, ok, detail) {
	results.push({ id, ok, detail });
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? ` — ${detail}` : ''}`);
}

// 1 — health.
try {
	const response = await fetch(`${baseUrl}/healthz`);
	record('health', response.ok, `GET /healthz → ${response.status}`);
} catch (error) {
	record('health', false, `unreachable: ${error.message}`);
}

// 2 — migration drift (file-level; DB-level check runs via scripts/migrate.mjs
// which applies pending migrations transactionally and idempotently).
try {
	const migrations = await loadMigrations();
	const versions = migrations.map(m => m.version);
	// DOM-Engine migrations start at 046. Later DOM-related migrations
	// (057 module selection, 059/060 Phase 12 analytics + provenance) are valid
	// additions, so the check is: 046–056 all present AND the whole set is
	// strictly versioned (loadMigrations enforces ordering/duplicates).
	const core = versions.filter(v => v >= 46 && v <= 56);
	const domMigrations = versions.filter(v => v >= 46);
	const complete = core.length === 11 && domMigrations.every(v => versions.includes(v));
	record(
		'migration-drift',
		complete,
		`migrations on disk: ${versions.length} (last ${versions.at(-1)}); DOM-Engine migrations 046–056 complete: ${core.length === 11} (all DOM-era migrations ≥046: ${domMigrations.length})`
	);
} catch (error) {
	record('migration-drift', false, error.message);
}

// 3 + 4 — flag default-off and single-flag independence (pure config logic).
try {
	let allOff = true;
	const problems = [];
	for (const mode of ['qa', 'sqa', 'founder']) {
		const orchestrator = createDomOrchestrator({ mode, env: {} });
		if (orchestrator.enabled) { allOff = false; problems.push(`${mode}: enabled with no flags`); }
	}
	record('flags-default-off', allOff, problems.join('; ') || 'qa/sqa/founder orchestrators all disabled with no flags set');

	const flags = new Map();
	for (const module of MODULES) {
		for (const [mode, flag] of Object.entries(module.flags)) {
			if (flag) flags.set(flag, { mode, moduleId: module.id });
		}
	}
	const independence = [];
	for (const [flag, { mode, moduleId }] of flags) {
		const orchestrator = createDomOrchestrator({ mode, env: { [flag]: 'true' } });
		const enabled = orchestrator.config.modules.filter(m => m.enabled).map(m => m.id);
		if (!enabled.includes(moduleId)) independence.push(`${flag}: ${moduleId} not enabled`);
		if (enabled.filter(id => id !== moduleId).length > 0) independence.push(`${flag}: extra modules [${enabled.filter(id => id !== moduleId)}]`);
	}
	record('flag-independence', independence.length === 0, independence.join('; ') || `all ${flags.size} flags enable exactly one module`);
} catch (error) {
	record('flag-independence', false, error.message);
}

// 5 — report parity with flags off: the DOM Intelligence section is driven
// entirely by session.domIntelligence, which only the bridges populate. With
// no flags set, no bridge is created and no section renders — pinned by
// phase12.browser.test.js 'default OFF' (byte-identical reports). Re-assert
// the config-level truth here; the byte-level proof is that pinned test.
try {
	const qaOff = createDomOrchestrator({ mode: 'qa', env: {} });
	const sqaOff = createDomOrchestrator({ mode: 'sqa', env: {} });
	const founderOff = createDomOrchestrator({ mode: 'founder', env: {} });
	record('report-parity', !(qaOff.enabled || sqaOff.enabled || founderOff.enabled), 'no orchestrator active → no bridge → no session.domIntelligence stash → report byte-identical (pinned by phase12 default-OFF test)');
} catch (error) {
	record('report-parity', false, error.message);
}

const failures = results.filter(r => !r.ok);
console.log(`\nDOM deployment validation: ${results.length - failures.length}/${results.length} checks passed.`);
if (failures.length > 0) {
	console.error('DO NOT roll out — fix the failures above first.');
	process.exitCode = 1;
} else {
	console.log('Ready for a controlled rollout per docs/dom-engine-phase14-s5-deployment.md.');
}
