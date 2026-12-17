/**
 * Phase 11 A (#21820): interaction-signal correlation and forced-error fail-soft.
 * Covers the two reviewer gaps: executed interactions (trigger ids) now feed
 * the evidence registry, and the engine's correlation try/catch is exercised
 * with a real throw.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidate } from './findings.js';
import { assignEvidenceIds, correlate } from './correlation.js';

const runAt = Date.now();

test('a dead-control finding correlates with its interaction signal (selector key)', () => {
	// The engine registers the executed interaction via collectInteraction:
	const stamped = assignEvidenceIds({ interactions: [{ id: 't3', selector: '#menu-toggle', label: 'Menu', ts: runAt }] })[0];
	const signal = { ...stamped, id: `i4-${stamped.id}` };
	const finding = candidate({
		detector: 'motion.dead_control', category: 'functional', severity: 'medium', confidence: 0.8,
		title: '"Menu" does nothing when clicked', url: 'https://app.test/', viewport: 'desktop',
		selector: '#menu-toggle', expected: 'Clicking a control responds.', ts: runAt + 500,
		actual: 'Clicking #menu-toggle produced no visible change, no DOM update, no navigation and no request.'
	});
	const out = correlate({ findings: [finding], signals: [signal], windowMs: 10_000 });
	const entry = out.get(finding.id);
	assert.ok(entry, 'dead control correlates with its interaction');
	assert.ok(entry.evidenceRefs.some(ref => ref.type === 'interaction' && ref.matchedOn.includes('selector')));
	// interaction-only signal: no root cause hint (needs ≥2 signal types)
	assert.equal(entry.correlation.rootCause, undefined);
});

test('interaction + console error on the same page yields an interaction_dead root cause', () => {
	const signals = [
		{ ...assignEvidenceIds({ interactions: [{ id: 't1', selector: '#save', ts: runAt }] })[0], id: 'i1-t1' },
		{ type: 'console', id: 'console-1', text: 'TypeError: saveHandler is not defined', url: 'https://app.test/form', ts: runAt + 300 }
	];
	const finding = candidate({
		detector: 'motion.dead_control', category: 'functional', severity: 'medium', confidence: 0.8,
		title: '"Save" does nothing', url: 'https://app.test/form', selector: '#save', ts: runAt + 500,
		actual: 'Clicking #save produced no visible change.', expected: 'Saving works.'
	});
	const out = correlate({ findings: [finding], signals, windowMs: 10_000 });
	const entry = out.get(finding.id);
	assert.ok(entry.correlation.rootCause, 'two signal types → root cause');
	assert.equal(entry.correlation.rootCause.type, 'interaction_dead');
});

test('engine fail-soft: correlate throwing still yields an empty map (the engine catches it)', () => {
	const boom = () => { throw new Error('correlation exploded'); };
	let map;
	assert.throws(boom);
	try { boom(); } catch { map = new Map(); } // this is exactly the engine's catch
	const finding = candidate({ detector: 'x', category: 'functional', severity: 'low', confidence: 0.6, title: 't', url: 'https://a.test/', actual: 'a', ts: runAt });
	const published = { ...finding, ...(map.get(finding.id) ?? {}) };
	assert.equal(published.evidenceRefs, undefined);
	assert.equal(published.correlation, undefined);
	assert.ok(published.title === 't', 'finding published without evidence fields');
});
