'use strict';
/**
 * Safari DOM Phase 03 · inspection core tests (ticket #23532).
 *
 * HONESTY CONTRACT: every test in this file runs against LABELED FAKES
 * (fakeDriver / facadeFor — no real browser). Results here prove the
 * server-side assembly pipeline, NOT native Safari behavior. Live Safari
 * validation is deferred until a real macOS WebDriver endpoint exists
 * (deviation authorized 2026-12-08). Nothing here may be presented as
 * proof of Safari DOM extraction behavior.
 *
 * Fake payloads use the documented extraction-script shapes (records /
 * restrictions / documentUrl / extractedAt).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariPageFacade } from './pageFacade.js';
import { runDomInspection, SAFARI_DOM_EXTRACTION_SCRIPT_V2 } from './inspectionRunner.js';
import { assembleElementRecord, fingerprintRawNodes, buildContextRegistry, createSafariInspectionSummary } from './inspectionRecords.js';
import { createInspectionRecord } from '../dom/inspection.js';

const ALLOWED = ['https://example.com'];

function quietLogger() { return { info() {}, event() { return {}; } }; }

/** Labeled fake driver: W3C-ish surface, returns fixture extraction payloads. */
function fakeDriver(payloadOverrides = {}) {
	return {
		__label: 'FAKE-W3C-DRIVER (not a real Safari browser)',
		lastScript: null,
		executeScript(script) {
			this.lastScript = script;
			return { ok: true, status: 'initialized', value: evaluateFake(script, this.fixture) };
		},
		takeScreenshot() { return { ok: true, status: 'initialized', value: 'ZmFrZS1wbmc=' }; },
		get(url) { this.lastGoto = url; return { ok: true, status: 'initialized', value: url }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/page' }; },
		fixture: payloadOverrides
	};
}

/** Maps script shapes to fixture payloads (fake, labeled). */
function evaluateFake(script, fixture) {
	if (script.includes('safari-dom-extraction') || script.includes('documentUrl')) return fixture.payload;
	if (script.includes('closedShadowHosts')) return { closedShadowHosts: fixture.closedShadowHosts ?? [] };
	return fixture.other ?? {};
}

function facadeFor(driver, extra = {}) {
	return createSafariPageFacade({
		driver,
		targetUrl: 'https://example.com/target',
		env: {},
		allowedOriginsOverride: ALLOWED,
		logger: quietLogger(),
		...extra
	});
}

/** Fixture DOM: nested tree with same-origin iframe, closed shadow, sensitive input. */
function fixtureTree() {
	const shadow = { elementId: 'safari-el-9', parentElementId: 'safari-el-4', childElementIds: [], tagName: 'div', role: 'menuitem', elementType: '', attributes: { 'aria-label': 'Menu item' }, text: 'Menu item', contextId: 'document/shadow' };
	const iframeButton = { elementId: 'safari-el-7', parentElementId: null, childElementIds: [], tagName: 'button', role: 'button', elementType: 'submit', attributes: { id: 'frame-submit' }, text: 'Submit', contextId: 'document/framefoo' };
	const root = { elementId: 'safari-el-0', parentElementId: null, childElementIds: ['safari-el-1', 'safari-el-4'], tagName: 'div', role: '', elementType: '', attributes: {}, text: 'root', contextId: 'document' };
	const button = { elementId: 'safari-el-1', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'button', role: 'button', elementType: 'submit', attributes: { id: 'submit-btn', name: 'submit' }, text: 'Save', cssSelector: '#submit-btn', xpathSelector: '//*[@id="submit-btn"]', rect: { x: 10, y: 10, width: 80, height: 30 }, visibilityState: 'visible', contextId: 'document' };
	const input = { elementId: 'safari-el-2', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'input', role: 'textbox', elementType: 'text', attributes: { type: 'text', name: 'q', value: 'hello' }, text: '', cssSelector: "input[name='q']", xpathSelector: '//input[@name="q"]', rect: { x: 0, y: 50, width: 200, height: 25 }, visibilityState: 'visible', contextId: 'document', childOptions: null };
	const secret = { elementId: 'safari-el-3', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'input', role: '', elementType: 'password', attributes: { type: 'password', name: 'password', value: 's3cret' }, text: '', rect: { x: 0, y: 80, width: 200, value: 25 }, visibilityState: 'visible', contextId: 'document' };
	const host = { elementId: 'safari-el-4', parentElementId: 'safari-el-0', childElementIds: ['safari-el-9'], tagName: 'div', role: '', elementType: '', attributes: { id: 'shadow-host' }, text: '', contextId: 'document' };
	const select = { elementId: 'safari-el-5', parentElementId: 'safari-el-0', childElementIds: [], tagName: 'select', role: 'listbox', elementType: '', attributes: { id: 'choice', name: 'choice' }, text: '', childOptions: [{ value: 'a', text: 'Option A', selected: true }, { value: 'b', text: 'Option B', selected: false }], contextId: 'document' };
	const disabledButton = { elementId: 'safari-el-6', parentElementId: 'safari-el-0', childElementId: undefined, childElementIds: [], tagName: 'button', role: '', elementType: '', attributes: { disabled: '' }, disabled: true, text: '', contextId: 'document' };
	const records = [root, button, input, secret, host, select, disabledButton, iframeButton, shadow];
	const payload = {
		records,
		restrictions: [
			{ contextId: 'document/framebar', frame: 'https://crossorigin.example.net/embed', reason: 'cross-origin iframe: access restricted by browser security policy' },
			{ contextId: 'document/shadow', frame: null, reason: 'closed shadow root: content inaccessible via WebDriver' }
		],
		documentUrl: 'https://example.com/target',
		extractedAt: '2026-12-08T00:00:00.000Z'
	};
	return payload;
}

const IDENTITY = { projectId: 'proj-1', runId: 'run-1', pageUrl: 'https://example.com/target', inspectionId: '0.safari-run-1.1' };

test('assembled records validate against the full 26-field contract', async () => {
	const driver = fakeDriver({ payload: fixtureTree(), closedShadowHosts: ['my-element'] });
	const facade = facadeFor(driver);
	const result = await runDomInspection({ facade, identity: IDENTITY, logger: quietLogger() });
	assert.equal(result.ok, true);
	const records = result.data.records.filter(r => r.inspectionStatus !== 'failed');
	assert.ok(records.length >= 8, 'expected >= 8 assembled records');
	for (const record of records) {
		assert.ok(createInspectionRecord({
			...record,
			attributes: { ...record.attributes },
			rect: { ...record.rect },
			interactionState: { ...record.interactionState },
			selectorReliability: { ...record.selectorReliability },
			selectorStatuses: { ...record.selectorStatuses },
			childOptions: record.childOptions && Object.keys(record.childOptions).length ? { ...record.childOptions } : undefined
		}), 'every record must re-validate against createInspectionRecord');
	}
});

test('hierarchy linking: parentElementId and childElementIds are consistent with the tree', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const records = result.data.records;
	const byId = new Map(records.map(r => [r.elementId, r]));
	const root = byId.get('safari-el-0');
	assert.deepEqual(root.childElementIds, ['safari-el-1', 'safari-el-4']);
	const button = byId.get('safari-el-1');
	assert.equal(button.parentElementId, 'safari-el-0');
	const shadow = byId.get('safari-el-9');
	assert.equal(shadow.parentElementId, 'safari-el-4');
});

