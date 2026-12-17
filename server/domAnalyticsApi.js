/**
 * DOM execution analytics (Phase 13.4): read-only REST surface over the
 * migration-054 qa_dom_analytics rows — cross-run module aggregates for the
 * existing analytics dashboard. NOT a new analytics platform: the routes
 * follow the same conventions as /api/analytics/durations (read-only,
 * computed from stored records, empty aggregate when the repository does
 * not support the query — local-mode honesty).
 *
 * Routes:
 *   GET /api/analytics/dom/summary?moduleId=&since=&until=&limit=
 *        → { available, rows: [{ moduleId, domStatus, runCount, checks,
 *           findings, evidence, errors, avgDurationMs }] }
 *   GET /api/sessions/:id/dom-analytics
 *        → per-run module rows (dashboard drill-in for one run)
 *
 * Honest-reporting rules (Phase 13 spec):
 *   - every count comes from the stored rows — never recomputed, never
 *     invented, never simulated;
 *   - check counts may be null (module did not report measurable checks) —
 *     surfaced as null, never zero-filled;
 *   - local mode (no repository / repository without the method) returns
 *     { available: false } with an honest reason — never fake data;
 *   - pass-rate math happens in the view with the documented denominator
 *     (passed / (passed + failed), skipped/blocked excluded — nulls when
 *     the module has no measurable checks).
 */

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

function boundedLimit(raw) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(number));
}

function boundedEpoch(raw, { max = false } = {}) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return undefined;
	return max ? Math.min(number, 8.64e15) : Math.max(0, number);
}

function sanitizeModuleId(raw) {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	return trimmed === '' ? undefined : trimmed.slice(0, 64);
}

