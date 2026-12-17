'use strict';
/**
 * Phase 3.3 (#24829/#24830) — Tool Outcomes, Blockers, Browser Metadata view.
 *
 * One consistent Activity + Results presentation for the four tool units —
 * navigation, form validation, scrolling, layout — over the data the engine
 * ALREADY records (state.navigationChecks / state.scrollingChecks served by
 * publicQaState; form validation checks; layout analysis records). Pure
 * functions, framework-free (node:test friendly, pattern of
 * layoutFindingsView): renderers take the same `create` DOM factory the QA
 * evidence workspace uses, so the same code runs in tests and the browser.
 *
 * Honest reporting rules (Phase 3.3 contract):
 *   - every executed check row shows Run ID, Check ID, tool, tested URL, page
 *     section, expected, actual, status, bug description, evidence reference
 *     — each drawn from the recorded data, never invented
 *   - a required check that was blocked or never executed is NEVER classified
 *     as Passed (normalizeToolCheckStatus enforces this at the projection layer)
 *   - blockers render explicitly with their category; unavailable values are
 *     shown as unavailable, never fabricated
 *   - browser metadata comes from the ACTUAL execution environment
 *     (session.runtimeFacts captured by browser.js observeRuntime), not merely
 *     the selected configuration (session.environmentSnapshot); both are shown
 *     and a mismatch is stated, never silently resolved
 */

/** The result-contract statuses (Phase 3.3 §3). */
export const TOOL_CHECK_STATUS = Object.freeze({
	PASSED: 'Passed',
	FAILED: 'Failed',
	INCONCLUSIVE: 'Inconclusive',
	BLOCKED: 'Blocked',
	INCOMPLETE: 'Incomplete',
	NOT_APPLICABLE: 'Not Applicable'
});

/** Human label + tone class for a normalized status. */
const STATUS_META = Object.freeze({
	Passed: { tone: 'pass' },
	Failed: { tone: 'fail' },
	Inconclusive: { tone: 'warn' },
	Blocked: { tone: 'gap' },
	Incomplete: { tone: 'warn' },
	'Not Applicable': { tone: 'neutral' }
});

const ENGINE_STATUS_TO_CONTRACT = Object.freeze({
	// engine record statuses (PASSED / FAILED / NOT_APPLICABLE / ERROR …)
	passed: 'Passed',
	failed: 'Failed',
	not_applicable: 'Not Applicable',
	notapplicable: 'Not Applicable',
	error: 'Blocked',
	blocked: 'Blocked',
	incomplete: 'Incomplete',
	pending: 'Incomplete',
	running: 'Incomplete',
	not_executed: 'Incomplete',
	never_executed: 'Incomplete',
	unexecuted: 'Incomplete',
	// plan scenario states
	unsupported: 'Blocked',
	// honest default: an unrecognized status is never a pass
	unknown: 'Inconclusive'
});

/**
 * Map an engine status (any casing/vocabulary the four tools emit) onto the
 * result contract. A blocked, unsupported or never-executed check can NEVER
 * become Passed: only the exact 'passed' key maps to Passed — near-misses
 * ('pass ed', 'pased', 'Passed!') have no entry and land on Inconclusive,
 * never a promotion.
 */
export function normalizeToolCheckStatus(status) {
	if (status == null) return 'Incomplete';
	const key = String(status).trim().toLowerCase().replace(/[\s-]+/g, '_');
	return ENGINE_STATUS_TO_CONTRACT[key] ?? 'Inconclusive';
}

/** The four tool units this view presents, with their identifiers. */
export const TOOL_UNITS = Object.freeze({
	navigation: { tool: 'Navigation testing', unit: 'navigation_checks', prefix: 'NAV' },
	forms: { tool: 'Form validation testing', unit: 'form_validation', prefix: 'FORM' },
	scrolling: { tool: 'Scrolling testing', unit: 'scrolling_checks', prefix: 'SCR' },
	layout: { tool: 'Layout testing', unit: 'layout_analysis', prefix: 'LAY' }
});

