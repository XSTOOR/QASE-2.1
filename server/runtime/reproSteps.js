/**
 * DOM Intelligence Phase 10 B — reproduction steps from real facts only (§14).
 *
 * Builds a reproduction block for a runtime finding candidate from facts
 * the monitoring actually captured. An absent fact renders "not recorded" —
 * nothing is ever invented. The block is plain data + text so every report
 * surface (markdown/HTML/PDF) can render it.
 */

const NOT_RECORDED = 'not recorded';

export function buildReproSteps(candidate = {}, context = {}) {
	const steps = [];

	steps.push({
		key: 'start',
		title: 'Starting page',
		detail: context.pageUrl ?? candidate.pageUrl ?? NOT_RECORDED,
	});

	steps.push({
		key: 'execution',
		title: 'Test case / step',
		detail: [
			candidate.testCaseId ?? context.testCaseId ?? null,
			candidate.stepId ?? context.stepId ?? null,
		].filter(Boolean).join(' / ') || NOT_RECORDED,
	});

	const interaction = candidate.interaction ?? context.interaction ?? null;
	steps.push({
		key: 'interaction',
		title: 'Interaction performed',
		detail: interaction
			? `${interaction.action ?? NOT_RECORDED} on ${interaction.selector ?? interaction.element ?? NOT_RECORDED}`
			: NOT_RECORDED,
	});

	steps.push({
		key: 'event',
		title: 'Network / runtime event observed',
		detail: [
			candidate.method ? `${candidate.method}` : null,
			candidate.url ?? null,
			Number.isInteger(candidate.status) ? `→ HTTP ${candidate.status}` : null,
			candidate.failure ?? null,
			candidate.kind ?? candidate.class ?? null,
		].filter(Boolean).join(' ') || NOT_RECORDED,
	});

	steps.push({
		key: 'expected',
		title: 'Expected behavior',
		detail: candidate.expected ?? context.expected ?? NOT_RECORDED,
	});

	steps.push({
		key: 'actual',
		title: 'Actual behavior',
		detail: candidate.actual ?? candidate.text ?? candidate.reason ?? NOT_RECORDED,
	});

	steps.push({
		key: 'error',
		title: 'Error details',
		detail: candidate.errorDetail ?? (candidate.stack ? String(candidate.stack).slice(0, 800) : null) ?? NOT_RECORDED,
	});

	steps.push({
		key: 'evidence',
		title: 'Evidence references',
		detail: (Array.isArray(candidate.evidenceRefs) && candidate.evidenceRefs.length)
			? candidate.evidenceRefs.join(', ')
			: (candidate.evidenceId ?? NOT_RECORDED),
	});

	return {
		diagnosticId: candidate.diagnosticId ?? candidate.id ?? null,
		generatedFrom: 'captured-monitoring-facts',
		confidence: candidate.confidence ?? null,
		steps,
	};
}

/** One-line markdown rendering for report surfaces. */
export function reproStepsToMarkdown(repro = {}) {
	const lines = (repro.steps ?? []).map((step, index) =>
		`${index + 1}. **${step.title}:** ${step.detail}`);
	return [`**Reproduction steps**${repro.confidence ? ` (correlation confidence: ${repro.confidence})` : ''}`, ...lines].join('\n');
}
