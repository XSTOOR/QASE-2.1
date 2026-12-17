import { fileURLToPath } from 'node:url';
/**
 * PROMPT C · C2 (#25047) — Investigation REST routes.
 *
 * Mounted at /api/edge-investigations (inside the /api auth+CSRF gate in
 * app.js — no separate transport), following the edgeOrchestrationRoutes
 * house style: role-gated mutations (owner/admin/developer), read for
 * viewer too, bounded limits, Cache-Control no-store on GETs, audited 403s,
 * honest 503 when the store is unwired, onError never leaks stacks.
 *
 * Routes:
 *   POST /                                   create an investigation from a REAL failure record
 *   POST /from-audit                          bulk-import failure records from the C1 audit
 *   GET  /                                    list with status/phase/category/priority filters
 *   GET  /:id                                 full record (immutable original evidence + history)
 *   POST /:id/transition                      lifecycle transition (14-status guard, no New→Resolved)
 *   POST /:id/analysis                        update analysis fields (root cause, fix, priority...)
 *   POST /:id/analyze                         run the deterministic C3 root-cause engine on the
 *                                              stored record and persist the advisory patch
 *   POST /:id/revalidations                   append a revalidation record (append-only)
 *   POST /:id/revalidate                      C5 §12 regression sequence: re-run the original
 *                                              failing test + related/dependency tests +
 *                                              a REAL Edge browser-behavior check, capture
 *                                              evidence, and append the revalidation. The
 *                                              engine only PROPOSES the next lifecycle status —
 *                                              it never transitions the record itself.
 *
 * No bug creation, no auto-resolution — the investigation references
 * bugs/findings/runs; it never duplicates them.
 */
import { INVESTIGATION_STATUSES, INVESTIGATION_PRIORITIES } from './vocabularies.js';
import { InvestigationValidationError } from './investigationStore.js';
import { analyzeRootCause } from './rootCause.js';
import { createRegressionEngine } from './regressionEngine.js';
import { createEdgeBrowserCheck } from './edgeBrowserCheck.js';
import { createSuiteRunner } from './suiteRunner.js';
import { createResolutionReporter } from './resolutionReport.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

function boundedLimit(raw) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(n));
}

function actorOf(request) {
	const identity = request?.auth ?? {};
	return String(identity.email ?? identity.userId ?? 'unknown').slice(0, 128);
}

/**
 * Route factory.
 * @param {object} deps
 *  - store: createInvestigationStore() facade (or null → honest 503)
 *  - auditLog: shared audit logger (best-effort)
 *  - onError: shared safe error responder
 */
