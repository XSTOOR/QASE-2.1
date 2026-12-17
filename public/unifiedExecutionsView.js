/**
 * DAE F14 (#24694) — Unified executions dashboard view module.
 *
 * Pure computation + render pairs over ONLY real parent records from
 * GET /api/executions — the same contract as crossBrowserDashboard.js /
 * uiConsistencyDashboard.js: nothing zero-filled or fabricated, absent
 * fields render '—' (never a fabricated zero), status tones follow the
 * 8-ladder vocabulary, and the module never opens its own transport
 * (the panel controller rides the app's `api()` helper).
 *
 * The PARENT record is a coordinator, not a source of findings: per-child
 * detail links to each child run's own report, and this view never
 * aggregates or invents findings.
 */

const STATUS_TONES = {
	pending: 'queued', running: 'running', passed: 'passed', failed: 'failed',
	blocked: 'blocked', cancelled: 'cancelled', skipped: 'skipped', error: 'failed'
};

const ENGINE_LABELS = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit', edge: 'Edge' };

function hostOf(origin) {
	try { return new URL(origin).host; } catch { return origin || '—'; }
}

function fmtMs(ms) {
	if (ms == null || !Number.isFinite(Number(ms))) return '—';
	const seconds = Number(ms) / 1000;
	if (seconds >= 60) return `${Math.round(seconds / 60)}m ${Math.round(seconds % 60)}s`;
	return `${seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds)}s`;
}

function toneOf(status) {
	return STATUS_TONES[String(status ?? '').toLowerCase()] ?? 'queued';
}

/**
 * Compute the list model for the executions overview. Pure: rows derived
 * ONLY from real record fields; a null/absent record list returns null
 * (the surface does not render at all — e.g. 501 local mode).
 */
export function computeUnifiedExecutionList(executions) {
	if (!Array.isArray(executions)) return null;
	const rows = executions.map(execution => {
		const children = Array.isArray(execution.children) ? execution.children : [];
		const targets = Array.isArray(execution.targets) ? execution.targets : [];
		return {
			id: execution.id,
			status: execution.status ?? 'pending',
			tone: toneOf(execution.status),
			hosts: targets.map(target => hostOf(target.siteOrigin)),
			modes: Array.isArray(execution.modes) ? [...execution.modes] : [],
			childCount: children.length,
			// Fan-out dims as recorded at creation (options), honest '—'
			// when absent (legacy single-dim parents).
			browsers: Array.isArray(execution.options?.browsers) ? execution.options.browsers : null,
			devices: Array.isArray(execution.options?.devices) ? execution.options.devices : null,
			hasBudget: Boolean(execution.consolidatedReport?.budget),
			createdAt: execution.createdAt ?? null,
			durationMs: execution.durationMs == null ? null : Number(execution.durationMs)
		};
	});
	return { rows };
}

/**
 * Compute the detail model for ONE parent record. Pure; absent fields
 * degrade honestly ('—' / null), never fabricated zeros.
 */
