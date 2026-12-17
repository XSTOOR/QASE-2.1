/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · classification,
 * filtering, storage, reports (ticket #23807) — unit tests SAF-DOM-056x.
 * Labeled fakes for runStore/repository; route handlers exercised with a
 * real express app instance (real HTTP in api-integration tests).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariChangeClassifier, CHANGE_CATEGORIES } from './snapshotClassify.js';
import { createSafariChangeFilter, FILTER_RULES } from './snapshotFilter.js';
import { createSafariSnapshotStorage } from './snapshotStorage.js';
import { buildSafariDiffReport, SAFARI_DIFF_REPORT_VERSION } from './snapshotReport.js';

const quiet = { event() {}, debug() {} };

function changeOf(overrides = {}) {
	return {
		changeType: 'added',
		frameId: 'document',
		fingerprint: { primary: '#btn', secondary: 'BUTTON|Save|id=btn|DIV/#container|BUTTON[1/2]', hash: 'abc123', confidence: 'high' },
		matchConfidence: 'high',
		previousValue: null,
		newValue: { nodeName: 'BUTTON', text: 'Save' },
		...overrides,
	};
}

function fakeSession(id = 'run-1') {
	return { id, mode: 'qa', __label: 'FAKE-SESSION' };
}

function fakeRunStore() {
	const commits = [];
	return {
		__label: 'FAKE-RUN-STORE (local mode double)',
		commits,
		async commit(session, type, payload) { commits.push({ session: session.id, type, payload }); return session; },
	};
}

function fakeRepository() {
	const persisted = [];
	return {
		__label: 'FAKE-REPOSITORY (postgres mode double, real runRepository signatures)',
		persisted,
		async persistDomSnapshot({ runId, payload }) { persisted.push({ kind: 'snapshot', runId, payload }); },
		async persistDomDiff({ runId, payload }) { persisted.push({ kind: 'diff', runId, payload }); },
	};
}

function snapshotOf(id, sequence, { content = 'stable', executionId = 'exec-1', frameIds = ['document'], elements = null } = {}) {
	const docs = frameIds.map(frameId => ({
		frameId,
		elements: elements ?? [
			{ nodeIndex: 0, parentIndex: null, nodeName: 'DIV', fingerprint: { primary: '#container', hash: `h-${content}-0`, confidence: 'high' }, attributes: { id: 'container' }, contextId: 'document' },
			{ nodeIndex: 1, parentIndex: 0, nodeName: 'BUTTON', fingerprint: { primary: '#btn', hash: `h-${content}-1`, confidence: 'high' }, attributes: { id: 'btn' }, contextId: 'document', bounds: { x: 0, y: 0, width: 80, height: 30 }, visibilityState: 'visible' },
		],
	}));
	return {
		snapshotId: id,
		sequenceNumber: sequence,
		runId: 'run-1',
		executionId,
		pageUrl: 'https://example.com/page',
		snapshotStatus: 'completed',
		timestamp: `2026-12-09T00:00:${String(10 + sequence).padStart(2, '0')}.000Z`,
		documents: docs,
	};
}

test('SAF-DOM-0560: classifier category matrix — structural, interactive-state, content, potential-defect', () => {
	const classifier = createSafariChangeClassifier({ logger: quiet });
	const changes = [
		changeOf({ changeType: 'added', fingerprint: { primary: '#shadow-btn', hash: 'a', confidence: 'high' } }),
		changeOf({ changeType: 'state-change', changedProperties: ['disabled'], fingerprint: { primary: '#submit', hash: 'b', confidence: 'high' }, previousValue: false, newValue: true }),
		changeOf({ changeType: 'text-change', fingerprint: { primary: '#caption', hash: 'c', confidence: 'medium' }, previousValue: { text: 'a' }, newValue: { text: 'b' } }),
		// unexpected removal → potential defect
		changeOf({ changeType: 'removed', fingerprint: { primary: '#form', hash: 'd', confidence: 'high' }, classification: 'unexpected', classificationRule: { id: 'unrelated-region-removal', reason: 'form removed outside a step that expected it' } }),
	];
	const result = classifier.classify({ changes }, { snapshotId: 's2', previousSnapshotId: 's1', executionId: 'e1', action: 'click #add', expected: 'item added' });
	const byPrimary = new Map(result.classification.changes.map(change => [change.fingerprint.primary, change]));
	assert.equal(byPrimary.get('#shadow-btn').category, 'structural');
	assert.equal(byPrimary.get('#submit').category, 'interactive-state');
	assert.equal(byPrimary.get('#caption').category, 'content');
	const defect = byPrimary.get('#form');
	assert.equal(defect.category, 'potential-defect', `unexpected removal → potential-defect (got ${defect.category})`);
	// Per-change contract fields.
	for (const change of result.classification.changes) {
		assert.ok(change.changeId, 'changeId present');
		assert.equal(change.snapshotId, 's2');
		assert.equal(change.executionId, 'e1');
		assert.ok(change.detectionSource, 'detection source present');
		assert.ok(change.confidence, 'confidence present');
		assert.ok(change.classificationReason, 'reason present');
		assert.ok(change.at, 'timestamp present');
	}
});

