/**
 * Results summary for QA-engine runs: every check as Passed, Failed or
 * Blocked, with the evidence behind each result.
 *
 * A check is one plan scenario. Its evidence is what the engine recorded for
 * it (what was checked, why it was blocked), how long it took, and the verified
 * findings it produced, each with its screenshot.
 */

/** Scenario states → the three results people read, plus checks that did not run. */
const OUTCOME = {
	passed: 'passed', not_applicable: 'passed',
	failed: 'failed',
	blocked: 'blocked', inconclusive: 'blocked', unsupported: 'blocked',
	not_executed: 'skipped',
	pending: 'pending', running: 'running'
};
export const OUTCOME_LABEL = { failed: 'Failed', blocked: 'Blocked', passed: 'Passed', skipped: 'Not run', running: 'Running', pending: 'Up next' };
const OUTCOME_ORDER = ['failed', 'blocked', 'running', 'passed', 'skipped', 'pending'];

function pathOf(url) {
	try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url ?? ''; }
}

/** Plain words for what each kind of check covers. */
const UNIT_LABEL = {
	page: 'Page', site: 'Site-wide', page_audit: 'Page audit', viewports: 'Mobile and tablet layout', interactions: 'Buttons, menus and animations', hover_menus: 'Hover menus',
	reduced_motion: 'Reduced motion', forms: 'Form validation', security_origin: 'Security headers and cookies', injection: 'Injection probes',
	redirects: 'Open redirects', links: 'Broken links', explore: 'User journey', visual: 'Visual review', ui_map: 'Panels, tabs and dialogs',
	seo: 'Search engines', performance: 'Performance', memory: 'Memory', slow_network: 'Slow network', offline: 'Offline behaviour', storage: 'Storage', permissions: 'Permissions'
};

/** The summary: counts, then one row per check with its evidence and findings. */
export function resultsSummaryModel(session) {
	const scenarios = session?.hybrid?.plan?.scenarios ?? session?.report?.qaEngine?.plan?.scenarios ?? [];
	const findings = session?.findings ?? [];
	const byScenario = new Map();
	for (const finding of findings) {
		for (const id of finding.scenarioIds ?? (finding.scenarioId ? [finding.scenarioId] : [])) {
			if (!byScenario.has(id)) byScenario.set(id, []);
			byScenario.get(id).push(finding);
		}
	}
	const checks = scenarios.map(item => {
		const linked = byScenario.get(item.id) ?? [];
		// A check that produced a verified finding failed, whatever state it ended in.
		let outcome = linked.length ? 'failed' : OUTCOME[item.state] ?? 'pending';
		// "failed" with nothing verified: its candidates are still being verified (live),
		// or verification dismissed them all (finished), so the check passed.
		const verifying = outcome === 'failed' && !linked.length && !session?.report;
		if (outcome === 'failed' && !linked.length) outcome = verifying ? 'running' : 'passed';
		const ms = Number.isFinite(item.startedAt) && Number.isFinite(item.endedAt) ? item.endedAt - item.startedAt : undefined;
		return {
			id: item.id,
			title: item.title,
			kind: UNIT_LABEL[item.unit] ?? item.unit,
			page: item.page ?? item.start ?? item.targets?.[0],
			outcome,
			verifying,
			reason: outcome === 'passed' || linked.length ? undefined : item.reason,
			evidence: item.evidence ?? [],
			workflow: item.workflow === true,
			screenshot: item.artifactId,
			ms,
			findings: linked.map(finding => ({ id: finding.id, title: finding.title, severity: finding.severity, artifactId: finding.artifactId, actual: finding.actual, retest: finding.lastRetest?.result }))
		};
	});
	checks.sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome) || (b.workflow - a.workflow) || (b.findings.length - a.findings.length));
	const counts = Object.fromEntries(OUTCOME_ORDER.map(key => [key, checks.filter(check => check.outcome === key).length]));
	return { total: checks.length, counts, checks };
}

function duration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return '';
	const seconds = Math.round(ms / 1000);
	if (seconds < 1) return '<1s';
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

/**
 * Renders the summary card. Filters show one result at a time; each check
 * opens to its evidence. `onFinding(id)` opens a finding's details.
 */
