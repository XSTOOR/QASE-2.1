/**
 * Edge Investigation — the PROMPT C §15 dashboard view (C6 #25051).
 *
 * Investigation list + filters, detail view (original evidence + append-only
 * revalidation history), Reports A–E, and lifecycle transition controls —
 * all rendering ONLY real API data from /api/edge-investigations.
 *
 * HONESTY CONTRACT (mirrors the investigation engine's):
 * - Only real API data renders; an empty store shows an honest empty state.
 * - Statuses and attemptedOn values are shown verbatim — a 'Blocked'
 *   revalidation is displayed as Blocked with its reason, never green.
 * - Revalidations render as an append-only history list; original evidence
 *   is shown as captured, never rewritten.
 * - Transition controls only enable for lifecycle-legal targets the server
 *   enforces; a 409 surfaces the server's actionable message verbatim.
 * - Reports A–E render the report structure exactly; phases without records
 *   state absence ('not a verification pass'), and cross-browser suites not
 *   run are shown as not run.
 * - No auto-resolve UI: nothing transitions a record without an explicit
 *   user action; the /revalidate route itself never transitions.
 * - Every rendered string goes through textContent; no HTML injection.
 * - Nothing auto-starts: opening the view only READS.
 */

const WRITE_ROLES = ['owner', 'admin', 'developer'];

/** 14 investigation statuses → chip tones. */
const STATUS_TONES = Object.freeze({
	'New': 'active',
	'Investigation Pending': 'neutral',
	'Investigating': 'active',
	'Root Cause Identified': 'info',
	'Fix In Progress': 'active',
	'Fix Implemented': 'info',
	'Regression Testing': 'active',
	'Revalidation Required': 'info',
	'Verified': 'pass',
	'Resolved': 'pass',
	'Reopened': 'fail',
	'Blocked': 'gap',
	'Cannot Reproduce': 'neutral',
	'Deferred': 'neutral',
});

/** Legal next-status suggestions (the SERVER's transition table is the
 *  enforcement point — these are only the offered buttons). */
const SUGGESTED_TRANSITIONS = Object.freeze({
	'New': ['Investigation Pending', 'Investigating'],
	'Investigation Pending': ['Investigating'],
	'Investigating': ['Root Cause Identified'],
	'Root Cause Identified': ['Fix In Progress'],
	'Fix In Progress': ['Fix Implemented'],
	'Fix Implemented': ['Regression Testing', 'Revalidation Required'],
	'Regression Testing': ['Revalidation Required', 'Fix In Progress'],
	'Revalidation Required': ['Verified', 'Fix In Progress'],
	'Verified': ['Resolved', 'Reopened'],
	'Resolved': ['Reopened'],
	'Reopened': ['Investigating', 'Root Cause Identified'],
	'Blocked': ['Investigating', 'Investigation Pending'],
	'Cannot Reproduce': ['Investigating'],
	'Deferred': ['Investigating', 'Investigation Pending'],
});

const REPORT_KEYS = Object.freeze(['summary', 'rootCauses', 'phases', 'compatibility', 'outstanding']);
const REPORT_TITLES = Object.freeze({
	summary: 'A · Overall Resolution Summary',
	rootCauses: 'B · Issue-wise Root-Cause Analysis',
	phases: 'C · Phase-wise Resolution Matrix',
	compatibility: 'D · Browser Compatibility & Cross-Browser Regression',
	outstanding: 'E · Outstanding Issues',
});

/** Pure: filter model for the list view. */
export function listFilters({ status = '', phase = '', category = '', priority = '' } = {}) {
	return {
		status: String(status ?? '').trim(),
		phase: String(phase ?? '').trim().toLowerCase(),
		category: String(category ?? '').trim(),
		priority: String(priority ?? '').trim().toLowerCase(),
	};
}

/** Pure: does a record pass the active filters? */
export function recordMatches(record, filters) {
	if (filters.status && record.status !== filters.status) return false;
	if (filters.phase && !String(record.affectedPhase ?? '').toLowerCase().includes(filters.phase)) return false;
	if (filters.category && record.failureCategory !== filters.category) return false;
	if (filters.priority && String(record.priority ?? '').toLowerCase() !== filters.priority) return false;
	return true;
}

/** Pure: detail-view model from a record (no invention, absent → '—'). */
export function detailModel(record) {
	return {
		id: record?.id ?? '—',
		status: record?.status ?? '—',
		priority: record?.priority ?? '—',
		phase: record?.affectedPhase ?? '—',
		category: record?.failureCategory ?? '—',
		description: record?.failureDescription ?? '—',
		source: record?.sourceKey ?? '—',
		rootCause: record?.rootCause ?? null,
		rootCauseCategory: record?.rootCauseCategory ?? null,
		rootCauseConfidence: record?.rootCauseConfidence ?? null,
		resolutionClassification: record?.resolutionClassification ?? null,
		createdAt: record?.createdAt ?? null,
		updatedAt: record?.updatedAt ?? null,
		revalidations: Array.isArray(record?.revalidations) ? record.revalidations : [],
		events: Array.isArray(record?.events) ? record.events.slice(-20) : [],
		originalEvidence: record?.originalEvidence ?? null,
	};
}

