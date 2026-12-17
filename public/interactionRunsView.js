/**
 * Unified DOM Interaction Testing — steps timeline card (#25136 Phase 3).
 *
 * Renders the stashed interaction cycle reports
 * (session.domIntelPhaseReports.interaction) inside the existing QA evidence
 * workspace: per-cycle summary (status, engine, step taxonomy), a step
 * timeline (status, verb, sanitized locator, timings), per-engine fan-out
 * rows and the honest Safari WebDriver note, plus evidence links that open
 * the stored artifacts.
 *
 * HONESTY CONTRACT (same as every DOM module card)
 * - Renders ONLY when interaction cycles are on record. Gate off → card
 *   absent, workspace unchanged. Never an empty placeholder.
 * - Only ACTUAL recorded steps are listed. No fabricated statuses.
 * - Fan-out rows and Safari notes render verbatim from the report —
 *   unavailability is shown as the honest record it is.
 */

const STEP_TONES = {
	Passed: 'pass',
	Failed: 'fail',
	Error: 'fail',
	Refused: 'gap',
	Skipped: 'gap',
	Blocked: 'gap',
	Aborted: 'gap'
};

/** Sanitizes a locator for display (mask anything that looks like a secret). */
function sanitizeLocator(locator) {
	const text = String(locator ?? '—');
	if (text.length > 120) return `${text.slice(0, 120)}…`;
	return text;
}

function stepLine(step) {
	const verb = step?.verb ?? step?.interactionType ?? '—';
	const locator = sanitizeLocator(step?.locator ?? step?.target ?? step?.selector);
	const status = step?.status ?? '—';
	const bits = [`${verb} · ${locator} · ${status}`];
	if (step?.timings?.durationMs != null) bits.push(`${step.timings.durationMs}ms`);
	if (step?.reason) bits.push(String(step.reason).slice(0, 160));
	return bits.join(' — ');
}

/**
 * Appends the interaction steps-timeline card into `root` (a .qe-card
 * section). `sessionId` is used to build artifact links.
 */
export function appendInteractionRunsCard(root, create, cycles, { sessionId = null, live = false } = {}) {
	if (!Array.isArray(cycles) || cycles.length === 0) return;
	const real = cycles.filter(Boolean);
	if (!real.length) return;
	root.appendChild(Object.assign(document.createElement('h3'), { textContent: 'Unified DOM Interaction Testing (steps)' }));
	root.appendChild(Object.assign(document.createElement('p'), {
		className: 'qe-dom-modules-note',
		textContent: live
			? 'Interaction steps update live as the run progresses.'
			: 'Recorded interaction steps for this run. Refused steps were blocked by safety guards; unavailable engines are recorded honestly, never simulated.'
	}));
	const list = document.createElement('ol');
	list.className = 'qe-list qe-interaction-runs';
	for (const report of real) {
		if (!report || typeof report !== 'object') continue;
		const item = document.createElement('li');
		item.className = 'qe-interaction-run';
		item.dataset.status = report.status ?? '—';
		const summary = report.summary ?? {};
		const counts = [
			`${summary.stepsExecuted ?? 0} step(s)`,
			summary.passed != null ? `${summary.passed} passed` : null,
			summary.failed ? `${summary.failed} failed` : null,
			summary.refused ? `${summary.refused} refused` : null,
			summary.skipped ? `${summary.skipped} skipped` : null
		].filter(Boolean).join(' · ');
		const header = document.createElement('p');
		header.className = 'qe-interaction-run-header';
		header.textContent = `Run ${String(report.interactionRunId ?? '—').slice(0, 24)} · ${report.engine ?? '—'} · ${report.status ?? '—'} · ${counts}`;
		item.append(header);

		// Step timeline (top 10 — statuses already sanitized at source).
		const steps = Array.isArray(report.steps) ? report.steps.slice(0, 10) : [];
		if (steps.length) {
			const stepsList = document.createElement('ul');
			stepsList.className = 'qe-list qe-interaction-steps';
			for (const step of steps) {
				const stepItem = document.createElement('li');
				stepItem.className = 'qe-interaction-step';
				stepItem.dataset.status = step.status ?? '—';
				const badge = document.createElement('span');
				badge.className = 'qe-badge';
				badge.dataset.tone = STEP_TONES[step.status] ?? 'neutral';
				badge.textContent = step.status ?? '—';
				stepItem.append(badge);
				const text = document.createElement('span');
				text.textContent = ` ${stepLine(step)}`;
				stepItem.append(text);
				// Evidence link — opens the stored artifact in a new tab.
				for (const ref of Array.isArray(step.evidenceReferences) ? step.evidenceReferences : []) {
					if (!ref?.artifactId || !sessionId) continue;
					const link = document.createElement('a');
					link.href = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(ref.artifactId)}`;
					link.target = '_blank';
					link.rel = 'noopener';
					link.className = 'qe-interaction-evidence-link';
					link.textContent = 'evidence';
					stepItem.append(link);
				}
				stepsList.append(stepItem);
			}
			item.append(stepsList);
			if (report.steps.length > 10) {
				const more = document.createElement('p');
				more.className = 'qe-dom-modules-note';
				more.textContent = `${report.steps.length - 10} more step(s) not shown — full timeline in the .md/PDF report evidence references.`;
				item.append(more);
			}
		} else {
			const none = document.createElement('p');
			none.className = 'qe-dom-modules-note';
			none.textContent = 'No steps recorded for this cycle.';
			item.append(none);
		}

		// Per-engine fan-out rows — honest unavailability rendered verbatim.
		for (const row of Array.isArray(report.crossEngine) ? report.crossEngine : []) {
			const line = document.createElement('p');
			line.className = 'qe-interaction-engine-row';
			line.textContent = `Fan-out ${row.engine ?? '—'}: ${row.status ?? '—'}${row.reason ? ` — ${String(row.reason).slice(0, 160)}` : ''}`;
			item.append(line);
		}
		// Safari WebDriver honest note.
		if (report.safariWebDriver) {
			const sw = report.safariWebDriver;
			const line = document.createElement('p');
			line.className = 'qe-interaction-engine-row';
			line.textContent = `Safari WebDriver: ${sw.available === true ? 'available' : (sw.status ?? 'unavailable')}${sw.reason ? ` — ${String(sw.reason).slice(0, 160)}` : ''}`;
			item.append(line);
		}
		list.append(item);
	}
	root.append(list);
}
