/**
 * Phase 03 (#22430): the DOM-inspection opt-in flags, wired the same way the
 * snapshot/functional/dynamic bridges read theirs (default OFF when unset,
 * 'true' enables, 'false' explicitly disables).
 *
 * Semantics (orchestration/registry.js declares the flags; this module makes
 * them REAL for the engines):
 *   QASE_QA_DOM_INSPECTION / QASE_SQA_DOM_INSPECTION /
 *   QASE_FOUNDER_DOM_INSPECTION
 *     unset  → 'inherit' — inspection runs only when its consumers do
 *              (today: the Phase 7 functional cycle, whose identify step IS
 *              runDomInspection; the API route reads session-stashed results).
 *     'true' → inspection runs as its own observation pass and stashes the
 *              result on the session (domIntelInspections) even when no
 *              consumer ran.
 *     'false'→ explicit opt-OUT: the functional engine's identify step runs
 *              in inventory-limited mode and the API route 409s honestly.
 */
export function inspectionFlag(env = process.env, mode = 'qa') {
	const flags = { qa: 'QASE_QA_DOM_INSPECTION', sqa: 'QASE_SQA_DOM_INSPECTION', founder: 'QASE_FOUNDER_DOM_INSPECTION' };
	const raw = String(env[flags[mode] ?? flags.qa] ?? '').trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase();
	if (raw === 'true') return true;
	if (raw === 'false') return false;
	return 'inherit';
}

/**
 * Resolves the effective inspection mode for a run:
 *   'standalone' — run an inspection pass regardless of consumers
 *   'consumer'   — only via the functional cycle (current default)
 *   'off'        — never inspect; consumers degrade honestly
 */
export function resolveInspectionMode(env = process.env, mode = 'qa') {
	const flag = inspectionFlag(env, mode);
	if (flag === true) return 'standalone';
	if (flag === false) return 'off';
	return 'consumer';
}
