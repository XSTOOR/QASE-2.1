/**
 * Safari DOM Intelligence Engine — Phase 14 · URL-guard assembly for run services
 * (ticket #24098 follow-up: audit wiring + landed-URL honesty).
 *
 * Run services build their page facade through a factory call:
 *   factory({ driver, targetUrl, logger })
 * This module produces the EXTRA options object that wires the Phase 14
 * URL guard WITH the Safari audit log attached, so every production
 * rejection is persisted as a `url.validationFailure` audit record
 * (Prompt 14 §3.9) — not merely logged.
 *
 * HONESTY: if the audit log cannot be constructed (no runStore/repository),
 * the guard still runs — blocking is never weakened by a missing audit
 * backend; the audit seam simply degrades to null.
 */

import { createSafariUrlGuard } from './urlGuard.js';
import { createSafariAuditLog } from './auditLog.js';
import { createSafariScriptTrust } from './scriptTrust.js';

/**
 * Build the URL-guard facade options for a run service.
 *
 * @param {object} params
 * @param {string} params.targetUrl   declared session target
 * @param {object} [params.runStore]  local runStore (commit) — audit backend
 * @param {object} [params.repository] postgres repository seam
 * @param {object} [params.env]       injected env (default process.env)
 * @param {object} [params.logger]
 * @returns {{urlGuard: object, scriptTrust: object|null}} facade options
 *          carrying the guarded URL policy and (when the trust mode is
 *          active) the script-trust gate.
 */
export function safariUrlGuardFacadeOptions({ targetUrl, runStore = null, repository = null, env = process.env, logger = null } = {}) {
	let auditLog = null;
	if (runStore || repository) {
		try {
			auditLog = createSafariAuditLog({ runStore, repository, logger });
		} catch {
			auditLog = null; // honest degradation — guard without audit, never no guard
		}
	}
	// Phase 14 (#24100): script trust — trusted-script-only execution. Default
	// mode is 'allowlist'; QASE_SAFARI_SCRIPT_TRUST_MODE=off disables the
	// registry gate (still constructively audited via refusals of forbidden
	// constructs). The gate is only attached when the mode is set — absent
	// env keeps the legacy behavior (default OFF per ticket honesty).
	const trustMode = String(env.QASE_SAFARI_SCRIPT_TRUST_MODE ?? '').trim().toLowerCase() || null;
	const scriptTrust = trustMode
		? createSafariScriptTrust({ trustMode, auditLog, logger })
		: null;
	return {
		urlGuard: createSafariUrlGuard({ targetUrl, env, auditLog, logger }),
		scriptTrust,
	};
}
