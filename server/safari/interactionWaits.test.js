/**
 * Safari Phase 08 wait/validation/diff tests (ticket #24034).
 *
 * SAF-INT-0824..0840 series. Labeled-fake conventions:
 *   - wait engine: fake facade whose evaluate answers from a scripted
 *     condition timeline (met after N polls); injected clock — zero real
 *     time passes in timeout tests.
 *   - validation: fake facades / postStates covering the 6 statuses.
 *   - diff: fake snapshotService + comparator (Phase 05 shapes).
 *
 * HONESTY: these prove the server-side logic, NOT native Safari behavior.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createSafariWaitEngine, SAFARI_WAIT_CONDITIONS, buildWaitProbeScript } from './interactionWait.js';
import { validateInteractionOutcome, createSafariInteractionValidator, SAFARI_INTERACTION_STATUSES } from './interactionValidation.js';
import { createSafariInteractionDiffService, summarizeCounts } from './interactionDiff.js';
import { unwrapFacadeProbe } from './facadeProbe.js';

const CONFIG = { stepTimeoutMs: 1000, pollIntervalMs: 50 };

/** Fake facade whose evaluate answers per-call from a queue or fn. */
function fakeFacade(responder) {
	return { evaluate: async (script) => responder(script) };
}

/** Scripted clock: sleep resolves instantly but advances virtual time. */
function virtualClock() {
	let now = 0;
	return {
		sleep: async (ms) => { now += ms; },
		now: () => now,
		tick: (ms) => { now += ms; },
	};
}

describe('interactionWait (SAF-INT-0824..0830)', () => {
	test('SAF-INT-0824 element-visible met after dynamic appearance (INT-023 seed, no fixed sleep)', async () => {
		let calls = 0;
		const facade = fakeFacade(() => {
			calls += 1;
			return { ok: true, met: calls >= 3, observed: { present: true, visible: calls >= 3 } };
		});
		const engine = createSafariWaitEngine({ facade, config: CONFIG, clock: virtualClock() });
		const result = await engine.waitFor('element-visible', { selector: '#dyn' });
		assert.equal(result.ok, true);
		assert.equal(result.status, 'met');
		assert.equal(result.polls, 3);
		assert.equal(result.condition, 'element-visible');
	});

	test('SAF-INT-0825 timeout returns honest Synchronization-class record, last observed retained', async () => {
		const clock = virtualClock();
		const facade = fakeFacade(() => ({ ok: true, met: false, observed: { present: false, visible: false } }));
		const engine = createSafariWaitEngine({ facade, config: { stepTimeoutMs: 100, pollIntervalMs: 50 }, clock });
		const result = await engine.waitFor('element-visible', { selector: '#never' });
		assert.equal(result.ok, false);
		assert.equal(result.status, 'timeout');
		assert.ok(result.reason.includes('Synchronization category'));
		assert.deepEqual(result.observed, { present: false, visible: false });
		assert.ok(result.polls >= 2);
	});

	test('SAF-INT-0826 all 11 conditions are in the vocabulary and probe-able', () => {
		assert.equal(SAFARI_WAIT_CONDITIONS.length, 11);
		for (const condition of SAFARI_WAIT_CONDITIONS) {
			const script = buildWaitProbeScript(condition, { selector: '#x' });
			assert.ok(script.includes(`CONDITIONS[${JSON.stringify(condition)}]`), `${condition} probe missing`);
		}
	});

	test('SAF-INT-0826b password-type values are never harvested by wait/validation probes (reviewer security fix)', () => {
		const script = String(buildWaitProbeScript('element-clickable', { selector: '#pw' }));
		assert.match(script, /isSensitive/, 'sensitive-input guard missing in wait probe');
		assert.match(script, /password/, 'password-type check missing in wait probe');
	});

	test('SAF-INT-0827 unknown condition is rejected up front (never a silent pass)', async () => {
		const engine = createSafariWaitEngine({ facade: fakeFacade(() => ({})), config: CONFIG, clock: virtualClock() });
		const result = await engine.waitFor('wait-forever', {});
		assert.equal(result.status, 'probe-failed');
		assert.ok(result.reason.includes('Unknown condition'));
	});

	test('SAF-INT-0828 probe failure (evaluate throws) is honest, never met', async () => {
		const facade = fakeFacade(() => { throw new Error('evaluate exploded'); });
		const engine = createSafariWaitEngine({ facade, config: CONFIG, clock: virtualClock() });
		const result = await engine.waitFor('url-changed', { fromUrl: 'http://a/' });
		assert.equal(result.status, 'probe-failed');
		assert.ok(result.reason.includes('evaluate failed'));
	});

	test('SAF-INT-0829 dom-updated condition observes digest change', async () => {
		let digest = '100';
		const facade = fakeFacade(() => {
			const met = digest !== '100';
			return { ok: true, met, observed: { digest } };
		});
		const engine = createSafariWaitEngine({ facade, config: CONFIG, clock: virtualClock() });
		const first = await engine.waitFor('dom-updated', { fromDigest: '100' });
		assert.equal(first.ok, false); // not yet changed
		digest = '105';
		const second = await engine.waitFor('dom-updated', { fromDigest: '100' });
		assert.equal(second.ok, true);
	});

	test('SAF-INT-0830 helpers cover the prompt §3.2 condition list', async () => {
		const facade = fakeFacade(() => ({ ok: true, met: true, observed: {} }));
		const engine = createSafariWaitEngine({ facade, config: CONFIG, clock: virtualClock() });
		for (const [name, promise] of [
			['elementPresent', engine.elementPresent('#x')],
			['elementVisible', engine.elementVisible('#x')],
			['elementClickable', engine.elementClickable('#x')],
			['elementDisappeared', engine.elementDisappeared('#x')],
			['urlChanged', engine.urlChanged('http://a/')],
			['textChanged', engine.textChanged('#x', 'old')],
			['attributeChanged', engine.attributeChanged('#x', 'aria-expanded', 'false')],
			['stateChanged', engine.stateChanged('#x', 'disabled', true)],
			['domUpdated', engine.domUpdated('100')],
			['modalVisible', engine.modalVisible()],
			['navigationComplete', engine.navigationComplete()],
		]) {
			const result = await promise;
			assert.equal(result.ok, true, `${name} helper should meet immediately`);
		}
	});

	test('SAF-INT-0830b constructor guards', () => {
		assert.throws(() => createSafariWaitEngine({}), /requires the page facade/);
		assert.throws(() => createSafariWaitEngine({ facade: fakeFacade(() => ({})) }), /requires the resolved interaction config/);
	});
});

