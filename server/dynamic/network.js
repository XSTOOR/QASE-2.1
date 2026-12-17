/**
 * Delayed API response ↔ DOM update correlation (Phase 8.5).
 *
 * Matches entries from the browser layer's response log (log.responses:
 * { url, status, method, resourceType, ts }) to the NEXT grouped UI update
 * event (Phase 8.2 grouping) whose container plausibly renders that
 * response's content. Measures response→render latency and distinguishes:
 *   server-slow   — the response itself arrived late
 *   frontend-slow — the response was fast, rendering lagged
 *   stuck         — the response arrived but no render followed
 *   no-correlation— honest absence of a matching render window
 *
 * Reuses existing browser.js log fields; no new network listener is
 * installed. Pure functions — no DOM access.
 */

export const CORRELATION_WINDOW_MS = 5000;

/**
 * Response events are timestamped Node-side when the browser-event is
 * delivered (page.on('response')), while mutation records carry the
 * in-page clock. CDP event delivery can lag the in-page mutation timestamp
 * by a few milliseconds, so a render that physically followed a response
 * can appear to precede its Node-side `ts`. A small tolerance window lets
 * those same-instant renders match; the render still must not be OLDER
 * than the tolerance, so a genuinely pre-response render never correlates.
 * (Re-applied from ad46c70 / manoj-pre-reset-20261130 — the fix was lost in
 * the branch reset and never reached DEV; the S17/S-network flakes were
 * exactly this clock skew.)
 */
export const DELIVERY_LAG_TOLERANCE_MS = 50;

/** Content-ish resource types worth correlating (never images/fonts/media). */
const CONTENT_RESOURCE_TYPES = new Set(['document', 'xhr', 'fetch', 'script']);

export function isContentResponse(entry) {
	if (!entry) return false;
	if (entry.status !== undefined && entry.status >= 400) return false;
	if (entry.resourceType !== undefined && !CONTENT_RESOURCE_TYPES.has(String(entry.resourceType).toLowerCase())) return false;
	return true;
}

/**
 * The plausible container for a response: UI update groups (Phase 8.2)
 * carry a `container` fingerprint; renders for a response are the next
 * groups within the correlation window whose container is either null
 * (unknown container — treated as plausible when it is the FIRST next
 * group, recorded as ambiguous) or matches one of `containers` (fingerprints
 * the caller derived from the response's target region).
 */
export function plausibleRenderFor(responseTs, groups, { windowMs = CORRELATION_WINDOW_MS, containers = null, lagToleranceMs = DELIVERY_LAG_TOLERANCE_MS } = {}) {
	if (responseTs === null || responseTs === undefined || !Array.isArray(groups)) return { group: null, ambiguous: false, reason: 'no-input' };
	const after = groups
		// A render qualifies as "after" the response when it is newer than the
		// Node-side response timestamp minus the delivery-lag tolerance: the
		// in-page mutation clock may lead the Node event clock slightly.
		.filter(group => group?.startedAt !== null && group?.startedAt !== undefined && group.startedAt > responseTs - lagToleranceMs)
		.sort((a, b) => a.startedAt - b.startedAt);
	const candidate = after[0] ?? null;
	if (!candidate) return { group: null, ambiguous: false, reason: 'no-render-after-response' };
	if (candidate.startedAt - responseTs > windowMs) return { group: null, ambiguous: false, reason: 'window-expired' };
	if (containers !== null && Array.isArray(containers) && containers.length > 0) {
		const inWindow = after.filter(group => group.startedAt - responseTs <= windowMs);
		// An unambiguous container match anywhere in the window wins, even
		// when earlier groups touched other containers or had none.
		const match = inWindow.find(group => group.container !== null && containers.includes(group.container));
		if (match) return { group: match, ambiguous: false, reason: 'container-match' };
		if (candidate.container === null) {
			// Unknown container and no unambiguous match ahead: plausible but
			// ambiguous — recorded as such, never as a defect.
			return { group: candidate, ambiguous: true, reason: 'unknown-container' };
		}
		// First group is a known-but-different container and nothing matched
		// within the window: content likely loads elsewhere/later — honest.
		return { group: null, ambiguous: false, reason: 'container-mismatch' };
	}
	return { group: candidate, ambiguous: false, reason: 'next-group' };
}