export function computeUnifiedExecutionDetail(execution) {
	if (!execution || typeof execution !== 'object') return null;
	const sites = (Array.isArray(execution.targets) ? execution.targets : []).map(target => {
		const children = (Array.isArray(execution.children) ? execution.children : [])
			.filter(child => child && child.siteOrigin === target.siteOrigin);
		return {
			siteOrigin: target.siteOrigin ?? '—',
			host: hostOf(target.siteOrigin),
			status: target.status ?? 'pending',
			tone: toneOf(target.status),
			children: children.map(child => ({
				mode: child.mode ?? '—',
				engine: child.engine ?? null,
				device: child.device ?? null,
				runId: child.runId ?? null,
				status: child.status ?? 'pending',
				tone: toneOf(child.status),
				durationMs: child.durationMs == null ? null : Number(child.durationMs),
				continuations: Number.isInteger(child.continuations) ? child.continuations : 0,
				error: child.error ?? null
			}))
		};
	});
	// Children whose siteOrigin is missing/unknown still surface under an
	// honest site row so no recorded child is silently dropped.
	const siteOrigins = [...new Set([
		...sites.map(site => site.siteOrigin),
		...(Array.isArray(execution.children) ? execution.children : [])
			.filter(child => child && typeof child.siteOrigin === 'string')
			.map(child => child.siteOrigin)
	])];
	const childFor = (siteOrigin) => (Array.isArray(execution.children) ? execution.children : [])
		.filter(child => child && child.siteOrigin === siteOrigin)
		.map(child => ({
			mode: child.mode ?? '—',
			engine: child.engine ?? null,
			device: child.device ?? null,
			runId: child.runId ?? null,
			status: child.status ?? 'pending',
			tone: toneOf(child.status),
			durationMs: child.durationMs == null ? null : Number(child.durationMs),
			continuations: Number.isInteger(child.continuations) ? child.continuations : 0,
			error: child.error ?? null
		}));
	const modeledSites = sites.map(site => ({ ...site, children: site.children.length ? site.children : childFor(site.siteOrigin) }));
	for (const origin of siteOrigins) {
		if (modeledSites.some(site => site.siteOrigin === origin)) continue;
		modeledSites.push({
			siteOrigin: origin, host: hostOf(origin), status: 'pending', tone: 'queued',
			children: childFor(origin)
		});
	}
	const budget = execution.consolidatedReport?.budget ?? null;
	return {
		id: execution.id,
		status: execution.status ?? 'pending',
		tone: toneOf(execution.status),
		modes: Array.isArray(execution.modes) ? [...execution.modes] : [],
		sites: modeledSites,
		budget: budget ? {
			targetMs: Number.isFinite(Number(budget.targetMs)) ? Number(budget.targetMs) : null,
			sumAllocatedMs: Number.isFinite(Number(budget.sumAllocatedMs)) ? Number(budget.sumAllocatedMs) : null,
			overcommitted: Boolean(budget.overcommitted),
			perChild: (Array.isArray(budget.perChild) ? budget.perChild : []).map(entry => ({
				mode: entry.mode ?? '—',
				siteOrigin: entry.siteOrigin ?? '—',
				engine: entry.engine ?? null,
				device: entry.device ?? null,
				allocatedMs: Number.isFinite(Number(entry.allocatedMs)) ? Number(entry.allocatedMs) : null,
				actualMs: Number.isFinite(Number(entry.actualMs)) ? Number(entry.actualMs) : null
			}))
		} : null,
		timeline: execution.timeline ?? null,
		createdAt: execution.createdAt ?? null,
		updatedAt: execution.updatedAt ?? null,
		durationMs: execution.durationMs == null ? null : Number(execution.durationMs)
	};
}

/**
 * Render one row for the executions list. `create(tag, className, text)` is
 * the view's element factory; `actions` is wired by the panel controller
 * (open detail, cancel, retry) — the compute layer never touches the DOM.
 */
export function appendUnifiedExecutionRow(list, create, row, { onOpen } = {}) {
	const doc = typeof document !== 'undefined' ? document : null;
	const make = create ?? ((tag, className, text) => { const n = doc.createElement(tag); n.className = className; if (text) n.textContent = text; return n; });
	const li = make('li', `qe-run-row run-row-${row.tone}`);
	li.dataset.executionId = row.id;
	const label = make('span', 'qe-run-status', row.status);
	li.append(label);
	const hosts = make('span', 'qe-run-target', row.hosts.length ? row.hosts.join(', ') : '—');
	li.append(hosts);
	const meta = make('span', 'qe-run-meta');
	const dims = [
		row.modes.length ? row.modes.join('+') : '—',
		`${row.childCount} children`,
		row.browsers ? row.browsers.map(b => ENGINE_LABELS[b] ?? b).join('/') : null,
		row.devices ? row.devices.join('/') : null
	].filter(Boolean).join(' · ');
	meta.textContent = dims;
	li.append(meta);
	if (row.durationMs != null) li.append(make('span', 'qe-run-duration', fmtMs(row.durationMs)));
	if (onOpen) {
		const link = make('button', 'qe-link', 'Open');
		link.type = 'button';
		link.addEventListener('click', () => onOpen(row.id));
		li.append(' ', link);
	}
	list.append(li);
	return li;
}

/**
 * Render the detail card for one parent execution. Only real record fields:
 * sites table with per-site status + per-child rows (mode/engine/device/
 * duration/run link), budget block (target vs allocated vs actual), honest
 * error notes, and the action buttons (cancel / retry / report.json)
 * wired by the panel controller via the `actions` callbacks.
 */