export function createEdgeInvestigationRoutes({ store = null, auditLog = null, crossBrowserResults = null, onError }) {

	// C5 §12: the regression engine composes store revalidations with REAL
	// test runners: suiteRunner re-executes named .test.js files under
	// this checkout as subprocesses (original/related/dependency tests), and the
	// real-Edge browser-behavior gate is ALWAYS constructed per request so
	// callers cannot skip it — a revalidation without a browser check is
	// recorded as Blocked, never Passed. No auto-resolve: the engine proposes.
	const suiteRunner = createSuiteRunner({ rootDir: fileURLToPath(new URL('../../../', import.meta.url)), nodeBin: process.execPath });
	const regressionEngine = store ? createRegressionEngine({ store, suiteRunner }) : null;
	// C6 Reports A–E: built ONLY from real store records; cross-browser suite
	// numbers come from a caller-supplied provider that reads REAL sweep
	// results (never fabricated here). Absent suites are reported as
	// 'not run in this session'.
	const resolutionReporter = store ? createResolutionReporter({ store }) : null;
	const crossBrowserProvider = typeof crossBrowserResults === 'function' ? crossBrowserResults : null;

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'EDGE_INV_FORBIDDEN', error: 'Authentication is required.' });
			return false;
		}
		if (!ACTION_ROLES.includes(role)) {
			audit({ action: 'edge-investigation-denied', actor: actorOf(request), role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'EDGE_INV_FORBIDDEN', error: `This action is limited to ${ACTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(401).json({ error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(role)) {
			response.status(403).json({ code: 'EDGE_INV_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function storeUnavailable(response) {
		response.status(503).json({
			code: 'EDGE_INV_UNAVAILABLE',
			error: 'The Edge investigation store is not available in this deployment mode.',
		});
	}

	function invalid(response, message) {
		response.status(422).json({ code: 'QASE_INV_INVALID', error: message });
	}

	return (app) => {
		app.get('/api/edge-investigations', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!store) return storeUnavailable(response);
				const { status, phase, category, priority } = request.query ?? {};
				const investigations = await store.list({
					status: status ? String(status) : undefined,
					phase: phase ? String(phase) : undefined,
					category: category ? String(category) : undefined,
					priority: priority ? String(priority) : undefined,
					limit: boundedLimit(request.query?.limit),
				});
				response.set('Cache-Control', 'no-store');
				response.json({
					investigations,
					count: investigations.length,
					vocabularies: { statuses: INVESTIGATION_STATUSES, priorities: INVESTIGATION_PRIORITIES },
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/edge-investigations', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store) return storeUnavailable(response);
				const record = await store.create(request.body ?? {}, { actor: actorOf(request) });
				audit({ action: 'edge-investigation-created', actor: actorOf(request), investigationId: record.id, phase: record.affectedPhase, category: record.failureCategory });
				response.status(201).json({ investigation: record });
			} catch (error) {
				if (error instanceof InvestigationValidationError) return invalid(response, String(error.message));
				onError(request, response, error);
			}
		});

		app.post('/api/edge-investigations/from-audit', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store) return storeUnavailable(response);
				const records = request.body?.records;
				if (!Array.isArray(records)) {
					return response.status(400).json({ code: 'EDGE_INV_BAD_REQUEST', error: 'body.records must be an array of failure records (from the C1 audit).' });
				}
				if (records.length > 500) {
					return response.status(400).json({ code: 'EDGE_INV_BAD_REQUEST', error: 'records is limited to 500 entries per import.' });
				}
				const result = await store.createFromAudit(records, { actor: actorOf(request) });
				audit({ action: 'edge-investigation-import', actor: actorOf(request), created: result.created.length, skipped: result.skipped.length });
				response.status(201).json({ created: result.created.length, skipped: result.skipped.length, investigations: result.created.map(r => r.id), skipReasons: result.skipped });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.get('/api/edge-investigations/:id', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!store) return storeUnavailable(response);
				const record = await store.get(String(request.params.id));
				if (!record) {
					return response.status(404).json({ code: 'EDGE_INV_NOT_FOUND', error: `Investigation '${request.params.id}' not found.` });
				}
				response.set('Cache-Control', 'no-store');
				response.json({ investigation: record });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/edge-investigations/:id/transition', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store) return storeUnavailable(response);
				const { to, note, evidence } = request.body ?? {};
				if (!to || typeof to !== 'string') {
					return response.status(400).json({ code: 'EDGE_INV_BAD_REQUEST', error: 'body.to is required (target lifecycle status).' });
				}
				const record = await store.transition(String(request.params.id), to, {
					actor: actorOf(request),
					note: note ? String(note) : null,
					evidence: evidence ? String(evidence) : null,
				});
				audit({ action: 'edge-investigation-transition', actor: actorOf(request), investigationId: record.id, from: record.events.at(-1)?.from, to: record.status });
				response.json({ investigation: record });
			} catch (error) {
				if (error instanceof InvestigationValidationError) {
					const message = String(error.message);
					const conflict = /illegal transition|already '.*'|cannot mark .* Verified|Resolved requires/.test(message);
					return response.status(conflict ? 409 : 422).json({ code: 'QASE_INV_INVALID', error: message });
				}
				onError(request, response, error);
			}
		});

		app.post('/api/edge-investigations/:id/analysis', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store) return storeUnavailable(response);
				const record = await store.updateAnalysis(String(request.params.id), request.body ?? {}, { actor: actorOf(request) });
				audit({ action: 'edge-investigation-analysis', actor: actorOf(request), investigationId: record.id });
				response.json({ investigation: record });
			} catch (error) {
				if (error instanceof InvestigationValidationError) {
					const message = String(error.message);
					return response.status(/not found/.test(message) ? 404 : 422).json({ code: 'QASE_INV_INVALID', error: message });
				}
				onError(request, response, error);
			}
		});

		app.post('/api/edge-investigations/:id/analyze', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store) return storeUnavailable(response);
				// C3 engine: deterministic, evidence-only, advisory (never auto-transitions
				// the record). Engine refusal (unknown cause) returns the honest analysis
				// without persisting a fabricated one.
				const current = await store.get(String(request.params.id));
				if (!current) {
					return response.status(404).json({ code: 'QASE_INV_INVALID', error: `Investigation '${request.params.id}' not found.` });
				}
				const result = analyzeRootCause(current);
				const updated = await store.updateAnalysis(String(request.params.id), {
					rootCause: result.rootCause,
					rootCauseCategory: result.rootCauseCategory,
					rootCauseConfidence: result.rootCauseConfidence,
				}, { actor: actorOf(request) });
				audit({ action: 'edge-investigation-analyze', actor: actorOf(request), investigationId: updated.id, category: updated.rootCauseCategory, confidence: updated.rootCauseConfidence });
				response.json({ investigation: updated, analysis: result });
			} catch (error) {
				if (error instanceof InvestigationValidationError) {
					const message = String(error.message);
					return response.status(/not found/.test(message) ? 404 : 422).json({ code: 'QASE_INV_INVALID', error: message });
				}
				onError(request, response, error);
			}
		});

		app.post('/api/edge-investigations/:id/revalidations', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store) return storeUnavailable(response);
				const record = await store.appendRevalidation(String(request.params.id), request.body ?? {}, { actor: actorOf(request) });
				audit({ action: 'edge-investigation-revalidation', actor: actorOf(request), investigationId: record.id, status: record.revalidations.at(-1)?.status });
				response.status(201).json({ investigation: record });
			} catch (error) {
				if (error instanceof InvestigationValidationError) {
					const message = String(error.message);
					return response.status(/not found/.test(message) ? 404 : 422).json({ code: 'QASE_INV_INVALID', error: message });
				}
				onError(request, response, error);
			}
		});

		// C5 §12 (#25050) — full revalidation sequence. Callers supply:
		//   body.targetUrl   the URL the fix must actually load in real Edge
		//   body.original    { name, kind } (unit tests run server-side via the
		//                    runner registry below; if no runner matches, the
		//                    result is honestly Blocked, never invented)
		//   body.related / body.dependencies  optional arrays of { name, kind }
		// The engine appends the revalidation (with before/after evidence refs)
		// and returns the PROPOSED next status — the caller must accept it via
		// /transition. No auto-resolve, no auto-Verified.
		app.post('/api/edge-investigations/:id/revalidate', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!store || !regressionEngine) return storeUnavailable(response);
				const id = String(request.params.id);
				const current = await store.get(id);
				if (!current) {
					return response.status(404).json({ code: 'EDGE_INV_NOT_FOUND', error: `Investigation '${id}' not found.` });
				}
				const body = request.body ?? {};
				const targetUrl = body.targetUrl ? String(body.targetUrl) : null;
				if (!targetUrl) {
					return response.status(400).json({ code: 'EDGE_INV_BAD_REQUEST', error: 'body.targetUrl is required — a revalidation must exercise real browser behavior at a concrete URL.' });
				}

				const tasks = {};
				const toTask = entry => ({
					name: String(entry?.name ?? 'unnamed'),
					kind: String(entry?.kind ?? 'unit'),
					run: regressionEngine.lookupRunner
						? regressionEngine.lookupRunner(String(entry?.name ?? ''), String(entry?.kind ?? 'unit'))
						: null,
				});
				const build = (raw, bucket) => {
					const entries = Array.isArray(raw) ? raw : (raw ? [raw] : []);
					tasks[bucket] = entries.map(toTask);
				};
				build(body.related, 'related');
				build(body.dependencies, 'dependencies');
				// 'original' is a single task (the engine's contract): accept either
				// a bare object or a one-element array.
				const originalRaw = Array.isArray(body.original) ? body.original[0] : body.original;
				tasks.original = originalRaw ? toTask(originalRaw) : undefined;

				const runId = `reval-${id}-${Date.now()}`;
				const browserCheck = createEdgeBrowserCheck({
					env: process.env,
					targetUrl,
					runId,
					trustedOrigins: [targetUrl],
				});

				const out = await regressionEngine.runSequence({
					investigationId: id,
					tasks,
					browserCheck: browserCheck.run,
					evidence: {
						beforeRef: body.beforeEvidenceRef ? String(body.beforeEvidenceRef) : undefined,
						afterRef: body.afterEvidenceRef ? String(body.afterEvidenceRef) : undefined,
					},
					actor: actorOf(request),
				});
				audit({ action: 'edge-investigation-revalidate', actor: actorOf(request), investigationId: id, status: out.status, proposed: out.proposedTransition });
				response.json({ revalidation: out.revalidation, status: out.status, proposedTransition: out.proposedTransition, results: out.results });
			} catch (error) {
				if (error instanceof InvestigationValidationError) {
					const message = String(error.message);
					return response.status(/not found/.test(message) ? 404 : 422).json({ code: 'QASE_INV_INVALID', error: message });
				}
				onError(request, response, error);
			}
		});

		// C6 (#25051) — Reports A–E. GET /api/edge-investigations/reports/:which
		// (summary | rootCauses | phases | compatibility | outstanding | all).
		// The store is the ONLY data source. Optional ?chromeTests= etc. are
		// ignored — cross-browser numbers must be supplied server-side from
		// real suite results via generate()'s crossBrowser argument; callers
		// cannot inject "green" numbers through the URL.
		app.get('/api/edge-investigations/reports/:which', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!store || !resolutionReporter) return storeUnavailable(response);
				const which = String(request.params.which ?? 'all');
				// Real cross-browser numbers ONLY: a provider reads the actual
				// last sweep result recorded on disk (by the regression sweep
				// runner); a missing/failed provider yields null and Report D
				// honestly reports 'not run in this session'.
				let crossBrowser = null;
				if (crossBrowserProvider) {
					try { crossBrowser = await crossBrowserProvider(); } catch { crossBrowser = null; }
				}
				const report = await resolutionReporter.generate({ which, crossBrowser });
				audit({ action: 'edge-investigation-report', actor: actorOf(request), which });
				response.json({ report });
			} catch (error) {
				const message = String(error?.message ?? error);
				if (/unknown report/.test(message)) {
					return response.status(400).json({ code: 'EDGE_INV_BAD_REQUEST', error: message });
				}
				onError(request, response, error);
			}
		});
	};
}
