/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · API surface
 * (ticket #23807).
 *
 * Read-only routes over the Phase 05 storage (Safari-tagged, snapshot
 * section) — same conventions as phase4Api:
 *
 *   GET /api/safari/dom-snapshots?runId=…&executionId=…  — stored snapshots (chronological)
 *   GET /api/safari/dom-snapshots/:snapshotId            — one snapshot (metadata + documents)
 *   GET /api/safari/dom-diffs?executionId=…              — stored difference reports
 *   GET /api/safari/dom-diffs/:diffId                    — one report
 *   POST /api/safari/dom-diffs/compare                   — historical comparison of two stored
 *                                                          snapshot IDs (same document identity)
 *
 * Honesty rules:
 *  - never fabricates: no stored data → explicit empty state (executed:false)
 *  - read-only: capture/execution stays behind the Phase Execution Controller
 *  - GETs: Cache-Control no-store; errors never leak stack traces
 *  - roles: owner/admin/developer/viewer
 */
import { createSafariSnapshotComparator } from './snapshotCompare.js';

const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

function authorizeRead(request, response) {
	const role = request?.auth?.role;
	const userId = request?.auth?.userId;
	if (!userId) {
		response.status(401).json({ error: 'Authentication required.' });
		return false;
	}
	if (!READ_ROLES.includes(role)) {
		response.status(403).json({ code: 'SAFARI_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
		return false;
	}
	return true;
}

function emptySnapshotsBody() {
	return {
		executed: false,
		status: 'not_executed',
		reason: 'No Safari DOM snapshots have been stored yet (Phase 05 execution requires a real macOS WebDriver endpoint, or the webkit-gated test suite).',
		snapshots: [],
		count: 0,
	};
}

function emptyDiffsBody() {
	return {
		executed: false,
		status: 'not_executed',
		reason: 'No Safari DOM difference reports have been stored yet.',
		diffs: [],
		count: 0,
	};
}

/**
 * Route factory.
 * @param {object} deps
 *   - storage: createSafariSnapshotStorage instance
 *   - comparatorFactory: () => comparator (defaults to createSafariSnapshotComparator)
 *   - classifyReport: ({comparison, context}) => report (defaults null → raw comparison)
 *   - onError: app-level safe error responder
 */
export function createSafariSnapshotRoutes({ storage = null, comparatorFactory = null, classifyReport = null, onError } = {}) {
	const makeComparator = comparatorFactory ?? (() => createSafariSnapshotComparator({}));

	return (app) => {

		// ── Stored snapshots (list) ───────────────────────────────
		app.get('/api/safari/dom-snapshots', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage) {
					return response.status(503).json({ code: 'SAFARI_SNAPSHOT_STORAGE_UNAVAILABLE', error: 'The Safari snapshot storage is not available in this deployment mode.' });
				}
				const { runId, executionId } = request.query ?? {};
				const entries = storage.list({ runId: runId || undefined, executionId: executionId || undefined });
				if (!entries.length) {
					return response.set('Cache-Control', 'no-store').json(emptySnapshotsBody());
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: 'ok',
					count: entries.length,
					snapshots: entries.map(entry => ({
						snapshotId: entry.snapshotId,
						sequenceNumber: entry.sequenceNumber,
						runId: entry.runId,
						executionId: entry.executionId,
						pageUrl: entry.pageUrl,
						browser: 'Safari',
						storedAt: entry.storedAt,
						status: entry.snapshot?.snapshotStatus ?? null,
						documents: entry.snapshot?.documents?.length ?? 0,
						elements: (entry.snapshot?.documents ?? []).reduce((sum, d) => sum + (d.elements?.length ?? 0), 0),
					})),
				});
			} catch (error) {
				onError(request, response, error, 500);
			}
		});

		// ── One snapshot ─────────────────────────────────────────
		app.get('/api/safari/dom-snapshots/:snapshotId', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage) {
					return response.status(503).json({ code: 'SAFARI_SNAPSHOT_STORAGE_UNAVAILABLE', error: 'The Safari snapshot storage is not available in this deployment mode.' });
				}
				const entry = storage.get(String(request.params.snapshotId ?? ''));
				if (!entry) {
					return response.status(404).json({ code: 'SNAPSHOT_NOT_FOUND', error: 'No stored Safari snapshot with that id (it may have been evicted by retention; its dependent diff was removed with it).' });
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: 'ok',
					browser: 'Safari',
					metadata: { snapshotId: entry.snapshotId, sequenceNumber: entry.sequenceNumber, runId: entry.runId, executionId: entry.executionId, pageUrl: entry.pageUrl, storedAt: entry.storedAt },
					snapshot: entry.snapshot,
				});
			} catch (error) {
				onError(request, response, error, 500);
			}
		});

		// ── Stored difference reports (list) ─────────────────────
		app.get('/api/safari/dom-diffs', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage) {
					return response.status(503).json({ code: 'SAFARI_SNAPSHOT_STORAGE_UNAVAILABLE', error: 'The Safari snapshot storage is not available in this deployment mode.' });
				}
				const { executionId } = request.query ?? {};
				const records = storage.listDiffs({ executionId: executionId || undefined });
				if (!records.length) {
					return response.set('Cache-Control', 'no-store').json(emptyDiffsBody());
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: 'ok',
					count: records.length,
					diffs: records.map(record => ({
						diffId: record.diffId,
						snapshotId: record.snapshotId,
						previousSnapshotId: record.previousSnapshotId,
						executionId: record.executionId,
						browser: 'Safari',
						storedAt: record.storedAt,
						totalChanges: record.report?.totalChanges ?? record.report?.counts ? Object.values(record.report?.counts ?? {}).reduce((sum, count) => sum + count, 0) : 0,
					})),
				});
			} catch (error) {
				onError(request, response, error, 500);
			}
		});

		// ── One difference report ────────────────────────────────
		app.get('/api/safari/dom-diffs/:diffId', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage) {
					return response.status(503).json({ code: 'SAFARI_SNAPSHOT_STORAGE_UNAVAILABLE', error: 'The Safari snapshot storage is not available in this deployment mode.' });
				}
				const record = storage.getDiff(String(request.params.diffId ?? ''));
				if (!record) {
					return response.status(404).json({ code: 'DIFF_NOT_FOUND', error: 'No stored Safari difference report with that id.' });
				}
				response.set('Cache-Control', 'no-store').json({ executed: true, status: 'ok', browser: 'Safari', report: record.report });
			} catch (error) {
				onError(request, response, error, 500);
			}
		});

		// ── Historical comparison (POST: two stored snapshot ids) ─
		app.post('/api/safari/dom-diffs/compare', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage) {
					return response.status(503).json({ code: 'SAFARI_SNAPSHOT_STORAGE_UNAVAILABLE', error: 'The Safari snapshot storage is not available in this deployment mode.' });
				}
				const { firstSnapshotId, secondSnapshotId } = request.body ?? {};
				if (!firstSnapshotId || !secondSnapshotId) {
					return response.status(400).json({ code: 'SNAPSHOT_IDS_REQUIRED', error: 'Both firstSnapshotId and secondSnapshotId are required.' });
				}
				const pair = storage.comparisonPair(String(firstSnapshotId), String(secondSnapshotId));
				if (!pair.ok) {
					const status = pair.code === 'SNAPSHOT_NOT_FOUND' ? 404 : 409;
					return response.status(status).json({ code: pair.code, error: pair.reason });
				}
				const comparator = makeComparator();
				const comparison = await comparator.compare(pair.previous, pair.current);
				const report = typeof classifyReport === 'function' ? classifyReport({ comparison, previousSnapshot: pair.previous, currentSnapshot: pair.current }) : comparison;
				response.set('Cache-Control', 'no-store').json({ executed: true, status: 'ok', browser: 'Safari', report });
			} catch (error) {
				onError(request, response, error, 500);
			}
		});
	};
}
