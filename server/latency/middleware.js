/**
 * QASE API latency instrumentation (DAE F2, #24620).
 *
 * Measures ACTUAL per-route latency on QASE's own /api/* endpoints with
 * performance.now(), keeps per-route ring buffers, computes p50/p95/p99/max,
 * and reports honest met/missed verdicts against the 300 ms lightweight
 * target. Never claims a target is met without measurement.
 *
 * Latency classes:
 *  - 'lightweight' — cached status/config/state lookups, queue acks.
 *    Service-level target: 300 ms p95 (MEASURED; misses reported honestly).
 *  - 'standard'    — ordinary request/response work. Target: 1500 ms p95.
 *  - 'long-running' — browser/model/db-heavy operations deliberately EXCLUDED
 *    from the 300 ms target (per the prompt: "Do not apply this limit to
 *    complete browser navigation, screenshots, external websites, model
 *    inference or database operations requiring network access"). These get
 *    an async-ack service-level target of their own (10 s) for the ack, not
 *    the full operation.
 *
 * Zero dependencies; bounded memory (ring per route); never throws into a
 * request — instrumentation failures are counted and swallowed.
 */
const LIGHTWEIGHT_TARGET_MS = 300;
const STANDARD_TARGET_MS = 1500;
const LONG_RUNNING_ACK_TARGET_MS = 10_000;
const RING_LIMIT = 200;
const MAX_ROUTES = 300;

