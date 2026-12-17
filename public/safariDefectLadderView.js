/**
 * Safari defect ladder view (Phase 13 S5, #23584).
 *
 * Frontend consumer for the EXISTING Phase 12 backend endpoints:
 *   GET  /api/sessions/:id/safari-defects                  → queue
 *   POST /api/sessions/:id/safari-defects/:findingId/status → transition
 *
 * Two render surfaces, both additive:
 *  1. appendSafariDefectLadderSection(...) — inside the existing finding
 *     review detail dialog: current ladder status, outcome, priority (P0-P3),
 *     bug link, 24-field bug report summary and a status transition control
 *     (frozen transition rules mirrored from the server, developer+ only).
 *  2. appendSafariDefectQueueCard(...) — a run-scoped card for the QA
 *     evidence workspace: ladder counts + one row per Safari-stamped finding.
 *
 * Honesty rules:
 *  - the ladder transitions through the SERVER's frozen rules; this module
 *    only mirrors them for enable/disable states — every POST is validated
 *    server-side and errors surface inline, never silently;
 *  - 'reported_in_qase' needs a linked QASE bug — the UI states that plainly
 *    instead of inventing a bug number;
 *  - findings without a safariDefect stamp render nothing (Chrome regression:
 *    byte-identical detail dialog).
 */

/** Server TRANSITIONS mirror (safariDefectReview.js) — never the source of truth. */
const LADDER_TRANSITIONS = Object.freeze({
	detected: ['pending_review', 'needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate', 'approved_for_reporting'],
	pending_review: ['needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate'],
	needs_investigation: ['confirmed', 'rejected_not_a_defect', 'duplicate', 'pending_review'],
	confirmed: ['approved_for_reporting', 'rejected_not_a_defect'],
	rejected_not_a_defect: [],
	duplicate: [],
	approved_for_reporting: ['reported_in_qase'],
	reported_in_qase: [],
});

const LADDER_LABELS = Object.freeze({
	detected: 'Detected',
	pending_review: 'Pending review',
	needs_investigation: 'Needs investigation',
	confirmed: 'Confirmed',
	rejected_not_a_defect: 'Rejected — not a defect',
	duplicate: 'Duplicate',
	approved_for_reporting: 'Approved for reporting',
	reported_in_qase: 'Reported in QASE',
});

const PRIORITY_LABELS = Object.freeze({ P0: 'P0', P1: 'P1', P2: 'P2', P3: 'P3' });

export function ladderStatusLabel(status) {
	return LADDER_LABELS[status] ?? String(status ?? '');
}

export function allowedTransitions(status) {
	return LADDER_TRANSITIONS[String(status ?? '')] ?? [];
}

