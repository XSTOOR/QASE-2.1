/**
 * DOM Intelligence Phase 10 — correlation confidence levels (§10).
 *
 * HIGH requires matching execution identifiers AND page/session context.
 * MEDIUM = shared page context plus a request reference.
 * LOW = timestamp-window evidence only.
 * UNCORRELATED = no defensible relationship.
 *
 * Temporal proximity alone can NEVER yield high confidence, and no level
 * claims causation — confidence describes the strength of the association
 * evidence, nothing more.
 */
export const CONFIDENCE_LEVELS = Object.freeze(['high', 'medium', 'low', 'uncorrelated']);
export const CONFIDENCE_LEVEL_LIST = CONFIDENCE_LEVELS;

/**
 * Derives the confidence of associating an observed record (error /
 * failed request / console event) with an execution context.
 *
 * @param {object} record   Observed record: {stepId, browserSessionId, pageUrl, ts}.
 * @param {object} context  Execution context: {stepId, browserSessionId, pageUrl, interactions?: [{ts, stepId, browserSessionId}]}.
 * @param {object} [options] {windowMs = 5000, interactionWindowMs = 5000}
 */
export function deriveConfidence(record = {}, context = {}, options = {}) {
	const windowMs = options.windowMs ?? 5000;
	const interactionWindowMs = options.interactionWindowMs ?? 5000;

	const sameStep = record.stepId != null && record.stepId === context.stepId;
	const sameSession = record.browserSessionId != null
		&& record.browserSessionId === context.browserSessionId;
	const samePage = record.pageUrl != null && record.pageUrl === context.pageUrl;
	const hasTs = Number.isFinite(record?.ts);
	const contextTs = Number.isFinite(context?.ts);

	// HIGH: execution ids AND page/session context line up, or the record
	// is step-stamped on the same browser session.
	if ((sameStep && sameSession) || (sameStep && samePage && sameSession)) return 'high';

	// MEDIUM: shared page context plus a defensible request reference, or a
	// step match on the same page.
	if (sameStep && samePage) return 'medium';
	if (sameSession && samePage && (hasTs && contextTs
		&& Math.abs(record.ts - context.ts) <= windowMs)) return 'medium';

	// LOW: an interaction exists within the window on the same session, or
	// the timestamps overlap with the context window AND the records do not
	// belong to a demonstrably different session (a different session's
	// background event is never associated by clock proximity alone).
	const sessionsKnown = record.browserSessionId != null && context.browserSessionId != null;
	const sameOrUnknownSession = !sessionsKnown || record.browserSessionId === context.browserSessionId;
	const interactions = Array.isArray(context.interactions) ? context.interactions : [];
	if (sameOrUnknownSession && hasTs && interactions.some(interaction =>
		Number.isFinite(interaction?.ts)
		&& interaction.stepId === record.stepId
		&& Math.abs(record.ts - interaction.ts) <= interactionWindowMs)) return 'low';
	if (sameOrUnknownSession && hasTs && contextTs && Math.abs(record.ts - context.ts) <= windowMs) return 'low';

	return 'uncorrelated';
}

/** Stamps `confidence` on a correlation result without changing its verdict. */
export function withConfidence(correlation = {}, record = {}, context = {}, options = {}) {
	return { ...correlation, confidence: deriveConfidence(record, context, options) };
}

export function isConfidenceLevel(value) {
	return CONFIDENCE_LEVELS.includes(value);
}
