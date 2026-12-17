/**
 * Safari DOM run provenance (Phase 13 S3, #23582).
 *
 * Honors the spec's browser-specific metadata rule: never require
 * Safari-specific metadata from Chrome executions or vice versa; display
 * unavailable information as unavailable instead of inventing values.
 *
 * Pure derivation from EXISTING session state (environmentSnapshot,
 * runtimeFacts, engine, domIntelligence) — no new transport, no new
 * persistence. The phase-level status projection maps the orchestrator's
 * honest module vocabulary to the Phase 13 display vocabulary (9 states),
 * status determined by actual validation results, never process completion.
 */

/** Spec §2.4 display vocabulary — 9 states, frozen. */
export const SAFARI_PHASE_DISPLAY_STATUSES = Object.freeze([
	'Not Started', 'Queued', 'Running', 'Passed', 'Failed',
	'Partially Completed', 'Skipped', 'Cancelled', 'Completed with Warnings'
]);

/** Orchestration/orchestrator terminal/live vocabulary → display status. */
const MODULE_STATUS_TO_DISPLAY = {
	pending: 'Queued',
	running: 'Running',
	completed: 'Passed',
	'partially completed': 'Partially Completed',
	failed: 'Failed',
	skipped: 'Skipped',
	cancelled: 'Cancelled'
};

/** Warnings demote a completed module to Completed with Warnings. */
function displayStatusFor(module, runInterrupted) {
	const raw = String(module?.status ?? 'pending');
	if (raw === 'completed' && (module.reason || (module.limitations ?? []).length)) return 'Completed with Warnings';
	if (runInterrupted && (raw === 'pending' || raw === 'running')) return 'Cancelled';
	return MODULE_STATUS_TO_DISPLAY[raw] ?? 'Not Started';
}

/**
 * Project the session's DOM Intelligence module summaries (live or final,
 * already streamed through the existing runStore/SSE channel) into the
 * spec's phase-level display table: phases 03-12 with 9-state statuses.
 * Returns null when the session has no DOM Intelligence data — the
 * workspace renders exactly as before (no invented rows).
 */
export function safariPhaseStatuses(session) {
	const dom = session?.hybrid?.domIntelligence ?? session?.domIntelligence;
	if (!dom || !Array.isArray(dom.modules) || dom.modules.length === 0) return null;
	const runInterrupted = ['error', 'interrupted'].includes(String(session?.status ?? ''));
	return dom.modules.map((module) => ({
		moduleId: module.id,
		status: displayStatusFor(module, runInterrupted),
		reason: module.reason ?? null
	}));
}

/**
 * Browser metadata per §2.12: Safari-specific fields where recorded, honest
 * `unavailable` markers otherwise; Chrome executions keep today's metadata
 * shape untouched. All values derive from existing session facts — never
 * invented.
 */
export function safariBrowserMetadata(session) {
	const env = session?.environmentSnapshot ?? null;
	const facts = session?.runtimeFacts ?? null;
	const engine = facts?.launchedEngineId || session?.engine || null;
	const isSafariSelection = env?.browserCode === 'safari' || engine === 'webkit';
	const support = env?.browserSupport ?? null;
	const realSafari = Boolean(support?.realSafari);
	const unavailable = (value) => (value === undefined || value === null || value === '' ? 'unavailable' : value);
	return {
		browserName: env?.browser ?? (engine === 'webkit' ? 'Safari (engine label)' : unavailable(env?.browser)),
		browserVersion: unavailable(facts?.browserVersion ?? env?.browserVersion),
		engineId: engine ?? 'unavailable',
		webdriverStatus: isSafariSelection
			? (realSafari ? 'connected (remote macOS WebDriver endpoint)' : 'unavailable — engine-equivalent WebKit path')
			: null,
		operatingSystem: unavailable(env?.os ?? facts?.platform),
		osVersion: unavailable(env?.osVersion),
		viewport: facts?.viewport ? `${facts.viewport.width}×${facts.viewport.height}` : 'unavailable',
		devicePixelRatio: unavailable(facts?.devicePixelRatio),
		sessionId: session?.runtimeFacts?.sessionId ?? session?.id ?? 'unavailable',
		targetUrl: session?.targetUrl ?? 'unavailable',
		executionId: session?.domIntelligence?.executionId ?? session?.id ?? 'unavailable',
		startedAt: session?.startedAt ?? 'unavailable',
		completedAt: session?.completedAt ?? 'unavailable',
		safariProvenance: isSafariSelection
			? (realSafari ? 'REAL Safari via WebDriver' : 'Engine-equivalent WebKit (not branded Safari)')
			: null
	};
}
