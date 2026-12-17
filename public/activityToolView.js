/**
 * Dec-15 (#24837): actual JEV tool selection + execution status in Activity.
 *
 * Pure helpers + renderer for the activity feed. Everything renders from
 * RECORDED session data only — `activity.toolName` (the QA engine stamps
 * every tool activity with the tool that ran) and `session.hybrid.routing`
 * (the router's decision log: which model answered each task and how many
 * calls/tokens each made). Nothing is invented: an activity without a
 * recorded tool renders exactly as before; a session without a routing
 * record renders no JEV status line.
 *
 * Owner note: this module never fetches, never mutates session state and
 * holds no credentials. It is UI-only (Niharika's scope).
 */

/** The model label for an activity, or null when not recorded. */
export function activityModelOf(activity) {
	const model = activity?.meta?.model ?? activity?.model;
	if (typeof model === 'string' && model.trim()) return model.trim().toLowerCase();
	return null;
}

/** The tool chip label for an activity, or null when not recorded. */
export function toolBadgeOf(activity) {
	const toolName = activity?.toolName;
	if (typeof toolName !== 'string' || !toolName.trim()) return null;
	const trimmed = toolName.trim();
	// The engine records tools with a qa_ prefix (qa_replan, qa_navigation…).
	// Show the engine's own word without the prefix noise, but keep unknown
	// names verbatim so nothing is misrepresented.
	return trimmed.startsWith('qa_') ? trimmed.slice(3) : trimmed;
}

/** Render the tool chip inside an activity's main block (textContent only). */
export function appendToolBadge(main, create, activity) {
	const badge = toolBadgeOf(activity);
	if (!badge) return undefined;
	const model = activityModelOf(activity);
	const node = create('span', 'act-tool');
	node.textContent = model ? `${badge} · ${model}` : badge;
	node.title = model ? `Tool ${badge}, model ${model} (recorded by the run)` : `Tool ${badge} (recorded by the run)`;
	main.append(node);
	return node;
}

/**
 * The JEV execution line for a session's routing record, or null when the
 * run recorded no routing decisions and no JEV model state.
 *
 * Shapes (from server/qa/router.js state(), projected by publicQaState as
 * hybrid.routing): { decisions: n, tokens: {reasoner: x, jev: y} } plus the
 * engine's publicQaState flattening `decisions` count. The honest
 * unavailability case (JEV error recorded, zero JEV calls) is surfaced
 * explicitly — an unavailable verifier must never look silent.
 */
export function jevStatusLine(session) {
	const routing = session?.hybrid?.routing
		?? session?.report?.qaEngine?.routing?.summary;
	if (!routing) return null;
	const decisions = Number(routing.decisions ?? 0);
	// tokens shape (report.js): { reasoner: {calls,...}, jev: {calls, input, output}, byTask }
	const jevCalls = Number(routing.tokens?.jev?.calls ?? routing.jevCalls ?? 0);
	const jevTokens = Number((routing.tokens?.jev?.input ?? 0) + (routing.tokens?.jev?.output ?? 0)) || Number(routing.tokens?.jev ?? 0);
	const byModel = routing.byModel ?? null;
	const parts = [];
	if (decisions) parts.push(`${decisions} routing decision${decisions === 1 ? '' : 's'}`);
	if (jevCalls) parts.push(`${jevCalls} JEV call${jevCalls === 1 ? '' : 's'}`);
	if (jevTokens) parts.push(`${jevTokens} JEV tokens`);
	// Honest unavailability first: routing ran but JEV answered none.
	if (byModel && typeof byModel === 'object' && !byModel.jev) {
		return `JEV execution: ${decisions} routing decision${decisions === 1 ? '' : 's'}, JEV answered none${byModel.none ? ' (model unavailable)' : ''}.`;
	}
	const line = parts.join(' · ');
	if (line) return `JEV execution: ${line}`;
	const lastError = routing.jevLastError ?? routing.lastError;
	if (lastError) return `JEV execution: no calls recorded — last error: ${String(lastError).slice(0, 140)}`;
	return null;
}

/** Append the JEV status line at the top of the activity feed (once). */
export function appendJevStatusLine(feed, create, session) {
	const line = jevStatusLine(session);
	if (!line) return undefined;
	const node = create('div', 'act-jev-status');
	node.textContent = line;
	feed.prepend(node);
	return node;
}

/**
 * Phase 2.3 (#24825): the structured meta line for an activity — selected
 * scope, page section, current URL, check id, run id — whatever the record
 * actually carries. Pure string builder so tests can assert on the exact
 * text. Returns null for activities without any structured field (legacy
 * activities keep their exact prior rendering).
 */
export function activityMetaOf(activity) {
	if (!activity || typeof activity !== 'object') return null;
	const parts = [];
	const selection = activity.selection;
	if (selection) {
		if (Array.isArray(selection.scopeSelection) && selection.scopeSelection.length) {
			parts.push(`Scope: ${selection.scopeSelection.join(', ')}`);
		}
		if (Array.isArray(selection.selectedTests) && selection.selectedTests.length) {
			parts.push(`Checks: ${selection.selectedTests.join(', ')}`);
		}
	}
	if (activity.pageSection) parts.push(`Section: ${String(activity.pageSection).slice(0, 60)}`);
	if (activity.currentUrl) {
		let path = String(activity.currentUrl);
		try { const parsed = new URL(path); path = `${parsed.pathname}${parsed.search}` || '/'; } catch { /* keep raw */ }
		parts.push(`URL: ${path}`);
	}
	if (activity.checkId) parts.push(`Check: ${String(activity.checkId)}`);
	if (activity.expected && activity.actual) parts.push(`Expected ${String(activity.expected).slice(0, 80)} → got ${String(activity.actual).slice(0, 80)}`);
	if (activity.statusLabel) parts.push(`Status: ${String(activity.statusLabel)}`);
	if (activity.routing?.task) parts.push(`Routing: ${activity.routing.task} → ${activity.routing.model}${activity.routing.fallback ? ' (fallback)' : ''}`);
	return parts.length ? parts.join(' · ') : null;
}

/**
 * Phase 2.3 (#24825): the run-id traceability chip. Every structured
 * activity from the QA engine carries `runId: session.id` — displayed so the
 * Activity feed, the Plan and the Results share one visible traceability
 * spine. Returns null when the record has no runId.
 */
export function activityRunIdOf(activity) {
	const runId = activity?.runId;
	return typeof runId === 'string' && runId.trim() ? runId.trim() : null;
}

/** Render the structured meta line inside an activity's main block. */
export function appendActivityMeta(main, create, activity) {
	const meta = activityMetaOf(activity);
	if (!meta) return undefined;
	const node = create('div', 'act-meta');
	node.textContent = meta;
	node.title = meta;
	main.append(node);
	return node;
}
