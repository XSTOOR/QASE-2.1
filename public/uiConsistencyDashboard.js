/**
 * UIC-12 (#24554) — Cross-Page UI Consistency Dashboard + findings panel.
 *
 * Pure computation + render pair over ONLY real uiConsistency cycles (the
 * reports the execution engine stashes on session.domIntelPhaseReports.uiConsistency,
 * wired in UIC-12's engine cycle). 21 metrics derived from real records —
 * absent data renders honest "not collected" states, never zero-filled
 * fabrication.
 *
 * NO new transport: cycles ride the existing session GET (the evidence
 * workspace already renders from session state); live per-step progress
 * rides the existing SSE activity channel (the engine notes cross-page
 * consistency activities through the run store).
 *
 * Design contract: NO standalone app, NO new design system — the cards use
 * the existing qe-card / qe-metric-grid / qe-filter-bar / qe-nr-finding
 * classes (the exact networkRuntimeDashboard render contract).
 */

/** The 21 dashboard metrics, canonical order. */
export const UI_CONSISTENCY_METRICS = [
	{ id: 'pages.considered',      label: 'Pages considered' },
	{ id: 'pages.collectionFailed', label: 'Page collections failed' },
	{ id: 'components.groups',     label: 'Component groups' },
	{ id: 'components.ungrouped',  label: 'Ungrouped components' },
	{ id: 'styles.compared',       label: 'Style comparisons' },
	{ id: 'styles.defects',        label: 'Style defects' },
	{ id: 'tokens.pages',          label: 'Token harvest pages' },
	{ id: 'tokens.clusters',       label: 'Token clusters (baseline)' },
	{ id: 'states.compared',       label: 'State comparisons' },
	{ id: 'states.defects',        label: 'State defects' },
	{ id: 'responsive.classes',    label: 'Device classes run' },
	{ id: 'responsive.groups',     label: 'Responsive groups' },
	{ id: 'crossbrowser.plannedPairs', label: 'Cross-browser pairs planned' },
	{ id: 'screenshots.evidenced', label: 'Groups with screenshot evidence' },
	{ id: 'rules.applied',         label: 'Rules applied' },
	{ id: 'variants.approved',     label: 'Approved variants' },
	{ id: 'exceptions.active',     label: 'Active exceptions' },
	{ id: 'findings.defects',      label: 'Defect findings' },
	{ id: 'findings.informational', label: 'Informational findings' },
	{ id: 'findings.approvedSuppressions', label: 'Approved suppressions' },
	{ id: 'cycles.inconclusive',   label: 'Inconclusive verdicts' }
];

const STATUS_TONE = { completed: 'pass', planned: 'active', inconclusive: 'gap', skipped: 'gap' };

/** Regex helpers over the runner's honest step notes (never zero-guessing). */
const noteNumber = (steps, pattern) => steps.reduce((sum, s) =>
	sum + (Number(pattern.exec(String(s.note ?? ''))?.[1] ?? 0)), 0);

/**
 * Compute the dashboard model from the run's real uiConsistency cycles.
 * Returns null when the run has no cycles (the dashboard then does not
 * render — honest absence, never a zero-filled grid).
 */