describe('interactionValidation (SAF-INT-0831..0837)', () => {
	const dispatched = { ok: true, status: 'dispatched', dispatched: true };

	test('SAF-INT-0831 dispatched + expected effect observed ⇒ Passed (§3.3 example)', async () => {
		const facade = fakeFacade(async (script) => {
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/dashboard', readyState: 'complete', modalCount: 0 };
			return { ok: true, present: true, visible: true };
		});
		const result = await validateInteractionOutcome({ action: dispatched, expected: { urlContains: '/dashboard' }, facade });
		assert.equal(result.status, 'Passed');
	});

	test('SAF-INT-0832 dispatched but dashboard did not open ⇒ Failed (§3.3 example, INT-024 seed)', async () => {
		const facade = fakeFacade(async (script) => {
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/login', readyState: 'complete', modalCount: 0 };
			return { ok: true, present: false, visible: false };
		});
		const result = await validateInteractionOutcome({ action: dispatched, expected: { urlContains: '/dashboard' }, facade });
		assert.equal(result.status, 'Failed');
		assert.ok(result.reason.includes('expected'));
		assert.ok(result.reason.includes('login'));
	});

	test('SAF-INT-0833 automation failure ⇒ Error, never Failed (app defects separated)', async () => {
		const action = { ok: false, status: 'automation-failed', dispatched: false, automationError: 'stale-element', automationMessage: 'stale element reference' };
		const result = await validateInteractionOutcome({ action, expected: { urlContains: '/x' }, facade: null });
		assert.equal(result.status, 'Error');
		assert.ok(result.reason.includes('automation'));
		assert.ok(result.reason.includes('not an application defect'));
	});

	test('SAF-INT-0834 refusal (destructive/authorization) ⇒ Skipped, honest reason', async () => {
		const action = { ok: false, status: 'refused', dispatched: false, reason: 'Action labeled "Delete account" matches the destructive refusal set' };
		const result = await validateInteractionOutcome({ action, expected: { urlContains: '/x' }, facade: null });
		assert.equal(result.status, 'Skipped');
		assert.ok(result.reason.includes('destructive'));
	});

	test('SAF-INT-0835 no expected result ⇒ Needs Review (honest, never synthetic Passed)', async () => {
		const result = await validateInteractionOutcome({ action: dispatched, expected: {}, facade: null });
		assert.equal(result.status, 'Needs Review');
		assert.ok(result.reason.includes('no expected result'));
	});

	test('SAF-INT-0836 instrumentation unavailable ⇒ Needs Review with stated reason', async () => {
		const result = await validateInteractionOutcome({ action: dispatched, expected: { urlContains: '/x' }, facade: null });
		assert.equal(result.status, 'Needs Review');
		assert.ok(result.reason.includes('cannot be observed'));
	});

	test('SAF-INT-0837 stateChange/attributeValue/textContains/modalVisible checks', async () => {
		const facade = fakeFacade(async (script) => {
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/x', readyState: 'complete', modalCount: 1 };
			if (script.includes('disabled:')) return { ok: true, present: true, disabled: true, checked: false, value: 'hi' };
			if (script.includes('getAttribute')) return { ok: true, value: 'true' };
			if (script.includes('textContent')) return { ok: true, text: 'Saved successfully' };
			return { ok: true, present: true, visible: true };
		});
		const r1 = await validateInteractionOutcome({ action: dispatched, expected: { stateChange: { selector: '#btn', state: 'disabled', value: true } }, facade });
		assert.equal(r1.status, 'Passed');
		const r2 = await validateInteractionOutcome({ action: dispatched, expected: { attributeValue: { selector: '#btn', attribute: 'aria-expanded', value: 'true' } }, facade });
		assert.equal(r2.status, 'Passed');
		const r3 = await validateInteractionOutcome({ action: dispatched, expected: { textContains: { selector: '#msg', text: 'Saved' } }, facade });
		assert.equal(r3.status, 'Passed');
		const r4 = await validateInteractionOutcome({ action: dispatched, expected: { modalVisible: true }, facade });
		assert.equal(r4.status, 'Passed');
			// Negative: modal expected but none present
		const facade2 = fakeFacade(async (script) => {
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/x', readyState: 'complete', modalCount: 0 };
			return { ok: true, present: true, visible: true };
		});
		const r5 = await validateInteractionOutcome({ action: dispatched, expected: { modalVisible: true }, facade: facade2 });
		assert.equal(r5.status, 'Failed');
	});

	test('SAF-INT-0837b diffSummary expectation compares against the attached diff', async () => {
		const diff = { counts: { added: 1, removed: 0, modified: 0 } };
		const ok = await validateInteractionOutcome({ action: dispatched, expected: { diffSummary: { added: 1 } }, facade: null, postState: { url: 'x', visible: {}, hidden: {}, text: {}, attributes: {}, states: {}, modal: 0, ready: 'complete' }, diff });
		assert.equal(ok.status, 'Passed');
		const bad = await validateInteractionOutcome({ action: dispatched, expected: { diffSummary: { added: 2 } }, facade: null, postState: { url: 'x', visible: {}, hidden: {}, text: {}, attributes: {}, states: {}, modal: 0, ready: 'complete' }, diff });
		assert.equal(bad.status, 'Failed');
	});

	test('SAF-INT-0837c the six statuses are exactly the prompt §3.3 table', () => {
		assert.deepStrictEqual([...SAFARI_INTERACTION_STATUSES], ['Passed', 'Failed', 'Blocked', 'Skipped', 'Needs Review', 'Error']);
	});

	test('SAF-INT-0837d unobservable element probe ⇒ Needs Review (never a guessed verdict)', async () => {
		const facade = fakeFacade(async (script) => {
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/x', readyState: 'complete', modalCount: 0 };
			return { ok: true, present: false, visible: false }; // probe present but element missing → visible:false recorded, but elementVisible expects null when throw... use throwing probe:
		});
		// A throwing element probe records null → Needs Review
		const facade2 = fakeFacade(async (script) => {
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/x', readyState: 'complete', modalCount: 0 };
			throw new Error('probe exploded');
		});
		const result = await validateInteractionOutcome({ action: dispatched, expected: { elementVisible: '#gone' }, facade: facade2 });
		assert.equal(result.status, 'Needs Review');
		assert.ok(result.reason.includes('could not be observed'));
	});
});

