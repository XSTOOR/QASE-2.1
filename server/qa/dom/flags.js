/**
 * Phase 12 T7 — DOM Engine execution settings: ONE validated registry for
 * every QASE_DOM_* environment knob.
 *
 * Contract:
 *  - resolveDomFlags(env) reads the registry, parses each declared knob and
 *    returns { flags, warnings }. Defaults are documented per knob.
 *  - Invalid values (wrong type, out of range, unknown module ids) fall back
 *    to the documented default AND surface a warning naming the knob, the
 *    invalid value and the default used. Never silently ignored, never a
 *    crash — a bad knob degrades the run's configuration, not the run.
 *  - Only the executor (and tests) consume these flags; the engine wiring
 *    stays coverage-driven (T5) so default-off is unchanged.
 *
 * Knobs:
 *  QASE_DOM_ENABLED        'true'/'false' — hard override ON/OFF for runs whose
 *                          coverage already enables the DOM engine. It cannot
 *                          force the engine ON for coverage that excludes it
 *                          (coverage honesty contract, T5) — it only disables.
 *  QASE_DOM_MODULE_IDS     comma list — restrict the module set (subset of the
 *                          coverage-derived ids; unknown ids dropped with a
 *                          warning).
 *  QASE_DOM_TIMEOUT_MS     per-module soft timeout in ms (default 30000,
 *                          1000–300000). Exceeded modules are skipped with a
 *                          time-budget reason, never killed mid-write.
 *  QASE_DOM_MAX_EVENTS     cap on DOM activity events per run (default 120,
 *                          10–500).
 *  QASE_DOM_MAX_ARTIFACTS  additional artifact budget for DOM records
 *                          (default 20, 1–200) on top of the run's shared cap.
 */

const REGISTRY = [
	{ name: 'QASE_DOM_ENABLED', type: 'boolean', default: true,
		parse: raw => raw === 'true' || raw === 'false' },
	{ name: 'QASE_DOM_MODULE_IDS', type: 'csv', default: null,
		// Validated against known ids at resolve time (needs the registry list).
		known: ['snapshot', 'css_layout'] },
	{ name: 'QASE_DOM_TIMEOUT_MS', type: 'integer', default: 30_000, min: 1000, max: 300_000 },
	{ name: 'QASE_DOM_MAX_EVENTS', type: 'integer', default: 120, min: 10, max: 500 },
	{ name: 'QASE_DOM_MAX_ARTIFACTS', type: 'integer', default: 20, min: 1, max: 200 }
];

/** @param {NodeJS.ProcessEnv|Record<string,string>} env */
export function resolveDomFlags(env = process.env) {
	const warnings = [];
	const flags = {};
	for (const knob of REGISTRY) {
		const raw = env[knob.name];
		if (raw === undefined || raw === '') { flags[keyOf(knob)] = knob.default; continue; }
		const value = String(raw).trim();
		if (knob.type === 'integer') {
			const number = Number(value);
			if (!Number.isFinite(number) || !Number.isInteger(number) || number < knob.min || number > knob.max) {
				warnings.push(`${knob.name}="${value}" is invalid (integer ${knob.min}–${knob.max}); using the default ${knob.default}.`);
				flags[keyOf(knob)] = knob.default;
			} else flags[keyOf(knob)] = number;
		} else if (knob.type === 'boolean') {
			if (value === 'true') flags[keyOf(knob)] = true;
			else if (value === 'false') flags[keyOf(knob)] = false;
			else {
				warnings.push(`${knob.name}="${value}" is invalid (expected "true" or "false"); using the default ${knob.default}.`);
				flags[keyOf(knob)] = knob.default;
			}
		} else if (knob.type === 'csv') {
			const ids = value.split(',').map(id => id.trim()).filter(Boolean);
			const unknown = ids.filter(id => !knob.known.includes(id));
			const valid = ids.filter(id => knob.known.includes(id));
			for (const id of unknown) warnings.push(`${knob.name} includes unknown module "${id}"; known modules: ${knob.known.join(', ')}.`);
			if (valid.length === 0 && ids.length > 0) warnings.push(`${knob.name}="${value}" matched no known module; using the coverage-derived module set.`);
			flags[keyOf(knob)] = valid.length ? valid : null; // null → coverage-derived set
		}
	}
	return { flags, warnings };
}

function keyOf(knob) {
	return knob.name.replace(/^QASE_DOM_/, '').toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

/** Applies flags to a coverage-derived module id list. Unknown ids were already
 * warned about; the intersection keeps the coverage honesty contract (the flag
 * can only narrow, never widen). Returns { moduleIds, warnings }. */
export function applyModuleSubset(coverageModuleIds, flags = {}) {
	if (!flags.moduleIds) return { moduleIds: coverageModuleIds, warnings: [] };
	const subset = coverageModuleIds.filter(id => flags.moduleIds.includes(id));
	const warnings = [];
	const dropped = coverageModuleIds.filter(id => !flags.moduleIds.includes(id));
	if (dropped.length) warnings.push(`QASE_DOM_MODULE_IDS narrows the DOM module set: ${dropped.join(', ')} will not run.`);
	if (subset.length === 0) warnings.push('QASE_DOM_MODULE_IDS excludes every coverage-derived module; the DOM engine will run empty (skipped).');
	return { moduleIds: subset, warnings };
}

export const DOM_FLAGS_REGISTRY = REGISTRY;