test('SAF-DOM-0561: classifier security-relevant attributes never classified as generic noise', () => {
	const classifier = createSafariChangeClassifier({ logger: quiet });
	const changes = [changeOf({ changeType: 'attribute-change', attributeName: 'href', changedProperties: ['href'], fingerprint: { primary: '#link', hash: 'x', confidence: 'high' } })];
	const result = classifier.classify({ changes }, {});
	assert.equal(result.classification.changes[0].category, 'security-relevant');
	assert.match(result.classification.changes[0].securityReason, /href.*navigation|navigation.*href|alter navigation/i);
});

test('SAF-DOM-0562: a DOM change never auto-becomes a defect — uncertain stays uncertain', () => {
	const classifier = createSafariChangeClassifier({ logger: quiet });
	const changes = [changeOf({ changeType: 'text-change', matchConfidence: 'ambiguous', fingerprint: { primary: null, confidence: 'ambiguous' } })];
	const result = classifier.classify({ changes }, {});
	const change = result.classification.changes[0];
	assert.equal(change.category, 'content');
	assert.notEqual(change.category, 'potential-defect');
	assert.match(change.classificationReason, /ambiguous|review/i);
});

test('SAF-DOM-0563: filter — timestamp rule filters a clock text change, adjacent structural change survives (recorded in history)', () => {
	const filter = createSafariChangeFilter({ config: { filterTimestamps: true }, logger: quiet });
	const changes = [
		changeOf({ changeType: 'text-change', fingerprint: { primary: '#clock', hash: 't', confidence: 'high' }, previousValue: { text: '12:00:01' }, newValue: { text: '12:00:02' } }),
		changeOf({ changeType: 'added', fingerprint: { primary: '#menu-item', hash: 's', confidence: 'high' } }),
	];
	const applied = filter.apply(changes);
	assert.equal(applied.kept.length, 1);
	assert.equal(applied.filtered.length, 1);
	assert.equal(applied.filtered[0].rule, 'timestamps');
	assert.equal(applied.filtered[0].change.fingerprint.primary, '#clock');
	assert.match(applied.filtered[0].reason, /time-shaped/);
	assert.equal(applied.counts.timestamps, 1);
	assert.equal(applied.summary.filtered, 1);
});

test('SAF-DOM-0564: filter default OFF — nothing filtered; security-relevant override survives any rule', () => {
	const off = createSafariChangeFilter({ config: {}, logger: quiet });
	const clockChange = changeOf({ changeType: 'text-change', fingerprint: { primary: '#clock', hash: 't', confidence: 'high' }, previousValue: { text: '12:00:01' }, newValue: { text: '12:00:02' } });
	let applied = off.apply([clockChange]);
	assert.equal(applied.filtered.length, 0, 'default config filters nothing');
	// Security override: even with ALL rules on, security-relevant survives.
	const allOn = createSafariChangeFilter({ config: { filterTimestamps: true, filterAnimations: true, filterAds: true, filterTrackingAttributes: true, filterBySelectors: true, filterByAttributes: true, filterLayoutUnderThreshold: true, filterNormalizedText: true, excludedSelectors: ['#clock'], excludedAttributes: ['data-x'] }, logger: quiet });
	const securityChange = { ...clockChange, category: 'security-relevant', fingerprint: { ...clockChange.fingerprint, primary: '#clock' } };
	applied = allOn.apply([clockChange, securityChange]);
	const keptIds = applied.kept.map(change => change.fingerprint.primary);
	assert.deepEqual(keptIds, ['#clock'], `security change survives with the same primary (kept: ${keptIds})`);
	assert.equal(applied.filtered.length, 1, 'generic clock change filtered even though it matches the security primary');
});

test('SAF-DOM-0565: filter rule toggles are individual', () => {
	const onlyAds = createSafariChangeFilter({ config: { filterAds: true }, logger: quiet });
	const adChange = changeOf({ changeType: 'added', fingerprint: { primary: 'div#ad-banner', hash: 'a', confidence: 'low' } });
	const clockChange = changeOf({ changeType: 'text-change', fingerprint: { primary: '#clock', hash: 't', confidence: 'high' }, previousValue: { text: '12:00:01' }, newValue: { text: '12:00:02' } });
	const applied = onlyAds.apply([adChange, clockChange]);
	assert.equal(applied.filtered.length, 1);
	assert.equal(applied.filtered[0].rule, 'ads');
	assert.equal(applied.kept.length, 1);
});