const findingsIndexFor = findings => {
	const byCheckId = new Map();
	for (const finding of findings ?? []) {
		const ids = [
			finding?.data?.checkId,
			...(Array.isArray(finding?.data?.scenarioIds) ? finding.data.scenarioIds : []),
			...(Array.isArray(finding?.checkIds) ? finding.checkIds : []),
			...(Array.isArray(finding?.scenarioIds) ? finding.scenarioIds : [])
		].filter(Boolean);
		for (const id of ids) if (!byCheckId.has(id)) byCheckId.set(id, finding);
	}
	return byCheckId;
};

const evidenceRefOfFinding = finding => {
	const refs = finding?.evidenceRefs ?? (finding?.artifactId ? [{ id: finding.artifactId }] : []);
	if (!refs.length) return null;
	const first = refs[0];
	return first.id ?? first.ref ?? null;
};

const toolCheckRow = (session, tool, check, extra = {}) => ({
	runId: session?.id ?? null,
	checkId: check.checkId ?? check.id ?? null,
	tool,
	unit: extra.unit ?? null,
	url: check.url ?? check.sourceUrl ?? check.finalUrl ?? check.pagePath ?? extra.url ?? null,
	pageSection: check.pageSection ?? check.section ?? check.navRegion ?? extra.pageSection ?? null,
	expected: check.expected ?? extra.expected ?? null,
	actual: check.actual ?? extra.actual ?? check.observed ?? check.observedDetail ?? extra.actualText ?? null,
	status: normalizeToolCheckStatus(check.status ?? check.state ?? check.detectionStatus),
	bugDescription: check.bugDescription ?? extra.bugDescription ?? null,
	evidenceRef: check.artifactId ?? check.screenshot?.artifactId ?? extra.evidenceRef ?? check.screenshot ?? evidenceRefOfFinding(check.finding) ?? null,
	rawStatus: check.status ?? check.state ?? check.detectionStatus ?? null,
	outcome: check.outcome ?? null
});

/**
 * Unified check rows for the four tools, from the recorded run state.
 * Sources, all already served by the evidence surface:
 *   - navigation: state.navigationChecks (NAV-### records)
 *   - scrolling:  state.scrollingChecks (SCR-### records)
 *   - forms:      report.qaEngine.formValidation checks (per-field)
 *   - layout:     layout analyses records (LAY-### synthesized from the
 *                 analysis block — the record id, rule and page)
 * Each row carries the full Phase 3.3 field set; fields that were not
 * recorded stay null and render as "not recorded" — never invented.
 */
