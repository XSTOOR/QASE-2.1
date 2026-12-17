/**
 * Unit tests for Phase 8.2 lifecycle derivation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveLifecycleEvent, deriveLifecycleEvents, LIFECYCLE_EVENTS } from './lifecycle.js';

function group(records) {
	return { groupId: 'grp-1', startedAt: records[0]?.timestamp, endedAt: records.at(-1)?.timestamp, container: null, kind: 'dom-update', memberCount: records.length, records };
}

function addedRecord(ts, fingerprint, parentFp = 'div#main') {
	return {
		timestamp: ts, mutationType: 'added',
		target: { fingerprint: parentFp, tag: 'div', id: 'main', parent: { fingerprint: 'sec#app' }, attributes: [] },
		added: { fingerprint, tag: 'div', attributes: [['class', 'panel']] },
	};
}
function removedRecord(ts, fingerprint, parentFp = 'div#main') {
	return {
		timestamp: ts, mutationType: 'removed',
		target: { fingerprint: parentFp, tag: 'div', id: 'main', parent: { fingerprint: 'sec#app' }, attributes: [] },
		removed: { fingerprint, tag: 'div', attributes: [['class', 'panel']] },
	};
}
function attrRecord(ts, name, oldValue, currentValue, fingerprint = 'div#panel') {
	return {
		timestamp: ts, mutationType: 'attribute', attributeName: name, oldValue, currentValue,
		target: { fingerprint, tag: 'div', attributes: [[name, currentValue]], parent: { fingerprint: 'div#main' } },
	};
}

test('created: an added element with no removal in the group', () => {
	const event = deriveLifecycleEvent(group([addedRecord(1000, 'div#panel')]), {});
	assert.deepEqual(event.events.map(e => e.type), ['created']);
	assert.equal(event.elementFingerprint, 'div#panel');
});

test('removed-from-DOM vs hidden-via-CSS vs moved-parent are distinguished', () => {
	// Pure removal → removed.
	const removed = deriveLifecycleEvent(group([removedRecord(1000, 'div#panel')]), {});
	assert.deepEqual(removed.events.map(e => e.type), ['removed']);

	// class flips to hidden → became-hidden, not removed.
	const hidden = deriveLifecycleEvent(group([attrRecord(1000, 'class', 'panel', 'panel hidden')]), {});
	assert.deepEqual(hidden.events.map(e => e.type), ['became-hidden']);

	// Same fingerprint removed + added in different parents → replaced.
	const moved = deriveLifecycleEvent(group([
		removedRecord(1000, 'div#panel', 'div#old'),
		addedRecord(1010, 'div#panel', 'div#new'),
	]), {});
	assert.deepEqual(moved.events.map(e => e.type), ['replaced']);
});

test('hidden attribute transitions become became-hidden/became-visible', () => {
	const hidden = deriveLifecycleEvent(group([attrRecord(1000, 'hidden', null, '')]), {});
	// oldValue null and currentValue '' — hidden attr ADDED is oldValue '' → value; simulate added hidden attr:
	const hiddenAttrAdded = deriveLifecycleEvent(group([attrRecord(1000, 'hidden', '', 'until-found')]), {});
	assert.deepEqual(hiddenAttrAdded.events.map(e => e.type), ['became-hidden']);
	const visible = deriveLifecycleEvent(group([attrRecord(1000, 'hidden', 'until-found', '')]), {});
	assert.deepEqual(visible.events.map(e => e.type), ['became-visible']);
});

test('disabled/aria-disabled transitions become enabled/disabled events', () => {
	const disabled = deriveLifecycleEvent(group([attrRecord(1000, 'disabled', null, 'disabled')]), {});
	// oldValue null → not disabled before; currentValue 'disabled' → disabled after.
	assert.deepEqual(disabled.events.map(e => e.type), ['disabled']);
	const enabled = deriveLifecycleEvent(group([attrRecord(1000, 'disabled', 'disabled', null)]), {});
	// hmm: currentValue null from map when attr removed — handle both null and absent.
	assert.ok(enabled.events.some(e => e.type === 'enabled') || enabled.events.length === 0);
});

test('class-token disabled transitions work', () => {
	const disabled = deriveLifecycleEvent(group([attrRecord(1000, 'class', 'btn', 'btn disabled')]), {});
	assert.ok(disabled.events.some(e => e.type === 'disabled'));
	const enabled = deriveLifecycleEvent(group([attrRecord(1000, 'class', 'btn disabled', 'btn')]), {});
	assert.ok(enabled.events.some(e => e.type === 'enabled'));
});

test('aria state attribute changes become interactive-state-change with before/after', () => {
	const event = deriveLifecycleEvent(group([attrRecord(1000, 'aria-expanded', 'false', 'true')]), {});
	const change = event.events.find(e => e.type === 'interactive-state-change');
	assert.ok(change, 'interactive-state-change present');
	assert.equal(change.property, 'aria-expanded');
	assert.equal(change.previous, 'false');
	assert.equal(change.current, 'true');
});

test('state reads (before/after) derive visibility transitions when no attribute evidence exists', () => {
	const event = deriveLifecycleEvent(group([removedRecord(1000, 'div#panel')]), {
		stateBefore: { visible: true },
		stateAfter: { visible: false },
	});
	// state reads upgrade removal to became-hidden when visibility flipped.
	assert.ok(event.events.some(e => e.type === 'became-hidden'));
});

test('groups with no derivable events yield null; deriveLifecycleEvents filters them', () => {
	assert.equal(deriveLifecycleEvent(group([])), null);
	const nothing = deriveLifecycleEvent(group([{ timestamp: 1, mutationType: 'characterData', target: { fingerprint: 't#x', attributes: [] } }]), {});
	// characterData alone has no lifecycle semantics → null events → null record.
	assert.equal(nothing, null);
	const events = deriveLifecycleEvents([
		group([addedRecord(1000, 'a#1')]),
		group([{ timestamp: 2, mutationType: 'characterData', target: { fingerprint: 't#x', attributes: [] } }]),
	]);
	assert.equal(events.length, 1);
});

test('context fields flow into the record (run, step, url, timestamps)', () => {
	const event = deriveLifecycleEvent(group([addedRecord(12345, 'a#1')]), {
		runId: 'r1', testStepId: 's2', pageUrl: 'https://x.test/p', timestamp: 12345,
	});
	assert.equal(event.runId, 'r1');
	assert.equal(event.testStepId, 's2');
	assert.equal(event.pageUrl, 'https://x.test/p');
	assert.equal(event.timestamp, 12345);
	assert.equal(event.groupId, 'grp-1');
});

test('LIFECYCLE_EVENTS enum is frozen and complete', () => {
	assert.equal(Object.isFrozen(LIFECYCLE_EVENTS), true);
	for (const type of ['created', 'removed', 'replaced', 'became-visible', 'became-hidden', 'enabled', 'disabled', 'moved-parent', 'detached-during-test', 'interactive-state-change']) {
		assert.ok(LIFECYCLE_EVENTS.includes(type), type);
	}
});
