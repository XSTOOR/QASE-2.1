/**
 * Edge Orchestration — the PROMPT A §16 QASE interface view (O7 #24976).
 *
 * Launcher + execution dashboard for the Edge DOM central orchestration
 * engine (O2–O5): module selection with dependency auto-include, execution
 * configuration, live dashboard, and REAL backend controls wired to the
 * O5 REST routes under /api/edge-orchestrations.
 *
 * HONESTY CONTRACT (mirrors the service's):
 * - Only real API data renders. An execution that has no findings shows an
 *   honest empty state, never zeros masquerading as results.
 * - Progress is completedModules/totalModules — NEVER a percentage. A
 *   percentage field is null unless a real progress event carried one
 *   (none do — the state store deliberately omits it).
 * - A module that never ran shows 'Never Ran' + '—' duration, not a
 *   fabricated count.
 * - 409 duplicate/locked responses surface as their actionable server
 *   message; 503 persistence/engine notes surface as notices.
 * - Read-only roles see the same controls; the server's 403 is the
 *   enforcement point (the view never hides what it cannot enforce).
 * - Every rendered string goes through textContent; no HTML injection.
 * - Nothing auto-starts: opening the view only READS.
 *
 * Communication model (§16.4): SSE progress arrives through the host app's
 * session event stream as `edge-orchestration-*` events; the host passes
 * them to `onStreamEvent`. Each event refreshes the dashboard via GET
 * (events are signals, not data sources — the state route is the source).
 */

const EXECUTION_ROLES = ['owner', 'admin', 'developer'];

/** 14-value §7.3 module result vocabulary → chip tones. */
const RESULT_TONES = Object.freeze({
	'Passed': 'pass',
	'Failed': 'fail',
	'Errored': 'fail',
	'Blocked': 'gap',
	'Skipped': 'neutral',
	'Inconclusive': 'neutral',
	'Not Supported': 'neutral',
	'Timed Out': 'fail',
	'Cancelled': 'neutral',
	'Invalid': 'gap',
	'Recoverable Failure': 'gap',
	'Interrupted': 'active',
	'Partially Completed': 'gap',
	'Never Ran': 'neutral',
});

const STATE_TONES = Object.freeze({
	'Created': 'neutral',
	'Validating': 'active',
	'Planning Execution': 'active',
	'Initializing Browser': 'active',
	'Running Modules': 'active',
	'Processing Findings': 'active',
	'Collecting Evidence': 'active',
	'Consolidating Results': 'active',
	'Generating Report': 'active',
	'Completed': 'pass',
	'Partially Completed': 'gap',
	'Failed': 'fail',
	'Cancelled': 'neutral',
});

/** §9.1 terminals — controls treat these as "nothing more can change". */
const TERMINAL_OVERALL_STATES = new Set(['Completed', 'Partially Completed', 'Failed', 'Cancelled']);
const RERUNNABLE_RESULTS = new Set(['Failed', 'Errored', 'Timed Out', 'Blocked', 'Invalid', 'Recoverable Failure']);

/** Predefined §16.2 module groups. */
const GROUP_PRESETS = Object.freeze({
	'inspection-only': ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-08'],
	'full-sweep': ['EDGE-01', 'EDGE-02', 'EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09', 'EDGE-10', 'EDGE-11'],
});

const MODES = Object.freeze(['sequential', 'parallel', 'hybrid', 'selective', 'conditional']);

// ── Pure compute layer (unit-tested; no DOM) ───────────────────────────

/**
 * §16.2 dependency auto-include: toggling a module on requires its
 * transitive required deps. Returns { selected, autoIncluded }.
 */
export function withDependencies(selected, modulesById) {
	const chosen = new Set([...selected]);
	const auto = [];
	// Fixed point: add deps until stable (handles transitive chains).
	let changed = true;
	while (changed) {
		changed = false;
		for (const id of [...chosen]) {
			const row = modulesById.get(id);
			for (const dep of row?.requiredDependencies ?? []) {
				if (!chosen.has(dep)) {
					chosen.add(dep);
					auto.push(dep);
					changed = true;
				}
			}
		}
	}
	return { selected: [...chosen], autoIncluded: [...new Set(auto)] };
}

/**
 * Selection warnings: a selected module whose (auto-included) dependency is
 * disabled is Blocked-eligible — surface that before the user starts.
 */