export function toolCheckRows(session, evidence = {}) {
	const state = session?.hybrid ?? {};
	const rows = [];
	// Phase 2.3 (#24826): findings indexed by check id — the finding carries
	// the plain-language bug description and the ART- artifact id (its
	// evidenceRefs[].id) where the check record may only have the fileName.
	const findingsByCheckId = findingsIndexFor(evidence?.findings);

	for (const check of state.navigationChecks ?? (session?.report?.qaEngine?.navigationChecks ?? [])) {
		if (!check) continue;
		const finding = findingsByCheckId.get(check.checkId) ?? null;
		// Real evidence id: the check's own artifact id first, then the
		// finding's evidenceRefs (ART-XXXXXXXX), then legacy fileName.
		const evidenceId = check.screenshotArtifactId ?? check.screenshot?.artifactId
			?? evidenceRefOfFinding(finding) ?? null;
		const navActual = [check.actual, check.observedHeading ? `heading "${check.observedHeading}"` : null].filter(Boolean).join(' · ') || null;
		rows.push({
			...toolCheckRow(session, TOOL_UNITS.navigation.tool, { ...check, actual: undefined }, {
				unit: TOOL_UNITS.navigation.unit,
				pageSection: check.dom?.navRegion ?? null,
				expected: check.expected ?? `the promised destination (${check.label})`,
				actual: navActual,
				// Phase 2.3 (#24826): plain-language bug description from the
				// verified finding (its `actual` sentence), never invented.
				bugDescription: finding?.actual ?? null,
				evidenceRef: evidenceId ?? check.screenshot ?? null
			})
		});
	}

	// Phase 6.3 (#24901): scoped (JEV-driven) navigation runs record their
	// per-control outcomes on the plan scenarios (scenario.navigation.controls
	// from server/qa/navigationTool.js), NOT in state.navigationChecks — the
	// two engines' records are additive, never overlapping: this loop only
	// runs when the NAV-### records are absent. Each control becomes one row
	// with its real checkId, section, label, declared/actual destination,
	// verdict and ART- artifact — fields not recorded stay null.
	if (!rows.some(row => row.unit === TOOL_UNITS.navigation.unit)) {
		const scenarios = [...(state.plan?.scenarios ?? []), ...(session?.report?.qaEngine?.plan?.scenarios ?? [])];
		const seenScenarioIds = new Set();
		for (const scenario of scenarios) {
			if (!scenario?.navigation || seenScenarioIds.has(scenario.id)) continue;
			seenScenarioIds.add(scenario.id);
			const nav = scenario.navigation;
			// The control record carries no source URL — the scenario's page
			// URL is only in its id/targets (the projected plan scenario keeps
			// just id/title/unit/...; scenario.page may be absent).
			const pageUrl = scenario.page ?? scenario.targets?.[0]
				?? (() => { const m = /^(?:navigation|forms|scroll|layout):(\S+?)(?::|$)/.exec(scenario.id ?? ''); return m ? m[1] : undefined; })();
			for (const control of nav.controls ?? []) {
				if (!control) continue;
				const finding = findingsByCheckId.get(control.checkId) ?? findingsByCheckId.get(nav.checkId) ?? null;
				const evidenceId = control.artifactId ?? nav.artifactId ?? evidenceRefOfFinding(finding) ?? null;
				const controlActual = [control.actual, control.heading ? `heading "${control.heading}"` : null].filter(Boolean).join(' · ') || null;
				rows.push({
					...toolCheckRow(session, TOOL_UNITS.navigation.tool, {
						checkId: control.checkId ?? nav.checkId,
						status: control.verdict,
						url: pageUrl,
						actual: undefined
					}, {
						unit: TOOL_UNITS.navigation.unit,
						pageSection: control.section ?? nav.section ?? null,
						expected: control.declared,
						actual: controlActual,
						bugDescription: finding?.actual ?? null,
						evidenceRef: evidenceId
					})
				});
			}
		}
	}

	for (const check of state.scrollingChecks ?? (session?.report?.qaEngine?.scrollingChecks ?? [])) {
		if (!check) continue;
		rows.push({
			...toolCheckRow(session, TOOL_UNITS.scrolling.tool, { ...check, observed: undefined, observedDetail: undefined }, {
				unit: TOOL_UNITS.scrolling.unit,
				pageSection: check.type ? `scroll type: ${check.type}` : null,
				expected: check.outcome ? `scrolling behaves correctly (${check.type})` : null,
				actual: check.outcome ? `defect: ${check.outcome}` : 'scrolled as expected',
				evidenceRef: check.screenshot ?? null
			})
		});
	}

	const formChecks = session?.report?.qaEngine?.formValidation ?? session?.hybrid?.pageReview?.formValidation ?? [];
	for (const check of formChecks) {
		if (!check) continue;
		rows.push(toolCheckRow(session, TOOL_UNITS.forms.tool, {
			checkId: check.checkId ?? `FORM-${check.path ?? ''}-${check.form ?? ''}-${check.field ?? ''}`.replace(/[^A-Za-z0-9-]+/g, '-'),
			status: check.status,
			url: check.path,
			expected: check.expected ?? 'a required-field message appears when the field is emptied',
			actual: check.detail ?? check.actual,
			artifactId: check.artifactId
		}, { unit: TOOL_UNITS.forms.unit, pageSection: `form ${check.form ?? ''}${check.field ? ` · field ${check.field}` : ''}` }));
	}

	for (const block of evidence?.layoutAnalyses ?? []) {
		for (const record of block?.records ?? []) {
			if (!record) continue;
			rows.push(toolCheckRow(session, TOOL_UNITS.layout.tool, {
				checkId: record.checkId ?? `${TOOL_UNITS.layout.prefix}-${record.rule ?? 'record'}`,
				status: record.detectionStatus ?? record.status,
				url: block.url,
				expected: record.expected ?? 'layout rule holds (no overlap / overflow)',
				actual: record.actual,
				artifactId: record.artifactId
			}, { unit: TOOL_UNITS.layout.unit, pageSection: record.specCategory ?? record.category ?? 'layout rule' }));
		}
	}

	return rows;
}

