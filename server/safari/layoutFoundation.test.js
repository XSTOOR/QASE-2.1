/**
 * Safari Phase 06 foundation tests — SAF-DOM-06xx series (ticket #23872).
 *
 * Labeled-fake unit tests for layoutConfig, layoutScript, cssInspection,
 * geometry, viewportManager. WebKit-gated browser tests live in
 * layoutFoundation.webkit.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSafariLayoutConfig, safariLayoutPropertySet, DEFAULT_SAFARI_VIEWPORT_PROFILES, SAFARI_LAYOUT_ENV_KEYS } from './layoutConfig.js';
import { buildSafariLayoutScript, assertLayoutScriptReadOnly, SAFARI_LAYOUT_SCRIPT } from './layoutScript.js';
import { createSafariCssInspectionService, decodeSafariLayoutPayload, analyzeInheritance, compareExpectations } from './cssInspection.js';
import { createSafariElementGeometryService, toDocumentCoordinates, intersectRects, isUnexpectedlySmall } from './geometry.js';
import { createSafariViewportManager } from './viewportManager.js';

/** Labeled fake facade: returns a canned harvest payload for evaluate. */
function fakeFacade({ payload, fail = false } = {}) {
	return {
		label: 'fake-facade',
		evaluate: async (script) => {
			if (fail) return { ok: false, status: 'failed', reason: 'evaluate rejected the script (fake failure)' };
			return { ok: true, status: 'initialized', value: payload };
		},
	};
}

/** Labeled fake webDriverManager for viewport tests. */
function fakeDriverManager({ setRectBehavior = 'ok', getRectValue = { width: 1024, height: 768, x: 0, y: 0 } } = {}) {
	const calls = [];
	return {
		label: 'fake-webdriver-manager',
		execute: async (label, operation) => {
			calls.push(label);
			if (label === 'set-window-rect' && setRectBehavior === 'throw') {
				return { ok: false, status: 'connection_failed', reason: 'set-window-rect not supported by the remote (fake)' };
			}
			if (label === 'get-window-rect') {
				return { ok: true, status: 'initialized', data: { value: getRectValue } };
			}
			try {
				const value = await operation({ manage: () => ({ window: () => ({ setRect: async () => undefined, getRect: async () => getRectValue }) }) });
				return { ok: true, status: 'initialized', data: { value } };
			} catch (error) {
				return { ok: false, status: 'connection_failed', reason: String(error) };
			}
		},
		_calls: calls,
	};
}

/** Minimal valid harvest payload factory. */
function makePayload(records, extra = {}) {
	return {
		records,
		restrictions: extra.restrictions ?? [],
		counts: extra.counts ?? { records: records.length, discovered: records.length, truncatedDepth: false, truncatedElements: false },
		viewport: extra.viewport ?? { innerWidth: 375, innerHeight: 812, devicePixelRatio: 2, scrollX: 0, scrollY: 0 },
		document: extra.document ?? { scrollWidth: 375, scrollHeight: 812, clientWidth: 375, clientHeight: 812 },
		documentUrl: 'https://fixture.test/page',
		documentTitle: 'fixture',
		capturedAt: '2026-12-09T00:00:00.000Z',
		...extra,
	};
}

const baseRecord = (over = {}) => ({
	elementId: 'snap-el-0',
	parentElementId: null,
	tagName: 'div',
	id: '',
	classes: [],
	role: '',
	attributes: {},
	rect: { x: 0, y: 0, width: 100, height: 50, top: 0, right: 100, bottom: 50, left: 0 },
	styles: { display: 'block', position: 'static', width: '100px', height: '50px', margin: '0px' },
	customProperties: {},
	scrollWidth: 100, scrollHeight: 50, clientWidth: 100, clientHeight: 50,
	visibilityState: 'visible',
	contextId: 'document',
	...over,
});

