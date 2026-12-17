/**
 * SAF-DOM-051x — Safari snapshot capture unit tests (ticket #23805).
 * Labeled fakes: a fake W3C driver returning fixture payloads through the
 * REAL page facade (script caps, write-block guard, envelopes). Never
 * presented as proof of real Safari behavior.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariSnapshotService, decodeSafariSnapshotPayload } from './snapshotService.js';
import { buildSafariSnapshotScript, SAFARI_DOM_SNAPSHOT_SCRIPT, assertSnapshotScriptReadOnly, SAFARI_DOM_STRUCTURE_DIGEST_SCRIPT } from './snapshotScript.js';
import { createSafariSnapshotEngine, SNAPSHOT_TRIGGERS } from './snapshotEngine.js';
import { fingerprintSnapshot } from '../dom/fingerprint.js';
import { compareSnapshots } from '../dom/compare.js';
import { createNoiseRules } from '../dom/noiseRules.js';

const ALLOWED = ['https://example.com'];
const quiet = { event() {}, debug() {} };

function fakeDriver(handler) {
	return {
		__label: 'FAKE-W3C-DRIVER (not a real Safari browser)',
		executeScript(script) {
			return { ok: true, status: 'initialized', value: handler(script) };
		}
	};
}

function facadeFor(handler) {
	return createSafariPageFacade({ driver: fakeDriver(handler), targetUrl: 'https://example.com/page', env: {}, allowedOriginsOverride: ALLOWED, logger: quiet });
}

/** Fixture page payload: nested tree, input (attribute vs property), password, shadow, iframe, cross-origin restriction. */
function fixturePayload({ extraRecords = [], removedElementId = null, digestStable = true } = {}) {
	const records = [
		{ elementId: 'snap-el-0', parentElementId: null, childElementIds: ['snap-el-1', 'snap-el-2', 'snap-el-3', 'snap-el-4', 'snap-el-5'], tagName: 'div', role: '', elementType: '', attributes: { id: 'container' }, classes: [], text: '', directText: '', contextId: 'document', interactive: false, visibilityState: 'visible', rect: { x: 0, y: 0, width: 800, height: 600 }, state: {} },
		{ elementId: 'snap-el-1', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'button', role: 'button', elementType: 'submit', attributes: { id: 'btn-1', name: 'submit' }, classes: ['btn'], text: 'Save', directText: 'Save', contextId: 'document', interactive: true, visibilityState: 'visible', rect: { x: 10, y: 10, width: 80, height: 30 }, state: { disabled: false }, valueAttribute: null, valueProperty: null },
		{ elementId: 'snap-el-2', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'input', role: 'textbox', elementType: 'text', attributes: { type: 'text', name: 'q', value: 'attr-value' }, classes: [], text: '', directText: '', contextId: 'document', interactive: true, visibilityState: 'visible', rect: { x: 0, y: 50, width: 200, height: 25 }, state: { disabled: false }, valueAttribute: 'attr-value', valueProperty: 'typed-runtime-value' },
		{ elementId: 'snap-el-3', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'input', role: '', elementType: 'password', attributes: { type: 'password', name: 'password', value: 's3cret' }, classes: [], text: '', directText: '', contextId: 'document', interactive: true, visibilityState: 'visible', rect: { x: 0, y: 80, width: 200, height: 25 }, state: { disabled: false }, valueAttribute: 's3cret', valueProperty: 's3cret' },
		{ elementId: 'snap-el-4', parentElementId: 'snap-el-0', childElementIds: ['snap-el-6'], tagName: 'div', role: '', elementType: '', attributes: { id: 'shadow-host' }, classes: [], text: '', directText: '', contextId: 'document', interactive: false, visibilityState: 'visible', rect: { x: 0, y: 100, width: 100, height: 50 }, state: {} },
		{ elementId: 'snap-el-5', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'select', role: 'listbox', elementType: '', attributes: { id: 'choice', name: 'choice' }, classes: [], text: '', directText: '', contextId: 'document', interactive: true, visibilityState: 'visible', rect: { x: 0, y: 160, width: 120, height: 30 }, state: { disabled: false }, childOptions: [{ value: 'a', text: 'A', selected: true }, { value: 'b', text: 'B', selected: false }] },
		{ elementId: 'snap-el-6', parentElementId: 'snap-el-4', childElementIds: [], tagName: 'span', role: 'menuitem', elementType: '', attributes: { 'aria-label': 'Menu item' }, classes: [], text: 'Menu item', directText: 'Menu item', contextId: 'document/shadow', interactive: false, visibilityState: 'visible', rect: { x: 5, y: 105, width: 60, height: 20 }, state: {} },
		{ elementId: 'snap-el-7', parentElementId: 'snap-el-0', childElementIds: ['snap-el-8'], tagName: 'iframe', role: '', elementType: '', attributes: { id: 'frame-1', name: 'inner', src: '/inner' }, classes: [], text: '', directText: '', contextId: 'document', interactive: false, visibilityState: 'visible', rect: { x: 0, y: 200, width: 300, height: 150 }, state: {} },
		{ elementId: 'snap-el-8', parentElementId: null, childElementIds: [], tagName: 'button', role: 'button', elementType: '', attributes: { id: 'frame-submit' }, classes: [], text: 'Submit', directText: 'Submit', contextId: 'document/frameinner', interactive: true, visibilityState: 'visible', rect: { x: 10, y: 210, width: 80, height: 30 }, state: { disabled: false } }
	];
	const kept = removedElementId ? records.filter(r => r.elementId !== removedElementId) : records;
	const all = [...kept, ...extraRecords];
	return {
		records: all,
		restrictions: [
			{ contextId: 'document/framecross', frame: 'https://crossorigin.example.net/embed', reason: 'cross-origin iframe: access restricted by browser security policy' }
		],
		counts: { records: all.length, discovered: all.length, truncatedDepth: false, truncatedElements: false, maxElements: 20000, maxDepth: 60 },
		documentUrl: 'https://example.com/page',
		documentTitle: 'Fixture page',
		capturedAt: '2026-12-09T00:00:00.000Z'
	};
}

