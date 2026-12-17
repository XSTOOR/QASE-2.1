/**
 * Cross-run DOM module comparison card (Phase 13.5).
 *
 * Renders the GET /api/sessions/:id/dom-analytics/compare payload:
 *  - comparable: true → previous vs current run header + per-module table
 *    (status transition, check deltas, finding deltas — every number from
 *    the API body, never recomputed here);
 *  - comparable: false → the honest reason text from the API.
 *
 * All text goes through textContent (XSS-safe). No card when the payload
 * has neither comparison data nor a reason (e.g. request failed).
 */

const TRANSITION_LABELS = {
	new: 'new this run',
	gone: 'not in this run',
	unchanged: 'same status',
	changed: 'status changed'
};

function deltaText(value) {
	if (value === null || value === undefined) return '—';
	const numeric = Number(value);
	if (!Number.isFinite(numeric)) return '—';
	return numeric > 0 ? `+${numeric}` : String(numeric);
}

export function appendDomCompareCard(card, create, data) {
	if (!data || typeof data !== 'object') return;
	if (data.comparable !== true) {
		if (typeof data.reason === 'string' && data.reason !== '') {
			const head = create('div', 'qe-section-head');
			head.append(create('h3', null, 'DOM module comparison'));
			const note = create('p', 'qe-note', data.reason);
			card.append(head, note);
		}
		return;
	}
	const head = create('div', 'qe-section-head');
	head.append(create('h3', null, 'DOM module comparison'));
	const sub = create('p', 'qe-note');
	const previous = data.previousRun ?? {};
	const current = data.currentRun ?? {};
	sub.textContent = `Comparing run ${String(previous.id ?? '')} (earlier) with run ${String(current.id ?? '')} — same target.`;
	card.append(head, sub);

	const table = create('table', 'qe-table');
	const thead = create('thead');
	const headRow = create('tr');
	for (const label of ['Module', 'Status', 'Checks Δ', 'Findings Δ']) {
		const th = create('th', null, label);
		th.scope = 'col';
		headRow.append(th);
	}
	thead.append(headRow);
	const tbody = create('tbody');
	for (const module of (Array.isArray(data.modules) ? data.modules : [])) {
		const row = create('tr');
		const tdModule = create('td', null, String(module.moduleId ?? ''));
		const status = `${String(module.statusBefore ?? '')} → ${String(module.statusAfter ?? '')}`;
		const tdStatus = create('td', null, status);
		const tdChecks = create('td', null, `pass ${deltaText(module.checks?.passed)} · fail ${deltaText(module.checks?.failed)}`);
		const tdFindings = create('td', null, deltaText(module.findings));
		row.append(tdModule, tdStatus, tdChecks, tdFindings);
		tbody.append(row);
		if (typeof module.reasonAfter === 'string' && module.reasonAfter !== '' && module.transition !== 'unchanged') {
			const reasonRow = create('tr');
			const reasonCell = create('td', 'qe-note', `Reason: ${module.reasonAfter}`);
			reasonCell.colSpan = 4;
			reasonRow.append(reasonCell);
			tbody.append(reasonRow);
		}
	}
	table.append(thead, tbody);
	card.append(table);
}
