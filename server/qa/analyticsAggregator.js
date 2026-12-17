/**
 * UCB-11 (#24470) · Trends & analytics aggregator (pure).
 *
 * Computes daily trend buckets, per-browser counts and a defect rate over
 * the run rows /api/sessions already returns. NO new store method, no
 * migration — everything is derived on read from run lifecycle words,
 * mapped into the unified 8-status vocabulary (UCB-03 executionStatus.js).
 *
 * Honesty rules (mirroring executionStatus.js):
 *  - Days with zero runs are OMITTED (never zero-filled fabricated activity).
 *  - defectRate is null when there are no completed runs (never 0/0 → 0%).
 *  - Skipped / Not Started are never folded into Passed.
 */

import { summarizeStatuses, toExecutionStatus } from './executionStatus.js';

/** Max lookback window for trends. */
const MAX_DAYS = 90;
const DEFAULT_DAYS = 14;

/**
 * Run lifecycle words → unified statuses. Added to the legacy map in
 * executionStatus.js so toExecutionStatus also resolves them (single
 * source of truth — this map is only for documentation/tests).
 */
const RUN_LIFECYCLE_WORDS = [
	'running', 'paused', 'completed', 'failed', 'error', 'blocked',
	'cancelled', 'stopped'
];

/** Normalize a run row into a unified status; null when unknown. */
export function unifiedRunStatus(run) {
	if (!run || typeof run !== 'object') return null;
	const raw = String(run.status ?? '').trim().toLowerCase();
	if (raw === '') return null;
	// Run lifecycle words live in UNIFIED_BY_LEGACY (executionStatus.js) —
	// the run store speaks lowercase; the map keys are lowercase too.
	return toExecutionStatus(raw);
}

function dayKey(timestamp) {
	if (!Number.isFinite(timestamp)) return null;
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return null;
	return date.toISOString().slice(0, 10);
}

function clampDays(days) {
	const parsed = Number(days);
	if (!Number.isFinite(parsed)) return DEFAULT_DAYS;
	return Math.min(MAX_DAYS, Math.max(1, Math.round(parsed)));
}

/**
 * Daily trend buckets over the window. A bucket exists ONLY for days with
 * ≥1 run. Each bucket: { day, total, byStatus, findings, criticalFindings,
 * byEngine }.
 */
export function runTrends(runs = [], { days = DEFAULT_DAYS } = {}) {
	const window = clampDays(days);
	const cutoff = Date.now() - window * 86_400_000;
	const byDay = new Map();
	for (const run of runs ?? []) {
		if (!run || typeof run !== 'object') continue;
		const ts = Number(run.completedAt ?? run.updatedAt ?? run.createdAt);
		const key = dayKey(ts);
		if (!key || ts < cutoff) continue;
		const bucket = byDay.get(key) ?? {
			day: key, total: 0, byStatus: {}, findings: 0, criticalFindings: 0, byEngine: {}
		};
		bucket.total += 1;
		const status = unifiedRunStatus(run) ?? 'unmapped';
		bucket.byStatus[status] = (bucket.byStatus[status] ?? 0) + 1;
		bucket.findings += Number(run.findingCount ?? 0) || 0;
		bucket.criticalFindings += Number(run.criticalCount ?? 0) || 0;
		const engine = typeof run.engine === 'string' && run.engine ? run.engine : 'chromium';
		bucket.byEngine[engine] = (bucket.byEngine[engine] ?? 0) + 1;
		byDay.set(key, bucket);
	}
	const trend = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
	return { days: window, trend };
}

/**
 * Per-engine daily counts: { engine → [{ day, total }] } for engines with
 * ≥1 run in the window.
 */
export function browserTrends(runs = [], { days = DEFAULT_DAYS } = {}) {
	const window = clampDays(days);
	const cutoff = Date.now() - window * 86_400_000;
	const byEngineDay = new Map();
	for (const run of runs ?? []) {
		if (!run || typeof run !== 'object') continue;
		const ts = Number(run.completedAt ?? run.updatedAt ?? run.createdAt);
		const key = dayKey(ts);
		if (!key || ts < cutoff) continue;
		const engine = typeof run.engine === 'string' && run.engine ? run.engine : 'chromium';
		const days = byEngineDay.get(engine) ?? new Map();
		days.set(key, (days.get(key) ?? 0) + 1);
		byEngineDay.set(engine, days);
	}
	const browsers = {};
	for (const [engine, dayMap] of byEngineDay) {
		browsers[engine] = [...dayMap.entries()]
			.map(([day, total]) => ({ day, total }))
			.sort((a, b) => a.day.localeCompare(b.day));
	}
	return browsers;
}

/**
 * Defect rate: runs with ≥1 finding / completed runs. Null when no
 * completed runs (honest — never a fabricated 0%).
 */
export function defectRate(runs = []) {
	const completed = (runs ?? []).filter(run => run?.status === 'completed');
	if (completed.length === 0) return null;
	const withFindings = completed.filter(run => Number(run.findingCount ?? 0) > 0).length;
	return withFindings / completed.length;
}

/**
 * Full trend model for GET /api/analytics/trends.
 */
export function buildTrendModel(runs = [], { days = DEFAULT_DAYS } = {}) {
	const window = clampDays(days);
	const cutoff = Date.now() - window * 86_400_000;
	const scoped = (runs ?? []).filter(run => {
		const ts = Number(run?.completedAt ?? run?.updatedAt ?? run?.createdAt);
		return Number.isFinite(ts) && ts >= cutoff;
	});
	// Unified rows for the summary — unknown words fall through to
	// summarizeStatuses' unmapped bucket (honest, never silently dropped).
	const statusRows = scoped.map(run => {
		const unified = unifiedRunStatus(run);
		return { status: unified ?? run?.status ?? 'unmapped' };
	});
	const { trend } = runTrends(scoped, { days: window });
	return {
		days: window,
		generatedAt: Date.now(),
		trend,
		browsers: browserTrends(scoped, { days: window }),
		summary: summarizeStatuses(statusRows),
		defectRate: defectRate(scoped),
		runCount: scoped.length
	};
}

export { MAX_DAYS, DEFAULT_DAYS, RUN_LIFECYCLE_WORDS };