export function renderResultsSummary(session, { document: doc = globalThis.document, onFinding, filter: initial, open = [] } = {}) {
	const model = resultsSummaryModel(session);
	if (!model.total) return undefined;
	const create = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const card = create('section', 'rs');
	card.setAttribute('aria-label', 'Results summary');
	const head = create('div', 'rs-head');
	head.append(create('h3', '', 'Results summary'), create('span', 'rs-total', `${model.total} checks`));
	card.append(head);
	// How the checks relate to the findings: a check is one thing QASE tested (a page, a journey,
	// a suite); one failed check can hold several findings, and one finding can span several checks.
	const findingCount = session?.findings?.length ?? 0;
	if (session?.report && model.total) {
		const parts = [];
		if (model.counts.failed) parts.push(`${model.counts.failed} ${model.counts.failed === 1 ? 'check' : 'checks'} found the ${findingCount === 1 ? 'issue' : `${findingCount} issues`}`);
		if (model.counts.blocked) parts.push(`${model.counts.blocked} could not finish (open ${model.counts.blocked === 1 ? 'it' : 'them'} to see why)`);
		if (model.counts.passed) parts.push(`${model.counts.passed} found nothing wrong`);
		const joined = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
		if (joined) card.append(create('p', 'rs-explain', `Each check is one thing QASE tested: a page, a journey or a site-wide suite. ${joined[0].toUpperCase()}${joined.slice(1)}.`));
	}

	const shown = ['failed', 'blocked', 'passed', ...(model.counts.skipped ? ['skipped'] : []), ...(model.counts.running + model.counts.pending ? ['running'] : [])];
	let filter = initial && shown.includes(initial) ? initial : model.counts.failed ? 'failed' : model.counts.blocked ? 'blocked' : 'passed';
	const tabs = create('div', 'rs-filters');
	tabs.setAttribute('role', 'tablist');
	tabs.setAttribute('aria-label', 'Show checks');
	const list = create('ol', 'rs-list');
	const buttons = new Map();
	const count = key => key === 'running' ? model.counts.running + model.counts.pending : model.counts[key];
	for (const key of shown) {
		const button = create('button', 'rs-filter');
		button.type = 'button';
		button.dataset.outcome = key;
		button.setAttribute('role', 'tab');
		button.append(create('strong', '', String(count(key))), create('span', '', key === 'running' ? 'In progress' : OUTCOME_LABEL[key]));
		button.onclick = () => { filter = key; draw(); };
		buttons.set(key, button);
		tabs.append(button);
	}
	card.append(tabs, list);

	function row(check) {
		const item = create('li', 'rs-row');
		item.dataset.outcome = check.outcome;
		item.dataset.checkId = check.id;
		const details = create('details', 'rs-check');
		details.open = open.includes(check.id);
		const summary = create('summary', 'rs-summary');
		const mark = create('span', 'rs-mark');
		mark.setAttribute('aria-hidden', 'true');
		const text = create('span', 'rs-title-wrap');
		text.append(create('span', 'rs-title', check.title));
		if (check.workflow) item.classList.add('rs-workflow');
		const meta = [check.kind, check.page ? pathOf(check.page) : '', duration(check.ms)].filter(Boolean).join(' · ');
		if (meta) text.append(create('span', 'rs-meta', meta));
		const state = create('span', 'rs-state', check.findings.length ? `${check.findings.length} issue${check.findings.length === 1 ? '' : 's'}` : check.verifying ? 'Verifying' : OUTCOME_LABEL[check.outcome]);
		summary.append(mark, text, state);
		details.append(summary);
		const body = create('div', 'rs-body');
		if (check.reason) {
			const why = create('p', 'rs-reason');
			why.append(create('strong', '', check.outcome === 'blocked' ? 'Why it was blocked: ' : 'Note: '), doc.createTextNode(check.reason));
			body.append(why);
		}
		if (check.evidence.length) {
			const label = create('p', 'rs-label', 'What was checked');
			const evidence = create('ul', 'rs-evidence');
			for (const line of check.evidence) evidence.append(create('li', '', line));
			body.append(label, evidence);
		}
		if (check.screenshot && !check.findings.some(finding => finding.artifactId === check.screenshot)) {
			body.append(create('p', 'rs-label', check.workflow ? 'The page after a reload' : 'Screenshot'));
			const image = create('img', 'rs-shot');
			image.loading = 'lazy';
			image.alt = `Screenshot: ${check.title}`;
			image.src = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(check.screenshot)}`;
			body.append(image);
		}
		if (check.findings.length) {
			body.append(create('p', 'rs-label', 'Issues found'));
			const issues = create('div', 'rs-issues');
			for (const finding of check.findings) {
				const issue = create('article', 'rs-issue');
				const top = create('div', 'rs-issue-top');
				const badge = create('span', 'rs-sev', finding.severity ?? 'info');
				badge.dataset.severity = finding.severity ?? 'info';
				top.append(badge, create('strong', '', finding.title));
				if (finding.retest) {
					const retest = create('span', 'rs-retest', { fixed: 'Fixed on retest', still_broken: 'Still broken on retest', inconclusive: 'Retest inconclusive' }[finding.retest] ?? '');
					retest.dataset.result = finding.retest;
					top.append(retest);
				}
				issue.append(top);
				if (finding.actual) issue.append(create('p', '', finding.actual));
				if (finding.artifactId) {
					const image = create('img', 'rs-shot');
					image.loading = 'lazy';
					image.alt = `Screenshot: ${finding.title}`;
					image.src = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(finding.artifactId)}`;
					issue.append(image);
				}
				if (onFinding) {
					const open = create('button', 'qe-link', 'Open finding');
					open.type = 'button';
					open.onclick = () => onFinding(finding.id);
					issue.append(open);
				}
				issues.append(issue);
			}
			body.append(issues);
		}
		if (!body.childNodes.length) body.append(create('p', 'rs-meta', check.outcome === 'passed' ? 'Ran with no issues.' : 'No details recorded for this check.'));
		details.append(body);
		item.append(details);
		return item;
	}

	function draw() {
		for (const [key, button] of buttons) {
			button.setAttribute('aria-selected', String(key === filter));
			button.classList.toggle('is-on', key === filter);
		}
		const matches = model.checks.filter(check => filter === 'running' ? ['running', 'pending'].includes(check.outcome) : check.outcome === filter);
		list.replaceChildren(...matches.map(row));
		if (!matches.length) list.append(create('li', 'rs-empty', filter === 'failed' ? 'No check failed.' : filter === 'blocked' ? 'No check was blocked.' : 'Nothing here yet.'));
	}
	draw();
	return card;
}
