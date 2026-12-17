/**
 * DOM Engine module status card (Phase 13.2).
 *
 * Renders the live module-level execution state of the DOM Intelligence
 * Engine inside the EXISTING QA evidence workspace — attached by
 * qaEvidenceView.js, styled with the existing qe-card classes. No new
 * transport: the data arrives with the polled session state
 * (session.hybrid.domIntelligence), which the engine streams through the
 * existing runStore/SSE channel at every module transition.
 *
 * HONESTY CONTRACT
 * - Only ACTUAL counts are rendered. A module with no measurable check
 *   counts shows its status + reason — never an invented percentage.
 * - The card renders ONLY when domIntelligence data exists (all DOM flags
 *   OFF → absent, byte-identical workspace).
 * - Partial/interrupted runs show their real last state; a module left
 *   running/pending when the run ended keeps that status visibly.
 */

import { safariPhaseStatuses } from './safariRunProvenance.js';

const MODULE_LABELS = {
	inspection: 'DOM Inspection',
	snapshot: 'Snapshot & Change Detection',
	layout: 'CSS & Layout Analysis',
	accessibility: 'Accessibility Analysis',
	functional: 'DOM Interaction Testing',
	interaction: 'Unified DOM Interaction Testing',
	dynamic: 'Dynamic DOM & Animation',
	runtime: 'Network & Runtime Validation',
	'scenario-generation': 'AI Test Case Generation',
	'bug-detection': 'Bug Detection & Evidence'
};

const STATUS_TONES = {
	completed: 'pass',
	running: 'active',
	pending: 'neutral',
	failed: 'fail',
	skipped: 'gap',
	cancelled: 'gap',
	'partially completed': 'gap'
};

/** Appends the DOM Engine module card into `root` (a .qe-card section). */
export function appendDomModulesCard(root, create, domIntelligence, { live = false, session = null } = {}) {
	if (!domIntelligence || !Array.isArray(domIntelligence.modules) || domIntelligence.modules.length === 0) return;
	const modules = domIntelligence.modules;
	root.appendChild(Object.assign(document.createElement('h3'), { textContent: `DOM Engine Modules (${modules.filter(m => m.status === 'completed' || m.status === 'partially completed').length}/${modules.length})` }));
	root.appendChild(Object.assign(document.createElement('p'), { className: 'qe-dom-modules-note', textContent: live ? 'Module statuses update live as the run progresses.' : 'Final module statuses for this run.' }));
	// Phase 13 S3 (#23582): the spec's 9-state phase display vocabulary
	// projected from the SAME module rows (status determined by actual
	// validation results; a completed module with limitations reads
	// 'Completed with Warnings', never 'Passed'). Hidden when the projection
	// yields nothing — the card renders exactly as before.
	const phaseRows = session ? safariPhaseStatuses(session) : null;
	const phasesByModule = new Map((phaseRows ?? []).map(phase => [phase.moduleId, phase]));
	if (phaseRows) {
		const legend = document.createElement('p');
		legend.className = 'qe-dom-modules-note';
		legend.textContent = 'Phase-level status reflects actual validation results — a module whose process finished is not "Passed" unless its checks passed.';
		root.append(legend);
	}
	const list = document.createElement('ul');
	list.className = 'qe-list qe-dom-modules';
	for (const module of modules) {
		const row = document.createElement('li');
		row.className = 'qe-dom-module';
		row.dataset.status = module.status;
		const mark = document.createElement('span');
		mark.className = 'qe-badge';
		mark.dataset.tone = STATUS_TONES[module.status] ?? 'neutral';
		// Phase 13 S3 (#23582): phase-level display status label (9-state
		// vocabulary) when available; the raw engine status otherwise.
		const phase = phasesByModule.get(module.id);
		mark.textContent = phase
			? phase.status
			: (module.status === 'partially completed' ? 'partial' : module.status);
		if (phase) mark.dataset.phaseStatus = phase.status;
		row.append(mark);
		const name = document.createElement('strong');
		name.textContent = ` ${MODULE_LABELS[module.id] ?? module.id}`;
		row.append(name);
		// ACTUAL counts only; a module without measurable counts shows
		// status + reason, never a percentage.
		const checks = module.checks;
		if (checks && (checks.total != null || checks.passed != null || checks.failed != null)) {
			const counts = document.createElement('small');
			const parts = [];
			if (checks.total != null) parts.push(`${checks.total} checks`);
			if (checks.passed != null) parts.push(`${checks.passed} passed`);
			if (checks.failed != null) parts.push(`${checks.failed} failed`);
			if (checks.skipped) parts.push(`${checks.skipped} skipped`);
			counts.textContent = parts.join(' · ');
			row.append(counts);
		}
		if (typeof module.findings === 'number' && module.findings > 0) {
			const findings = document.createElement('small');
			findings.textContent = `${module.findings} finding${module.findings === 1 ? '' : 's'}`;
			row.append(findings);
		}
		if (module.reason) {
			const reason = document.createElement('small');
			reason.className = 'qe-dom-module-reason';
			reason.textContent = String(module.reason).slice(0, 160);
			row.append(reason);
		}
		list.append(row);
	}
	root.append(list);
}
