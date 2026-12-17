/**
 * Phase 09 D (#22753) unit tests: the 8-status finding lifecycle vocabulary
 * and its initial-derivation rules. No mocks of the engine — pure function
 * coverage over classify.js outputs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDynamicObservation } from './classify.js';
import {
	FINDING_LIFECYCLE,
	FINDING_LIFECYCLE_LIST,
	isValidLifecycleTransition,
	deriveInitialLifecycle,
	summarizeFindingLifecycles,
} from './findingLifecycle.js';

test('lifecycle vocabulary has exactly the 8 statuses', () => {
	assert.equal(FINDING_LIFECYCLE_LIST.length, 8);
	assert.deepEqual(FINDING_LIFECYCLE_LIST, [
		'detected', 'potential issue', 'requires verification', 'verified defect',
		'expected behavior', 'false positive', 'not reproducible', 'unsupported',
	]);
});

test('lifecycle transitions are forward-only and terminal states never reopen', () => {
	// Forward chain.
	assert.ok(isValidLifecycleTransition('detected', 'potential issue'));
	assert.ok(isValidLifecycleTransition('potential issue', 'requires verification'));
	assert.ok(isValidLifecycleTransition('requires verification', 'verified defect'));
	// Skipping ahead is legal.
	assert.ok(isValidLifecycleTransition('detected', 'verified defect'));
	// Backwards never.
	assert.equal(isValidLifecycleTransition('verified defect', 'detected'), false);
	assert.equal(isValidLifecycleTransition('requires verification', 'potential issue'), false);
	// Terminal states accept no outgoing transition.
	for (const terminal of ['expected behavior', 'false positive', 'not reproducible', 'unsupported']) {
		for (const target of FINDING_LIFECYCLE_LIST) {
			assert.equal(isValidLifecycleTransition(terminal, target), false, `${terminal} → ${target} must be illegal`);
		}
	}
	// Terminal targets reachable from any non-terminal state.
	assert.ok(isValidLifecycleTransition('detected', 'expected behavior'));
	assert.ok(isValidLifecycleTransition('potential issue', 'false positive'));
	assert.ok(isValidLifecycleTransition('requires verification', 'not reproducible'));
	// Unknown values rejected.
	assert.equal(isValidLifecycleTransition('nope', 'detected'), false);
	assert.equal(isValidLifecycleTransition('detected', 'nope'), false);
	assert.equal(isValidLifecycleTransition('detected', 'detected'), false);
});

test('expected dynamic change classifies to expected-behavior lifecycle (terminal)', () => {
	const classification = classifyDynamicObservation({ source: 'mutation', expected: true });
	assert.equal(classification.dynamicClass, 'Expected Dynamic Change');
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.EXPECTED_BEHAVIOR);
	assert.equal(classification.finding, false);
});

test('unsupported observations get the unsupported lifecycle, never a finding', () => {
	const classification = classifyDynamicObservation({ source: 'network', unsupported: true, details: { reason: 'CDP not available on firefox' } });
	assert.equal(classification.dynamicClass, 'Unsupported/Not Tested');
	assert.equal(classification.unsupported, true);
	assert.equal(classification.finding, false);
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.UNSUPPORTED);
});

test('uncertain mutation changes require verification', () => {
	const classification = classifyDynamicObservation({ source: 'mutation', details: { uncertain: true } });
	assert.equal(classification.dynamicClass, 'Requires Verification');
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.REQUIRES_VERIFICATION);
	assert.equal(classification.finding, false);
});

test('findings without evidence are Potential Issue — never auto-Verified Defect', () => {
	const classification = classifyDynamicObservation({ source: 'rendering', defectKind: 'flicker' });
	assert.ok(classification.finding);
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.POTENTIAL_ISSUE);
});

test('findings WITH captured evidence derive Verified Defect honestly', () => {
	const classification = classifyDynamicObservation({
		source: 'rendering', defectKind: 'layout-shift',
		details: { evidenceRef: 'dyn-evidence-1' },
	});
	assert.ok(classification.finding);
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.VERIFIED_DEFECT);
});

test('informational and performance observations stay Detected', () => {
	const spa = classifyDynamicObservation({ source: 'spa' });
	assert.equal(spa.dynamicClass, 'Informational');
	assert.equal(spa.findingLifecycle, FINDING_LIFECYCLE.DETECTED);
	const perf = classifyDynamicObservation({ source: 'network' });
	assert.equal(perf.dynamicClass, 'Performance Observation');
	assert.equal(perf.findingLifecycle, FINDING_LIFECYCLE.DETECTED);
});

// #24955: a transition that RAN and was canceled by the app (deliberate-
// disappear: opacity fades, display:none interrupts the last ms) is a
// completed animation lifecycle, never a defect finding under the PASSIVE
// engine. The disappearance itself is the render sampler's business.
test('canceled-by-app animations are informational, never findings', () => {
	const classification = classifyDynamicObservation({
		source: 'animation',
		defectKind: 'incomplete-animation-state',
		details: {
			animationId: 'transitioncancel:div|#target|Disappearing:opacity',
			animationType: 'css-transition',
			animationState: 'canceled-by-app',
			reason: 'Animation transitioncancel:div|#target|Disappearing:opacity canceled-by-app.',
		},
	});
	assert.equal(classification.dynamicClass, 'Informational');
	assert.equal(classification.finding, false);
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.DETECTED);
});

test('deriveInitialLifecycle maps the class shortcuts directly', () => {
	assert.equal(deriveInitialLifecycle({ dynamicClass: 'Expected Dynamic Change' }), 'expected behavior');
	assert.equal(deriveInitialLifecycle({ dynamicClass: 'Unsupported/Not Tested' }), 'unsupported');
	assert.equal(deriveInitialLifecycle(null), null);
});

test('summarizeFindingLifecycles counts only real statuses', () => {
	const counts = summarizeFindingLifecycles([
		{ findingLifecycle: 'detected' },
		{ findingLifecycle: 'detected' },
		{ findingLifecycle: 'potential issue' },
		{ dynamicClass: 'Informational' }, // no lifecycle → not counted
	]);
	assert.deepEqual(counts, { detected: 2, 'potential issue': 1 });
	assert.deepEqual(summarizeFindingLifecycles([]), {});
});
