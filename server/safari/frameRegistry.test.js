/**
 * Safari DOM Phase 04 — Iframe detection & frame registry tests (#23652).
 *
 * LABELED FAKES only: payload shapes from the V2 extraction script.
 * Never presented as proof of native Safari behavior. Live Safari
 * validation deferred (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createFrameRegistry,
	extractFrameEntries,
	createFrameRegistrySummary,
	FRAME_STATUS
} from './frameRegistry.js';

/** FAKE — raw V2 extraction record shape. */
function rawRecord(elementId, parentElementId, tagName, contextId, attributes = {}) {
	return {
		elementId,
		parentElementId,
		childElementIds: [],
		tagName,
		role: '',
		attributes,
		text: '',
		contextId,
		visibilityState: 'visible'
	};
}

function snapshotOf(records, restrictions = [], documentUrl = 'https://app.example.test/page') {
	return { records, restrictions, closedShadowHosts: [], documentUrl };
}

test('extractFrameEntries detects main-document iframes with structured attributes', () => {
	const snapshot = snapshotOf([
		rawRecord('el-0', null, 'html', 'document'),
		rawRecord('el-1', 'el-0', 'iframe', 'document', {
			id: 'login-frame', name: 'login', src: 'https://app.example.test/embed/login',
			title: 'Login', loading: 'lazy', sandbox: 'allow-scripts'
		})
	]);
	const entries = extractFrameEntries(snapshot);
	assert.equal(entries.length, 1);
	const entry = entries[0];
	// No child records → fallback segment from name.
	assert.equal(entry.frameKey, 'document/frame:login');
	assert.equal(entry.parentFrameKey, null);
	assert.equal(entry.depth, 0);
	assert.equal(entry.frameAttributes.id, 'login-frame');
	assert.equal(entry.frameAttributes.name, 'login');
	assert.equal(entry.frameAttributes.title, 'Login');
	assert.equal(entry.frameAttributes.loading, 'lazy');
	assert.equal(entry.frameAttributes.sandbox, 'allow-scripts');
	assert.equal(entry.originClassification, 'same-origin');
	assert.equal(entry.sandboxed, true);
});

test('extractFrameEntries detects NESTED iframes with parent-child keys and depth', () => {
	const snapshot = snapshotOf([
		rawRecord('el-0', null, 'html', 'document'),
		rawRecord('el-1', 'el-0', 'iframe', 'document', { src: 'https://app.example.test/outer' }),
		// Children of the outer iframe live in 'document/frame0' — the
		// child's contextId is the ground-truth key for the outer frame.
		rawRecord('el-2', 'el-1', 'div', 'document/frame0'),
		rawRecord('el-3', 'el-2', 'iframe', 'document/frame0', { src: 'https://app.example.test/inner' }),
		// Children of the inner iframe live in 'document/frame0/frame1'.
		rawRecord('el-4', 'el-3', 'span', 'document/frame0/frame1')
	]);
	const entries = extractFrameEntries(snapshot);
	assert.equal(entries.length, 2);
	const outer = entries.find(e => e.depth === 0);
	const inner = entries.find(e => e.depth === 1);
	assert.equal(outer.frameKey, 'document/frame0');
	assert.equal(outer.parentFrameKey, null, 'outer frame is in the main document');
	assert.equal(inner.frameKey, 'document/frame0/frame1');
	assert.equal(inner.parentFrameKey, 'document/frame0');
});

test('extractFrameEntries classifies cross-origin frames via URL comparison (no content access)', () => {
	const snapshot = snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://other.example.net/widget' })
	]);
	const entries = extractFrameEntries(snapshot);
	assert.equal(entries[0].originClassification, 'cross-origin');
});

test('extractFrameEntries records restriction reasons from the payload ledger', () => {
	const snapshot = snapshotOf(
		[rawRecord('el-1', null, 'iframe', 'document', { src: 'https://other.example.net/w' })],
		[{ contextId: 'document', frame: 'https://other.example.net/w', reason: 'cross-origin iframe: access restricted by the browser' }]
	);
	const entries = extractFrameEntries(snapshot);
	assert.match(entries[0].restrictionReason, /cross-origin/);
});

test('extractFrameEntries: no-src and about:blank frames get honest loading states', () => {
	const snapshot = snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document'),
		rawRecord('el-2', null, 'iframe', 'document', { src: 'about:blank' }),
		rawRecord('el-3', null, 'iframe', 'document', { srcdoc: '<p>x</p>' })
	]);
	const entries = extractFrameEntries(snapshot);
	assert.equal(entries[0].loadingStatus, FRAME_STATUS.LOADING);
	assert.equal(entries[1].loadingStatus, FRAME_STATUS.LOADED);
	assert.equal(entries[2].loadingStatus, FRAME_STATUS.LOADING);
});

test('extractFrameEntries: hidden and detached frames are classified', () => {
	const snapshot = snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://app.example.test/x' })
	]);
	snapshot.records[0].visibilityState = 'hidden';
	const entries = extractFrameEntries(snapshot);
	assert.equal(entries[0].visibility, FRAME_STATUS.HIDDEN);
	const detached = snapshotOf([rawRecord('el-1', null, 'iframe', 'document', { src: 'https://app.example.test/x' })]);
	detached.records[0].detached = true;
	assert.equal(extractFrameEntries(detached)[0].visibility, FRAME_STATUS.DETACHED);
});

