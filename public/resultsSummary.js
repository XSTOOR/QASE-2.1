/**
 * Results summary for QA-engine runs: every saved scenario outcome, with the evidence behind each result.
 *
 * A check is one plan scenario. Its evidence is what the engine recorded for
 * it (what was checked, why it was blocked), how long it took, and the verified
 * findings it produced, each with its screenshot.
 */

import { selectedCoverage } from './qaSelectedCoverage.js';
import { appendQaPlayerPlan } from './qaPlayerPlanView.js';

/** Plan and Results use the engine's saved scenario states, including live runs. */
export const OUTCOME_LABEL = {
	pending: 'Queued', running: 'Running', passed: 'Passed', failed: 'Failed', blocked: 'Blocked',
	inconclusive: 'Inconclusive', not_applicable: 'N/A', unsupported: 'Unsupported', not_executed: 'Not run'
};
const OUTCOME_ORDER = ['failed', 'blocked', 'inconclusive', 'running', 'passed', 'not_applicable', 'unsupported', 'not_executed', 'pending'];

export function scenarioOutcomes(session) {
	const live = session?.hybrid?.plan?.scenarios ?? [];
	const saved = session?.report?.qaEngine?.plan?.scenarios;
	let scenarios = live;
	if (saved) {
		// Older reports omit fields such as the screenshot ID from their final plan.
		const details = new Map(live.map(item => [item.id, item]));
		scenarios = saved.map(item => ({ ...details.get(item.id), ...item }));
	}
	const counts = Object.fromEntries(OUTCOME_ORDER.map(key => [key, 0]));
	for (const item of scenarios) counts[item.state] = (counts[item.state] ?? 0) + 1;
	return { scenarios, counts };
}

function pathOf(url) {
	try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url ?? ''; }
}

/** Plain words for what each kind of check covers. */
const UNIT_LABEL = {
	signed_in_view: 'Signed-in journey',
	page_audit: 'Page audit', viewports: 'Mobile and tablet layout', interactions: 'Buttons, menus and animations', hover_menus: 'Hover menus',
	reduced_motion: 'Reduced motion', forms: 'Form validation', security_origin: 'Security headers and cookies', injection: 'Injection probes',
	redirects: 'Open redirects', links: 'Broken links', explore: 'User journey', visual: 'Visual review', ui_map: 'Panels, tabs and dialogs',
	seo: 'Search engines', performance: 'Performance', memory: 'Memory', slow_network: 'Slow network', offline: 'Offline behaviour', storage: 'Storage', permissions: 'Permissions'
};

