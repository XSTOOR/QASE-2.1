/**
 * Safari DOM Intelligence Engine — capability detection foundation
 * (Safari 00 ticket #23197; Prompt 00 Phase 04).
 *
 * Detect BEFORE executing any browser-specific operation. The 13 capability
 * areas from Prompt 00 Phase 04, each resolved to an honest capability
 * report (level full/partial/none + limitation + affected operation +
 * alternative + status). Chrome capabilities are NEVER assumed for Safari:
 * detection only claims what the environment/driver actually reports, and
 * the static registry records the known safaridriver restrictions.
 *
 * withCapability() is the enforcement gate: operations run only when
 * supported; otherwise a structured capability_unsupported result with
 * limitation + alternative is returned. NEVER silently skipped.
 */
import { safariResult } from './errors.js';
import { validateCapabilityReport } from './contracts.js';

/** The 13 capability areas (Prompt 00 Phase 04). */
export const SAFARI_CAPABILITY_IDS = Object.freeze([
	'browser_identity',
	'operating_system',
	'webdriver_support',
	'javascript_execution',
	'dom_inspection',
	'screenshot_viewport',
	'screenshot_full_page',
	'iframe_access',
	'shadow_dom_open',
	'network_monitoring',
	'console_runtime_monitoring',
	'accessibility_inspection',
	'session_management'
]);

/**
 * Static registry of known Safari/safaridriver restrictions — grounded in
 * W3C WebDriver capabilities, not in Chromium assumptions. Every
 * unsupported/restricted capability carries the limitation, the affected
 * QASE operation, and the supported alternative where one exists.
 */
export const SAFARI_CAPABILITY_LIMITATIONS = Object.freeze({
	webdriver_support: Object.freeze({
		limitation: 'safaridriver exists only on macOS; a remote macOS W3C WebDriver endpoint is required on other hosts.',
		affectedOperation: 'All Safari automation.',
		alternative: 'Remote macOS W3C WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL).'
	}),
	screenshot_full_page: Object.freeze({
		limitation: 'safaridriver/W3C WebDriver has no native full-page screenshot command (Take Screenshot is viewport-only).',
		affectedOperation: 'Full-page screenshot capture for evidence (Chrome uses CDP captureBeyondViewport).',
		alternative: 'Viewport scroll-and-stitch composition via scripted scrolling + per-viewport W3C screenshots, where the page permits it; otherwise record the limitation honestly.'
	}),
	network_monitoring: Object.freeze({
		limitation: 'Safari does not support the Chrome DevTools Protocol Network domain; W3C WebDriver has no network interception/monitoring API. Network observation is limited to in-page JavaScript collectors (Resource Timing + PerformanceObserver + fetch/XHR instrumentation) — request/response details the page cannot observe (proxy-level, header-level for opaque responses) are honestly not observable.',
		affectedOperation: 'slow-network executor emulation and CDP network monitoring (server/qa/executors.js slow_network path).',
		alternative: 'JavaScript-injected collectors (PerformanceObserver, Resource Timing, fetch/XHR wrapping) evaluated in the page via executeScript — IMPLEMENTED as the Phase 10 in-page collector (server/runtime/inPageCollector.js) and wired through the in-page-webdriver facade provider.'
	}),
	console_runtime_monitoring: Object.freeze({
		limitation: 'Safari has no CDP Runtime/Log domain access; console messages are not natively streamed by W3C WebDriver.',
		affectedOperation: 'CDP consoleTail / runtimeDiagnostics monitoring during QA runs.',
		alternative: 'JavaScript-injected console/error collectors installed via executeScript at session start and read back periodically.'
	}),
	iframe_access: Object.freeze({
		limitation: 'Cross-origin iframes are protected by browser security policy; script execution into cross-origin frames is restricted by the browser.',
		affectedOperation: 'DOM inspection of cross-origin iframe content (server/dom/frames.js paths).',
		alternative: "Same-origin iframe enumeration and inspection; cross-origin frames recorded as restricted (matches the Chrome engine's own honest RESTRICTED status)."
	}),
	shadow_dom_open: Object.freeze({
		limitation: 'Only open shadow DOM is inspectable via in-page JavaScript; closed shadow roots are inaccessible by design.',
		affectedOperation: 'DOM inspection of shadow DOM trees (server/dom/shadow.js paths).',
		alternative: 'Open shadow DOM inspection via in-page script (mirrors the Chrome engine behavior); closed roots reported as restricted.'
	}),
	accessibility_inspection: Object.freeze({
		limitation: 'The CDP Accessibility.getFullAXTree enrichment is Chromium-only; no CDP on Safari.',
		affectedOperation: 'Accessibility tree enrichment (server/qa/accessibility/a11yTree.js CDP path).',
		alternative: 'axe-core injection via addScriptTag + evaluate — the browser-agnostic path QASE already uses as its primary a11y engine.'
	})
});

