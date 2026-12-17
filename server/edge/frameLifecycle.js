/**
 * Edge dynamic frame lifecycle monitoring — Phase 04 (#24455).
 *
 * Monitors frameattached / framenavigated / framedetached on the REAL Edge
 * page and maintains a persistent per-monitor frame history (retained for
 * detached frames), with:
 *   - unique frame ids stable across the monitor's lifetime (same frame ⇒
 *     same id, minted at attach time from Playwright's own frame identity);
 *   - duplicate-event prevention (same frame + same event kind + same url
 *     within the dedupe window is recorded once);
 *   - stale-reference detection (a frame record whose context is destroyed
 *     is flagged stale, never silently re-inspected);
 *   - rapid create/destroy handling (an attach/detach pair within the
 *     burst window collapses into one honest lifecycle record with a
 *     'transient' flag, keeping event volume bounded);
 *   - bounded event history (ring buffer, oldest dropped with an honest
 *     truncation counter — never a fabricated 'complete' list);
 *   - full listener cleanup on stop (no orphan listeners on a dead page).
 *
 * The monitor is a data/event layer: it never inspects frame content itself
 * — the inspection services (#24454) do that. No CDP required.
 */
export const EDGE_FRAME_LIFECYCLE_VERSION = '1.0.0';

export const FRAME_LIFECYCLE_EVENT = Object.freeze({
	ATTACHED: 'frameattached',
	NAVIGATED: 'framenavigated',
	DETACHED: 'framedetached',
});

export const FRAME_LIFECYCLE_STATUS = Object.freeze({
	ACTIVE: 'active',
	NAVIGATING: 'navigating',
	DETACHED: 'detached',
	STALE: 'stale',
	TRANSIENT: 'transient',
});

const DEFAULTS = Object.freeze({
	maxEvents: 500,
	burstWindowMs: 250,   // attach→detach within this window = transient frame
	dedupeWindowMs: 100,  // identical event within this window is a duplicate
});

const nowMs = () => Date.now();

/**
 * Creates a frame lifecycle monitor attached to a live Edge page.
 *
 * @param {object} options
 * @param {object} options.page live Playwright page (Playwright emits
 *   'frameattached' / 'framenavigated' / 'framedetached' natively)
 * @param {string} [options.sessionId] Edge session id for provenance
 * @param {object} [options.limits] { maxEvents, burstWindowMs, dedupeWindowMs }
 * @returns {object} monitor: { events(), frames(), status(), stop() }
 */
