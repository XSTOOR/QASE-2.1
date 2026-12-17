/**
 * DOM Intelligence — Phase 12: central configuration (#22122).
 *
 * One resolution layer over the EXISTING per-phase env flags. Backward
 * compatible by construction:
 *   - The master flag QASE_DOM_ENGINE never FORCES a module on. When the
 *     master flag is OFF (the default), resolved config is exactly what the
 *     per-phase flags say — byte-identical behavior to today.
 *   - When the master flag is ON, a per-module central override may ENABLE
 *     a module (QASE_DOM_ENGINE_MODULES=snapshot,layout) but a per-phase
 *     flag that is explicitly 'false' still wins (honor explicit opt-out).
 *   - All values validated; invalid values are reported, never guessed.
 */
import { MODULES, moduleById } from './registry.js';

export const CONFIG_VERSION = '1.0.0';

const TRUTHY = new Set(['true', '1', 'yes', 'on']);

function flagValue(env, name) {
	if (!name) return null;
	const raw = String(env[name] ?? '').trim().toLowerCase();
	if (raw === '') return null; // unset — neither on nor explicitly off
	return TRUTHY.has(raw);
}

function bool(env, name, fallback = false) {
	const v = flagValue(env, name);
	return v === null ? fallback : v;
}

function positiveInt(env, name, fallback, max) {
	const raw = env[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) return { invalid: name, fallback };
	return Math.min(n, max ?? Number.MAX_SAFE_INTEGER);
}

function parseModuleList(raw) {
	if (!raw) return null;
	const items = String(raw).split(',').map(s => s.trim()).filter(Boolean);
	if (!items.length) return null;
	const unknown = items.filter(i => !moduleById(i));
	if (unknown.length) return { invalid: unknown };
	return items;
}

/**
 * Resolves the effective module enablement + budgets for one engine mode.
 *
 * @param {object} env             process-style env
 * @param {string} mode            'qa' | 'sqa' | 'founder'
 * @param {object} [sessionCoverage] coverage selection from the run payload
 *        (scopeSelection / domCoverage): keys are module ids, values true/false.
 * @returns {{version, masterEnabled, modules: Array, invalid: string[], notes: string[]}}
 */
export function resolveConfig(env, mode, sessionCoverage = null) {
	const masterEnabled = bool(env, 'QASE_DOM_ENGINE', false);
	const centralList = parseModuleList(env.QASE_DOM_ENGINE_MODULES);
	const invalid = [];
	const notes = [];
	if (centralList?.invalid) {
		invalid.push(`QASE_DOM_ENGINE_MODULES has unknown module(s): ${centralList.invalid.join(', ')}`);
		notes.push('Unknown central module list ignored.');
	}
	const coverage = (sessionCoverage && typeof sessionCoverage === 'object')
		? sessionCoverage : null;

	const modules = [];
	for (const module of MODULES) {
		if (!module.modes.includes(mode)) continue;
		const perPhaseFlag = module.flags[mode];
		const flag = flagValue(env, perPhaseFlag);

		let enabled;
		let reason = null;
		const inCentralList = Array.isArray(centralList) && centralList.includes(module.id);
		const centralOn = masterEnabled && inCentralList;
		const coverageChoice = coverage ? coverage[module.id] : undefined;

		if (flag === true) {
			enabled = true; // per-phase flag on (today's behavior)
		} else if (flag === false) {
			enabled = false; // explicit opt-out wins over everything
			reason = `${perPhaseFlag}=false`;
		} else if (coverageChoice === false) {
			enabled = false;
			reason = 'disabled by coverage selection';
		} else if (centralOn) {
			enabled = true;
			reason = 'enabled by central module list';
		} else if (coverageChoice === true) {
			enabled = true;
			reason = 'enabled by coverage selection';
		} else {
			enabled = false;
			reason = 'flag not set (default OFF)';
		}

		// Budgets: per-module env override > registry default. Central caps
		// apply only when the master flag is on.
		const budget = {};
		for (const [key, def] of Object.entries(module.budget ?? {})) {
			const envName = `QASE_DOM_${module.id.toUpperCase().replace(/-/g, '_')}_${key.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`;
			const parsed = positiveInt(env, envName, def);
			if (parsed?.invalid) { invalid.push(`${envName} is not a non-negative integer; default ${def} used`); }
			budget[key] = parsed?.invalid ? def : parsed;
		}

		modules.push({
			id: module.id,
			title: module.title,
			phase: module.phase,
			enabled,
			reason,
			flag: perPhaseFlag,
			optional: module.optional,
			safeParallel: module.safeParallel,
			dependencies: module.dependencies,
			budget,
		});
	}

	return { version: CONFIG_VERSION, mode, masterEnabled, modules, invalid, notes };
}

/** True when NO module is enabled — the orchestrator can skip entirely. */
export function nothingEnabled(config) {
	return !config.modules.some(m => m.enabled);
}