export function createDomAnalyticsRoutes({ services, repository = null, onError }) {
	return app => {
		// Cross-run aggregate for the analytics dashboard. Computed from
		// stored qa_dom_analytics rows only; the tenant scope lives in the
		// repository (same as every other run query).
		app.get('/api/analytics/dom/summary', async (request, response) => {
			try {
				const repo = repository && typeof repository.domAnalyticsAggregate === 'function' ? repository : null;
				if (!repo) {
					// Local mode / repository without the method — honest
					// unavailability, never fabricated numbers.
					response.json({ available: false, reason: 'DOM analytics require the postgres run store; this deployment runs in local mode.', rows: [] });
					return;
				}
				const result = await repo.domAnalyticsAggregate({
					moduleId: sanitizeModuleId(request.query.moduleId),
					since: boundedEpoch(request.query.since),
					until: boundedEpoch(request.query.until, { max: true }),
					limit: boundedLimit(request.query.limit)
				});
				response.set('Cache-Control', 'no-store');
				response.json(result);
			} catch (error) {
				onError?.(error, request, response) ?? response.status(500).json({ error: 'DOM analytics query failed.' });
			}
		});

		// Per-run module rows (one run's drill-in view).
		app.get('/api/sessions/:id/dom-analytics', async (request, response) => {
			try {
				const session = await services.runs.getAny?.(request.params.id);
				if (!session) {
					response.status(404).json({ error: 'Run not found.' });
					return;
				}
				const repo = repository && typeof repository.domAnalyticsSummary === 'function' ? repository : null;
				if (!repo) {
					// Local mode: surface what the session record itself holds
					// (session.domIntelligence.modules from the orchestrator's
					// stored aggregate — the same data the report section uses).
					const modules = Array.isArray(session.domIntelligence?.modules) ? session.domIntelligence.modules : [];
					response.set('Cache-Control', 'no-store');
					response.json({
						available: false,
						reason: 'Per-run DOM analytics rows are stored only in postgres mode; showing the session record.',
						rows: modules.map(m => ({
							moduleId: m.id, domStatus: m.status ?? 'not run', moduleOutcome: null,
							checks: m.checks ?? null, findings: m.findings ?? 0, evidence: 0, errors: 0,
							durationMs: 0, updatedAt: undefined
						}))
					});
					return;
				}
				const rows = await repo.domAnalyticsSummary({ runId: request.params.id, limit: boundedLimit(request.query.limit) });
				response.set('Cache-Control', 'no-store');
				response.json({ available: true, rows });
			} catch (error) {
				onError?.(error, request, response) ?? response.status(500).json({ error: 'DOM analytics query failed.' });
			}
		});

		// Cross-run comparison (Phase 13.5): previous vs current DOM module
		// results, guarded by COMPATIBLE-CONFIGURATION checks — only the same
		// target URL with DOM module data on both sides is comparable; runs on
		// unrelated targets are NEVER compared as equivalent. With ?with=
		// explicitly naming a run id, that run must also pass the guard (409
		// with the reason otherwise). Without ?with=, the most recent prior
		// compatible run for the same target is selected — none → honest
		// empty comparison with a reason, never a fabricated baseline.
		app.get('/api/sessions/:id/dom-analytics/compare', async (request, response) => {
			try {
				const session = await services.runs.getAny?.(request.params.id);
				if (!session) {
					response.status(404).json({ error: 'Run not found.' });
					return;
				}
				const moduleRowsOf = s => Array.isArray(s?.domIntelligence?.modules) && s.domIntelligence.modules.length > 0;
				if (!moduleRowsOf(session)) {
					response.status(409).json({ error: 'This run has no DOM module records to compare.' });
					return;
				}
				const withId = typeof request.query.with === 'string' && request.query.with.trim() !== ''
					? request.query.with.trim()
					: null;
				let other = null;
				let autoSelected = false;
				if (withId) {
					other = await services.runs.getAny?.(withId);
					if (!other) {
						response.status(404).json({ error: 'Comparison run not found.' });
						return;
					}
				} else {
					// Auto-select the most recent prior compatible run: same
					// exact target URL, DOM module data present, not this run.
					const candidates = await services.runs.list?.({ limit: 100 }).catch?.(() => []) ?? [];
					const prior = candidates
						.filter(run => run && run.id !== session.id && run.targetUrl === session.targetUrl)
						.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
					for (const candidate of prior) {
						const detail = await services.runs.getAny?.(candidate.id);
						if (moduleRowsOf(detail)) { other = detail; autoSelected = true; break; }
					}
					if (!other) {
						response.set('Cache-Control', 'no-store');
						response.json({ comparable: false, reason: 'No earlier run of the same target recorded DOM module results — nothing to compare yet.', modules: [] });
						return;
					}
				}
				// Compatibility guard: unrelated executions are never
				// equivalent. Same target URL + DOM data on both sides.
				if (other.targetUrl !== session.targetUrl) {
					response.status(409).json({ error: 'Runs target different URLs — their DOM results are not comparable.' });
					return;
				}
				if (!moduleRowsOf(other)) {
					response.status(409).json({ error: 'The comparison run has no DOM module records (the DOM Engine did not run or recorded nothing).' });
					return;
				}
				if (other.id === session.id) {
					response.status(409).json({ error: 'A run cannot be compared with itself.' });
					return;
				}
				const rowsOf = s => new Map((s.domIntelligence.modules ?? []).map(m => [m.id, m]));
				const previousRows = rowsOf(other);
				const currentRows = rowsOf(session);
				const moduleIds = [...new Set([...previousRows.keys(), ...currentRows.keys()])].sort();
				const modules = moduleIds.map(id => {
					const before = previousRows.get(id);
					const after = currentRows.get(id);
					const delta = (a, b) => a === undefined || b === undefined ? null : b - a;
					const statusBefore = before?.status ?? 'absent';
					const statusAfter = after?.status ?? 'absent';
					const transition = !before ? 'new' : !after ? 'gone' : statusBefore === statusAfter ? 'unchanged' : 'changed';
					return {
						moduleId: id,
						statusBefore, statusAfter, transition,
						checks: {
							passed: delta(before?.checks?.passed, after?.checks?.passed),
							failed: delta(before?.checks?.failed, after?.checks?.failed)
						},
						findings: delta(before?.findings, after?.findings),
						reasonAfter: after?.reason ?? null,
						reasonBefore: before?.reason ?? null
					};
				});
				response.set('Cache-Control', 'no-store');
				response.json({
					comparable: true,
					autoSelected,
					currentRun: { id: session.id, startedAt: session.startedAt, targetUrl: session.targetUrl },
					previousRun: { id: other.id, startedAt: other.startedAt, targetUrl: other.targetUrl },
					modules
				});
			} catch (error) {
				onError?.(error, request, response) ?? response.status(500).json({ error: 'DOM analytics comparison failed.' });
			}
		});
	};
}
