/**
 * SAF-DOM-053x — Safari snapshot capture BROWSER tests (ticket #23805).
 *
 * Runs the REAL capture script (snapshotScript.js) inside a REAL WebKit
 * (Safari engine) page through the REAL page facade. Gated by
 * QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1 — the standard WebKit
 * channel (browserEngines.js resolveEngine('webkit'), the production
 * resolution path). Honest skip when the engine bundle is absent: the test
 * reports environment_not_available, never fabricates a pass.
 *
 * Fixtures: local HTTP pages from dom/snapshotFixtures.js plus a dedicated
 * snapshot fixture with shadow DOM, iframe, input with property/attribute
 * divergence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { startFixturePage, staticPage, clickAddsElement, clickRemovesElement, textAttributeMutation, relocateElement } from '../dom/snapshotFixtures.js';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariSnapshotService, decodeSafariSnapshotPayload } from './snapshotService.js';
import { createSafariSnapshotEngine } from './snapshotEngine.js';
import { buildSafariSnapshotScript } from './snapshotScript.js';
import { fingerprintSnapshot } from '../dom/fingerprint.js';
import { compareSnapshots } from '../dom/compare.js';
import { createNoiseRules } from '../dom/noiseRules.js';

const BROWSER_GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit;
const quiet = { event() {}, debug() {} };

/** Snapshot-specific fixture: shadow DOM, iframe, input property divergence. */
function snapshotRichFixture() {
	return `<!DOCTYPE html><html><head><title>snapshot rich</title></head><body>
	<main id="container">
		<h1 id="title">Rich page</h1>
		<input id="typed" type="text" name="typed" value="attribute-value">
		<select id="choice" name="choice"><option value="a" selected>A</option><option value="b">B</option></select>
		<button id="btn" class="btn primary" aria-label="Do it">Click</button>
		<div id="host"></div>
		<iframe id="inner" name="inner" src="about:blank"></iframe>
	</main>
	<script>
		// Open shadow root with a labeled menu item.
		const host = document.getElementById('host');
		const root = host.attachShadow({ mode: 'open' });
		const item = document.createElement('span');
		item.setAttribute('aria-label', 'Menu item');
		item.textContent = 'Menu item';
		root.appendChild(item);
		// Runtime property diverges from the HTML attribute.
		document.getElementById('typed').value = 'typed-runtime-value';
		// Fill the iframe document (same-origin about:blank).
		const doc = document.getElementById('inner').contentDocument;
		doc.open(); doc.write('<html><body><button id="frame-submit">Submit</button></body></html>'); doc.close();
	</script>
	</body></html>`;
}

test('SAF-DOM-0530: real WebKit capture — records, dual value capture, shadow, iframe', { skip: BROWSER_GATE ? false : 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)' }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		const fixture = await startFixturePage(snapshotRichFixture());
		await page.goto(fixture.url);
		await page.waitForTimeout(200);

		// REAL page facade over the WebKit page, driving a W3C-shaped driver.
		const driver = {
			executeScript: async (script) => {
				const value = await page.evaluate(script);
				return { ok: true, status: 'initialized', value };
			},
			getCurrentUrl: async () => page.url(),
			get: async (url) => { await page.goto(url); return url; },
			takeScreenshot: async () => 'ZmFrZQ==',
		};
		const facade = createSafariPageFacade({ driver, targetUrl: fixture.url, env: {}, allowedOriginsOverride: [fixture.url.replace(/\/$/, '')], logger: quiet });
		const service = createSafariSnapshotService({ facade, config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
		const result = await service.captureSnapshot({ projectId: 'p', runId: 'r-webkit', pageUrl: fixture.url, sequenceNumber: 1 });

		assert.ok(result.documents.length >= 1, 'at least the main document');
		const main = result.documents.find(d => d.frameId === 'document');
		assert.ok(main, 'main document decoded');
		// Dual value capture: attribute value vs runtime property.
		const typed = main.elements.find(e => e.attributes?.id === 'typed');
		assert.equal(typed.valueAttribute, 'attribute-value');
		assert.equal(typed.inputValue, 'typed-runtime-value', 'runtime property (user-typed state) must be captured');
		// Shadow root traversal: the shadow menu item folded into the main document.
		const shadowItem = main.elements.find(e => e.contextId && e.contextId.endsWith('/shadow') && e.attributes?.['aria-label'] === 'Menu item');
		assert.ok(shadowItem, 'open shadow root element captured with its /shadow context');
		// Same-origin iframe: its own document with the frame's button.
		const frameDoc = result.documents.find(d => d.frameId.includes('frame'));
		assert.ok(frameDoc, 'iframe document captured');
		const frameButton = frameDoc.elements.find(e => e.attributes?.id === 'frame-submit');
		assert.ok(frameButton, 'button inside the same-origin iframe captured');
		// Visibility + rect sanity on a visible element.
		const button = main.elements.find(e => e.attributes?.id === 'btn');
		assert.equal(button.visibilityState, 'visible');
		assert.ok(button.bounds.width > 0);
		// Counting honesty.
		assert.equal(result.counts.elements, result.documents.reduce((sum, d) => sum + d.elements.length, 0));
		await fixture.close();
	} finally {
		await browser.close();
	}
});