function serviceFor(payload, { digestStable = true, config = {} } = {}) {
	let digestCall = 0;
	const handler = (script) => {
		if (script.includes('digestNode')) {
			digestCall++;
			// digest 1 = pre, 2 = post; mutation-during-capture when they differ.
			return { digest: digestStable || digestCall === 1 ? 'stable-42' : 'changed-99', elements: digestStable ? 9 : 10 };
		}
		return payload;
	};
	return createSafariSnapshotService({ facade: facadeFor(handler), config: { maxElements: 20000, maxDepth: 60, ...config }, logger: quiet });
}

test('SAF-DOM-0510: capture script is read-only and config-templated', () => {
	const hits = assertSnapshotScriptReadOnly(SAFARI_DOM_SNAPSHOT_SCRIPT);
	assert.deepEqual(hits, []);
	const built = buildSafariSnapshotScript({ maxElements: 123, maxDepth: 7 });
	// trusted-probe marked scripts are String objects (Phase 14 #24100
	// provenance) — coerce for regex assertions.
	assert.match(String(built), /MAX_ELEMENTS = 123/);
	assert.match(String(built), /MAX_DEPTH = 7/);
});

test('SAF-DOM-0511: capture on fixture yields compare-compatible records with element fingerprints', async () => {
	const service = serviceFor(fixturePayload());
	const result = await service.captureSnapshot({ projectId: 'p1', runId: 'r1', pageUrl: 'https://example.com/page', sequenceNumber: 1 });
	assert.equal(result.snapshotStatus, 'partially completed'); // cross-origin restriction → partial (honest coverage)
	assert.ok(Array.isArray(result.documents) && result.documents.length >= 1);
	const main = result.documents[0];
	const button = main.elements.find(e => e.attributes?.id === 'btn-1');
	assert.equal(button.nodeName, 'BUTTON');
	assert.equal(button.fingerprint.primary, '#btn-1');
	assert.equal(button.fingerprint.confidence, 'high');
	// Metadata completeness (snapshotModel contract).
	assert.equal(result.snapshotId, '1.r1.1');
	assert.equal(result.projectId, 'p1');
	assert.equal(result.runId, 'r1');
	assert.equal(result.pageUrl, 'https://example.com/page');
	assert.equal(result.snapshotVersion, '1.0.0');
	assert.ok(result.timestamp);
	assert.equal(result.snapshotEngine, 'safari-webdriver');
	assert.equal(result.sessionId, null);
	assert.ok(result.summary && result.summary.elements === result.counts.elements);
});

test('SAF-DOM-0512: interactive elements report BOTH attribute value and runtime property', async () => {
	const service = serviceFor(fixturePayload());
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	const input = result.documents[0].elements.find(e => e.attributes?.name === 'q');
	assert.equal(input.valueAttribute, 'attr-value');
	assert.equal(input.inputValue, 'typed-runtime-value'); // runtime property wins
	// counts.interactive honest
	assert.ok(result.counts.interactive >= 4);
});

