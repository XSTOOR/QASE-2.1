'use strict';
/**
 * PHASE 10N · #24430: Network & Runtime findings panel — status API.
 *
 * PATCH /api/sessions/:id/network-runtime/issues/:issueId/status
 *   body: { status: 'open' | 'fixed' | 'ignored' | 'requires_revalidation' }
 *
 * Session-owner scoped (requireSession, same contract as the rerun route).
 * Statuses persist additively on the session
 * (session.networkRuntimeIssueStatuses[issueId] = status) and ride the
 * run store's queued commit — no new tables, no schema change. Unknown
 * issue id → 404 with the honest reason (never fabricated success).
 * The 4xx validation errors match the existing route conventions (422).
 */

import { NETWORK_RUNTIME_ISSUE_STATUSES, NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT } from '../../public/networkRuntimeIssueStatuses.js';

export function createNetworkRuntimeIssueStatusRoutes({ services, onError = () => {} }) {
	return app => {
		app.patch('/api/sessions/:id/network-runtime/issues/:issueId/status', async (request, response) => {
			try {
				const session = await services.runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'No such session.' });

				const cycles = Array.isArray(session.domIntelPhaseReports?.networkRuntime)
					? session.domIntelPhaseReports.networkRuntime.filter(Boolean)
					: [];
				const knownIssueIds = new Set(cycles.flatMap(cycle => (cycle.issues ?? []).map(issue => issue?.id).filter(Boolean)));
				if (!knownIssueIds.size) {
					return response.status(404).json({ error: 'No network-runtime issues recorded for this session.' });
				}
				if (!knownIssueIds.has(request.params.issueId)) {
					return response.status(404).json({ error: 'No such network-runtime issue on this session.' });
				}

				const status = request.body?.status;
				if (!NETWORK_RUNTIME_ISSUE_STATUSES.includes(status)) {
					return response.status(422).json({ error: `Status must be one of: ${NETWORK_RUNTIME_ISSUE_STATUSES.join(', ')}.` });
				}

				// Mutate the in-memory session, then persist through the SAME
				// commit path every other run mutation uses (queued event log;
				// optimistic-version conflict restores the snapshot upstream).
				session.networkRuntimeIssueStatuses ??= {};
				const previous = session.networkRuntimeIssueStatuses[request.params.issueId] ?? NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT;
				session.networkRuntimeIssueStatuses[request.params.issueId] = status;
				try {
					await services.runs.commit(session, 'network-runtime-issue-status', {
						issueId: request.params.issueId, status, previous
					});
				} catch (commitError) {
					// The commit restores the session snapshot on conflict — the
					// response reports the failure honestly.
					return response.status(409).json({ error: 'The run changed while saving — retry the status change.' });
				}
				return response.json({ issueId: request.params.issueId, status, previous });
			} catch (error) {
				onError(error, request, response);
				return response.status(500).json({ error: 'Failed to set the issue status.' });
			}
		});
	};
}
