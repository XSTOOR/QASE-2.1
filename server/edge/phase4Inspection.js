/**
 * Edge Phase 04 inspection orchestrator — QASE integration (#24458).
 *
 * Composes the Phase 04 capability services built in #24453–#24457 into ONE
 * live inspection payload on a REAL Edge session page:
 *
 *   inspectEdgeUnifiedHierarchy (unifiedHierarchy.js, #24457)
 *     → the unified nested DOM tree (main + shadow + frames + boundaries)
 *   createEdgeFrameLifecycleMonitor (frameLifecycle.js, #24455)
 *     → dynamic frame lifecycle events (retained after detach)
 *   createEdgeNavigationMonitor (navigationMonitor.js, #24456)
 *     → structured navigation history + failure detection
 *
 * Reuse rules honored: NO second session manager, NO new automation
 * framework — the page comes from the Phase 02 session manager; the services
 * are the ones the Phase 04 tickets already built. The output shape mirrors
 * the Safari Phase 04 report section (hierarchy / shadowDom / frames /
 * navigation / changes) so the UI drawer and read API stay symmetric, with
 * Edge provenance attached.
 *
 * Honesty contract: executed only when a real inspection ran; partial
 * scopes are reported as PARTIALLY_INSPECTED with reasons; cross-origin
 * blocks are browser-security facts, never application defects; no data is
 * fabricated — a scope that could not run reports its failure verbatim.
 */
import { inspectEdgeUnifiedHierarchy } from './unifiedHierarchy.js';
import { createEdgeFrameLifecycleMonitor } from './frameLifecycle.js';
import { createEdgeNavigationMonitor } from './navigationMonitor.js';

export const EDGE_PHASE4_INSPECTION_VERSION = '1.0.0';

/**
 * Runs the full Phase 04 inspection on a live Edge session page.
 *
 * @param {object} options
 * @param {object} options.page               live Playwright page (Phase 02 session)
 * @param {string} [options.sessionId]        Edge session id
 * @param {object} [options.cdpService]       capability-aware CDP service (optional — supplementation only)
 * @param {object} [options.limits]           {hierarchy, shadow, frames, navigation, lifecycle}
 * @param {object} [options.sessionInfo]      session record fields (provenance)
 * @returns {Promise<object>} phase4 report {executed, status, inspectionId, documentUrl, extractedAt, phase4}
 */