/** Ladder control (detail dialog): select + reason + POST via api(). */
export function appendSafariDefectLadderSection(body, create, { session, finding, api, canAct, onTransitioned }) {
	const stamp = finding?.safariDefect;
	if (!stamp) return undefined;
	const section = create('section', 'review-detail-section');
	section.append(create('h3', '', 'Safari defect ladder'));

	const grid = create('dl');
	grid.className = 'review-detail-grid';
	for (const [label, value] of [
		['Ladder status', ladderStatusLabel(stamp.status)],
		['Outcome', stamp.outcome ?? null],
		['Defect category', stamp.category ?? null],
		['Priority', stamp.priority ? (PRIORITY_LABELS[stamp.priority] ?? stamp.priority) : 'not assigned (reviewer sets priority)'],
		['Linked QASE bug', finding.linkedBugNumber ?? stamp.linkedBugNumber ?? 'none yet — confirm through the review path'],
		['Needs manual review', stamp.needsManualReview ? 'yes' : 'no'],
	]) {
		if (value === undefined || value === null) continue;
		const term = create('dt', '', label);
		const desc = create('dd', '', String(value));
		grid.append(term, desc);
	}
	section.append(grid);

	// 24-field bug report summary (fields that exist render; absent stay absent).
	const report = finding.safariBugReport ?? null;
	if (report?.fields) {
		const f = report.fields;
		const details = create('details');
		details.append(create('summary', '', `Safari bug report (${report.fieldCount ?? Object.keys(f).length} fields)`));
		const rGrid = create('dl');
		rGrid.className = 'review-detail-grid';
		for (const [label, value] of [
			['Severity', f.severity], ['Category', f.category], ['Browser', f.browser],
			['Browser version', f.browserVersion], ['OS', f.operatingSystem],
			['Viewport', f.viewport ? JSON.stringify(f.viewport) : null],
			['URL', f.url], ['Selector', f.selector],
			['Expected', f.expected], ['Actual', f.actual],
			['Verification', f.verificationStatus], ['Confirmation', f.confirmationStatus],
		]) {
			if (value === undefined || value === null || value === '') continue;
			const term = create('dt', '', label);
			const desc = create('dd', '', String(value).slice(0, 300));
			rGrid.append(term, desc);
		}
		if (Array.isArray(f.steps) && f.steps.length) {
			const steps = create('p', '', 'Steps: ' + f.steps.map(s => String(s)).join(' → ').slice(0, 400));
			rGrid.append(steps);
		}
		details.append(rGrid);
		section.append(details);
	}

	// Evidence manifest summary (honest states, 4 kinds).
	const manifest = finding.evidenceManifest ?? null;
	if (Array.isArray(manifest?.entries) && manifest.entries.length) {
		const evidence = create('p', '', 'Evidence: ' + manifest.entries
			.slice(0, 8)
			.map(e => `${String(e.kind ?? 'evidence')} (${String(e.status ?? 'unknown')}${e.artifactId ? ` · ${e.artifactId}` : ''})`)
			.join(', '));
		section.append(evidence);
	}

	// Transition control — developer+ only, frozen server rules.
	const next = allowedTransitions(stamp.status);
	if (!canAct || !next.length) {
		if (!next.length) section.append(create('p', 'review-queue-readout', 'Terminal ladder state — no further transitions.'));
		if (!canAct) section.append(create('p', 'review-queue-readout', 'Read-only: transitions require developer, admin or owner role.'));
		body.append(section);
		return section;
	}

	const form = create('form');
	const row = create('label', 'field');
	row.append(create('span', '', 'Transition Safari ladder status'));
	const select = create('select');
	for (const option of next) {
		const opt = create('option');
		opt.value = option;
		opt.textContent = ladderStatusLabel(option);
		select.append(opt);
	}
	row.append(select);
	form.append(row);

	const reasonRow = create('label', 'field');
	reasonRow.append(create('span', '', 'Reason (required except confirm)'));
	const reason = create('input');
	reason.type = 'text';
	reason.maxLength = 1000;
	reasonRow.append(reason);
	form.append(reasonRow);

	const priorityRow = create('label', 'field');
	priorityRow.append(create('span', '', 'Priority (optional, P0–P3)'));
	const priority = create('select');
	const defaultOpt = create('option');
	defaultOpt.value = '';
	defaultOpt.textContent = '— keep current —';
	priority.append(defaultOpt);
	for (const p of ['P0', 'P1', 'P2', 'P3']) {
		const opt = create('option');
		opt.value = p;
		opt.textContent = p;
		priority.append(opt);
	}
	priorityRow.append(priority);
	form.append(priorityRow);

	const error = create('p', 'review-detail-error');
	error.hidden = true;
	form.append(error);

	const submit = create('button', 'btn btn-primary btn-sm');
	submit.type = 'submit';
	submit.textContent = 'Apply transition';
	form.append(submit);

	form.addEventListener('submit', async event => {
		event.preventDefault();
		error.hidden = true;
		submit.disabled = true;
		submit.textContent = 'Applying…';
		try {
			const bodyPayload = { status: select.value, reason: reason.value.trim() };
			if (priority.value) bodyPayload.priority = priority.value;
			const result = await api(
				`/sessions/${encodeURIComponent(session.id)}/safari-defects/${encodeURIComponent(finding.id)}/status`,
				{ method: 'POST', body: JSON.stringify(bodyPayload) }
			);
			if (result?.ok !== true) throw new Error(result?.error ?? 'The transition was rejected.');
			stamp.status = result.safariDefect?.status ?? stamp.status;
			await onTransitioned?.(result);
		} catch (err) {
			error.hidden = false;
			error.textContent = err?.message ?? 'The transition failed.';
		} finally {
			submit.disabled = false;
			submit.textContent = 'Apply transition';
		}
	});

	section.append(form);
	body.append(section);
	return section;
}

/**
 * Run-scoped queue card: ladder counts + one line per Safari-stamped
 * finding from GET /api/sessions/:id/safari-defects.
 */
export function appendSafariDefectQueueCard(card, create, data) {
	if (!data || !Array.isArray(data.queue) || data.queue.length === 0) return undefined;
	card.append(create('h3', '', `Safari defect review (${data.queue.length})`));
	const counts = data.counts ?? {};
	const parts = Object.entries(counts).map(([status, count]) => `${ladderStatusLabel(status)} ${count}`);
	if (parts.length) card.append(create('p', 'qe-notice', parts.join(' · ')));
	const list = create('ul', 'qe-list');
	for (const row of data.queue.slice(0, 100)) {
		const item = create('li', 'qe-phase');
		item.dataset.safariDefectStatus = row.safariDefectStatus;
		const parts2 = [
			ladderStatusLabel(row.safariDefectStatus),
			row.title,
			row.severity ?? null,
			row.outcome ? `outcome: ${row.outcome.replaceAll('_', ' ')}` : null,
			row.evidenceCaptured ? 'screenshot evidence' : null,
			row.linkedBugNumber ? `bug ${row.linkedBugNumber}` : null,
		].filter(Boolean);
		item.append(create('span', '', parts2.join(' · ')));
		list.append(item);
	}
	card.append(list);
	return card;
}

export { LADDER_TRANSITIONS, LADDER_LABELS };