describe('interactionDiff (SAF-INT-0838..0840)', () => {
	function fakeSnapshotService(overrides = {}) {
		return {
			captureSnapshot: async (context) => ({ status: 'completed', records: [], context, ...overrides }),
		};
	}
	function fakeComparator(diff) {
		return { compare: async () => diff };
	}

	test('SAF-INT-0838 aroundAction captures before/after and returns diffId + counts', async () => {
		const comparator = fakeComparator({ status: 'completed', changes: [
			{ type: 'added' }, { type: 'removed' }, { type: 'modified' }, { type: 'reordered' },
		] });
		const service = createSafariInteractionDiffService({ snapshotService: fakeSnapshotService(), comparator });
		const actionRan = [];
		const result = await service.aroundAction(async () => { actionRan.push(1); return { ok: true }; }, { runId: 'r1' });
		assert.equal(result.ok, true);
		assert.ok(result.diffId.startsWith('interaction-diff-'));
		assert.equal(actionRan.length, 1);
		assert.equal(result.counts.total, 4);
		assert.equal(result.counts.added, 1);
		assert.equal(result.counts.removed, 1);
		assert.equal(result.counts.modified, 1);
	});

	test('SAF-INT-0839 snapshot service unavailable ⇒ honest degraded record, action still runs (INT-025-class evidence honesty)', async () => {
		const service = createSafariInteractionDiffService({ snapshotService: null, comparator: fakeComparator({ status: 'completed', changes: [] }) });
		let ran = false;
		const result = await service.aroundAction(async () => { ran = true; return { ok: true }; });
		assert.equal(ran, true); // validation never blocked by missing diff evidence
		assert.equal(result.ok, false);
		assert.equal(result.status, 'snapshot-unavailable');
		assert.ok(result.reason.includes('No Phase 05 snapshot service'));
		assert.equal(result.diff, null);
	});

	test('SAF-INT-0840 comparison failure is honest (never a fabricated diff)', async () => {
		const comparator = fakeComparator({ status: 'failed', reason: 'comparison budget exceeded' });
		const service = createSafariInteractionDiffService({ snapshotService: fakeSnapshotService(), comparator });
		const result = await service.aroundAction(async () => ({ ok: true }));
		assert.equal(result.ok, false);
		assert.ok(result.reason.includes('comparison budget exceeded'));
		assert.equal(result.diff, null);
	});

	test('SAF-INT-0840b summarizeCounts tolerates compareSnapshots category vocabulary', () => {
		const counts = summarizeCounts({ changes: [
			{ type: 'added' }, { type: 'inserted' }, { type: 'removed' }, { type: 'attribute-modified' }, { type: 'text-modified' }, { type: 'moved' }, { type: 'reordered' },
		] });
		assert.equal(counts.added, 2);
		assert.equal(counts.removed, 1);
		assert.equal(counts.modified, 2);
		assert.equal(counts.moved, 2);
		assert.equal(counts.total, 7);
		assert.equal(summarizeCounts(null), null);
	});
});

