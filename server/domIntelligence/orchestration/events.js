/**
 * DOM Intelligence — Phase 12: in-run event bus (#22122).
 *
 * Structured events with the contract schema: eventId, executionId,
 * projectId, testRunId, moduleId, eventType, pageUrl, elementId, timestamp,
 * payload, status. In-memory, per-execution, bounded — the run store
 * commits remain the authoritative persistence; this bus is for live
 * progress (SSE) and cross-module awareness ONLY.
 *
 * Guarantees:
 *   - Every event validated against EVENT_TYPES; unknown types rejected
 *     (surfaced, not dropped silently).
 *   - eventId dedupe: a duplicate eventId is rejected, never double-delivered.
 *   - Ordering: delivery is synchronous in emission order per module; a
 *     subscriber that throws is quarantined (removed) and reported —
 *     subscriber failure NEVER breaks the emitting module.
 *   - No circular dispatch: an event emitted synchronously from inside a
 *     subscriber handler is queued for after the current dispatch (re-entrancy
 *     guard), so feedback loops cannot recurse.
 *   - Bounded ring: after maxEvents, events are counted as dropped and the
 *     summary reports it honestly.
 */

export const EVENTS_VERSION = '1.0.0';

export const EVENT_TYPES = Object.freeze([
	'browser.connected',
	'browser.disconnected',
	'execution.started',
	'execution.module.started',
	'execution.module.completed',
	'execution.module.failed',
	'execution.module.skipped',
	'execution.progress',
	'execution.completed',
	'execution.failed',
	'execution.cancelled',
	'dom.inspection.started',
	'dom.inspection.completed',
	'dom.snapshot.captured',
	'dom.change.detected',
	'css.analysis.completed',
	'accessibility.analysis.completed',
	'interaction.completed',
	'animation.detected',
	'network.request.failed',
	'runtime.error.detected',
	'ai.testcases.generated',
	'finding.detected',
	'evidence.saved',
]);

const VALID_EVENT_STATUS = new Set(['pending', 'running', 'completed', 'partially completed', 'failed', 'skipped', 'cancelled', 'informational']);

const MAX_PAYLOAD_KEYS = 40;

export function createEventManager({ executionId, projectId, testRunId, maxEvents = 2000 } = {}) {
	let seq = 0;
	let subSeq = 0;
	let dropped = 0;
	const seenIds = new Set();
	const events = [];
	const subscribers = new Map(); // id → { handler, errors }
	const quarantined = [];
	let dispatching = false;
	const reentrantQueue = [];

	function validate(type, { moduleId, elementId, payload, status }) {
		if (!EVENT_TYPES.includes(type)) return `unknown event type '${type}'`;
		if (elementId !== undefined && elementId !== null && typeof elementId !== 'string') return 'elementId must be a string';
		if (payload !== undefined && payload !== null) {
			if (typeof payload !== 'object' || Array.isArray(payload)) return 'payload must be an object';
			if (Object.keys(payload).length > MAX_PAYLOAD_KEYS) return `payload has more than ${MAX_PAYLOAD_KEYS} keys`;
		}
		if (status !== undefined && status !== null && !VALID_EVENT_STATUS.has(status)) return `invalid event status '${status}'`;
		if (moduleId !== undefined && moduleId !== null && typeof moduleId !== 'string') return 'moduleId must be a string';
		return null;
	}

	function deliver(event) {
		for (const [id, sub] of subscribers) {
			try {
				sub.handler(event);
			} catch (error) {
				sub.errors.push(String(error?.message ?? error).slice(0, 200));
				// Quarantine a subscriber after its first failure: a broken
				// listener must never break the pipeline.
				quarantined.push({ subscriberId: id, error: sub.errors[0], at: Date.now() });
				subscribers.delete(id);
			}
		}
	}

	function emit(type, fields = {}, { eventId } = {}) {
		const problem = validate(type, fields);
		if (problem) return { ok: false, error: problem };
		const id = eventId ?? `evt-${executionId}-${++seq}`;
		if (seenIds.has(id)) return { ok: false, error: `duplicate eventId ${id}` };
		seenIds.add(id);
		const event = {
			eventId: id,
			executionId,
			projectId: projectId ?? null,
			testRunId: testRunId ?? null,
			moduleId: fields.moduleId ?? null,
			eventType: type,
			pageUrl: fields.pageUrl ?? null,
			elementId: fields.elementId ?? null,
			timestamp: Date.now(),
			payload: fields.payload ?? {},
			status: fields.status ?? null,
		};
		if (events.length >= maxEvents) {
			dropped++;
			// still delivered live (subscribers see it), only the ring drops it
		} else {
			events.push(event);
		}
		if (dispatching) {
			reentrantQueue.push(event);
		} else {
			dispatching = true;
			try {
				deliver(event);
				while (reentrantQueue.length) deliver(reentrantQueue.shift());
			} finally {
				dispatching = false;
			}
		}
		return { ok: true, event };
	}

	return {
		version: EVENTS_VERSION,
		emit,
		subscribe(handler) {
			const id = `sub-${++subSeq}`;
			subscribers.set(id, { handler, errors: [] });
			return () => subscribers.delete(id);
		},
		list({ sinceSeq, limit = 100 } = {}) {
			return events.filter(e => sinceSeq === undefined || e.seq > sinceSeq).slice(-limit);
		},
		snapshot() {
			return {
				version: EVENTS_VERSION,
				executionId,
				total: events.length + dropped,
				retained: events.length,
				dropped,
				subscribers: subscribers.size,
				quarantined,
			};
		},
		events: () => [...events],
	};
}

/** Emits the standard execution lifecycle events. Convenience only. */
export function executionLifecycle(bus, phase, context) {
	const base = { pageUrl: context?.url ?? null };
	if (phase === 'started') return bus.emit('execution.started', base);
	if (phase === 'completed') return bus.emit('execution.completed', base, { status: 'completed' });
	if (phase === 'failed') return bus.emit('execution.failed', base, { status: 'failed' });
	if (phase === 'cancelled') return bus.emit('execution.cancelled', base, { status: 'cancelled' });
	return { ok: false, error: `unknown lifecycle phase '${phase}'` };
}
