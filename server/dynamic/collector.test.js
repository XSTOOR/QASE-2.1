/**
 * Unit tests for the Phase 8.2 collector.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { toMutationRecord, dedupeAttributeFlips, collectMutations, DEFAULT_DYNAMIC_LIMITS } from './collector.js';

function rawRecord(overrides = {}) {
	return {
		batch: 1,
		timestamp: 1000,
		documentKey: 'url|123',
		mutationType: 'added',
		target: {
			nodeType: 'element', tag: 'ul', id: 'list', classes: [], attributes: [['id', 'list']], role: null,
			text: 'item', fingerprint: 'ul|#list||item',
			parent: { nodeType: 'element', tag: 'div', id: 'main', classes: [], fingerprint: 'div|#main' },
		},
		added: {
			nodeType: 'element', tag: 'li', id: null, classes: ['item'], attributes: [], role: null,
			text: 'item 1', fingerprint: 'li|||item 1',
			parent: { nodeType: 'element', tag: 'ul', id: 'list', classes: [], fingerprint: 'ul|#list||item' },
		},
		removed: null,
		previousSibling: null,
		nextSibling: null,
		...overrides,
	};
}

test('toMutationRecord converts a raw added record into the structured shape', () => {
	const record = toMutationRecord(rawRecord(), { pageUrl: 'https://x.test/', runId: 'r1', testStepId: 's1' });
	assert.equal(record.mutationType, 'added');
	assert.equal(record.runId, 'r1');
	assert.equal(record.pageUrl, 'https://x.test/');
	assert.equal(record.testStepId, 's1');
	assert.equal(record.target.fingerprint, 'ul|#list||item');
	assert.equal(record.changed.tag, 'li');
	assert.equal(record.classification, null, 'classification left for 8.6');
	assert.deepEqual(record.noiseRulesApplied, []);
	assert.ok(record.documentKey);
});

test('toMutationRecord truncates long values honestly', () => {
	const record = toMutationRecord(rawRecord({ oldValue: 'x'.repeat(500) }), { maxFieldLength: 50 });
	assert.ok(record.oldValue.length < 70);
	assert.match(record.oldValue, /truncated/);
});

test('toMutationRecord ignores null input', () => {
	assert.equal(toMutationRecord(null), null);
});

test('dedupeAttributeFlips collapses identical rapid attribute flips with occurrence count', () => {
	const mk = (ts, oldValue) => ({
		mutationType: 'attribute',
		timestamp: ts,
		attributeName: 'aria-expanded',
		oldValue,
		target: { fingerprint: 'button#menu', attributes: [['aria-expanded', 'true']] },
	});
	const records = [mk(1000, 'false'), mk(1150, 'true'), mk(1240, 'false'), mk(2500, 'false')];
	const { records: out } = dedupeAttributeFlips(records, { windowMs: 300 });
	const attr = out.filter(r => r.mutationType === 'attribute');
	assert.equal(attr.length, 2, 'final state per burst + the later isolated flip');
	// The first burst survives as its last record with occurrenceCount 3.
	const burst = attr.find(r => r.timestamp < 1300);
	assert.equal(burst.occurrenceCount, 3);
	// Current value is filled by the COLLECTOR step, not dedupe; here the raw
	// record's own target attributes carry it.
	assert.equal(burst.target.attributes.find(([n]) => n === 'aria-expanded')[1], 'true');
});

test('dedupeAttributeFlips never collapses non-attribute records', () => {
	const records = [
		{ mutationType: 'added', timestamp: 1000, target: { fingerprint: 'a' } },
		{ mutationType: 'added', timestamp: 1010, target: { fingerprint: 'a' } },
	];
	const { records: out } = dedupeAttributeFlips(records);
	assert.equal(out.length, 2);
});

function stubPage({ drained, url = 'https://x.test/page' } = {}) {
	// readRecorder passes a FUNCTION to page.evaluate; a faithful stub runs it
	// with a stubbed window in scope (the browser provides `window`).
	return {
		url: () => url,
		evaluate: async (fn, ...args) => {
			if (typeof fn !== 'function') return fn;
			return (new Function('window', `return (${fn.toString()})()`))({ __qaseMutRec: { read: () => drained } });
		},
	};
}

test('collectMutations drains, converts, and reports completed with no drops', async () => {
	const page = stubPage({ drained: { records: [rawRecord(), rawRecord({ mutationType: 'attribute', attributeName: 'class', oldValue: 'a', added: null })], dropped: 0, batches: 2, documentKey: 'url|123' } });
	const result = await collectMutations({ page, session: { runId: 'r9' } });
	assert.equal(result.status, 'completed');
	assert.equal(result.records.length, 2);
	assert.equal(result.records[0].runId, 'r9');
	assert.equal(result.droppedRecorder, 0);
	assert.equal(result.droppedCollector, 0);
});

test('collectMutations: recorder overflow → honest partially completed + dropped counts', async () => {
	const records = [];
	for (let i = 0; i < 10; i++) records.push(rawRecord({ timestamp: 1000 + i, added: { ...rawRecord().added, fingerprint: `li|||item ${i}` } }));
	const page = stubPage({ drained: { records, dropped: 7, batches: 5, documentKey: 'k' } });
	const result = await collectMutations({ page, limits: { maxMutationRecords: 5 } });
	assert.equal(result.status, 'partially completed');
	assert.equal(result.records.length, 5);
	assert.equal(result.droppedCollector, 5);
	assert.equal(result.droppedRecorder, 7);
});

test('collectMutations: no recorder installed → skipped, never failed', async () => {
	const page = stubPage({ drained: null });
	const result = await collectMutations({ page });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /No mutation recorder/);
});

test('collectMutations: recorder read throws → failed with reason, never a throw', async () => {
	const page = { url: () => 'x', evaluate: async () => { throw new Error('browser gone'); } };
	const result = await collectMutations({ page });
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /recorder read failed/);
});

test('collectMutations: no page → skipped', async () => {
	const result = await collectMutations({ page: null });
	assert.equal(result.status, 'skipped');
});

test('DEFAULT_DYNAMIC_LIMITS frozen with sane caps', () => {
	assert.equal(Object.isFrozen(DEFAULT_DYNAMIC_LIMITS), true);
	assert.equal(DEFAULT_DYNAMIC_LIMITS.maxMutationRecords, 2000);
	assert.ok(DEFAULT_DYNAMIC_LIMITS.maxFieldLength >= 100);
});