export function appendUnifiedExecutionCard(root, create, model, actions = {}) {
	if (!model) return;
	const head = create('div', 'qe-section-head');
	head.append(create('h3', '', 'Unified execution'));
	head.append(create('span', `qe-badge badge-${model.tone}`, model.status));
	root.append(head);
	const summary = create('div', 'qe-exec-summary');
	summary.append(create('span', 'qe-exec-modes', model.modes.length ? model.modes.join(' + ') : '—'));
	if (model.durationMs != null) summary.append(create('span', 'qe-exec-duration', fmtMs(model.durationMs)));
	if (model.createdAt) summary.append(create('span', 'qe-exec-created', new Date(model.createdAt).toLocaleString()));
	root.append(summary);

	// Sites + children table.
	for (const site of model.sites) {
		const siteHead = create('h4', '', `${site.host} — ${site.status}`);
		siteHead.className = `qe-exec-site run-row-${site.tone}`;
		root.append(siteHead);
		if (!site.children.length) {
			root.append(create('p', '', 'No child executions recorded for this site.'));
			continue;
		}
		const table = create('table', 'qe-exec-table');
		const thead = create('thead');
		const header = create('tr');
		for (const label of ['Mode', 'Engine', 'Device', 'Status', 'Duration', 'Run', 'Notes']) header.append(create('th', '', label));
		thead.append(header);
		table.append(thead);
		const body = create('tbody');
		for (const child of site.children) {
			const tr = create('tr');
			tr.append(create('td', '', child.mode));
			tr.append(create('td', '', child.engine ? (ENGINE_LABELS[child.engine] ?? child.engine) : '—'));
			tr.append(create('td', '', child.device ?? '—'));
			const statusCell = create('td', `run-row-${child.tone}`, child.status);
			if (child.error) statusCell.title = child.error;
			tr.append(statusCell);
			tr.append(create('td', '', child.durationMs == null ? '—' : fmtMs(child.durationMs)));
			if (child.runId) {
				const link = create('button', 'qe-link', 'Open');
				link.type = 'button';
				link.addEventListener('click', () => actions.onOpenChild?.(child.runId));
				const cell = create('td');
				cell.append(link);
				tr.append(cell);
			} else {
				tr.append(create('td', '', '—'));
			}
			const notes = [];
			if (child.continuations > 0) notes.push(`continued ×${child.continuations}`);
			if (child.error) notes.push(String(child.error).slice(0, 80));
			tr.append(create('td', '', notes.length ? notes.join('; ') : '—'));
			body.append(tr);
		}
		table.append(body);
		root.append(table);
	}

	// Budget block — only when the parent recorded one.
	if (model.budget) {
		const budgetHead = create('h4', '', 'Budget');
		root.append(budgetHead);
		const tiles = create('div', 'qe-xb-tiles');
		const budgetTiles = [
			['Target', model.budget.targetMs == null ? '—' : fmtMs(model.budget.targetMs)],
			['Allocated', model.budget.sumAllocatedMs == null ? '—' : fmtMs(model.budget.sumAllocatedMs)],
			['Overcommitted', model.budget.overcommitted ? 'yes' : 'no']
		];
		for (const [label, value] of budgetTiles) {
			const tile = create('div', 'qe-xb-tile');
			tile.append(create('span', 'qe-xb-tile-value', value));
			tile.append(create('span', 'qe-xb-tile-label', label));
			tiles.append(tile);
		}
		root.append(tiles);
		if (model.budget.perChild.length) {
			const table = create('table', 'qe-exec-table');
			const thead = create('thead');
			const header = create('tr');
			for (const label of ['Child', 'Engine', 'Device', 'Allocated', 'Actual']) header.append(create('th', '', label));
			thead.append(header);
			table.append(thead);
			const body = create('tbody');
			for (const entry of model.budget.perChild) {
				const tr = create('tr');
				tr.append(create('td', '', entry.mode));
				tr.append(create('td', '', entry.engine ? (ENGINE_LABELS[entry.engine] ?? entry.engine) : '—'));
				tr.append(create('td', '', entry.device ?? '—'));
				tr.append(create('td', '', entry.allocatedMs == null ? '—' : fmtMs(entry.allocatedMs)));
				const actualCell = create('td', '', entry.actualMs == null ? '—' : fmtMs(entry.actualMs));
				if (entry.actualMs != null && entry.allocatedMs != null && entry.actualMs > entry.allocatedMs) actualCell.title = 'ran past its allocation';
				tr.append(actualCell);
				body.append(tr);
			}
			table.append(body);
			root.append(table);
		}
	} else {
		root.append(create('p', 'qe-muted', 'No budget block on this execution.'));
	}

	// Staged timeline summary (F13/#24693) — counts only, from the recorded
	// timeline when present.
	if (model.timeline?.sites?.length) {
		const stages = model.timeline.sites.flatMap(site => Array.isArray(site.stages) ? site.stages : []);
		const completed = stages.filter(stage => stage.status === 'completed').length;
		root.append(create('p', 'qe-muted', `Timeline: ${completed}/${stages.length} stages completed (planned ${model.timeline.plannedChildren ?? stages.length}).`));
	}

	// Actions: cancel / retry / report.json — honest availability only.
	const actionBar = create('div', 'qe-exec-actions');
	const cancelable = ['pending', 'running'].includes(model.status);
	const retryable = !['pending', 'running'].includes(model.status);
	if (actions.onCancel) {
		const cancel = create('button', 'btn btn-ghost', 'Cancel execution');
		cancel.type = 'button';
		cancel.disabled = !cancelable;
		cancel.title = cancelable ? 'Stop remaining children and mark the execution cancelled.' : 'Only a pending/running execution can be cancelled.';
		cancel.addEventListener('click', () => actions.onCancel(model.id));
		actionBar.append(cancel);
	}
	if (actions.onRetry) {
		const retry = create('button', 'btn btn-ghost', 'Retry as new execution');
		retry.type = 'button';
		retry.disabled = !retryable;
		retry.title = retryable ? 'Replay the same fan-out as a NEW execution record.' : 'Only a finished execution can be retried.';
		retry.addEventListener('click', () => actions.onRetry(model.id));
		actionBar.append(retry);
	}
	if (actions.onExport) {
		const exportLink = create('button', 'qe-link', 'Download report.json');
		exportLink.type = 'button';
		exportLink.addEventListener('click', () => actions.onExport(model.id));
		actionBar.append(exportLink);
	}
	if (actionBar.children.length) root.append(actionBar);
}

