/**
 * Phase 09-S SF1 (#23273) — real-WebKit (Safari engine) capability probe.
 *
 * Feature-detects EVERY browser API the dynamic engine depends on, on the
 * REAL WebKit binary (GTK MiniBrowser under Xvfb, resolved through the
 * production path server/browserEngines.js). Every capability is recorded
 * as supported/unsupported from live detection — never assumed, never
 * fabricated. This is the compatibility evidence the engine reports.
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1
 * (plus QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 for fixture pages).
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser } from '../testing/testBrowser.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_WEBKIT_TESTS === '1';

const PROBE_SCRIPT = `(() => {
	const caps = {};
	const type = v => (v === null ? 'null' : typeof v);
	caps.mutationObserver = typeof MutationObserver === 'function';
	caps.resizeObserver = typeof ResizeObserver === 'function';
	caps.intersectionObserver = typeof IntersectionObserver === 'function';
	caps.requestAnimationFrame = typeof requestAnimationFrame === 'function';
	caps.getComputedStyle = typeof getComputedStyle === 'function';
	caps.getBoundingClientRect = typeof document.documentElement.getBoundingClientRect === 'function';
	caps.documentGetAnimations = typeof document.getAnimations === 'function';
	caps.animationPlayState = typeof Animation !== 'undefined' && 'playState' in Animation.prototype ? 'exposed' : 'missing';
	caps.animationCurrentTime = typeof Animation !== 'undefined' && 'currentTime' in Animation.prototype ? 'exposed' : 'missing';
	caps.animationFinished = typeof Animation !== 'undefined' && 'finished' in Animation.prototype ? 'exposed' : 'missing';
	caps.transitionEvents = ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel']
		.map(t => ({ t, on: \`on\${t}\` in document }));
	caps.animationEvents = ['animationstart', 'animationend', 'animationcancel']
		.map(t => ({ t, on: \`on\${t}\` in document }));
	caps.loadingLazyAttr = (() => { const i = document.createElement('img'); i.loading = 'lazy'; return i.loading === 'lazy'; })();
	try {
		const supported = typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes;
		caps.performanceObserver = typeof PerformanceObserver === 'function';
		caps.perfEntryTypes = supported ? PerformanceObserver.supportedEntryTypes.slice() : null;
		caps.layoutShiftEntry = Boolean(supported && PerformanceObserver.supportedEntryTypes.includes('layout-shift'));
	} catch (e) {
		caps.performanceObserver = false;
		caps.perfEntryTypes = null;
		caps.layoutShiftEntry = false;
	}
	caps.waapiAnimationCtor = typeof Animation === 'function';
	caps.elementAnimations = typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
	return caps;
})()`;

const DATA_URL = 'data:text/html,<!doctype html><html><body><h1>probe</h1></body></html>';

async function probeCapabilities() {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		await page.goto(DATA_URL);
		const caps = await page.evaluate(PROBE_SCRIPT);
		return { caps, browserVersion: browser.version() };
	} finally {
		await browser.close();
	}
}

test('real WebKit capability probe records honest support for every monitored API', { skip: !RUN }, async () => {
	const { caps, browserVersion } = await probeCapabilities();
	assert.ok(browserVersion, 'browser version exposed');

	// Every capability must be present with a real detection result — the
	// point of the matrix is completeness and honesty, not all-true.
	assert.equal(type(caps.mutationObserver), 'boolean');
	assert.equal(type(caps.resizeObserver), 'boolean');
	assert.equal(type(caps.intersectionObserver), 'boolean');
	assert.equal(type(caps.requestAnimationFrame), 'boolean');
	assert.equal(type(caps.getComputedStyle), 'boolean');
	assert.equal(type(caps.getBoundingClientRect), 'boolean');
	assert.equal(type(caps.documentGetAnimations), 'boolean');
	assert.ok(['exposed', 'missing'].includes(caps.animationPlayState));
	assert.ok(['exposed', 'missing'].includes(caps.animationCurrentTime));
	assert.ok(['exposed', 'missing'].includes(caps.animationFinished));
	assert.equal(caps.transitionEvents.length, 4);
	for (const t of caps.transitionEvents) {
		assert.equal(type(t.on), 'boolean', `transition event ${t.t} detected`);
	}
	assert.equal(caps.animationEvents.length, 3);
	for (const t of caps.animationEvents) {
		assert.equal(type(t.on), 'boolean', `animation event ${t.t} detected`);
	}
	assert.equal(type(caps.loadingLazyAttr), 'boolean');
	assert.equal(type(caps.performanceObserver), 'boolean');
	assert.equal(type(caps.layoutShiftEntry), 'boolean');

	// Core monitoring stack: these the engine truly requires. If a future
	// WebKit drops one, this assertion flips and the engine must adapt.
	assert.equal(caps.mutationObserver, true, 'MutationObserver supported');
	assert.equal(caps.getComputedStyle, true, 'getComputedStyle supported');
	assert.equal(caps.getBoundingClientRect, true, 'getBoundingClientRect supported');
	assert.equal(caps.requestAnimationFrame, true, 'requestAnimationFrame supported');
	assert.equal(caps.documentGetAnimations, true, 'document.getAnimations supported');

	// Honest record of what real WebKit gives us — logged for the report.
	console.log('webkit-caps', JSON.stringify({ browserVersion, ...caps }, null, 1));
});

test('real WebKit launches and tears down cleanly via the production resolution path', { skip: !RUN }, async () => {
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	await page.goto('about:blank');
	assert.equal(await page.evaluate(() => document.readyState), 'complete');
	await browser.close();
	// A second launch proves no leaked Xvfb/display state blocks reuse.
	const browser2 = await launchTestBrowser();
	await browser2.close();
});

function type(v) {
	return v === null ? 'null' : typeof v;
}