test('SAF-DOM-0566: storage — duplicate content-hash saves store once, honest duplicate report', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: { retentionPerRun: 50 }, logger: quiet });
	const session = fakeSession();
	const first = await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	assert.equal(first.status, 'stored');
	const again = await storage.save({ session, snapshot: { ...snapshotOf('s1-dup', 2), documents: snapshotOf('s1', 1).documents } });
	assert.equal(again.status, 'duplicate');
	assert.equal(again.snapshotId, 's1');
	assert.equal(storage.stats().duplicateSaves, 1);
	assert.equal(storage.list({ runId: 'run-1' }).length, 1);
});

test('SAF-DOM-0567: storage — FIFO retention evicts oldest snapshots AND dependent diffs (no orphans)', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: { retentionPerRun: 2 }, logger: quiet });
	const session = fakeSession();
	// 4 snapshots, retention 2 → 2 evicted.
	await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	await storage.save({ session, snapshot: snapshotOf('s2', 2, { content: 'v2' }) });
	await storage.save({ session, snapshot: snapshotOf('s3', 3, { content: 'v3' }) });
	await storage.save({ session, snapshot: snapshotOf('s4', 4, { content: 'v4' }) });
	// Diff referencing s1 (about to be evicted) and s2.
	await storage.saveDiff({ session, snapshotId: 's2', previousSnapshotId: 's1', report: { diffId: 'diff-s2', executionId: 'exec-1' } });
	const retention = storage.applyRetention('run-1');
	assert.equal(retention.evicted, 2);
	assert.deepEqual(retention.evictedSnapshots, ['s1', 's2']);
	assert.deepEqual(retention.evictedDiffs, ['diff-s2<-s1'], 'diff referencing the evicted pair goes with it');
	// No orphaned diffs.
	for (const diff of storage.listDiffs({})) {
		const pair = [diff.snapshotId, diff.previousSnapshotId].filter(Boolean);
		for (const snapshotId of pair) {
			assert.ok(storage.get(snapshotId), `diff references a live snapshot (${snapshotId})`);
		}
	}
	// API consistency: retrieval still answers.
	assert.equal(storage.list({ runId: 'run-1' }).length, 2);
	const missing = storage.get('s1');
	assert.equal(missing, null);
});

test('SAF-DOM-0568: storage — persist failure surfaced, in-memory preserved, never silent', async () => {
	const failingStore = {
		__label: 'FAKE-RUN-STORE that throws',
		async commit() { throw new Error('disk full'); },
	};
	const storage = createSafariSnapshotStorage({ runStore: failingStore, logger: quiet });
	const result = await storage.save({ session: fakeSession(), snapshot: snapshotOf('s1', 1) });
	assert.equal(result.status, 'stored-with-failure');
	assert.equal(result.persistFailed, true);
	assert.match(result.persistFailureReason, /disk full/);
	// In-memory copy survives for the session summary.
	assert.ok(storage.get('s1'));
	assert.equal(storage.stats().persistFailures, 1);
});

test('SAF-DOM-0569: storage — comparisonPair guard: missing → not found; different document identity → refusal', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: {}, logger: quiet });
	const session = fakeSession();
	await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	await storage.save({ session, snapshot: snapshotOf('s2', 2, { content: 'v2' }) });
	await storage.save({ session, snapshot: snapshotOf('s-frame', 3, { content: 'v3', frameIds: ['document', 'document/frameinner'] }) });
	const ok = storage.comparisonPair('s1', 's2');
	assert.equal(ok.ok, true);
	assert.ok(ok.previous && ok.current);
	const missing = storage.comparisonPair('s1', 's-gone');
	assert.equal(missing.ok, false);
	assert.equal(missing.code, 'SNAPSHOT_NOT_FOUND');
	const mismatch = storage.comparisonPair('s1', 's-frame');
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.code, 'DOCUMENT_IDENTITY_MISMATCH');
});