test('registry mints unique stable ids — repeated snapshot, same DOM, no duplicates', () => {
	const registry = createFrameRegistry();
	const buildSnapshot = () => snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://app.example.test/a' }),
		rawRecord('el-2', null, 'iframe', 'document', { src: 'https://app.example.test/b' })
	]);
	registry.registerSnapshot(buildSnapshot(), { documentUrl: 'https://app.example.test/page' });
	registry.registerSnapshot(buildSnapshot(), { documentUrl: 'https://app.example.test/page' });
	const frames = registry.list();
	assert.equal(frames.length, 2, 'no duplicate entries on repeated inspection');
	assert.notEqual(frames[0].frameId, frames[1].frameId, 'distinct ids for distinct frames');
	const changes = registry.changes();
	assert.equal(changes.filter(c => c.event === FRAME_STATUS.ADDED).length, 2, 'added events only from the first snapshot');
});

test('registry: same-named sibling iframes keep distinct ids (no positional collision)', () => {
	const registry = createFrameRegistry();
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { name: 'dup', src: 'https://app.example.test/1' }),
		rawRecord('el-2', null, 'iframe', 'document', { name: 'dup', src: 'https://app.example.test/2' })
	]), { documentUrl: 'https://app.example.test/page' });
	const frames = registry.list();
	assert.equal(frames.length, 2);
	assert.notEqual(frames[0].frameId, frames[1].frameId);
});

test('registry detects dynamically created and removed iframes with timestamps', () => {
	const registry = createFrameRegistry();
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://app.example.test/a' })
	]), { documentUrl: 'https://app.example.test/page' });
	// Second snapshot: first frame gone, a new one appeared.
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-9', null, 'iframe', 'document', { src: 'https://app.example.test/new' })
	]), { documentUrl: 'https://app.example.test/page' });
	const changes = registry.changes();
	const added = changes.filter(c => c.event === FRAME_STATUS.ADDED);
	const removed = changes.filter(c => c.event === FRAME_STATUS.REMOVED);
	assert.equal(added.length, 2, 'both frames minted added events');
	assert.equal(removed.length, 1, 'first frame removal recorded once');
	assert.ok(removed[0].at, 'removal carries a timestamp');
	assert.ok(added.every(c => c.at), 'additions carry timestamps');
});

test('registry detects iframe src modification with src history', () => {
	const registry = createFrameRegistry();
	// Key identity is (element position + name/id) — NOT src, so the same
	// frame element with a changed src stays the same frame record.
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { name: 'widget', src: 'https://app.example.test/a' })
	]), { documentUrl: 'https://app.example.test/page' });
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { name: 'widget', src: 'https://app.example.test/b' })
	]), { documentUrl: 'https://app.example.test/page' });
	const changes = registry.changes().filter(c => c.event === FRAME_STATUS.SRC_CHANGED);
	assert.equal(changes.length, 1);
	assert.equal(changes[0].previousSrc, 'https://app.example.test/a');
	assert.equal(changes[0].src, 'https://app.example.test/b');
	const frame = registry.list()[0];
	assert.deepEqual(frame.srcHistory, ['https://app.example.test/a', 'https://app.example.test/b']);
});

test('registry: nested frame entries map to parent frame ids correctly', () => {
	const registry = createFrameRegistry();
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://app.example.test/outer' }),
		rawRecord('el-2', 'el-1', 'div', 'document/frame0'),
		rawRecord('el-3', 'el-2', 'iframe', 'document/frame0', { src: 'https://app.example.test/inner' }),
		rawRecord('el-4', 'el-3', 'div', 'document/frame0/frame1')
	]), { documentUrl: 'https://app.example.test/page' });
	const frames = registry.list();
	const inner = frames.find(f => f.depth === 1);
	const outer = frames.find(f => f.depth === 0);
	assert.equal(inner.parentFrameId, outer.frameId, 'nested frame linked to its parent frame id');
	assert.equal(outer.parentFrameId, null, 'main-document frame has no parent');
});

test('registry serializes without circular references', () => {
	const registry = createFrameRegistry();
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://app.example.test/a' }),
		rawRecord('el-2', 'el-1', 'div', 'document/frame0'),
		rawRecord('el-3', 'el-2', 'iframe', 'document/frame0', { src: 'https://app.example.test/b' }),
		rawRecord('el-4', 'el-3', 'div', 'document/frame0/frame1')
	]), { documentUrl: 'https://app.example.test/page' });
	assert.doesNotThrow(() => JSON.stringify(registry.list()));
	assert.doesNotThrow(() => JSON.stringify(registry.changes()));
});

test('createFrameRegistrySummary counts actual facts only', () => {
	const registry = createFrameRegistry();
	registry.registerSnapshot(snapshotOf([
		rawRecord('el-1', null, 'iframe', 'document', { src: 'https://other.example.net/x' }),
		rawRecord('el-2', null, 'iframe', 'document', { src: 'https://app.example.test/y', sandbox: 'allow-scripts' }),
		rawRecord('el-3', null, 'iframe', 'document', { src: 'https://app.example.test/z' })
	]), { documentUrl: 'https://app.example.test/page' });
	const summary = createFrameRegistrySummary(registry);
	assert.equal(summary.total, 3);
	assert.equal(summary.crossOrigin, 1);
	assert.equal(summary.sandboxed, 1);
	assert.equal(summary.added, 3);
});

test('registry depth cap limits nesting, and cap truncation never crashes', () => {
	const registry = createFrameRegistry({ maxFrames: 3 });
	// 4 sibling main-document iframes with a max of 3.
	const records = [];
	for (let i = 0; i < 4; i += 1) {
		records.push(rawRecord(`el-${i}`, null, 'iframe', 'document', { src: `https://app.example.test/${i}` }));
	}
	registry.registerSnapshot(snapshotOf(records), { documentUrl: 'https://app.example.test/page' });
	assert.equal(registry.size, 3, 'registry bounded at maxFrames');
});