test('SAF-DOM-0531: real WebKit — two snapshots with a known change produce a categorized diff', { skip: BROWSER_GATE ? false : 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)' }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		const fixture = await startFixturePage(clickAddsElement());
		await page.goto(fixture.url);
		await page.waitForTimeout(150);
		const driver = {
			executeScript: async (script) => {
				const value = await page.evaluate(script);
				return { ok: true, status: 'initialized', value };
			},
		};
		const facade = createSafariPageFacade({ driver, targetUrl: fixture.url, env: {}, allowedOriginsOverride: [fixture.url.replace(/\/$/, '')], logger: quiet });
		const service = createSafariSnapshotService({ facade, config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
		const engine = createSafariSnapshotEngine({ service, config: { triggers: ['initial', 'after-action'], minIntervalMs: 0 }, logger: quiet });

		const first = await engine.captureInitial({ projectId: 'p', runId: 'r-webkit-2', pageUrl: fixture.url });
		assert.ok(first.snapshot, 'initial capture succeeded');
		// Apply the fixture's known change via the page itself (click adds #added-item).
		await page.click('#add');
		await page.waitForTimeout(100);
		const second = await engine.captureAfterAction({ projectId: 'p', runId: 'r-webkit-2', pageUrl: fixture.url, testStep: 'click #add' });
		assert.ok(second.diff, 'post-capture comparison ran');
		assert.equal(second.diff.status, 'completed');
		const added = second.diff.changes.filter(c => c.changeType === 'added' && c.fingerprint?.primary === '#added-item');
		assert.equal(added.length, 1, 'the added element is reported as one added change');
		// The passive-fixture guarantee: no interference with the page.
		const counter = await page.evaluate('window.__qaseInteractionCounter');
		assert.equal(typeof counter, 'number');
		await fixture.close();
	} finally {
		await browser.close();
	}
});

test('SAF-DOM-0532: real WebKit — repeated capture of an unchanged page is deduped (stable fingerprints)', { skip: BROWSER_GATE ? false : 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)' }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		const fixture = await startFixturePage(staticPage());
		await page.goto(fixture.url);
		await page.waitForTimeout(150);
		const driver = {
			executeScript: async (script) => {
				const value = await page.evaluate(script);
				return { ok: true, status: 'initialized', value };
			},
		};
		const facade = createSafariPageFacade({ driver, targetUrl: fixture.url, env: {}, allowedOriginsOverride: [fixture.url.replace(/\/$/, '')], logger: quiet });
		const service = createSafariSnapshotService({ facade, config: { maxElements: 20000, maxDepth: 60 }, logger: quiet });
		const engine = createSafariSnapshotEngine({ service, config: { triggers: ['initial', 'readiness'], minIntervalMs: 0 }, logger: quiet });
		await engine.captureInitial({ projectId: 'p', runId: 'r-webkit-3', pageUrl: fixture.url });
		const second = await engine.captureReadiness({ projectId: 'p', runId: 'r-webkit-3', pageUrl: fixture.url });
		assert.equal(second.status, 'skipped');
		assert.match(second.reason, /content-hash dedup/);
		const stats = engine.stats();
		assert.equal(stats.captures, 1);
		assert.equal(stats.deduped, 1);
		const counter = await page.evaluate('window.__qaseInteractionCounter');
		assert.equal(counter, 0, 'snapshots never interfere with the page (passive counter)');
		await fixture.close();
	} finally {
		await browser.close();
	}
});

test('SAF-DOM-0533: real WebKit — element limit produces partial status with honest truncation', { skip: BROWSER_GATE ? false : 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)' }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await browser.newPage();
		const fixture = await startFixturePage(staticPage());
		await page.goto(fixture.url);
		const driver = { executeScript: async (script) => ({ ok: true, status: 'initialized', value: await page.evaluate(script) }) };
		const facade = createSafariPageFacade({ driver, targetUrl: fixture.url, env: {}, allowedOriginsOverride: [fixture.url.replace(/\/$/, '')], logger: quiet });
		// maxElements BELOW the page's element count: the in-page walk stops
		// and the server decode truncates honestly.
		const service = createSafariSnapshotService({ facade, config: { maxElements: 4, maxDepth: 60 }, logger: quiet });
		const result = await service.captureSnapshot({ projectId: 'p', runId: 'r-webkit-4', pageUrl: fixture.url, sequenceNumber: 1 });
		assert.equal(result.snapshotStatus, 'partially completed');
		assert.match(result.reason, /exceeded limits|truncated/);
		assert.ok(result.documents.every(doc => doc.elements.length <= 4));
		await fixture.close();
	} finally {
		await browser.close();
	}
});
