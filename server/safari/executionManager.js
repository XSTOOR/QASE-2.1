/**
 * Safari DOM Intelligence Engine — execution manager
 * (Safari 00 ticket #23196; Prompt 00 Phase 02).
 *
 * Orchestrates the initialization lifecycle: initialize → capability detect →
 * ready_for_next_phase, or an honest failure status. Exposes status() for
 * future run-screen integration (not wired during initialization).
 */
import { safariResult } from './errors.js';
import { createSafariAdapter } from './adapter.js';
import { createSafariLogger } from './logging.js';

/**
 * @param {object} [options] Passed through to createSafariAdapter.
 * @returns {{ run: () => Promise<object>, status: () => string, adapter: object }}
 */
export function createSafariExecutionManager(options = {}) {
	const logger = options.logger ?? createSafariLogger();
	const adapter = options.adapter ?? createSafariAdapter(options);

	const state = {
		lastStatus: 'initialized',
		lastRunAt: null,
		lastReason: null
	};

	/** One initialization lifecycle run. Idempotent per call; honest per status. */
	async function run() {
		logger.event('execution.initialize', state.lastStatus, {});
		const initialized = await adapter.initialize();
		state.lastRunAt = new Date().toISOString();
		if (!initialized.ok) {
			state.lastStatus = initialized.status;
			state.lastReason = initialized.reason ?? null;
			logger.event('execution.initialization', initialized.status, { error: state.lastReason });
			return initialized;
		}
		// Capability detection foundation lands in ticket #23197; the adapter's
		// current capabilities() contract is the initialization-level probe.
		const capabilityReport = adapter.capabilities();
		const ready = capabilityReport.some(entry => entry.supported);
		state.lastStatus = ready ? 'ready_for_next_phase' : 'partially_supported';
		state.lastReason = ready ? null : 'Capability detection reports no supported Safari operations on this host.';
		logger.event('execution.ready-check', state.lastStatus, { supported: ready });
		return safariResult(state.lastStatus, {
			...(state.lastReason ? { reason: state.lastReason } : {}),
			data: { capabilities: capabilityReport, status: state.lastStatus }
		});
	}

	return {
		run,
		status: () => state.lastStatus,
		adapter
	};
}