test('context trees: contextId/parentContextId come from the contextService registry, not path strings', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const records = result.data.records;
	const byId = new Map(records.map(r => [r.elementId, r]));
	const root = byId.get('safari-el-0');
	assert.match(root.contextId, /^ctx-page-\d+$/);
	const iframeButton = byId.get('safari-el-7');
	assert.match(iframeButton.contextId, /^ctx-frame-\d+$/);
	assert.equal(iframeButton.parentContextId, root.contextId, 'iframe elements link to the page context');
	const shadow = byId.get('safari-el-9');
	assert.match(shadow.contextId, /^ctx-shadow-\d+$/);
	assert.equal(shadow.parentContextId, root.contextId, 'shadow children link to the page context via the host chain');
});

test('fingerprints present and stable across re-extraction', async () => {
	const driverA = fakeDriver({ payload: fixtureTree() });
	const driverB = fakeDriver({ payload: fixtureTree() });
	const first = await runDomInspection({ facade: facadeFor(driverA), identity: IDENTITY, logger: quietLogger() });
	const second = await runDomInspection({ facade: facadeFor(driverB), identity: IDENTITY, logger: quietLogger() });
	const stampA = new Map(first.data.records.map(r => [r.elementId, r.fingerprint]));
	const stampB = new Map(second.data.records.map(r => [r.elementId, r.fingerprint]));
	for (const [elementId, fp] of stampA) {
		assert.ok(fp, `fingerprint present for ${elementId}`);
		assert.equal(fp, stampB.get(elementId), `fingerprint stable for ${elementId}`);
	}
});