/**
 * Correlates delayed responses with grouped UI updates.
 *
 * `logEvents` shape (one entry per interesting response):
 * { url, status, method, resourceType, ts, containers? }
 * `groups`: Phase 8.2 grouped UI update events.
 * `thresholds`: { slowResponseMs, slowRenderMs, stuckMs } — what counts as
 * "slow" on each side (defaults below).
 *
 * Returns honest correlation records; each carries a classification and the
 * evidence used, never a guess.
 */
export function correlateDelayedContent({ logEvents, groups, thresholds = {}, windowMs = CORRELATION_WINDOW_MS, observedUntil = null } = {}) {
	const effective = { slowResponseMs: 1000, slowRenderMs: 600, stuckMs: 4000, ...thresholds };
	if (!Array.isArray(logEvents) || !Array.isArray(groups)) return { correlations: [], summary: { correlated: 0, serverSlow: 0, frontendSlow: 0, stuck: 0, noCorrelation: 0, failedResponses: 0, skipped: 0 } };

	const correlations = [];
	const summary = { correlated: 0, serverSlow: 0, frontendSlow: 0, stuck: 0, noCorrelation: 0, failedResponses: 0, skipped: 0 };

	for (const event of logEvents) {
		if (!event || typeof event.ts !== 'number') { summary.skipped++; continue; }
		if (event.status !== undefined && event.status >= 400) {
			summary.failedResponses++;
			correlations.push({
				url: String(event.url ?? '').slice(0, 300),
				status: event.status,
				responseTs: event.ts,
				classification: 'response-failed',
				render: null,
				responseLatencyMs: null,
				renderLatencyMs: null,
				reason: `Response failed with status ${event.status}; no render correlation attempted.`,
			});
			continue;
		}
		if (!isContentResponse(event)) { summary.skipped++; continue; }

		const { group, ambiguous, reason } = plausibleRenderFor(event.ts, groups, { windowMs, containers: event.containers ?? null });
		if (!group) {
			if (reason === 'no-render-after-response' || reason === 'window-expired') {
				// A stuck render is only claimed when the observation window is
				// long enough for one to plausibly have arrived (#22500 review
				// finding): "no update within 5000ms" requires the caller to
				// have actually OBSERVED ~stuckMs after the response. The
				// caller passes observedUntil (the collection timestamp); a
				// shorter observation is recorded as pending, never as stuck —
				// an honest unknown, not a fabricated defect.
				const observedMs = Number.isFinite(observedUntil) ? observedUntil - event.ts : null;
				if (observedMs !== null && observedMs < effective.stuckMs) {
					summary.noCorrelation++;
					correlations.push({
						url: String(event.url ?? '').slice(0, 300),
						status: event.status,
						responseTs: event.ts,
						classification: 'no-correlation',
						render: null,
						responseLatencyMs: null,
						renderLatencyMs: null,
						reason: `Observation window ${Math.max(0, Math.round(observedMs))}ms after the response is shorter than the stuck threshold (${effective.stuckMs}ms); render correlation is pending, not stuck.`,
					});
					continue;
				}
				summary.stuck++;
				summary.noCorrelation++;
				correlations.push({
					url: String(event.url ?? '').slice(0, 300),
					status: event.status,
					responseTs: event.ts,
					classification: 'stuck',
					render: null,
					responseLatencyMs: null,
					renderLatencyMs: null,
					reason: `Response arrived at ${event.ts} but no UI update followed within ${windowMs}ms (stuck threshold ${effective.stuckMs}ms).`,
				});
			} else {
				summary.noCorrelation++;
				correlations.push({
					url: String(event.url ?? '').slice(0, 300),
					status: event.status,
					responseTs: event.ts,
					classification: 'no-correlation',
					render: null,
					responseLatencyMs: null,
					renderLatencyMs: null,
					reason: reason === 'container-mismatch'
						? 'The next UI updates touched other containers; content may load on a later interaction — honest no-correlation, not a defect.'
						: 'No matching UI update in the observation window — honest no-correlation, not a defect.',
				});
			}
			continue;
		}

		// Clamp at 0: a tolerance-matched render may sit a few ms "before"
		// the Node-side response timestamp due to event-delivery lag; that is
		// a same-instant render, not negative latency.
		const renderLatencyMs = Math.max(0, group.startedAt - event.ts);
		// Response latency: the earliest previous response/complete signal we
		// have for the same URL, else the caller-provided `startedAt`.
		const responseLatencyMs = typeof event.requestStartedAt === 'number' ? event.ts - event.requestStartedAt : null;
		summary.correlated++;
		let classification;
		let why;
		if (responseLatencyMs !== null && responseLatencyMs > effective.slowResponseMs) {
			classification = 'server-slow';
			why = `Server responded in ${responseLatencyMs}ms (> ${effective.slowResponseMs}ms) — the response itself was late; render followed in ${renderLatencyMs}ms.`;
			summary.serverSlow++;
		} else if (renderLatencyMs > effective.slowRenderMs) {
			classification = 'frontend-slow';
			why = `Response was fast${responseLatencyMs !== null ? ` (${responseLatencyMs}ms)` : ''} but rendering took ${renderLatencyMs}ms (> ${effective.slowRenderMs}ms).`;
			summary.frontendSlow++;
		} else {
			classification = 'correlated';
			why = `Response→render latency ${renderLatencyMs}ms — within thresholds.`;
		}
		correlations.push({
			url: String(event.url ?? '').slice(0, 300),
			status: event.status,
			responseTs: event.ts,
			classification,
			ambiguous,
			render: {
				groupId: group.groupId,
				startedAt: group.startedAt,
				container: group.container,
				kind: group.kind,
				memberCount: group.memberCount,
			},
			responseLatencyMs,
			renderLatencyMs,
			reason: why,
		});
	}
	return { correlations, summary };
}

