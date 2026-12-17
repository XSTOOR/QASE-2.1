/**
 * Skeleton screen validation tests (SF2, #23274).
 * Pure unit tests over deriveSkeletonObservations / validateSkeletonReplacement
 * / skeletonToClassificationInput / loadingHealthToClassificationInput.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_SKELETON_LIMITS,
	looksLikeSkeleton,
	deriveSkeletonObservations,
	validateSkeletonReplacement,
	skeletonToClassificationInput,
	loadingHealthToClassificationInput,
} from './skeletonScreen.js';

test('looksLikeSkeleton — vocabulary', () => {
	assert.equal(looksLikeSkeleton('div|.skeleton-card|Loading…'), true);
	assert.equal(looksLikeSkeleton('div|skeleton'), true);
	assert.equal(looksLikeSkeleton('div|shimmer'), true);
	assert.equal(looksLikeSkeleton('div|placeholder'), true);
	assert.equal(looksLikeSkeleton('div|.header'), false);
	assert.equal(looksLikeSkeleton(null), false);
	assert.equal(looksLikeSkeleton(''), false);
});

test('deriveSkeletonObservations — appearance + removal evidence', () => {
	const groups = [
		{ container: 'div|.skeleton-card', startedAt: 1000, records: [
			{ mutationType: 'added', target: { fingerprint: 'div|.skeleton-card' }, timestamp: 1000 },
		]},
		{ container: 'div|.skeleton-card', startedAt: 2500, records: [
			{ mutationType: 'removed', target: { fingerprint: 'div|.skeleton-card' }, timestamp: 2500 },
			{ mutationType: 'added', target: { fingerprint: 'div|.product-list' }, timestamp: 2600 },
		]},
	];
	const observations = deriveSkeletonObservations(groups);
	assert.equal(observations.length, 1);
	const obs = observations[0];
	assert.equal(obs.elementFingerprint, 'div|.skeleton-card');
	assert.equal(obs.presentSince, 1000);
	assert.equal(obs.removedAt, 2500);
	assert.equal(obs.contentAddedInScope, true);
});

test('validateSkeletonReplacement — replaced in time', () => {
	const validation = validateSkeletonReplacement({
		observation: { presentSince: 1000, removedAt: 2500, contentAddedInScope: true, elementFingerprint: 'div|.skeleton' },
		limits: { replaceWithinMs: 8000 },
		context: { now: 3000 },
	});
	assert.equal(validation.status, 'replaced-in-time');
	assert.equal(skeletonToClassificationInput(validation), null);
});

test('validateSkeletonReplacement — replaced late is a performance observation, not a defect', () => {
	const validation = validateSkeletonReplacement({
		observation: { presentSince: 1000, removedAt: 11_000, contentAddedInScope: true, elementFingerprint: 'div|.skeleton' },
		limits: { replaceWithinMs: 8000 },
		context: { now: 12_000 },
	});
	assert.equal(validation.status, 'replaced-late');
	const input = skeletonToClassificationInput(validation);
	assert.ok(input);
	assert.equal(input.defectKind, null); // honest: performance observation
});

test('validateSkeletonReplacement — never replaced (probe confirms busy)', () => {
	const validation = validateSkeletonReplacement({
		observation: { presentSince: 1000, removedAt: null, contentAddedInScope: false, elementFingerprint: 'div|.skeleton' },
		liveProbe: { stillBusy: true },
		limits: { replaceWithinMs: 2000 },
		context: { now: 10_000 },
	});
	assert.equal(validation.status, 'never-replaced');
	const input = skeletonToClassificationInput(validation);
	assert.equal(input.defectKind, 'stuck-loading');
});

test('validateSkeletonReplacement — resolved but no content', () => {
	const validation = validateSkeletonReplacement({
		observation: { presentSince: 1000, removedAt: 3000, contentAddedInScope: false, elementFingerprint: 'div|.skeleton' },
		liveProbe: { stillBusy: false, contentPresent: false },
		limits: { replaceWithinMs: 8000 },
		context: { now: 5000 },
	});
	assert.equal(validation.status, 'resolved-no-content');
	const input = skeletonToClassificationInput(validation);
	assert.equal(input.defectKind, 'lazy-content-missing');
});

test('validateSkeletonReplacement — no probe, no removal → requires verification (never a finding)', () => {
	const validation = validateSkeletonReplacement({
		observation: { presentSince: 1000, removedAt: null, contentAddedInScope: false, elementFingerprint: 'div|.skeleton' },
		liveProbe: { stillBusy: null },
		context: { now: 10_000 },
	});
	assert.equal(validation.status, 'requires-verification');
	const input = skeletonToClassificationInput(validation);
	assert.ok(input);
	assert.equal(input.details.uncertain, true);
	assert.equal(input.defectKind, null);
});

test('validateSkeletonReplacement — within window, still pending', () => {
	const validation = validateSkeletonReplacement({
		observation: { presentSince: 1000, removedAt: null, contentAddedInScope: false, elementFingerprint: 'div|.skeleton' },
		liveProbe: { stillBusy: true },
		limits: { replaceWithinMs: 8000 },
		context: { now: 2000 },
	});
	assert.equal(validation.status, 'pending');
	assert.equal(skeletonToClassificationInput(validation), null);
});

test('validateSkeletonReplacement — null observation returns null', () => {
	assert.equal(validateSkeletonReplacement({ observation: null }), null);
});

test('skeletonToClassificationInput — context carried into details', () => {
	const input = skeletonToClassificationInput({
		status: 'never-replaced', reason: 'r', elementFingerprint: 'div|.skeleton',
	}, { pageUrl: 'http://x/y', runId: 'run-1' });
	assert.equal(input.details.pageUrl, 'http://x/y');
	assert.equal(input.details.runId, 'run-1');
	assert.equal(input.details.skeletonStatus, 'never-replaced');
});

test('loadingHealthToClassificationInput — stuck vs waiting', () => {
	const stuck = loadingHealthToClassificationInput({
		classification: 'stuck-no-request', reason: 'stuck', presentMs: 10_000, inflightCount: 0,
	});
	assert.equal(stuck.defectKind, 'stuck-no-request');
	const waiting = loadingHealthToClassificationInput({
		classification: 'waiting', reason: 'ok', presentMs: 1000, inflightCount: 0,
	});
	assert.equal(waiting.defectKind, null); // observation, never a finding
	const missing = loadingHealthToClassificationInput(null);
	assert.equal(missing, null);
});

test('DEFAULT_SKELETON_LIMITS — sane defaults', () => {
	assert.ok(DEFAULT_SKELETON_LIMITS.replaceWithinMs > 0);
});
