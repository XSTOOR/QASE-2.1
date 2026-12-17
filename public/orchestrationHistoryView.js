/**
 * DOM Orchestration Executions — the Prompt A §15 execution-history view
 * (O6 #23626).
 *
 * Read-only table of the central orchestrator's REAL persisted executions,
 * fed exclusively by GET /api/dom-orchestration/history (projected from
 * session.domIntelligence — only the orchestrator stamps it, so unstamped
 * runs never appear). Per-row action: Details → fetches the consolidated
 * report (GET /api/dom-orchestration/executions/:executionId) into a
 * right-side drawer with the ACTUAL per-module table (durations, findings,
 * errors, checks, skip reasons), findings summary, warnings, evidence ids
 * and dependency notes.
 *
 * HONESTY CONTRACT
 * - Only rows returned by the API render. Empty history shows the API's
 *   own reason line, never an invented execution.
 * - Module rows show status + ACTUAL numbers; a module without measurable
 *   counts shows status + reason, never a percentage or invented count.
 * - A duration that is null renders "—" (not reached / not measured).
 * - Every rendered string goes through textContent; no HTML injection.
 *
 * This view is a SIBLING of the DOM Phases view (which manages the 14
 * implementation phases); this one monitors the runtime orchestration
 * executions that happen inside QA runs. It launches from the DOM Phases
 * screen's sidebar area so the existing navigation layout is preserved.
 */

const STATUS_TONES = Object.freeze({
	'Completed': 'pass',
	'Completed with Warnings': 'gap',
	'Failed': 'fail',
	'Cancelled': 'gap',
	'Partially Completed': 'gap',
	'Skipped': 'neutral',
	'Running': 'active',
	'Unknown': 'neutral'
});

function fmtDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return '—';
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${(ms / 1000).toFixed(1)} s`;
}

function fmtDate(value) {
	if (!value) return '—';
	const d = new Date(value);
	return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function fmtList(items, cap = 12) {
	const shown = items.slice(0, cap);
	const rest = items.length - shown.length;
	return shown.join(', ') + (rest > 0 ? ` (+${rest} more)` : '');
}

export function createOrchestrationHistoryView({ elements, api, toast, fail, documentRef = globalThis.document }) {
	const doc = documentRef;
	let executions = [];
	let busy = false;
	let openDetail = null;

	function chip(label, tone) {
		const node = doc.createElement('span');
		node.className = `status-chip chip-tone-${tone}`;
		node.textContent = label;
		return node;
	}

	function textCell(value, className = '') {
		const cell = doc.createElement('td');
		if (className) cell.className = className;
		cell.textContent = value;
		return cell;
	}

	/** A row per execution: id, run link, target, status, duration, modules, findings. */
	function renderRows() {
		const tbody = elements.tbody;
		tbody.textContent = '';
		for (const execution of executions) {
			const row = doc.createElement('tr');
			row.dataset.executionId = execution.executionId ?? '';

			row.append(textCell(execution.executionId ?? '—', 'oeh-col-id'));
			row.append(textCell(fmtDate(execution.startedAt), 'oeh-col-started'));
			const target = textCell(execution.targetUrl ?? '—', 'oeh-col-target');
			target.title = execution.targetUrl ?? '';
			row.append(target);

			const statusCell = doc.createElement('td');
			statusCell.className = 'oeh-col-status';
			statusCell.append(chip(execution.status ?? 'Unknown', STATUS_TONES[execution.status] ?? 'neutral'));
			row.append(statusCell);

			const counts = execution.moduleCounts ?? {};
			row.append(textCell(`${counts.completed ?? 0}/${counts.total ?? 0}`, 'oeh-col-modules'));
			row.append(textCell(String(execution.findings ?? 0), 'oeh-col-findings'));
			row.append(textCell(fmtDuration(execution.totalDurationMs), 'oeh-col-duration'));

			const actions = doc.createElement('td');
			actions.className = 'oeh-col-actions';
			const detailBtn = doc.createElement('button');
			detailBtn.type = 'button';
			detailBtn.className = 'btn btn-ghost btn-sm';
			detailBtn.textContent = 'Details';
			detailBtn.onclick = () => { void loadDetail(execution); };
			actions.append(detailBtn);
			row.append(actions);
			tbody.append(row);
		}
	}

	function renderSummary() {
		if (!elements.summary) return;
		const total = executions.length;
		if (!total) {
			elements.summary.textContent = 'No orchestration executions recorded yet.';
			return;
		}
		const completed = executions.filter(e => e.status === 'Completed').length;
		const failed = executions.filter(e => e.status === 'Failed').length;
		elements.summary.textContent = `${total} execution${total === 1 ? '' : 's'} · ${completed} completed · ${failed} failed · newest first`;
	}

	function render() {
		renderSummary();
		renderRows();
		if (elements.empty) elements.empty.hidden = executions.length > 0;
		if (elements.table) elements.table.hidden = executions.length === 0;
	}

	async function load() {
		if (busy) return;
		busy = true;
		if (elements.notice) elements.notice.textContent = 'Loading orchestration executions…';
		try {
			const payload = await api('/dom-orchestration/history');
			executions = payload.executions ?? [];
			if (elements.notice) {
				elements.notice.textContent = payload.reason
					? payload.reason
					: `${executions.length} execution${executions.length === 1 ? '' : 's'} loaded.`;
			}
			render();
		} catch (error) {
			if (elements.notice) elements.notice.textContent = '';
			fail(error);
		} finally {
			busy = false;
		}
	}

	/** Drawer: the consolidated report for one execution (ACTUAL data only). */
	async function loadDetail(execution) {
		if (!elements.drawer || !elements.drawerBody) return;
		elements.drawer.hidden = false;
		elements.drawerBody.textContent = 'Loading consolidated report…';
		try {
			const report = await api(`/dom-orchestration/executions/${encodeURIComponent(execution.executionId ?? '')}`);
			openDetail = execution;
			renderDetail(report);
		} catch (error) {
			elements.drawerBody.textContent = 'Could not load the report for this execution.';
			fail(error);
		}
	}

	function closeDetail() {
		if (elements.drawer) elements.drawer.hidden = true;
		if (elements.drawerBody) elements.drawerBody.textContent = '';
		openDetail = null;
	}

	function heading(parent, text, level = 'h3') {
		parent.append(Object.assign(doc.createElement(level), { textContent: text }));
	}

	function para(parent, text, className = '') {
		const p = doc.createElement('p');
		if (className) p.className = className;
		p.textContent = text;
		parent.append(p);
	}

	function renderDetail(report) {
		const body = elements.drawerBody;
		body.textContent = '';

		heading(body, `Execution ${report.executionId ?? '—'}`, 'h3');
		para(body, `Run ${report.runId ?? '—'} · ${report.targetUrl ?? '—'}`, 'oeh-detail-sub');
		para(body, `Status: ${report.overallStatus ?? 'Unknown'} · ${fmtDate(report.startedAt)} → ${fmtDate(report.completedAt)} · total ${fmtDuration(report.totalDurationMs)}`);

		// Findings summary.
		const findings = report.findings ?? {};
		heading(body, 'Findings');
		para(body, `${findings.total ?? 0} finding${(findings.total ?? 0) === 1 ? '' : 's'}` +
			` · ${(findings.occurrences ?? findings.total ?? 0)} occurrence(s)` +
			` · ${findings.duplicatesMerged ?? 0} duplicate(s) merged`);
		const sev = findings.bySeverity ?? {};
		const sevParts = Object.entries(sev).map(([k, v]) => `${k}: ${v}`);
		if (sevParts.length) para(body, `By severity — ${sevParts.join(' · ')}`, 'oeh-detail-sub');

		// Per-module ACTUAL results.
		heading(body, `Modules (${report.modules?.length ?? 0})`);
		const table = doc.createElement('table');
		table.className = 'oeh-module-table';
		const thead = doc.createElement('thead');
		const headRow = doc.createElement('tr');
		for (const label of ['Module', 'Status', 'Duration', 'Findings', 'Checks', 'Reason']) {
			headRow.append(Object.assign(doc.createElement('th'), { textContent: label }));
		}
		thead.append(headRow);
		table.append(thead);
		const tbody = doc.createElement('tbody');
		for (const module of report.modules ?? []) {
			const row = doc.createElement('tr');
			row.append(textCell(module.moduleName ?? module.moduleId ?? '—'));
			const statusCell = doc.createElement('td');
			statusCell.append(chip(module.status ?? 'Unknown', STATUS_TONES[module.status] ?? 'neutral'));
			row.append(statusCell);
			row.append(textCell(fmtDuration(module.durationMs)));
			row.append(textCell(module.findings == null ? '—' : String(module.findings)));
			const checks = module.checks;
			row.append(textCell(checks && checks.total != null ? `${checks.passed ?? 0}/${checks.total}` : '—'));
			const reason = textCell(module.reason ?? '', 'oeh-module-reason');
			row.append(reason);
			tbody.append(row);
		}
		table.append(tbody);
		body.append(table);

		// Warnings + dependency notes.
		if (report.warnings?.length) {
			heading(body, 'Warnings');
			for (const warning of (report.warnings).slice(0, 10)) para(body, `• ${warning}`, 'oeh-detail-warn');
		}
		const depNotes = report.dependencyNotes ?? [];
		if (depNotes.length) {
			heading(body, 'Dependency / skip notes');
			for (const note of depNotes) para(body, `${note.moduleId}: ${note.reason}`, 'oeh-detail-sub');
		}

		// Evidence ids.
		heading(body, 'Evidence');
		para(body, report.evidenceIds?.length ? fmtList(report.evidenceIds) : 'No evidence artifacts recorded for this execution.');
	}

	function bind() {
		elements.refresh?.addEventListener('click', () => { void load(); });
		elements.drawerClose?.addEventListener('click', closeDetail);
		// Escape closes the drawer, mirroring the DOM Phases view.
		doc.addEventListener('keydown', (event) => {
			if (event.key === 'Escape' && openDetail) closeDetail();
		});
	}

	return { load, bind };
}
