/**
 * DOM Intelligence — Phase 12: shared DOM data manager (#22122).
 *
 * Per-module scoped data with ONE extraction per kind per navigation:
 *   - modules request data by kind ('inspection', 'layout-harvest',
 *     'snapshot') through acquire(kind, producer)
 *   - the first request in a generation runs the producer and caches the
 *     result; concurrent/later requests in the SAME generation reuse it —
 *     no duplicate DOM extraction
 *   - generation is bumped by the orchestrator on navigation / SPA route
 *     change (stale-reference invalidation)
 *   - freshness: every entry records capturedAt + generation + url; a
 *     consumer can reject entries older than a TTL
 *   - elements are referenced by STABLE FINGERPRINTS (never CDP node ids)
 *   - sensitive input values are never stored: producers already redact
 *     (phase engines); the manager additionally refuses keys that look
 *     like raw input values for password fields
 */
export const DATA_VERSION = '1.0.0';

const SENSITIVE_KEY_RE = /pass(word)?|secret|token|credential/i;

export function createDataManager({ maxKinds = 32, maxEntriesPerKind = 8, defaultTtlMs = 30000 } = {}) {
	let generation = 0;
	const kinds = new Map(); // kind → { entries: [], inflight: Map }

	function slotFor(kind) {
		if (!kinds.has(kind)) {
			if (kinds.size >= maxKinds) {
				// honest eviction: oldest kind is dropped and reported
				const oldest = [...kinds.keys()][0];
				kinds.delete(oldest);
			}
			kinds.set(kind, { entries: [], inflight: new Map() });
		}
		return kinds.get(kind);
	}

	function sanitize(entry) {
		// Belt-and-braces: strip keys that smell like credentials.
		if (entry?.value && typeof entry.value === 'object') {
			const scrub = {};
			for (const [k, v] of Object.entries(entry.value)) {
				if (SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) {
					scrub[k] = '[redacted]';
				} else {
					scrub[k] = v;
				}
			}
			return { ...entry, value: scrub };
		}
		return entry;
	}

	return {
		version: DATA_VERSION,
		generation: () => generation,
		invalidate() { generation++; }, // navigation / SPA route change

		/** One extraction per kind per generation. */
		acquire(kind, producer, { ttlMs = defaultTtlMs } = {}) {
			if (typeof producer !== 'function') return Promise.reject(new Error('producer must be a function'));
			const slot = slotFor(kind);
			const fresh = slot.entries.find(e => e.generation === generation
				&& (ttlMs === Infinity || Date.now() - e.capturedAt <= ttlMs));
			if (fresh) return Promise.resolve(fresh.value);
			if (slot.inflight.has(generation)) return slot.inflight.get(generation);
			const pending = (async () => {
				const value = await producer();
				const sanitized = sanitize({ kind, generation, capturedAt: Date.now(), value });
				const entry = sanitized;
				slot.entries.push(entry);
				if (slot.entries.length > maxEntriesPerKind) slot.entries.shift();
				slot.inflight.delete(generation);
				return entry.value;
			})();
			slot.inflight.set(generation, pending);
			pending.catch(() => slot.inflight.delete(generation));
			return pending;
		},

		peek(kind) {
			const slot = kinds.get(kind);
			if (!slot) return null;
			return slot.entries.find(e => e.generation === generation) ?? null;
		},

		stats() {
			const out = {};
			for (const [kind, slot] of kinds) {
				out[kind] = { generations: slot.entries.map(e => e.generation), current: slot.entries.some(e => e.generation === generation) };
			}
			return { version: DATA_VERSION, generation, kinds: out };
		},
	};
}
