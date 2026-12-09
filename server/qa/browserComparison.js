import { completedQaCoverage } from '../../public/qaResultCoverage.js';

function observedBrowser(identity) {
	if (identity?.status !== 'launched' || !identity.engine || !identity.version ||
		!identity.sources?.engine || !identity.sources?.version) return null;
	return {
		engine: identity.engine,
		version: identity.version,
		brand: identity.sources.browserBrand ? identity.browserBrand : null
	};
}

function conditionsFor(session, scenario, evidence) {
	const identity = session.report.runtimeIdentity;
	const profile = identity?.selectedProfile;
	const viewport = session.runtimeFacts?.viewport;
	const auth = session.report.qaEngine?.applicationGraph?.auth;
	const expectations = [...new Set(evidence.map(record => record.expected))].sort();
	if (!profile?.device || !profile.os || !profile.osVersion || !identity.emulationMode || !identity.sources?.emulationMode ||
		!viewport?.width || !viewport.height || !scenario?.viewports?.length || !scenario.targets?.length ||
		!expectations.length || expectations.some(value => !value) || auth?.signedIn !== false) return null;
	return JSON.stringify([
		session.targetUrl, profile.device, profile.os, profile.osVersion, identity.emulationMode,
		viewport.width, viewport.height, [...scenario.viewports].sort(), scenario.unit, scenario.targets, expectations,
		session.environmentSnapshot?.permissionScenario ?? null,
		session.environmentSnapshot?.orientationScenario ?? null
	]);
}

function distinctBrowsers(a, b) {
	return a && b && (a.engine !== b.engine || Boolean(a.brand && b.brand && a.brand !== b.brand));
}

/** Current matrix items provide the run relationship. Retries and unrelated runs supply no siblings. */
export async function qaBrowserComparison(session, matrix, getRun) {
	const owner = session.ownerUserId ?? null;
	if (!matrix || matrix.id !== session.matrixRunId || (matrix.ownerUserId ?? null) !== owner ||
		matrix.targetUrl !== session.targetUrl || !matrix.items?.some(item => item.sessionId === session.id)) return null;
	if (matrix.items.length < 2) return null;
	const items = await Promise.all(matrix.items.map(async item => ({
		item, run: item.sessionId === session.id ? session : item.sessionId ? await getRun(item.sessionId) : null
	})));
	const profiles = [];
	const checks = new Map();
	const seen = new Set();
	for (const {item, run} of items) {
		const member = run?.mode === 'qa' && run.id === item.sessionId && run.matrixRunId === matrix.id &&
			(run.ownerUserId ?? null) === owner && run.targetUrl === matrix.targetUrl &&
			run.environmentId === item.environmentId && !seen.has(run.id);
		const identity = member ? run.report?.runtimeIdentity : null;
		const profile = identity?.selectedProfile ?? item;
		const requested = [profile.device, [profile.os, profile.osVersion].filter(Boolean).join(' '),
			[profile.browser, profile.browserVersion].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || item.environmentId;
		const browser = observedBrowser(identity);
		const recordedRuntime = identity?.engine ? { engine: identity.engine, version: identity.version } : null;
		profiles.push({ requested, browser, recordedRuntime, runId: member ? run.id : null,
			status: browser ? 'Observed runtime' : recordedRuntime || identity?.status === 'launched' ? 'Runtime identity insufficient'
				: identity?.status === 'unavailable' ? 'Browser execution did not start' : item.status,
			reason: identity?.reason ?? item.reason });
		if (!member) continue;
		seen.add(run.id);
		const coverage = completedQaCoverage(run);
		if (!coverage) continue;
		const scenarios = new Map((run.report.qaEngine?.plan?.scenarios ?? []).map(scenario => [scenario.id, scenario]));
		const savedPlan = new Map((run.hybrid?.plan?.scenarios ?? []).map(scenario => [scenario.id, scenario]));
		const linked = new Set();
		for (const check of [...coverage.passes, ...coverage.failedChecks]) {
			const scenario = scenarios.get(check.scenarioId);
			const targets = scenario?.targets ?? savedPlan.get(check.scenarioId)?.targets;
			const failed = check.outcome === 'Failed';
			const evidence = failed
				? check.evidence.filter(record => run.findings?.some(finding => finding.id === record.id &&
					(!finding.runId || finding.runId === run.id) && finding.expected && finding.actual &&
					(finding.scenarioIds?.includes(check.scenarioId) || finding.scenarioId === check.scenarioId)))
				: check.evidence;
			if (!evidence.length) continue;
			const key = check.scenarioId;
			linked.add(key);
			if (!checks.has(key)) checks.set(key, { id: key, title: scenario?.title ?? check.title, outcomes: [] });
			checks.get(key).outcomes.push({
				runId: run.id, requested, browser, recordedRuntime, outcome: failed ? 'Failed' : 'Passed',
				evidenceId: [run.id, check.scenarioId, check.capabilityId].map(encodeURIComponent).join('/'),
				conditions: browser && scenario ? conditionsFor(run, { ...scenario, targets }, evidence) : null,
				capabilityId: check.capabilityId
			});
		}
		for (const [id, scenario] of scenarios) {
			if (linked.has(id) || !(scenario.tested > 0)) continue;
			if (!checks.has(id)) checks.set(id, { id, title: scenario.title, outcomes: [] });
			checks.get(id).outcomes.push({ runId: run.id, requested, browser, recordedRuntime, outcome: 'Executed · outcome evidence unlinked' });
		}
	}
	const results = [...checks.values()].map(check => ({
		id: check.id, title: check.title,
		outcomes: check.outcomes.map(({conditions, capabilityId, ...outcome}, index) => ({
			...outcome,
			comparable: Boolean(conditions && check.outcomes.some((other, otherIndex) =>
				index !== otherIndex && outcome.runId !== other.runId && conditions === other.conditions &&
				(!capabilityId || !other.capabilityId || capabilityId === other.capabilityId) &&
				distinctBrowsers(outcome.browser, other.browser)))
		}))
	}));
	return { profiles, checks: results };
}