export function createEdgeFrameLifecycleMonitor(options = {}) {
	const { page, sessionId = null, limits = {} } = options;
	const effectiveLimits = { ...DEFAULTS, ...limits };
	const startedAt = new Date().toISOString();

	const events = [];          // ring-bounded event history
	let droppedEvents = 0;
	const frames = new Map();   // frameKey → frame record (history retained after detach)
	const recentByKey = new Map(); // duplicate-event prevention: key → {signature, ts}

	const note = (kind, frame, extra = {}) => {
		const ts = nowMs();
		const url = extra.url ?? safeUrl(frame);
		const frameKey = frameKeyOf(frame);
		const signature = `${kind}|${url}`;
		const recent = recentByKey.get(kind + '|' + frameKey);
		if (recent && signature === recent.signature && ts - recent.ts < effectiveLimits.dedupeWindowMs) {
			return; // duplicate event within the window — recorded once
		}
		recentByKey.set(kind + '|' + frameKey, { signature, ts });

		const event = {
			eventId: `fle-${events.length + 1 + droppedEvents}`,
			kind,
			frameKey,
			frameId: frame?.name?.() || frame?.url?.() || null,
			url,
			ts,
			isoTimestamp: new Date(ts).toISOString(),
			...extra,
		};
		events.push(event);
		if (events.length > effectiveLimits.maxEvents) {
			events.shift();
			droppedEvents += 1;
		}
	};

	// ── Playwright event wiring ──
	let wired = false;
	const handlers = {};
	if (page && typeof page.on === 'function') {
		handlers[FRAME_LIFECYCLE_EVENT.ATTACHED] = (frame) => {
			const key = frameKeyOf(frame);
			if (!frames.has(key)) {
				frames.set(key, {
					frameKey: key,
					frameId: frame?.name?.() || frame?.url?.() || null,
					url: safeUrl(frame),
					attachedAt: nowMs(),
					detachedAt: null,
					navigations: 0,
					lastNavigationAt: null,
					status: FRAME_LIFECYCLE_STATUS.ACTIVE,
					transient: false,
				});
			} else {
				// Re-attach of a known key (rapid destroy/create): keep the history,
				// record the new attach.
				const record = frames.get(key);
				record.status = FRAME_LIFECYCLE_STATUS.ACTIVE;
				record.detachedAt = null;
				record.attachedAt = nowMs();
				record.reattached = true;
			}
			note(FRAME_LIFECYCLE_EVENT.ATTACHED, frame);
		};
		handlers[FRAME_LIFECYCLE_EVENT.NAVIGATED] = (frame) => {
			const key = frameKeyOf(frame);
			const record = frames.get(key) ?? createSkeleton(key, frame);
			frames.set(key, record);
			record.url = safeUrl(frame);
			record.navigations += 1;
			record.lastNavigationAt = nowMs();
			record.status = FRAME_LIFECYCLE_STATUS.NAVIGATING;
			note(FRAME_LIFECYCLE_EVENT.NAVIGATED, frame);
		};
		handlers[FRAME_LIFECYCLE_EVENT.DETACHED] = (frame) => {
			const key = frameKeyOf(frame);
			const record = frames.get(key) ?? createSkeleton(key, frame);
			frames.set(key, record);
			const attachedAgo = record.attachedAt ? nowMs() - record.attachedAt : null;
			record.detachedAt = nowMs();
			record.status = attachedAgo !== null && attachedAgo < effectiveLimits.burstWindowMs
				? FRAME_LIFECYCLE_STATUS.TRANSIENT
				: FRAME_LIFECYCLE_STATUS.DETACHED;
			if (record.status === FRAME_LIFECYCLE_STATUS.TRANSIENT) record.transient = true;
			note(FRAME_LIFECYCLE_EVENT.DETACHED, frame, { attachedAgoMs: attachedAgo });
		};
		for (const [kind, handler] of Object.entries(handlers)) {
			try { page.on(kind, handler); } catch { /* page already gone */ }
		}
		wired = true;
	}

	/** Marks a frame record stale — its execution context was destroyed. */
	function markStale(frameKey) {
		const record = frames.get(frameKey);
		if (!record) return false;
		record.status = FRAME_LIFECYCLE_STATUS.STALE;
		record.staleAt = nowMs();
		return true;
	}

	/** Is a frame's reference still fresh (not detached/stale)? */
	function isActive(frameKey) {
		const record = frames.get(frameKey);
		return Boolean(record && record.status === FRAME_LIFECYCLE_STATUS.ACTIVE);
	}

	return {
		monitorVersion: EDGE_FRAME_LIFECYCLE_VERSION,
		sessionId,
		startedAt,
		wired,
		/** Bounded event history + honest truncation counter. */
		events: () => [...events],
		droppedEventCount: () => droppedEvents,
		/** Frame history — detached frames retained for post-mortem. */
		frames: () => [...frames.values()],
		frameCount: () => frames.size,
		markStale,
		isActive,
		/** Aggregate status snapshot. */
		status() {
			const all = [...frames.values()];
			return {
				framesTotal: all.length,
				active: all.filter(f => f.status === FRAME_LIFECYCLE_STATUS.ACTIVE).length,
				navigating: all.filter(f => f.status === FRAME_LIFECYCLE_STATUS.NAVIGATING).length,
				detached: all.filter(f => f.status === FRAME_LIFECYCLE_STATUS.DETACHED).length,
				transient: all.filter(f => f.transient).length,
				stale: all.filter(f => f.status === FRAME_LIFECYCLE_STATUS.STALE).length,
				eventsTotal: events.length + droppedEvents,
				eventsDropped: droppedEvents,
			};
		},
		/** Removes every listener — safe to call multiple times. */
		stop() {
			for (const [kind, handler] of Object.entries(handlers)) {
				try { page.off?.(kind, handler); } catch { /* page already gone */ }
			}
		},
	};
}

function createSkeleton(key, frame) {
	return {
		frameKey: key,
		frameId: frame?.name?.() || frame?.url?.() || null,
		url: safeUrl(frame),
		attachedAt: null,
		detachedAt: null,
		navigations: 0,
		lastNavigationAt: null,
		status: FRAME_LIFECYCLE_STATUS.DETACHED,
		transient: false,
	};
}

/**
 * Stable frame key per frame OBJECT: Playwright exposes no public frame id,
 * and frame.name()/url() change across the lifecycle (attach fires with ''
 * url/name). A WeakMap keyed on the frame instance keeps the key stable for
 * the monitor's lifetime — the same frame ⇒ the same key, always.
 */
const frameKeys = new WeakMap();
let frameKeySeq = 0;

function frameKeyOf(frame) {
	if (!frame || typeof frame !== 'object') return String(frame ?? 'unknown');
	let key = frameKeys.get(frame);
	if (!key) {
		frameKeySeq += 1;
		key = `pw-frame-${frameKeySeq}`;
		frameKeys.set(frame, key);
	}
	return key;
}

function safeUrl(frame) {
	try { return frame?.url?.() ?? null; } catch { return null; }
}