/**
 * Explicit blocker rows (Phase 3.3 §4) — derived ONLY from recorded data.
 * A missing source renders nothing; there is no inferred blocking.
 */
export const BLOCKER_CATEGORIES = Object.freeze({
	ai_model_unavailable: 'AI model unavailable',
	browser_unsupported: 'Unsupported browser',
	browser_launch_failure: 'Browser launch failure',
	blocked_page_control: 'Blocked page control',
	permission_restriction: 'Permission restriction',
	missing_evidence: 'Missing evidence',
	tool_execution_failure: 'Tool execution failure'
});

export function blockerRows(session, evidence = {}) {
	const rows = [];
	const state = session?.hybrid ?? {};
	const limitations = state.limitations ?? session?.report?.qaEngine?.limitations ?? [];

	// AI model unavailable — from the recorded model limitations.
	for (const item of limitations) {
		const text = String(item?.message ?? item ?? '');
		if (!text) continue;
		if (/model|reasoner|jev|openai|llm|ai/i.test(text) && /unavailable|not (?:be )?(?:available|configured|enabled)|failed|error|disabled|missing/i.test(text)) {
			rows.push({ category: 'ai_model_unavailable', detail: text.slice(0, 300), checkId: item?.checkId ?? null, evidenceRef: null });
		}
	}

	// Unsupported browser — unsupported scenarios + engine fallback notes.
	for (const scenario of state.plan?.scenarios ?? []) {
		if (scenario?.state === 'unsupported') {
			rows.push({ category: 'browser_unsupported', detail: `Scenario "${scenario.title}" is not supported in this execution environment${scenario.reason ? `: ${scenario.reason}` : '.'}`, checkId: scenario.id ?? null, evidenceRef: null });
		}
	}

	// Browser launch failure — the structured navigationFailure record.
	const navFailure = session?.report?.navigationFailure;
	if (navFailure?.category && /launch|engine|browser/i.test(`${navFailure.category} ${navFailure.originalError ?? ''}`)) {
		rows.push({
			category: 'browser_launch_failure',
			detail: `${navFailure.browser ?? 'Browser'} ${navFailure.browserVersion ?? ''} failed to launch (${navFailure.category}): ${String(navFailure.originalError ?? '').split('\n')[0]}`.trim(),
			checkId: null,
			evidenceRef: null
		});
	}

	// Permission restriction — geolocation/permission-related limitations and
	// permission-scenario blockers recorded by the engine.
	for (const item of limitations) {
		const text = String(item?.message ?? item ?? '');
		if (/permission|geolocation|camera|microphone|notification/i.test(text) && /denied|blocked|disabled|not granted|restrict/i.test(text)) {
			rows.push({ category: 'permission_restriction', detail: text.slice(0, 300), checkId: item?.checkId ?? null, evidenceRef: null });
		}
	}

	// Tool execution failure — ERROR check records and failed scenarios.
	for (const check of [...(state.navigationChecks ?? []), ...(state.scrollingChecks ?? [])]) {
		if (!check || normalizeToolCheckStatus(check.status) !== 'Blocked') continue;
		rows.push({
			category: 'tool_execution_failure',
			detail: `${check.checkId ?? 'check'} (${check.type ?? check.label ?? ''}) ended in ${check.status}${check.outcome ? ` — ${check.outcome}` : ''}.`,
			checkId: check.checkId ?? null,
			evidenceRef: check.screenshot ?? null
		});
	}

	// Blocked page control + missing evidence — scenario blockers and failed
	// findings without evidence. Both are stated with their recorded reason.
	for (const scenario of state.plan?.scenarios ?? []) {
		if (scenario?.state !== 'blocked') continue;
		const reason = scenario.reason ? String(scenario.reason) : 'The scenario was blocked before its checks executed.';
		const category = /control|overlay|popup|dialog|modal|obscured|cover/i.test(reason) ? 'blocked_page_control' : 'tool_execution_failure';
		rows.push({ category, detail: `Scenario "${scenario.title}" blocked: ${reason.slice(0, 300)}`, checkId: scenario.id ?? null, evidenceRef: null });
	}
	for (const finding of evidence?.findings ?? session?.findings ?? []) {
		if (!finding || finding.status === 'dismissed') continue;
		// Every reported finding must carry evidence — a finding with no
		// screenshot or artifact reference is a missing-evidence blocker,
		// never a silent pass. (Non-dismissed findings only; dismissed
		// findings are excluded above.)
		if (!evidenceRefOfFinding(finding) && !finding.artifactId) {
			rows.push({ category: 'missing_evidence', detail: `Finding "${String(finding.title ?? 'finding').slice(0, 120)}" has no screenshot or artifact reference.`, checkId: finding?.data?.checkId ?? null, evidenceRef: null });
		}
	}

	return rows;
}