describe('reviewer security fix: password-value masking (ticket #24034)', () => {
	test('SAF-INT-0841 stateChange probe script masks password-type values at the source', async () => {
		// Inspect the script the validation engine sends to facade.evaluate:
		// password-type input values must never be harvested.
		let sentScript = '';
		const facade = { evaluate: async (script) => {
			sentScript = script;
			if (script.includes('location.href')) return { ok: true, url: 'https://app.test/x', readyState: 'complete', modalCount: 0 };
			return { ok: true, present: true, disabled: false, checked: false, value: null };
		} };
		const validator = createSafariInteractionValidator({ facade });
		// capturePostState exercises the same readState probe set (async)
		await validator.validate({
			action: { dispatched: true, ok: true, status: 'dispatched' },
			expected: { stateChange: { selector: '#pw', state: 'value', value: 'x' } },
		});
		assert.match(String(sentScript), /isSensitive/, 'sensitive-input guard missing in stateChange probe');
		assert.match(String(sentScript), /password/, 'password-type check missing in stateChange probe');
	});

	test('SAF-INT-0842 facadeProbe: status envelope without value/data yields null, not the envelope', () => {
		assert.equal(unwrapFacadeProbe({ ok: true, status: 'initialized' }), null);
		assert.deepEqual(unwrapFacadeProbe({ ok: true, status: 'initialized', value: { ok: true, met: true } }), { ok: true, met: true });
		assert.deepEqual(unwrapFacadeProbe({ ok: true, met: true, observed: { x: 1 } }), { ok: true, met: true, observed: { x: 1 } });
	});
});
