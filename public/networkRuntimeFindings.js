'use strict';
/**
 * PHASE 10N · #24430: Network & Runtime findings panel.
 *
 * A workspace card over the run's REAL classified network-runtime issue
 * records (session.domIntelPhaseReports.networkRuntime[].issues — built by
 * server/networkRuntime/issueClassifier.js, ids `nr-<fingerprint>`).
 *
 * Honest contract (Phase 10 spec, findings panel section):
 *   - No cycles with issues → NO card at all (nothing fabricated)
 *   - Issues list with severity / category / subcategory / status filters
 *   - Status lifecycle Fixed / Open / Ignored / Requires Revalidation,
 *     persisted on the session via PATCH
 *     /api/sessions/:id/network-runtime/issues/:issueId/status
 *     (session.networkRuntimeIssueStatuses, committed through the run
 *     store's queued event log — no new tables, additive session state)
 *   - Screenshot evidence opens full-size via the existing artifact API
 *     when a screenshotRef exists; honest "not captured" note otherwise
 *   - Rerun linkage: rerun cycles (rerunOf) re-validate the original
 *     subcategory; the panel surfaces the rerun line on the issue
 *   - All URLs are already masked upstream (issueClassifier masks every
 *     free-text field; this view never unmasks)
 *
 * Reuses the evidence-workspace conventions (qe-card, create(tag, className,
 * text) factory, qe-filter-select) — no new transport, no new listeners.
 */

import { NETWORK_RUNTIME_ISSUE_STATUSES, NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT, NETWORK_RUNTIME_ISSUE_STATUS_LABELS } from './networkRuntimeIssueStatuses.js';

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const STATUS_TONE = { critical: 'fail', high: 'fail', medium: 'gap', low: 'neutral', info: 'neutral' };

/** Map an issue's category to the subcategory it was detected under. */
export function subcategoryOfIssue(issue, cycles = []) {
	// 1. Direct: the cycle that produced the issue carries the selection.
	const producer = cycles.find(cycle => (cycle.issues ?? []).some(i => i?.id === issue?.id));
	if (producer?.subcategorySelection?.length) return producer.subcategorySelection.join(', ');
	if (producer?.mode) return producer.mode;
	// 2. Fingerprint match on a rerun cycle (revalidation target).
	if (issue?.rerunOf?.subcategory) return issue.rerunOf.subcategory;
	return null;
}

/**
 * Flatten the run's network-runtime issue records across cycles:
 *   - live cycles contribute their issues
 *   - rerun cycles (rerunOf set) contribute their issues marked as
 *     revalidations of the ORIGINAL issue (same fingerprint → the original
 *     gains a revalidatedAt stamp, the rerun's copy is folded, not listed
 *     twice)
 *   - status overrides (session.networkRuntimeIssueStatuses) attach to the
 *     records; default 'open' only when the issue actually exists
 * Returns [] when there are no cycles — the panel renders nothing.
 */
export function collectNetworkRuntimeIssues(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.networkRuntime)
		? session.domIntelPhaseReports.networkRuntime.filter(Boolean)
		: [];
	const statuses = session?.networkRuntimeIssueStatuses ?? {};
	const byId = new Map();
	const reruns = []; // { fingerprint, rerunId, at, status }
	for (const cycle of cycles) {
		const issues = Array.isArray(cycle.issues) ? cycle.issues.filter(Boolean) : [];
		if (cycle.rerunOf) {
			for (const issue of issues) {
				reruns.push({ fingerprint: issue.fingerprint ?? issue.id, rerunId: cycle.rerunId, at: cycle.completedAt ?? cycle.rerunOf.requestedAt, cycleStatus: cycle.status });
			}
			continue; // rerun copies never listed standalone
		}
		for (const issue of issues) {
			const existing = byId.get(issue.id);
			if (existing) {
				existing.occurrences = (existing.occurrences ?? 1) + (issue.occurrences ?? 1);
				existing.lastDetectedAt = issue.detectedAt ?? existing.lastDetectedAt;
				continue;
			}
			byId.set(issue.id, { ...issue, occurrences: issue.occurrences ?? 1 });
		}
	}
	// Attach rerun evidence + statuses.
	const rows = [...byId.values()];
	for (const row of rows) {
		const matches = reruns.filter(r => r.fingerprint === row.fingerprint);
		if (matches.length) {
			const last = matches[matches.length - 1];
			row.revalidatedAt = last.at;
			row.rerunId = last.rerunId;
			row.rerunCycleStatus = last.cycleStatus;
		}
		const status = statuses[row.id];
		row.status = NETWORK_RUNTIME_ISSUE_STATUSES.includes(status) ? status : NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT;
	}
	return rows.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || String(a.id).localeCompare(String(b.id)));
}