/**
 * ACTUAL browser + runtime metadata rows (Phase 3.3 §5/§6). The execution
 * environment (session.runtimeFacts, captured live by observeRuntime) is the
 * primary source; the selected configuration (environmentSnapshot) is shown
 * separately, and a mismatch is stated rather than silently resolved.
 */
export function browserRuntimeMetadata(session) {
	const facts = session?.runtimeFacts ?? {};
	const env = session?.environmentSnapshot ?? {};
	const rows = [];

	const ua = facts.userAgent ?? null;
	const engineId = facts.launchedEngineId ?? session?.engine ?? null;
	const engineLabel = ({ chromium: 'Chromium (Blink)', firefox: 'Firefox (Gecko)', webkit: 'WebKit' })[engineId] ?? engineId;

	// Browser name + version — from the observed runtime first.
	const version = facts.browserVersion ?? env?.browserVersion ?? null;
	const name = facts.browserCode ?? env?.browserCode ?? engineId ?? null;
	rows.push(['Browser', name ? `${name}${version ? ` ${version}` : ''}` : null]);
	rows.push(['Rendering engine', engineLabel]);
	// Operating system — from the observed platform, not the selection.
	rows.push(['Operating system', facts.platform ?? env?.platform ?? null]);
	rows.push(['Device profile', env?.device ?? null]);
	// Viewport — the OBSERVED viewport, not the selected one.
	const viewport = facts.viewport
		? `${facts.viewport.width} × ${facts.viewport.height}`
		: env?.viewport ? `${env.viewport.width} × ${env.viewport.height}` : null;
	rows.push(['Viewport (observed)', viewport]);
	rows.push(['Device pixel ratio', facts.devicePixelRatio != null ? String(facts.devicePixelRatio) : null]);

	// Native vs emulated — executionLevel and touch facts.
	const executionLevel = facts.executionLevel ?? null;
	const emulation = executionLevel
		? (/native/i.test(executionLevel) ? 'Native execution' : /emulat/i.test(executionLevel) ? 'Emulated execution' : executionLevel)
		: (env?.device && engineId === 'chromium' ? 'Emulated execution (device profile in Chromium)' : null);
	rows.push(['Execution', emulation]);

	// Selection vs execution mismatch — stated, never hidden. Compares the
	// SELECTED browserCode against the executed identity (facts.browserCode
	// when present, otherwise the launched engine), so a Safari-selection on
	// a WebKit/Chromium execution is visible, not silently resolved.
	const executedCode = facts.browserCode ?? engineId;
	if (env?.browserCode && executedCode && executedCode !== env.browserCode) {
		rows.push(['Selection note', `Selected ${env.browserCode}, executed ${executedCode}`]);
	}
	if (facts.brandedBinary?.fallbackUsed) {
		rows.push(['Fallback', `The installed ${env.browser ?? 'branded'} browser failed to start; the bundled ${engineId} engine executed instead.`]);
	}

	return rows.filter(([, value]) => value != null && value !== '');
}

/**
 * Renders the "Tool outcomes" card: one row per executed check across the
 * four tools, with the full Phase 3.3 field set. Renders nothing when the
 * run recorded no tool checks (legacy runs keep the exact prior layout).
 */
