/**
 * Safari DOM Intelligence Engine — Phase 14 · script trust layer
 * (ticket #24100; Prompt 14 §2.5 JavaScript execution security).
 *
 * Enforces "trusted application-controlled inspection scripts ONLY":
 *   - PROVENANCE-BASED trust (round 2): a script is trusted when it was
 *     authored by this module layer — either a module-level constant
 *     marked with trustedScript(), or built by a parameterized builder
 *     that returns marked output (trustedProbe tagged template with
 *     JSON.stringify-only interpolation). Page- or user-supplied code is
 *     a plain primitive string and never carries the module-private
 *     trust mark — it is refused with SAFARI_SCRIPT_TRUST_REFUSED
 *     BEFORE any WebDriver command.
 *   - no unrestricted eval()/Function()/document.write/dynamic import —
 *     the forbidden-construct scan applies to TRUSTED scripts too
 *     (defense in depth);
 *   - execution limits: script length cap (default 2 MB, matching the
 *     facade's existing MAX_SCRIPT_LENGTH);
 *   - script trust mode 'off' (QASE_SAFARI_SCRIPT_TRUST_MODE=off)
 *     disables the PROVENANCE gate but keeps the construct scan and size
 *     cap — honest, audited, and never a silent default.
 *
 * Round 1 (exact-source registry) is retained as a SECONDARY mechanism:
 * a plain string that is not marked can still pass if it exactly matches
 * a registered module constant. This keeps the registry useful for
 * call sites that hold plain strings (tests, wrappers).
 *
 * Chrome paths never import this module.
 */

import { isTrustedScript, scriptSource } from './trustedProbe.js';

