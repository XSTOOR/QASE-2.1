// Scope comes from the saved plan. Older planners recorded an exact disposition
// for exclusions before they also wrote required:false.
export function isRequiredCheck(item) {
	if (item.required === false || item.optional === true) return false;
	if (item.state === 'not_executed' && item.reason === 'Outside the selected or authorized test scope.') return false;
	return item.required === true || item.state !== 'not_applicable' || !item.reason;
}

export function assessRequiredChecks(runId, scenarios, passes, findings) {
	const required = scenarios.filter(isRequiredCheck);
	const gaps = [];
	const failures = [];
	let unfinished = false;
	for (const item of required) {
		if (item.id && item.state === 'passed' && passes.some(pass => pass.scenarioId === item.id)) continue;
		if (item.id && item.state === 'failed') {
			const matching = findings.filter(f => f.id && (!f.runId || f.runId === runId) && f.actual && (f.steps?.length || f.evidence?.length || f.artifactId) &&
				(f.scenarioIds?.includes(item.id) || f.scenarioId === item.id));
			if (matching.length) {
				failures.push({ scenarioId: item.id, title: item.title, findingIds: matching.map(f => f.id) });
				continue;
			}
		}
		const missingEvidence = ['passed', 'failed'].includes(item.state);
		if (!missingEvidence) unfinished = true;
		gaps.push({ scenarioId: item.id, title: item.title || 'Planned check', state: item.state,
			reason: missingEvidence ? 'The report lacks linked evidence for this check’s recorded outcome.' : item.reason || 'The required check did not finish.' });
	}
	const status = unfinished ? 'partial' : gaps.length || !required.length ? 'unverified' : 'complete';
	return { status, total: required.length, gaps, failures };
}