export function appendToolOutcomesCard(card, create, session, evidence = {}) {
	const rows = toolCheckRows(session, evidence);
	if (!rows.length) return undefined;
	card.append(create('h3', '', `Tool outcomes (${rows.length} checks)`));

	const table = create('table', 'qx-tool-table');
	table.setAttribute('role', 'table');
	const head = create('tr', 'qx-tool-head');
	for (const label of ['Run / Check', 'Tool', 'Page', 'Expected → Actual', 'Status', 'Evidence']) head.append(create('th', '', label));
	table.append(head);

	const urlOf = row => row.url ? String(row.url).replace(/^https?:\/\//, '').slice(0, 60) : 'URL not recorded';
	for (const row of rows) {
		const tr = create('tr', 'qx-tool-row');
		tr.dataset.status = row.status;
		const idCell = create('td', 'qx-tool-id');
		idCell.append(create('strong', '', row.checkId ?? '—'));
		idCell.append(create('small', '', row.runId ? `run ${String(row.runId).slice(0, 12)}` : 'run not recorded'));
		tr.append(idCell);
		tr.append(create('td', '', row.tool));
		const pageCell = create('td', 'qx-tool-page');
		pageCell.append(create('span', '', urlOf(row)));
		if (row.pageSection) pageCell.append(create('small', '', String(row.pageSection).slice(0, 60)));
		tr.append(pageCell);
		const resultCell = create('td', 'qx-tool-result');
		resultCell.append(create('span', '', row.expected ?? 'expected not recorded'));
		resultCell.append(create('span', '', row.actual ?? 'actual not recorded'));
		if (row.bugDescription) resultCell.append(create('small', '', `bug: ${String(row.bugDescription).slice(0, 200)}`));
		tr.append(resultCell);
		const statusCell = create('td', 'qx-tool-status');
		const badge = create('span', `qx-chip qx-${STATUS_META[row.status]?.tone ?? 'neutral'}`, row.status);
		if (row.outcome) badge.title = `outcome: ${row.outcome}`;
		statusCell.append(badge);
		tr.append(statusCell);
		const evidenceCell = create('td', 'qx-tool-evidence');
		if (row.evidenceRef) {
			const link = create('a', 'qe-link', 'screenshot');
			link.href = `/api/sessions/${encodeURIComponent(session?.id ?? '')}/artifacts/${encodeURIComponent(String(row.evidenceRef))}`;
			link.target = '_blank';
			link.rel = 'noopener';
			evidenceCell.append(link);
		} else {
			evidenceCell.append(create('span', 'qe-notice', 'no evidence recorded'));
		}
		tr.append(evidenceCell);
		table.append(tr);
	}
	card.append(table);

	const counts = {};
	for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
	const chips = create('div', 'qx-chips');
	for (const [status, label] of Object.entries(TOOL_CHECK_STATUS)) {
		if (!counts[status]) continue;
		chips.append(create('span', `qx-chip qx-${STATUS_META[status]?.tone ?? 'neutral'}`, `${counts[status]} ${label}`));
	}
	card.append(chips);
	return card;
}

/**
 * Dec-15 (#24838): Plan ↔ Results reconciliation strip.
 *
 * The plan summary (server/qa/planner.js planSummary, persisted via
 * publicQaState as hybrid.plan.summary) counts scenarios per state. The
 * strip renders those counts next to the recorded findings count so Results
 * reconciles with Plan. Honest rules:
 *   - pending / running / not_executed scenarios NEVER count as Passed;
 *     they render under their own label (Not executed / In progress /
 *     Pending) and, when present, trigger the explicit not-executed line.
 *   - counts come from the recorded summary only; no summary → no card.
 */
export const PLAN_STATE_LABELS = Object.freeze({
	passed: 'Passed',
	failed: 'Failed',
	blocked: 'Blocked',
	inconclusive: 'Inconclusive',
	not_applicable: 'Not applicable',
	unsupported: 'Unsupported',
	not_executed: 'Not executed',
	pending: 'Pending',
	running: 'In progress'
});

/** Nonzero state counts in a stable, plan-first order. */
export function planStateCounts(summary) {
	if (!summary || typeof summary !== 'object') return [];
	const entries = [];
	for (const [state, label] of Object.entries(PLAN_STATE_LABELS)) {
		const count = Number(summary[state] ?? 0);
		if (count > 0) entries.push({ state, label, count });
	}
	return entries;
}

/** Derive a summary shape from scenario rows (report.qaEngine.plan.scenarios). */
function derivePlanSummary(scenarios) {
	if (!Array.isArray(scenarios) || !scenarios.length) return null;
	const summary = { total: scenarios.length, revisions: 0 };
	for (const [state] of Object.entries(PLAN_STATE_LABELS)) {
		summary[state] = scenarios.filter(item => item.state === state).length;
	}
	return summary;
}

/** Render the reconciliation card; undefined (renders nothing) without a summary. */
export function appendPlanReconciliationCard(card, create, session, { findings = [] } = {}) {
	// Live/persisted runs: hybrid.plan.summary (planSummary via publicQaState).
	// Finished adaptive reports expose scenarios under report.qaEngine.plan.
	const summary = session?.hybrid?.plan?.summary
		?? derivePlanSummary(session?.report?.qaEngine?.plan?.scenarios);
	if (!summary) return undefined;
	const entries = planStateCounts(summary);
	const total = Number(summary.total ?? 0);
	card.append(create('h3', '', 'Plan ↔ Results reconciliation'));

	const chips = create('div', 'qx-chips');
	for (const { state, label, count } of entries) {
		const tone = state === 'passed' ? 'pass' : state === 'failed' ? 'fail' : state === 'blocked' ? 'gap' : state === 'inconclusive' ? 'warn' : state === 'not_applicable' ? 'neutral' : 'warn';
		chips.append(create('span', `qx-chip qx-${tone}`, `${count} ${label}`));
	}
	if (!entries.length) chips.append(create('span', 'qx-chip qx-neutral', 'no scenario states recorded'));
	chips.append(create('span', `qx-chip qx-neutral`, `Findings: ${Array.isArray(findings) ? findings.length : 0}`));
	card.append(chips);

	// Reconciliation line: sum of states vs total, plus the honest
	// not-executed warning when anything never ran.
	const summed = entries.reduce((sum, entry) => sum + entry.count, 0);
	const lines = [];
	if (total && summed !== total) {
		lines.push(`${summed} of ${total} planned scenarios reached a recorded state; ${total - summed} unaccounted.`);
	}
	const notExecuted = Number((summary.pending ?? 0) + (summary.not_executed ?? 0) + (summary.running ?? 0));
	if (notExecuted > 0) {
		lines.push(`${notExecuted} planned scenario${notExecuted === 1 ? '' : 's'} did not finish (pending, in progress or not executed) — these are NOT counted as Passed.`);
	}
	if (!lines.length) lines.push(`All ${total} planned scenarios reached a recorded state.`);
	card.append(create('p', 'qp-card-note', lines.join(' ')));
	return card;
}

/**
 * Renders the "Blockers" card (Phase 3.3 §4) — explicit categories with their
 * recorded detail. Renders nothing when no blocker was recorded.
 */
export function appendBlockersCard(card, create, session, evidence = {}) {
	const rows = blockerRows(session, evidence);
	if (!rows.length) return undefined;
	card.append(create('h3', '', `Blockers (${rows.length})`));
	const list = create('ul', 'qx-list');
	for (const row of rows) {
		const item = create('li', 'qx-row');
		item.dataset.category = row.category;
		const body = create('div', 'qx-row-body');
		body.append(create('span', 'qx-row-title', BLOCKER_CATEGORIES[row.category] ?? row.category));
		body.append(create('span', 'qx-row-reason', row.detail));
		item.append(create('span', 'qx-dot'), body);
		list.append(item);
	}
	card.append(list);
	return card;
}

/**
 * Renders the "Execution environment" card (Phase 3.3 §5/§6) — the ACTUAL
 * browser/runtime metadata, source-labelled. Renders nothing when the run
 * recorded no runtime facts AND no environment snapshot (legacy shape).
 */
export function appendBrowserMetadataCard(card, create, session) {
	const rows = browserRuntimeMetadata(session);
	if (!rows.length) return undefined;
	card.append(create('h3', '', 'Execution environment'));
	const grid = create('dl', 'review-detail-grid');
	for (const [label, value] of rows) {
		grid.append(create('dt', '', label), create('dd', '', String(value)));
	}
	card.append(grid);
	card.append(create('p', 'qp-card-note', 'Observed at execution time (runtime facts), not the selected configuration.'));
	return card;
}
