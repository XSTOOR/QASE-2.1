/**
 * DOM Intelligence — Phase 12: performance & resource measurement (#22122).
 *
 * Per-module timing + memory sampling + cross-phase budgets:
 *   - observe(moduleId) wraps a run and records wall time, forced-GC-free
 *     memory deltas (process.memoryUsage), and check counts
 *   - budgets: maxEvents (event ring), maxArtifacts / maxBytes (evidence),
 *     maxSnapshotBytes (Phase 4 policy) enforced by the owning components;
 *     this module REPORTS pressure honestly, it does not mutate limits
 *   - bottleneck reporting: the summary flags modules exceeding their
 *     share of total wall time (top-1 share ≥ 60%)
 */
export const PERFORMANCE_VERSION = '1.0.0';

export function createPerformanceManager({ sampleMemory = true, snapshotBudgetBytes = 2 * 1024 * 1024 } = {}) {
	const timings = new Map();
	let startedAt = null;

	function sample() {
		if (!sampleMemory) return null;
		const m = process.memoryUsage();
		return { heapUsed: m.heapUsed, rss: m.rss, at: Date.now() };
	}

	return {
		version: PERFORMANCE_VERSION,

		start() { startedAt = Date.now(); },

		/** Wraps a module run with timing + memory sampling. */
		async observe(moduleId, fn) {
			const before = sample();
			const t0 = Date.now();
			try {
				const value = await fn();
				const entry = { moduleId, durationMs: Date.now() - t0, memoryBefore: before, memoryAfter: sample(), outcome: 'ok' };
				timings.set(moduleId, entry);
				return value;
			} catch (error) {
				const entry = { moduleId, durationMs: Date.now() - t0, memoryBefore: before, memoryAfter: sample(), outcome: 'failed' };
				timings.set(moduleId, entry);
				throw error;
			}
		},

		summary({ eventStats, evidenceStats, snapshotBytes = 0 } = {}) {
			const entries = [...timings.values()];
			const totalMs = entries.reduce((s, e) => s + e.durationMs, 0);
			const ranked = [...entries].sort((a, b) => b.durationMs - a.durationMs);
			const bottlenecks = [];
			if (ranked.length && totalMs > 0) {
				const top = ranked[0];
				if (top.durationMs / totalMs >= 0.6 && ranked.length > 1) {
					bottlenecks.push(`${top.moduleId} took ${Math.round(100 * top.durationMs / totalMs)}% of module wall time (${top.durationMs}ms of ${totalMs}ms)`);
				}
			}
			const pressure = [];
			if (eventStats?.dropped > 0) pressure.push(`${eventStats.dropped} events dropped beyond the retention ring`);
			if (evidenceStats?.rejected > 0) pressure.push(`${evidenceStats.rejected} evidence captures rejected by budget`);
			if (snapshotBytes > snapshotBudgetBytes) pressure.push(`snapshot storage ${snapshotBytes}B exceeds the ${snapshotBudgetBytes}B budget`);
			return {
				version: PERFORMANCE_VERSION,
				startedAt,
				totalModuleMs: totalMs,
				perModule: entries.map(e => ({ moduleId: e.moduleId, durationMs: e.durationMs, outcome: e.outcome,
					heapDelta: e.memoryBefore && e.memoryAfter ? e.memoryAfter.heapUsed - e.memoryBefore.heapUsed : null })),
				bottlenecks,
				pressure,
			};
		},
	};
}