/** Filter rows by the panel state — empty filter value = all. */
export function filterNetworkRuntimeIssues(rows, filters = {}) {
	return (rows ?? []).filter(row => {
		if (filters.severity && row.severity !== filters.severity) return false;
		if (filters.category && row.category !== filters.category) return false;
		if (filters.subcategory) {
			const sub = String(row.subcategory ?? '');
			if (!sub.toLowerCase().includes(String(filters.subcategory).toLowerCase())) return false;
		}
		if (filters.status && row.status !== filters.status) return false;
		// #24927: full filter set — status code, method, resource type,
		// browser (substring, case-insensitive), detected date (ISO day).
		// Absent field values never match a set filter (an issue without a
		// status code hides under a "404" filter — honest, not fabricated).
		if (filters.statusCode) {
			if (row.status == null || String(row.status) !== String(filters.statusCode)) return false;
		}
		if (filters.method && String(row.method ?? '').toUpperCase() !== String(filters.method).toUpperCase()) return false;
		if (filters.resourceType && String(row.resourceType ?? '') !== String(filters.resourceType)) return false;
		if (filters.browser) {
			const brand = row.browser?.name ?? '';
			if (!brand.toLowerCase().includes(String(filters.browser).toLowerCase())) return false;
		}
		if (filters.date) {
			const detected = row.detectedAt ? new Date(row.detectedAt) : null;
			if (!detected || Number.isNaN(detected.getTime()) || detected.toISOString().slice(0, 10) !== filters.date) return false;
		}
		if (filters.search) {
			const hay = `${row.title ?? ''} ${row.description ?? ''} ${row.requestUrl ?? ''} ${row.pageUrl ?? ''}`.toLowerCase();
			if (!hay.includes(String(filters.search).toLowerCase())) return false;
		}
		return true;
	});
}

/** #24927: facet choices from the rows only — deduped, sorted, real values. */
export function networkRuntimeFacetChoices(rows) {
	const choices = { statusCode: [], method: [], resourceType: [], browser: [] };
	const collect = (key, value) => {
		if (value == null || value === '') return;
		const text = String(value);
		if (!choices[key].includes(text)) choices[key].push(text);
	};
	for (const row of rows ?? []) {
		collect('statusCode', row.status);
		collect('method', row.method);
		collect('resourceType', row.resourceType);
		collect('browser', row.browser?.name);
	}
	choices.statusCode.sort((a, b) => Number(a) - Number(b));
	choices.method.sort();
	choices.resourceType.sort();
	choices.browser.sort();
	return choices;
}

/**
 * #24927: build the rerun request body for one issue. Mode 'subcategory'
 * when the issue's cycle recorded a single-subcategory selection AND the
 * session has a recorded target URL (the server's normalizer requires a
 * valid absolute targetUrl for subcategory reruns); 'request' for
 * request-shaped issues (GET/HEAD only — payload-bearing methods are
 * rejected by the API). Returns null when the issue cannot be revalidated
 * — the caller then hides the button honestly.
 */
export function buildNetworkRuntimeRerunRequest(issue, session) {
	if (!issue) return null;
	const subcategory = typeof issue.subcategory === 'string' && /^[a-z0-9-]+$/.test(issue.subcategory.trim())
		? issue.subcategory.trim()
		: null;
	if (subcategory) {
		const targetUrl = session?.targetUrl ?? null;
		return targetUrl ? { mode: 'subcategory', subcategory, targetUrl } : null;
	}
	const method = String(issue.method ?? 'GET').toUpperCase();
	if (issue.requestUrl && (method === 'GET' || method === 'HEAD')) {
		return { mode: 'request', method, requestUrl: issue.requestUrl };
	}
	return null;
}

/**
 * Render the findings panel card. Renders nothing when rows is empty.
 * The panel state (filters) outlives re-renders — the caller passes the
 * SAME object and this module mutates it on filter changes, then calls
 * rerender() — the evidence-workspace pattern.
 *
 * @param {Element} card - section.qe-card root to fill
 * @param {Function} create - (tag, className, text) element factory
 * @param {Array} rows - collectNetworkRuntimeIssues() output
 * @param {object} context - { session, panelState, rerender, setStatus, artifactBase }
 *   setStatus(issueId, status) → Promise (PATCH; the caller owns the API)
 */