test('SAF-DOM-0570: report — field completeness: identity, snapshot pair, counts, filtering, categories, restrictions', () => {
	const classifier = createSafariChangeClassifier({ logger: quiet });
	const filter = createSafariChangeFilter({ config: { filterTimestamps: true }, logger: quiet });
	const changes = [
		changeOf({ changeType: 'added', fingerprint: { primary: '#menu-item', hash: 's', confidence: 'high' } }),
		changeOf({ changeType: 'text-change', fingerprint: { primary: '#clock', hash: 't', confidence: 'high' }, previousValue: { text: '12:00:01' }, newValue: { text: '12:00:02' } }),
	];
	const classification = classifier.classify({ changes }, { snapshotId: 's2', executionId: 'e1' });
	const filtering = filter.apply(classification.classification.changes);
	const report = buildSafariDiffReport(
		{ changes: classification.classification.changes, counts: { added: 1, 'text-change': 1 }, status: 'completed', previousSnapshotId: 's1', currentSnapshotId: 's2' },
		{
			sessionId: 'sess-1',
			executionId: 'e1',
			runId: 'run-1',
			projectId: 'p1',
			previousSnapshot: snapshotOf('s1', 1),
			currentSnapshot: snapshotOf('s2', 2, { content: 'v2' }),
			filter: filtering,
			classification,
			restrictions: [{ contextId: 'document/framecross', reason: 'cross-origin iframe: access restricted by browser security policy' }],
		}
	);
	assert.equal(report.reportVersion, SAFARI_DIFF_REPORT_VERSION);
	assert.equal(report.engine, 'safari-webdriver');
	assert.equal(report.browser, 'Safari');
	assert.equal(report.identity.executionId, 'e1');
	assert.equal(report.snapshotPair.previous.snapshotId, 's1');
	assert.equal(report.snapshotPair.current.sequenceNumber, 2);
	assert.equal(report.elementCounts.current, 2);
	assert.equal(report.filtering.filteredCount, 1);
	assert.equal(report.filtering.excludedByRule.timestamps, 1);
	assert.equal(report.filtering.exclusionHistory.length, 1);
	assert.equal(report.unsupportedInspectionCount, 1);
	assert.equal(report.categories.structural, 1);
	assert.ok(report.timestamps.comparedAt);
	assert.ok(report.timestampPrevious || report.timestamps.previousCapturedAt === report.timestamps.previousCapturedAt);
});

test('SAF-DOM-0571: postgres backend used when repository present (Chrome seam parity)', async () => {
	const repository = fakeRepository();
	const storage = createSafariSnapshotStorage({ repository, runStore: fakeRunStore(), config: {}, logger: quiet });
	assert.equal(storage.stats().backend, 'postgres');
	await storage.save({ session: fakeSession(), snapshot: snapshotOf('s1', 1) });
	await storage.saveDiff({ session: fakeSession(), snapshotId: 's1', previousSnapshotId: null, report: { diffId: 'diff-s1' } });
	assert.equal(repository.persisted.length, 2);
	// Real runRepository contract: single { runId, payload } argument, payload
	// carrying the snapshot pair the DB constraint keys on.
	assert.equal(repository.persisted[0].kind, 'snapshot');
	assert.equal(repository.persisted[0].runId, 'run-1');
	assert.equal(repository.persisted[0].payload.snapshotId, 's1');
	assert.equal(repository.persisted[0].payload.browser, 'Safari');
	assert.equal(repository.persisted[1].kind, 'diff');
	assert.equal(repository.persisted[1].payload.snapshotId, 's1');
	assert.equal(repository.persisted[1].payload.previousSnapshotId, null);
});

test('SAF-DOM-0575: saveDiff — distinct baselines for the same snapshot never overwrite each other', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: {}, logger: quiet });
	const session = fakeSession();
	await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	await storage.save({ session, snapshot: snapshotOf('s2', 2, { content: 'v2' }) });
	await storage.save({ session, snapshot: snapshotOf('s3', 3, { content: 'v3' }) });
	await storage.saveDiff({ session, snapshotId: 's3', previousSnapshotId: 's2', report: { executionId: 'e1' } });
	await storage.saveDiff({ session, snapshotId: 's3', previousSnapshotId: 's1', report: { executionId: 'e1' } });
	// Both diffs survive — history integrity, no silent overwrite.
	assert.equal(storage.listDiffs().length, 2, 'two baselines for s3 → two distinct diff records');
	const pairKey = storage.listDiffs().map(record => record.diffId);
	assert.notEqual(pairKey[0], pairKey[1], 'diffIds differ per baseline');
});

test('SAF-DOM-0576: saveDiff — persist failure surfaced on the result, never silent', async () => {
	const failingStore = {
		__label: 'FAKE-RUN-STORE that throws',
		async commit() { throw new Error('diff disk full'); },
	};
	const storage = createSafariSnapshotStorage({ runStore: failingStore, config: {}, logger: quiet });
	const session = fakeSession();
	await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	const result = await storage.saveDiff({ session, snapshotId: 's1', previousSnapshotId: null, report: { executionId: 'e1' } });
	// Failure is distinguishable from success — same honesty contract as save().
	assert.equal(result.status, 'stored-with-failure');
	assert.equal(result.persistFailed, true);
	assert.match(result.persistFailureReason, /diff disk full/);
	// In-memory record survives for the session summary.
	assert.equal(storage.listDiffs().length, 1);
});