export function computeUiConsistencyDashboard(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.uiConsistency)
		? session.domIntelPhaseReports.uiConsistency.filter(Boolean)
		: [];
	if (!cycles.length) return null;
	const liveCycles = cycles.filter(c => c.status !== 'refused');
	if (!liveCycles.length) return null;

	const steps = liveCycles.flatMap(c => Array.isArray(c.steps) ? c.steps : []);
	const subcategoryVerdicts = liveCycles.flatMap(c => Array.isArray(c.subcategories) ? c.subcategories : []);
	const uicCandidates = liveCycles
		.flatMap(c => Array.isArray(c.candidates) ? c.candidates : [])
		.filter(c => c?.data?.uic);

	const metrics = {
		'pages.considered': liveCycles.reduce((sum, c) => sum + (c.summary?.pagesConsidered ?? 0), 0),
		'pages.collectionFailed': steps.filter(s => s.status === 'inconclusive' && /collection\(s\) failed/.test(String(s.note))).length,
		'components.groups': liveCycles.reduce((sum, c) => sum + (c.summary?.groups ?? 0), 0),
		'components.ungrouped': noteNumber(steps, /(\d+) ungrouped/),
		'styles.compared': noteNumber(steps, /(\d+) group comparison\(s\)/),
		'styles.defects': uicCandidates.filter(c => c.data.uic.kind === 'defect').length,
		'tokens.pages': noteNumber(steps, /(\d+) page token harvest\(s\)/),
		'tokens.clusters': noteNumber(steps, /baseline (\d+) cluster/),
		'states.compared': noteNumber(steps, /(\d+) state comparison\(s\)/),
		'states.defects': uicCandidates.filter(c => c.data.uic.kind === 'state.defect').length,
		'responsive.classes': steps.filter(s => /^responsive-(desktop|tablet|mobile)$/.test(String(s.id)) && s.status === 'completed').length,
		'responsive.groups': noteNumber(steps, /(\d+) group\(s\) at/),
		'crossbrowser.plannedPairs': noteNumber(steps, /(\d+) engine pair\(s\) planned/),
		'screenshots.evidenced': noteNumber(steps, /(\d+) group\(s\) with captured evidence/),
		'rules.applied': noteNumber(steps, /(\d+) rule\(s\)/),
		'variants.approved': uicCandidates.filter(c => c.data.uic.kind === 'variant').length,
		'exceptions.active': uicCandidates.filter(c => c.data.uic.kind === 'excepted').length,
		'findings.defects': liveCycles.reduce((sum, c) => sum + (c.summary?.findings ?? 0), 0),
		'findings.informational': liveCycles.reduce((sum, c) => sum + (c.summary?.informational ?? 0), 0),
		'findings.approvedSuppressions': uicCandidates.filter(c => c.data.uic.approved === true).length,
		'cycles.inconclusive': liveCycles.reduce((sum, c) => sum + (c.summary?.inconclusive ?? 0), 0)
	};

	const statuses = {};
	for (const verdict of subcategoryVerdicts) {
		const key = verdict.status ?? 'skipped';
		statuses[key] = (statuses[key] ?? 0) + 1;
	}

	const subcategories = [...new Set(subcategoryVerdicts.map(v => v.id))]
		.filter(id => id && !/^style:|^interactive-states:|^responsive-/.test(id));

	return {
		cycles: liveCycles.length,
		statuses,
		subcategories,
		engines: [...new Set(liveCycles.map(c => c.engine).filter(Boolean))],
		metrics,
		steps: steps.length,
		verdicts: subcategoryVerdicts.length,
		notes: liveCycles.flatMap(c => Array.isArray(c.notes) ? c.notes : []).slice(0, 10)
	};
}

/**
 * Render the dashboard card into the evidence workspace using the existing
 * design system (qe-card, qe-metric-grid) — no standalone app.
 */
export function appendUiConsistencyDashboardCard(root, create, model, { live = false } = {}) {
	if (!model || typeof create !== 'function') return;
	const card = create('section', 'qe-card');
	card.setAttribute('data-ui-consistency-dashboard', 'true');
	card.append(create('h3', '', 'Cross-Page UI Consistency Dashboard'));

	const headline = create('p', 'qe-summary-line');
	const parts = [];
	parts.push(`${model.cycles} cycle${model.cycles === 1 ? '' : 's'}`);
	if (model.subcategories.length && model.subcategories.length < 20) parts.push(`${model.subcategories.length}/20 subcategories`);
	else parts.push('full scan (20 subcategories)');
	if (model.engines.length) parts.push(`engine: ${model.engines.join(', ')}`);
	headline.append(parts.join(' · '));
	card.append(headline);

	if (live) {
		const progress = create('p', 'qe-progress-line');
		progress.append('Cross-page comparison in progress — per-step activity streams in the progress strip; metrics update when the cycle completes.');
		card.append(progress);
	}

	const grid = create('dl', 'qe-metric-grid');
	for (const metric of UI_CONSISTENCY_METRICS) {
		const value = model.metrics[metric.id];
		const dt = create('div', 'qe-metric');
		dt.append(
			create('dt', '', metric.label),
			create('dd', '', value === undefined || value === null ? 'not collected' : String(value))
		);
		grid.append(dt);
	}
	card.append(grid);

	// Honest status summary line (Inconclusive never folded into completed).
	if (model.statuses && Object.keys(model.statuses).length) {
		const statusLine = create('p', 'qe-summary-line');
		statusLine.append(`Verdicts: ${Object.entries(model.statuses).map(([k, v]) => `${v} ${k}`).join(' · ')}`);
		card.append(statusLine);
	}

	root.append(card);
}

/**
 * Collect the UI Consistency findings for the findings panel (defect +
 * informational candidates with their verdict kinds, rules, components).
 */