// ---------------------------------------------------------------------------
// SAF-DOM-0601: config resolver — defaults, invalid, clamped
// ---------------------------------------------------------------------------
test('SAF-DOM-0601: layout config resolves defaults, reports invalid and clamped honestly', () => {
	const resolved = resolveSafariLayoutConfig({});
	assert.equal(resolved.version, '1.0.0');
	assert.equal(resolved.enabled, false, 'master gate default off');
	assert.equal(resolved.maxElements, 20000);
	assert.equal(resolved.propertyProfile, 'standard');
	assert.equal(resolved.overlapMinPx, 4);
	assert.equal(resolved.overlapMinRatio, 0.05);
	assert.equal(resolved.spacingTolerancePx, 2);
	assert.equal(resolved.overflowThresholdPx, 2);
	assert.equal(resolved.retentionPerRun, 50);
	assert.equal(resolved.viewportSet.length, 3, 'default viewport set mobile/tablet/desktop');
	assert.deepEqual(resolved.invalid, [], 'no invalid entries with empty env');
	assert.deepEqual(resolved.clamped, []);

	const messy = resolveSafariLayoutConfig({
		QASE_SAFARI_LAYOUT_ENABLED: 'true',
		QASE_SAFARI_LAYOUT_MAX_ELEMENTS: 'banana',
		QASE_SAFARI_LAYOUT_OVERLAP_MIN_PX: '0',
		QASE_SAFARI_LAYOUT_PROPERTY_PROFILE: 'ultra',
		QASE_SAFARI_VIEWPORT_SET: 'mobile-standard,unknown-profile',
	});
	assert.equal(messy.enabled, true);
	assert.equal(messy.maxElements, 20000, 'invalid integer falls back to default');
	assert.ok(messy.invalid.length >= 3, `invalid entries reported: ${messy.invalid.length}`);
	assert.ok(messy.invalid.some(e => e.includes('QASE_SAFARI_LAYOUT_MAX_ELEMENTS')));
	assert.ok(messy.invalid.some(e => e.includes('QASE_SAFARI_LAYOUT_PROPERTY_PROFILE')));
	assert.ok(messy.invalid.some(e => e.includes('QASE_SAFARI_VIEWPORT_SET')));
	assert.deepEqual(messy.viewportSet, ['mobile-standard']);
});

// ---------------------------------------------------------------------------
// SAF-DOM-0602: property profiles
// ---------------------------------------------------------------------------
test('SAF-DOM-0602: property profiles switch the harvested property set', () => {
	const minimal = safariLayoutPropertySet('minimal');
	const standard = safariLayoutPropertySet('standard');
	const full = safariLayoutPropertySet('full');
	assert.ok(minimal.length < standard.length, 'minimal is smaller than standard');
	assert.ok(standard.length < full.length, 'standard is smaller than full');
	assert.ok(minimal.includes('display'));
	assert.ok(standard.includes('margin-top'));
	assert.ok(standard.includes('font-family'));
	assert.ok(full.includes('grid-template-columns'));
	assert.deepEqual(safariLayoutPropertySet('bogus'), standard, 'unknown profile falls back to standard');
});

// ---------------------------------------------------------------------------
// SAF-DOM-0603: viewport profiles parsing
// ---------------------------------------------------------------------------
test('SAF-DOM-0603: custom viewport profiles override built-ins and invalid entries are reported', () => {
	const resolved = resolveSafariLayoutConfig({
		QASE_SAFARI_VIEWPORT_PROFILES: 'wide:1600x900,mobile-standard:390x844,nonsense,desktop:100x100',
	});
	const names = resolved.viewportProfiles.map(p => p.name);
	assert.ok(names.includes('wide'), 'custom profile added');
	const mobile = resolved.viewportProfiles.find(p => p.name === 'mobile-standard');
	assert.equal(mobile.width, 390, 'built-in overridden by name');
	const desktop = resolved.viewportProfiles.find(p => p.name === 'desktop');
	assert.equal(desktop.width, 1366, 'invalid override rejected, built-in retained');
	assert.ok(resolved.invalid.some(e => e.includes('"nonsense"')));
	assert.ok(resolved.invalid.some(e => e.includes('"desktop:100x100"')));
	assert.equal(DEFAULT_SAFARI_VIEWPORT_PROFILES.length, 7, 'spec 2.9 seven built-in profiles');
});

// ---------------------------------------------------------------------------
// SAF-DOM-0604: harvest script build + read-only guarantee
// ---------------------------------------------------------------------------
test('SAF-DOM-0604: layout harvest script templates limits and properties and is read-only', () => {
	const script = buildSafariLayoutScript({ maxElements: 500, maxDepth: 12, properties: ['display', 'width'], sweepCustom: true });
	assert.ok(script.includes('const MAX_ELEMENTS = 500;'));
	assert.ok(script.includes('const MAX_DEPTH = 12;'));
	assert.ok(script.includes('const PROPERTIES = ["display","width"];'));
	assert.ok(script.includes('const SWEEP_CUSTOM = true;'));
	assert.deepEqual(assertLayoutScriptReadOnly(script), [], 'no forbidden write patterns');
	assert.deepEqual(assertLayoutScriptReadOnly(SAFARI_LAYOUT_SCRIPT), [], 'template itself read-only');
});

