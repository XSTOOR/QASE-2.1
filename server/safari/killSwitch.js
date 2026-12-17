/**
 * Safari DOM Intelligence Engine — Phase 14 · kill switch (rollback lever)
 * (ticket #24097; Prompt 14 §9.1 rollback requirements).
 *
 * A SINGLE configuration lever disables ALL Safari DOM execution
 * instantly while Chrome execution continues untouched:
 *   QASE_SAFARI_KILL_SWITCH=true → every Safari phase entry point
 *   reports status 'disabled' honestly with data:null — no fabricated
 *   run, no partial session, nothing silently skipped.
 *
 * The kill switch is honored INDEPENDENTLY of the security-layer master
 * gate: even with QASE_SAFARI_SECURITY_ENABLED=false the switch is a
 * rollback lever and must always work.
 *
 * The gate is consultative by design: existing run services call
 * checkDisabled() at their connect stage and return the honest envelope.
 * Chrome paths never import this module.
 */

/**
 * Honest disabled-result envelope (run-service connect-passthrough
 * convention: status never 'initialized', data null, reason explains).
 * @param {string} trigger who asked (phase/run id)
 * @param {string} [note] optional extra context
 */
export function safariDisabledResult(trigger, note = null) {
	return {
		ok: false,
		status: 'disabled',
		reason: 'Safari DOM execution disabled by QASE_SAFARI_KILL_SWITCH (rollback lever §9.1) — no session created, no run fabricated.',
		trigger: trigger ?? null,
		note: note ?? null,
		data: null,
	};
}

/**
 * Create the kill-switch gate.
 * @param {object} [options]
 *   getEnabled — () => boolean (config source; default reads a fixed
 *                injected value so tests are deterministic)
 *   auditLog   — optional audit log ({ record }); toggling via
 *                recordConfigChange emits an audit event
 * @returns {{isDisabled(): boolean, checkDisabled(trigger: string, note?: string): object|null,
 *            recordConfigChange(actor: string, change: object): Promise<object>|null}}
 */
export function createSafariKillSwitch({ getEnabled = null, auditLog = null } = {}) {
	const enabled = typeof getEnabled === 'function' ? getEnabled : () => false;

	function isDisabled() {
		return Boolean(enabled());
	}

	/**
	 * Consultative gate: returns the honest disabled envelope when the
	 * switch is ON, or null when execution may proceed.
	 */
	function checkDisabled(trigger, note = null) {
		return isDisabled() ? safariDisabledResult(trigger, note) : null;
	}

	/**
	 * Audit a configuration change of the switch (config.change §3.9).
	 * Returns the audit result, or null when no audit log is attached.
	 */
	async function recordConfigChange(actor, change = {}) {
		if (!auditLog || typeof auditLog.record !== 'function') return null;
		return auditLog.record({
			action: 'config.change',
			userId: actor,
			result: 'success',
			source: 'safari-kill-switch',
			details: { lever: 'QASE_SAFARI_KILL_SWITCH', ...change },
		});
	}

	return { isDisabled, checkDisabled, recordConfigChange, safariDisabledResult };
}

/**
 * Wire a kill-switch check into a run-service connect stage. Returns the
 * disabled envelope when the switch is ON (the caller returns it as its
 * honest result — no session created, no run fabricated), or null to
 * continue. `runServiceConnect` here is simply the trigger identifier of
 * the run service being gated (e.g. 'snapshot-run' / 'interaction-run').
 */
export function gateRunServiceOnKillSwitch(runServiceConnect, { killSwitch, trigger } = {}) {
	if (!killSwitch) return null;
	const name = typeof runServiceConnect === 'function' ? (runServiceConnect.name || 'run-service') : runServiceConnect;
	return killSwitch.checkDisabled(trigger ?? name);
}

/**
 * Env-resolved kill-switch gate for run services constructed WITHOUT an
 * injected gate: reads QASE_SAFARI_KILL_SWITCH from the process env AT
 * RUN TIME (lazy — a config change takes effect without a restart) and
 * returns the honest disabled envelope, or null when execution may
 * proceed. Async so the config import stays lazy (cold-start cost only
 * on first call — resolveSafariSecurityConfig is cached by the module
 * registry).
 * @param {string} trigger run-service id (audit 'trigger' field)
 * @returns {Promise<object|null>} disabled envelope or null
 */
export async function envKillSwitchGate(trigger) {
	const { resolveSafariSecurityConfig } = await import('./securityConfig.js');
	if (!resolveSafariSecurityConfig(process.env).killSwitch) return null;
	return safariDisabledResult(trigger);
}
