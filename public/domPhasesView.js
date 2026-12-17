/**
 * DOM Phases — the centralized DOM Phase Execution Controller view
 * (DOM Phase Execution Controller, Phase D · #23203; Edge track switcher
 * · Prompt 01 / #24340).
 *
 * One view, two tracks: the Safari tab (default, unchanged) reads
 * /api/dom-phases; the Edge tab reads /api/dom-phases/edge — the same
 * controller and honesty contract, a different phase catalog (14 Edge DOM
 * phases). Per-row actions are REAL API-backed operations only — no
 * placeholder buttons: Execute · Validate · Resume · Retry · Cancel ·
 * Details. A right-side drawer shows execution history (append-only),
 * per-execution steps, test summary, evidence references and the final
 * report. Safari-specific drawer detail sections (inspection / snapshots /
 * a11y / interactions) render ONLY on the Safari track.
 *
 * HONESTY CONTRACT (mirrors the controller's):
 * - Only real data returned by the API is rendered. A phase that has never
 *   executed shows "—" and Not Started, never an invented timestamp.
 * - 409 duplicate/locked responses surface as their actionable server
 *   message (e.g. "another execution for phase 5 is already in progress").
 * - Browser-connection phases honestly show "Environment Unavailable" until
 *   the Safari WebDriver endpoint / real Edge binary is available.
 * - Mutating buttons render for every role; read-only roles get a notice and
 *   the server's 403 remains the enforcement point (defense in depth).
 * - No tab, action or refresh ever starts the "next" phase or auto-executes
 *   anything (EPC-020 at the UI surface).
 * - Every rendered string goes through textContent; no HTML injection.
 */

const EXECUTION_ROLES = ['owner', 'admin', 'developer'];

const TRACKS = Object.freeze([
	{ id: 'safari', label: 'Safari', basePath: '/dom-phases' },
	{ id: 'edge', label: 'Edge', basePath: '/dom-phases/edge' }
]);

const SUB_TONES = Object.freeze({
	'Not Started': 'neutral',
	'In Progress': 'active',
	'Completed': 'pass',
	'Verified': 'pass',
	Failed: 'fail',
	Blocked: 'gap',
	'Requires Revalidation': 'gap',
	'N/A': 'neutral'
});

const PRIMARY_TONES = Object.freeze({
	'Not Started': 'neutral',
	'In Progress': 'active',
	Completed: 'pass',
	Failed: 'fail',
	Blocked: 'gap',
	'Requires Revalidation': 'gap'
});

const SUB_FIELDS = Object.freeze([
	['implementationStatus', 'Impl'],
	['integrationStatus', 'Intg'],
	['testingStatus', 'Test']
]);

const EXEC_STATUS_TONES = Object.freeze({
	'In Progress': 'active',
	Completed: 'pass',
	Failed: 'fail',
	Blocked: 'gap',
	Cancelled: 'neutral',
	'Stopped (completed steps)': 'pass'
});

function canExecute(role) {
	return EXECUTION_ROLES.includes(role);
}

