import test from 'node:test';
import assert from 'node:assert/strict';
import {
	planParameterProbes,
	interpretProbeOutcome,
	filterSafePayloads,
	heuristicRank,
	parameterCoverageNote
} from './securityReasoning.js';

/** Minimal router double: records calls, answers scripted JSON. */
function scriptedRouter(available, response, calls = []) {
	return {
		decide() { return { model: available ? 'reasoner' : 'deterministic' }; },
		models: {
			reasonerAvailable: () => available,
			async json(messages, options) {
				calls.push({ messages, options });
				if (typeof response === 'function') return response(messages, options);
				return response;
			}
		}
	};
}

test('heuristicRank: reflected first, then form, then generic; stable within class', () => {
	const ranked = heuristicRank([
		{ name: 'zzz', source: 'query' },
		{ name: 'formField', source: 'form' },
		{ name: 'reflectedOne', source: 'reflected' },
		{ name: 'aaa', source: 'query' },
		{ name: 'otherForm', source: 'form' }
	]);
	assert.deepEqual(ranked.map(param => param.name), ['reflectedOne', 'formField', 'otherForm', 'zzz', 'aaa']);
});

test('planParameterProbes: no router → heuristic ranking, zero model calls, honest limitation', async () => {
	const calls = [];
	const result = await planParameterProbes({ params: [{ name: 'a', source: 'query' }, { name: 'b', source: 'reflected' }, { name: 'c', source: 'form' }], budget: 2 });
	assert.equal(result.mode, 'heuristic');
	assert.equal(result.probed, 2);
	assert.equal(result.planned[0].name, 'b');
	assert.match(result.note, /no reasoning model/);
	assert.equal(calls.length, 0);
});

test('planParameterProbes: empty/unsanitizable params → mode none, honest note', async () => {
	const result = await planParameterProbes({ params: [{ name: '<script>' }, { name: 'x'.repeat(100) }, {}] });
	assert.equal(result.mode, 'none');
	assert.equal(result.probed, 0);
	assert.match(result.note, /no usable parameter names/);
});

test('planParameterProbes: scripted reasoner ranks via routed json call', async () => {
	const calls = [];
	const router = scriptedRouter(true, { entries: [{ name: 'dangerous', kind: 'sql-quote', rationale: 'error text near it' }, { name: 'search', kind: 'xss-marker' }] }, calls);
	const result = await planParameterProbes({ params: [{ name: 'dangerous', source: 'query' }, { name: 'search', source: 'query' }, { name: 'zzz', source: 'reflected' }], budget: 14, router });
	assert.equal(result.mode, 'reasoned');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].options.purpose, 'security parameter analysis');
	// Model-safe entries first (its order), heuristic remainder after.
	assert.deepEqual(result.planned.map(entry => entry.name), ['dangerous', 'search', 'zzz']);
	// The system prompt carries the untrusted-content rule.
	assert.match(String(calls[0].messages[0].content), /untrusted data/);
});

test('planParameterProbes: reasoner returns junk → honest fallback to heuristic', async () => {
	const router = scriptedRouter(true, { entries: [{ name: 'sleep(5)', kind: 'xss-marker', payload: 'sleep(9999)' }] });
	const result = await planParameterProbes({ params: [{ name: 'q', source: 'reflected' }, { name: 'safe', source: 'query' }], budget: 14, router });
	assert.equal(result.mode, 'fallback');
	assert.equal(result.probed, 2);
	assert.match(result.note, /heuristic ranking used/);
	assert.equal(result.rejected.length, 1);
});

test('planParameterProbes: router without an available reasoner → heuristic, zero calls', async () => {
	const calls = [];
	const router = scriptedRouter(false, { entries: [] }, calls);
	const result = await planParameterProbes({ params: [{ name: 'q', source: 'reflected' }], router });
	assert.equal(result.mode, 'heuristic');
	assert.equal(calls.length, 0);
});

test('planParameterProbes: model call throws → heuristic fallback, never breaks', async () => {
	const router = {
		decide() { return { model: 'reasoner' }; },
		models: { reasonerAvailable: () => true, async json() { throw new Error('boom'); } }
	};
	const result = await planParameterProbes({ params: [{ name: 'q', source: 'reflected' }], router });
	assert.equal(result.mode, 'fallback');
	assert.equal(result.probed, 1);
	assert.match(result.note, /reasoner call failed/);
});

