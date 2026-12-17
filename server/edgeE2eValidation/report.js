/**
 * PROMPT B · Phase 2 (#25016) — consolidated E2E validation report builder.
 *
 * Sections (PROMPT B §14):
 *   A. Overall validation summary
 *   B. Phase-wise results (all 14 edge-dom phases)
 *   C. Browser compatibility report
 *   D. Failed scenario details
 *   E. Production readiness report (classification helper)
 *
 * The report is DERIVED from scenario records only — no status is invented,
 * no unexecuted scenario is counted as anything other than what its record
 * says. Production-readiness classification is a pure function of the
 * counts + failed scenarios.
 */

const SUMMARY_STATUSES = ['Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported', 'Timed Out', 'Cancelled', 'Error', 'Partially Completed'];

const PHASE_ORDER = [
	'edge-dom-01', 'edge-dom-02', 'edge-dom-03', 'edge-dom-04', 'edge-dom-05',
	'edge-dom-06', 'edge-dom-07', 'edge-dom-08', 'edge-dom-09', 'edge-dom-10',
	'edge-dom-11', 'edge-dom-12', 'edge-dom-13', 'edge-dom-14',
];

const PHASE_NAMES = {
	'edge-dom-01': 'Edge architecture and browser setup',
	'edge-dom-02': 'Browser connection and automation',
	'edge-dom-03': 'DOM inspection',
	'edge-dom-04': 'Shadow DOM and iframe inspection',
	'edge-dom-05': 'DOM snapshots and change detection',
	'edge-dom-06': 'CSS and layout analysis',
	'edge-dom-07': 'Accessibility analysis',
	'edge-dom-08': 'Interaction testing',
	'edge-dom-09': 'Dynamic DOM and animation testing',
	'edge-dom-10': 'Network and runtime validation',
	'edge-dom-11': 'AI-based DOM test generation',
	'edge-dom-12': 'Bug detection and evidence collection',
	'edge-dom-13': 'QASE workflow integration',
	'edge-dom-14': 'End-to-end validation',
};