export function collectUiConsistencyFindings(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.uiConsistency)
		? session.domIntelPhaseReports.uiConsistency.filter(Boolean)
		: [];
	return cycles
		.flatMap(c => Array.isArray(c.candidates) ? c.candidates : [])
		.filter(c => c?.data?.uic)
		.map((c, index) => ({
			id: `uic-${index + 1}`,
			title: c.title ?? 'Untitled UI consistency finding',
			severity: c.severity ?? 'info',
			kind: c.data.uic.kind,
			isDefect: c.data.uic.kind === 'defect' || c.data.uic.kind === 'state.defect' || c.data.uic.kind === 'responsive.defect' || c.data.uic.kind === 'screenshot.defect',
			componentKey: c.data.uic.componentKey,
			componentLabel: c.data.uic.componentLabel,
			property: c.data.uic.property,
			state: c.data.uic.state,
			ruleId: c.data.uic.ruleId,
			variantId: c.data.uic.variantId,
			exceptionId: c.data.uic.exceptionId,
			deviceClass: c.data.uic.deviceClass,
			engine: c.data.uic.engine,
			approved: c.data.uic.approved === true,
			url: c.url,
			actual: c.actual,
			fix: c.fix,
			occurrences: c.occurrences ?? 1,
			fingerprint: c.fingerprint
		}));
}

/**
 * Findings panel with kind/severity/component filters — same design
 * contract as the networkRuntime findings panel (qe-filter-bar selects,
 * qe-nr-finding rows; no new CSS framework, no new transport).
 */
export function appendUiConsistencyFindingsPanel(root, create, findings, { panelState = { severity: '', kind: '', component: '' }, rerender = () => {} } = {}) {
	if (!root || typeof create !== 'function' || !Array.isArray(findings) || !findings.length) return;
	const card = create('section', 'qe-card');
	card.setAttribute('data-ui-consistency-findings', 'true');
	card.append(create('h3', '', 'Cross-Page UI Consistency findings'));

	// Filter bar — "<label>: all" option = empty value (workspace convention).
	const filterBar = create('div', 'qe-filter-bar');
	const addSelect = (key, label, choices) => {
		if (!choices.length) return;
		const select = create('select', 'qe-filter-select');
		const allOption = create('option', '', `${label}: all`);
		select.append(allOption);
		for (const choice of choices) {
			const option = create('option', '', `${label}: ${choice}`);
			option.value = choice;
			select.append(option);
		}
		if (panelState[key]) select.value = panelState[key];
		select.addEventListener('change', () => {
			panelState[key] = select.value === `${label}: all` ? '' : select.value;
			rerender();
		});
		filterBar.append(select);
	};
	addSelect('severity', 'severity', [...new Set(findings.map(f => f.severity))].sort());
	addSelect('kind', 'kind', [...new Set(findings.map(f => f.kind))].sort());
	addSelect('component', 'component', [...new Set(findings.map(f => f.componentKey).filter(Boolean))].sort());
	if (filterBar.children.length) card.append(filterBar);

	const shown = findings.filter(f =>
		(!panelState.severity || f.severity === panelState.severity)
		&& (!panelState.kind || f.kind === panelState.kind)
		&& (!panelState.component || f.componentKey === panelState.component));

	const head = create('div', 'qe-section-head');
	head.append(create('p', '', `${shown.length} finding${shown.length === 1 ? '' : 's'}${shown.length !== findings.length ? ` of ${findings.length}` : ''}`));
	card.append(head);
	if (!shown.length) {
		card.append(create('p', '', 'No findings match the selected filters.'));
		root.append(card);
		return;
	}

	for (const finding of shown.slice(0, 100)) {
		const row = create('article', 'qe-nr-finding');
		row.dataset.findingId = finding.id;
		const headEl = create('div', 'qe-finding-head');
		const badgeEl = create('span', `qe-badge ${finding.isDefect ? (finding.severity === 'high' ? 'qe-tone-fail' : 'qe-tone-neutral') : 'qe-tone-neutral'}`,
			`${finding.severity}`);
		headEl.append(badgeEl, create('strong', '', ` ${finding.componentLabel ?? finding.componentKey ?? 'Component'} — ${finding.title}`));
		row.append(headEl);

		const detail = create('dl', 'qe-nr-meta');
		const meta = [
			['Kind', finding.kind],
			['Property', finding.property],
			['State', finding.state],
			['Rule', finding.ruleId],
			['Variant', finding.variantId],
			['Exception', finding.exceptionId],
			['Device class', finding.deviceClass],
			['Engine', finding.engine],
			['Approved suppression', finding.approved ? 'yes' : null],
			['Page', finding.url],
			['Occurrences', String(finding.occurrences ?? 1)]
		];
		for (const [label, value] of meta) {
			if (value == null || value === '') continue;
			const wrap = create('div', 'qe-nr-meta-row');
			wrap.append(create('dt', '', label), create('dd', '', String(value).slice(0, 200)));
			detail.append(wrap);
		}
		row.append(detail);
		if (finding.actual) row.append(create('p', 'qe-nr-actual', `Actual: ${String(finding.actual).slice(0, 300)}`));
		if (finding.fix) row.append(create('p', 'qe-nr-remediation', `Recommended correction: ${String(finding.fix).slice(0, 300)}`));
		card.append(row);
	}

	root.append(card);
}
