import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	applyDefectStatusTransition,
	buildSafariDefectReviewQueue,
	defectReviewRow,
	onFindingReviewConfirmed,
	validateReviewerPriority,
	ENGINE_WRITABLE_STATUSES,
} from './safariDefectReview.js';
import { SAFARI_DEFECT_STATUSES } from './safariDefectConstants.js';

const stampedFinding = (overrides = {}) => ({
	id: 'f-1', title: 'Login broken', severity: 'high', url: 'http://x/login',
	safariDefect: {
		category: 'interactive-element', status: 'detected', outcome: 'application_defect',
		needsManualReview: false, engine: { engine: 'webkit' },
		...overrides,
	},
});

test('S7: the 8-state ladder is frozen and additive', () => {
	assert.equal(SAFARI_DEFECT_STATUSES.length, 8);
	assert.deepEqual(ENGINE_WRITABLE_STATUSES, ['detected', 'pending_review', 'needs_investigation']);
});

test('S7: detected → confirmed requires nothing but honest actor record', () => {
	const finding = stampedFinding();
	const stamp = applyDefectStatusTransition({ finding, to: 'confirmed', actor: { userId: 7, role: 'developer' } });
	assert.equal(stamp.status, 'confirmed');
	assert.equal(stamp.transition.from, 'detected');
	assert.equal(stamp.transition.actorUserId, 7);
	// The original stamp is never mutated silently.
	assert.equal(finding.safariDefect.status, 'detected');
});

test('S7: transitions outside the ladder are rejected', () => {
	const finding = stampedFinding();
	assert.throws(() => applyDefectStatusTransition({ finding, to: 'mystery' }), /one of:/);
	assert.throws(() => applyDefectStatusTransition({ finding, to: 'reported_in_qase' }), /Cannot transition/);
});

test('S7: terminal states have no outgoing transitions', () => {
	const rejected = stampedFinding({ status: 'rejected_not_a_defect' });
	assert.throws(() => applyDefectStatusTransition({ finding: rejected, to: 'confirmed', reason: 'retry' }), /terminal/i);
	const reported = stampedFinding({ status: 'reported_in_qase' });
	assert.throws(() => applyDefectStatusTransition({ finding: reported, to: 'pending_review', reason: 'reopen' }), /terminal/i);
});

test('S7: reported_in_qase requires a linked bug number', () => {
	const confirmed = stampedFinding({ status: 'approved_for_reporting' });
	assert.throws(() => applyDefectStatusTransition({ finding: confirmed, to: 'reported_in_qase', reason: 'shipped' }), /linked to a QASE bug/);
	const withBug = stampedFinding({ status: 'approved_for_reporting' });
	withBug.linkedBugNumber = 'BUG-42';
	const stamp = applyDefectStatusTransition({ finding: withBug, to: 'reported_in_qase', reason: 'shipped' });
	assert.equal(stamp.status, 'reported_in_qase');
});

test('S7: non-confirm transitions require a reason', () => {
	const finding = stampedFinding();
	assert.throws(() => applyDefectStatusTransition({ finding, to: 'rejected_not_a_defect', reason: '' }), /requires a reason/);
});

test('S7: unstamped findings are rejected honestly', () => {
	assert.throws(() => applyDefectStatusTransition({ finding: { id: 'f-2' }, to: 'confirmed' }), /no Safari defect stamp/);
});

test('S7: review queue rows carry the review surface', () => {
	const finding = stampedFinding();
	const row = defectReviewRow(finding);
	assert.equal(row.safariDefectStatus, 'detected');
	assert.equal(row.needsManualReview, false);
	assert.equal(row.hasBugReport, false);
});

test('S7: review queue text search over reviewer-visible fields', () => {
	const findings = [
		stampedFinding(),
		{ id: 'f-2', title: 'Broken cart link', severity: 'medium', safariDefect: { category: 'broken-link-navigation', status: 'pending_review', outcome: 'application_defect' } },
		{ id: 'f-3', title: 'Login contrast', severity: 'low', safariDefect: { category: 'accessibility', status: 'needs_investigation', outcome: 'application_defect' } },
	];
	const queue = buildSafariDefectReviewQueue(findings, { query: 'login' });
	assert.equal(queue.total, 2, 'both login findings match');
	assert.deepEqual(queue.queue.map(r => r.findingId), ['f-1', 'f-3']);
	const byStatus = buildSafariDefectReviewQueue(findings, { status: 'pending_review' });
	assert.equal(byStatus.total, 1);
	assert.equal(byStatus.queue[0].findingId, 'f-2');
	assert.deepEqual(queue.counts, { detected: 1, needs_investigation: 1 });
});

test('S7: unstamped findings never appear in the queue', () => {
	const queue = buildSafariDefectReviewQueue([{ id: 'x', title: 'plain finding' }]);
	assert.equal(queue.total, 0);
});

test('S7: confirm bridge transitions the ladder only after a bug exists', () => {
	const finding = stampedFinding();
	assert.equal(onFindingReviewConfirmed({ finding, reviewResult: { bugNumber: null } }), null);
	assert.equal(finding.safariDefect.status, 'detected');
	const result = onFindingReviewConfirmed({ finding, reviewResult: { bugNumber: 'BUG-9' } });
	assert.equal(result.bugNumber, 'BUG-9');
	assert.equal(finding.safariDefect.status, 'confirmed');
	assert.match(finding.safariDefect.transition.reason, /BUG-9/);
	// Unstamped findings are ignored, never stamped.
	assert.equal(onFindingReviewConfirmed({ finding: { id: 'y' }, reviewResult: { bugNumber: 'BUG-1' } }), null);
});

test('S7: reviewer priority validated against P0-P3', () => {
	assert.equal(validateReviewerPriority('p0'), 'P0');
	assert.equal(validateReviewerPriority('P3'), 'P3');
	assert.equal(validateReviewerPriority(null), null);
	assert.throws(() => validateReviewerPriority('urgent'), /P0/);
});
