/**
 * Safari DOM Intelligence Engine — screenshot capture & evidence adapter
 * (Safari 00 ticket #23198; Prompt 00 Phase 08).
 *
 * Viewport screenshots via W3C Take Screenshot, saved through the EXISTING
 * artifactStore (the same evidence pipeline as Chrome) with honest Safari
 * identity in the sidecar. Full-page capture is attempted only when
 * capability detection supports it — safaridriver has no native full-page
 * command, so it is honestly reported as partially supported with the
 * scroll-and-stitch alternative documented.
 *
 * Honesty contract: ONLY actual Safari browser screenshots become Safari
 * evidence. Chrome screenshots or sample images are never substituted; when
 * no live session exists, capture returns an honest unavailable status and
 * no artifact is written.
 */
import { safariResult } from './errors.js';
import { withCapability } from './capabilities.js';
import { createSafariLogger } from './logging.js';

/**
 * @param {object} options
 * @param {object} options.facade        Safari page facade (screenshot()).
 * @param {object} options.artifactStore Existing QASE artifact store.
 * @param {object} [options.capabilityReports] Capability report list for gating.
 * @param {object} [options.logger]
 */
export function createSafariScreenshotAdapter(options = {}) {
	const facade = options.facade;
	const artifactStore = options.artifactStore;
	const capabilityReports = options.capabilityReports ?? [];
	const logger = options.logger ?? createSafariLogger();
	if (!facade) throw new TypeError('createSafariScreenshotAdapter requires a page facade.');
	if (!artifactStore?.save) throw new TypeError('createSafariScreenshotAdapter requires the existing artifact store (save()).');

	/**
	 * Capture a viewport screenshot and persist it as Safari evidence.
	 * @param {object} session QASE session object (id + runtimeFacts identity).
	 */
	async function captureViewport(session, { label = 'safari-viewport' } = {}) {
		if (!session?.id) {
			return safariResult('initialization_failed', { reason: 'A valid session id is required to save evidence.' });
		}
		const captured = await withCapability(capabilityReports, 'screenshot_viewport', () => facade.screenshot());
		if (!captured.ok) {
			logger.event('screenshot.unavailable', captured.status, { error: captured.reason });
			return captured; // honest unavailable — no artifact written, nothing fabricated
		}
		// Facade/W3C shape: { ok, status, value } (or the raw base64 string).
		const w3cPayload = captured.data.value;
		const raw = w3cPayload && typeof w3cPayload === 'object' ? w3cPayload.value : w3cPayload;
		const buffer = toPngBuffer(raw);
		if (!buffer?.length) {
			return safariResult('initialization_failed', { reason: 'Safari WebDriver returned an empty screenshot payload — no evidence written.' });
		}
		const saved = saveArtifact(session, buffer, {
			type: 'screenshot',
			fileName: `safari-viewport-${Date.now()}.png`,
			label
		});
		logger.event('screenshot.saved', 'initialized', { artifactId: saved.artifactId, bytes: buffer.length });
		return safariResult('initialized', { data: saved });
	}

	/**
	 * Full-page capture: capability-gated. safaridriver has no native
	 * full-page command — the capability is 'partial' with the documented
	 * limitation; the honest implementation for initialization records the
	 * limitation and captures the viewport instead ONLY when the caller
	 * passes allowViewportFallback (explicit, never silent).
	 */
	async function captureFullPage(session, { label = 'safari-fullpage', allowViewportFallback = false } = {}) {
		const report = capabilityReports.find(r => r.capability === 'screenshot_full_page');
		const limitation = report?.limitation ?? 'safaridriver/W3C WebDriver has no native full-page screenshot command.';
		const alternative = report?.alternative ?? 'Viewport scroll-and-stitch composition.';

		if (!report || report.level === 'none') {
			return safariResult('capability_unsupported', {
				reason: `Full-page screenshot is not supported on this Safari environment: ${limitation}`,
				data: { limitation, affectedOperation: 'captureFullPage', alternative }
			});
		}
		if (!allowViewportFallback) {
			// Initialization-level contract: record the partial limitation; the
			// scroll-and-stitch implementation is a later authorized phase.
			return safariResult('partially_supported', {
				reason: `Full-page capture is partially supported: ${limitation} The viewport fallback is opt-in (allowViewportFallback) so a viewport shot is never silently substituted for a full-page capture.`,
				data: { limitation, affectedOperation: 'captureFullPage', alternative }
			});
		}
		return captureViewport(session, { label: `${label}-viewport-fallback` });
	}

	/** Write through the EXISTING artifact store with Safari identity. */
	function saveArtifact(session, buffer, meta) {
		const safariSession = {
			...session,
			runtimeFacts: {
				...(session.runtimeFacts ?? {}),
				launchedEngineId: 'safari',
				brandedBinary: { ...(session.runtimeFacts?.brandedBinary ?? {}), brand: 'Safari', detectedVersion: session.runtimeFacts?.brandedBinary?.detectedVersion ?? '' }
			}
		};
		return artifactStore.save(safariSession, { ...meta, bytes: buffer });
	}

	/** W3C returns base64 PNG strings; normalize to Buffer. */
	function toPngBuffer(raw) {
		if (Buffer.isBuffer(raw)) return raw;
		if (typeof raw === 'string') {
			const base64 = raw.replace(/^data:image\/png;base64,/, '');
			try { return Buffer.from(base64, 'base64'); } catch { return null; }
		}
		return null;
	}

	return { captureViewport, captureFullPage };
}
