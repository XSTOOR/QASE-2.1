/**
 * Scenario review workflow (DOM Intelligence Phase 10, #22036).
 *
 * Generated scenarios are stored as test cases in review_status 'draft'.
 * Nothing in 'draft' or 'rejected' may be executed. Only an explicit QA
 * approval (reviewStatus 'approved' + reviewer identity) unlocks execution —
 * the approval is an authenticated human action recorded on the case.
 *
 * This module owns the pure rules + the case conversion; the API layer
 * (server/domIntelligence/api.js) carries the HTTP/auth concerns.
 */
import { createHash } from 'node:crypto';
import { normalizeScenario, scenarioFingerprint } from './scenarioGeneration.js';

export const REVIEW_STATUSES = Object.freeze(['draft', 'approved', 'rejected']);

const text = (value, max = 2000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Converts one generated scenario into a test-case create payload.
 * Draft-first: reviewStatus 'draft', source 'auto', full provenance.
 */
export function scenarioToTestCase(scenario, { runId, url } = {}) {
	if (!scenario?.target?.elementId) return null;
	const runTag = runId ? `run-${String(runId).slice(0, 8)}`.toLowerCase() : 'dom';
	return {
		title: text(scenario.title, 300),
		description: [
			text(scenario.description, 900),
			`Category: ${scenario.category}. Priority: ${scenario.priority}.`,
			`Expectation (${scenario.expectationSource}): ${text(scenario.expectationReason, 300)}`,
			scenario.testData ? `Test data: ${text(JSON.stringify(scenario.testData), 300)}` : null,
		].filter(Boolean).join(' '),
		expected: text(scenario.expected, 1500) || null,
		steps: scenario.steps.map(step => text(step, 1000)),
		tags: [...new Set(['auto', 'dom', runTag, scenario.category])].slice(0, 12),
		source: 'auto',
		sourceRunId: runId ?? null,
		sourceUrl: url ?? null,
		reviewStatus: 'draft',
		domTarget: {
			scenarioId: scenario.scenarioId,
			elementId: scenario.target.elementId,
			tagName: scenario.target.tagName,
			elementType: scenario.target.elementType,
			cssSelector: scenario.target.cssSelector,
			xpathSelector: scenario.target.xpathSelector,
			accessibleName: scenario.target.accessibleName,
			inspectionId: scenario.inspectionId,
			category: scenario.category,
			priority: scenario.priority,
			expectationSource: scenario.expectationSource,
			fingerprint: scenarioFingerprint(scenario),
		},
	};
}

/**
 * Validates a review transition. Rules:
 *   - only draft → approved / rejected (and rejected → draft for reconsideration);
 *   - approval requires a reviewer identity;
 *   - 'approved' execution eligibility is derived here, never assumed.
 */
export function validateReviewTransition(record, { decision, reviewerId, note } = {}) {
	const current = record?.reviewStatus ?? 'approved';
	const verdict = String(decision ?? '').toLowerCase();
	if (!['approve', 'reject', 'reopen'].includes(verdict)) {
		return { ok: false, error: 'decision must be approve, reject or reopen.' };
	}
	if (verdict === 'approve') {
		if (current !== 'draft') return { ok: false, error: `only draft scenarios can be approved (current: ${current}).` };
		if (!reviewerId) return { ok: false, error: 'approval requires a reviewer identity.' };
		return {
			ok: true,
			patch: { reviewStatus: 'approved', reviewedBy: reviewerId, reviewedAt: new Date().toISOString(), reviewNote: text(note, 500) || null },
		};
	}
	if (verdict === 'reject') {
		if (current !== 'draft') return { ok: false, error: `only draft scenarios can be rejected (current: ${current}).` };
		if (!reviewerId) return { ok: false, error: 'rejection requires a reviewer identity.' };
		return {
			ok: true,
			patch: { reviewStatus: 'rejected', reviewedBy: reviewerId, reviewedAt: new Date().toISOString(), reviewNote: text(note, 500) || null },
		};
	}
	// reopen: rejected → draft (mistaken rejection)
	if (current !== 'rejected') return { ok: false, error: `only rejected scenarios can be reopened (current: ${current}).` };
	return { ok: true, patch: { reviewStatus: 'draft', reviewedBy: null, reviewedAt: null, reviewNote: null } };
}

/** The only gate execution consults: approved cases with a domTarget. */
export function executionEligible(record) {
	if ((record?.reviewStatus ?? 'approved') !== 'approved') return false;
	if (!record?.domTarget) return true; // classic case — legacy behavior preserved
	return Boolean(record.domTarget.elementId)
		&& Boolean(record.domTarget.cssSelector || record.domTarget.xpathSelector);
}

/**
 * Adapter for the Phase 7 engine: converts an approved case's domTarget +
 * body into the shape runFunctionalTests's testCases matching understands
 * (matched by css selector or accessible name in scenarios.js).
 */
export function scenarioToScenarioShape(record) {
	if (!record) return null;
	return {
		id: record.caseNumber,
		title: record.title,
		expected: record.expected,
		steps: record.steps ?? [],
		domTarget: record.domTarget,
	};
}
