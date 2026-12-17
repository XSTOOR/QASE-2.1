/**
 * Bug report REST surface (Phase 6): /api/bugs — CRUD with server-side
 * BUG-XXXX numbering and auto environment association, mounted like testCaseApi.
 *
 * Phase 14 P14-1 (#25128): mutations (POST/PATCH/DELETE/occurrences) now
 * require owner/admin/developer roles; viewer/pilot are read-only. Every
 * mutation writes a security-event audit record (denials AND successes) via
 * the shared accessGuard. The audit sink never breaks the request.
 */
import { BugValidationError } from './bugService.js';
import { requireExecutionRole, auditRecord } from './security/accessGuard.js';

export function createBugRoutes({ bugs, onError, auditLog = null, authRequired = true, runs = null }) {
	const gate = (request, response, operation, resourceId) =>
		requireExecutionRole({ request, response, auditLog, operation, resourceType: 'bug', resourceId, authRequired });
	const auditAllowed = (request, operation, resourceId, detail) =>
		auditRecord(auditLog, { request, category: 'security-event', operation, resourceType: 'bug', resourceId, outcome: 'ALLOWED', authorizationDecision: `role=${request.auth?.role ?? 'none'}`, detail });

	return (app) => {
		app.get('/api/bugs', async (request, response) => {
			try {
				const query = request.query ?? {};
				const filters = {};
				if (query.search) filters.search = String(query.search);
				if (query.status) filters.status = String(query.status);
				if (query.severity) filters.severity = String(query.severity);
				if (query.environmentId) filters.environmentId = String(query.environmentId);
				// Phase 12 (#22881): priority (separate from severity) and
				// fingerprint filters. Phase 12 (#22884): linkedRunId — the
				// per-run report surface lists only that run's bugs.
				if (query.priority) filters.priority = String(query.priority);
				if (query.fingerprint) filters.fingerprint = String(query.fingerprint);
				if (query.linkedRunId) filters.linkedRunId = String(query.linkedRunId).slice(0, 128);
				const rows = await bugs.list(filters);
				response.set('Cache-Control', 'no-store');
				response.json({ total: rows.length, bugs: rows });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/bugs', async (request, response) => {
			try {
				if (!gate(request, response, 'bug-create', null)) return;
				const record = await bugs.create(request.body ?? {});
				auditAllowed(request, 'bug-create', record?.bugNumber ?? null, { title: record?.title });
				response.status(201).json(record);
			} catch (error) {
				if (error?.code === 'QASE_BUG_INVALID') {
					response.status(422).json({ error: error.message, code: error.code });
					return;
				}
				onError(request, response, error);
			}
		});

		app.get('/api/bugs/:bugNumber', async (request, response) => {
			try {
				const record = await bugs.get(request.params.bugNumber);
				if (!record) {
					response.status(404).json({ error: 'Unknown bug.' });
					return;
				}
				response.set('Cache-Control', 'no-store');
				response.json(record);
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.patch('/api/bugs/:bugNumber', async (request, response) => {
			try {
				if (!gate(request, response, 'bug-update', request.params.bugNumber)) return;
				const record = await bugs.update(request.params.bugNumber, request.body ?? {});
				if (!record) {
					response.status(404).json({ error: 'Unknown bug.' });
					return;
				}
				auditAllowed(request, 'bug-update', record.bugNumber, { fields: Object.keys(request.body ?? {}) });
				response.json(record);
			} catch (error) {
				if (error?.code === 'QASE_BUG_INVALID') {
					response.status(422).json({ error: error.message, code: error.code });
					return;
				}
				onError(request, response, error);
			}
		});

		app.delete('/api/bugs/:bugNumber', async (request, response) => {
			try {
				if (!gate(request, response, 'bug-delete', request.params.bugNumber)) return;
				const record = await bugs.remove(request.params.bugNumber);
				if (!record) {
					response.status(404).json({ error: 'Unknown bug.' });
					return;
				}
				auditAllowed(request, 'bug-delete', record.bugNumber, { title: record?.title });
				response.status(204).end();
			} catch (error) {
				onError(request, response, error);
			}
		});

		// Phase 12 (#22881): append-only occurrence history. Pure append —
		// never touches status/severity/priority/assignment (spec §7: never
		// auto-delete/overwrite/merge). 400 on a malformed body.
		if (typeof bugs.appendOccurrence === 'function') {
			app.post('/api/bugs/:bugNumber/occurrences', async (request, response) => {
				try {
					if (!gate(request, response, 'bug-occurrence-append', request.params.bugNumber)) return;
					const body = request.body ?? {};
					const occurrence = {
						findingId: typeof body.findingId === 'string' ? body.findingId.slice(0, 128) : undefined,
						runId: typeof body.runId === 'string' ? body.runId.slice(0, 128) : undefined,
						ts: body.ts ?? Date.now(),
						matchedOn: Array.isArray(body.matchedOn)
							? body.matchedOn.map((key) => String(key).slice(0, 32)).filter(Boolean).slice(0, 4)
							: undefined,
						bugNumber: typeof body.bugNumber === 'string' ? body.bugNumber.slice(0, 16) : undefined
					};
					if (!occurrence.findingId && !occurrence.runId) {
						response.status(400).json({ error: 'occurrence requires findingId or runId.' });
						return;
					}
					const record = await bugs.appendOccurrence(request.params.bugNumber, occurrence);
					if (!record) {
						response.status(404).json({ error: 'Unknown bug.' });
						return;
					}
					auditAllowed(request, 'bug-occurrence-append', record.bugNumber, { runId: occurrence.runId ?? null });
					response.json(record);
				} catch (error) {
					onError(request, response, error);
				}
			});
		}
	};
}
