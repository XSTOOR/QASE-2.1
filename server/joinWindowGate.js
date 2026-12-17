/**
 * #19388 · pure gate for the meeting-link join-execution window.
 * Extracted from browserBridge.js so the security-relevant gating logic is
 * unit-testable without a browser. browserBridge wires this into its network
 * policy: while the window is open, the app's own join requests (token POST,
 * media-server signaling) pass the read-only write gate; everything else
 * (especially top-level navigation) stays blocked.
 *
 * Bounds: fixed duration and request budget; a single open() per join click
 * (the bridge enforces the one-shot guest-join grant).
 */
export function joinWindowGate(targetOrigin, { durationMs = 30000, requestBudget = 40 } = {}) {
	let origin = null;
	try { origin = new URL(targetOrigin).origin; } catch { origin = null; }
	const state = { open: false, until: 0, budget: 0 };
	return {
		open() {
			state.open = true;
			state.until = Date.now() + durationMs;
			state.budget = requestBudget;
		},
		isOpen: () => state.open,
		allows(request) {
			if (!state.open) return false;
			if (Date.now() > state.until || state.budget <= 0) {
				state.open = false;
				return false;
			}
			let requestOrigin = null;
			try { requestOrigin = new URL(request.url()).origin; } catch { return false; }
			if (request.isNavigationRequest?.()) return false;
			state.budget -= 1;
			// Same-origin always passes; cross-origin only non-GET signaling
			// (the media server). The browser policy still vets destinations.
			return requestOrigin === origin || !['GET', 'HEAD', 'OPTIONS'].includes(request.method());
		}
	};
}