/**
 * Panel controller: list + detail + live progress. `api` is the app's
 * fetch helper (already authenticated + CSRF-aware). SSE progress via
 * EventSource on /api/executions/:id/events ONLY while the detail is
 * open — closed on leave/stop (no listener leak). 501 local mode →
 * honest empty state, nothing else rendered.
 */
export function createUnifiedExecutionsPanel({ api, container, create, openChildRun, onExecutionsLoaded }) {
	const el = create ?? ((tag, className, text) => { const n = document.createElement(tag); n.className = className; if (text) n.textContent = text; return n; });
	let source = null; // the open EventSource, if any
	let openId = null;
	const closeStream = () => { if (source) { source.close(); source = null; } };
	const renderEmpty = (message) => {
		closeStream(); openId = null;
		container.replaceChildren(el('p', 'qe-muted', message));
	};
	const renderList = (executions) => {
		const model = computeUnifiedExecutionList(executions);
		if (!model) return renderEmpty('Unified executions require the Postgres run store — unavailable in this deployment mode.');
		const card = el('section', 'qe-card');
		card.append(el('h3', '', 'Unified executions'));
		if (!model.rows.length) { card.append(el('p', 'qe-muted', 'No unified executions recorded yet.')); container.replaceChildren(card); return; }
		const list = el('ul', 'qe-run-list');
		for (const row of model.rows) {
			appendUnifiedExecutionRow(list, el, row, { onOpen: openDetail });
		}
		card.append(list);
		container.replaceChildren(card);
	};
	const openDetail = async (id) => {
		closeStream();
		openId = id;
		container.replaceChildren(el('p', 'qe-muted', 'Loading execution…'));
		try {
			const payload = await api(`/executions/${encodeURIComponent(id)}`);
			const execution = payload.execution ?? payload;
			const model = computeUnifiedExecutionDetail(execution);
			if (!model) { container.replaceChildren(el('p', 'qe-muted', 'Execution record unavailable.')); return; }
			const card = el('section', 'qe-card');
			appendUnifiedExecutionCard(card, el, model, {
				onOpenChild: runId => { stop(); openChildRun?.(runId); },
				onCancel: async executionId => {
					try {
						const result = await api(`/executions/${encodeURIComponent(executionId)}/cancel`, { method: 'POST' });
						void refreshDetail(executionId, result?.execution);
					} catch (error) { container.append(el('p', 'qe-error', `Cancellation was not confirmed: ${error.message}`)); }
				},
				onRetry: async executionId => {
					try {
						const result = await api(`/executions/${encodeURIComponent(executionId)}/retry`, { method: 'POST' });
						// The retry 202 carries the NEW parent id — open its
						// detail directly; fallback to refreshing the list.
						const newId = result?.id ?? null;
						if (newId) void openDetail(newId); else void refreshList();
					} catch (error) { container.append(el('p', 'qe-error', `Retry failed: ${error.message}`)); }
				},
				onExport: executionId => {
					// report.json is a content-disposition download; navigate
					// rather than fetch so the browser handles the file.
					const anchor = document.createElement('a');
					anchor.href = `/api/executions/${encodeURIComponent(executionId)}/report.json`;
					anchor.download = '';
					anchor.click();
				}
			});
			container.replaceChildren(card);
			// Live progress while the detail is open (and only then).
			if (['pending', 'running'].includes(model.status)) subscribeDetail(id);
		} catch (error) {
			if (error?.status === 404) container.replaceChildren(el('p', 'qe-muted', 'Execution not found.'));
			else if (error?.status === 501) renderEmpty('Unified executions require the Postgres run store — unavailable in this deployment mode.');
			else container.replaceChildren(el('p', 'qe-error', `We couldn’t load this execution: ${error.message}`));
		}
	};
	const subscribeDetail = (id) => {
		closeStream();
		try {
			source = new EventSource(`/api/executions/${encodeURIComponent(id)}/events`);
			// The SSE route writes progress as UNNAMED data: frames (the
			// same framing as the session/matrix routes) — they dispatch as
			// 'message' events. Refresh the detail on each frame; errors
			// (stream closed by server/heartbeat end) close the listener so
			// nothing leaks.
			source.onmessage = () => { if (openId === id) void refreshDetail(id); };
			source.addEventListener('error', () => closeStream());
		} catch { /* SSE unavailable — static detail remains, user can reopen */ }
	};
	const refreshDetail = async (id, preloaded) => {
		if (openId !== id) return;
		try {
			const payload = preloaded ?? await api(`/executions/${encodeURIComponent(id)}`);
			const execution = payload.execution ?? payload;
			const model = computeUnifiedExecutionDetail(execution);
			if (!model || openId !== id) return;
			const card = el('section', 'qe-card');
			// SSE refresh re-renders the SAME card shape as openDetail —
			// including the action bar (cancel matters most mid-run).
			appendUnifiedExecutionCard(card, el, model, {
				onOpenChild: runId => { stop(); openChildRun?.(runId); },
				onCancel: async executionId => {
					try {
						const result = await api(`/executions/${encodeURIComponent(executionId)}/cancel`, { method: 'POST' });
						void refreshDetail(executionId, result?.execution);
					} catch (error) { container.append(el('p', 'qe-error', `Cancellation was not confirmed: ${error.message}`)); }
				},
				onRetry: async executionId => {
					try {
						const result = await api(`/executions/${encodeURIComponent(executionId)}/retry`, { method: 'POST' });
						const newId = result?.id ?? null;
						if (newId) void openDetail(newId); else void refreshList();
					} catch (error) { container.append(el('p', 'qe-error', `Retry failed: ${error.message}`)); }
				},
				onExport: executionId => {
					const anchor = document.createElement('a');
					anchor.href = `/api/executions/${encodeURIComponent(executionId)}/report.json`;
					anchor.download = '';
					anchor.click();
				}
			});
			container.replaceChildren(card);
		} catch { /* transient refresh failure: keep the current render */ }
	};
	const refreshList = async () => {
		try {
			const payload = await api('/executions');
			const executions = payload.executions ?? payload;
			onExecutionsLoaded?.(executions);
			renderList(Array.isArray(executions) ? executions : null);
		} catch (error) {
			if (error?.status === 501) renderEmpty('Unified executions require the Postgres run store — unavailable in this deployment mode.');
			else renderEmpty(`We couldn’t load executions: ${error.message}`);
		}
	};
	function stop() { closeStream(); openId = null; }
	return { refreshList, openDetail, stop };
}
