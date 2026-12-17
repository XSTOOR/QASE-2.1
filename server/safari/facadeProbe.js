/**
 * Safari DOM Intelligence Engine — Phase 08 · facade probe unwrapping
 * (ticket #24034).
 *
 * Normalizes results of facade.evaluate for in-page probe scripts:
 *   - Real Safari WebDriver (selenium executeScript) returns the probe
 *     object DIRECTLY.
 *   - Test drivers (PLAYWRIGHT-WEBKIT-AS-W3C) return a selenium-style
 *     envelope { ok, status, value: <probe> }.
 *
 * The discriminator is the envelope's `status` field — in-page probe
 * objects never carry one. Unwrapping never fabricates a value: an
 * envelope without a value yields null (callers treat null as a failed
 * probe, honestly).
 */
export function unwrapFacadeProbe(raw) {
	if (raw && typeof raw === 'object' && typeof raw.status === 'string') {
		if ('value' in raw) return raw.value ?? null;
		if ('data' in raw) return raw.data?.value ?? null;
		// A status-bearing envelope without a value/data key yields null —
		// the caller treats it as a failed probe and polls on. Returning the
		// envelope itself would leak the falsified envelope into
		// lastObserved.
		return null;
	}
	return raw ?? null;
}