/** The summary: counts, then one row per check with its evidence and findings. */
export function resultsSummaryModel(session) {
	const { scenarios, counts } = scenarioOutcomes(session);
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
		const outcome = item.state;
		const verifying = outcome === 'failed' && !linked.length && !session?.report;
		const ms = Number.isFinite(item.startedAt) && Number.isFinite(item.endedAt) ? item.endedAt - item.startedAt : undefined;
		return {
			id: item.id,
			unit: item.unit,
			title: item.title,
			kind: UNIT_LABEL[item.unit] ?? item.unit,
			page: item.page ?? item.start ?? item.targets?.[0],
			outcome,
			verifying,
			reason: outcome === 'passed' ? undefined : item.reason,
			evidence: item.evidence ?? [],
			workflow: item.workflow === true,
			screenshot: item.artifactId,
			headingScreenshot: item.headingArtifactId,
			additionalScreenshots: item.additionalScreenshots,
			controls: item.navigation?.runId === session.id && item.navigation?.checkId === item.id
				? item.navigation?.controls : undefined,
			ms,
			findings: linked.map(finding => ({ id: finding.id, title: finding.title, severity: finding.severity, artifactId: finding.artifactId, expected: finding.expected, actual: finding.actual, retest: finding.lastRetest?.result }))
		};
	});
	checks.sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome) || (b.workflow - a.workflow) || (b.findings.length - a.findings.length));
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
	const saved = session.report?.qaEngine;
	const recordedSelections = saved?.selectedCoverage;
	const isPlayer = session.report?.engine?.architecture === 'player' || session.hybrid?.architecture === 'player';
	const replayedSelections = saved && (!recordedSelections?.length || recordedSelections.some(row => row.id.startsWith('security_') && !row.observations)) ? selectedCoverage({
		selectedTests: session.selectedTests, scenarios: scenarioOutcomes(session).scenarios,
		graph: saved.applicationGraph ?? session.hybrid?.graph, loaded: session.hybrid?.loaded, signedIn: session.hybrid?.signedIn,
		playerViews: isPlayer ? (session.report?.engine?.views ?? session.hybrid?.views ?? []) : undefined,
		findings: session.findings, titles: Object.fromEntries((recordedSelections ?? []).map(row => [row.id, row.title.replace(/^Security · /, '')]))
	}) : [];
	const selections = recordedSelections?.length ? recordedSelections.map(row =>
		replayedSelections.find(replayed => replayed.id === row.id && replayed.observations) ?? row) : replayedSelections;
	const unvisited = saved?.unvisitedPages ?? [];
	if (!model.total && !selections.length && !unvisited.length) return undefined;
	const createText = (text) => (typeof doc?.createTextNode === 'function' ? doc.createTextNode(String(text)) : null);
	const appendText = (node, text) => { const t = createText(text); if (t != null) node.append(t); else if (text != null && text !== '') node.append(doc.createElement("#text"), text); return node; };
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
	appendQaPlayerPlan(card, create, saved?.launchPlan);
	if (selections.length) {
		const panel = create('details', 'rs-selections');
		const absent = selections.filter(row => row.status === 'No target').length;
		const gaps = selections.filter(row => row.gap && row.status !== 'No target').length;
		const labels = ['Selected tests (' + selections.length + ')'];
		if (absent) labels.push(absent + ' with no target');
		if (gaps) labels.push(gaps + ' incomplete');
		panel.append(create('summary', 'rs-label', labels.join(' · ')));
		for (const selection of selections) {
			const entry = create('div', 'rs-selection');
			entry.dataset.testId = selection.id;
			entry.append(create('strong', '', selection.title + ' — ' + selection.status),
				create('p', 'rs-meta', selection.reason));
			if (selection.observations?.length) {
				const outcomes = create('ul', 'rs-security-outcomes');
				for (const observation of selection.observations) {
					const item = create('li');
					item.append(create('strong', '', observation.title + ' — ' + observation.status),
						create('p', 'rs-meta', observation.reason));
					appendRelatedChecks(item, observation.checkIds);
					outcomes.append(item);
				}
				entry.append(outcomes);
			}
			appendRelatedChecks(entry, selection.checkIds);
			panel.append(entry);
		}
		card.append(panel);
	}
	if (unvisited.length) {
		const panel = create('details', 'rs-selections');
		panel.append(create('summary', 'rs-label', 'Unvisited pages (' + unvisited.length + ')'));
		const list = create('ul');
		for (const page of unvisited) list.append(create('li', '', page.path + ' · ' + page.reason));
		panel.append(list);
		card.append(panel);
	}
	if (!model.total) return card;

	function appendRelatedChecks(parent, ids) {
		const checks = model.checks.filter(item => ids.includes(item.id));
		if (!checks.length) return;
		const links = create('details', 'rs-selection-links');
		links.append(create('summary', 'qe-link', 'Related checks (' + checks.length + ')'));
		for (const check of checks) {
			const control = create('button', 'qe-link', check.title + ' · ' + OUTCOME_LABEL[check.outcome]);
			control.type = 'button';
			control.onclick = () => showCheck(check);
			const line = create('div');
			line.append(control);
			links.append(line);
		}
		parent.append(links);
	}

	const shown = OUTCOME_ORDER.filter(key => model.counts[key] > 0);
	let filter = shown.includes(initial) ? initial : shown[0];
	const tabs = create('div', 'rs-filters');
	tabs.setAttribute('role', 'tablist');
	tabs.setAttribute('aria-label', 'Show checks');
	const list = create('ol', 'rs-list');
	const buttons = new Map();
	for (const key of shown) {
		const button = create('button', 'rs-filter');
		button.type = 'button';
		button.dataset.outcome = key;
		button.setAttribute('role', 'tab');
		button.append(create('strong', '', String(model.counts[key])), create('span', '', OUTCOME_LABEL[key]));
		button.onclick = () => { filter = key; draw(); };
		buttons.set(key, button);
		tabs.append(button);
	}
	// Group only unresolved observations. Jump to the original row so that a
	// screenshot and its check keep the same run attribution after a refresh.
	const review = model.checks.filter(check => check.outcome === 'inconclusive');
	for (const [label, units] of [['Link destinations', ['navigation']], ['Layout and scrolling', ['layout', 'scroll']]]) {
		const checks = review.filter(check => units.includes(check.unit));
		if (!checks.length) continue;
		const group = create('details', 'rs-review');
		group.append(create('summary', 'rs-label', label + ' to review (' + checks.length + ')'));
		for (const check of checks) {
			const openCheck = create('button', 'qe-link', check.title);
			openCheck.type = 'button';
			openCheck.dataset.checkId = check.id;
			openCheck.onclick = () => showCheck(check);
			const line = create('div', 'rs-meta');
			line.append(openCheck);
			if (check.reason) appendText(line, ' · ' + check.reason);
			group.append(line);
		}
		card.append(group);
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
			why.append(create('strong', '', check.outcome === 'blocked' ? 'Why it was blocked: ' : 'Note: ')); appendText(why, check.reason);
			body.append(why);
		}
		if (check.evidence.length) {
			const label = create('p', 'rs-label', 'What was checked');
			const evidence = create('ul', 'rs-evidence');
			for (const line of check.evidence) evidence.append(create('li', '', line));
			body.append(label, evidence);
		}
		if (check.controls?.length > 1) {
			const links = create('ol', 'rs-evidence rs-links');
			for (const control of check.controls) {
				const status = control.verdict === 'passed' ? 'Passed' : control.verdict === 'failed' ? 'Failed' : 'Needs review';
				const observed = [control.actual, control.status && 'HTTP ' + control.status, control.heading,
					control.title && control.title !== control.heading && 'Page title: ' + control.title].filter(Boolean).join(' · ');
				const line = create('li', '', control.section + ' · ' + control.label + ' → ' + (observed || 'Destination unverified') + ' · ' + status);
				if (control.artifactId) {
					const shot = create('a', '', 'Screenshot');
					shot.href = '/api/sessions/' + encodeURIComponent(session.id) + '/artifacts/' + encodeURIComponent(control.artifactId);
					shot.target = '_blank';
					shot.rel = 'noopener';
					shot.setAttribute('aria-label', 'Screenshot for ' + control.label + ' in ' + control.section);
					appendText(line, ' · '); line.append(shot);
				}
				if (control.reason) line.append(create('div', 'rs-meta', control.reason));
				if (control.intent?.proof) line.append(create('div', 'rs-meta', 'Reviewed by ' + control.intent.model + ' · ' + control.intent.proof));
				links.append(line);
			}
			body.append(create('p', 'rs-label', 'Link destinations'), links);
		}
		if (check.screenshot && !check.findings.some(finding => finding.artifactId === check.screenshot)) {
			body.append(create('p', 'rs-label', check.workflow ? 'The page after a reload' : 'Screenshot · ' + check.title));
			const image = create('img', 'rs-shot');
			image.loading = 'lazy';
			image.alt = `Screenshot: ${check.title}`;
			image.src = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(check.screenshot)}`;
			body.append(image);
			if (check.headingScreenshot) {
				const detail = create('a', 'qe-link', 'View heading close-up');
				detail.href = '/api/sessions/' + encodeURIComponent(session.id) + '/artifacts/' + encodeURIComponent(check.headingScreenshot);
				detail.target = '_blank';
				detail.rel = 'noopener';
				body.append(detail);
			}
		}
		for (const shot of check.additionalScreenshots ?? []) {
			const row = create('p', 'rs-meta', shot.label + (shot.verified ? ' · Heading verified ' : ' · Heading unverified '));
			for (const [label, id] of [['View screenshot', shot.artifactId], ['View heading close-up', shot.headingArtifactId]]) {
				if (!id) continue;
				const link = create('a', 'qe-link', label);
				link.href = '/api/sessions/' + encodeURIComponent(session.id) + '/artifacts/' + encodeURIComponent(id);
				link.target = '_blank';
				link.rel = 'noopener';
				appendText(row, ' · ');
				row.append(link);
			}
			body.append(row);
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
				if (finding.expected) issue.append(create('p', '', 'Expected — ' + finding.expected));
				if (finding.actual) issue.append(create('p', '', 'Observed — ' + finding.actual));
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
		if (!body.childNodes?.length) body.append(create('p', 'rs-meta', check.outcome === 'passed' ? 'Ran with no issues.' : 'No details recorded for this check.'));
		details.append(body);
		item.append(details);
		return item;
	}

	function showCheck(check) {
		filter = check.outcome;
		draw();
		const entry = [...list.children].find(item => item.dataset.checkId === check.id);
		entry.querySelector('details').open = true;
		entry.querySelector('summary').focus();
		entry.scrollIntoView({ block: 'nearest' });
	}

	function draw() {
		for (const [key, button] of buttons) {
			button.setAttribute('aria-selected', String(key === filter));
			button.classList.toggle('is-on', key === filter);
		}
		const matches = model.checks.filter(check => check.outcome === filter);
		list.replaceChildren(...matches.map(row));
		if (!matches.length) list.append(create('li', 'rs-empty', filter === 'failed' ? 'No check failed.' : filter === 'blocked' ? 'No check was blocked.' : 'Nothing here yet.'));
	}
	draw();
	return card;
}
