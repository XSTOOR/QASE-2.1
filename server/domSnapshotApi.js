/**
 * DOM Snapshot & Change Detection Engine (Phase 05.5): read-only REST
 * surface for snapshot history and diff reports, scoped per QA run.
 *
 * Routes (all under /api/sessions/:id — the run's own scope gates access
 * through the same requireSession owner check as every other run route):
 *   GET /api/sessions/:id/dom-snapshots              — summary list
 *   GET /api/sessions/:id/dom-snapshots/:snapshotId — full (decompressed) payload
 *   GET /api/sessions/:id/dom-diffs                  — diff report list
 *   GET /api/sessions/:id/dom-diffs/:diffId          — single diff report
 *
 * Postgres mode: repository.listDomSnapshots / listDomSnapshotPayloads /
 * listDomDiffs (migration 047 + 049). Local mode: the session's stored
 * summary list (session.domSnapshots) — full payloads are NOT kept in the
 * local session aggregate, so detail requests answer 404 honestly rather
 * than fabricating data. Sensitive values were already redacted at capture
 * time; nothing here re-redacts or un-redacts.
 */
import { decompressSnapshot } from './dom/snapshotEngine.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

function boundedLimit(raw) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(number));
}

export function createDomSnapshotRoutes({ services, repository = null, onError }) {
	return (app) => {
		/** Owner-scoped session lookup — the same contract as every run route. */
		async function requireSession(request, response) {
			const session = await services.runs.get(request.params.id);
			if (!session) {
				response.status(404).json({ error: 'No such session.' });
				return undefined;
			}
			return session;
		}

		app.get('/api/sessions/:id/dom-snapshots', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				const limit = boundedLimit(request.query?.limit);
				if (repository?.listDomSnapshots) {
					const rows = await repository.listDomSnapshots({ runId: session.id, limit });
					response.set('Cache-Control', 'no-store').json({ snapshots: rows });
					return;
				}
				// Local mode: the session aggregate carries the summary list.
				const summaries = Array.isArray(session.domSnapshots) ? session.domSnapshots : [];
				response.set('Cache-Control', 'no-store').json({ snapshots: summaries.slice(-limit).reverse() });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.get('/api/sessions/:id/dom-snapshots/:snapshotId', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				if (!repository?.listDomSnapshotPayloads) {
					// Local mode never stores full payloads in the session
					// aggregate — honest 404, never a fabricated snapshot.
					response.status(404).json({ error: 'Full snapshot payloads are not stored in this deployment mode.' });
					return;
				}
				const rows = await repository.listDomSnapshotPayloads({ runId: session.id, snapshotId: request.params.snapshotId });
				const row = Array.isArray(rows) ? rows[0] : null;
				if (!row) {
					response.status(404).json({ error: 'No such snapshot for this run.' });
					return;
				}
				const snapshot = decompressSnapshot({ payload: row.payload, compressed: row.compressed, encoding: row.encoding });
				response.set('Cache-Control', 'no-store').json({ snapshot: { snapshotId: row.snapshotId, snapshotStatus: row.snapshot_status ?? row.snapshotStatus, capturedAt: row.captured_at ?? row.capturedAt, payload: snapshot } });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.get('/api/sessions/:id/dom-diffs', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				if (repository?.listDomDiffs) {
					const rows = await repository.listDomDiffs({ runId: session.id, limit: boundedLimit(request.query?.limit) });
					response.set('Cache-Control', 'no-store').json({ diffs: rows });
					return;
				}
				// Local mode: diff reports ride the run event log, not the
				// session aggregate — the list is the honest empty set.
				response.set('Cache-Control', 'no-store').json({ diffs: [] });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.get('/api/sessions/:id/dom-diffs/:diffId', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				if (!repository?.listDomDiffReports) {
					response.status(404).json({ error: 'Diff reports are not stored in this deployment mode.' });
					return;
				}
				// diffId is the current snapshot id of the pair; the previous id
				// (when present) narrows to exactly one pair.
				const [previousId, currentId] = String(request.params.diffId).split('..');
				const rows = await repository.listDomDiffReports({
					runId: session.id,
					previousSnapshotId: previousId || null,
					currentSnapshotId: currentId ?? request.params.diffId,
				});
				const row = Array.isArray(rows) ? rows[0] : null;
				if (!row) {
					response.status(404).json({ error: 'No such diff for this run.' });
					return;
				}
				response.set('Cache-Control', 'no-store').json({ diff: row.report ?? row });
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
