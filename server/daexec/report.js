/**
 * DAE F14 (#24694): F3-validated consolidated report for a unified
 * execution PARENT.
 *
 * The parent NEVER aggregates or fabricates findings — the unified run is a
 * coordinator, not a source of truth. Each child session exports its own
 * validated report via GET /api/sessions/:id/report.json; this parent report
 * links to them and records the honest execution-level facts (status,
 * timeline, per-site state, budget) that only the parent knows.
 *
 * The built document is validated through the SHARED F3 contract
 * (qa/reportingSchema.js#validateExecutionReport) — the same validator the
 * session export route uses. Because the F3 vocabulary's `mode` has no
 * 'multi' entry, the parent exports `mode: 'qa'` as its coordination record
 * (the true mode breakdown rides reports[] entries and
 * consolidatedReport.sites[].children[].mode), `target` is the first site
 * origin, `status` is mapped into the RUN_STATUSES vocabulary, and `counts`
 * are derived from the recorded child rows. Validation failure refuses the
 * export loudly (ok:false + errors) so the route returns 500 instead of
 * serving an invalid document.
 */
import { validateExecutionReport } from '../qa/reportingSchema.js';

const SCHEMA_VERSION = '1.0.0';

/** Map the parent's 8-ladder status into the F3 RUN_STATUSES vocabulary. */
const STATUS_MAP = new Map([
	['pending', 'not_started'],
	['running', 'in_progress'],
	['passed', 'passed'],
	['failed', 'failed'],
	['blocked', 'blocked'],
	['cancelled', 'cancelled'],
	['skipped', 'skipped'],
	['error', 'error']
]);

/** Minimum honest execution shape before we even build a report. */
function precheckExecution(execution) {
	const errors = [];
	if (!execution || typeof execution !== 'object') { errors.push({ path: 'execution', message: 'execution record is required' }); return { errors }; }
	if (!Array.isArray(execution.modes) || !execution.modes.length) errors.push({ path: 'modes', message: 'parent must carry at least one mode' });
	if (!Array.isArray(execution.targets) || !execution.targets.length) errors.push({ path: 'targets', message: 'parent must carry at least one target' });
	return { execution, errors };
}

/** Build the raw parent report, then validate through the SHARED F3
 * validator. Returns { ok, value } or { ok: false, errors }. */
export function buildUnifiedExecutionReport(execution) {
	const { errors } = precheckExecution(execution);
	if (errors?.length) return { ok: false, errors };
	const { id, modes, targets, children = [], createdAt, updatedAt, consolidatedReport = null, timeline = null, durationMs = null, options = {} } = execution;

	// children entries must be honest rows (mode + runId at minimum). A
	// child without a runId is an admission/creation failure row — it is
	// linked with status 'skipped' but NO report link, never fabricated.
	const childErrors = [];
	const reports = [];
	const completed = [];
	for (const [index, child] of children.entries()) {
		if (!child || typeof child !== 'object') { childErrors.push({ path: `children[${index}]`, message: 'child row must be an object' }); continue; }
		if (!['qa', 'sqa', 'founder'].includes(child.mode)) childErrors.push({ path: `children[${index}].mode`, message: `unknown mode '${String(child.mode)}'` });
		const report = {
			type: 'child-session',
			link: `/api/sessions/${child.runId}/report.json`,
			mode: child.mode,
			runId: child.runId ?? null,
			status: child.status ?? 'pending'
		};
		if (child.engine) report.engine = child.engine;
		if (child.device) report.device = child.device;
		if (child.siteOrigin) report.siteOrigin = child.siteOrigin;
		if (child.durationMs != null && Number.isFinite(Number(child.durationMs))) report.durationMs = Number(child.durationMs);
		if (Number.isInteger(child.continuations) && child.continuations > 0) report.continuations = child.continuations;
		if (child.error) report.error = String(child.error).slice(0, 500);
		if (child.runId) {
			// The parent never reads child reports to aggregate counts —
			// counts below come from the RECORDED child rows, not from
			// findings we never held.
		} else {
			childErrors.push({ path: `children[${index}].runId`, message: 'child row missing runId (not executed — link it with status skipped, not a report)' });
		}
		reports.push(report);
		if (report.status === 'completed' || report.status === 'passed') completed.push(report);
	}
	if (childErrors.length) return { ok: false, errors: childErrors };
	if (!reports.length) {
		return { ok: false, errors: [{ path: 'reports', message: 'parent has no executed children to report on' }] };
	}

	const firstTarget = targets[0];
	const createdTs = createdAt ? Date.parse(createdAt) : Number(Date.now());
	const raw = {
		schemaVersion: SCHEMA_VERSION,
		kind: 'unified-execution',
		executionId: id,
		// F3 vocabulary has no 'multi' mode: the parent is a QA-side
		// coordination record; the true mode breakdown rides reports[].mode
		// and consolidatedReport.sites[].children[].mode.
		mode: 'qa',
		status: STATUS_MAP.get(String(execution.status ?? 'pending').toLowerCase()) ?? 'not_started',
		target: firstTarget.siteOrigin ?? firstTarget.url,
		createdAt: Number.isFinite(createdTs) ? createdTs : Number(Date.now()),
		// Counts derived from the RECORDED child rows (never fabricated). The
		// F3 validator cross-checks counts.total against the findings array —
		// the parent holds no findings, so total is honestly 0 and the child
		// accounting rides the counts.children* keys.
		counts: {
			total: 0,
			childrenTotal: reports.length,
			childrenCompleted: completed.length,
			childrenFailed: reports.filter(r => ['failed', 'error'].includes(r.status)).length,
			childrenSkipped: reports.filter(r => ['skipped', 'blocked', 'pending'].includes(r.status)).length
		},
		// The parent never aggregates findings — each child's own report
		// carries them; links only.
		findings: [],
		reports,
		// Coverage: from the consolidated report when it carries one;
		// otherwise derived honestly from the targeted site origins.
		coverage: consolidatedReport?.coverage ?? {
			pages: new Set(targets.map(target => target.siteOrigin).filter(Boolean)).size
		},
		// Execution-level facts from the parent record (pass-through blocks
		// the F3 validator accepts untouched).
		unified: {
			modes: [...modes],
			sites: (targets ?? []).map(target => ({
				siteOrigin: target.siteOrigin,
				status: target.status ?? 'pending'
			})),
			budget: consolidatedReport?.budget ?? null,
			timeline,
			durationMs: durationMs == null ? null : Number(durationMs),
			updatedAt: updatedAt ?? null,
			options: {
				browsers: Array.isArray(options.browsers) ? options.browsers : [],
				devices: Array.isArray(options.devices) ? options.devices : []
			}
		}
	};
	const outcome = validateExecutionReport(raw);
	if (!outcome.ok) {
		return { ok: false, errors: outcome.errors };
	}
	return { ok: true, value: outcome.value };
}
