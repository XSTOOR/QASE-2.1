/**
 * Edge Phase 05 · CDP DOMSnapshot adapter (ticket #24476).
 *
 * Contract bridge, NOT a second capture engine. The shared capture engine
 * (server/dom/snapshot.js captureSnapshot) expects a qa-style CDP manager
 * whose send() resolves { status: 'completed'|'skipped'|'failed', result,
 * reason, code }. The Edge per-session CDP service
 * (server/edge/cdpSession.js) resolves { ok, result, ... } — different
 * contract, same underlying DOMSnapshot.captureSnapshot command.
 *
 * This module adapts ONE to the OTHER so Edge reuses the shared engine
 * (capture + decode + redaction + limits) unchanged:
 *
 *   createEdgeSnapshotCdpManager({ cdpService }) →
 *     { send(page, method, params) → { status, result, reason, code } }
 *
 * Honesty rules (Phase 05 §7):
 *   - DOMSnapshot is OPTIONAL: when the Edge CDP service is unavailable /
 *     unsupported / closed, send() resolves { status: 'skipped' } so the
 *     shared engine records SKIPPED honestly and the caller falls back to
 *     the Playwright evaluate path.
 *   - A protocol command failure maps to { status: 'failed', reason } —
 *     never a false success.
 *   - Capability is read from the REAL per-session capability records
 *     (enable-attempt evidence), never assumed from the browser name.
 */
import { EDGE_CDP_SERVICE_VERSION } from './cdpSession.js';

export const EDGE_SNAPSHOT_CDP_VERSION = '1.0.0';
export const SNAPSHOT_METHOD = 'DOMSnapshot.captureSnapshot';
export const SNAPSHOT_DOMAIN = 'DOMSnapshot';

/** Fast-path status for a CDP service that cannot issue the command at all. */
const cdpSkipStatus = (cdpService) => {
	if (!cdpService || typeof cdpService.send !== 'function') return { code: 'EDGE_CDP_UNAVAILABLE', reason: 'No Edge CDP service is bound to this session (CDP is optional enrichment).' };
	const state = cdpService.state?.();
	if (state === 'unavailable') return { code: 'EDGE_CDP_UNAVAILABLE', reason: 'The Edge CDP service has not been initialized for this session.' };
	if (state === 'unsupported') return { code: 'EDGE_CDP_UNSUPPORTED', reason: 'CDP is not available for this Edge session (context does not expose newCDPSession).' };
	if (state === 'closed') return { code: 'EDGE_CDP_CLOSED', reason: 'The Edge CDP session was closed; the snapshot path must not reuse it.' };
	if (state === 'failed') return { code: 'EDGE_CDP_FAILED', reason: 'The Edge CDP session failed to initialize; the command was not attempted.' };
	if (typeof state !== 'string') return { code: 'EDGE_CDP_UNAVAILABLE', reason: 'The Edge CDP service state is unknown.' };
	return null;
};

/**
 * Domain gate for the DOMSnapshot domain using the real capability record.
 * Returns { blocked: true, code, reason } when the domain is recorded as
 * unsupported on this Edge build; null otherwise (unknown/supported both
 * allow the attempt — the attempt itself is the evidence).
 */
function domainGate(cdpService) {
	const capability = cdpService?.capability?.(SNAPSHOT_DOMAIN);
	if (!capability) return null;
	if (capability.status === 'UNSUPPORTED') {
		return {
			code: 'EDGE_CDP_DOMAIN_UNSUPPORTED',
			reason: `The DOMSnapshot domain is unsupported on this Edge session${capability.reason ? `: ${capability.reason}` : ''}.`,
		};
	}
	return null;
}

/**
 * Wraps an Edge per-session CDP service as a qa-style cdp manager for the
 * shared snapshot engine. `bridge` satisfies the shared engine's "bridge
 * present" check without touching QA run wiring.
 *
 * @param {object} options
 *   - cdpService: createEdgeCdpSessionService() result (edge/cdpSession.js)
 *   - diagnostics: optional createEdgeDiagnostics() result (category
 *     CDP_INITIALIZATION; records the adapter's skip/failed events)
 */
export function createEdgeSnapshotCdpManager(options = {}) {
	const { cdpService = null, diagnostics = null } = options;

	const diag = (name, fields = {}) => {
		diagnostics?.event?.('CDP_INITIALIZATION', name, fields);
	};

	const adapter = {
		adapterVersion: EDGE_SNAPSHOT_CDP_VERSION,
		cdpServiceVersion: EDGE_CDP_SERVICE_VERSION,
		kind: 'edge-cdp-manager-adapter',

		/** Marks the "bridge" presence the shared engine requires. */
		get isEdgeCdpAdapter() { return true; },

		/**
		 * qa-style send contract for the shared snapshot engine.
		 * Only the snapshot method is routed; anything else is refused
		 * honestly (this adapter exists for DOMSnapshot, not as a general
		 * CDP pass-through).
		 */
		async send(page, method, params = {}) {
			if (method !== SNAPSHOT_METHOD) {
				return { status: 'failed', result: null, code: 'EDGE_CDP_ADAPTER_METHOD_REFUSED', reason: `The Edge snapshot CDP adapter only routes ${SNAPSHOT_METHOD}; refusing ${method}.` };
			}
			const skip = cdpSkipStatus(cdpService);
			if (skip) {
				diag('edge.snapshot-cdp.skipped', { code: skip.code });
				return { status: 'skipped', result: null, code: skip.code, reason: skip.reason };
			}
			const gate = domainGate(cdpService);
			if (gate) {
				diag('edge.snapshot-cdp.domain-unsupported', { domain: SNAPSHOT_DOMAIN });
				return { status: 'skipped', result: null, code: gate.code, reason: gate.reason };
			}
			let outcome;
			try {
				outcome = await cdpService.send(method, params);
			} catch (error) {
				const reason = String(error?.message ?? error).split('\n')[0].slice(0, 300);
				diag('edge.snapshot-cdp.command-error', { reason });
				return { status: 'failed', result: null, code: 'EDGE_CDP_COMMAND_ERROR', reason };
			}
			if (!outcome || typeof outcome !== 'object') {
				return { status: 'failed', result: null, code: 'EDGE_CDP_COMMAND_ERROR', reason: 'The Edge CDP service returned a non-object outcome.' };
			}
			if (outcome.ok === true) {
				return { status: 'completed', result: outcome.result ?? null, code: null, reason: null };
			}
			if (outcome.unsupported === true) {
				return { status: 'skipped', result: null, code: outcome.code ?? 'EDGE_CDP_COMMAND_UNSUPPORTED', reason: outcome.reason ?? 'The Edge CDP service classified this method as unsupported.' };
			}
			const reason = String(outcome.reason ?? outcome.error ?? 'DOMSnapshot.captureSnapshot did not complete.').split('\n')[0].slice(0, 300);
			diag('edge.snapshot-cdp.command-failed', { reason });
			return { status: 'failed', result: null, code: outcome.code ?? 'EDGE_CDP_COMMAND_FAILED', reason };
		},
	};

	return adapter;
}

/** Standalone send helper for callers that don't need the full manager. */
export async function sendEdgeSnapshotCommand({ cdpService, page, params = {}, diagnostics = null }) {
	const manager = createEdgeSnapshotCdpManager({ cdpService, diagnostics });
	return manager.send(page, SNAPSHOT_METHOD, params);
}
