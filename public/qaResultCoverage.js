import { verifiedChecks } from './qaPassEvidence.js';
import { assessRequiredChecks, isRequiredCheck } from './qaRequiredCoverage.js';

const states = {
	passed: 'Executed', failed: 'Failed', inconclusive: 'Inconclusive', not_executed: 'Not run',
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
	const linked = engine.passEvidenceVersion === 1 && Array.isArray(engine.capabilityMatrix);
	const passes = linked ? verifiedChecks(session.id, engine.capabilityMatrix, scenarios) : [];
	const passCountVerified = linked && passes.length === engine.passedCheckCount &&
		engine.capabilityMatrix.filter(row => row.state === 'passed').every(row => passes.some(check => check.capabilityId === row.id));
	const gate = engine.completion ?? state.gate;
	const findings = session.findings ?? [];
	const required = gate?.requiredCoverage ?? assessRequiredChecks(session.id, scenarios, passes, findings);
	const coverageLabel = { complete: 'Complete', partial: 'Incomplete', unverified: 'Unverified' }[required.status];
	let verdictKey = report.verdict;
	if (required.failures.length) verdictKey = 'fail';
	else if (['pass', 'pass_with_issues'].includes(verdictKey) && !engine.domCaseExecution) {
		if (required.status === 'partial') verdictKey = 'partial';
		else if (required.status === 'unverified') verdictKey = 'unverified';
	}
	const failedChecks = required.failures.map(check => ({
		title: check.title, scenarioId: check.scenarioId, capabilityId: '', outcome: 'Failed',
		evidence: findings.filter(f => check.findingIds.includes(f.id)).map(f => ({ ...f, runId: session.id }))
	})).filter(check => check.evidence.length);
	const counts = new Map();
	const observations = [];
	const gaps = [];
	const reasons = new Set();
	function add(title, reason, unit) {
		gaps.push({ title: displayTitle(title), reason, action: nextAction(reason, unit) });
		reasons.add(reason);
	}
	for (const item of scenarios) {
		let step = item.lastStep;
		if (!step && item.unit === 'search' && item.state === 'inconclusive' && item.tested === 0 &&
			item.evidence?.some(text => typeof text === 'string' && /\b0 result views\b/.test(text))) {
			const page = engine.observation;
			let context = '';
			if (page?.url && page.heading) {
				try { context = ' A separate page observation recorded “' + page.heading + '” at ' + new URL(page.url).pathname + '.'; } catch { /* Old records may omit a full URL. */ }
			}
			step = {runId:session.id, scenarioId:item.id, action:'The executor recorded zero search result views.',
				actual:'No search action was recorded. The saved check does not explain why execution stopped.' + context};
		}
		if (step && session.id && step.runId === session.id && step.scenarioId === item.id && step.action && step.actual &&
			!passes.some(check => check.scenarioId === item.id)) {
			observations.push({scenarioId:item.id, capabilityId:item.unit, title:displayTitle(item.title || item.unit),
				outcome:states[item.state] || 'Observed', evidence:[step]});
		}
		const label = states[item.state] ?? 'Unknown outcome';
		counts.set(label, (counts.get(label) ?? 0) + 1);
		if (isRequiredCheck(item) && !accounted.has(item.state)) add(item.title || 'Planned check', item.reason || 'The report did not record a reason for this outcome.', item.state);
	}
	if (linked) for (const gap of required.gaps) {
		if (accounted.has(gap.state)) add(gap.title, gap.reason, gap.state);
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
		if (['every_scenario_executed', 'every_scenario_terminal'].includes(check.id) && required.gaps.length) continue;
		add(check.id.replaceAll('_', ' '), check.detail);
	}
	const reportedGaps = Boolean(session.coverageIncomplete || ['partial', 'blocked'].includes(report.verdict) || ['partial', 'blocked'].includes(gate?.status));
	const typedReasons = new Set(limitations.map(item => item.message));
	for (const reason of report.notCovered ?? []) {
		if (!reason || typedReasons.has(reason) || reasons.has(reason) || required.gaps.some(item => reason === item.title + ' — ' + item.reason)) continue;
		if (reportedGaps) add('Report limitation', reason);
		else notes.add(reason);
	}
	if (reportedGaps && !gaps.length) add('Coverage assessment', 'The report recorded incomplete coverage without a specific reason.');
	const coverage = gaps.length ? 'Finished with coverage gaps' : required.status === 'complete' ? 'Planned coverage complete' : 'Coverage unverified';
	return { coverage, coverageLabel, verdictKey, verdict: ({ pass: 'Pass', fail: 'Fail', blocked: 'Blocked', partial: 'Incomplete', unverified: 'Unverified', pass_with_issues: 'Pass with issues' })[verdictKey] ?? 'Unrecorded', counts, gaps, notes: [...notes], passCountVerified, passes, failedChecks, observations };
}