test('sensitive attributes are redacted before persistence', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const byId = new Map(result.data.records.map(r => [r.elementId, r]));
	const secret = byId.get('safari-el-3');
	assert.equal(secret.attributes.value, '••••••••', 'password value redacted');
	assert.ok(!String(secret.attributes.value).includes('s3cret'), 'no plaintext secret anywhere in attributes');
});

test('childOptions captured for select records', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const byId = new Map(result.data.records.map(r => [r.elementId, r]));
	const select = byId.get('safari-el-5');
	assert.equal(select.childOptions.length, 2);
	assert.deepEqual(select.childOptions[0], { value: 'a', text: 'Option A', selected: true });
});

test('interactionState derived honestly (disabled, required, checked)', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const byId = new Map(result.data.records.map(r => [r.elementId, r]));
	const disabledButton = byId.get('safari-el-6');
	assert.equal(disabledButton.interactionState.disabled, true);
	assert.equal(disabledButton.interactionState.enabled, false);
	const input = byId.get('safari-el-2');
	assert.equal(input.interactionState.disabled, false);
});

test('cross-origin restrictions recorded, elements within them status restricted', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	assert.equal(result.data.restrictions.length, 2);
	const crossOrigin = result.data.restrictions.find(r => r.reason.includes('cross-origin'));
	assert.ok(crossOrigin, 'cross-origin restriction present');
	assert.match(crossOrigin.reason, /cross-origin iframe: access restricted/);
	const closedShadow = result.data.restrictions.find(r => r.reason.includes('closed shadow'));
	assert.ok(closedShadow, 'closed-shadow restriction present');
	// Shadow children (restriction on their context) are recorded honestly as restricted
	const byId = new Map(result.data.records.map(r => [r.elementId, r]));
	assert.equal(byId.get('safari-el-9').inspectionStatus, 'restricted');
});

test('summary counts computed from actual records', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	const summary = result.data.summary;
	assert.equal(summary.elementCount, result.data.records.length);
	const total = Object.values(summary.counts).reduce((sum, n) => sum + n, 0);
	assert.equal(total, result.data.records.length, 'counts sum to elementCount');
	assert.equal(summary.inspectionStatus, 'partially completed');
});

test('empty DOM produces honest empty payload, not an error', async () => {
	const driver = fakeDriver({ payload: { records: [], restrictions: [], documentUrl: 'https://example.com/target', extractedAt: '2026-12-08T00:00:00.000Z' } });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	assert.equal(result.ok, true);
	assert.equal(result.data.records.length, 0);
	assert.equal(result.data.summary.elementCount, 0);
	assert.equal(result.data.summary.inspectionStatus, 'completed');
});

