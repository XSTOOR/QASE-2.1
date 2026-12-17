/**
 * UIC-07 (#24549) — responsive consistency unit tests (pure functions).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEVICE_CLASSES,
	DEFAULT_DEVICE_VIEWPORTS,
	RESPONSIVE_ELEMENT_CAP,
	RESPONSIVE_PAGE_CAP,
	resolveDeviceViewport,
	compareResponsiveGroup,
	responsivePresenceRecords,
	responsiveConsistencyPass
} from './responsive.js';

test('device class vocabulary and viewport defaults reuse shipped profiles (#24549)', () => {
	assert.deepEqual(DEVICE_CLASSES, ['desktop', 'tablet', 'mobile']);
	assert.equal(DEFAULT_DEVICE_VIEWPORTS.desktop.width, 1280);
	assert.equal(DEFAULT_DEVICE_VIEWPORTS.tablet.width, 768);
	assert.equal(DEFAULT_DEVICE_VIEWPORTS.mobile.width, 375);
	assert.ok(DEFAULT_DEVICE_VIEWPORTS.mobile.deviceScaleFactor === 2);
	assert.ok(RESPONSIVE_ELEMENT_CAP > 0 && RESPONSIVE_ELEMENT_CAP <= 300);
	assert.ok(RESPONSIVE_PAGE_CAP >= 2 && RESPONSIVE_PAGE_CAP <= 20);
});

test('resolveDeviceViewport: defaults, valid custom, garbage degraded honestly (#24549)', () => {
	const def = resolveDeviceViewport('desktop');
	assert.equal(def.viewport.width, 1280);
	assert.equal(def.notes.length, 0);
	const custom = resolveDeviceViewport('mobile', { width: 390, height: 844, deviceScaleFactor: 3 });
	assert.equal(custom.viewport.width, 390);
	assert.equal(custom.viewport.deviceScaleFactor, 3);
	const bad = resolveDeviceViewport('mobile', { width: 0, height: -5 });
	assert.equal(bad.viewport.width, 375, 'invalid custom → class default used');
	assert.equal(bad.notes.length, 1, 'degradation noted, never silent');
	const dsfBad = resolveDeviceViewport('tablet', { width: 800, height: 600, deviceScaleFactor: 9 });
	assert.equal(dsfBad.viewport.deviceScaleFactor, 1, 'out-of-range dsf → default');
	assert.ok(dsfBad.notes.length >= 1);
	const unknown = resolveDeviceViewport('phablet');
	assert.equal(unknown.viewport, null);
	assert.match(unknown.notes[0], /unknown device class/);
});

test('compareResponsiveGroup: within-class comparison reports diffs; never cross-class (#24549)', () => {
	const group = { key: 'btn', category: 'button' };
	const styles = {
		'https://a.test': { ok: true, style: { 'border-radius': '6px', 'font-size': '14px' } },
		'https://b.test': { ok: true, style: { 'border-radius': '20px', 'font-size': '14px' } }
	};
	const result = compareResponsiveGroup(group, styles, { deviceClass: 'mobile' });
	assert.equal(result.deviceClass, 'mobile');
	assert.equal(result.consistent, false);
	assert.ok(result.differences.some(d => d.property === 'border-radius'));
	assert.ok(result.differences.every(d => d.property !== 'font-size'));
});

test('compareResponsiveGroup: responsive exception for THIS class suppresses; other class does not (#24549)', () => {
	const group = { key: 'btn', category: 'button' };
	const styles = {
		'https://a.test': { ok: true, style: { 'font-size': '16px' } },
		'https://b.test': { ok: true, style: { 'font-size': '12px' } }
	};
	const mobileException = { id: 'ex1', kind: 'responsive', deviceClasses: ['mobile'], properties: ['font-size'], reason: 'compact mobile variant approved' };
	const suppressed = compareResponsiveGroup(group, styles, { deviceClass: 'mobile', responsiveExceptions: [mobileException] });
	assert.equal(suppressed.consistent, true, 'mobile exception suppresses mobile diff');
	// The suppression carries its recorded reason (never silently dropped).
	assert.equal(suppressed.suppressions.length, 1);
	assert.equal(suppressed.suppressions[0].exceptionId, 'ex1');
	assert.equal(suppressed.suppressions[0].reason, 'compact mobile variant approved');
	assert.deepEqual(suppressed.suppressions[0].properties, ['font-size']);
	const notSuppressed = compareResponsiveGroup(group, styles, { deviceClass: 'desktop', responsiveExceptions: [mobileException] });
	assert.equal(notSuppressed.consistent, false, 'desktop comparison unaffected by mobile-only exception');
	assert.equal(notSuppressed.suppressions, undefined, 'no suppressions recorded for unaffected class');
});

test('compareResponsiveGroup: single page → honest skip, zero fabricated diffs (#24549)', () => {
	const result = compareResponsiveGroup('g', { 'https://a.test': { ok: true, style: {} } }, { deviceClass: 'desktop' });
	assert.ok(result.skipped);
	assert.deepEqual(result.differences, []);
});

test('responsivePresenceRecords: presence differences are informational, never defects (#24549)', () => {
	const group = { key: 'nav', category: 'navigation' };
	const records = responsivePresenceRecords(group, {
		'https://a.test': true,
		'https://b.test': true,
		'https://c.test': false
	}, { deviceClass: 'tablet' });
	assert.equal(records.length, 1);
	assert.equal(records[0].kind, 'responsive-presence');
	assert.equal(records[0].severity, 'informational');
	assert.deepEqual(records[0].presentOn, ['https://a.test', 'https://b.test']);
	assert.deepEqual(records[0].absentOn, ['https://c.test']);
	// all present or all absent → no records
	assert.equal(responsivePresenceRecords(group, { a: true, b: true }, { deviceClass: 'mobile' }).length, 0);
	assert.equal(responsivePresenceRecords(group, { a: false, b: false }, { deviceClass: 'mobile' }).length, 0);
	// fewer than two pages → no records
	assert.equal(responsivePresenceRecords(group, { a: true }, { deviceClass: 'mobile' }).length, 0);
});

test('responsiveConsistencyPass: degenerate inputs refused honestly (#24549)', async () => {
	const one = await responsiveConsistencyPass([{ page: {}, url: 'https://a.test' }]);
	assert.equal(one.ok, false);
	assert.match(one.error, /at least two pages/);
	const none = await responsiveConsistencyPass([]);
	assert.equal(none.ok, false);
});
