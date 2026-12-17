/**
 * Safari DOM Intelligence Engine — Phase 08 · screenshot evidence
 * service (ticket #24036; Prompt 08 §10/§11 evidence).
 *
 * Screenshot modes (QASE_SAFARI_INTERACTION_SCREENSHOT_MODE):
 *   off      — never capture
 *   failures — capture after Failed/Error steps (default)
 *   always   — before AND after every step
 *
 * HONESTY rules:
 *   - Screenshot failure NEVER fails a test by itself (Prompt §11) —
 *     the failure is recorded as an evidence limitation.
 *   - No screenshot is ever fabricated: an unavailable facade reports
 *     { unavailable: true } with the honest reason.
 *   - Evidence references (artifact ids) are carried on step records;
 *     the artifacts store is the persistence seam (no inline base64 in
 *     step records beyond what the facade returns).
 */
import { maskRecordFragment } from './interactionLog.js';

/** Decide whether a capture should happen for a step boundary. */
export function shouldCapture(mode, phase, stepStatus) {
	if (mode === 'off') return false;
	if (mode === 'always') return phase === 'before' || phase === 'after';
	if (mode === 'failures') {
		// Failure evidence is the AFTER capture of a Failed/Error step.
		// A 'before' phase is intentionally NOT captured in this mode: the
		// run layer may call with 'before' before dispatching, but in
		// failures mode that call is a deliberate no-op (skipped:true).
		return phase === 'after' && (stepStatus === 'Failed' || stepStatus === 'Error');
	}
	return false;
}

/**
 * Create the evidence service.
 *
 * @param {object} options
 *   facade       — page facade with screenshot() (optional — absent ⇒
 *                  honest unavailable records)
 *   artifactStore — store with save(session, { type, label, bytes,
 *                  contentType, identity }) (optional — absent ⇒ the
 *                  capture is recorded but not persisted)
 *   config       — resolved interaction config (screenshotMode)
 *   sessionRecord — run-session shape for artifactStore.save
 *   logger       — structured logger (optional)
 */
export function createSafariInteractionEvidence({ facade = null, artifactStore = null, config = null, sessionRecord = null, logger = null } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	const mode = config?.screenshotMode ?? 'failures';

	function unavailable(reason) {
		return { captured: false, unavailable: true, reason, artifactId: null };
	}

	/**
	 * Capture one screenshot for a step boundary.
	 * @returns {Promise<{captured, artifactId?, reason?, unavailable?}>}
	 */
	async function capture({ step, phase, stepStatus, runId }) {
		if (!shouldCapture(mode, phase, stepStatus)) {
			return { captured: false, skipped: true, reason: `screenshot mode "${mode}" does not capture ${phase} for status ${stepStatus ?? 'unknown'}`, artifactId: null };
		}
		if (!facade || typeof facade.screenshot !== 'function') {
			return unavailable('No page facade with screenshot() is wired to the interaction evidence layer — screenshot evidence is not available for this step.');
		}
		let png;
		try {
			png = await facade.screenshot();
		} catch (error) {
			log.warn('interaction-evidence.screenshot-failed', { phase, error: String(error?.message ?? error).slice(0, 200) });
			// Prompt §11: screenshot failure never fails a test by itself.
			return { captured: false, failed: true, reason: `Screenshot capture failed: ${String(error?.message ?? error).slice(0, 200)} — the step outcome is unaffected (evidence limitation, not a test failure).`, artifactId: null };
		}
		if (!png || typeof png !== 'string' || png.length < 64) {
			return { captured: false, failed: true, reason: 'Screenshot capture returned no image data — the step outcome is unaffected (evidence limitation).', artifactId: null };
		}
		const label = `safari-interaction-${phase}-${step?.testCaseId ?? step?.stepIndex ?? 'step'}-${Date.now()}`;
		// Persist through the artifact seam when available; the record
		// carries the artifact reference, never the image inline.
		if (artifactStore && typeof artifactStore.save === 'function') {
			try {
				const saved = artifactStore.save(
					sessionRecord ?? { id: runId ?? 'interaction-run', runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					{
						type: 'screenshot',
						label,
						bytes: Buffer.from(png, 'base64'),
						contentType: 'image/png',
						identity: { browser: 'Safari', launchedEngine: 'safari' },
						meta: maskRecordFragment({ phase, testCaseId: step?.testCaseId ?? null, stepStatus: stepStatus ?? null, runId: runId ?? null }),
					}
				);
				return { captured: true, artifactId: saved?.artifactId ?? null, label, bytes: png.length };
			} catch (error) {
				log.warn('interaction-evidence.artifact-save-failed', { error: String(error?.message ?? error).slice(0, 200) });
				// The capture succeeded; persistence failed — honest record,
				// never a test failure.
				return { captured: true, artifactId: null, persistFailed: true, reason: `Screenshot captured but artifact persistence failed: ${String(error?.message ?? error).slice(0, 200)}`, bytes: png.length };
			}
		}
		return { captured: true, artifactId: null, notPersisted: true, reason: 'No artifact store wired — screenshot captured but not persisted (session-summary only).', bytes: png.length };
	}

	return { capture, mode };
}
