'use strict';
/**
 * PHASE 09 · #24368/#24369: Edge Dynamic DOM & Animation findings — status API.
 *
 * PATCH /api/sessions/:id/edge-dynamic/issues/:findingId/status
 *   body: { status: 'open' | 'fixed' | 'ignored' | 'requires_revalidation' }
 *
 * Session-scoped, additive session state (session.edgeDynIssueStatuses),
 * persisted through the run store's queued commit — the same contract as
 * the networkRuntime issue status route (Phase 10N #24430). No new tables,
 * no schema change. Unknown finding id → 404 honest reason; bad status →
 * 422 (route conventions).
 *
 * The finding id namespace is the edge-dynamic findings panel's row ids
 * (edyn-<fingerprint>, from collectEdgeDynamicFindings) — validated
 * against the real fingerprints in the run's edgeDynamic cycles, never
 * fabricated success.
 */

import { EDGE_DYN_ISSUE_STATUSES, EDGE_DYN_ISSUE_STATUS_DEFAULT } from '../../public/edgeDynamicIssueStatuses.js';

export function createEdgeDynamicIssueStatusRoutes({ services, onError = () => {} }) {
	return app => {
		app.patch('/api/sessions/:id/edge-dynamic/issues/:findingId/status', async (request, response) => {
			try {
				const session = await services.runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'No such session.' });

				const cycles = Array.isArray(session.domIntelPhaseReports?.edgeDynamic)
					? session.domIntelPhaseReports.edgeDynamic.filter(Boolean)
					: [];
				// Known finding fingerprints: every finding in every route's
				// cycleReport (the panel builds row ids as edyn-<fingerprint>).
				const knownFingerprints = new Set();
				for (const cycle of cycles) {
					for (const sub of cycle.subcategories ?? []) {
						for (const route of sub.routes ?? []) {
							for (const finding of route.cycleReport?.findings ?? []) {
								const fingerprint = finding?.fingerprint ?? finding?.id;
								if (fingerprint) knownFingerprints.add(String(fingerprint));
							}
						}
					}
				}
				if (!knownFingerprints.size) {
					return response.status(404).json({ error: 'No Edge Dynamic DOM findings recorded for this session.' });
				}
				const rawId = String(request.params.findingId ?? '');
				const fingerprint = rawId.startsWith('edyn-') ? rawId.slice(5) : rawId;
				if (!knownFingerprints.has(fingerprint)) {
					return response.status(404).json({ error: 'No such Edge Dynamic DOM finding on this session.' });
				}

				const status = request.body?.status;
				if (!EDGE_DYN_ISSUE_STATUSES.includes(status)) {
					return response.status(422).json({ error: `Status must be one of: ${EDGE_DYN_ISSUE_STATUSES.join(', ')}.` });
				}

				// Mutate the in-memory session, then persist through the SAME
				// commit path every other run mutation uses (queued event log;
				// optimistic-version conflict restores the snapshot upstream).
				session.edgeDynIssueStatuses ??= {};
				const previous = session.edgeDynIssueStatuses[rawId] ?? EDGE_DYN_ISSUE_STATUS_DEFAULT;
				session.edgeDynIssueStatuses[rawId] = status;
				try {
					await services.runs.commit(session, 'edge-dynamic-issue-status', {
						findingId: rawId, status, previous
					});
				} catch (commitError) {
					// The commit restores the session snapshot on conflict — the
					// response reports the failure honestly.
					return response.status(409).json({ error: 'The run changed while saving — retry the status change.' });
				}
				return response.json({ findingId: rawId, status, previous });
			} catch (error) {
				onError(error, request, response);
				return response.status(500).json({ error: 'Failed to set the finding status.' });
			}
		});
	};
}