test('SAF-DOM-0513: sensitive inputs are redacted, never stored in clear', async () => {
	const service = serviceFor(fixturePayload());
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	const password = result.documents[0].elements.find(e => (e.attributes?.type ?? '') === 'password');
	assert.notEqual(password.inputValue, 's3cret');
	assert.equal(password.inputValue, undefined);
	assert.notEqual(password.attributes.value, 's3cret');
	// Review fix #23805: the raw HTML attribute value must be redacted too —
	// the decode previously passed valueAttribute through unredacted.
	assert.equal(password.valueAttribute, null);
});

test('SAF-DOM-0525: navigation trigger alias resolves to after-navigation, never skipped', async () => {
	const service = serviceFor(fixturePayload());
	// Config vocabulary: 'navigation' (the env comma-list form).
	const engine = createSafariSnapshotEngine({ service, config: { triggers: ['initial', 'navigation', 'end-of-run'], minIntervalMs: 0 }, logger: quiet });
	const out = await engine.captureAfterNavigation({ projectId: 'p', runId: 'r', pageUrl: 'u' });
	assert.notEqual(out.status, 'skipped');
	assert.ok(out.snapshot, 'after-navigation capture runs when the config lists the navigation alias');
	const stats = engine.stats();
	assert.ok(stats.triggers.includes('after-navigation'));
});

test('SAF-DOM-0514: DOM mutation during capture → partially completed + uncertainty note', async () => {
	const service = serviceFor(fixturePayload(), { digestStable: false });
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	assert.equal(result.snapshotStatus, 'partially completed');
	assert.match(result.reason, /DOM changed during capture/);
	assert.equal(result.code, 'SAFARI_SNAPSHOT_MUTATED_DURING_CAPTURE');
	assert.ok(result.preDigest && result.postDigest);
});

test('SAF-DOM-0515: element limit hit → partial with the reason stated and records truncated', async () => {
	const service = serviceFor(fixturePayload(), { config: { maxElements: 3, maxDepth: 60 } });
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	assert.equal(result.snapshotStatus, 'partially completed');
	assert.match(result.reason, /exceeded limits/);
	assert.ok(result.documents.every(doc => doc.elements.length <= 3));
});

test('SAF-DOM-0516: shadow context records stay in the main document; frames become their own document', async () => {
	const service = serviceFor(fixturePayload());
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	const frameIds = result.documents.map(d => d.frameId);
	assert.ok(frameIds.includes('document'));
	assert.ok(frameIds.includes('document/frameinner'));
	const main = result.documents.find(d => d.frameId === 'document');
	const shadowItem = main.elements.find(e => e.contextId === 'document/shadow');
	assert.ok(shadowItem, 'shadow context folds into the main document');
	assert.equal(shadowItem.attributes['aria-label'], 'Menu item');
});

test('SAF-DOM-0517: fingerprints stable across two captures of the same page (no spurious modified)', () => {
	const decoded1 = decodeSafariSnapshotPayload(fixturePayload(), { limits: { maxElements: 20000, maxDepth: 60 } });
	const decoded2 = decodeSafariSnapshotPayload(fixturePayload(), { limits: { maxElements: 20000, maxDepth: 60 } });
	const s1 = fingerprintSnapshot({ documents: decoded1.documents });
	const s2 = fingerprintSnapshot({ documents: decoded2.documents });
	const diff = compareSnapshots(s1, s2, { noiseRules: createNoiseRules() });
	assert.equal(diff.status, 'completed');
	assert.equal(diff.changes.filter(c => c.changeType === 'modified').length, 0);
	assert.equal(diff.changes.length, 0);
});

test('SAF-DOM-0518: engine dedup — repeated capture of an unchanged page stores one snapshot', async () => {
	const payload = fixturePayload();
	const service = serviceFor(payload);
	const persisted = [];
	const engine = createSafariSnapshotEngine({
		service,
		config: { triggers: ['initial', 'readiness', 'checkpoint', 'end-of-run'], minIntervalMs: 0 },
		logger: quiet,
		persist: async ({ snapshot }) => { persisted.push(snapshot.snapshotId); },
	});
	await engine.captureInitial({ projectId: 'p', runId: 'r', pageUrl: 'u' });
	const second = await engine.captureReadiness({ projectId: 'p', runId: 'r', pageUrl: 'u' });
	assert.equal(second.status, 'skipped');
	assert.match(second.reason, /content-hash dedup/);
	assert.equal(persisted.length, 1);
	const stats = engine.stats();
	assert.equal(stats.deduped, 1);
	assert.equal(stats.captures, 1);
});