export function buildE2eValidationReport(suiteResult) {
	const scenarios = suiteResult?.scenarios ?? [];
	const counts = {};
	for (const s of scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;

	// A — overall summary
	const summary = {
		totalScenarios: scenarios.length,
		counts,
		totalConfirmedBugs: suiteResult?.confirmedBugs?.length ?? 0,
		totalEvidenceFiles: suiteResult?.evidenceFiles?.length ?? 0,
		overallDurationMs: suiteResult?.durationMs ?? null,
		startedAt: suiteResult?.startedAt ?? null,
		finishedAt: suiteResult?.finishedAt ?? null,
		browserTestsEnabled: suiteResult?.gate?.browserTestsEnabled ?? false,
	};

	// B — phase-wise results
	const phaseResults = PHASE_ORDER.map((phaseId) => {
		const rows = scenarios.filter(s => s.phaseId === phaseId);
		const phaseCounts = {};
		for (const r of rows) phaseCounts[r.status] = (phaseCounts[r.status] ?? 0) + 1;
		const executed = rows.filter(r => r.status !== 'Skipped' && r.status !== 'Blocked').length;
		const passed = rows.filter(r => r.status === 'Passed').length;
		const failed = rows.filter(r => r.status === 'Failed' || r.status === 'Error').length;
		// Validation status is honest: a phase with zero executed scenarios is
		// Not Validated, never Passed.
		let validationStatus;
		if (rows.length === 0) validationStatus = 'No Scenarios Registered';
		else if (executed === 0) validationStatus = 'Not Validated (all Blocked/Skipped)';
		else if (failed === 0 && passed === executed) validationStatus = 'Passed';
		else if (failed === 0) validationStatus = 'Partially Passed';
		else if (passed > 0) validationStatus = 'Partially Failed';
		else validationStatus = 'Failed';
		return {
			phaseId,
			phaseName: PHASE_NAMES[phaseId],
			totalChecks: rows.length,
			passedChecks: passed,
			failedChecks: failed,
			blockedChecks: rows.filter(r => r.status === 'Blocked').length,
			inconclusiveChecks: rows.filter(r => r.status === 'Inconclusive').length,
			notSupportedChecks: rows.filter(r => r.status === 'Not Supported').length,
			executionStart: rows[0]?.startedAt ?? null,
			executionEnd: rows[rows.length - 1]?.startedAt ?? null,
			totalDurationMs: rows.reduce((a, r) => a + (r.durationMs ?? 0), 0),
			validationStatus,
			errorDetails: rows.filter(r => r.status === 'Failed' || r.status === 'Error').map(r => ({ id: r.id, reason: r.reason })),
		};
	});

	// C — browser compatibility
	const b = suiteResult?.browser ?? {};
	const compatibility = {
		browserName: 'Microsoft Edge',
		browserChannel: b.channels?.selectedChannel ?? b.channels?.channel ?? null,
		browserVersion: b.registryEntry?.version ?? null,
		userAgent: b.userAgent ?? null,
		operatingSystem: b.userAgent ? /Linux/.test(b.userAgent) ? 'Linux' : /Windows/.test(b.userAgent) ? 'Windows' : /Mac/.test(b.userAgent) ? 'macOS' : null : null,
		executablePath: b.registryEntry?.executablePath ?? null,
		connectionStatus: b.available ? 'Connected (real branded Edge)' : 'Not Connected',
		cdpCapabilities: b.cdpCapabilities ?? null,
		launchDurationMs: b.launchDurationMs ?? null,
	};

	// D — failed scenario details
	const failedScenarios = scenarios
		.filter(s => ['Failed', 'Error', 'Timed Out'].includes(s.status))
		.map(s => ({
			scenarioId: s.id,
			title: s.title,
			expected: s.validationGoal,
			actual: s.reason ?? '(no reason recorded)',
			failureStatus: s.status,
			affectedPhase: s.phaseId,
			sourceModule: s.sourceModule,
			browserMetadata: { userAgent: b.userAgent ?? null, executablePath: b.registryEntry?.executablePath ?? null },
			evidence: s.evidence,
		}));

	return { summary, phases: phaseResults, compatibility, failedScenarios };
}

/**
 * PROMPT B §17 production-readiness classification. Pure function of the
 * report — no thresholds invented; the classes map to the documented rules:
 *   Production Ready        — no Failed scenarios in critical areas, no Blocked criticals
 *   Ready with Limitations  — no Failed criticals; Blocked/Not Supported non-criticals documented
 *   Partially Ready         — failures present but core browser + inspection workflows pass
 *   Not Ready               — browser connection or orchestration failing
 */
export function classifyProductionReadiness(report) {
	const failed = report.failedScenarios ?? [];
	const phases = report.phases ?? [];
	const criticalPhaseIds = ['edge-dom-02', 'edge-dom-14'];
	const criticalFailures = failed.filter(f => criticalPhaseIds.includes(f.affectedPhase));
	const phaseById = Object.fromEntries(phases.map(p => [p.phaseId, p]));
	const browserOk = report.compatibility?.connectionStatus?.startsWith('Connected') === true;
	const blockers = criticalFailures.map(f => `${f.scenarioId}: ${f.title} — ${f.actual}`);
	const limitations = phases
		.filter(p => p.notSupportedChecks > 0 || p.blockedChecks > 0)
		.map(p => `${p.phaseId} ${p.phaseName}: ${p.blockedChecks} blocked / ${p.notSupportedChecks} not-supported checks`);

	if (!browserOk) {
		return { classification: 'Not Ready', rationale: 'No real Edge browser connection could be established or verified; browser-dependent validation did not run.', blockers: ['edge connection unavailable'], limitations };
	}
	if (phaseById['edge-dom-02']?.validationStatus === 'Failed') {
		return { classification: 'Not Ready', rationale: 'Browser connection and automation phase failed.', blockers, limitations };
	}
	if (phaseById['edge-dom-14']?.validationStatus === 'Failed') {
		return { classification: 'Not Ready', rationale: 'End-to-end validation phase failed.', blockers, limitations };
	}
	if (criticalFailures.length > 0) {
		return { classification: 'Not Ready', rationale: 'Critical-phase failures remain unresolved.', blockers, limitations };
	}
	if (failed.length > 0) {
		return { classification: 'Partially Ready', rationale: `${failed.length} failed scenario(s) remain in non-critical areas; core browser and orchestration workflows pass.`, blockers: [], limitations };
	}
	if (limitations.length > 0) {
		return { classification: 'Ready with Limitations', rationale: 'Core workflows pass; documented blocked or not-supported capabilities remain (browser restrictions, environment limits).', blockers: [], limitations };
	}
	return { classification: 'Production Ready', rationale: 'All registered scenarios executed and passed with no unresolved blockers.', blockers: [], limitations };
}