/** Route classification — first match wins. Path is the route pattern (e.g. '/api/sessions/:id'). */
const ROUTE_CLASSES = [
	{ pattern: /^\/api\/sessions\/[^/]+$/, class: 'lightweight', reason: 'cached run-status polling' },
	{ pattern: /^\/api\/(?:health|ready|status|config|whoami|auth\/me)$/, class: 'lightweight', reason: 'cached status/config lookup' },
	{ pattern: /^\/api\/sessions\/[^/]+\/(?:state|progress)$/, class: 'lightweight', reason: 'lightweight test-state lookup' },
	{ pattern: /^\/api\/executions\/[^/]+\/ack$/, class: 'lightweight', reason: 'queue acknowledgement' },
	{ pattern: /^\/api\/(?:metrics|analytics)\//, class: 'standard', reason: 'read-model aggregation' },
	{ pattern: /^\/api\/(?:safari|edge)\//, class: 'long-running', reason: 'browser session work' },
	{ pattern: /^\/api\/sessions\/[^/]+\/(?:qa-evidence|artifacts|network-runtime-report|report\.pdf)$/, class: 'long-running', reason: 'rendering/IO-heavy report and evidence retrieval' },
	{ pattern: /^\/api\/sessions\/[^/]+\/report\.(md|json|pdf)$/, class: 'long-running', reason: 'report rendering (markdown/json/pdf)' },
	{ pattern: /^\/api\/sessions$/, class: 'long-running', reason: 'run creation — async acknowledged, progress via polling/SSE' },
	{ pattern: /^\/api\/sqa\/sessions$/, class: 'long-running', reason: 'SQA engine run — async acknowledged' },
	{ pattern: /^\/api\/founder\/sessions$/, class: 'long-running', reason: 'Founder engine run — async acknowledged' }
];

export function classifyRoute(pathname) {
	for (const rule of ROUTE_CLASSES) {
		if (rule.pattern.test(pathname)) return { class: rule.class, reason: rule.reason };
	}
	return { class: 'standard', reason: 'default request/response work' };
}

/**
 * Normalizes a concrete path that had no route match (404s and pre-route
 * middleware) into a stable, non-fragmenting key. Session-UUID URLs collapse
 * to their ':id' form so noise never floods the route table; anything unknown
 * collapses to 'unmatched'.
 */
const FALLBACK_PATTERNS = [
	{ pattern: /^\/api\/sessions\/[^/]+\/report\.(md|json|pdf)$/, key: '/api/sessions/:id/report' },
	{ pattern: /^\/api\/sessions\/[^/]+\/(?:qa-evidence|artifacts)$/, key: '/api/sessions/:id/report' },
	{ pattern: /^\/api\/sessions\/[^/]+$/, key: '/api/sessions/:id' },
	{ pattern: /^\/api\/sessions$/, key: '/api/sessions' }
];

export function classifyFallback(path) {
	for (const rule of FALLBACK_PATTERNS) {
		if (rule.pattern.test(path)) return rule.key;
	}
	return 'unmatched';
}

function percentile(sorted, p) {
	if (sorted.length === 0) return null;
	const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
	return sorted[Math.max(0, index)];
}

export function createLatencyTracker({ clock = () => performance.now() } = {}) {
	const routes = new Map();
	let dropped = 0;

	function ringFor(route) {
		let ring = routes.get(route);
		if (!ring) {
			if (routes.size >= MAX_ROUTES) { dropped += 1; return null; } // bounded — never grow without limit
			ring = { samples: [], class: classifyRoute(route) };
			routes.set(route, ring);
		}
		return ring;
	}

	return {
		/** Record one measured request. Returns the sample for the response header. */
		record(route, durationMs, { status = 200 } = {}) {
			if (!Number.isFinite(durationMs) || durationMs < 0) return null;
			const ring = ringFor(route);
			if (!ring) return null;
			ring.samples.push({ durationMs, status, at: clock() });
			if (ring.samples.length > RING_LIMIT) ring.samples.shift();
			return { route, durationMs, class: ring.class.class };
		},
		/** Per-route percentiles + honest target verdicts. */
		report() {
			const byRoute = [...routes.entries()].map(([route, ring]) => {
				const sorted = ring.samples.map(s => s.durationMs).sort((a, b) => a - b);
				const klass = ring.class;
				const target = klass.class === 'lightweight' ? LIGHTWEIGHT_TARGET_MS
					: klass.class === 'standard' ? STANDARD_TARGET_MS
					: LONG_RUNNING_ACK_TARGET_MS;
				const p95 = percentile(sorted, 95);
				const errors = ring.samples.filter(s => s.status >= 500).length;
				return {
					route,
					class: klass.class,
					classReason: klass.reason,
					samples: sorted.length,
					targetMs: target,
					met: sorted.length > 0 && p95 !== null ? p95 <= target : null, // null = no samples, NEVER claimed
					p50: percentile(sorted, 50),
					p95,
					p99: percentile(sorted, 99),
					max: sorted.length ? sorted[sorted.length - 1] : null,
					serverErrors: errors
				};
			});
			const lightweight = byRoute.filter(r => r.class === 'lightweight' && r.samples > 0);
			return {
				targets: { lightweightMs: LIGHTWEIGHT_TARGET_MS, standardMs: STANDARD_TARGET_MS, longRunningAckMs: LONG_RUNNING_ACK_TARGET_MS },
				lightweightTargetSummary: {
					routesMeasured: lightweight.length,
					routesMet: lightweight.filter(r => r.met).length,
					routesMissed: lightweight.filter(r => r.met === false).length
				},
				droppedRoutes: dropped,
				routes: byRoute.sort((a, b) => (b.samples ?? 0) - (a.samples ?? 0))
			};
		},
		/** Express-style middleware: measures real duration, sets the honest header. */
		middleware() {
			return (request, response, next) => {
				const startedAt = clock();
				// Aggregate by ROUTE PATTERN where Express knows it (request.route),
				// so session-UUID URLs don't fragment into per-URL rings that hit
				// the 300-route cap on a long-lived server. Falls back to the
				// concrete path only when no pattern is available (e.g. 404s,
				// pre-route middleware) — those are normalized to 'unmatched' so
				// noise never floods the route table.
				let routeKey = null;
				let finished = false;
				const resolveRouteKey = () => {
					if (routeKey !== null) return routeKey;
					if (request.route?.path) {
						// A route matched: request.route.path is the FULL path
						// including the /api mount prefix — use it verbatim
						// (e.g. '/api/sessions/:id', already a pattern).
						routeKey = request.route.path;
					} else {
						// No route matched (404, pre-route middleware): reconstruct
						// the full path and collapse concrete UUID URLs to a
						// stable key so noise never floods the route table.
						const fullPath = (request.baseUrl ?? '') + request.path;
						routeKey = classifyFallback(fullPath);
					}
					return routeKey;
				};
				// The header must carry the MEASURED duration, but headers flush
				// before the 'finish' event — so we wrap writeHead (the last point
				// before the header block is serialized) and record there.
				const originalWriteHead = response.writeHead.bind(response);
				response.writeHead = (...args) => {
					if (!finished) {
						finished = true;
						try {
							const durationMs = clock() - startedAt;
							this.record(resolveRouteKey(), durationMs, { status: typeof args[0] === 'number' ? args[0] : response.statusCode });
							response.setHeader('X-QASE-Latency-Ms', String(Math.round(durationMs)));
						} catch { /* instrumentation never fails a request */ }
					}
					return originalWriteHead(...args);
				};
				// Fallback for responses that end without writeHead (streams, etc.)
				const fallback = () => {
					if (finished) return;
					finished = true;
					try {
						const durationMs = clock() - startedAt;
						this.record(resolveRouteKey(), durationMs, { status: response.statusCode });
					} catch { /* instrumentation never fails a request */ }
				};
				response.on('close', fallback);
				next();
			};
		}
	};
}