/**
 * Distinguishes a legitimate busy state from a stuck one: a loading
 * indicator is legitimately busy while an in-flight request exists for its
 * scope; it is stuck when no request is in flight (or the request failed)
 * and the busy state persists beyond the threshold.
 *
 * `loadingObservation`: { presentSince, busyAria, classes, selector }
 * `inflight`: current in-flight request info from the browser layer
 * ({ count, oldestTs, urls } or null when settled).
 * `failedResponses`: log.failedResponses entries.
 */
export function evaluateLoadingHealth({ loadingObservation, inflight, failedResponses = [], now = Date.now(), thresholds = {} } = {}) {
	const effective = { stuckMs: 8000, ...thresholds };
	if (!loadingObservation) return null;
	const presentMs = now - (loadingObservation.presentSince ?? now);
	const record = {
		presentMs,
		busyAria: loadingObservation.busyAria ?? null,
		classes: loadingObservation.classes ?? [],
		classification: null,
		reason: null,
		inflightCount: inflight?.count ?? 0,
		oldestInflightMs: inflight?.oldestTs ? now - inflight.oldestTs : null,
	};
	if (inflight && inflight.count > 0) {
		record.classification = 'legitimate-wait';
		record.reason = `aria-busy with ${inflight.count} request(s) in flight (${record.oldestInflightMs}ms) — a legitimate wait, not a stuck state.`;
		return record;
	}
	const failed = Array.isArray(failedResponses) && failedResponses.some(f =>
		typeof f?.ts === 'number' && loadingObservation.presentSince !== undefined && f.ts >= loadingObservation.presentSince - 1000);
	if (failed) {
		record.classification = 'stuck-after-failure';
		record.reason = 'No request in flight and a request failed since the indicator appeared — the loading state never resolved.';
		return record;
	}
	if (presentMs > effective.stuckMs) {
		record.classification = 'stuck-no-request';
		record.reason = `Loading indicator present ${presentMs}ms with no request in flight — stuck.`;
		return record;
	}
	record.classification = 'waiting';
	record.reason = `Loading indicator present ${presentMs}ms — within the ${effective.stuckMs}ms grace window.`;
	return record;
}
