/**
 * qaMatrixResultsView — QA matrix run status board (Phase 4 #14942).
 *
 * Renders a matrix-run record (GET /api/matrix-runs/:id) as a live status
 * board: totals row (planned/completed/passed/failed/blocked/skipped/
 * cancelled + coverage gaps), facet filters, and per-configuration rows
 * (device · OS · browser · version · execution type · status) with evidence
 * (artifacts / defects) attached to the row that produced it.
 *
 * All presentation derives from the qaMatrixResults model — this module owns
 * DOM + polling only. Styling is CSS-class based (qmr-*) so theme flips are
 * handled by styles.css.
 */

import { renderCrossBrowser } from './crossBrowserView.js';
import {
	toResultRow, computeTotals, groupResults, filterResults, facetValues,
	STATUS_LABELS, RESULT_STATUSES
} from './qaMatrixResults.js';

const ROW_PAGE_SIZE = 50;

export function createQaMatrixResultsView({ container, api, selectSession, toast, onRunFinished, onRunUpdated }) {
	if (!container) return null;

	const state = {
		runId: null,
		run: null,
		rows: [],
		renderedRows: 0,
		filters: { status: '', browser: '', executionType: '', search: '' },
		pollTimer: null,
		active: false,
		request: 0,
		pollMs: 2500,
		pushStream: null,
		status: 'loading' // loading | ready | error | empty
	};

	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = text;
		return node;
	}

	// ---- header + layout (built once, updated in place) -----------------
	const root = el('section', 'qmr');
	const head = el('div', 'qmr-head');
	const title = el('h3', 'qmr-title', 'QA run');
	const subtitle = el('p', 'qmr-subtitle', '');
	const cancelBtn = el('button', 'btn btn-danger btn-sm qmr-cancel');
	cancelBtn.type = 'button';
	cancelBtn.textContent = 'Cancel run';
	cancelBtn.hidden = true;
	head.append(title, subtitle, cancelBtn);

	const totalsEl = el('div', 'qmr-totals');
	const admissionEl = el('p', 'qmr-admission');
	admissionEl.setAttribute('role', 'status');
	admissionEl.setAttribute('aria-live', 'polite');
	const gapsEl = el('div', 'qmr-gaps');
	gapsEl.hidden = true;

	const filtersEl = el('div', 'qmr-filters');
	const search = el('input', 'qmr-search');
	search.type = 'search';
	search.setAttribute('aria-label', 'Search configurations in results');
	search.placeholder = 'Search device, OS, browser…';
	const statusSel = facetSelect('All statuses', 'qmr-filter-status');
	const browserSel = facetSelect('All browsers', 'qmr-filter-browser');
	const execSel = facetSelect('All execution types', 'qmr-filter-exec');
	filtersEl.append(search, statusSel, browserSel, execSel);

	const board = el('div', 'qmr-board');
	board.setAttribute('role', 'list');
	board.setAttribute('aria-label', 'QA run configurations');
	const moreBtn = el('button', 'btn btn-ghost btn-sm qmr-more');
	moreBtn.type = 'button';
	moreBtn.textContent = 'Show more configurations';
	moreBtn.hidden = true;

	const stateEl = el('p', 'qmr-state', '');
	const retryEl = el('button', 'btn btn-ghost btn-sm qmr-retry-load');
	retryEl.type = 'button';
	retryEl.textContent = 'Retry';
	retryEl.hidden = true;

	// Cross-browser comparison: the same checks side by side once two browsers have results.
	const compareEl = el('div', 'qmr-compare');
	compareEl.hidden = true;
	root.append(head, admissionEl, totalsEl, gapsEl, compareEl, filtersEl, stateEl, retryEl, board, moreBtn);
	container.replaceChildren(root);

	function facetSelect(placeholder, className) {
		const select = el('select', className);
		select.append(new Option(placeholder, ''));
		return select;
	}

	// ---- interactions ----------------------------------------------------
	search.addEventListener('input', () => {
		state.filters.search = search.value;
		state.renderedRows = 0;
		renderBoard();
	});
	for (const [node, key] of [[statusSel, 'status'], [browserSel, 'browser'], [execSel, 'executionType']]) {
		node.addEventListener('change', () => {
			state.filters[key] = node.value;
			state.renderedRows = 0;
			renderBoard();
		});
	}
	moreBtn.addEventListener('click', () => {
		state.renderedRows += ROW_PAGE_SIZE;
		renderBoard();
	});
	retryEl.addEventListener('click', () => {
		if (state.runId) load(state.runId, { keepView: true });
	});
	cancelBtn.addEventListener('click', async () => {
		if (!state.runId) return;
		cancelBtn.disabled = true;
		try {
			await api(`/matrix-runs/${encodeURIComponent(state.runId)}/cancel`, { method: 'POST' });
			toast?.('Run cancellation requested.');
			await load(state.runId, { keepView: true });
		} catch (error) {
			toast?.(`Could not cancel: ${error?.message ?? error}`);
		} finally {
			cancelBtn.disabled = false;
		}
	});

	// ---- data ------------------------------------------------------------
	async function load(runId, { keepView = false } = {}) {
		if (keepView && !state.active) return;
		state.active = true;
		const request = ++state.request;
		state.runId = runId;
		if (!keepView) {
			disconnectPush();
			clearTimeout(state.pollTimer);
			retryEl.hidden = true;
			state.status = 'loading';
			stateEl.textContent = 'Loading QA run…';
			stateEl.hidden = false;
			board.replaceChildren();
		}
		try {
			const payload = await api(`/matrix-runs/${encodeURIComponent(runId)}`);
			if (!state.active || request !== state.request) return;
			const run = payload?.run ?? payload;
			if (!run || !Array.isArray(run.items)) throw new Error('Run record unavailable.');
			state.run = run;
			state.rows = run.items.map(toResultRow).filter(Boolean);
			state.status = 'ready';
			retryEl.hidden = true;
			stateEl.hidden = true;
			renderAll();
			void loadComparison(runId, request);
			schedulePolling();
			connectPush();
			onRunUpdated?.(run);
		} catch (error) {
			if (!state.active || request !== state.request) return;
			state.status = 'error';
			stateEl.textContent = `Could not load the QA run (${error?.message ?? 'network error'}).`;
			stateEl.hidden = false;
			retryEl.hidden = false;
			if (state.run) schedulePolling();
		}
	}

	/** Loads the comparison grid when a browser has finished since the last load. */
	async function loadComparison(runId, request) {
		const finished = (state.run?.items ?? []).filter(item => item.sessionId && !['PENDING', 'QUEUED', 'RUNNING'].includes(item.status)).length;
		if (finished < 2) { compareEl.hidden = true; return; }
		const key = `${runId}:${finished}`;
		if (state.comparisonKey === key) return;
		state.comparisonKey = key;
		try {
			const comparison = await api(`/matrix-runs/${encodeURIComponent(runId)}/comparison`);
			if (!state.active || request !== state.request) return;
			const previous = compareEl.querySelector('.xb input[type=checkbox]');
			const view = renderCrossBrowser(comparison, { onOpen: selectSession, ...(previous ? { onlyDiffers: previous.checked } : {}) });
			compareEl.replaceChildren(...(view ? [view] : []));
			compareEl.hidden = !view;
		} catch {
			state.comparisonKey = undefined;
		}
	}

	/** Pipeline Phase 5 (#15500): push updates — consume the matrix SSE the
	 *  server already emits (matrix_item / matrix_run_done) so status changes
	 *  appear immediately instead of on the next poll. Polling stays as the
	 *  fallback (SSE loss → poll cadence continues). */
	function connectPush() {
		if (!state.active || state.pushStream || !state.runId) return;
		try {
			// Pipeline Phase 5 (#15500): dedicated matrix SSE channel (matrix
			// ids are not sessions — the session events route 404s them).
			const stream = new EventSource(`/api/matrix-runs/${encodeURIComponent(state.runId)}/events`);
			stream.onmessage = event => {
				try {
					const payload = JSON.parse(event.data ?? '{}');
					if (payload.type === 'matrix_item' || payload.type === 'matrix_run_done'
						|| payload.type === 'matrix_run_started') {
						// Push tick: reload at most once per tick; polling
						// remains the safety net for missed events.
						if (state.runId) void load(state.runId, { keepView: true });
					}
				} catch {
					// Malformed event — the poll fallback covers us.
				}
			};
			// On error, EventSource reconnects on its own; if it cannot, the
			// poll timer (rescheduled by every load) keeps the board live.
			state.pushStream = stream;
		} catch {
			// No EventSource in this context — polling only.
		}
	}

	function disconnectPush() {
		if (state.pushStream) {
			try { state.pushStream.close(); } catch { /* already closed */ }
			state.pushStream = null;
		}
	}

	function schedulePolling() {
		clearTimeout(state.pollTimer);
		if (!state.run) return;
		const active = ['pending', 'running'].includes(state.run.status)
			|| state.rows.some((row) => ['PENDING', 'QUEUED', 'RUNNING'].includes(row.status));
		if (!active) {
			onRunFinished?.(state.run);
			return;
		}
		state.pollTimer = setTimeout(() => {
			void load(state.runId, { keepView: true });
		}, state.pollMs);
	}

	function stop() {
		state.active = false;
		state.request += 1;
		clearTimeout(state.pollTimer);
		disconnectPush();
	}

	// ---- rendering --------------------------------------------------------
	function renderAll() {
		const run = state.run;
		const totals = computeTotals(run.items ?? []);
		const queued = totals.queued + totals.pending;
		admissionEl.hidden = !['pending', 'running'].includes(run.status);
		admissionEl.textContent = totals.running
			? 'Your configuration is being prepared or tested. Live activity opens as soon as its session is available.'
			: queued
				? 'Your run is saved and queued for a shared browser slot. You can leave and return to this page; you do not need to start another run.'
				: 'Preparing your test run…';
		title.textContent = run.title ?? 'QA run';
		const target = run.targetUrl ? ` · ${run.targetUrl}` : '';
		if (run.kind === 'parent') {
			// Pipeline Phase 5 (#15500): parent run — the board spans ALL
			// batches. Show the planned total (not just the items materialized
			// so far) and an honest "creating batches" state while batch
			// creation is still in flight.
			const planned = Number(run.totalPlanned ?? 0) || 0;
			const materialized = run.itemCount ?? state.rows.length;
			const batches = run.batchCount ?? (Array.isArray(run.batches) ? run.batches.length : 0);
			const creatingBatches = materialized < planned;
			subtitle.textContent = creatingBatches
				? `${planned} configurations planned · creating batches… (${materialized} queued across ${batches} batch${batches === 1 ? '' : 'es'}${target ? '' : ''})${target}`
				: `${planned} configurations across ${batches} batch${batches === 1 ? '' : 'es'}${target}`;
		} else {
			subtitle.textContent = `${run.itemCount ?? state.rows.length} configurations · Runs one browser at a time${target}`;
		}
		cancelBtn.hidden = !['pending', 'running'].includes(run.status);

		renderTotals();
		renderFilters();
		renderBoard();
	}

	function renderTotals() {
		const totals = computeTotals(state.run.items ?? []);
		totalsEl.replaceChildren();
		// Pipeline Phase 5 (#15500): the spec's progress vocabulary, always
		// visible: Total / Queued / Running / Passed / Failed / Unavailable /
		// Unsupported / Completed (+ Blocked/Skipped/Cancelled/Error when
		// non-zero, In-flight while active).
		const entries = [
			['Total', totals.planned, ''],
			['Queued', totals.queued + totals.pending, 'qmr-t-live'],
			['Running', totals.running, 'qmr-t-live'],
			['Passed', totals.passed, 'qmr-t-pass'],
			['Failed', totals.failed, 'qmr-t-fail'],
			['Unavailable', totals.unavailable, 'qmr-t-block'],
			['Unsupported', totals.notSupported, 'qmr-t-block'],
			['Completed', totals.completed, 'qmr-t-done']
		];
		if (totals.blocked) entries.push(['Blocked', totals.blocked, 'qmr-t-block']);
		if (totals.skipped) entries.push(['Skipped', totals.skipped, 'qmr-t-skip']);
		if (totals.cancelled) entries.push(['Cancelled', totals.cancelled, 'qmr-t-cancel']);
		if (totals.error) entries.push(['Errors', totals.error, 'qmr-t-fail']);
		if (totals.notRun) entries.push(['Not run', totals.notRun, 'qmr-t-skip']);
		for (const [label, value, cls] of entries) {
			const chip = el('span', `qmr-chip ${cls}`);
			chip.append(el('span', 'qmr-chip-label', label), el('span', 'qmr-chip-value', String(value)));
			totalsEl.append(chip);
		}
		// Coverage gaps: configurations that never reached a terminal state.
		if (totals.coverageGaps.length) {
			gapsEl.hidden = false;
			gapsEl.replaceChildren(
				el('p', 'qmr-gaps-title', `Coverage gaps — ${totals.coverageGaps.length} configuration(s) without a final result:`)
			);
			const list = el('ul', 'qmr-gaps-list');
			for (const gap of totals.coverageGaps.slice(0, 12)) {
				const label = [gap.device, gap.requestedBrowser, gap.browserVersion].filter(Boolean).join(' · ');
				const reason = gap.reason ? ` — ${gap.reason}` : '';
				list.append(el('li', 'qmr-gap', `${label}: ${gap.statusLabel}${reason}`));
			}
			if (totals.coverageGaps.length > 12) {
				list.append(el('li', 'qmr-gap qmr-gap-more', `… and ${totals.coverageGaps.length - 12} more`));
			}
			gapsEl.append(list);
		} else {
			gapsEl.hidden = true;
		}
	}

	function renderFilters() {
		const facets = facetValues(state.rows);
		syncOptions(statusSel, facets.statuses, 'All statuses');
		syncOptions(browserSel, facets.browsers, 'All browsers');
		syncOptions(execSel, facets.executionTypes, 'All execution types');
	}

	function syncOptions(select, values, placeholder) {
		const current = state.filters[select === statusSel ? 'status' : select === browserSel ? 'browser' : 'executionType'];
		select.replaceChildren(new Option(placeholder, ''));
		for (const value of values) {
			select.append(new Option(STATUS_LABELS[value] ?? value, value));
		}
		select.value = current;
		if (select.value !== current) {
			state.filters[select === statusSel ? 'status' : select === browserSel ? 'browser' : 'executionType'] = '';
		}
	}

	function renderBoard() {
		board.replaceChildren();
		const filtered = filterResults(state.rows, state.filters);
		const visible = filtered.slice(0, state.renderedRows || ROW_PAGE_SIZE);
		state.renderedRows = Math.max(state.renderedRows, visible.length);
		moreBtn.hidden = filtered.length <= visible.length;

		if (!filtered.length) {
			board.append(el('p', 'qmr-empty', 'No configurations match the current filters.'));
			return;
		}
		for (const group of groupResults(visible)) {
			const section = el('div', 'qmr-group');
			const groupHead = el('h4', 'qmr-group-title', platformLabel(group.platform));
			section.append(groupHead);
			for (const device of group.devices) {
				const deviceHead = el('h5', 'qmr-device-title', device.device);
				section.append(deviceHead);
				for (const row of device.rows) {
					section.append(renderRow(row));
				}
			}
			board.append(section);
		}
	}

	function renderRow(row) {
		const node = el('div', `qmr-row qmr-s-${String(row.status).toLowerCase()}`);
		node.setAttribute('role', 'listitem');
		const identity = el('span', 'qmr-ident', [
			row.requestedBrowser, row.requestedBrowserVersion
		].filter(Boolean).join(' '));
		const osInfo = el('span', 'qmr-os', [row.os, row.osVersion].filter(Boolean).join(' '));
		const exec = el('span', 'qmr-exec', row.executionType ?? '—');
		const status = el('span', `qmr-status qmr-st-${String(row.status).toLowerCase()}`, row.statusLabel);
		node.append(identity, osInfo, exec, status);

		// Actual runner identity — never the requested one.
		const facts = [];
		if (row.engine) facts.push(`engine: ${row.engine}`);
		if (row.actualBrowser && row.actualBrowser !== row.requestedBrowser) facts.push(`browser: ${row.actualBrowser}`);
		if (row.actualBrowserVersion && row.actualBrowserVersion !== row.requestedBrowserVersion) facts.push(`version: ${row.actualBrowserVersion}`);
		if (facts.length) node.append(el('span', 'qmr-facts', facts.join(' · ')));

		const meta = [];
		if (row.reason) meta.push(row.reason);
		if (row.error) meta.push(row.error);
		// Pipeline Phase 5 (#15500): a blocked row shows the QUESTION that
		// stopped it — the operator sees why without opening the session.
		if (row.question) {
			node.title = row.question;
			meta.push(`needs: “${row.question}”`);
		}
		// Authorized auto-answers are visible, never silent.
		if (row.autoAnswers > 0 && row.autoAnswerEvidence.length) {
			const last = row.autoAnswerEvidence[row.autoAnswerEvidence.length - 1];
			const note = el('span', 'qmr-auto-answer', `auto-answered ×${row.autoAnswers} (${last.basis ?? 'authorized at run setup'})`);
			note.title = last.question ? `Question: ${last.question}` : 'Authorized question auto-answered';
			node.append(note);
		}
		if (row.durationMs != null) meta.push(`${Math.round(row.durationMs / 100) / 10}s`);
		if (row.retryCount) meta.push(`retried ×${row.retryCount}`);
		if (meta.length) node.append(el('span', 'qmr-meta', meta.join(' · ')));

		// Evidence stays on the row that produced it.
		const evidence = el('span', 'qmr-evidence');
		if (row.artifacts.length) evidence.append(el('span', 'qmr-ev', `📎 ${row.artifacts.length}`));
		if (row.defects.length) evidence.append(el('span', 'qmr-ev', `🐞 ${row.defects.length}`));
		if (evidence.children.length) node.append(evidence);

		// Drill-in to the session that produced this result.
		if (row.sessionId && selectSession) {
			const open = el('button', 'btn btn-ghost btn-sm qmr-open');
			open.type = 'button';
			open.textContent = 'Open';
			open.setAttribute('aria-label', `Open session for ${row.device} ${row.requestedBrowser}`);
			open.addEventListener('click', () => {
				void selectSession(row.sessionId);
			});
			node.append(open);
		}
		// Bounded per-item retry for failed/errored/blocked/cancelled rows.
		if (['FAILED', 'ERROR', 'BLOCKED', 'CANCELLED'].includes(row.status) && row.retryCount < 2) {
			const retry = el('button', 'btn btn-ghost btn-sm qmr-retry');
			retry.type = 'button';
			retry.textContent = 'Retry';
			retry.setAttribute('aria-label', `Retry ${row.device} ${row.requestedBrowser}`);
			retry.addEventListener('click', async () => {
				retry.disabled = true;
				try {
					await api(`/matrix-runs/${encodeURIComponent(state.runId)}/items/${encodeURIComponent(row.id)}/retry`, { method: 'POST' });
					toast?.('Configuration re-queued.');
					await load(state.runId, { keepView: true });
				} catch (error) {
					toast?.(`Could not retry: ${error?.message ?? error}`);
					retry.disabled = false;
				}
				});
				node.append(retry);
			}

		return node;
	}

	return { load, stop, get runId() { return state.runId; } };
}

function platformLabel(platform) {
	return ({
		ios: 'iPhone', ipados: 'iPad', android: 'Android',
		windows: 'Windows', macos: 'macOS'
	})[platform] ?? (platform ? platform[0].toUpperCase() + platform.slice(1) : 'Unknown');
}