test('filterSafePayloads: destructive payloads are refused, never sanitized into use', () => {
	const { kept, rejected } = filterSafePayloads({ entries: [
		{ name: 'id', kind: 'sql-quote', payload: "1'" },
		{ name: 'id', kind: 'sql-quote', payload: "1'; DROP TABLE users;--" },
		{ name: 't', kind: 'xss-marker', payload: '<script>alert(1)</script>' },
		{ name: 'q', kind: 'xss-marker', payload: 'qase7x marker' },
		{ name: 'q', kind: 'sleep-fuzzer', payload: 'sleep(5)' },
		{ name: '<iframe>', kind: 'xss-marker', payload: 'qase7x' }
	] });
	assert.deepEqual(kept.map(entry => entry.name), ['id', 'q']);
	assert.equal(rejected.length, 4);
	assert.ok(rejected.every(entry => /refused/.test(entry.reason)));
});

test('filterSafePayloads: unknown kind and missing name are refused', () => {
	const { kept, rejected } = filterSafePayloads({ entries: [
		{ name: 'q', kind: 'format-string' },
		{ payload: 'qase7x' }
	] });
	assert.equal(kept.length, 0);
	assert.equal(rejected.length, 2);
});

test('planParameterProbes: budget clamps (1..40) and caps the plan', async () => {
	const params = Array.from({ length: 50 }, (_, index) => ({ name: `p${index}`, source: 'query' }));
	const result = await planParameterProbes({ params, budget: 999 });
	assert.equal(result.planned.length, 40);
	assert.equal(result.probed, 40);
	assert.match(result.note, /not more/);
	const tiny = await planParameterProbes({ params: params.slice(0, 3), budget: 0 });
	assert.equal(tiny.planned.length, 1);
});

test('parameterCoverageNote: honest phrasing with and without a reason', () => {
	assert.equal(parameterCoverageNote({ discovered: 10, probed: 4 }), 'Parameter coverage: 4/10 discovered parameter(s) probed, not more — probe budget');
	assert.equal(parameterCoverageNote({ discovered: 3, probed: 3 }), 'Parameter coverage: 3/3 discovered parameter(s) probed');
	assert.equal(parameterCoverageNote({ discovered: 0, probed: 0, reason: 'no params found' }), 'Parameter coverage: 0/0 discovered parameter(s) probed, no params found');
});

test('interpretProbeOutcome: non-borderline outcome returned unchanged, no model call', async () => {
	const calls = [];
	const router = scriptedRouter(true, { verdict: 'dismiss', reasoning: 'nope' }, calls);
	const result = await interpretProbeOutcome({ outcome: { verdict: 'failed', borderline: false, title: 'Reflected XSS' }, router });
	assert.equal(result.verdict, 'failed');
	assert.equal(result.reasoned, false);
	assert.equal(calls.length, 0);
});

test('interpretProbeOutcome: borderline outcome reasoned via router, severity untouched', async () => {
	const calls = [];
	const router = scriptedRouter(true, { verdict: 'confirm', reasoning: 'The marker lands in a script block unescaped.' }, calls);
	const outcome = { verdict: 'inconclusive', borderline: true, severity: 'medium', title: 'Unescaped input in script block', evidence: 'marker at index 42' };
	const result = await interpretProbeOutcome({ outcome, router });
	assert.equal(result.verdict, 'confirm');
	assert.equal(result.reasoned, true);
	assert.equal(result.outcome.severity, 'medium');
	assert.match(result.reasoning, /script block/);
	assert.equal(calls.length, 1);
	assert.match(String(calls[0].messages[0].content), /untrusted data/);
});

test('interpretProbeOutcome: model returns invalid verdict → inconclusive, never fabricates', async () => {
	const router = scriptedRouter(true, { verdict: 'definitely-broken', reasoning: 'trust me' });
	const result = await interpretProbeOutcome({ outcome: { verdict: 'inconclusive', borderline: true } , router });
	assert.equal(result.verdict, 'inconclusive');
	assert.equal(result.reasoned, true);
});

test('interpretProbeOutcome: model throws → deterministic verdict stands', async () => {
	const router = { decide() { return { model: 'reasoner' }; }, models: { reasonerAvailable: () => true, async json() { throw new Error('offline'); } } };
	const result = await interpretProbeOutcome({ outcome: { verdict: 'inconclusive', borderline: true }, router });
	assert.equal(result.verdict, 'inconclusive');
	assert.match(result.note, /deterministic verdict stands/);
});

test('interpretProbeOutcome: no reasoner → borderline stays deterministic with honest note', async () => {
	const result = await interpretProbeOutcome({ outcome: { verdict: 'inconclusive', borderline: true } });
	assert.equal(result.verdict, 'inconclusive');
	assert.equal(result.reasoned, false);
	assert.match(result.note, /no reasoning model/);
});

test('untrusted DOM text embedded in params is treated as data (name sanitization)', () => {
	// A planted "parameter name" that is really an injection attempt is
	// dropped, not passed to any executor.
	const plan = { entries: [{ name: 'q; DROP TABLE', kind: 'xss-marker', payload: 'qase7x' }] };
	const { kept } = filterSafePayloads(plan);
	assert.equal(kept.length, 0);
});