/** Forbidden constructs in registered scripts (defense in depth). */
const FORBIDDEN_CONSTRUCTS = [
	{ pattern: /\beval\s*\(/, reason: 'direct eval() is never allowed' },
	{ pattern: /\bnew\s+Function\s*\(/, reason: 'the Function constructor is never allowed' },
	{ pattern: /\bdocument\s*\.\s*write\s*\(/, reason: 'document.write is never allowed' },
	{ pattern: /\bimport\s*\(/, reason: 'dynamic import inside in-page scripts is never allowed' },
];

const DEFAULT_MAX_SCRIPT_LENGTH = 2_000_000; // 2 MB — matches pageFacade MAX_SCRIPT_LENGTH

/** Refusal envelope (honest, structured, never a throw at the caller). */
function refused(code, reason, scriptId = null) {
	return { ok: false, status: 'security_refused', code, reason, scriptId, data: null };
}

/**
 * Create the script-trust gate.
 *
 * @param {object} [options]
 * @param {Array<{id: string, source: string}>} [options.scripts] registered
 *        trusted scripts (default: the full Safari module-level inventory,
 *        lazily imported).
 * @param {string} [options.trustMode] 'allowlist' (default) or 'off'.
 * @param {number} [options.maxScriptLength]
 * @param {object} [options.auditLog]  #24097 audit log ({ record }).
 * @param {object} [options.logger]
 */
export function createSafariScriptTrust(options = {}) {
	const trustMode = options.trustMode === 'off' ? 'off' : 'allowlist';
	const maxScriptLength = options.maxScriptLength ?? DEFAULT_MAX_SCRIPT_LENGTH;
	const auditLog = options.auditLog ?? null;
	const logger = options.logger ?? null;

	/** id → source (frozen at construction — page data never enters). */
	let registry = null;
	let registrySource = 'injected';

	async function ensureRegistry() {
		if (registry) return registry;
		if (Array.isArray(options.scripts)) {
			registry = new Map(options.scripts.map(s => [s.id, s.source]));
			return registry;
		}
		// Default inventory: the app-controlled module-level constants.
		registrySource = 'module-inventory';
		const entries = new Map();
		const register = (id, source) => {
			// Accept trusted-probe marked scripts (String objects) — the
			// registry stores the plain source text (coerced).
			const text = source instanceof String ? source.valueOf() : source;
			if (typeof text === 'string' && text.length > 0) entries.set(id, text);
		};
		const { SAFARI_DOM_EXTRACTION_SCRIPT_V2 } = await import('./inspectionScript.js');
		register('inspection:dom-extraction-v2', SAFARI_DOM_EXTRACTION_SCRIPT_V2);
		const { SAFARI_LAYOUT_SCRIPT } = await import('./layoutScript.js');
		register('layout:harvest', SAFARI_LAYOUT_SCRIPT);
		const { SAFARI_DOM_SNAPSHOT_SCRIPT, SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT, SAFARI_DOM_STRUCTURE_DIGEST_SCRIPT } = await import('./snapshotScript.js');
		register('snapshot:capture', SAFARI_DOM_SNAPSHOT_SCRIPT);
		register('snapshot:settle', SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT);
		register('snapshot:structure-digest', SAFARI_DOM_STRUCTURE_DIGEST_SCRIPT);
		const { SAFARI_A11Y_EXTRACTION_SCRIPT } = await import('./a11yExtractionScript.js');
		register('a11y:extraction', SAFARI_A11Y_EXTRACTION_SCRIPT);
		const { SAFARI_FOCUS_TRACKER_SCRIPT, SAFARI_FOCUS_TRACKER_READ_SCRIPT, SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT } = await import('./a11yKeyboard.js');
		register('a11y:focus-tracker', SAFARI_FOCUS_TRACKER_SCRIPT);
		register('a11y:focus-tracker-read', SAFARI_FOCUS_TRACKER_READ_SCRIPT);
		register('a11y:focus-tracker-cleanup', SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT);
		const { SAFARI_DYNAMIC_OBSERVER_SCRIPT, SAFARI_DYNAMIC_DISCONNECT_SCRIPT } = await import('./dynamicMonitor.js');
		register('dynamic:observer', SAFARI_DYNAMIC_OBSERVER_SCRIPT);
		register('dynamic:disconnect', SAFARI_DYNAMIC_DISCONNECT_SCRIPT);
		registry = entries;
		return registry;
	}

	async function audit(action, payload) {
		if (!auditLog || typeof auditLog.record !== 'function') return;
		try { await auditLog.record({ action, ...payload }); } catch { /* never blocks */ }
	}

	/** Static construct scan (defense in depth) — applies to trusted
	 *  scripts too: module-authored code containing eval() is still refused. */
	function scanConstructs(source) {
		for (const { pattern, reason } of FORBIDDEN_CONSTRUCTS) {
			if (pattern.test(source)) return reason;
		}
		return null;
	}

	/** Exact-source match against the registry (null id path). */
	function registryHasSource(registry, text) {
		for (const source of registry.values()) {
			if (source === text) return true;
		}
		return false;
	}

	/**
	 * Check a script for execution: registered by id, or exact source match
	 * against the registry. Unregistered source → refused (SAFARI_SCRIPT_
	 * TRUST_REFUSED, audited as script.refused... no: audit action is
	 * 'execution.refused' per the #24097 vocabulary).
	 */
	async function check(scriptId, source, { allowUnknownId = false } = {}) {
		const text = scriptSource(source);
		if (!text || text.length === 0) {
			return refused('SAFARI_SCRIPT_TRUST_EMPTY', 'The script is empty — nothing to trust.');
		}
		if (text.length > maxScriptLength) {
			return refused('SAFARI_SCRIPT_TRUST_TOO_LARGE', `Script exceeds the ${maxScriptLength}-character execution limit.`);
		}
		const construct = scanConstructs(text);
		if (construct) {
			await audit('execution.refused', { result: 'failure', reason: `forbidden construct: ${construct}`, details: { scriptId: scriptId ?? null } });
			return refused('SAFARI_SCRIPT_TRUST_FORBIDDEN_CONSTRUCT', `Script contains a forbidden construct: ${construct}.`);
		}
		if (trustMode === 'allowlist' && !allowUnknownId) {
			// PRIMARY: provenance — marked module-authored script (constant,
			// parameterized builder, or trustedProbe-built probe). Page- or
			// user-supplied code is a plain primitive and never carries the
			// module-private mark.
			if (isTrustedScript(source)) {
				return { ok: true, scriptId: scriptId ?? null };
			}
			// SECONDARY: exact-source registry (id must map to precisely this
			// source; a known id with a DIFFERENT source is a spoof attempt).
			const registered = await ensureRegistry();
			if (scriptId && registered.has(scriptId)) {
				if (registered.get(scriptId) !== text) {
					await audit('execution.refused', { result: 'failure', reason: 'script id/source mismatch', details: { scriptId } });
					return refused('SAFARI_SCRIPT_TRUST_SOURCE_MISMATCH',
						`Script id "${scriptId}" is registered, but the submitted source does not match the registered script — id spoofing is refused.`);
				}
			} else if (!registryHasSource(registered, text)) {
				await audit('execution.refused', { result: 'failure', reason: 'unregistered script', details: { scriptId: scriptId ?? null, registrySize: registered.size } });
				logger?.event?.('script-trust-refused', 'security_refused', { scriptId: scriptId ?? null });
				return refused('SAFARI_SCRIPT_TRUST_REFUSED',
					`Script is not trusted (id "${scriptId ?? 'unknown'}"): it is neither module-authored (provenance mark absent) nor registered — user- or page-supplied code is never executed.`);
			}
		}
		return { ok: true, scriptId: scriptId ?? null };
	}

	return {
		check,
		trustMode,
		registrySource,
		async registryIds() {
			const registered = await ensureRegistry();
			return [...registered.keys()];
		},
	};
}
