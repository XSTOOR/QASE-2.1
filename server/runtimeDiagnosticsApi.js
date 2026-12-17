/**
 * Safari Network & Runtime Validation Engine (Phase 10 Stage 3, #23962):
 * read-only REST surface for a run's runtime diagnostics — the same
 * session-scoping contract as the a11y-analysis / layout-analysis routes.
 *
 *   GET /api/sessions/:id/runtime-diagnostics
 *        The run's runtime diagnostic records + cycle metadata:
 *        per-record diagnostic fields (kind, class, severity, page URL,
 *        HTTP status, resource type, monitoring source via details,
 *        correlation refs, observedAt) + summary counts (Phase 10 prompt
 *        §9.1) + monitor coverage (attached/drained/limitations).
 *
 * Honest-reporting rules:
 *   - Postgres mode reads the migration-049 qa_runtime_diagnostics rows
 *     through the repository (listRuntimeDiagnostics — previously dormant);
 *     local mode surfaces the runtime cycles stashed on the session
 *     (session.domIntelPhaseReports.runtime) — nothing fabricated.
 *   - A run without runtime cycles answers an honest empty state
 *     (executed:false + reason), never an empty-but-"successful" report.
 *   - Findings keep their recorded severity/class verbatim; sensitive
 *     values were masked at collection time and stay masked here.
 *   - Read-only; execution stays behind the QA/SQA/Founder engines.
 */
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

function boundedLimit(raw) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(number));
}

/**
 * Local-mode extraction: the runtime cycles the engine stashed on the
 * session before bridge disposal (session.domIntelPhaseReports.runtime) —
 * each cycle is a full runRuntimeDiagnostics report with records,
 * correlations, findings and the Phase 10 monitor block.
 */
function runtimeCyclesFromSession(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.runtime)
		? session.domIntelPhaseReports.runtime.filter(Boolean)
		: [];
	return cycles;
}

/** Summary counts per Phase 10 prompt §9.1, from real cycles only. */
function summarizeCycles(cycles) {
	const records = cycles.flatMap(c => Array.isArray(c.records) ? c.records : []);
	const byKind = {};
	const bySeverity = {};
	let http4xx = 0;
	let http5xx = 0;
	let successful = 0;
	let failedRequests = 0;
	let aborted = 0;
	let runtimeErrors = 0;
	let promiseRejections = 0;
	let cors = 0;
	let mixedContent = 0;
	let slowApi = 0;
	for (const record of records) {
		const kind = String(record.kind ?? record.diagnosticClass ?? 'unknown');
		byKind[kind] = (byKind[kind] ?? 0) + 1;
		const severity = record.severity ?? 'informational';
		bySeverity[severity] = (bySeverity[severity] ?? 0) + 1;
		const status = Number(record.httpStatus ?? record.details?.status ?? 0);
		if (status >= 200 && status < 300) successful += 1;
		else if (status >= 400 && status < 500) http4xx += 1;
		else if (status >= 500) http5xx += 1;
		const text = String(record.text ?? record.message ?? '');
		if (/cors|cross-origin/i.test(text + kind)) cors += 1;
		if (/mixed.?content/i.test(text + kind)) mixedContent += 1;
		if (/slow|timeout|duration/i.test(kind)) slowApi += 1;
		if (/abort/i.test(kind)) aborted += 1;
		if (/unhandledrejection|promise/i.test(kind)) promiseRejections += 1;
		if (/uncaught|runtime|typeerror|referenceerror/i.test(kind)) runtimeErrors += 1;
		if (/network.?fail|failed.?request/i.test(kind) || (status === 0 && /request/i.test(kind))) failedRequests += 1;
	}
	const failedCycles = cycles.filter(c => c.status === 'failed').length;
	return {
		cycles: cycles.length,
		failedCycles,
		records: records.length,
		successful,
		http4xx,
		http5xx,
		failedRequests,
		aborted,
		runtimeErrors,
		promiseRejections,
		cors,
		mixedContent,
		slowApi,
		byKind,
		bySeverity,
	};
}

/** Monitor coverage from the real cycles (attached/drained/limitations). */
function monitorCoverage(cycles) {
	const attached = cycles.some(c => c.monitor?.attached === true);
	const drained = cycles.some(c => c.monitor?.drained === true);
	const limitations = [...new Set(cycles.flatMap(c => c.monitor?.limitations ?? []))].slice(0, 10);
	const coverage = cycles.find(c => c.monitor?.coverage)?.monitor?.coverage ?? null;
	return { attached, drained, limitations, coverage };
}

/** Projects a stored diagnostic row (postgres) or record (local) to UI-safe fields. */
function publicDiagnostic(record) {
	if (!record || typeof record !== 'object') return null;
	return {
		diagnosticId: record.diagnosticId ?? record.diagnostic_id ?? record.id ?? null,
		kind: record.kind ?? record.diagnosticKind ?? null,
		diagnosticClass: record.diagnosticClass ?? record.diagnostic_class ?? null,
		severity: record.severity ?? null,
		informational: Boolean(record.informational),
		pageUrl: record.pageUrl ?? record.page_url ?? null,
		httpStatus: record.httpStatus ?? record.http_status ?? null,
		diagnosticStatus: record.diagnosticStatus ?? record.diagnostic_status ?? null,
		resourceType: record.resourceType ?? record.resource_type ?? null,
		testStep: record.testStep ?? record.test_step ?? null,
		text: record.text ?? record.text_content ?? null,
		details: record.details ?? {},
		observedAt: record.observedAt ?? record.observed_at ?? null,
	};
}

export function createRuntimeDiagnosticsRoutes({ services, repository = null, onError }) {
	return (app) => {
		/** Owner-scoped session lookup — same contract as every run route. */
		async function requireSession(request, response) {
			const session = await services.runs.get(request.params.id);
			if (!session) {
				response.status(404).json({ error: 'No such session.' });
				return undefined;
			}
			return session;
		}

		app.get('/api/sessions/:id/runtime-diagnostics', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				const limit = boundedLimit(request.query?.limit);

				// Postgres mode (migration 049): stored diagnostic rows. Local
				// mode: the runtime cycles stashed on the session.
				let records = null;
				if (repository?.listRuntimeDiagnostics) {
					records = (await repository.listRuntimeDiagnostics({ runId: session.id, limit }).catch(() => null)) ?? null;
				}
				const cycles = runtimeCyclesFromSession(session);
				const usedRows = records !== null;

				if (!usedRows && !cycles.length) {
					response.set('Cache-Control', 'no-store').json({
						executed: false,
						status: 'not_executed',
						reason: 'No runtime diagnostics were recorded for this run (the runtime module is opt-in via QASE_QA_RUNTIME_DIAGNOSTICS=true; cycles are stashed only when a real cycle ran).',
						diagnostics: [],
						summary: null,
						monitor: null,
					});
					return;
				}

				const diagnostics = usedRows
					? records.slice(0, limit).map(publicDiagnostic).filter(Boolean)
					: cycles.flatMap(c => (Array.isArray(c.records) ? c.records : []).slice(0, limit)).map(publicDiagnostic).filter(Boolean);
				const summary = usedRows ? null : summarizeCycles(cycles);
				const monitor = usedRows ? null : monitorCoverage(cycles);
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: cycles.some(c => c.status === 'failed') ? 'failed' : (cycles.length || usedRows) ? 'completed' : 'not_executed',
					source: usedRows ? 'postgres:qa_runtime_diagnostics' : 'session:domIntelPhaseReports.runtime',
					diagnostics,
					summary,
					monitor,
				});
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