test('SAF-DOM-0519: engine trigger filtering — unconfigured triggers are skipped honestly', async () => {
	const service = serviceFor(fixturePayload());
	const engine = createSafariSnapshotEngine({
		service,
		config: { triggers: ['initial', 'end-of-run'], minIntervalMs: 0 },
		logger: quiet,
	});
	const skipped = await engine.captureAfterAction({ projectId: 'p', runId: 'r', pageUrl: 'u' });
	assert.equal(skipped.status, 'skipped');
	assert.match(skipped.reason, /not in the configured trigger set/);
	assert.equal(engine.stats().skippedTriggers, 1);
});

test('SAF-DOM-0520: engine post-capture comparison produces a categorized diff', async () => {
	let variant = 0; // 0 = base, 1 = changed
	const payloads = [fixturePayload(), fixturePayload({ extraRecords: [{ elementId: 'snap-el-9', parentElementId: 'snap-el-0', childElementIds: [], tagName: 'button', role: 'button', elementType: '', attributes: { id: 'btn-added' }, classes: [], text: 'Added', directText: 'Added', contextId: 'document', interactive: true, visibilityState: 'visible', rect: { x: 1, y: 1, width: 1, height: 1 }, state: { disabled: false } }] })];
	const handler = (script) => script.includes('digestNode') ? { digest: String(variant), elements: 9 } : payloads[variant];
	const service = createSafariSnapshotService({ facade: facadeFor(handler), config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
	const engine = createSafariSnapshotEngine({ service, config: { triggers: ['initial', 'after-action'], minIntervalMs: 0 }, logger: quiet });
	const first = await engine.captureInitial({ projectId: 'p', runId: 'r', pageUrl: 'u' });
	assert.ok(first.snapshot);
	variant = 1;
	const second = await engine.captureAfterAction({ projectId: 'p', runId: 'r', pageUrl: 'u', testStep: 'click add' });
	assert.equal(second.status, 'partially completed');
	assert.ok(second.diff);
	assert.equal(second.diff.status, 'completed');
	const added = second.diff.changes.filter(c => c.changeType === 'added');
	assert.equal(added.length, 1);
	assert.equal(added[0].fingerprint.primary, '#btn-added');
	assert.ok(second.snapshot.sequenceNumber > first.snapshot.sequenceNumber, 'chronological order');
});

test('SAF-DOM-0521: persist failure reported on the result, never thrown', async () => {
	const service = serviceFor(fixturePayload());
	const engine = createSafariSnapshotEngine({
		service,
		config: { triggers: ['initial'], minIntervalMs: 0 },
		logger: quiet,
		persist: async () => { throw new Error('storage down'); },
	});
	const out = await engine.captureInitial({ projectId: 'p', runId: 'r', pageUrl: 'u' });
	assert.ok(out.snapshot); // capture still returned
	assert.equal(engine.stats().persistFailures, 1);
	assert.equal(out.snapshot.persistFailed, true);
	assert.match(out.snapshot.persistFailureReason, /storage down/);
});

test('SAF-DOM-0522: empty payload → failed, never fabricated', async () => {
	const handler = () => ({ records: null });
	const service = createSafariSnapshotService({ facade: facadeFor(handler), config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	assert.equal(result.snapshotStatus, 'failed');
	assert.equal(result.code, 'SAFARI_SNAPSHOT_EMPTY_PAYLOAD');
});

test('SAF-DOM-0523: evaluate rejection (script cap) → failed with the reason', async () => {
	const driver = {
		__label: 'FAKE-W3C-DRIVER (not a real Safari browser)',
		executeScript() { return { ok: false, status: 'capability_unsupported', reason: 'Script blocked by the Safari write-blocking policy.', data: { limitation: 'destructive' } }; }
	};
	const facade = createSafariPageFacade({ driver, targetUrl: 'https://example.com/page', env: {}, allowedOriginsOverride: ALLOWED, logger: quiet });
	const service = createSafariSnapshotService({ facade, config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
	const result = await service.captureSnapshot({ projectId: 'p', runId: 'r', pageUrl: 'u', sequenceNumber: 1 });
	assert.equal(result.snapshotStatus, 'failed');
	assert.match(result.reason, /write-blocking|rejected|evaluate/i);
});

test('SAF-DOM-0524: snapshot trigger vocabulary matches the catalog', () => {
	assert.equal(SNAPSHOT_TRIGGERS.length, 11);
	for (const trigger of ['initial', 'after-navigation', 'before-action', 'after-action', 'form-submit', 'readiness', 'dynamic-wait', 'mutation-batch', 'scheduled', 'checkpoint', 'end-of-run']) {
		assert.ok(SNAPSHOT_TRIGGERS.includes(trigger), trigger);
	}
});