export function appendNetworkRuntimeFindingsPanel(card, create, rows, { session, panelState = { severity: '', category: '', subcategory: '', status: '', statusCode: '', method: '', resourceType: '', browser: '', date: '', search: '' }, rerender = () => {}, setStatus, onRerun } = {}) {
	if (!card || typeof create !== 'function' || !Array.isArray(rows) || !rows.length) return;
	const artifactBase = session?.id ? `/api/sessions/${encodeURIComponent(session.id)}/artifacts` : null;

	card.append(create('h3', '', 'Network & Runtime findings'));

	// Filter bar — same conventions as the findings card (qe-filter-select,
	// "<label>: all" option means empty value).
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
	const addSearch = key => {
		const input = create('input', 'qe-filter-input');
		input.type = 'search';
		input.placeholder = 'Filter by URL or text';
		if (panelState[key]) input.value = panelState[key];
		input.addEventListener('input', () => { panelState[key] = input.value; rerender(); });
		filterBar.append(input);
	};
	const severityChoices = SEVERITIES.filter(s => rows.some(r => r.severity === s));
	const categoryChoices = [...new Set(rows.map(r => r.category).filter(Boolean))].sort();
	const statusChoices = NETWORK_RUNTIME_ISSUE_STATUSES.filter(s => rows.some(r => r.status === s));
	// #24927: full facet set — status code, method, resource type, browser
	// (real values from the rows, deduped via networkRuntimeFacetChoices).
	const facetChoices = networkRuntimeFacetChoices(rows);
	addSelect('severity', 'severity', severityChoices);
	addSelect('category', 'category', categoryChoices);
	addSelect('status', 'status', statusChoices);
	addSelect('statusCode', 'status code', facetChoices.statusCode);
	addSelect('method', 'method', facetChoices.method);
	addSelect('resourceType', 'resource type', facetChoices.resourceType);
	addSelect('browser', 'browser', facetChoices.browser);
	addSearch('search');
	// #24927: detected-date facet — a date input bounded by the rows' real
	// detection dates (same contract as the edge-dynamic panel).
	{
		const dates = [...new Set(rows.map(r => r.detectedAt ? new Date(r.detectedAt).toISOString().slice(0, 10) : null).filter(Boolean))].sort().reverse();
		if (dates.length) {
			const input = create('input', 'qe-filter-input');
			input.type = 'date';
			if (panelState.date) input.value = panelState.date;
			input.min = dates.at(-1);
			input.max = dates[0];
			input.addEventListener('change', () => { panelState.date = input.value; rerender(); });
			filterBar.append(input);
		}
	}
	if (filterBar.children.length) card.append(filterBar);

	const shown = filterNetworkRuntimeIssues(rows, panelState);
	const head = create('div', 'qe-section-head');
	head.append(create('p', '', `${shown.length} finding${shown.length === 1 ? '' : 's'}${shown.length !== rows.length ? ` of ${rows.length}` : ''}`));
	card.append(head);
	if (!shown.length) {
		card.append(create('p', '', 'No findings match the selected filters.'));
		return;
	}

	const list = create('div', 'qe-nr-findings');
	for (const issue of shown) {
		const row = create('article', 'qe-nr-finding');
		row.dataset.issueId = issue.id;
		const headEl = create('div', 'qe-finding-head');
		const badgeEl = create('span', `qe-badge ${STATUS_TONE[issue.severity] === 'fail' ? 'qe-tone-fail' : 'qe-tone-neutral'}`, `${issue.severity}`);
		headEl.append(badgeEl, create('strong', '', ` ${issue.title}`));
		row.append(headEl);

		const detail = create('dl', 'qe-nr-meta');
		const meta = [
			['Category', issue.category],
			['Status', NETWORK_RUNTIME_ISSUE_STATUS_LABELS[issue.status] ?? issue.status],
			['Browser', [issue.browser?.name, issue.browser?.version].filter(Boolean).join(' ')],
			['Page', issue.pageUrl],
			['Request', issue.method ? `${issue.method} ${issue.requestUrl ?? ''}` : issue.requestUrl],
			['Status code', issue.status != null ? String(issue.status) : null],
			['Resource', issue.resourceType],
			['Failure', issue.failureReason],
			['Error type', issue.runtimeErrorType],
			['Source', issue.source != null ? `${issue.source}${issue.line != null ? `:${issue.line}` : ''}` : null],
			['Detected', issue.detectedAt],
			['Duration', issue.executionDurationMs != null ? `${issue.executionDurationMs} ms` : null],
			['Occurrences', String(issue.occurrences ?? 1)],
			['Revalidated', issue.revalidatedAt ?? (issue.rerunCycleStatus ? `rerun ${issue.rerunCycleStatus}` : null)],
		];
		// #24924/#24927: correlation evidence — the label (verified|probable)
		// and the related DOM finding links, only when the engine actually
		// recorded them (never fabricated).
		if (issue.correlation) meta.push(['Correlation', String(issue.correlation).slice(0, 60)]);
		for (const link of issue.relatedFindings ?? []) {
			meta.push(['Related finding', `${link.findingId} (${link.relationship}) · ${link.title ?? link.category ?? ''}`]);
		}
		for (const [label, value] of meta) {
			if (value == null || value === '') continue;
			const wrap = create('div', 'qe-nr-meta-row');
			wrap.append(create('dt', '', label), create('dd', '', String(value).slice(0, 200)));
			detail.append(wrap);
		}
		row.append(detail);
		if (issue.description) row.append(create('p', '', String(issue.description).slice(0, 400)));
		if (issue.actual) row.append(create('p', 'qe-nr-actual', `Actual: ${String(issue.actual).slice(0, 300)}`));
		if (issue.remediation) row.append(create('p', 'qe-nr-remediation', `Remediation: ${String(issue.remediation).slice(0, 300)}`));

		// Evidence: full-size artifact link when captured; honest note otherwise.
		if (issue.screenshotRef && artifactBase) {
			const link = create('a', 'qe-link', 'Evidence (screenshot)');
			link.href = `${artifactBase}/${encodeURIComponent(issue.screenshotRef)}`;
			link.target = '_blank';
			link.rel = 'noopener';
			row.append(link);
		} else if (issue.evidenceNote) {
			row.append(create('small', 'qe-path', String(issue.evidenceNote).slice(0, 160)));
		} else {
			row.append(create('small', 'qe-path', 'No screenshot captured for this issue (not visually relevant or no live page).'));
		}

		// Status lifecycle buttons — PATCH through the caller's setStatus.
		if (typeof setStatus === 'function' && NETWORK_RUNTIME_ISSUE_STATUSES.length) {
			const actions = create('div', 'qe-finding-actions');
			for (const status of NETWORK_RUNTIME_ISSUE_STATUSES) {
				const isActive = issue.status === status;
				const btn = create('button', isActive ? 'qe-btn qe-btn-primary' : 'qe-btn', NETWORK_RUNTIME_ISSUE_STATUS_LABELS[status]);
				btn.type = 'button';
				btn.disabled = isActive;
				btn.addEventListener('click', async event => {
					btn.disabled = true;
					try {
						await setStatus(issue.id, status);
						btn.textContent = NETWORK_RUNTIME_ISSUE_STATUS_LABELS[status];
						rerender();
					} catch (error) {
						btn.disabled = false;
						btn.textContent = `Set ${NETWORK_RUNTIME_ISSUE_STATUS_LABELS[status]} failed`;
					}
				});
				actions.append(btn);
			}
			// #24927: individual revalidation — one issue, one fresh Edge
			// cycle (POST /api/sessions/:id/network-runtime/rerun) via the
			// caller's onRerun hook. Hidden when the issue cannot be
			// revalidated (no subcategory, no GET/HEAD request URL).
			const rerunRequest = onRerun ? buildNetworkRuntimeRerunRequest(issue, session) : null;
			if (rerunRequest) {
				const rerunBtn = create('button', 'qe-btn', 'Rerun this test');
				rerunBtn.type = 'button';
				rerunBtn.addEventListener('click', () => {
					rerunBtn.disabled = true;
					rerunBtn.textContent = 'Rerunning…';
					Promise.resolve(onRerun(issue))
						.then(() => { rerunBtn.disabled = false; rerunBtn.textContent = 'Rerun this test'; })
						.catch(() => { rerunBtn.disabled = false; rerunBtn.textContent = 'Rerun failed'; });
				});
				actions.append(rerunBtn);
			}
			row.append(actions);
		}
		list.append(row);
	}
	card.append(list);
}