/**
 * Detect Safari capabilities for the current environment/connection.
 *
 * Honesty rules:
 *  - No endpoint configured → environment-level statuses, capabilities marked
 *    level 'none' + environment status (never assumed 'full').
 *  - Live endpoint → claim exactly what W3C WebDriver + JS DOM APIs guarantee
 *    by contract; the static registry restrictions apply on top.
 *
 * @param {object} [options]
 * @param {object} [options.endpoint]  Live endpoint probe: { connected: boolean, browserVersion?, os? }.
 * @param {object} [options.env]       Injected environment.
 * @returns {{ reports: object[], overallStatus: string }}
 */
export function detectSafariCapabilities(options = {}) {
	const env = options.env ?? process.env;
	const endpoint = options.endpoint ?? null;
	const connected = Boolean(endpoint?.connected);
	const webdriverUrl = (env.QASE_SAFARI_WEBDRIVER_URL ?? '').trim();

	// No endpoint at all — environment-level honesty, no fabricated capabilities.
	if (!connected && !webdriverUrl) {
		const reason = process.platform === 'darwin'
			? 'No WebDriver endpoint configured on this macOS host (QASE_SAFARI_WEBDRIVER_URL unset).'
			: 'This host is not macOS and no remote WebDriver endpoint is configured — real Safari automation cannot run here.';
		const reports = SAFARI_CAPABILITY_IDS.map(capability => validateCapabilityReport({
			capability,
			level: 'none',
			supported: false,
			limitation: reason,
			affectedOperation: 'All Safari operations',
			status: 'environment_not_available'
		}));
		return { reports, overallStatus: 'environment_not_available' };
	}

	// Endpoint configured but not connected.
	if (!connected) {
		const reports = SAFARI_CAPABILITY_IDS.map(capability => validateCapabilityReport({
			capability,
			level: 'none',
			supported: false,
			limitation: 'A WebDriver endpoint is configured but no live session was established (connect failed or was not attempted).',
			affectedOperation: 'All Safari operations',
			status: 'connection_failed'
		}));
		return { reports, overallStatus: 'connection_failed' };
	}

	// Live session: claim exactly what W3C WebDriver + JS DOM APIs guarantee.
	const full = (capability) => validateCapabilityReport({ capability, level: 'full', supported: true, status: 'ready_for_next_phase' });
	const limited = (capability, level, status) => {
		const limitationRecord = SAFARI_CAPABILITY_LIMITATIONS[capability];
		return validateCapabilityReport({
			capability,
			level,
			supported: level !== 'none',
			...(limitationRecord ? {
				limitation: limitationRecord.limitation,
				affectedOperation: limitationRecord.affectedOperation,
				alternative: limitationRecord.alternative
			} : {}),
			status
		});
	};

	const reports = [
		full('browser_identity'),
		full('operating_system'),
		full('webdriver_support'),
		full('javascript_execution'),
		full('dom_inspection'),
		full('screenshot_viewport'),
		limited('screenshot_full_page', 'partial', 'partially_supported'),
		limited('iframe_access', 'partial', 'partially_supported'),
		limited('shadow_dom_open', 'partial', 'partially_supported'),
		limited('network_monitoring', 'partial', 'partially_supported'),
		limited('console_runtime_monitoring', 'partial', 'partially_supported'),
		limited('accessibility_inspection', 'partial', 'partially_supported'),
		full('session_management')
	];

	return { reports, overallStatus: 'ready_for_next_phase' };
}

/**
 * Enforcement gate: run `op` only when `reports` shows the capability
 * supported; otherwise return a structured capability_unsupported result
 * carrying the limitation + alternative. NEVER silently skip.
 *
 * @param {object[]} reports  Capability report list (from detectSafariCapabilities).
 * @param {string} capability Capability id to gate on.
 * @param {() => any} op       Operation to run when supported.
 * @returns {Promise<object>} SafariAdapterResult shape.
 */
export async function withCapability(reports, capability, op) {
	const report = (reports ?? []).find(r => r.capability === capability);
	if (!report) {
		return safariResult('capability_unsupported', {
			reason: `Capability "${capability}" is not in the capability report — refusing to run without detection (never silent).`,
			data: { capability, limitation: 'Capability detection did not evaluate this capability.', affectedOperation: capability }
		});
	}
	if (!report.supported) {
		return safariResult('capability_unsupported', {
			reason: `Capability "${capability}" is unsupported: ${report.limitation ?? 'no limitation recorded'}`,
			data: {
				capability,
				limitation: report.limitation,
				affectedOperation: report.affectedOperation,
				alternative: report.alternative
			}
		});
	}
	const value = await Promise.resolve().then(op);
	return { ok: true, status: report.level === 'partial' ? 'partially_supported' : 'initialized', data: { value } };
}