// ---------------------------------------------------------------------------
// SAF-DOM-0605: decode honesty — no records array
// ---------------------------------------------------------------------------
test('SAF-DOM-0605: decode refuses to fabricate when the payload has no records array', () => {
	const decoded = decodeSafariLayoutPayload(null);
	assert.equal(decoded.ok, false);
	assert.equal(decoded.code, 'SAFARI_CSS_EMPTY_PAYLOAD');
	const decoded2 = decodeSafariLayoutPayload({ records: 'nope' });
	assert.equal(decoded2.ok, false);
});

// ---------------------------------------------------------------------------
// SAF-DOM-0606: decode records + limitations (ERR-001 contract)
// ---------------------------------------------------------------------------
test('SAF-DOM-0606: decode records styles, limitations, and cross-origin restrictions honestly', () => {
	const payload = makePayload([
		baseRecord({ elementId: 'snap-el-0', styles: { display: 'block', width: null } }),
		baseRecord({ elementId: 'snap-el-1', rect: { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, unavailable: true } }),
	], { restrictions: [{ contextId: 'document/frameX', reason: 'cross-origin iframe: access restricted by browser security policy' }] });
	const decoded = decodeSafariLayoutPayload(payload);
	assert.equal(decoded.ok, true);
	assert.equal(decoded.records.length, 2);
	assert.equal(decoded.records[0].styles.display, 'block');
	assert.ok(decoded.limitations.some(l => l.property === 'width' && l.reason.includes('unavailable')));
	assert.ok(decoded.limitations.some(l => l.property === 'rect'));
	assert.ok(decoded.restrictions[0].reason.includes('cross-origin'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0607: CSS inspection service — happy path + truncation honesty
// ---------------------------------------------------------------------------
test('SAF-DOM-0607: CSS inspection completes honestly and reports element-budget truncation', async () => {
	const payload = makePayload([baseRecord({ elementId: 'snap-el-0' })]);
	const service = createSafariCssInspectionService({ facade: fakeFacade({ payload }), config: { maxElements: 20000, maxDepth: 60, propertyProfile: 'standard', properties: ['display', 'width'] } });
	const result = await service.inspectCss({ pageUrl: 'https://fixture.test/page' });
	assert.equal(result.ok, true);
	assert.equal(result.status, 'completed');
	assert.equal(result.records.length, 1);
	assert.equal(result.propertyProfile, 'standard');

	const truncated = makePayload([baseRecord()], { counts: { records: 1, discovered: 5, truncatedDepth: false, truncatedElements: true } });
	const service2 = createSafariCssInspectionService({ facade: fakeFacade({ payload: truncated }), config: { maxElements: 2, maxDepth: 60, propertyProfile: 'standard', properties: ['display'] } });
	const result2 = await service2.inspectCss({});
	assert.equal(result2.ok, true);
	assert.equal(result2.status, 'partially-completed');
	assert.ok(result2.reason.includes('Element budget exceeded'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0608: CSS inspection — empty document and failed evaluate honesty
// ---------------------------------------------------------------------------
test('SAF-DOM-0608: CSS inspection is honest on empty documents and evaluate failures', async () => {
	const empty = makePayload([], { counts: { records: 0, discovered: 0, truncatedDepth: false, truncatedElements: false } });
	const service = createSafariCssInspectionService({ facade: fakeFacade({ payload: empty }), config: { maxElements: 100, maxDepth: 60, propertyProfile: 'standard', properties: ['display'] } });
	const result = await service.inspectCss({});
	assert.equal(result.ok, false);
	assert.equal(result.code, 'SAFARI_CSS_EMPTY_DOCUMENT');

	const service2 = createSafariCssInspectionService({ facade: fakeFacade({ fail: true }), config: { maxElements: 100, maxDepth: 60, propertyProfile: 'standard', properties: ['display'] } });
	const result2 = await service2.inspectCss({});
	assert.equal(result2.ok, false);
	assert.equal(result2.status, 'failed');
	assert.ok(result2.reason.includes('fake failure'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0609: inheritance analysis
// ---------------------------------------------------------------------------
test('SAF-DOM-0609: inherited-vs-specified analysis marks inheritance kind per property', () => {
	const records = [
		baseRecord({ elementId: 'snap-el-0', styles: { 'font-size': '16px', 'font-family': 'Helvetica', display: 'block' } }),
		baseRecord({ elementId: 'snap-el-1', parentElementId: 'snap-el-0', styles: { 'font-size': '16px', 'font-family': 'Arial', display: 'inline' } }),
	];
	analyzeInheritance(records);
	assert.equal(records[1].inheritance['font-size'].kind, 'inherited-from-parent');
	assert.equal(records[1].inheritance['font-family'].kind, 'specified-or-overridden');
	assert.equal(records[1].inheritance.display, undefined, 'non-inherited properties are not marked');
	assert.equal(records[0].inheritance['font-size'].kind, 'root-specified');
});

// ---------------------------------------------------------------------------
// SAF-DOM-0610: expectation comparison — differences flagged, not defects
// ---------------------------------------------------------------------------
test('SAF-DOM-0610: expectation differences are flagged as potential, never defects', () => {
	const records = [baseRecord({ styles: { display: 'block', width: '100px' } })];
	const findings = compareExpectations(records, [
		{ property: 'width', expected: '120px' },
		{ property: 'display', expected: 'block' },
	]);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].kind, 'css-value-difference');
	assert.equal(findings[0].actual, '100px');
	assert.equal(findings[0].expected, '120px');
	assert.equal(findings[0].potential, true);
	assert.ok(findings[0].reason.includes('differs from the configured expectation'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0611: geometry — coordinate math + intersection
// ---------------------------------------------------------------------------
test('SAF-DOM-0611: document coordinates apply scroll offsets; intersections compute', () => {
	const docRect = toDocumentCoordinates({ x: 10, y: 20, width: 100, height: 50, top: 20, right: 110, bottom: 70, left: 10 }, { scrollX: 5, scrollY: 100 });
	assert.deepEqual(docRect, { x: 15, y: 120, width: 100, height: 50, top: 120, right: 115, bottom: 170, left: 15 });
	const overlap = intersectRects({ x: 300, y: 400, width: 120, height: 40 }, { x: 350, y: 410, width: 100, height: 40 });
	assert.equal(overlap.width, 70);
	assert.equal(overlap.height, 30);
	assert.equal(intersectRects({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 10, height: 10 }), null);
	assert.equal(isUnexpectedlySmall({ width: 0, height: 10 }), true);
	assert.equal(isUnexpectedlySmall({ width: 5, height: 5 }), false);
});

// ---------------------------------------------------------------------------
// SAF-DOM-0612: geometry — out-of-bounds detection with tolerance
// ---------------------------------------------------------------------------
test('SAF-DOM-0612: out-of-bounds detection flags elements beyond the viewport with tolerance', () => {
	const service = createSafariElementGeometryService({ config: { outOfBoundsTolerancePx: 2 } });
	const dims = { viewport: { width: 375, height: 812, scrollY: 0, devicePixelRatio: 1 }, document: { scrollWidth: 375, scrollHeight: 900 } };
	const records = [
		baseRecord({ elementId: 'snap-el-0', rect: { x: 0, y: 0, width: 375, height: 100, top: 0, right: 375, bottom: 100, left: 0 } }),
		baseRecord({ elementId: 'snap-el-1', rect: { x: 0, y: 0, width: 500, height: 50, top: 0, right: 500, bottom: 50, left: 0 } }),
		baseRecord({ elementId: 'snap-el-2', rect: { x: 0, y: 0, width: 375, height: 50, top: 0, right: 377, bottom: 50, left: 0 } }), // within 2px tolerance
		baseRecord({ elementId: 'snap-el-3', visibilityState: 'hidden', rect: { x: 0, y: 0, width: 500, height: 50, top: 0, right: 500, bottom: 50, left: 0 } }),
	];
	const findings = service.detectOutOfBounds(records, dims);
	assert.equal(findings.length, 1, 'only the genuinely out-of-bounds element');
	assert.equal(findings[0].elementId, 'snap-el-1');
	assert.ok(findings[0].actual.includes('viewport right'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0613: geometry — zero/tiny dimensions with hidden evaluation
// ---------------------------------------------------------------------------
test('SAF-DOM-0613: zero-dimension detection skips hidden elements and evaluates intentionality', () => {
	const service = createSafariElementGeometryService();
	const records = [
		baseRecord({ elementId: 'snap-el-0', rect: { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 } }),
		baseRecord({ elementId: 'snap-el-1', visibilityState: 'hidden', styles: { display: 'none' }, rect: { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 } }),
		baseRecord({ elementId: 'snap-el-2', rect: { x: 0, y: 0, width: 200, height: 10, top: 0, right: 200, bottom: 10, left: 0 } }),
	];
	const findings = service.detectUnexpectedDimensions(records);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].elementId, 'snap-el-0');
	assert.ok(findings[0].reason.includes('possibly intentional'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0614: geometry comparison — scroll accounting prevents false moves
// ---------------------------------------------------------------------------
test('SAF-DOM-0614: geometry comparison accounts for scroll and thresholds', () => {
	const service = createSafariElementGeometryService({ config: { tolerancePx: 2 } });
	const previous = {
		records: [baseRecord({ elementId: 'snap-el-0', rect: { x: 10, y: 20, width: 100, height: 50, top: 20, right: 110, bottom: 70, left: 10 } })],
		viewport: { scrollX: 0, scrollY: 0 },
	};
	const current = {
		// Page scrolled down 200px; the element stayed at the same DOCUMENT
		// position, so its viewport rect moved UP by 200 (y: 20 → -180).
		// Document-relative comparison must NOT report a position change.
		records: [baseRecord({ elementId: 'snap-el-0', rect: { x: 10, y: -180, width: 100, height: 50, top: -180, right: 110, bottom: -130, left: 10 } })],
		viewport: { scrollX: 0, scrollY: 200 },
	};
	const scrolled = service.compareGeometries(previous, current);
	assert.equal(scrolled.findings.length, 0, 'scroll alone does not report a position change');
	assert.equal(scrolled.compared, 1);

	const moved = service.compareGeometries(previous, {
		records: [baseRecord({ elementId: 'snap-el-0', rect: { x: 10, y: 40, width: 100, height: 70, top: 40, right: 110, bottom: 110, left: 10 } })],
		viewport: { scrollX: 0, scrollY: 0 },
	});
	assert.equal(moved.findings.length, 2, 'position + size changes reported');
	assert.ok(moved.findings.some(f => f.kind === 'position-change'));
	assert.ok(moved.findings.some(f => f.kind === 'size-change'));
});

// ---------------------------------------------------------------------------
// SAF-DOM-0617: attribute redaction in the decode (reviewer WARN 1 fix)
// ---------------------------------------------------------------------------
test('SAF-DOM-0617: sensitive attributes and prefilled values are redacted in decoded records', () => {
	const payload = makePayload([
		baseRecord({ elementId: 'snap-el-0', attributes: { type: 'password', value: 'hunter2', 'data-csrf-token': 'abc123', class: 'form-control' } }),
		baseRecord({ elementId: 'snap-el-1', attributes: { type: 'text', name: 'api_token', value: 'secret-token', class: 'plain' } }),
	]);
	const decoded = decodeSafariLayoutPayload(payload);
	assert.equal(decoded.records[0].attributes.value, '••••••••', 'password input value redacted');
	assert.equal(decoded.records[0].attributes['data-csrf-token'], '••••••••', 'token-named attribute redacted');
	assert.equal(decoded.records[0].attributes.class, 'form-control', 'class not redacted');
	assert.equal(decoded.records[1].attributes.class, 'plain', 'plain attributes untouched');
});

// ---------------------------------------------------------------------------
// SAF-DOM-0615: viewport manager — happy path, honest failure, restore
// ---------------------------------------------------------------------------
test('SAF-DOM-0615: viewport manager sets, validates, and restores honestly', async () => {
	const manager = createSafariViewportManager({ webDriverManager: fakeDriverManager() });
	const set = await manager.setViewport({ width: 375, height: 812 });
	assert.equal(set.ok, true);
	const bad = await manager.setViewport({ width: 100, height: 100 });
	assert.equal(bad.ok, false);
	assert.ok(bad.reason.includes('Invalid viewport dimensions'));
	await manager.save();
	const restore = await manager.restore();
	assert.equal(restore.ok, true);
	assert.equal(restore.data.restored, true);

	const failing = createSafariViewportManager({ webDriverManager: fakeDriverManager({ setRectBehavior: 'throw' }) });
	const result = await failing.setViewport({ width: 375, height: 812 });
	assert.equal(result.ok, true, 'partially_supported is still ok:true — recorded, not fabricated');
	assert.equal(result.status, 'partially_supported');
	assert.ok(result.reason.includes('viewport change NOT applied'));
});
