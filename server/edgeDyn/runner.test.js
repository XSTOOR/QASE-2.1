/**
 * PHASE 09 #24367 — Edge Dynamic DOM runner unit tests.
 *
 * The browser-path tests (full-scan vs subset against live fixtures) live in
 * runner.browser.test.js; this suite covers the pure functions: subcategory
 * → route mapping completeness, option clamping, and the resolve mapping.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EDGE_DYN_SUBCATEGORY_ROUTES,
	EDGE_DYN_OPTION_BOUNDS,
	clampEdgeDynOption,
	resolveEdgeDynRunOptions
} from './runner.js';
import { EDGE_DYN_SUBCATEGORY_IDS } from '../../public/edgeDynScope.js';

test('every one of the 20 subcategories has a route mapping entry (honest: empty routes + note allowed)', () => {
	for (const id of EDGE_DYN_SUBCATEGORY_IDS) {
		const mapping = EDGE_DYN_SUBCATEGORY_ROUTES[id];
		assert.ok(mapping, `${id} missing from EDGE_DYN_SUBCATEGORY_ROUTES`);
		assert.ok(Array.isArray(mapping.routes), `${id} routes must be an array`);
	}
});

test('responsive-layout is the only not-supported subcategory and carries an honest note', () => {
	const empty = EDGE_DYN_SUBCATEGORY_IDS.filter(id => EDGE_DYN_SUBCATEGORY_ROUTES[id].routes.length === 0);
	assert.deepEqual(empty, ['responsive-layout']);
	assert.match(EDGE_DYN_SUBCATEGORY_ROUTES['responsive-layout'].note, /No dedicated viewport-resize monitor/);
});

test('every route path starts with / and every route carries a clean flag or a defect intent', () => {
	for (const id of EDGE_DYN_SUBCATEGORY_IDS) {
		for (const route of EDGE_DYN_SUBCATEGORY_ROUTES[id].routes) {
			assert.ok(route.path.startsWith('/'), `${id} route ${route.path} must be an absolute fixture path`);
			assert.ok(route.clean === true || route.clean === undefined, `${id} route ${route.path} clean flag must be boolean true or absent`);
		}
	}
});

test('option clamping: in-range values pass, out-of-range clamp to bounds, garbage → default', () => {
	assert.equal(clampEdgeDynOption('monitoringDurationMs', 5000), 5000);
	assert.equal(clampEdgeDynOption('monitoringDurationMs', 500), 1000);   // below min
	assert.equal(clampEdgeDynOption('monitoringDurationMs', 500_000), 120_000); // above max
	assert.equal(clampEdgeDynOption('animationTimeoutMs', 0), 1000);
	assert.equal(clampEdgeDynOption('renderThresholdMs', 'garbage'), EDGE_DYN_OPTION_BOUNDS.renderThresholdMs.default);
	assert.equal(clampEdgeDynOption('viewportWidth', 1920), 1920);
	assert.equal(clampEdgeDynOption('viewportWidth', 100), 320);
	assert.equal(clampEdgeDynOption('unknownOption', 5), undefined, 'unknown option names are ignored, never invented');
	assert.equal(clampEdgeDynOption('monitoringDurationMs', null), EDGE_DYN_OPTION_BOUNDS.monitoringDurationMs.default);
});test('resolveEdgeDynRunOptions maps monitoring duration to settle+observe windows within engine bounds', () => {
	const { engineOptions, clamped } = resolveEdgeDynRunOptions({ monitoringDurationMs: 6000 });
	assert.equal(clamped.monitoringDurationMs, 6000);
	assert.equal(engineOptions.settleMs, 2000);
	assert.equal(engineOptions.observeMs, 4000);
	// The split always re-sums to the clamped total.
	assert.equal(engineOptions.settleMs + engineOptions.observeMs, clamped.monitoringDurationMs);
});

test('resolveEdgeDynRunOptions clamps animationTimeoutMs and renderThresholdMs and ignores junk', () => {
	const { engineOptions, clamped } = resolveEdgeDynRunOptions({
		animationTimeoutMs: 30_000,
		renderThresholdMs: 300,
		viewportWidth: 9999,
		garbage: 'nope'
	});
	assert.equal(engineOptions.animationTimeoutMs, 30_000);
	assert.equal(engineOptions.slowRenderMs, 300);
	assert.equal(clamped.viewportWidth, 3840, 'viewport clamped to max');
	assert.equal(clamped.garbage, undefined, 'unknown keys never surface');
	assert.equal(engineOptions.viewportWidth, undefined, 'viewport is not a runDynamicTests option — held for the page factory');
});

test('resolveEdgeDynRunOptions with no input produces no engine overrides', () => {
	const { engineOptions, clamped } = resolveEdgeDynRunOptions(null);
	assert.deepEqual(Object.keys(engineOptions), []);
	assert.deepEqual(Object.keys(clamped), []);
});

test('bounds table covers the four user-facing options from the spec', () => {
	for (const name of ['monitoringDurationMs', 'animationTimeoutMs', 'renderThresholdMs', 'viewportWidth', 'viewportHeight']) {
		assert.ok(EDGE_DYN_OPTION_BOUNDS[name], `${name} missing from bounds`);
	}
});