export function appendCompletedQaCoverage(root, create, result) {
	const card = create('section', 'qe-card qe-result-coverage');
	card.append(create('h3', '', result.coverage));
	const line = create('p', 'qe-outcomes');
	line.append(create('strong', '', 'Execution'), create('span', '', 'Finished'), create('strong', '', 'Test verdict'), create('span', '', result.verdict));
	line.append(create('strong', '', 'Required coverage'), create('span', '', result.coverageLabel));
	card.append(line);
	card.append(create('p', '', result.passCountVerified
		? `${result.passes.length} verified check${result.passes.length === 1 ? '' : 's'} passed`
		: 'Pass count cannot be verified from the evidence linked in this report.'));
	for (const check of [...result.failedChecks, ...result.passes, ...(result.observations ?? [])]) {
		const observation = result.observations?.includes(check);
		const failed = check.outcome === 'Failed';
		const row = create('div', observation ? 'qe-observation-row' : failed ? 'qe-fail-row' : 'qe-pass-row');
		const details = create('section', 'qe-details');
		const first = check.evidence[0];
		details.id = (observation ? 'qa-step-' : failed ? 'qa-fail-' : 'qa-pass-') + [first.runId, check.scenarioId, check.capabilityId].map(encodeURIComponent).join('/');
		details.tabIndex = -1;
		const evidenceUrl = new URL(root.ownerDocument.location.href);
		details.hidden = evidenceUrl.searchParams.get('qaEvidence') !== details.id;
		evidenceUrl.searchParams.set('qaEvidence', details.id);
		evidenceUrl.hash = '/runs/' + encodeURIComponent(first.runId) + '/results';
		const link = create('a', 'qe-link', 'View evidence');
		link.href = evidenceUrl.href;
		link.setAttribute('aria-controls', details.id);
		link.setAttribute('aria-expanded', String(!details.hidden));
		link.onclick = event => {
			if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
			event.preventDefault();
			details.hidden = !details.hidden;
			link.setAttribute('aria-expanded', String(!details.hidden));
			const location = new URL(root.ownerDocument.location.href);
			if (details.hidden) location.searchParams.delete('qaEvidence');
			else location.searchParams.set('qaEvidence', details.id);
			const history = root.ownerDocument.defaultView.history;
			history.replaceState(history.state, '', location);
			if (!details.hidden) details.focus();
		};
		details.append(create('strong', '', check.title + ' evidence'), create('p', '', ['Run ' + first.runId, 'Check ' + check.scenarioId, check.capabilityId].filter(Boolean).join(' · ')));
		for (const record of check.evidence) {
			if (record.action) details.append(create('p', '', 'Action: ' + record.action));
			if (record.expected) details.append(create('p', '', 'Expected: ' + record.expected));
			details.append(create('p', '', 'Observed: ' + record.actual));
			if (record.id) details.append(create('small', '', record.id));
			if (failed && record.steps?.length) details.append(create('p', '', record.steps.join(' → ')));
			if (failed && record.evidence) details.append(create('p', '', record.evidence));
			if (record.artifactId) {
				const artifact = create('a', 'qe-link', 'Open screenshot');
				artifact.href = '/api/sessions/' + encodeURIComponent(first.runId) + '/artifacts/' + encodeURIComponent(record.artifactId);
				details.append(artifact);
			}
		}
		row.append(create('strong', '', check.title + ' · ' + (check.outcome || 'Passed')), ' · ' + check.scenarioId + ' · ');
		if (observation) row.append(create('p', '', first.actual));
		row.append(link, details);
		card.append(row);
	}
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