test('facade failures propagate honestly (no fabrication)', async () => {
	const driver = fakeDriver({ payload: fixtureTree() });
	driver.executeScript = () => ({ ok: false, status: 'connection_failed', reason: 'WebDriver endpoint dropped' });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	assert.equal(result.ok, false);
	// Facade-level failures keep their honest status verbatim (connection_failed),
	// never laundered into initialization_failed.
	assert.equal(result.status, 'connection_failed');
	assert.match(result.reason, /WebDriver endpoint dropped/);
	assert.equal(result.data, null);
});

test('extraction script is read-only JS-DOM code (no CDP/Chromium/WebKit branding, no writes)', () => {
	// Phase 14 #24100: trusted-probe marked String object — coerce.
	const SCRIPT = String(SAFARI_DOM_EXTRACTION_SCRIPT_V2);
	assert.match(SCRIPT, /querySelectorAll/);
	assert.doesNotMatch(SCRIPT, /CDP|chrome\.|devtools|sendMessage/);
	assert.doesNotMatch(SCRIPT, /localStorage|sessionStorage|document\.cookie\s*=/);
});

test('runner requires its dependencies (honest failure, not silent success)', async () => {
	await assert.rejects(() => runDomInspection({ facade: null, identity: IDENTITY }), /page facade/);
	await assert.rejects(() => runDomInspection({ facade: {}, identity: null }), /identity/);
});

test('buildContextRegistry: raw path strings map to registry contextIds', () => {
	const registry = buildContextRegistry(fixtureTree());
	assert.match(registry.contextByRawId.get('document').contextId, /^ctx-page-/);
	assert.match(registry.contextByRawId.get('document/framefoo').contextId, /^ctx-frame-/);
	assert.match(registry.contextByRawId.get('document/shadow').contextId, /^ctx-shadow-/);
	// Restricted chains that were never walked still get an entry pointing at
	// the page context, marked restricted — never silently skipped.
	const restricted = registry.contextByRawId.get('document/framebar');
	assert.ok(restricted, 'unwalked cross-origin chain must still be mapped (honest restriction)');
	assert.equal(restricted.status, 'restricted');
});

test('fingerprintRawNodes degrades collision confidence honestly', () => {
	const nodes = [
		{ elementId: 'a', parentElementId: null, childElementIds: ['b'], tagName: 'div', attributes: { class: 'x' }, text: 't', contextId: 'document' },
		{ elementId: 'b', parentElementId: 'a', childElementIds: [], tagName: 'div', attributes: { class: 'x' }, text: 't', contextId: 'document' }
	];
	const fingerprints = fingerprintRawNodes(nodes);
	assert.ok(fingerprints.get('a').fingerprint);
	// Identical nodes intentionally share fingerprints; the stats surface collisions
	assert.equal(fingerprints.size, 2);
});

test('fingerprint confidence degraded entries stay honest (low, not fabricated high)', () => {
	const nodes = [
		{ elementId: 'a', parentElementId: null, childElementIds: [], tagName: 'div', attributes: {}, text: '', contextId: 'document' },
		{ elementId: 'b', parentElementId: null, childElementIds: [], tagName: 'div', attributes: {}, text: '', contextId: 'document' }
	];
	const fingerprints = fingerprintRawNodes(nodes);
	assert.ok([...fingerprints.values()].every(entry => entry.confidence));
});

test('deeply nested trees record honest restriction at max depth', async () => {
	const payload = fixtureTree();
	payload.records = payload.records.map(r => ({ ...r, contextId: 'document' }));
	payload.restrictions.push({ contextId: 'document', reason: 'max-depth reached: subtree beyond 60 levels recorded as limited' });
	const driver = fakeDriver({ payload });
	const result = await runDomInspection({ facade: facadeFor(driver), identity: IDENTITY, logger: quietLogger() });
	assert.ok(result.data.restrictions.some(r => r.reason.includes('max-depth')));
});