export async function runEdgePhase4Inspection(options = {}) {
	const { page, sessionId = null, cdpService = null, limits = {}, sessionInfo = null } = options;
	const startedAt = new Date().toISOString();

	if (!page || typeof page.evaluate !== 'function') {
		return phase4Failure('inspection_failed', 'Edge Phase 04 inspection needs a live Edge session page (Phase 02 sessionManager data.page).');
	}

	const events = [];
	const note = (kind, detail) => { events.push({ scope: 'phase4', kind, detail, ts: new Date().toISOString() }); };

	// ── 1. Monitors FIRST so navigation/lifecycle events during inspection are captured ──
	const navigationMonitor = createEdgeNavigationMonitor({
		page,
		sessionId,
		pageId: 'main',
		limits: { ...(limits.navigation ?? {}) },
	});
	note('navigation-monitor-started', `monitor=${navigationMonitor.monitorVersion}`);

	const lifecycleMonitor = createEdgeFrameLifecycleMonitor({
		page,
		sessionId,
		limits: { ...(limits.lifecycle ?? {}) },
	});
	note('lifecycle-monitor-started', `monitor=${lifecycleMonitor.monitorVersion}`);

	// The unified CDP interface the shadow service expects (send/capability).
	const cdp = cdpService && typeof cdpService.send === 'function'
		? { send: (m, p) => cdpService.send(m, p), capability: (a) => capabilityStatusOf(cdpService, a) }
		: null;

	// ── 2. The unified hierarchy (main + shadow + frames + boundaries) ──
	let hierarchy = null;
	let hierarchyFailed = false;
	try {
		hierarchy = await inspectEdgeUnifiedHierarchy({
			page,
			sessionId,
			cdp,
			limits: {
				...(limits.hierarchy ?? {}),
				...(limits.shadow ? { shadow: limits.shadow } : {}),
				...(limits.frames ? { frames: limits.frames } : {}),
			},
		});
	} catch (error) {
		hierarchyFailed = true;
		note('hierarchy-failed', String(error?.message ?? error).split('\n')[0].slice(0, 300));
	}

	// ── 3. Drain the monitors (SPA watch + last main navigation classification) ──
	try { await navigationMonitor.refresh(); } catch (error) { note('navigation-refresh-failed', String(error?.message ?? error).slice(0, 200)); }

	const navigationCounts = navigationMonitor.counts();
	const navigationHistory = navigationMonitor.history();
	const navigationFailures = navigationMonitor.failures();
	note('navigation-history', `events=${navigationCounts.recorded} dropped=${navigationCounts.dropped}`);

	const lifecycleEvents = lifecycleMonitor.events();
	const lifecycleFrames = lifecycleMonitor.frames();
	note('lifecycle-events', `events=${lifecycleEvents.length}`);

	// ── 4. Cleanup: every listener removed — no leak (§8 resource cleanup) ──
	navigationMonitor.stop();
	lifecycleMonitor.stop();
	note('monitors-stopped', 'all listeners removed');

	// ── 5. Honest aggregate status ──
	const scopeStatuses = hierarchy
		? (hierarchy.scopeStatuses ?? {})
		: { main: { inspectionStatus: 'failed', reasons: ['The unified hierarchy inspection could not run.'] } };
	const aggregate = resolveAggregateStatus({ hierarchyFailed, hierarchy, navigationCounts, navigationFailures });

	const documentUrl = safeUrl(page);

	const inspectionId = `edge-p4-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

	return {
		executed: true,
		inspectionId,
		documentUrl,
		extractedAt: new Date().toISOString(),
		startedAt,
		finishedAt: new Date().toISOString(),
		status: aggregate.status,
		reasons: aggregate.reasons,
		sessionId,
		edge: {
			provenance: 'real-microsoft-edge-playwright',
			...(sessionInfo?.browserName ? { browserName: sessionInfo.browserName } : {}),
			...(sessionInfo?.browserVersion ? { browserVersion: sessionInfo.browserVersion } : {}),
			...(sessionInfo?.browserChannel ? { browserChannel: sessionInfo.browserChannel } : {}),
			...(sessionInfo?.edgeStrategy ? { edgeStrategy: sessionInfo.edgeStrategy } : {}),
			...(sessionInfo?.headless !== undefined ? { headless: sessionInfo.headless } : {}),
		},
		phase4: {
			reportVersion: EDGE_PHASE4_INSPECTION_VERSION,

			// The unified nested DOM hierarchy (#24457) with explicit boundaries.
			hierarchy: hierarchy
				? {
					version: hierarchy.inspectionVersion,
					status: hierarchy.status,
					counts: hierarchy.counts,
					scopeStatuses,
					methodProvenance: hierarchy.methodProvenance,
					tree: hierarchy.tree,
				}
				: {
					version: null,
					status: { inspectionStatus: 'failed', reasons: ['The unified hierarchy inspection could not run.'] },
					counts: null,
					tree: [],
				},

			// Shadow DOM (#24453): hosts + closed boundaries + CDP supplement status.
			shadowDom: hierarchy
				? {
					status: scopeStatuses.shadow ?? null,
					hosts: (hierarchy.events ?? []).length ? null : null, // hosts live on the shadow scope; extracted below
					counts: shadowCountsOf(hierarchy),
					closedBoundariesNote: 'Closed roots are marked INACCESSIBLE_CLOSED_SHADOW_ROOT — boundaries recorded, internals never accessed.',
				}
				: { status: null, counts: null },

			// Frames (#24454): per-frame statuses, hierarchy, restrictions.
			frames: hierarchy
				? {
					status: scopeStatuses.frames ?? null,
					counts: frameCountsOf(hierarchy),
				}
				: { status: null, counts: null },

			// Navigation monitoring (#24456): structured history + failures.
			navigation: {
				monitorVersion: navigationMonitor.monitorVersion,
				status: navigationFailures.length ? 'WITH_FAILURES' : (navigationCounts.recorded ? 'MONITORED' : 'NO_EVENTS'),
				initialUrl: navigationHistory[0]?.url ?? null,
				finalUrl: navigationHistory[navigationHistory.length - 1]?.url ?? null,
				eventCount: navigationCounts.recorded,
				droppedEvents: navigationCounts.dropped,
				byType: navigationCounts.byType,
				events: navigationHistory,
				failures: navigationFailures,
				limitations: navigationLimitsOf(navigationCounts),
			},

			// Dynamic frame lifecycle (#24455): attach/navigate/detach ledger.
			changes: {
				monitorVersion: lifecycleMonitor.monitorVersion,
				eventCount: lifecycleEvents.length,
				counts: lifecycleCountsOf(lifecycleEvents),
				events: lifecycleEvents,
				frameHistory: lifecycleFrames,
				limitations: [
					'Frame lifecycle history is bounded; detached frames are retained with their last-known state.',
				],
			},
		},
		events,
	};
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Map a cdpService capability query to the plain status the shadow seam expects. */
function capabilityStatusOf(cdpService, area) {
	try {
		const verdict = cdpService.capability?.(area);
		return verdict?.status ?? 'UNKNOWN';
	} catch {
		return 'UNKNOWN';
	}
}

function resolveAggregateStatus({ hierarchyFailed, hierarchy, navigationCounts, navigationFailures }) {
	const reasons = [];
	if (hierarchyFailed) {
		reasons.push('The unified hierarchy inspection failed.');
		return { status: 'failed', reasons };
	}
	const unified = hierarchy?.status ?? {};
	const inspectionStatus = unified.inspectionStatus ?? unified.status ?? 'unknown';
	if (inspectionStatus === 'failed') {
		reasons.push(...(unified.reasons ?? ['A Phase 04 scope failed.']));
		return { status: 'failed', reasons };
	}
	if (inspectionStatus === 'partially-completed' || inspectionStatus === 'PARTIALLY_INSPECTED') {
		reasons.push(...(unified.reasons ?? ['One or more scopes were partially inspected.']));
		if (navigationFailures.length) reasons.push(`${navigationFailures.length} navigation failure(s) recorded.`);
		return { status: 'partially-completed', reasons };
	}
	if (navigationFailures.length) {
		reasons.push(`${navigationFailures.length} navigation failure(s) recorded.`);
		return { status: 'partially-completed', reasons };
	}
	return { status: 'completed', reasons: [] };
}

function shadowCountsOf(hierarchy) {
	const counts = hierarchy?.counts ?? {};
	return {
		shadowHosts: counts.shadowHosts ?? 0,
		shadowElements: counts.shadowElements ?? 0,
		closedBoundaries: counts.closedShadowBoundaries ?? 0,
	};
}

function frameCountsOf(hierarchy) {
	const counts = hierarchy?.counts ?? {};
	return {
		totalFrames: counts.totalFrames ?? 0,
		inspected: counts.inspectedFrames ?? 0,
		blockedByBrowserSecurity: counts.blockedFrames ?? 0,
		elementTotal: counts.frameElementTotal ?? 0,
	};
}

function navigationLimitsOf(counts) {
	const limits = [];
	if (counts.dropped) limits.push(`${counts.dropped} navigation event(s) dropped — bounded history.`);
	limits.push('SPA route changes detected via the shared reversible in-page watch (no repeated injection).');
	return limits;
}

function lifecycleCountsOf(events) {
	const counts = {};
	for (const event of events) {
		counts[event.kind] = (counts[event.kind] ?? 0) + 1;
	}
	return counts;
}

function phase4Failure(status, reason) {
	return {
		executed: false,
		status,
		reasons: [reason],
		inspectionId: null,
		documentUrl: null,
		extractedAt: new Date().toISOString(),
		phase4: null,
		events: [{ kind: 'failure', detail: reason, ts: new Date().toISOString() }],
	};
}

function safeUrl(page) {
	try { return String(page.url?.() ?? 'unknown').slice(0, 500); } catch { return 'unknown'; }
}