function fmtTimestamp(value) {
	if (!value) return '—';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '—';
	return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtDuration(ms) {
	if (typeof ms !== 'number' || ms < 0) return '—';
	if (ms < 1000) return `${ms}ms`;
	const seconds = Math.round(ms / 100) / 10;
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds % 60);
	if (minutes < 60) return `${minutes}m ${rest}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

export function createDomPhasesView({
	documentRef = globalThis.document,
	elements,
	api,
	toast,
	fail,
	role,
	onTrackChange
}) {
	const doc = documentRef;
	let phases = [];
	let busy = false;
	let track = TRACKS[0]; // default: Safari — existing users see no change

	/** Track-aware API base (Safari: /dom-phases; Edge: /dom-phases/edge). */
	function basePath() {
		return track.basePath;
	}

	/** The tabs the view exposes (Safari first — the default track). */
	function trackTabs() {
		return TRACKS;
	}

	function chip(label, tone, extraClass = '') {
		const node = doc.createElement('span');
		node.className = `status-chip chip-tone-${tone}${extraClass ? ` ${extraClass}` : ''}`;
		node.textContent = label;
		return node;
	}

	/** Three tiny sub-status chips (Impl/Intg/Test) + primary status chip. */
	function statusCell(phase) {
		const cell = doc.createElement('td');
		cell.className = 'dp-col-status';
		const primary = chip(phase.primaryStatus ?? 'Not Started', PRIMARY_TONES[phase.primaryStatus] ?? 'neutral', 'dp-chip-primary');
		cell.append(primary);
		const subs = doc.createElement('span');
		subs.className = 'dp-sub-chips';
		for (const [key, label] of SUB_FIELDS) {
			const value = phase[key] ?? 'Not Started';
			const node = chip(`${label} ${value}`, SUB_TONES[value] ?? 'neutral', 'dp-chip-sub');
			subs.append(node);
		}
		cell.append(subs);
		return cell;
	}

	function dependencyCell(phase) {
		const cell = doc.createElement('td');
		cell.className = 'dp-col-deps';
		const value = phase.dependencyStatus;
		if (!value) {
			cell.append(chip('—', 'neutral'));
			return cell;
		}
		// Controller emits the bare status (Satisfied / Missing / …); the UI
		// renders the dependency vocabulary prefix.
		const label = value.startsWith('Dependency ') ? value : `Dependency ${value}`;
		const tone = value === 'Satisfied' ? 'pass'
			: value === 'Requires Revalidation' || value === 'Incomplete' ? 'gap'
			: value === 'Failed' ? 'fail'
			: value === 'Environment Unavailable' || value === 'Missing' ? 'gap'
			: 'neutral';
		cell.append(chip(label, tone));
		const reasons = Array.isArray(phase.dependencyBlockedReasons) ? phase.dependencyBlockedReasons.filter(Boolean).slice(0, 2) : [];
		if (reasons.length) {
			const note = doc.createElement('small');
			note.className = 'dp-dep-reason';
			note.textContent = reasons.join(' · ');
			cell.append(note);
		}
		return cell;
	}

	function actionsCell(phase) {
		const cell = doc.createElement('td');
		cell.className = 'dp-col-actions';
		const execute = () => void act(phase, 'execute', 'Executing');
		const button = (label, kind, onClick, { disabled = false } = {}) => {
			const node = doc.createElement('button');
			node.type = 'button';
			node.className = `btn ${kind} btn-sm`;
			node.textContent = label;
			node.disabled = disabled;
			node.addEventListener('click', onClick);
			return node;
		};
		cell.append(button('Execute', 'btn-primary', execute));
		cell.append(button('Validate', 'btn-ghost', () => void act(phase, 'validate', 'Validating')));
		cell.append(button('Resume', 'btn-ghost', () => void act(phase, 'resume', 'Resuming'), { disabled: phase.primaryStatus !== 'In Progress' && phase.primaryStatus !== 'Failed' }));
		cell.append(button('Retry', 'btn-ghost', () => void act(phase, 'retry', 'Retrying'), { disabled: phase.primaryStatus !== 'Failed' }));
		cell.append(button('Cancel', 'btn-ghost', () => void act(phase, 'cancel', 'Cancelling'), { disabled: phase.primaryStatus !== 'In Progress' }));
		cell.append(button('Details', 'btn-ghost', () => void openDrawer(phase)));
		return cell;
	}

	function rowFor(phase) {
		const row = doc.createElement('tr');
		row.className = 'dp-row';
		row.dataset.phase = String(phase.phaseNumber);
		const number = doc.createElement('td');
		number.className = 'dp-col-number';
		number.textContent = String(phase.phaseNumber).padStart(2, '0');
		row.append(number);
		const name = doc.createElement('td');
		name.className = 'dp-col-name';
		const nameStrong = doc.createElement('strong');
		nameStrong.textContent = phase.phaseName ?? `Phase ${phase.phaseNumber}`;
		name.append(nameStrong);
		if (phase.phaseDescription) {
			const desc = doc.createElement('small');
			desc.className = 'dp-name-desc';
			desc.textContent = String(phase.phaseDescription).slice(0, 120);
			name.append(desc);
		}
		row.append(name);
		row.append(statusCell(phase));
		row.append(dependencyCell(phase));
		const last = doc.createElement('td');
		last.className = 'dp-col-last';
		last.textContent = fmtTimestamp(phase.lastUpdatedAt ?? phase.lastSuccessfulValidation);
		row.append(last);
		const duration = doc.createElement('td');
		duration.className = 'dp-col-duration';
		duration.textContent = fmtDuration(phase.lastExecutionDurationMs ?? phase.durationMs);
		row.append(duration);
		const issues = doc.createElement('td');
		issues.className = 'dp-col-issues';
		issues.textContent = String(phase.knownIssues?.length ?? 0);
		row.append(issues);
		row.append(actionsCell(phase));
		return row;
	}

	function renderSummary() {
		if (!elements.summary) return;
		const completed = phases.filter(p => p.primaryStatus === 'Completed').length;
		const inProgress = phases.filter(p => p.primaryStatus === 'In Progress').length;
		const blocked = phases.filter(p => p.primaryStatus === 'Blocked').length;
		elements.summary.textContent = `${completed} completed · ${inProgress} in progress · ${blocked} blocked · ${phases.length} total`;
	}

	function render() {
		if (!elements.tbody || !elements.empty || !elements.table) return;
		renderTabs();
		elements.tbody.replaceChildren();
		if (!phases.length) {
			elements.table.hidden = true;
			elements.empty.hidden = false;
			elements.empty.textContent = 'No phases registered. The phase catalog is served by the DOM Phase Execution Controller.';
			return;
		}
		elements.table.hidden = false;
		elements.empty.hidden = true;
		for (const phase of phases) elements.tbody.append(rowFor(phase));
		// Mutating actions only for execution roles — the server still gates.
		// Never clear elements.notice here: act() sets its result message
		// BEFORE the reload below, and wiping it would hide the outcome.
		if (elements.notice && !canExecute(role?.()) && !elements.notice.textContent) {
			elements.notice.textContent = 'You are in a read-only role: phase execution is disabled (owner, admin or developer required).';
		}
		renderSummary();
	}

	/** Track tabs (Safari | Edge): aria-current marks the visible track. */
	function renderTabs() {
		if (!elements.trackTabs) return;
		elements.trackTabs.replaceChildren();
		for (const candidate of TRACKS) {
			const button = doc.createElement('button');
			button.type = 'button';
			button.className = `dp-tab${candidate.id === track.id ? ' dp-tab-active' : ''}`;
			button.textContent = `${candidate.label} phases`;
			if (candidate.id === track.id) button.setAttribute('aria-current', 'true');
			button.addEventListener('click', () => { void selectTrack(candidate.id).catch(fail); });
			elements.trackTabs.append(button);
		}
	}

	async function load() {
		const payload = await api(basePath());
		phases = payload.phases ?? [];
		render();
	}

	/**
	 * Switches the visible track (Safari | Edge) and reloads — a pure read
	 * + re-render. Switching tracks never executes, validates or resumes
	 * anything (EPC-020): it only changes which catalog the table shows.
	 */
	async function selectTrack(trackId) {
		const next = TRACKS.find(candidate => candidate.id === trackId);
		if (!next || next.id === track.id) return;
		track = next;
		if (elements.notice) elements.notice.textContent = '';
		phases = [];
		render();
		if (typeof onTrackChange === 'function') onTrackChange(track.id);
		await load();
	}

	/**
	 * Runs one mutating action against the real API. The controller's 409
	 * (duplicate/locked/blocked) carries an actionable message that is shown
	 * verbatim in the result strip — never a generic "error".
	 */
	async function act(phase, action, verb) {
		if (busy) return;
		busy = true;
		if (elements.notice) elements.notice.textContent = `${verb} phase ${phase.phaseNumber} (${phase.phaseName})…`;
		try {
			const result = await api(`${basePath()}/${phase.phaseNumber}/${action}`, { method: 'POST', body: JSON.stringify({}) });
			const outcome = result?.report?.outcome ?? result?.status ?? result?.dependencyReport?.overallDependencyStatus ?? 'done';
			if (elements.notice) elements.notice.textContent = `Phase ${phase.phaseNumber} ${action}: ${outcome}.`;
			const executionId = result?.execution?.executionId;
			if (executionId && elements.notice) elements.notice.textContent += ` Execution ${executionId}.`;
			await load();
			// History is visible via the Details drawer; no auto-open after
			// an action (the notice already reports the outcome + executionId).

		} catch (error) {
			// 409s carry the controller's actionable reason verbatim.
			if (elements.notice) elements.notice.textContent = error instanceof Error ? error.message : String(error);
			fail(error);
		} finally {
			busy = false;
		}
	}

	/** ── Drawer: execution history for one phase (append-only log). ── */
	async function openDrawer(phase) {
		const payload = await api(`${basePath()}/${phase.phaseNumber}/executions?limit=50`);
		const executions = payload.executions ?? [];
		if (!elements.drawer || !elements.drawerBody) return;
		elements.drawerBody.replaceChildren();
		const head = doc.createElement('h3');
		head.textContent = `Phase ${phase.phaseNumber} — ${phase.phaseName ?? ''}`;
		elements.drawerBody.append(head);
		const meta = doc.createElement('p');
		meta.className = 'dp-drawer-meta subtle';
		const deps = Array.isArray(phase.dependencies) ? phase.dependencies.join(', ') : '—';
		const lastError = phase.lastError ? String(phase.lastError).slice(0, 200) : null;
		meta.textContent = `Dependencies: ${deps || 'none'} · Retry count: ${phase.retryCount ?? 0}${lastError ? ` · Last error: ${lastError}` : ''}`;
		elements.drawerBody.append(meta);
		// Safari-track detail sections (inspection / snapshots / a11y /
		// interactions) call /safari/* APIs that only exist for the Safari
		// roadmap — on the Edge track they are simply not rendered (the Edge
		// phases' own execution records carry their detail).
		const safariTrack = track.id === 'safari';
		// Edge Phase 4 (#24458): shadow/iframe/navigation inspection report
		// fed by the REAL /api/edge/inspections/phase4 endpoint — honest
		// empty state when no inspection has run (never fabricated).
		if (track.id === 'edge' && phase.phaseNumber === 4) await renderEdgePhase4Section(elements.drawerBody);
		// Edge Phase 6 (#24484): CSS & layout analysis summary from the REAL
		// /api/edge/inspections/phase6 endpoint — honest empty state when no
		// analysis has run (never fabricated metrics). Full detail lives in
		// the Edge CSS & Layout view.
		if (track.id === 'edge' && phase.phaseNumber === 6) await renderEdgePhase6Section(elements.drawerBody);
		// Edge Phase 7 (#24487): accessibility analysis summary from the REAL
		// /api/edge/inspections/phase7 endpoint — honest empty state when no
		// scan has run (never fabricated metrics). Full detail lives in the
		// Edge Accessibility view.
		if (track.id === 'edge' && phase.phaseNumber === 7) await renderEdgePhase7Section(elements.drawerBody);
		// Edge Phase 8 (#24494): interaction testing summary from the REAL
		// /api/edge/interactions/runs endpoint — run statuses, step counts,
		// failure classification and app-vs-automation split; honest empty
		// state when no Edge interaction run is on record.
		if (track.id === 'edge' && phase.phaseNumber === 8) await renderEdgePhase8Section(elements.drawerBody);
		// Phase 3 (DOM inspection): real inspection data from the Safari
		// inspection API — honest empty state when nothing has executed.
		if (safariTrack && phase.phaseNumber === 3) await renderInspectionSection(elements.drawerBody);
		// Phase 4 (advanced shadow/iframe/navigation inspection): Phase 04
		// report data — hierarchy, shadow hosts, frames, navigation, changes.
		if (safariTrack && phase.phaseNumber === 4) await renderPhase4Section(elements.drawerBody);
		// Phase 5 (DOM snapshot & change detection): stored snapshots and
		// diff summaries from the snapshot API — honest empty state when no
		// Safari snapshot run is on record.
		if (safariTrack && phase.phaseNumber === 5) await renderPhase5Section(elements.drawerBody);
		// Phase 7 (accessibility analysis): scan report, severity summary,
		// check statuses (Passed/Failed/Needs Manual Review) from the Safari
		// a11y API — honest empty state when nothing has executed.
		if (safariTrack && phase.phaseNumber === 7) await renderPhase7Section(elements.drawerBody);
		// Phase 8 (interaction testing): stored interaction runs with step
		// statuses, failure classification and app-vs-automation split —
		// honest empty state when no Safari interaction run is on record.
		if (safariTrack && phase.phaseNumber === 8) await renderPhase8Section(elements.drawerBody);
		if (!executions.length) {
			const empty = doc.createElement('p');
			empty.className = 'dp-drawer-empty';
			empty.textContent = 'No executions recorded yet for this phase.';
			elements.drawerBody.append(empty);
		}
		for (const execution of executions) renderExecutionBlock(elements.drawerBody, execution);
		if (elements.drawer && typeof elements.drawer.showModal === 'function') {
			try { elements.drawer.showModal(); } catch { /* non-modal fallback below */ }
		} else if (elements.drawer) {
			elements.drawer.hidden = false;
		}
	}

	/**
	 * Phase 3 detail: Safari DOM inspection summary, restriction ledger and
	 * first page of element records — fed ONLY by the real API; honest empty
	 * state ('—' / not executed) when no Safari inspection is on record.
	 * Errors render verbatim (the API's honest reasons, never fabricated).
	 */
	async function renderInspectionSection(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Safari DOM inspection';
		section.append(title);
		try {
			const summary = await api('/safari/dom-inspection');
			if (!summary?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = summary?.reason ? `No inspection on record — ${summary.reason}` : 'No Safari inspection on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			const info = summary.inspection ?? {};
			const stats = doc.createElement('p');
			stats.className = 'dp-drawer-meta';
			stats.textContent = `Inspection ${info.inspectionId ?? '—'} · ${info.documentUrl ?? '—'} · ${fmtTimestamp(info.extractedAt)} · elements: ${info.elementCount ?? '—'} · restrictions: ${info.restrictionCount ?? '—'} · status: ${info.summary?.inspectionStatus ?? '—'}`;
			section.append(stats);
			if (info.selectorSummary) {
				const selectors = doc.createElement('p');
				selectors.className = 'dp-drawer-meta subtle';
				const parts = Object.entries(info.selectorSummary).map(([status, count]) => `${status}: ${count}`);
				selectors.textContent = `Selectors — ${parts.join(' · ')}`;
				section.append(selectors);
			}
			const restrictions = await api('/safari/dom-inspection/restrictions');
			if (restrictions?.executed && Array.isArray(restrictions.restrictions) && restrictions.restrictions.length) {
				const ledgerTitle = doc.createElement('p');
				ledgerTitle.textContent = 'Restrictions (honest ledger — never skipped):';
				section.append(ledgerTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-restriction-list';
				for (const restriction of restrictions.restrictions.slice(0, 20)) {
					const item = doc.createElement('li');
					item.textContent = `${restriction.contextId ?? restriction.frame ?? 'context'} — ${restriction.reason ?? 'restricted'}`;
					list.append(item);
				}
				if (restrictions.restrictions.length > 20) {
					const more = doc.createElement('li');
					more.textContent = `… ${restrictions.restrictions.length - 20} more`;
					list.append(more);
				}
				section.append(list);
			}
			const elementsPayload = await api('/safari/dom-inspection/elements?page=1&pageSize=10');
			if (elementsPayload?.executed && Array.isArray(elementsPayload.elements) && elementsPayload.elements.length) {
				const elementsTitle = doc.createElement('p');
				elementsTitle.textContent = `Element records (first ${elementsPayload.elements.length} of ${elementsPayload.total ?? elementsPayload.elements.length}):`;
				section.append(elementsTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-element-list';
				for (const record of elementsPayload.elements) {
					const item = doc.createElement('li');
					const combined = record.selectorStatuses?.combined ?? '';
					const selector = record.cssSelector ?? '';
					const selectorPart = combined || selector;
					item.textContent = `${record.elementId ?? '—'} ${record.tagName ?? ''}${selectorPart ? ` — ${selectorPart}` : ''} (${record.inspectionStatus ?? '—'})`;
					list.append(item);
				}
				section.append(list);
			}
		} catch (error) {
			const errorLine = doc.createElement('p');
			errorLine.className = 'dp-execution-error';
			errorLine.textContent = `Inspection data unavailable: ${error instanceof Error ? error.message : String(error)}`;
			section.append(errorLine);
		}
		container.append(section);
	}

	/**
	 * Phase 4 detail: Safari advanced inspection report — hierarchy tree,
	 * shadow hosts, frame results, navigation history, change ledger — fed
	 * ONLY by the real /api/safari/dom-inspection/phase4 endpoints; honest
	 * empty state ('not executed') when no Phase 04 inspection is on record.
	 * Errors render verbatim (the API's honest reasons, never fabricated).
	 */
	async function renderPhase4Section(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Safari advanced inspection (Phase 04)';
		section.append(title);
		try {
			const report = await api('/safari/dom-inspection/phase4');
			if (!report?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = report?.reason ? `No Phase 04 inspection on record — ${report.reason}` : 'No Safari Phase 04 inspection on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			const phase4 = report.phase4 ?? {};
			const stats = doc.createElement('p');
			stats.className = 'dp-drawer-meta';
			stats.textContent = `Inspection ${report.inspectionId ?? '—'} · ${report.documentUrl ?? '—'} · ${fmtTimestamp(report.extractedAt)}`;
			section.append(stats);
			// Hierarchy tree (§2.9 shape).
			const hierarchy = phase4.hierarchy;
			if (hierarchy?.tree) {
				const treeTitle = doc.createElement('p');
				treeTitle.textContent = `Document hierarchy (${hierarchy.nodeCount ?? 0} nodes${hierarchy.truncated ? ', truncated' : ''}${hierarchy.danglingReferences ? `, ${hierarchy.danglingReferences} dangling` : ''}):`;
				section.append(treeTitle);
				const pre = doc.createElement('pre');
				pre.className = 'dp-hierarchy-tree';
				pre.textContent = hierarchy.tree;
				section.append(pre);
			}
			// Shadow DOM hosts.
			const shadow = phase4.shadowDom;
			if (shadow && (shadow.hosts?.length || shadow.closedBoundaries?.length)) {
				const shadowTitle = doc.createElement('p');
				shadowTitle.textContent = `Shadow DOM — ${shadow.hosts?.length ?? 0} open host(s), ${shadow.closedBoundaries?.length ?? 0} closed boundary(ies) reported without access:`;
				section.append(shadowTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-restriction-list';
				for (const host of (shadow.hosts ?? []).slice(0, 10)) {
					const item = doc.createElement('li');
					item.textContent = `${host.tagName ?? host.hostElementId ?? 'host'} (${host.status ?? '—'}${host.elementCount != null ? `, ${host.elementCount} elements` : ''})`;
					list.append(item);
				}
				section.append(list);
			}
			// Frame results.
			const frames = phase4.frames;
			if (frames && (frames.results?.length || frames.summary)) {
				const framesTitle = doc.createElement('p');
				const inspected = frames.results?.filter(f => f.accessStatus === 'inspected').length ?? 0;
				framesTitle.textContent = `Frames — ${frames.results?.length ?? 0} detected, ${inspected} inspected (cross-origin and failed frames recorded honestly):`;
				section.append(framesTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-restriction-list';
				for (const frame of (frames.results ?? []).slice(0, 10)) {
					const item = doc.createElement('li');
					item.textContent = `${frame.frameId ?? '—'} — ${frame.accessStatus ?? '—'}${frame.elementCount != null ? ` (${frame.elementCount} elements)` : ''}`;
					list.append(item);
				}
				section.append(list);
			}
			// Navigation history.
			const navigation = phase4.navigation;
			if (navigation?.eventCount) {
				const navTitle = doc.createElement('p');
				navTitle.textContent = `Navigation — ${navigation.eventCount} event(s) from ${navigation.initialUrl ?? '—'} to ${navigation.finalUrl ?? '—'}:`;
				section.append(navTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-restriction-list';
				for (const event of (navigation.events ?? []).slice(0, 10)) {
					const item = doc.createElement('li');
					item.textContent = `${event.type ?? event.kind ?? 'event'} — ${event.url ?? ''} ${fmtTimestamp(event.at)}`;
					list.append(item);
				}
				section.append(list);
				if (Array.isArray(navigation.limitations) && navigation.limitations.length) {
					const limits = doc.createElement('p');
					limits.className = 'dp-drawer-meta subtle';
					limits.textContent = `Monitoring limits: ${navigation.limitations.join(' · ')}`;
					section.append(limits);
				}
			}
			// Change ledger.
			const changes = phase4.changes;
			if (changes?.eventCount) {
				const changeTitle = doc.createElement('p');
				const counts = Object.entries(changes.counts ?? {}).map(([kind, count]) => `${kind}: ${count}`).join(' · ');
				changeTitle.textContent = `Dynamic changes — ${changes.eventCount} event(s)${counts ? ` (${counts})` : ''}:`;
				section.append(changeTitle);
			}
		} catch (error) {
			const errorLine = doc.createElement('p');
			errorLine.className = 'dp-execution-error';
			errorLine.textContent = `Phase 04 data unavailable: ${error instanceof Error ? error.message : String(error)}`;
			section.append(errorLine);
		}
		container.append(section);
	}

	/**
	 * Edge Phase 4 detail (#24458): shadow DOM / iframe / navigation
	 * inspection report — fed ONLY by the real /api/edge/inspections/phase4
	 * endpoint (real Microsoft Edge sessions). Honest empty state ('not
	 * executed') when no inspection has run. Cross-origin blocks and closed
	 * shadow roots render as explicit boundaries (browser security facts,
	 * never application defects). Errors render verbatim.
	 */
	/** Edge Phase 6 (#24484): CSS & layout analysis summary (drawer). */
	async function renderEdgePhase6Section(container) {		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Edge CSS & layout analysis (Phase 06)';
		section.append(title);
		try {
			const report = await api('/edge/inspections/phase6');
			if (!report?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = report?.reason ? `No Edge Phase 06 layout analysis on record — ${report.reason}` : 'No Edge Phase 06 layout analysis on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			const analysis = report.analysis ?? {};
			const summary = analysis.summary ?? {};
			const meta = doc.createElement('p');
			meta.className = 'dp-drawer-meta';
			meta.textContent = `Analysis ${analysis.inspectionId ?? '—'} · status ${analysis.status ?? '—'} · ${fmtTimestamp(analysis.finishedAt)} · ${(analysis.url ?? analysis.sessionId) ?? '—'}`;
			section.append(meta);
			const line = doc.createElement('p');
			line.className = 'dp-drawer-meta';
			const parts = [
				`elements: ${summary.elements ?? 0}`,
				`CSS properties: ${summary.properties ?? 0}`,
				`findings: ${summary.findings ?? 0}`,
				`defects: ${summary.defects ?? 0}`,
			];
			const shift = analysis.layoutShift;
			if (shift && typeof shift === 'object') parts.push(`layout shift events: ${shift.events ?? 0}${typeof shift.cls === 'number' ? ` (CLS ${shift.cls})` : ''}`);
			const responsive = analysis.responsive;
			if (responsive && typeof responsive === 'object') parts.push(`responsive viewports: ${responsive.viewports?.length ?? responsive.count ?? 0}`);
			line.textContent = parts.join(' · ');
			section.append(line);
			const note = doc.createElement('p');
			note.className = 'dp-restriction-list';
			note.textContent = 'Full detail (findings, screenshots, per-viewport results) lives in the Edge CSS & Layout Analysis view on the Edge track.';
			section.append(note);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'phase 6 report unavailable');
			const err = doc.createElement('p');
			err.className = 'dp-drawer-empty';
			err.textContent = `Edge Phase 06 report unavailable: ${detail}`;
			section.append(err);
		}
		container.append(section);
	}

	/** Edge Phase 7 (#24487): accessibility analysis summary (drawer). */
	async function renderEdgePhase7Section(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Edge accessibility analysis (Phase 07)';
		section.append(title);
		try {
			const report = await api('/edge/inspections/phase7');
			if (!report?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = report?.reason ? `No Edge Phase 07 a11y scan on record — ${report.reason}` : 'No Edge Phase 07 a11y scan on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			const scan = report.scan ?? {};
			const summary = scan.summary ?? {};
			const meta = doc.createElement('p');
			meta.className = 'dp-drawer-meta';
			meta.textContent = `Scan ${scan.inspectionId ?? '—'} · mode ${scan.mode ?? '—'} · status ${scan.status ?? '—'} · ${fmtTimestamp(scan.finishedAt)} · ${(scan.url ?? scan.sessionId) ?? '—'}`;
			section.append(meta);
			const line = doc.createElement('p');
			line.className = 'dp-drawer-meta';
			const parts = [
				`findings: ${summary.findings ?? 0}`,
				`WCAG violations: ${summary.wcagViolations ?? 0} (criteria ${summary.wcagCriteriaCount ?? 0})`,
			];
			const checks = summary.checks;
			if (checks && typeof checks === 'object') {
				parts.push(`checks: ${checks.passed ?? checks.completed ?? 0}/${checks.total ?? 0} completed, ${checks.skipped ?? 0} skipped, ${checks.blocked ?? 0} blocked (skipped/blocked never counted as passed)`);
			}
			line.textContent = parts.join(' · ');
			section.append(line);
			const bySeverity = summary.bySeverity;
			if (bySeverity && typeof bySeverity === 'object') {
				const severity = doc.createElement('p');
				severity.className = 'dp-drawer-meta';
				severity.textContent = `severity: ${Object.entries(bySeverity).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`;
				section.append(severity);
			}
			const tree = scan.treeCapability;
			if (tree && typeof tree === 'object') {
				const treeLine = doc.createElement('p');
				treeLine.className = 'dp-restriction-list';
				treeLine.textContent = `a11y tree: CDP ${tree.cdpAxTree ?? 'not-requested'} · ariaSnapshot ${tree.ariaSnapshot ?? 'not-requested'}${tree.supported ? '' : ' (unsupported — reported honestly, never simulated)'}`;
				section.append(treeLine);
			}
			const note = doc.createElement('p');
			note.className = 'dp-restriction-list';
			note.textContent = 'Full detail (findings, screenshots, WCAG mappings, per-check rerun) lives in the Edge Accessibility Analysis view on the Edge track.';
			section.append(note);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'phase 7 report unavailable');
			const err = doc.createElement('p');
			err.className = 'dp-drawer-empty';
			err.textContent = `Edge Phase 07 report unavailable: ${detail}`;
			section.append(err);
		}
		container.append(section);
	}

	/** Edge Phase 8 (#24494): interaction testing summary (drawer). */
	async function renderEdgePhase8Section(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Edge interaction testing (Phase 08)';
		section.append(title);
		try {
			const result = await api('/edge/interactions/runs');
			const runs = result?.runs ?? [];
			if (!runs.length) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = 'No Edge interaction run on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			for (const run of runs.slice(0, 5)) {
				const meta = doc.createElement('p');
				meta.className = 'dp-drawer-meta';
				meta.textContent = `Run ${run.runId} · mode ${run.mode ?? '—'} · status ${run.status ?? '—'} · steps ${run.total ?? 0} · ${fmtTimestamp(run.startedAt)} · ${run.browser?.browser ?? 'Microsoft Edge'}${run.browser?.version ? ` ${run.browser.version}` : ''}`;
				section.append(meta);
				// Step-status list (real statuses only — Passed/Failed/Blocked/
				// Skipped/Inconclusive/Not Supported; no fabricated rows).
				const detail = await api(`/edge/interactions/runs/${encodeURIComponent(run.runId)}`).catch(() => null);
				const stepRecords = detail?.report?.stepRecords ?? [];
				if (stepRecords.length) {
					const list = doc.createElement('ul');
					list.className = 'dp-step-list';
					for (const record of stepRecords.slice(0, 25)) {
						const item = doc.createElement('li');
						item.className = `dp-step dp-step-${String(record.status ?? 'unknown').toLowerCase()}`;
						const verdict = record.status ?? 'unknown';
						const reason = record.reason ? String(record.reason).slice(0, 180) : '';
						item.textContent = `${verdict} — ${record.testCaseId ?? 'unnamed step'}${reason ? `: ${reason}` : ''}`;
						list.append(item);
					}
					section.append(list);
				}
				const summary = detail?.report?.summary;
				if (summary) {
					const line = doc.createElement('p');
					line.className = 'dp-drawer-meta';
					const failures = summary.failures ?? {};
					const parts = [
						`total: ${summary.total ?? 0}`,
						`app defects: ${failures.appDefects ?? 0}`,
						`automation failures: ${failures.automationFailures ?? 0}`,
					];
					line.textContent = parts.join(' · ');
					section.append(line);
				}
			}
			const note = doc.createElement('p');
			note.className = 'dp-restriction-list';
			note.textContent = 'Interaction runs execute against a real Microsoft Edge session (channel "msedge"); steps are Passed only when the expected observable outcome was observed. Screenshots are evidence, never proof.';
			section.append(note);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'interaction runs unavailable');
			const err = doc.createElement('p');
			err.className = 'dp-drawer-empty';
			err.textContent = `Edge interaction runs unavailable: ${detail}`;
			section.append(err);
		}
		container.append(section);
	}

	async function renderEdgePhase4Section(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Edge shadow DOM, iframes & navigation (Phase 04)';
		section.append(title);
		try {
			const report = await api('/edge/inspections/phase4');
			if (!report?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = report?.reason ? `No Edge Phase 04 inspection on record — ${report.reason}` : 'No Edge Phase 04 inspection on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			const meta = doc.createElement('p');
			meta.className = 'dp-drawer-meta';
			meta.textContent = `Inspection ${report.inspectionId ?? '—'} · status ${report.status ?? '—'} · ${fmtTimestamp(report.extractedAt)} · ${report.documentUrl ?? '—'}`;
			section.append(meta);
			const phase4 = report.phase4 ?? {};

			// Unified hierarchy counts + scope statuses.
			const hierarchy = phase4.hierarchy;
			if (hierarchy) {
				const counts = hierarchy.counts ?? {};
				const parts = [];
				for (const [label, value] of [
					['nodes', counts.totalNodes], ['shadow hosts', counts.shadowHosts],
					['shadow elements', counts.shadowElements], ['closed boundaries', counts.closedShadowBoundaries],
					['frames', counts.totalFrames], ['inspected frames', counts.inspectedFrames],
					['blocked frames', counts.blockedFrames], ['inaccessible boundaries', counts.inaccessibleBoundaries],
					['partial scopes', counts.partialScopes],
				]) {
					if (value !== undefined && value !== null) parts.push(`${label}: ${value}`);
				}
				if (parts.length) {
					const line = doc.createElement('p');
					line.className = 'dp-drawer-meta';
					line.textContent = `Unified hierarchy — ${parts.join(' · ')}`;
					section.append(line);
				}
				// Expandable tree view (real node data only; boundaries show
				// their honest INACCESSIBLE / BLOCKED statuses).
				const tree = hierarchy.tree;
				if (Array.isArray(tree) && tree.length) {
					const treeView = renderEdgeHierarchyTree(tree);
					if (treeView) section.append(treeView);
				}
				if (hierarchy.status && typeof hierarchy.status === 'object' && Array.isArray(hierarchy.status.reasons) && hierarchy.status.reasons.length) {
					const reasons = doc.createElement('p');
					reasons.className = 'dp-restriction-list';
					reasons.textContent = `Scope notes: ${hierarchy.status.reasons.join(' · ').slice(0, 400)}`;
					section.append(reasons);
				}
			}

			// Shadow DOM summary.
			const shadow = phase4.shadowDom;
			if (shadow?.counts) {
				const line = doc.createElement('p');
				line.className = 'dp-drawer-meta';
				const sc = shadow.counts;
				line.textContent = `Shadow DOM — hosts: ${sc.shadowHosts ?? 0} · elements: ${sc.shadowElements ?? 0} · closed boundaries: ${sc.closedBoundaries ?? 0} (INACCESSIBLE_CLOSED_SHADOW_ROOT — never bypassed)`;
				section.append(line);
			}

			// Frames summary.
			const frames = phase4.frames;
			if (frames?.counts) {
				const line = doc.createElement('p');
				line.className = 'dp-drawer-meta';
				const fc = frames.counts;
				line.textContent = `Frames — total: ${fc.totalFrames ?? 0} · inspected: ${fc.inspected ?? 0} · blocked by browser security: ${fc.blockedByBrowserSecurity ?? 0} (cross-origin limits are not application defects)`;
				section.append(line);
			}

			// Navigation history.
			const navigation = phase4.navigation;
			if (navigation) {
				const navTitle = doc.createElement('p');
				navTitle.textContent = `Navigation — ${navigation.eventCount ?? 0} event(s)${navigation.droppedEvents ? ` (${navigation.droppedEvents} dropped)` : ''} · status ${navigation.status ?? '—'}:`;
				section.append(navTitle);
				if (Array.isArray(navigation.events) && navigation.events.length) {
					const list = doc.createElement('ul');
					list.className = 'dp-restriction-list';
					for (const event of navigation.events.slice(0, 10)) {
						const item = doc.createElement('li');
						item.textContent = `${event.type ?? event.kind ?? 'event'} — ${event.url ?? ''} ${fmtTimestamp(event.at ?? event.isoTimestamp)}`;
						list.append(item);
					}
					section.append(list);
				}
				if (Array.isArray(navigation.failures) && navigation.failures.length) {
					const failures = doc.createElement('p');
					failures.className = 'dp-execution-error';
					failures.textContent = `Navigation failures — ${navigation.failures.length} recorded: ${navigation.failures.slice(0, 3).map(f => f.errorText ?? f.error ?? 'failure').join(' · ')}`;
					section.append(failures);
				}
				if (Array.isArray(navigation.limitations) && navigation.limitations.length) {
					const limits = doc.createElement('p');
					limits.className = 'dp-drawer-meta subtle';
					limits.textContent = `Monitoring limits: ${navigation.limitations.join(' · ')}`;
					section.append(limits);
				}
			}

			// Frame lifecycle ledger.
			const changes = phase4.changes;
			if (changes) {
				const countsText = Object.entries(changes.counts ?? {}).map(([kind, count]) => `${kind}: ${count}`).join(' · ');
				const line = doc.createElement('p');
				line.className = 'dp-drawer-meta';
				line.textContent = `Frame lifecycle — ${changes.eventCount ?? 0} event(s)${countsText ? ` (${countsText})` : ''}`;
				section.append(line);
			}
		} catch (error) {
			const errorLine = doc.createElement('p');
			errorLine.className = 'dp-execution-error';
			errorLine.textContent = `Edge Phase 04 data unavailable: ${error instanceof Error ? error.message : String(error)}`;
			section.append(errorLine);
		}
		container.append(section);
	}

	/**
	 * Expandable hierarchy tree for the Edge Phase 04 report (#24458 §7).
	 * Each top-level subtree is a <details> element (open by default for the
	 * first, closed beyond the third to keep deep trees usable); nodes render
	 * as a nested list with tag names, statuses and boundary notes. Real
	 * node data only — INACCESSIBLE / BLOCKED_BY_BROWSER_SECURITY boundaries
	 * show their honest labels, never invented children.
	 */
	function renderEdgeHierarchyTree(tree) {
		if (!Array.isArray(tree) || !tree.length) return null;
		const wrap = doc.createElement('div');
		wrap.className = 'dp-edge-tree';
		const label = doc.createElement('p');
		label.className = 'dp-drawer-meta subtle';
		label.textContent = 'Nested DOM hierarchy (expandable):';
		wrap.append(label);
		tree.slice(0, 12).forEach((node, index) => {
			const details = doc.createElement('details');
			details.open = index < 3;
			const summary = doc.createElement('summary');
			summary.textContent = nodeSummary(node);
			details.append(summary);
			const children = nodeChildrenOf(node);
			if (children.length) details.append(childrenList(children, 1));
			wrap.append(details);
		});
		return wrap;
	}

	/** Renders a bounded nested list of children (depth-capped, breadth-capped). */
	function childrenList(children, depth) {
		const list = doc.createElement('ul');
		list.className = 'dp-restriction-list';
		for (const node of children.slice(0, 25)) {
			const item = doc.createElement('li');
			item.textContent = nodeSummary(node);
			const nested = nodeChildrenOf(node);
			if (nested.length && depth < 6) item.append(childrenList(nested, depth + 1));
			list.append(item);
		}
		return list;
	}

	function nodeChildrenOf(node) {
		return Array.isArray(node?.children) ? node.children : [];
	}

	function nodeSummary(node) {
		const tag = node?.tagName ?? node?.nodeType ?? 'node';
		const status = node?.inspectionStatus ? ` [${node.inspectionStatus}]` : '';
		const note = node?.note ? ` — ${String(node.note).slice(0, 120)}` : '';
		const shadow = node?.shadowRootId ? ` (shadow ${node.shadowRootId})` : '';
		const frame = node?.frameReference ? ` (frame ${node.frameReference.frameId ?? '—'})` : '';
		const count = nodeChildrenOf(node).length;
		const childCount = count ? ` · ${count} child${count === 1 ? '' : 'ren'}` : '';
		return `${tag}${status}${shadow}${frame}${childCount}${note}`;
	}

	/**
	 * Phase 5 detail: Safari DOM snapshot history and diff summaries — fed
	 * ONLY by the real /api/safari/dom-snapshots + /api/safari/dom-diffs
	 * endpoints; honest empty state ('not executed') when no snapshot run is
	 * on record. Errors render verbatim (never fabricated, never silent).
	 */
	async function renderPhase5Section(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Safari DOM snapshots (Phase 05)';
		section.append(title);
		try {
			const snapshots = await api('/safari/dom-snapshots');
			if (!snapshots?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = snapshots?.reason ? `No snapshots on record — ${snapshots.reason}` : 'No Safari DOM snapshots on record (not executed).';
				section.append(empty);
				container.append(section);
				return;
			}
			const stats = doc.createElement('p');
			stats.className = 'dp-drawer-meta';
			stats.textContent = `${snapshots.count ?? 0} stored snapshot(s)${snapshots.runId ? ` for run ${snapshots.runId}` : ''}:`;
			section.append(stats);
			const list = doc.createElement('ul');
			list.className = 'dp-restriction-list';
			for (const snapshot of (snapshots.snapshots ?? []).slice(0, 10)) {
				const item = doc.createElement('li');
				item.textContent = `${snapshot.snapshotId ?? '—'} · #${snapshot.sequenceNumber ?? '—'} · ${snapshot.status ?? '—'}${snapshot.elements != null ? ` (${snapshot.elements} elements)` : ''}${snapshot.pageUrl ? ` · ${snapshot.pageUrl}` : ''}${snapshot.capturedAt ? ` · ${fmtTimestamp(snapshot.capturedAt)}` : ''}`;
				list.append(item);
			}
			section.append(list);
			// Diff summaries.
			const diffs = await api('/safari/dom-diffs');
			if (diffs?.executed && (diffs.diffs ?? []).length) {
				const diffTitle = doc.createElement('p');
				diffTitle.textContent = `Difference reports (${diffs.count ?? 0}):`;
				section.append(diffTitle);
				const diffList = doc.createElement('ul');
				diffList.className = 'dp-restriction-list';
				for (const diff of (diffs.diffs ?? []).slice(0, 10)) {
					const item = doc.createElement('li');
					const report = diff.report ?? {};
					const counts = Object.entries(report.counts ?? {}).map(([kind, count]) => `${kind}: ${count}`).join(' · ');
					item.textContent = `${diff.diffId ?? '—'}${report.snapshotPair ? ` (${report.snapshotPair.previous?.snapshotId ?? '—'} → ${report.snapshotPair.current?.snapshotId ?? '—'})` : ''}${report.totalChanges != null ? ` · ${report.totalChanges} change(s)` : ''}${counts ? ` (${counts})` : ''}${report.potentialDefectCount ? ` · ${report.potentialDefectCount} potential defect(s)` : ''}`;
					diffList.append(item);
				}
				section.append(diffList);
			} else if (diffs?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-meta subtle';
				empty.textContent = 'No difference reports on record yet (a single snapshot has no diff).';
				section.append(empty);
			}
		} catch (error) {
			const errorLine = doc.createElement('p');
			errorLine.className = 'dp-execution-error';
			errorLine.textContent = `Phase 05 data unavailable: ${error instanceof Error ? error.message : String(error)}`;
			section.append(errorLine);
		}
		container.append(section);
	}

	/**
	 * Phase 7 detail: Safari accessibility scan — severity summary,
	 * per-check statuses (Passed/Failed/Needs Manual Review), findings
	 * with WCAG criteria and categories — fed ONLY by the real
	 * /api/safari/a11y endpoints; honest empty state ('not executed') when
	 * no Phase 07 scan is on record, with the tree-capability disclosure.
	 * Errors render verbatim (never fabricated, never silent).
	 */
	async function renderPhase7Section(container) {
		const section = doc.createElement('section');
		section.className = 'dp-inspection';
		const title = doc.createElement('h4');
		title.textContent = 'Safari accessibility scan (Phase 07)';
		section.append(title);
		try {
			const report = await api('/safari/a11y');
			if (!report?.executed) {
				const empty = doc.createElement('p');
				empty.className = 'dp-drawer-empty';
				empty.textContent = report?.reason ? `No Phase 07 scan on record — ${report.reason}` : 'No Safari Phase 07 accessibility scan on record (not executed).';
				section.append(empty);
				const cap = doc.createElement('p');
				cap.className = 'dp-drawer-meta subtle';
				cap.textContent = 'Accessibility tree inspection: not supported by Safari WebDriver — findings come from DOM-based analysis, real keyboard interactions and axe-core when a live session exists.';
				section.append(cap);
				container.append(section);
				return;
			}
			const stats = doc.createElement('p');
			stats.className = 'dp-drawer-meta';
			stats.textContent = `Scan ${report.scanId ?? '—'} · ${report.pageUrl ?? '—'} · ${report.scanStatus ?? '—'}${report.safariVersion ? ` · Safari ${report.safariVersion}` : ''}`;
			section.append(stats);
			// Severity summary.
			const severity = report.summary?.bySeverity ?? {};
			const entries = Object.entries(severity).filter(([, count]) => Number(count) > 0);
			if (entries.length) {
				const sevTitle = doc.createElement('p');
				sevTitle.textContent = `Findings by severity — ${report.summary?.findings ?? 0} total: ${entries.map(([sev, count]) => `${sev}: ${count}`).join(' · ')}`;
				section.append(sevTitle);
			}
			// Per-check statuses (three-status model).
			const checksData = await api('/safari/a11y/checks');
			if (checksData?.executed && checksData.checks) {
				const checksTitle = doc.createElement('p');
				checksTitle.textContent = `Checks — ${checksData.checksExecuted ?? 0} executed, ${checksData.checksBlocked ?? 0} blocked (Needs Manual Review):`;
				section.append(checksTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-restriction-list';
				for (const [name, entry] of Object.entries(checksData.checks).slice(0, 20)) {
					const item = doc.createElement('li');
					const status = entry?.status ?? entry ?? '—';
					item.textContent = `${name} — ${status}`;
					list.append(item);
				}
				section.append(list);
			}
			// Findings (top 10 by severity).
			const findingsData = await api('/safari/a11y/findings?pageSize=10');
			if (findingsData?.executed && (findingsData.findings ?? []).length) {
				const findingsTitle = doc.createElement('p');
				findingsTitle.textContent = `Findings (${findingsData.total ?? 0} total, top 10 shown):`;
				section.append(findingsTitle);
				const list = doc.createElement('ul');
				list.className = 'dp-restriction-list';
				for (const finding of (findingsData.findings ?? []).slice(0, 10)) {
					const item = doc.createElement('li');
					item.textContent = `${finding.severity ?? '—'} · ${finding.category ?? finding.rule ?? '—'} · ${finding.status ?? '—'}${(finding.wcag_criteria ?? []).length ? ` · ${finding.wcag_criteria.join(', ')}` : ''}${finding.element?.selector ? ` · ${finding.element.selector}` : ''}`;
					list.append(item);
				}
				section.append(list);
			}
			// No-conformance claim — always visible, never claim compliance.
			if (report.noConformanceClaim?.disclaimer) {
				const claim = doc.createElement('p');
				claim.className = 'dp-drawer-meta subtle';
				claim.textContent = report.noConformanceClaim.disclaimer;
				section.append(claim);
			}
		} catch (error) {
			const errorLine = doc.createElement('p');
			errorLine.className = 'dp-execution-error';
			errorLine.textContent = `Phase 07 data unavailable: ${error instanceof Error ? error.message : String(error)}`;
			section.append(errorLine);
		}
		container.append(section);
	}

		/**
		 * Phase 8 detail: stored Safari interaction runs — run status,
		 * step-status breakdown, failure classification with the
		 * app-defect vs automation-failure split, and recent steps.
		 * Fed ONLY by the real API; honest empty state when no run is on
		 * record; errors render verbatim (never fabricated).
		 */
		async function renderPhase8Section(container) {
			const section = doc.createElement('section');
			section.className = 'dp-inspection';
			const title = doc.createElement('h4');
			title.textContent = 'Safari interaction runs (Phase 08)';
			section.append(title);
			try {
				const data = await api('/safari/interactions');
				if (!data?.executed) {
					const empty = doc.createElement('p');
					empty.className = 'dp-drawer-empty';
					empty.textContent = data?.reason ? `No Phase 08 run on record — ${data.reason}` : 'No Safari interaction runs on record (not executed).';
					section.append(empty);
					const cap = doc.createElement('p');
					cap.className = 'dp-drawer-meta subtle';
					cap.textContent = 'Interaction testing dispatches real W3C WebDriver actions and validates observed effects (dispatch alone never yields Passed). A live macOS Safari WebDriver endpoint is required for execution; automation failures are never counted as app defects.';
					section.append(cap);
					container.append(section);
					return;
				}
				const runs = Array.isArray(data.runs) ? data.runs : [];
				for (const entry of runs.slice(0, 5)) {
					const detail = await api(`/safari/interactions/${encodeURIComponent(entry.runRecordId)}`);
					const report = detail?.report;
					if (!report) continue;
					const header = doc.createElement('p');
					header.className = 'dp-drawer-meta';
					const summary = report.summary ?? {};
					const byStatus = summary.byStatus ?? {};
					const statusBits = Object.entries(byStatus).filter(([, count]) => Number(count) > 0).map(([status, count]) => `${status}: ${count}`).join(' · ');
					header.textContent = `Run ${report.interactionRunId?.slice(0, 12) ?? '—'} · ${report.pageUrl ?? '—'} · ${report.status ?? '—'}${summary.steps !== undefined ? ` · steps: ${summary.steps}` : ''}${statusBits ? ` (${statusBits})` : ''}`;
					section.append(header);
					// Failure classification with app-vs-automation split.
					const byCategory = summary.byCategory ?? {};
					const catEntries = Object.entries(byCategory).filter(([, count]) => Number(count) > 0);
					if (catEntries.length) {
						const classLine = doc.createElement('p');
						classLine.textContent = `Failures by category — ${catEntries.map(([cat, count]) => `${cat}: ${count}`).join(' · ')} (app defects: ${summary.appDefects ?? 0} · automation: ${summary.automationFailures ?? 0})`;
						section.append(classLine);
					} else {
						const noFail = doc.createElement('p');
						noFail.textContent = 'No failed steps in this run.';
						section.append(noFail);
					}
					// Recent steps (top 10 — statuses only, already masked at source).
					const stepsData = await api(`/safari/interactions/${encodeURIComponent(entry.runRecordId)}/steps?pageSize=10`);
					if (stepsData?.executed && (stepsData.steps ?? []).length) {
						const stepsTitle = doc.createElement('p');
						stepsTitle.textContent = `Steps (${stepsData.total ?? 0} total, first 10 shown):`;
						section.append(stepsTitle);
						const list = doc.createElement('ul');
						list.className = 'dp-restriction-list';
						for (const step of (stepsData.steps ?? []).slice(0, 10)) {
							const item = doc.createElement('li');
							item.textContent = `${step.testCaseId ?? '—'} · ${step.interactionType ?? '—'} · ${step.status ?? '—'}${step.reason ? ` — ${step.reason}` : ''}`;
							list.append(item);
						}
						section.append(list);
					}
					// No-synthetic-pass claim — always visible.
					if (report.noSyntheticPassClaim) {
						const claim = doc.createElement('p');
						claim.className = 'dp-drawer-meta subtle';
						claim.textContent = report.noSyntheticPassClaim;
						section.append(claim);
					}
				}
				if (!runs.length) {
					const none = doc.createElement('p');
					none.className = 'dp-drawer-empty';
					none.textContent = 'No stored interaction runs.';
					section.append(none);
				}
			} catch (error) {
				const errorLine = doc.createElement('p');
				errorLine.className = 'dp-execution-error';
				errorLine.textContent = `Phase 08 data unavailable: ${error instanceof Error ? error.message : String(error)}`;
				section.append(errorLine);
			}
			container.append(section);
		}

		function renderExecutionBlock(container, execution) {
		const block = doc.createElement('details');
		block.className = 'dp-execution';
		const summary = doc.createElement('summary');
		const statusText = execution.status ?? 'unknown';
		summary.append(chip(statusText, EXEC_STATUS_TONES[statusText] ?? 'neutral'));
		const label = doc.createElement('span');
		label.className = 'dp-execution-label';
		label.textContent = `${execution.executionId?.slice(0, 8) ?? '—'} · ${execution.requestedAction ?? 'execute'} · ${fmtTimestamp(execution.startedAt)}`;
		summary.append(label);
		block.append(summary);
		const body = doc.createElement('div');
		body.className = 'dp-execution-body';
		const steps = Array.isArray(execution.steps) ? execution.steps : [];
		const stepsList = doc.createElement('ol');
		for (const step of steps) {
			const item = doc.createElement('li');
			const stepName = step.title ?? step.name ?? '';
			const stepNumber = step.stepNumber ?? step.step;
			const detail = typeof step.detail === 'string' ? step.detail : step.detail ? JSON.stringify(step.detail) : '';
			item.textContent = `${stepNumber ?? '—'}. ${stepName}${detail ? ` — ${detail}` : ''} (${step.status ?? 'recorded'})`;
			stepsList.append(item);
		}
		body.append(stepsList);
		const tests = execution.tests?.summary;
		if (tests) {
			const testLine = doc.createElement('p');
			testLine.textContent = `Tests: ${tests.tests ?? 0} total · ${tests.pass ?? 0} passed · ${tests.fail ?? 0} failed · ${tests.skipped ?? 0} skipped${execution.tests?.reusedFrom ? ` (reused from ${String(execution.tests.reusedFrom).slice(0, 8)})` : ''}`;
			body.append(testLine);
		}
		const evidence = Array.isArray(execution.evidence) ? execution.evidence : [];
		if (evidence.length) {
			const evidenceTitle = doc.createElement('p');
			evidenceTitle.textContent = 'Evidence:';
			body.append(evidenceTitle);
			for (const artifact of evidence) {
				const line = doc.createElement('p');
				line.className = 'dp-evidence';
				line.textContent = `· ${artifact.artifactId ?? artifact.id ?? 'artifact'} — ${artifact.label ?? artifact.fileName ?? ''}`;
				body.append(line);
			}
		}
		if (execution.error) {
			const error = doc.createElement('p');
			error.className = 'dp-execution-error';
			error.textContent = `Error: ${String(execution.error).slice(0, 300)}`;
			body.append(error);
		}
		const durationLine = doc.createElement('p');
		durationLine.textContent = `Duration: ${fmtDuration(execution.durationMs)}`;
		body.append(durationLine);
		block.append(body);
		container.append(block);
	}

	function bind() {
		elements.refresh?.addEventListener('click', () => { void load().catch(fail); });
		elements.drawerClose?.addEventListener('click', () => {
			if (elements.drawer && typeof elements.drawer.close === 'function') elements.drawer.close();
			else if (elements.drawer) elements.drawer.hidden = true;
		});
	}

	return { load, bind, act, openDrawer, render, selectTrack, trackTabs };
}
