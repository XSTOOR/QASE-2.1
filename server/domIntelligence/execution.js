/**
 * Approved-scenario execution (DOM Intelligence Phase 10, #22036).
 *
 * Executes APPROVED generated scenarios through the EXISTING Phase 7
 * functional engine (runFunctionalTests) — no parallel interaction
 * pipeline. Only cases passing executionEligible() (review.js) run;
 * drafts/rejected are skipped-with-reason, never executed.
 *
 * Safe-execution defaults follow Phase 7 unchanged: destructive verbs
 * refused, form submission gated by explicit authorization.
 */
import { runFunctionalTests } from '../functional/engine.js';
import { executionEligible, scenarioToScenarioShape } from './review.js';


export const EXECUTION_VERSION = '1.0.0';

/**
 * executeApprovedScenarios({ session, runStore, bridge, page, url, env,
 * approvedCases, authorization, artifactStore, signal, options })
 *   → { status, executed, skipped, report }
 *
 * Never throws; failures land in the result. Only the run's start page is
 * used (the generation context's URL).
 */
export async function executeApprovedScenarios({
	session = null,
	runStore = null,
	bridge = null,
	page = null,
	url = null,
	env = process.env,
	approvedCases = [],
	authorization = {},
	artifactStore = null,
	signal = null,
	options = {},
} = {}) {
	const skipped = [];
	if (!Array.isArray(approvedCases) || !approvedCases.length) {
		return { status: 'skipped', executed: 0, skipped: [{ reason: 'no approved scenarios supplied' }], report: null, version: EXECUTION_VERSION };
	}
	const eligible = [];
	for (const record of approvedCases) {
		if (executionEligible(record)) eligible.push(record);
		else skipped.push({ caseNumber: record?.caseNumber, title: record?.title, reason: `not execution-eligible (reviewStatus: ${record?.reviewStatus ?? 'approved'}, domTarget: ${record?.domTarget ? 'present' : 'absent'})` });
	}
	if (!eligible.length) {
		return { status: 'skipped', executed: 0, skipped, report: null, version: EXECUTION_VERSION };
	}
	if (signal?.aborted) {
		return { status: 'skipped', executed: 0, skipped: [...skipped, { reason: 'aborted before execution' }], report: null, version: EXECUTION_VERSION };
	}

	// The Phase 7 engine executes the DOM inventory it inspects itself; the
	// approved cases are passed as testCases so their expectations become the
	// scenario expectations with expectedSource 'test-case' (the approved
	// review outcome). Each case's domTarget anchors matching by selector.
	const testCases = eligible.map(record => ({
		id: record.caseNumber,
		title: record.title,
		expected: record.expected,
		steps: record.steps ?? [],
		domTarget: record.domTarget,
	}));
	try {
		const report = await runFunctionalTests({
			session,
			runStore,
			page,
			url,
			bridge,
			env,
			testCases,
			authorization,
			artifactStore,
			signal,
			options: { ...options, maxScenarios: Math.min(options.maxScenarios ?? 40, 40) },
		});
		const executed = report?.steps?.length ?? 0;
		let status = 'completed';
		if (report?.status === 'failed') status = 'failed';
		else if (skipped.length || executed < eligible.length) status = 'partially completed';
		return { status, executed, skipped, report, version: EXECUTION_VERSION };
	} catch (error) {
		return {
			status: 'failed',
			executed: 0,
			skipped,
			report: null,
			error: String(error?.message ?? error).slice(0, 300),
			version: EXECUTION_VERSION,
		};
	}
}