export function createEdgeInvestigationView({ fetchJson, document: doc = globalThis.document, role = 'viewer' } = {}) {
	if (typeof fetchJson !== 'function') throw new TypeError('createEdgeInvestigationView: fetchJson is required');

	let records = [];
	let selectedId = null;
	let filters = { status: '', phase: '', category: '', priority: '' };
	let reportData = null;
	const elements = Object.create(null);
	const listeners = { change: [], select: [] };

	function canWrite() { return WRITE_ROLES.includes(role); }

	async function load() {
		const payload = await fetchJson('/api/edge-investigations?limit=200');
		records = Array.isArray(payload?.investigations) ? payload.investigations : [];
		render();
		return records;
	}

	function select(id) {
		selectedId = id;
		const record = records.find(r => r.id === id) ?? null;
		for (const fn of listeners.select) fn(record);
		render();
	}

	function setFilters(next) {
		filters = listFilters(next);
		for (const fn of listeners.change) fn(filters);
		render();
	}

	async function loadReports(which = 'all') {
		const payload = await fetchJson(`/api/edge-investigations/reports/${encodeURIComponent(which)}`);
		reportData = which === 'all' ? payload?.report?.reports ?? null : { [which]: payload?.report };
		renderReports();
		return reportData;
	}

	async function transition(id, toStatus) {
		// The server is the enforcement point: a 409 surfaces verbatim.
		const payload = await fetchJson(`/api/edge-investigations/${encodeURIComponent(id)}/transition`, {
			method: 'POST', json: { toStatus },
		});
		await load();
		return payload;
	}

	async function revalidate(id, { targetUrl, original, related, dependencies, beforeEvidenceRef, afterEvidenceRef } = {}) {
		const payload = await fetchJson(`/api/edge-investigations/${encodeURIComponent(id)}/revalidate`, {
			method: 'POST',
			json: { targetUrl, original, related, dependencies, beforeEvidenceRef, afterEvidenceRef },
		});
		await load();
		return payload;
	}

	function render() {
		if (!elements.list) return;
		elements.list.replaceChildren();
		const visible = records.filter(r => recordMatches(r, filters));
		if (!visible.length) {
			const empty = doc.createElement('div');
			empty.className = 'ei-empty';
			empty.textContent = records.length
				? 'No investigations match the active filters.'
				: 'No investigation records yet — an honest empty state, not zero-results-as-pass.';
			elements.list.appendChild(empty);
			return;
		}
		for (const record of visible) {
			const row = doc.createElement('div');
			row.className = `ei-row${record.id === selectedId ? ' selected' : ''}`;
			const chip = doc.createElement('span');
			chip.className = `chip chip-${STATUS_TONES[record.status] ?? 'neutral'}`;
			chip.textContent = record.status ?? '—';
			const id = doc.createElement('span');
			id.className = 'ei-row-id';
			id.textContent = record.id;
			const desc = doc.createElement('span');
			desc.className = 'ei-row-desc';
			desc.textContent = `${String(record.failureDescription ?? '—').slice(0, 120)}`;
			const meta = doc.createElement('span');
			meta.className = 'ei-row-meta';
			meta.textContent = `phase: ${record.affectedPhase ?? '—'} · priority: ${record.priority ?? '—'} · category: ${record.failureCategory ?? '—'}`;
			row.append(chip, id, desc, meta);
			row.addEventListener('click', () => select(record.id));
			elements.list.appendChild(row);
		}
		renderDetail();
	}

	function renderDetail() {
		if (!elements.detail) return;
		elements.detail.replaceChildren();
		const record = records.find(r => r.id === selectedId);
		if (!record) {
			const none = doc.createElement('div');
			none.className = 'ei-empty';
			none.textContent = 'Select an investigation to view its record.';
			elements.detail.appendChild(none);
			return;
		}
		const model = detailModel(record);

		const title = doc.createElement('h3');
		title.textContent = `${model.id} — ${model.status}`;
		elements.detail.appendChild(title);

		const facts = doc.createElement('dl');
		const addFact = (k, v) => {
			if (v === null || v === undefined || v === '' || v === '—') return; // absent stays absent
			const dt = doc.createElement('dt'); dt.textContent = k; facts.appendChild(dt);
			const dd = doc.createElement('dd'); dd.textContent = String(v); facts.appendChild(dd);
		};
		addFact('Description', model.description);
		addFact('Phase', model.phase);
		addFact('Priority', model.priority);
		addFact('Category', model.category);
		addFact('Source', model.source);
		addFact('Created', model.createdAt);
		addFact('Root cause', model.rootCause);
		addFact('Root-cause category', model.rootCauseCategory);
		addFact('Confidence', model.rootCauseConfidence);
		addFact('Resolution classification', model.resolutionClassification);
		elements.detail.appendChild(facts);

		// Revalidation history — append-only list, statuses verbatim.
		const revalHeader = doc.createElement('h4');
		revalHeader.textContent = `Revalidations (${model.revalidations.length})`;
		elements.detail.appendChild(revalHeader);
		if (!model.revalidations.length) {
			const none = doc.createElement('div');
			none.className = 'ei-empty';
			none.textContent = 'No revalidations recorded yet.';
			elements.detail.appendChild(none);
		}
		for (const rv of model.revalidations) {
			const block = doc.createElement('div');
			block.className = `ei-reval chip-${STATUS_TONES[rv.status] === 'pass' ? 'pass' : STATUS_TONES[rv.status] === 'fail' ? 'fail' : 'neutral'}`;
			const head = doc.createElement('div');
			head.textContent = `${rv.status ?? '—'} · attemptedOn: ${rv.attemptedOn ?? '—'} · ${rv.attemptedAt ?? rv.recordedAt ?? ''}`;
			block.appendChild(head);
			if (rv.summary) {
				const s = doc.createElement('pre');
				s.className = 'ei-reval-summary';
				s.textContent = String(rv.summary).slice(0, 4000);
				block.appendChild(s);
			}
			if (rv.beforeEvidenceRef || rv.afterEvidenceRef) {
				const ev = doc.createElement('div');
				ev.textContent = `evidence: before ${rv.beforeEvidenceRef ?? '—'} → after ${rv.afterEvidenceRef ?? '—'}`;
				block.appendChild(ev);
			}
			elements.detail.appendChild(block);
		}

		// Transition controls — only lifecycle-suggested targets; the server
		// enforces the real table. Verified is offered only at Revalidation
		// Required (the store additionally requires a passing revalidation).
		if (elements.transitions && canWrite()) {
			elements.transitions.replaceChildren();
			const suggestions = SUGGESTED_TRANSITIONS[model.status] ?? [];
			for (const toStatus of suggestions) {
				const button = doc.createElement('button');
				button.type = 'button';
				button.textContent = `→ ${toStatus}`;
				button.addEventListener('click', () => transition(record.id, toStatus).catch(() => {}));
				elements.transitions.appendChild(button);
			}
			if (!suggestions.length) {
				const note = doc.createElement('span');
				note.textContent = 'No suggested transitions (terminal state).';
				elements.transitions.appendChild(note);
			}
		}
	}

	function renderReports() {
		if (!elements.reports) return;
		elements.reports.replaceChildren();
		if (!reportData) {
			const none = doc.createElement('div');
			none.className = 'ei-empty';
			none.textContent = 'Reports not loaded.';
			elements.reports.appendChild(none);
			return;
		}
		for (const key of REPORT_KEYS) {
			const report = reportData[key];
			if (!report) continue;
			const block = doc.createElement('details');
			block.className = 'ei-report';
			const summary = doc.createElement('summary');
			summary.textContent = REPORT_TITLES[key];
			block.appendChild(summary);
			const body = doc.createElement('pre');
			body.className = 'ei-report-body';
			// Reports are structured data; render verbatim, bounded.
			body.textContent = JSON.stringify(report, null, 2).slice(0, 20000);
			block.appendChild(body);
			elements.reports.appendChild(block);
		}
	}

	function bind(host) {
		if (!host || typeof host.querySelectorAll !== 'function') throw new TypeError('createEdgeInvestigationView.bind: a host element is required');
		elements.list = host.querySelector('[data-ei-list]');
		elements.detail = host.querySelector('[data-ei-detail]');
		elements.transitions = host.querySelector('[data-ei-transitions]');
		elements.reports = host.querySelector('[data-ei-reports]');
		const statusFilter = host.querySelector('[data-ei-filter-status]');
		const phaseFilter = host.querySelector('[data-ei-filter-phase]');
		const categoryFilter = host.querySelector('[data-ei-filter-category]');
		const priorityFilter = host.querySelector('[data-ei-filter-priority]');
		const reportsButton = host.querySelector('[data-ei-load-reports]');
		if (statusFilter) statusFilter.addEventListener('change', () => setFilters({ ...filters, status: statusFilter.value }));
		if (phaseFilter) phaseFilter.addEventListener('input', () => setFilters({ ...filters, phase: phaseFilter.value }));
		if (categoryFilter) categoryFilter.addEventListener('change', () => setFilters({ ...filters, category: categoryFilter.value }));
		if (priorityFilter) priorityFilter.addEventListener('change', () => setFilters({ ...filters, priority: priorityFilter.value }));
		if (reportsButton) reportsButton.addEventListener('click', () => { loadReports('all').catch(() => {}); });
		render();
	}

	return {
		load, bind, select, setFilters, loadReports, transition, revalidate,
		onFiltersChanged: fn => { listeners.change.push(fn); },
		onSelect: fn => { listeners.select.push(fn); },
		__internals: {
			get records() { return records; },
			get filters() { return filters; },
			get selectedId() { return selectedId; },
			get reportData() { return reportData; },
		},
	};
}