export function selectionWarnings(selected, modulesById) {
	const warnings = [];
	for (const id of selected) {
		const row = modulesById.get(id);
		if (!row) { warnings.push(`${id} is not a registered Edge module — remove it from the selection.`); continue; }
		for (const dep of [...(row.requiredDependencies ?? [])]) {
			const depRow = modulesById.get(dep);
			if (depRow && depRow.enabled === false) {
				warnings.push(`${dep} (${depRow.disabledReason ?? 'gate off'}) is disabled — ${id} will be Blocked.`);
			}
		}
		if (row.enabled === false && selected.includes(id)) {
			warnings.push(`${id} is disabled by its gate (${row.gateName}) — the server rejects the start.`);
		}
	}
	return warnings;
}

/**
 * Control gating matrix (§16.5) — which controls are enabled given the
 * execution snapshot and the selection. Pure: no side effects.
 */
export function controlState({ state, modulesById, config, role }) {
	const canMutate = EXECUTION_ROLES.includes(role);
	const terminal = state ? TERMINAL_OVERALL_STATES.has(state.overallState) : true;
	const live = state?.live !== false;
	const running = !!state && !terminal;
	const validConfig = !!(config?.runId && /^https?:\/\//i.test(String(config.targetUrl ?? '')));
	// Empty selection is legal: the server plans the full sweep when
	// `modules` is absent (matching the selection-summary copy).
	const readyModules = (config?.modules ?? []).every(id => modulesById.get(id)?.enabled !== false);

	const modules = state?.moduleStates ?? {};
	const failedModuleIds = Object.entries(modules)
		.filter(([, m]) => RERUNNABLE_RESULTS.has(m.status))
		.map(([id]) => id);

	return {
		canMutate,
		start: canMutate && !running && validConfig && readyModules,
		cancel: canMutate && running,
		retryModule: canMutate && terminal && live && failedModuleIds.length > 0,
		retryModuleIds: failedModuleIds,
		rerunFailed: canMutate && terminal && live && failedModuleIds.length > 0,
		viewLogs: !!state,
		viewDependencies: !!state,
		viewFindings: !!state,
		viewEvidence: !!state,
		generateReport: canMutate && terminal && live && !state?.reportViewed,
	};
}

/**
 * Dashboard model from the getState payload: counts derive ONLY from module
 * records that actually carry numbers; percentage is always null.
 */
export function dashboardModel(state) {
	if (!state) return null;
	const modules = Object.values(state.moduleStates ?? {});
	const findings = modules.reduce((sum, m) => sum + (Number.isFinite(m.findingsCount) ? m.findingsCount : 0), 0);
	const evidence = modules.reduce((sum, m) => sum + (Number.isFinite(m.evidenceCount) ? m.evidenceCount : 0), 0);
	const errors = modules.filter(m => m.error).map(m => `${m.moduleId}: ${m.error}`);
	const retryable = modules.filter(m => (m.attempts ?? 0) > 1).length;
	return {
		executionId: state.executionId ?? null,
		runId: state.runId ?? null,
		overallState: state.overallState ?? '—',
		isTerminal: state.isTerminal ?? TERMINAL_OVERALL_STATES.has(state.overallState ?? ''),
		live: state.live !== false,
		note: state.note ?? state.persistenceNote ?? state.interruptedNote ?? null,
		lastNote: state.lastNote ?? (Array.isArray(state.history) && state.history.length
			? state.history[state.history.length - 1].note ?? null : null),
		progress: state.progress ?? null, // { completedModules, totalModules } — no percentage
		percentage: null, // NEVER invented; only a real progress event could set it (none do)
		browserConnection: browserConnectionStatus(state),
		modules: modules.map(m => ({
			moduleId: m.moduleId,
			status: m.status ?? 'Never Ran',
			durationMs: m.durationMs ?? null,
			attempts: m.attempts ?? 0,
			error: m.error ?? null,
			summary: m.completionSummary ?? null,
			findingsCount: Number.isFinite(m.findingsCount) ? m.findingsCount : null,
			evidenceCount: Number.isFinite(m.evidenceCount) ? m.evidenceCount : null,
		})),
		findingsCount: findings,
		evidenceCount: evidence,
		errorCount: errors.length,
		errors,
		retriedModules: retryable,
	};
}

/** Browser connection status from the observed overall state — honest. */
function browserConnectionStatus(state) {
	if (!state) return { status: 'unknown', detail: 'No execution yet.' };
	const s = state.overallState;
	if (s === 'Initializing Browser' || s === 'Running Modules' || s === 'Processing Findings' || s === 'Collecting Evidence' || s === 'Consolidating Results' || s === 'Generating Report') {
		return { status: 'connected', detail: 'Shared Edge session active.' };
	}
	if (s === 'Completed' || s === 'Partially Completed') {
		return { status: 'closed', detail: 'Session closed after execution.' };
	}
	if (s === 'Failed') {
		return { status: 'unavailable', detail: state.note ?? 'Execution failed before or during browser use.' };
	}
	if (s === 'Cancelled') {
		return { status: 'closed', detail: 'Execution cancelled — session closed.' };
	}
	return { status: 'pending', detail: 'Not started yet.' };
}

// ── View factory ───────────────────────────────────────────────────────

export function createEdgeOrchestrationView({
	elements, api, toast = () => {}, fail = () => {}, role = () => 'viewer',
	documentRef = globalThis.document,
}) {
	const doc = documentRef;
	let modulesById = new Map();
	let registryLoaded = false;
	let selected = [];
	let executionId = null;
	let state = null;
	let busy = false;
	let reportMarkdown = null;
	let downloadRequested = null;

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

	function notice(text, tone = '') {
		if (!elements.notice) return;
		elements.notice.textContent = text ?? '';
		elements.notice.className = `eo-notice ${tone}`.trim();
	}

	// ── Module selection (§16.2) ──

	function renderModules() {
		const tbody = elements.moduleTbody;
		if (!tbody) return;
		tbody.textContent = '';
		for (const m of [...modulesById.values()]) {
			const row = doc.createElement('tr');
			row.dataset.moduleId = m.id;

			const check = doc.createElement('input');
			check.type = 'checkbox';
			check.className = 'eo-module-check';
			check.dataset.moduleId = m.id;
			check.disabled = m.enabled === false;
			check.checked = selected.includes(m.id);
			check.title = m.enabled === false ? (m.disabledReason ?? 'module disabled') : `Select ${m.id}`;
			const checkCell = doc.createElement('td');
			checkCell.append(check);
			row.append(checkCell);

			row.append(textCell(m.id, 'eo-col-id'));
			row.append(textCell(m.name));

			const ready = doc.createElement('td');
			ready.append(chip(m.readiness, m.enabled === false ? 'fail' : (m.readiness === 'Ready for Integration' || m.readiness === 'Integration Validated' ? 'pass' : 'gap')));
			row.append(ready);

			const gate = textCell(m.enabled ? (m.gateName ?? 'on') : 'off');
			if (m.enabled === false) gate.title = m.disabledReason ?? '';
			row.append(gate);

			row.append(textCell((m.requiredDependencies ?? []).join(', ') || 'none'));
			row.append(textCell(`${(m.timeoutMs ?? 0) / 1000}s · ${m.maxRetries ?? 0} retries`));
			tbody.append(row);
		}
		renderSelectionSummary();
	}

	function renderSelectionSummary() {
		const { selected: expanded, autoIncluded } = withDependencies(selected, modulesById);
		if (elements.selectionSummary) {
			if (!selected.length) {
				elements.selectionSummary.textContent = 'No modules selected — the full sweep plan (all enabled modules) applies.';
			} else {
				const extras = autoIncluded.length ? ` — will also execute: ${autoIncluded.join(', ')}` : '';
				elements.selectionSummary.textContent = `${expanded.length} module(s) selected${extras}.`;
			}
		}
		const warnings = selectionWarnings(expanded, modulesById);
		if (elements.selectionWarning) {
			elements.selectionWarning.textContent = warnings.join(' ');
			elements.selectionWarning.hidden = warnings.length === 0;
		}
		updateControlStates();
	}

	function toggleModule(id, on) {
		if (on) selected = [...new Set([...selected, id])];
		else selected = selected.filter(x => x !== id);
		renderSelectionSummary();
	}

	function applyGroup(group) {
		if (group === 'failed-only') {
			const failed = Object.entries(state?.moduleStates ?? {})
				.filter(([, m]) => RERUNNABLE_RESULTS.has(m.status))
				.map(([id]) => id);
			selected = failed;
			notice(failed.length ? `Failed-modules-only group: ${failed.join(', ')} (+ required deps).` : 'No failed modules in the current execution — nothing to select.');
		} else {
			selected = (GROUP_PRESETS[group] ?? []).filter(id => modulesById.get(id)?.enabled !== false);
		}
		renderModules();
	}

	// ── Execution config (§16.3) ──

	function readConfig() {
		const value = el => (elements[el]?.value ?? '').trim();
		const mode = MODES.includes(elements.mode?.value) ? elements.mode?.value : 'hybrid';
		return {
			runId: value('runId'),
			targetUrl: value('targetUrl'),
			viewport: { width: 1280, height: 720 },
			modules: withDependencies(selected, modulesById).selected,
			mode,
		};
	}

	// ── Controls (§16.5 — every one a real route) ──

	function updateControlStates() {
		const controls = controlState({ state, modulesById, config: readConfig(), role: role() });
		setEnabled('start', controls.start);
		setEnabled('cancel', controls.cancel);
		setEnabled('retryModule', controls.retryModule);
		setEnabled('rerunFailed', controls.rerunFailed);
		setEnabled('generateReport', controls.generateReport);
		if (elements.retryModule) {
			elements.retryModule.disabled = !controls.retryModule;
			elements.retryModule.value = controls.retryModuleIds[0] ?? '';
			elements.retryModule.title = controls.retryModuleIds.length
				? `Re-run failed module (+ deps): ${controls.retryModuleIds.join(', ')}`
				: 'No failed/blocked module to re-run';
		}
		if (!controls.canMutate && elements.roleNotice) {
			elements.roleNotice.hidden = false;
			elements.roleNotice.textContent = `Read-only role (${role() ?? 'none'}) — the server rejects mutations; controls stay visible for transparency.`;
		} else if (elements.roleNotice) {
			elements.roleNotice.hidden = true;
		}
		return controls;
	}

	function setEnabled(name, enabled) {
		const node = elements[name];
		if (node) node.disabled = !enabled;
	}

	async function startExecution() {
		const config = readConfig();
		const controls = controlState({ state, modulesById, config, role: role() });
		if (!controls.canMutate) return notice('Your role cannot start executions (server-enforced).', 'eo-warn');
		if (!config.runId || !/^https?:\/\//i.test(config.targetUrl)) {
			return notice('A run id and an http(s) target URL are required.', 'eo-warn');
		}
		busy = true; setEnabled('start', false);
		try {
			const { selected: modules } = withDependencies(selected, modulesById);
			const body = { runId: config.runId, targetUrl: config.targetUrl, mode: config.mode, ...(modules.length ? { modules } : {}) };
			const result = await api('/edge-orchestrations', { method: 'POST', body: JSON.stringify(body) });
			executionId = result.executionId;
			notice(`Execution ${executionId} started (${result.mode ?? config.mode}). Live state follows.`);
			await refreshState();
		} catch (error) {
			// 409 duplicate / 400 gate rejections surface as actionable text.
			fail(error);
			notice(error?.message ?? 'The start request was rejected.', 'eo-warn');
		} finally {
			busy = false;
			updateControlStates();
		}
	}

	async function cancelExecution() {
		if (!executionId) return;
		try {
			const result = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}/cancel`, { method: 'POST' });
			notice(result.cancelled ? 'Cancellation requested — state follows.' : (result.note ?? 'Already terminal — nothing to cancel.'));
			await refreshState();
		} catch (error) { fail(error); }
	}

	async function retryOneModule() {
		const moduleId = elements.retryModule?.value;
		if (!executionId || !moduleId) return;
		try {
			const result = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}/modules/${encodeURIComponent(moduleId)}/rerun`, { method: 'POST' });
			notice(`Rerun of ${moduleId} spawned as execution ${result.executionId ?? '—'} (selective, + required deps).`);
			if (result.executionId) executionId = result.executionId;
			await refreshState();
		} catch (error) { fail(error); notice(error?.message ?? 'Rerun rejected.', 'eo-warn'); }
	}

	async function rerunFailedModules() {
		if (!executionId) return;
		try {
			const result = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}/retry`, { method: 'POST' });
			notice(`Failed-only retry spawned (${(result.retried ?? []).join(', ')}) as execution ${result.executionId ?? '—'}.`);
			if (result.executionId) executionId = result.executionId;
			await refreshState();
		} catch (error) { fail(error); notice(error?.message ?? 'Retry rejected.', 'eo-warn'); }
	}

	// ── Dashboard (§16.4) ──

	function renderDashboard(model) {
		if (!elements.dashboard) return;
		if (!model) {
			elements.dashboard.hidden = true;
			if (elements.dashboardEmpty) {
				elements.dashboardEmpty.hidden = false;
				elements.dashboardEmpty.textContent = 'No execution selected yet — start one above or pick one from the per-run history.';
			}
			return;
		}
		elements.dashboard.hidden = false;
		if (elements.dashboardEmpty) elements.dashboardEmpty.hidden = true;

		if (elements.stateChip) {
			elements.stateChip.textContent = '';
			elements.stateChip.append(chip(model.overallState, STATE_TONES[model.overallState] ?? 'neutral'));
		}
		if (elements.executionLine) {
			elements.executionLine.textContent = `Execution ${model.executionId ?? '—'} · run ${model.runId ?? '—'} · ${model.live ? 'live' : 'restored'}${model.note ? ` · ${model.note}` : ''}${model.lastNote && model.lastNote !== model.note ? ` · ${model.lastNote}` : ''}`;
		}
		if (elements.progressLine) {
			elements.progressLine.textContent = model.progress
				? `Modules: ${model.progress.completedModules ?? 0}/${model.progress.totalModules ?? 0} (no invented percentage)`
				: 'Progress: not yet reported.';
		}
		if (elements.browserStatus) {
			elements.browserStatus.textContent = `Browser: ${model.browserConnection.status} — ${model.browserConnection.detail}`;
		}
		if (elements.countsLine) {
			elements.countsLine.textContent = `Findings: ${model.findingsCount} · Evidence: ${model.evidenceCount} · Retried modules: ${model.retriedModules} · Errors: ${model.errorCount}`;
		}
		if (elements.errorsList && model.errors.length) {
			elements.errorsList.textContent = '';
			for (const line of model.errors.slice(0, 10)) {
				const p = doc.createElement('li');
				p.textContent = line;
				elements.errorsList.append(p);
			}
			elements.errorsList.hidden = false;
		} else if (elements.errorsList) {
			elements.errorsList.hidden = true;
		}

		if (elements.resultTbody) {
			elements.resultTbody.textContent = '';
			for (const m of model.modules) {
				const row = doc.createElement('tr');
				row.append(textCell(m.moduleId, 'eo-col-id'));
				const statusCell = doc.createElement('td');
				statusCell.append(chip(m.status, RESULT_TONES[m.status] ?? 'neutral'));
				row.append(statusCell);
				row.append(textCell(m.durationMs == null ? '—' : `${(m.durationMs / 1000).toFixed(1)} s`));
				row.append(textCell(m.findingsCount == null ? '—' : String(m.findingsCount)));
				row.append(textCell(m.evidenceCount == null ? '—' : String(m.evidenceCount)));
				row.append(textCell(m.attempts > 1 ? `attempts: ${m.attempts}` : '—'));
				const reason = textCell(m.error ?? m.summary ?? '', 'eo-cell-reason');
				if (m.error) reason.title = m.error;
				row.append(reason);
				elements.resultTbody.append(row);
			}
			if (elements.resultEmpty) {
				elements.resultEmpty.hidden = model.modules.length > 0;
				elements.resultEmpty.textContent = model.modules.length ? '' : 'No module records for this execution yet.';
			}
		}
		updateControlStates();
	}

	async function refreshState() {
		if (!executionId) { renderDashboard(null); return; }
		try {
			const payload = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}`);
			state = payload;
			renderDashboard(dashboardModel(payload));
		} catch (error) {
			// 404 after a restart is honest: the local id is gone.
			notice(error?.message ?? 'State unavailable.', 'eo-warn');
			fail(error);
		}
	}

	// ── Event log + dependencies (§16.5 view controls) ──

	async function viewModuleLogs() {
		if (!executionId) return;
		try {
			const payload = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}/events?limit=100`);
			const events = payload.events ?? [];
			if (elements.logView) {
				elements.logView.hidden = false;
				elements.logView.textContent = events.length
					? events.map(e => `${e.eventId ?? ''} ${e.eventType ?? e.type ?? ''} ${e.at ?? ''} ${JSON.stringify(e.payload ?? e.data ?? {})}`.trim()).join('\n')
					: 'No events recorded (persistence may be unavailable in this deployment mode — honest limitation).';
			}
		} catch (error) { fail(error); }
	}

	function viewDependencies() {
		if (!elements.planView) return;
		elements.planView.hidden = false;
		const plan = state?.plan;
		if (!plan) {
			elements.planView.textContent = 'No plan recorded for this execution.';
			return;
		}
		elements.planView.textContent =
			`Requested: ${(plan.requested ?? 'full sweep').join ? plan.requested.join(', ') : (plan.requested ?? 'full sweep')}\n` +
			`Will execute: ${(plan.willExecute ?? []).join(', ')}\n` +
			`Waves: ${(plan.waves ?? []).map(w => `${w.mode} [${(w.moduleIds ?? []).join(', ')}]`).join(' → ') || '—'}`;
	}

	// ── External feed: SSE events forwarded by the host app ──

	/** The host forwards `edge-orchestration-*` events here (§16.4). */
	function onStreamEvent(event) {
		if (!event?.executionId) return;
		if (event.executionId !== executionId) {
			// Another execution for the same run became active — follow it.
			executionId = event.executionId;
		}
		void refreshState();
	}

	// ── Loading + binding ──

	async function load() {
		if (busy) return;
		busy = true;
		notice('Loading Edge module registry…');
		try {
			const payload = await api('/edge-orchestrations/modules');
			modulesById = new Map((payload.modules ?? []).map(m => [m.id, m]));
			registryLoaded = true;
			renderModules();
			notice(`${modulesById.size} module(s) in the registry (v${payload.registryVersion ?? '—'}).`);
			await refreshState();
		} catch (error) {
			notice(error?.message ?? 'The Edge orchestration surface is unavailable in this deployment mode.', 'eo-warn');
			fail(error);
		} finally {
			busy = false;
			updateControlStates();
		}
	}

	function bind() {
		doc.addEventListener('change', (event) => {
			const target = event.target;
			if (target?.classList?.contains('eo-module-check')) {
				toggleModule(target.dataset.moduleId, target.checked);
			}
		});
		// Config form fields re-evaluate control gating as they're typed —
		// otherwise Start stays disabled until an unrelated re-render.
		for (const field of [elements.runId, elements.targetUrl]) {
			field?.addEventListener?.('input', () => updateControlStates());
		}
		elements.mode?.addEventListener?.('change', () => updateControlStates());
		for (const [name, handler] of [
			['start', startExecution],
			['cancel', cancelExecution],
			['retryModule', retryOneModule],
			['rerunFailed', rerunFailedModules],
			['refresh', () => { void load(); }],
			['viewLogs', viewModuleLogs],
			['viewDependencies', viewDependencies],
			['viewFindings', () => toast('Findings surface in the run\'s QA evidence panel — the orchestration view links out, it does not duplicate it.')],
			['viewEvidence', () => toast('Evidence artifacts surface in the run\'s QA evidence panel with real images and masked metadata.')],
			['generateReport', async () => {
				if (!executionId) return;
				try {
					const report = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}/report`);
					renderReport(report);
					// Fetch the markdown form lazily for the download button.
					try {
						const md = await api(`/edge-orchestrations/${encodeURIComponent(executionId)}/report?format=markdown`);
						reportMarkdown = typeof md === 'string' ? md : null;
					} catch { reportMarkdown = null; /* honest: JSON report still rendered */ }
				} catch (error) { fail(error); notice(error?.message ?? 'Report not available yet.', 'eo-warn'); }
			}],
			['downloadReport', () => {
				if (!executionId) return;
				// The route sets Content-Disposition: attachment — navigate.
				const url = `/api/edge-orchestrations/${encodeURIComponent(executionId)}/report/download`;
				if (typeof doc?.createElement === 'function' && typeof doc?.body?.appendChild === 'function') {
					const a = doc.createElement('a');
					a.href = url; a.download = `edge-orchestration-${executionId}.md`;
					doc.body?.appendChild?.(a); a.click?.(); a.remove?.();
					return;
				}
				// Test environments without DOM: record intent.
				downloadRequested = url;
			}],
			['groupInspection', () => applyGroup('inspection-only')],
			['groupFull', () => applyGroup('full-sweep')],
			['groupFailed', () => applyGroup('failed-only')],
		]) {
			elements[name]?.addEventListener?.('click', handler);
		}
	}

	/** O8: render the 22-section consolidated report as readable sections. */
	function renderReport(report) {
		if (!elements.reportView) return;
		elements.reportView.hidden = true; // the raw JSON <pre> stays as fallback
		const host = elements.reportRender ?? elements.reportView;
		if (host) host.hidden = false;
		if (!host) return;
		// Reset + rebuild with textContent-only nodes (no HTML injection).
		host.textContent = '';
		if (!report || report.reportType !== 'edge-orchestration-consolidated') {
			host.textContent = typeof report === 'string' ? report : JSON.stringify(report, null, 2);
			return;
		}
		const header = doc.createElement('div');
		header.className = 'eo-report-header';
		header.textContent = `Edge Orchestration Report — ${report.executionId ?? '—'} · ${report.overallStatus ?? 'Unknown'} · ${report.sectionCount ?? 0} sections`;
		host.appendChild(header);
		for (const s of report.sections ?? []) {
			const block = doc.createElement('details');
			block.className = 'eo-report-section';
			const summary = doc.createElement('summary');
			summary.textContent = `${s.number}. ${s.title}`;
			block.appendChild(summary);
			const body = doc.createElement('dl');
			for (const [key, value] of Object.entries(s.body ?? {})) {
				if (value === null || value === undefined) continue;
				const k = doc.createElement('dt'); k.textContent = key; body.appendChild(k);
				const v = doc.createElement('dd');
				v.textContent = Array.isArray(value)
					? `${value.length} entr${value.length === 1 ? 'y' : 'ies'}: ${value.slice(0, 50).map(row => (typeof row === 'string' ? row : Object.entries(row ?? {}).filter(([, x]) => x !== null && x !== undefined && x !== false).map(([rk, rv]) => `${rk}=${typeof rv === 'object' ? JSON.stringify(rv) : String(rv)}`).join(' '))).join(' | ').slice(0, 4000)}`
					: (typeof value === 'object' ? JSON.stringify(value) : String(value));
				// O8 fix: render real evidence artifact URLs as <img>/links.
				if (Array.isArray(value)) {
					for (const row of value.slice(0, 50)) {
						if (!row || typeof row !== 'object') continue;
						const url = row.url ?? row.artifactUrl ?? row.artifact?.url;
						if (typeof url !== 'string' || !/^\/api\/sessions\/[^/]+\/artifacts\/ART-[A-Za-z0-9-]+$/.test(url)) continue;
						const kind = String(row.kind ?? row.artifact?.kind ?? row.type ?? '');
						if (/(image|screenshot|jpeg|jpg|png|webp)/i.test(kind)) {
							const img = doc.createElement('img');
							img.src = url;
							img.className = 'eo-report-evidence';
							img.alt = `Evidence artifact ${row.artifactId ?? url.split('/').pop()}`;
							img.loading = 'lazy';
							v.appendChild(img);
						} else {
							const link = doc.createElement('a');
							link.href = url;
							link.textContent = `Open artifact ${row.artifactId ?? url.split('/').pop()}`;
							link.className = 'eo-report-evidence-link';
							v.appendChild(link);
						}
					}
				}
				body.appendChild(v);
			}
			block.appendChild(body);
			host.appendChild(block);
		}
		// Metrics headline at the end (section 22 body carries them).
		const metrics = report.metrics;
		if (metrics) {
			const m = doc.createElement('div');
			m.className = 'eo-report-metrics';
			m.textContent = `Modules ${metrics.executed ?? 0}/${metrics.registered ?? 0} executed · findings ${metrics.findings ?? 0} (confirmed ${metrics.confirmedDefects ?? 0}) · generated ${metrics.testsGenerated ?? 0}/executed ${metrics.testsExecuted ?? 0} · evidence ${metrics.evidenceFiles ?? 0}`;
			host.appendChild(m);
		}
		// Report exists → the download control becomes usable.
		if (elements.downloadReport) elements.downloadReport.disabled = false;
	}

	return { load, bind, onStreamEvent, refreshState, readConfig, renderReport, __internals: { get reportMarkdown() { return reportMarkdown; }, get downloadRequested() { return downloadRequested; } } };
}
