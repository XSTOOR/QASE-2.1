/**
 * PROMPT B · Phase 5 (#25019/#25126) — Edge E2E validation REST surface.
 *
 * GET  /api/edge-e2e-validation/report      — the latest full validation
 *        report (buildE2eValidationReport shape: phase-wise sections,
 *        compatibility, failed scenarios, production readiness).
 * GET  /api/edge-e2e-validation/scenarios  — the scenario registry
 *        (data-only rows: ids, titles, phases, validation goals).
 * POST /api/edge-e2e-validation/run        — kick off a fresh full-suite
 *        run against the REAL Microsoft Edge (long-running; progress over
 *        the run bus; 202 with the run's startedAt). Never a fake result:
 *        without QASE_BROWSER_TESTS=1 the run records every scenario as
 *        Blocked honestly.
 * GET  /api/edge-e2e-validation/readiness  — the classification only
 *        (Production Ready / Ready with Limitations / Partially Ready /
 *        Not Ready), from the latest report.
 *
 * The latest result is held in memory (a validation run is a diagnostic
 * action, not user data); the report surface is honest about that: when no
 * run has executed, 404 with a clear reason — never an empty success.
 */
import { E2E_SCENARIO_ROWS } from '../edgeE2eValidation/registry.js';
import { buildE2eValidationReport, classifyProductionReadiness } from '../edgeE2eValidation/report.js';

export const EDGE_E2E_VALIDATION_ROUTES_VERSION = '1.0.0';

const READ_ROLES = ['owner', 'admin', 'member', 'viewer'];
const EXECUTION_ROLES = ['owner', 'admin', 'member'];

export function createEdgeE2eValidationRoutes({
	runner = null, // { runSuite() } — injected for tests; default: dynamic import
	auditLog = null,
	onError,
} = {}) {

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* never break the request */ }
	};

	const state = { lastResult: null, lastReport: null, running: false, startedAt: null, finishedAt: null };

	function authorizeRead(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(401).json({ error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(role)) {
			response.status(403).json({ code: 'EDGE_E2E_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'EDGE_E2E_FORBIDDEN', error: 'Authentication is required.' });
			return false;
		}
		if (!EXECUTION_ROLES.includes(role)) {
			audit({ action: 'edge-e2e-validation-denied', actor: userId, role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'EDGE_E2E_FORBIDDEN', error: `This action is limited to ${EXECUTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	async function runSuiteOnce() {
		const { runEdgeE2eValidationSuite } = await import('../edgeE2eValidation/runner.js');
		return runEdgeE2eValidationSuite({ env: process.env, log: () => {} });
	}

	return (app) => {

		// ── Scenario registry (data-only; the board of what will run). ──
		app.get('/api/edge-e2e-validation/scenarios', (request, response) => {
			if (!authorizeRead(request, response)) return;
			response.set('Cache-Control', 'no-store').status(200).json({
				version: EDGE_E2E_VALIDATION_ROUTES_VERSION,
				total: E2E_SCENARIO_ROWS.length,
				scenarios: E2E_SCENARIO_ROWS.map(row => ({
					id: row.id,
					title: row.title,
					phaseId: row.phaseId,
					category: row.category,
					validationGoal: row.validationGoal,
					needsBrowser: row.needsBrowser === true,
					sourceModule: row.sourceModule,
				})),
			});
		});

		// ── Latest report (404 honestly until a run has executed). ──
		app.get('/api/edge-e2e-validation/report', (request, response) => {
			if (!authorizeRead(request, response)) return;
			if (!state.lastResult) {
				response.status(404).json({
					code: 'EDGE_E2E_NO_REPORT',
					error: 'No Edge E2E validation run has been executed yet.',
				});
				return;
			}
			response.set('Cache-Control', 'no-store').status(200).json(state.lastReport);
		});

		// ── Readiness classification (honest: absent until a run exists). ──
		app.get('/api/edge-e2e-validation/readiness', (request, response) => {
			if (!authorizeRead(request, response)) return;
			if (!state.lastReport) {
				response.status(404).json({
					code: 'EDGE_E2E_NO_REPORT',
					error: 'No Edge E2E validation run has been executed yet — the readiness classification requires a real run.',
				});
				return;
			}
			response.set('Cache-Control', 'no-store').status(200).json(classifyProductionReadiness(state.lastReport));
		});

		// ── Run the full suite (real Edge; honest Blocked without the gate). ──
		app.post('/api/edge-e2e-validation/run', async (request, response) => {
			if (!authorizeAction(request, response)) return;
			if (state.running) {
				response.status(409).json({
					code: 'EDGE_E2E_RUN_ACTIVE',
					error: 'An Edge E2E validation run is already in progress.',
					startedAt: state.startedAt,
				});
				return;
			}
			state.running = true;
			state.startedAt = new Date().toISOString();
			audit({ action: 'edge-e2e-validation-run-started', actor: request?.auth?.userId, at: state.startedAt });
			response.status(202).json({
				ok: true,
				startedAt: state.startedAt,
				note: 'The full suite runs against the real Microsoft Edge browser; results land on the report surface when the run completes.',
			});

			// Fire-and-forget with honest completion recording.
			const execute = runner ? () => runner.runSuite() : runSuiteOnce;
			void execute().then(result => {
				state.lastResult = result;
				state.lastReport = buildE2eValidationReport(result);
				state.finishedAt = new Date().toISOString();
			}).catch(error => {
				state.lastResult = null;
				state.lastReport = null;
				state.error = String(error?.message ?? error).slice(0, 300);
			}).finally(() => {
				state.running = false;
			});
		});

		// ── Run state (live status of the diagnostic surface). ──
		app.get('/api/edge-e2e-validation/state', (request, response) => {
			if (!authorizeRead(request, response)) return;
			response.set('Cache-Control', 'no-store').status(200).json({
				version: EDGE_E2E_VALIDATION_ROUTES_VERSION,
				running: state.running,
				startedAt: state.startedAt,
				finishedAt: state.finishedAt,
				error: state.error ?? null,
				hasReport: Boolean(state.lastReport),
			});
		});
	};
}
