const states = {
	passed: 'Passed', failed: 'Failed', inconclusive: 'Inconclusive', not_executed: 'Not run',
	blocked: 'Blocked', unsupported: 'Unsupported', not_applicable: 'Not applicable',
	pending: 'Not run', running: 'Unfinished', interrupted: 'Interrupted'
};
const accounted = new Set(['passed', 'failed', 'not_applicable']);
const phaseLabels = { discover: 'Page discovery', observe: 'Browser observations', signin: 'Signed-in access', execute: 'Scenario execution' };

function displayTitle(title) {
	// A route can depend on its query and hash. Drop only campaign parameters.
	return title.replace(/( — )(\/[^\s]*)$/, (match, prefix, path) => {
		try {
			const url = new URL(path, 'https://example.invalid');
			const tracking = [...url.searchParams.keys()].filter(key => key.startsWith('utm_'));
			if (!tracking.length) return match;
			for (const key of tracking) url.searchParams.delete(key);
			return prefix + url.pathname + url.search + url.hash;
		} catch { return match; }
	});
}

function nextAction(reason, unit) {
	if (/captcha|verification code|multi.factor/i.test(reason)) return 'Use an authorized staging account that supports the test sign-in flow.';
	if (/sign.in|test account|credentials/i.test(reason)) return 'For protected pages, select Include a signed-in workflow and provide an authorized test account through the secure form.';
	if (/required.field feedback/i.test(reason)) return 'Retest this form on its own and verify the visible validation message for each required field.';
	if (/time budget|deadline|timed out/i.test(reason)) return 'Start a focused run at this page with just the skipped check.';
	if (/JEV/i.test(reason)) return 'Check JEV availability and the displayed call limit before rerunning this journey.';
	if (/more discovered pages|page limit|MAX_PAGES/i.test(reason)) return 'Start a focused run at one of the unaudited pages, or choose a profile with a larger page budget.';
	if (/retention limit/i.test(reason)) return 'Run a shorter journey so the relevant browser events fit in the diagnostic log.';
	if (/receipt|planned save/i.test(reason)) return 'Verify the expected receipt in an authorized staging workflow before counting the save as passed.';
	if (unit === 'unsupported') return 'Choose a browser configuration that supports this check.';
	return 'Review the saved activity for this check and rerun the smallest reproducible workflow.';
}

// A failed assertion is an observed result. An inapplicable scenario has a
// recorded disposition. Neither alone means that a check is missing evidence.
export function completedQaCoverage(session) {
	if (session.status !== 'done' || !session.report) return null;
	const report = session.report;
	const engine = report.qaEngine ?? {};
	const state = session.hybrid ?? {};
	const scenarios = engine.plan?.scenarios ?? state.plan?.scenarios ?? [];
	const gate = engine.completion ?? state.gate;
	const counts = new Map();
	const gaps = [];
	const reasons = new Set();
	function add(title, reason, unit) {
		gaps.push({ title: displayTitle(title), reason, action: nextAction(reason, unit) });
		reasons.add(reason);
	}
	for (const item of scenarios) {
		const label = states[item.state] ?? 'Unknown outcome';
		counts.set(label, (counts.get(label) ?? 0) + 1);
		if (!accounted.has(item.state)) add(item.title || 'Planned check', item.reason || 'The report did not record a reason for this outcome.', item.state);
	}
	const limitations = state.limitations ?? [];
	const notes = new Set(limitations.filter(item => item.affectsCoverage === false).map(item => item.message));
	for (const item of limitations) {
		if (!item.affectsCoverage || !item.message || reasons.has(item.message)) continue;
		if (item.phase === 'execute' && /planned scenarios? did not run/i.test(item.message) && scenarios.some(s => s.state === 'not_executed' && item.message.includes(s.title))) continue;
		add(phaseLabels[item.phase] || 'Run limitation', item.message);
	}
	for (const reason of engine.formSaveGaps ?? []) if (!reasons.has(reason)) add('Form save', reason);
	for (const check of gate?.checks ?? []) {
		if (check.ok !== false || !check.detail || reasons.has(check.detail)) continue;
		if (['every_scenario_executed', 'every_scenario_terminal'].includes(check.id) && scenarios.some(s => !accounted.has(s.state))) continue;
		add(check.id.replaceAll('_', ' '), check.detail);
	}
	const reportedGaps = Boolean(session.coverageIncomplete || ['partial', 'blocked'].includes(report.verdict) || ['partial', 'blocked'].includes(gate?.status));
	const typedReasons = new Set(limitations.map(item => item.message));
	for (const reason of report.notCovered ?? []) {
		if (!reason || typedReasons.has(reason) || reasons.has(reason)) continue;
		if (reportedGaps) add('Report limitation', reason);
		else notes.add(reason);
	}
	if (reportedGaps && !gaps.length) add('Coverage assessment', 'The report recorded incomplete coverage without a specific reason.');
	const coverage = gaps.length ? 'Finished with coverage gaps' : gate?.status === 'complete' ? 'Planned coverage complete' : 'Coverage unverified';
	return { coverage, verdict: ({ pass: 'Pass', fail: 'Fail', blocked: 'Blocked', partial: 'Partial', pass_with_issues: 'Pass with issues' })[report.verdict] ?? 'Unrecorded', counts, gaps, notes: [...notes] };
}

export function appendCompletedQaCoverage(root, create, result) {
	const card = create('section', 'qe-card qe-result-coverage');
	card.append(create('h3', '', result.coverage));
	const line = create('p', 'qe-outcomes');
	line.append(create('strong', '', 'Execution'), create('span', '', 'Finished'), create('strong', '', 'Test verdict'), create('span', '', result.verdict));
	card.append(line);
	if (result.counts.size) card.append(create('p', '', [...result.counts].map(([label, count]) => count + ' ' + label.toLowerCase()).join(' · ')));
	if (result.gaps.length) {
		const list = create('ul', 'qe-list');
		const extra = create('ul', 'qe-list');
		for (const [index, gap] of result.gaps.entries()) {
			const row = create('li', '');
			row.append(create('strong', '', gap.title), create('p', '', gap.reason), create('p', 'qe-gap-action', 'Next step: ' + gap.action));
			(index < 7 ? list : extra).append(row);
		}
		card.append(create('h4', '', 'Coverage gaps and next steps'), list);
		if (result.gaps.length > 7) {
			const details = create('details', 'qe-details');
			details.append(create('summary', '', 'Show ' + (result.gaps.length - 7) + ' more coverage gaps'), extra);
			card.append(details);
		}
	}
	root.append(card);
}
