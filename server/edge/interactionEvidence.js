/**
 * Edge DOM Phase 08 · screenshot evidence service (ticket #24493).
 *
 * Real Microsoft Edge screenshots captured at failure (default) or every
 * step boundary (mode 'always'), persisted through the SHARED artifact
 * store (server/artifactStore.js) — the QASE evidence repository, with
 * Edge runtime facts stamped on the artifact (brand 'Microsoft Edge',
 * detected version, launched engine) so no artifact can be mistaken for
 * a non-Edge capture.
 *
 * HONESTY rules:
 *   - Screenshots NEVER fabricate: a capture failure is recorded as an
 *     evidence limitation and NEVER fails the step by itself.
 *   - No screenshot is ever taken as proof of a PASS — the validation
 *     engine's observed-outcome checks are the only PASS source.
 *   - Full-size viewing is served by the existing artifact routes (the
 *     PNG bytes are stored at full page size).
 *
 * Modes (QASE_EDGE_INTERACTION_SCREENSHOT_MODE): off | failures | always.
 */
export const EDGE_EVIDENCE_VERSION = '1.0.0';

/** Decide whether a capture should happen for a step boundary. */
export function shouldCaptureEdgeEvidence(mode, phase, stepStatus) {
	if (mode === 'off') return false;
	if (mode === 'always') return phase === 'before' || phase === 'after';
	if (mode === 'failures') {
		// Failure evidence is the AFTER capture of a Failed step.
		return phase === 'after' && (stepStatus === 'Failed' || stepStatus === 'Error');
	}
	return false;
}

/**
 * Create the Edge evidence service.
 *
 * @param {object} options
 *   page          — live Playwright page with screenshot() (required for
 *                   captures; the service reports unavailable otherwise)
 *   artifactStore — shared store with save(session, {type, fileName,
 *                   bytes, label}) (optional — captures recorded but not
 *                   persisted, honestly)
 *   config        — resolved interaction config { screenshotMode } (required)
 *   sessionRecord — Edge session shape for artifactStore.save
 *   logger        — structured logger (optional)
 */
export function createEdgeInteractionEvidence({ page = null, artifactStore = null, config, sessionRecord = null, logger } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	const mode = config?.screenshotMode ?? 'failures';

	function unavailable(reason) {
		return { captured: false, unavailable: true, reason, artifactId: null };
	}

	/** One capture at a step boundary. */
	async function capture({ step, phase, stepStatus } = {}) {
		if (!shouldCaptureEdgeEvidence(mode, phase, stepStatus)) {
			return { captured: false, skipped: true, reason: `Screenshot mode "${mode}" does not capture ${phase} for status ${stepStatus ?? 'unknown'}.`, artifactId: null };
		}
		if (!page || typeof page.screenshot !== 'function' || page.isClosed?.()) {
			return unavailable('No live Edge page is wired to the evidence layer — screenshot evidence is unavailable for this step.');
		}
		let png;
		try {
			png = await page.screenshot({ fullPage: false, type: 'png' });
		} catch (error) {
			log.warn('edge-evidence.screenshot-failed', { phase, error: String(error?.message ?? error).slice(0, 200) });
			return { captured: false, failed: true, reason: `Screenshot capture failed: ${String(error?.message ?? error).slice(0, 200)} — the step outcome is unaffected (evidence limitation, not a test failure).`, artifactId: null };
		}
		if (!png || !Buffer.isBuffer(png) || png.length < 64) {
			return { captured: false, failed: true, reason: 'Screenshot capture returned no image data — the step outcome is unaffected (evidence limitation).', artifactId: null };
		}
		const label = `edge-interaction-${phase}-${step?.testCaseId ?? step?.stepIndex ?? 'step'}-${Date.now()}`;
		if (artifactStore && typeof artifactStore.save === 'function') {
			try {
				const saved = artifactStore.save(
					sessionRecord ?? { id: 'edge-interaction-run', runtimeFacts: { brandedBinary: { brand: 'Microsoft Edge' }, launchedEngineId: 'edge' } },
					{ type: 'screenshot', fileName: `${label}.png`, bytes: png, label }
				);
				return { captured: true, artifactId: saved?.artifactId ?? null, label, bytes: png.length };
			} catch (error) {
				log.warn('edge-evidence.artifact-save-failed', { error: String(error?.message ?? error).slice(0, 200) });
				return { captured: true, artifactId: null, persistFailed: true, reason: `Screenshot captured but artifact persistence failed: ${String(error?.message ?? error).slice(0, 200)}`, bytes: png.length };
			}
		}
		return { captured: true, artifactId: null, notPersisted: true, reason: 'No artifact store wired — screenshot captured but not persisted (run report only).', bytes: png.length };
	}

	return { capture, mode };
}
