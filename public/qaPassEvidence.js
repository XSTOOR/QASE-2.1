// The executor supplies assertions only after comparing an observed result with
// an expectation. Keep the original execution identity through report replay.
export function bindPassEvidence(runId, scenario, assertions = []) {
	return assertions.map((assertion, index) => ({
		...assertion, id: assertion.id || `${scenario.activityId || scenario.id}/assertion/${index + 1}`,
		runId, scenarioId: scenario.id
	}));
}

export function matchesPassEvidence(record, runId, scenarioId, capabilityId) {
	return Boolean(runId && scenarioId && capabilityId && record?.id && record.runId === runId &&
		record.scenarioId === scenarioId && record.capabilityId === capabilityId && record.expected && record.actual);
}

export function verifiedChecks(runId, rows, scenarios) {
	const planned = new Map(scenarios.map(item => [item.id, item]));
	const checks = new Map();
	// Operator-defined content checks belong to the plan, outside the fixed
	// capability registry. Use their own executor assertions for report replay.
	const contentChecks = scenarios.filter(item => item.unit === 'page_content').map(item => ({
		state: item.state, id: 'expected_content', name: item.title,
		evidence: (item.passEvidence ?? []).filter(record => record.scenarioId === item.id)
	}));
	for (const row of [...rows, ...contentChecks]) {
		if (!['passed', 'failed'].includes(row.state)) continue;
		for (const record of row.evidence ?? []) {
			if (!matchesPassEvidence(record, runId, record?.scenarioId, row.id)) continue;
			const scenario = planned.get(record.scenarioId);
			// Contract checks execute in the runtime observer, outside the scenario plan.
			const runtimeCheck = row.id === 'api_contracts' && record.scenarioId === 'api_contracts';
			if (!runtimeCheck && (scenario?.state !== 'passed' || !(scenario.tested > 0))) continue;
			const key = JSON.stringify([record.scenarioId, row.id]);
			if (!checks.has(key)) checks.set(key, { title: row.name, scenarioId: record.scenarioId, capabilityId: row.id, evidence: [] });
			const check = checks.get(key);
			if (!check.evidence.some(item => item.id === record.id)) check.evidence.push(record);
		}
	}
	return [...checks.values()];
}
